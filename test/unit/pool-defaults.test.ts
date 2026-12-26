import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessLevel } from "../../src/access/level.js";
import { run as runPool, setPoolDefaults } from "../../src/cli/pool.js";
import { run as runScope } from "../../src/cli/scope.js";
import { CtxdError } from "../../src/core/errors.js";
import { encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { deterministicId, makeRev, newId } from "../../src/core/ids.js";
import { SYSTEM_SCOPE_ID, type NodeRole, type Vendor } from "../../src/core/kinds.js";
import { exclusionReason, loadScopeExclusionRow } from "../../src/inbox/scopeExclusion.js";
import { encryptSealed } from "../../src/sealed/crypto.js";
import { TestKeyProvider } from "../../src/sealed/key-provider.js";
import { SealedPoolStore } from "../../src/sealed/store.js";
import { startSyncServer } from "../../src/server/sync.js";
import { appendAclEvent } from "../../src/store/acl.js";
import { handleClaim } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import { purgeEntry } from "../../src/store/purge.js";
import { requestHash } from "../../src/store/idempotency.js";
import { rebuild } from "../../src/store/rebuild.js";
import { addRule, buildReviewReport } from "../../src/store/review.js";
import { reviewApproveAndRemember } from "../../src/store/review-actions.js";
import { loadAccessSnapshot, loadClient, loadScopeByName } from "../../src/store/snapshot.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { applyEvent, toWireEvent, type WireEvent } from "../../src/sync/apply.js";
import { pullFromPeer, servePull, type PullRequest } from "../../src/sync/pull.js";
import { sealedProviders, type SealedProviderCase } from "./sealed-providers.js";

/** Pool default policies (PA-8, PRD-pools-access section 9, issue #378): the strictest of the scope and its pools wins. */

const SCOPE = "sample-app";
const POOL = "pool-dev";
const POOL_ID = deterministicId("pool", POOL);
const DECISIONS = { kind: "decision", confirmed_by_user: true, action: "auto-accept" } as const;
const FACTS = { kind: "fact", confirmed_by_user: true, action: "auto-accept" } as const;

interface Fixture {
  dataDir: string;
  db: Database.Database;
  nodeId: string;
  humanId: string;
}

const now = (): string => new Date().toISOString();

/** A node with the genesis `_system` scope and human client only. */
function node(): Fixture {
  const dataDir = mkdtempSync(join(tmpdir(), "ctxd-pool-defaults-"));
  writeFileSync(join(dataDir, "config.toml"), '[node]\nname = "air"\nrole = "home"\n');
  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, '_system', 'system', 'all', 'local-only', ?)").run(SYSTEM_SCOPE_ID, now());
  const f = { dataDir, db, nodeId, humanId: "" };
  f.humanId = client(f, "human", "human");
  return f;
}

function client(f: Fixture, name: string, vendor: Vendor): string {
  const id = newId();
  f.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, vendor, f.nodeId, newId(), now());
  return id;
}

const pool = (f: Fixture, ...args: string[]): Promise<number> => runPool([...args, "--data-dir", f.dataDir, "--config", join(f.dataDir, "config.toml")]);
const scope = (f: Fixture, ...args: string[]): number => runScope([...args, "--data-dir", f.dataDir]);

/** One scope granted at `write` by each named pool, with one cloud agent in all of them. */
async function setup(pools: string[] = [POOL], scopeArgs: string[] = []): Promise<Fixture & { agent: string }> {
  const f = node();
  const agent = client(f, "agent-a", "openai");
  expect(scope(f, "add", SCOPE, ...scopeArgs)).toBe(0);
  for (const name of pools) {
    expect(await pool(f, "create", name)).toBe(0);
    expect(await pool(f, "grant", name, SCOPE, "--level", "write")).toBe(0);
    expect(await pool(f, "add-member", name, "agent-a")).toBe(0);
  }
  return { ...f, agent };
}

function context(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId };
}

function level(f: Fixture, clientId: string): string {
  return accessLevel(loadClient(f.db, clientId)!, loadScopeByName(f.db, SCOPE)!, loadAccessSnapshot(f.db));
}

/** The status an agent's user-confirmed entry gets, which is `active` only through a review rule. */
function statusOf(f: Fixture, agent: string, kind: "decision" | "fact"): string {
  const title = `entry ${newId()}`;
  writeEntry(context(f, agent), { scope: SCOPE, kind, title, summary: title, body: title, confirmed_by_user: true } as Parameters<typeof writeEntry>[1]);
  return (f.db.prepare("SELECT status FROM entries WHERE title = ?").get(title) as { status: string }).status;
}

/** One client (the human, unless given) claims `src/**`, then the agent does; returns the code that refused the agent, if any. */
function overlapCode(f: Fixture, agent: string, holder = f.humanId): string | undefined {
  const claim = (id: string) => handleClaim(context(f, id), { scope: SCOPE, action: "claim", title: `task ${newId()}`, paths: ["src/**"], ttl_minutes: 60 });
  claim(holder);
  try {
    claim(agent);
    return undefined;
  } catch (err) {
    if (!(err instanceof CtxdError)) throw err;
    return err.code;
  }
}

/** Whether a peer of this role is sent the scope's entries, and whether it is sent access metadata. */
function served(f: Fixture, role: NodeRole): { entries: boolean; acl: boolean } {
  const { events } = servePull(f.db, role, { node: newId(), vector: {}, limit: 1000 } as Parameters<typeof servePull>[2]);
  const scopes = new Set((events as WireEvent[]).map((e) => e.scopeId));
  return { entries: scopes.has(deterministicId("scope", SCOPE)), acl: scopes.has(SYSTEM_SCOPE_ID) };
}

function defaultsOf(db: Database.Database, poolId = POOL_ID): unknown {
  const row = db.prepare("SELECT defaults FROM pools WHERE pool_id = ?").get(poolId) as { defaults: string } | undefined;
  return row && JSON.parse(row.defaults);
}

const defaultEvents = (db: Database.Database): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM events WHERE json_extract(payload, '$.action') = 'pool_defaults_set'").get() as { n: number }).n;

function aclEvent(payload: Record<string, unknown>, physical: number, origin = "node-a"): WireEvent {
  const eventId = newId();
  return {
    eventId,
    originNode: newId(),
    originSeq: 1,
    hlc: encodeHlc({ physical, counter: 0, node: origin }),
    scopeId: SYSTEM_SCOPE_ID,
    entryId: POOL_ID,
    op: "acl",
    part: "meta",
    parentRevs: [],
    rev: makeRev(1, eventId),
    clientId: "peer-human",
    sessionRef: null,
    requestId: null,
    requestHash: null,
    payload,
    prev: null,
  };
}

const create = (physical = 1000, origin?: string): WireEvent => aclEvent({ action: "pool_create", name: POOL, description: "" }, physical, origin);
const change = (defaults: unknown, physical: number, origin?: string): WireEvent => aclEvent({ action: "pool_defaults_set", defaults }, physical, origin);

let errors: string[];
let output: string[];
beforeEach(() => {
  errors = [];
  output = [];
  vi.spyOn(console, "error").mockImplementation((message: string) => void errors.push(message));
  vi.spyOn(console, "log").mockImplementation((message: string) => void output.push(message));
});
afterEach(() => vi.restoreAllMocks());

describe("ctxd pool set-defaults (PA-8)", () => {
  it("PA-8: sets only the given defaults, clears one with unset, and pool show prints them", async () => {
    const f = await setup();
    await pool(f, "show", POOL);
    expect(output.at(-1)).toBe("  defaults: (none)");

    expect(await pool(f, "set-defaults", POOL, "--vendor-policy", "local-only", "--replication", "home", "--review-policy", JSON.stringify([DECISIONS]))).toBe(0);
    expect(await pool(f, "set-defaults", POOL, "--intent-policy", "strict")).toBe(0);
    expect(defaultsOf(f.db)).toEqual({ vendor_policy: "local-only", replication: "home", review_policy: [DECISIONS], intent_policy: "strict" });
    await pool(f, "show", POOL);
    expect(output.at(-1)).toBe(`  defaults: vendor policy: local-only, replication: home, review policy: ${JSON.stringify([{ action: "auto-accept", confirmed_by_user: true, kind: "decision" }])}, intent policy: strict`);

    expect(await pool(f, "set-defaults", POOL, "--replication", "unset", "--review-policy", "unset")).toBe(0);
    expect(defaultsOf(f.db)).toEqual({ vendor_policy: "local-only", intent_policy: "strict" });
  });

  it("PA-8: refuses an unknown pool, a missing or invalid value, and an agent, writing no event", async () => {
    const f = await setup();
    const refused = [
      ["pool-ops", "--replication", "home"],
      [POOL],
      [POOL, "--vendor-policy", "cloud"],
      [POOL, "--replication", "some"],
      [POOL, "--intent-policy", "block"],
      [POOL, "--intent-policy", "strict", "--review-policy", "always"],
      [POOL, "--review-policy", '[{"kind":"decision","action":"auto-accept"}]'],
      [POOL, "--review-policy", "null"],
      [POOL, "--review-policy", '[{"kind":"decision","confirmed_by_user":true,"action":"auto-accept","client_tag":"trusted"}]'],
      [POOL, "--review-policy", '[{"kind":"skill","confirmed_by_user":true,"action":"auto-accept"}]'],
    ];
    for (const args of refused) expect(await pool(f, "set-defaults", ...args), args.join(" ")).toBe(1);
    expect(setPoolDefaults(context(f, f.agent), POOL, { replication: "all" })).toBe(1);
    expect(await pool(f, "create", "pool-notes", "--replication", "home")).toBe(1);
    expect(errors).toHaveLength(refused.length + 2);
    expect(defaultEvents(f.db)).toBe(0);
    expect(defaultsOf(f.db)).toEqual({});
  });

  it("PA-8: a JSON null review policy is an error and leaves the restriction in force; only unset clears it", async () => {
    const f = await setup();
    addRule(context(f, f.humanId), SCOPE, DECISIONS);
    await pool(f, "set-defaults", POOL, "--review-policy", "[]");
    for (const text of ["null", " null "]) expect(await pool(f, "set-defaults", POOL, "--review-policy", text)).toBe(1);
    expect(defaultEvents(f.db)).toBe(1);
    expect(defaultsOf(f.db)).toEqual({ review_policy: [] });
    expect(statusOf(f, f.agent, "decision")).toBe("proposed");
    expect(await pool(f, "set-defaults", POOL, "--review-policy", "unset")).toBe(0);
    expect(statusOf(f, f.agent, "decision")).toBe("active");
  });
});

describe("effective policy: the strictest wins (PA-8)", () => {
  it("PA-8: one pool: each default applies to a scope that is looser", async () => {
    const f = await setup();
    addRule(context(f, f.humanId), SCOPE, DECISIONS);
    expect(statusOf(f, f.agent, "decision")).toBe("active");
    expect(served(f, "roaming")).toEqual({ entries: true, acl: true });
    expect(exclusionReason(loadScopeExclusionRow(f.db, SCOPE)!)).toBeNull();

    await pool(f, "set-defaults", POOL, "--review-policy", "[]", "--intent-policy", "strict", "--replication", "home");
    expect(statusOf(f, f.agent, "decision")).toBe("proposed");
    expect(overlapCode(f, f.agent)).toBe("CLAIM_OVERLAP");
    expect(served(f, "roaming")).toEqual({ entries: false, acl: true });
    expect(served(f, "home").entries).toBe(true);
    expect(exclusionReason(loadScopeExclusionRow(f.db, SCOPE)!)).toContain("home replication");

    await pool(f, "set-defaults", POOL, "--replication", "unset", "--vendor-policy", "local-only");
    expect(level(f, f.agent)).toBe("none");
    expect(exclusionReason(loadScopeExclusionRow(f.db, SCOPE)!)).toBe("scope is local-only");
  });

  it.each([
    [POOL, "pool-ops"],
    ["pool-ops", POOL],
  ])("PA-8: two pools with different values: the stricter one wins (%s stricter than %s)", async (strict, loose) => {
    const f = await setup([POOL, "pool-ops"]);
    for (const rule of [DECISIONS, FACTS]) addRule(context(f, f.humanId), SCOPE, rule);
    await pool(f, "set-defaults", loose, "--intent-policy", "observe", "--replication", "home", "--review-policy", JSON.stringify([DECISIONS, FACTS]), "--vendor-policy", "any");
    await pool(f, "set-defaults", strict, "--intent-policy", "strict", "--replication", "local", "--review-policy", JSON.stringify([FACTS]));
    expect(statusOf(f, f.agent, "decision")).toBe("proposed");
    expect(statusOf(f, f.agent, "fact")).toBe("active");
    expect(overlapCode(f, f.agent)).toBe("CLAIM_OVERLAP");
    expect(served(f, "home")).toEqual({ entries: false, acl: true });
    expect(level(f, f.agent)).toBe("write");
    await pool(f, "set-defaults", strict, "--vendor-policy", "local-only");
    expect(level(f, f.agent)).toBe("none");
  });

  it("PA-8: the review report lists drift under a pool's strict default, and stops once it is unset", async () => {
    const f = await setup();
    const taskId = handleClaim(context(f, f.agent), { scope: SCOPE, action: "claim", title: "task", paths: ["src/a.ts"], ttl_minutes: 60 }).lease.task_id;
    f.db.prepare("UPDATE leases SET state = 'released', drift = ? WHERE task_id = ?").run(JSON.stringify(["src/b.ts"]), taskId);
    const drift = () => buildReviewReport(f.db).drift.map((d) => d.drift);
    expect(drift()).toEqual([]); // the scope's own policy is warn
    await pool(f, "set-defaults", POOL, "--intent-policy", "strict");
    expect(drift()).toEqual([["src/b.ts"]]);
    await pool(f, "set-defaults", POOL, "--intent-policy", "unset");
    expect(drift()).toEqual([]);
  });

  it("PA-8: a rule remembered while approving an entry does not get past a pool's stricter default", async () => {
    const f = await setup();
    await pool(f, "set-defaults", POOL, "--review-policy", "[]");
    expect(statusOf(f, f.agent, "decision")).toBe("proposed");
    const { entry_id } = f.db.prepare("SELECT entry_id FROM entries WHERE status = 'proposed'").get() as { entry_id: string };
    expect(reviewApproveAndRemember(context(f, f.humanId), entry_id)).toMatchObject({ status: "active", added: true });
    expect(statusOf(f, f.agent, "decision")).toBe("proposed");
    await pool(f, "set-defaults", POOL, "--review-policy", "unset");
    expect(statusOf(f, f.agent, "decision")).toBe("active");
  });

  it("PA-8: a pool's warn default makes an overlapping claim say to tell the user, in a scope that only observes", async () => {
    const f = await setup();
    scope(f, "set", SCOPE, "--intent-policy", "observe");
    const claim = () => handleClaim(context(f, f.agent), { scope: SCOPE, action: "claim", title: `task ${newId()}`, paths: ["src/**"], ttl_minutes: 60 }) as { overlaps: unknown[]; instruction?: string };
    claim();
    const observed = claim();
    expect(observed.overlaps).toHaveLength(1);
    expect(observed.instruction).toBeUndefined();
    await pool(f, "set-defaults", POOL, "--intent-policy", "warn");
    expect(claim().instruction).toBe("Tell the user before proceeding");
  });

  it("PA-8: disjoint review rules in two pools auto-accept nothing", async () => {
    const f = await setup([POOL, "pool-ops"]);
    for (const rule of [DECISIONS, FACTS]) addRule(context(f, f.humanId), SCOPE, rule);
    await pool(f, "set-defaults", POOL, "--review-policy", JSON.stringify([DECISIONS]));
    await pool(f, "set-defaults", "pool-ops", "--review-policy", JSON.stringify([FACTS]));
    expect([statusOf(f, f.agent, "decision"), statusOf(f, f.agent, "fact")]).toEqual(["proposed", "proposed"]);
  });

  it("PA-8: a pool default never loosens a stricter scope", async () => {
    const f = await setup([POOL], ["--replication", "home", "--vendor-policy", "local-only"]);
    const local = client(f, "agent-b", "local");
    const other = client(f, "agent-c", "local");
    for (const name of ["agent-b", "agent-c"]) await pool(f, "add-member", POOL, name);
    scope(f, "set", SCOPE, "--intent-policy", "strict");
    await pool(f, "set-defaults", POOL, "--vendor-policy", "any", "--replication", "all", "--intent-policy", "observe", "--review-policy", JSON.stringify([DECISIONS]));
    expect(level(f, f.agent)).toBe("none");
    expect(level(f, local)).toBe("write");
    expect(statusOf(f, local, "decision")).toBe("proposed");
    expect(overlapCode(f, local, other)).toBe("CLAIM_OVERLAP");
    expect(served(f, "roaming").entries).toBe(false);
  });

  it("PA-8: a home scope in a local pool stays out of the inbox", async () => {
    const f = await setup([POOL], ["--replication", "home"]);
    await pool(f, "set-defaults", POOL, "--replication", "local");
    expect(exclusionReason(loadScopeExclusionRow(f.db, SCOPE)!)).toContain("local replication");
  });

  it("PA-8: access metadata still replicates when a pool grants _system", async () => {
    const f = await setup();
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'read')").run(POOL_ID, SYSTEM_SCOPE_ID);
    await pool(f, "set-defaults", POOL, "--replication", "local");
    expect(served(f, "roaming").acl).toBe(true);
  });

  it("PA-8: scope set reports a stricter pool default", async () => {
    const f = await setup();
    await pool(f, "set-defaults", POOL, "--intent-policy", "strict");
    expect(scope(f, "set", SCOPE, "--intent-policy", "observe")).toBe(0);
    expect(output.at(-1)).toContain("a pool default makes it strict");
  });
});

describe("pool_defaults_set events (PA-8)", () => {
  it("PA-8: defaults and their effect survive ctxd rebuild", async () => {
    const f = await setup();
    await pool(f, "set-defaults", POOL, "--vendor-policy", "local-only", "--replication", "home", "--review-policy", "[]");
    await pool(f, "set-defaults", POOL, "--replication", "unset", "--intent-policy", "strict");
    const before = defaultsOf(f.db);
    expect(before).toEqual({ vendor_policy: "local-only", review_policy: [], intent_policy: "strict" });
    f.db.prepare("UPDATE pools SET defaults = '{}'").run();
    rebuild(f.db);
    expect(defaultsOf(f.db)).toEqual(before);
    expect(level(f, f.agent)).toBe("none");
  });

  it("PA-8: unknown keys and values from a peer are ignored, and do not block an earlier valid change", () => {
    const f = node();
    applyEvent(f.db, create());
    const bad = { vendor_policy: "cloud", replication: 1, review_policy: [{ kind: "skill", confirmed_by_user: true, action: "auto-accept" }], intent_policy: "block", storage: "sealed" };
    applyEvent(f.db, change(bad, 3000));
    for (const malformed of [undefined, null, "strict", []]) applyEvent(f.db, change(malformed, 3001));
    expect(defaultsOf(f.db)).toEqual({});
    applyEvent(f.db, change({ replication: "home", intent_policy: "strict" }, 2000));
    applyEvent(f.db, change({ replication: "everywhere", vendor_policy: "local-only" }, 4000));
    expect(defaultsOf(f.db)).toEqual({ replication: "home", intent_policy: "strict", vendor_policy: "local-only" });
    rebuild(f.db);
    expect(defaultsOf(f.db)).toEqual({ replication: "home", intent_policy: "strict", vendor_policy: "local-only" });
  });

  it("PA-8: a peer's review rule with an unknown field is not read as a broader rule, and its guard is not advanced", async () => {
    const f = await setup();
    addRule(context(f, f.humanId), SCOPE, DECISIONS);
    await pool(f, "set-defaults", POOL, "--review-policy", "[]");
    const later = Date.now() + 60_000;
    applyEvent(f.db, change({ review_policy: [{ ...DECISIONS, client_tag: "trusted" }] }, later));
    expect(defaultsOf(f.db)).toEqual({ review_policy: [] });
    expect(statusOf(f, f.agent, "decision")).toBe("proposed");
    applyEvent(f.db, change({ review_policy: [DECISIONS] }, later - 1000));
    expect(defaultsOf(f.db)).toEqual({ review_policy: [DECISIONS] });
  });

  it("PA-8: a purged change is skipped before and after the pool's create", () => {
    const purged = aclEvent({ action: "pool_defaults_set", defaults: { replication: "home" }, purged: true }, 3000);
    for (const order of [
      [create(), purged],
      [purged, create()],
    ]) {
      const f = node();
      for (const event of order) applyEvent(f.db, event);
      expect(defaultsOf(f.db)).toEqual({});
    }
  });

  it("PA-8: property: nodes converge on the latest change to each default in any order, and a rebuild agrees", async () => {
    const values = fc.record(
      {
        vendor_policy: fc.constantFrom("any", "local-only", null, "bogus"),
        replication: fc.constantFrom("all", "home", "local", null, "bogus"),
        review_policy: fc.constantFrom([], [DECISIONS], [FACTS], null, "bogus"),
        intent_policy: fc.constantFrom("observe", "warn", "strict", null, "bogus"),
      },
      { requiredKeys: [] },
    );
    const step = fc.record({ values, physical: fc.integer({ min: 900, max: 910 }), origin: fc.constantFrom("node-a", "node-b") });
    const scenario = fc.uniqueArray(step, { minLength: 1, maxLength: 6, selector: (s) => `${s.physical}:${s.origin}` }).chain((steps) => {
      // Two nodes create the pool while partitioned; changes may sort before, between or after.
      const events = [create(902, "node-c"), create(906, "node-d"), ...steps.map((s) => change(s.values, s.physical, s.origin))];
      const order = fc.shuffledSubarray(events, { minLength: events.length, maxLength: events.length });
      return fc.tuple(fc.constant(steps), order, order);
    });
    await fc.assert(
      fc.property(scenario, ([steps, ...orders]) => {
        const expected: Record<string, unknown> = {};
        for (const s of [...steps].sort((x, y) => x.physical - y.physical || x.origin.localeCompare(y.origin))) {
          for (const [key, value] of Object.entries(s.values)) {
            if (value === null) delete expected[key];
            else if (value !== "bogus") expected[key] = value;
          }
        }
        for (const order of orders) {
          const f = node();
          for (const event of order) applyEvent(f.db, event);
          expect(defaultsOf(f.db)).toEqual(expected);
          rebuild(f.db);
          expect(defaultsOf(f.db)).toEqual(expected);
          f.db.close();
        }
      }),
      { numRuns: 40 },
    );
  }, 30_000); // each run creates two databases on disk
});

interface PullOptions {
  limit?: number;
  /** Loses the response to this request, after the hub has served it. */
  failOn?: number;
  before?: (request: number) => unknown;
  /** Sees each request body as sent. */
  sent?: (body: string) => unknown;
  /** Runs once the hub has answered this request and before the puller sees the answer. */
  answered?: (request: number) => Promise<unknown> | undefined;
}

/** Pulls from `hub` over persisted cursors, as an unbound peer, `limit` events a page. */
async function pull(target: Fixture, hub: Fixture, role: NodeRole, { limit = 500, failOn = 0, before, sent, answered }: PullOptions = {}) {
  const peer = { peerId: hub.nodeId, name: hub.nodeId, url: "http://127.0.0.1:1", outgoingToken: "t" };
  target.db.prepare("INSERT OR IGNORE INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES (?, ?, ?, 'home', 'h', ?)").run(peer.peerId, peer.name, peer.url, now());
  let requests = 0;
  const transport = (async (_url: unknown, init?: RequestInit) => {
    const request = ++requests;
    await before?.(request);
    sent?.(String(init?.body));
    const req = JSON.parse(String(init?.body)) as PullRequest;
    const body = JSON.stringify(servePull(hub.db, role, { ...req, node: "", limit }));
    await answered?.(request);
    if (request === failOn) throw new TypeError("fetch failed");
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  const outcome = await pullFromPeer(target.db, target.nodeId, peer, transport);
  expect(outcome.rejected).toBe(0);
  return outcome;
}

function note(f: Fixture, title: string): string {
  const w = writeEntry(context(f, f.humanId), { scope: SCOPE, kind: "note", title, summary: title, body: title } as Parameters<typeof writeEntry>[1]);
  if ("held" in w) throw new Error("unexpected hold");
  return w.ref;
}

const edit = (f: Fixture, ref: string, body: string): unknown => {
  const id = ref.split("/").at(-1)!;
  const { title, content_rev } = f.db.prepare("SELECT title, content_rev FROM entries WHERE entry_id = ?").get(id) as { title: string; content_rev: string };
  return writeEntry(context(f, f.humanId), { scope: SCOPE, id, kind: "note", title, summary: title, body, expected_rev: content_rev } as unknown as Parameters<typeof writeEntry>[1]);
};

const bodies = (f: Fixture): string[] => (f.db.prepare("SELECT body FROM entries WHERE kind = 'note' ORDER BY entry_id").all() as { body: string }[]).map((r) => r.body);
const searchHits = (f: Fixture, word: string): number => (f.db.prepare("SELECT COUNT(*) AS n FROM entries_fts WHERE entries_fts MATCH ?").get(word) as { n: number }).n;
const purgeEvents = (f: Fixture): number => (f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE op = 'purge'").get() as { n: number }).n;
const marks = (f: Fixture): number => (f.db.prepare("SELECT COUNT(*) AS n FROM sync_withheld").get() as { n: number }).n;
type Sealed = Fixture & { keys: TestKeyProvider; store: SealedPoolStore };

/** Seals the pool on this node under a key its peers have too. */
function seal(f: Fixture, key: Buffer, provider: SealedProviderCase): Sealed {
  const keys = new TestKeyProvider();
  keys.store(POOL_ID, key);
  const store = new SealedPoolStore(f.db, f.dataDir, keys, provider.make(), 1);
  const file = store.seal(POOL_ID, f.nodeId);
  f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(file, POOL_ID);
  return { ...f, keys, store };
}

const enroll = (at: Fixture, who: Fixture) => at.db.prepare("INSERT INTO pool_enrollments (pool_id, node_id, enrolled_at) VALUES (?, ?, ?)").run(POOL_ID, who.nodeId, now());

/** Runs `use` on the database that holds the scope's content: the sealed file, or the main one. */
const onContent = <T>(f: Fixture & Partial<Sealed>, use: (db: Database.Database) => T): T => (f.store ? f.store.withPool(POOL_ID, use) : use(f.db));

/** Pulls between nodes that may have the pool sealed. `failOn` loses that response. */
async function pullContent(client: Fixture & Partial<Sealed>, server: Fixture & Partial<Sealed>, { limit = 500, failOn = 0 } = {}) {
  client.db.prepare("INSERT OR IGNORE INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES (?, ?, 'http://127.0.0.1:1', 'home', 'h', ?)").run(server.nodeId, server.nodeId, now());
  let requests = 0;
  const transport = (async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as PullRequest;
    const body = JSON.stringify(servePull(server.db, "home", { ...req, node: client.nodeId, limit }, server.keys, server.store));
    if (++requests === failOn) throw new TypeError("fetch failed");
    return new Response(body);
  }) as typeof fetch;
  return pullFromPeer(client.db, client.nodeId, { peerId: server.nodeId, name: server.nodeId, url: "http://127.0.0.1:1", outgoingToken: "t" }, transport, client.keys, client.store);
}

/**
 * One entry, written unsigned and then purged with a signature, as five nodes see it: `stale` has
 * only the entry, `relay` only the notice, `empty` neither, and `lifted` pulled everything after the
 * default was lifted. None of them changes when it is pulled from.
 */
async function purgedEntry(provider: SealedProviderCase | undefined) {
  const key = randomBytes(32);
  const origin = await setup();
  const others = [node(), node(), node(), node()];
  for (const f of others) await pull(f, origin, "home");
  const [hub, stale, relay, empty, lifted] = [origin, ...others].map((f): Fixture & Partial<Sealed> => (provider ? seal(f, key, provider) : f)) as [Fixture, Fixture, Fixture, Fixture, Fixture];
  if (provider) for (const f of [stale, relay, lifted]) enroll(hub, f);
  const flags = new Map([["signed_events", true]]);
  const human = (db: Database.Database): WriteContext => ({ ...context(hub, hub.humanId), db });
  const write = (db: Database.Database, input: Record<string, unknown>, ctx = human(db)) => writeEntry(ctx, { scope: SCOPE, kind: "note", summary: "s", ...input } as unknown as Parameters<typeof writeEntry>[1]);
  onContent(hub, (db) => write(db, { title: "secret one", body: "secret one" }));
  const { id, rev } = onContent(hub, (db) => db.prepare("SELECT entry_id AS id, content_rev AS rev FROM entries WHERE kind = 'note'").get()) as { id: string; rev: string };
  onContent(hub, (db) => write(db, { id, title: "secret two", body: "secret two", expected_rev: rev }));
  await pullContent(stale, hub);
  await pool(hub, "set-defaults", POOL, "--replication", "local");
  onContent(hub, (db) => purgeEntry({ ...human(db), flags }, id, "private reason"));
  const pin = hub.db.prepare("SELECT node_id, public_key, first_signed_seq FROM node_keys").get() as { node_id: string; public_key: string; first_signed_seq: number };
  const trust = (f: Fixture) => f.db.prepare("INSERT OR IGNORE INTO node_keys (node_id, public_key, first_signed_seq, first_seen_at) VALUES (?, ?, ?, ?)").run(pin.node_id, pin.public_key, pin.first_signed_seq, now());
  await pullContent(relay, hub);
  await pool(hub, "set-defaults", POOL, "--replication", "unset");
  trust(lifted);
  await pullContent(lifted, hub);
  /** A new node that knows the scope and nothing of the entry or the origin's key. */
  const receiver = async (): Promise<Fixture & Partial<Sealed>> => {
    const f = node();
    await pull(f, empty, "home");
    const sealed = provider ? seal(f, key, provider) : f;
    if (provider) for (const server of [stale, relay, empty, lifted]) enroll(server, f);
    return sealed;
  };
  const fingerprint = (f: Fixture) => onContent(f, (db) => (db.prepare("SELECT purge_fingerprint AS p FROM entries WHERE entry_id = ?").get(id) as { p: string }).p);
  const close = (...nodes: (Fixture & Partial<Sealed>)[]) => {
    for (const f of nodes) {
      f.store?.close();
      f.db.close();
    }
  };
  return { id, key, stale, relay, empty, lifted, trust, receiver, fingerprint: fingerprint(hub), fingerprintOf: fingerprint, close, all: [hub, stale, relay, empty, lifted] };
}

const deferred = (f: Fixture): number => (f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE materialized = 0").get() as { n: number }).n;

describe("replication defaults that change over time (PA-8)", () => {
  it("PA-8: a purge still reaches a peer that has the entry, and tells other peers nothing", async () => {
    const hub = await setup();
    const [had, fresh] = [node(), node()];
    const ref = note(hub, "erase me");
    await pull(had, hub, "roaming");
    expect(bodies(had)).toEqual(["erase me"]);

    await pool(hub, "set-defaults", POOL, "--replication", "home");
    const unseen = note(hub, "never sent");
    purgeEntry(context(hub, hub.humanId), ref, "private reason");
    purgeEntry(context(hub, hub.humanId), unseen, "private reason");
    await pull(had, hub, "roaming");
    await pull(fresh, hub, "roaming");
    expect(bodies(had).join()).not.toContain("erase me");
    expect(JSON.stringify(had.db.prepare("SELECT payload, prev FROM events").all())).not.toContain("erase me");
    expect(purgeEvents(had)).toBe(1);
    expect(purgeEvents(fresh)).toBe(0);
    expect(fresh.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });

    await pool(hub, "set-defaults", POOL, "--replication", "unset");
    for (const target of [had, fresh]) {
      await pull(target, hub, "roaming");
      expect(bodies(target)).toEqual(bodies(hub));
      expect(purgeEvents(target)).toBe(2);
      expect(marks(target)).toBe(0);
    }
  });

  it("PA-8: a purge reaches the peer that wrote the entry, even one that never pulled it back", async () => {
    const hub = await setup();
    const author = node();
    await pull(author, hub, "roaming");
    const ref = note(author, "mine");
    await pull(hub, author, "home");
    await pool(hub, "set-defaults", POOL, "--replication", "home");
    purgeEntry(context(hub, hub.humanId), ref, "r");
    await pull(author, hub, "roaming");
    expect(purgeEvents(author)).toBe(1);
    expect(bodies(author).join()).not.toContain("mine");
  });

  it("PA-8: a restricted purge is never sent on the strength of a cursor, a missing mark or a claimed node id", async () => {
    const hub = await setup();
    const other = node();
    scope(other, "add", SCOPE);
    note(other, "written elsewhere");
    await pool(hub, "set-defaults", POOL, "--replication", "home");
    const ref = note(hub, "never sent");
    await pull(hub, other, "home");
    const ids = hub.db.prepare("SELECT entry_id, event_id FROM events WHERE part = 'content'").all() as { entry_id: string; event_id: string }[];
    const first = servePull(hub.db, "roaming", { node: "", vector: {}, limit: 500 });
    purgeEntry(context(hub, hub.humanId), ref, "private reason");
    const { fingerprint } = JSON.parse((hub.db.prepare("SELECT payload FROM events WHERE op = 'purge'").get() as { payload: string }).payload) as { fingerprint: string };
    const vector = { ...first.through };
    const entry = ref.split("/").at(-1)!;
    const requests: PullRequest[] = [
      { node: "", vector, limit: 500 }, // an older client: past the create, no marks
      { node: "", vector, limit: 500, withheld: [], late: 0 },
      { node: "", vector: { [hub.nodeId]: 1e9 }, limit: 500, withheld: [], late: 0 },
      { node: other.nodeId, vector, limit: 500, withheld: [], late: 0 },
      // Not even for the ids of the entry's own events: another node could have passed them on.
      { node: hub.nodeId, vector, limit: 500, have: ids.map((r) => r.event_id) } as PullRequest,
    ];
    for (const request of requests) {
      const text = JSON.stringify(servePull(hub.db, "roaming", request));
      for (const secret of ["private reason", fingerprint, entry, ...ids.map((r) => r.event_id)]) expect(text).not.toContain(secret);
    }
  });

  it("PA-8: a purge reaches a peer that got the entry from a third node", async () => {
    const hub = await setup();
    const [relay, target] = [node(), node()];
    const ref = note(hub, "erase me");
    await pull(relay, hub, "home");
    await pull(target, relay, "roaming");
    expect(bodies(target)).toEqual(["erase me"]);
    await pool(hub, "set-defaults", POOL, "--replication", "home");
    purgeEntry(context(hub, hub.humanId), ref, "r");
    await pull(target, hub, "roaming");
    expect(bodies(target).join()).not.toContain("erase me");
    expect(purgeEvents(target)).toBe(1);
  });

  it("PA-8: a notice passed on by a node that never had the entry draws nothing out of one that has it", async () => {
    const hub = await setup();
    const [home, roaming] = [node(), node()];
    const ref = note(hub, "erase me");
    await pull(home, hub, "home");
    const ids = (hub.db.prepare("SELECT event_id FROM events WHERE entry_id = ?").all(ref.split("/").at(-1)) as { event_id: string }[]).map((r) => r.event_id);
    await pool(hub, "set-defaults", POOL, "--replication", "home");
    purgeEntry(context(hub, hub.humanId), ref, "private reason");
    await pull(roaming, hub, "roaming");
    const requests: string[] = [];
    await pull(home, roaming, "home", { sent: (body) => requests.push(body) });
    expect(requests.length).toBeGreaterThan(0);
    for (const id of [...ids, ref.split("/").at(-1)!]) expect(requests.join()).not.toContain(id);
    // The home node erased its copy all the same, and the roaming one never sees the payload.
    expect(bodies(home).join()).not.toContain("erase me");
    await pull(roaming, hub, "roaming");
    expect(JSON.stringify(roaming.db.prepare("SELECT * FROM purge_notices").all())).not.toContain("private reason");
    expect(purgeEvents(roaming)).toBe(0);
  });

  it("PA-8: a restricted purge passes through a relay that never had the entry", async () => {
    const origin = await setup();
    const [relay, target, last] = [node(), node(), node()];
    const ref = note(origin, "erase me");
    const id = ref.split("/").at(-1)!;
    await pull(target, origin, "home");
    await pull(last, target, "home");
    edit(origin, ref, "erase me, edited"); // so the copies further on have another fingerprint
    await pool(origin, "set-defaults", POOL, "--replication", "local");
    purgeEntry(context(origin, origin.humanId), ref, "private reason");
    await pull(relay, origin, "home");
    await pull(target, relay, "home");
    await pull(last, target, "home");
    expect(purgeEvents(relay)).toBe(0);
    const everything = (f: Fixture) => JSON.stringify([f.db.prepare("SELECT * FROM events").all(), f.db.prepare("SELECT * FROM entries").all(), f.db.prepare("SELECT * FROM purge_notices").all()]);
    for (const f of [relay, target, last]) for (const secret of ["erase me", "private reason"]) expect(everything(f)).not.toContain(secret);
    const stub = (f: Fixture) => f.db.prepare("SELECT kind, slug, title, body, status, purged_at, purge_fingerprint, created_hlc, content_rev FROM entries WHERE entry_id = ?").get(id) as Record<string, unknown>;
    for (const f of [target, last]) {
      const erased = { ...stub(origin), purge_fingerprint: requestHash({ title: "erase me", body: "erase me" }) };
      expect(stub(f)).toEqual(erased);
      rebuild(f.db);
      expect(stub(f)).toEqual(erased);
    }
    // Lifted again, the full event replaces the notice on every node.
    await pool(origin, "set-defaults", POOL, "--replication", "unset");
    for (const [to, from] of [[relay, origin], [target, relay], [last, target]] as const) await pull(to, from, "home");
    for (const f of [relay, target, last]) {
      expect(f.db.prepare("SELECT payload, payload_stripped FROM events WHERE op = 'purge'").all()).toEqual(origin.db.prepare("SELECT payload, payload_stripped FROM events WHERE op = 'purge'").all());
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM purge_notices").get()).toEqual({ n: 0 });
      expect(stub(f)).toEqual(stub(origin));
      rebuild(f.db);
      expect(stub(f)).toEqual(stub(origin));
    }
  });

  it("PA-8: an entry that arrives after its purge notice is erased in the same pull", async () => {
    const origin = await setup();
    const [stale, target] = [node(), node()];
    const ref = note(origin, "erase me");
    await pull(stale, origin, "home");
    await pool(origin, "set-defaults", POOL, "--replication", "local");
    purgeEntry(context(origin, origin.humanId), ref, "r");
    await pull(target, origin, "home");
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    // `stale` has not heard of the default or the purge yet.
    await pull(target, stale, "home");
    expect(JSON.stringify(target.db.prepare("SELECT payload FROM events").all())).not.toContain("erase me");
    expect(purgeEvents(target)).toBe(1);
  });

  it("PA-8: a signed purge notice is checked against the entry, and a forged one erases nothing", async () => {
    const origin = await setup();
    const target = node();
    const signing = { ...context(origin, origin.humanId), flags: new Map([["signed_events", true]]) };
    // The erased entry's hashed id sorts between those of the kept ones, so the order of the notices cannot matter.
    const sha = (r: string) => createHash("sha256").update(r.split("/").at(-1)!).digest("hex");
    const [before, ref, after] = ["a", "b", "c"].map((title) => note(origin, title)).sort((a, b) => (sha(a) < sha(b) ? -1 : 1)) as [string, string, string];
    const textOf = (r: string) => (origin.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(r.split("/").at(-1)) as { body: string }).body;
    const kept = [textOf(before), textOf(after)].sort();
    await pull(target, origin, "home");
    await pool(origin, "set-defaults", POOL, "--replication", "local");
    purgeEntry(signing, ref, "r");
    const key = origin.db.prepare("SELECT node_id, public_key, first_signed_seq FROM node_keys").get() as { node_id: string; public_key: string; first_signed_seq: number };
    target.db.prepare("INSERT INTO node_keys (node_id, public_key, first_signed_seq, first_seen_at) VALUES (?, ?, ?, ?)").run(key.node_id, key.public_key, key.first_signed_seq, now());
    const real = servePull(origin.db, "home", { node: "", vector: {}, limit: 500 }).purge_notices![0]!;
    const unsigned = { signature: null, publicKey: null, payloadHash: null, prevHash: null };
    const peer = { peerId: "p", name: "p", url: "http://127.0.0.1:1", outgoingToken: "t" };
    target.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES ('p', 'p', ?, 'home', 'h', ?)").run(peer.url, now());
    const deliver = (notices: unknown) =>
      pullFromPeer(target.db, target.nodeId, peer, (async () => new Response(JSON.stringify({ events: [], through: {}, more: false, purge_notices: notices }))) as typeof fetch);
    const forged = [before, after].flatMap((r) => [{ ...real, entryId: sha(r) }, { ...real, ...unsigned, entryId: sha(r) }]);
    expect((await deliver([...forged, { ...real, hlc: 1 }, null, "x"])).rejected).toBe(4);
    expect((await deliver("not a list")).rejected).toBe(4); // all kept, still refused
    expect(bodies(target).sort()).toEqual(["a", "b", "c"]);
    expect((await deliver([real])).pulled).toBe(1);
    expect(bodies(target).sort()).toEqual(["", ...kept]);
    rebuild(target.db); // verifies the stored signature without the payload
    expect(bodies(target).sort()).toEqual(["", ...kept]);

    // The full event must be the one the notice announced, and pass its own check.
    const row = origin.db.prepare("SELECT * FROM events WHERE op = 'purge'").get() as Parameters<typeof toWireEvent>[0];
    const full = toWireEvent(row);
    expect(() => applyEvent(target.db, { ...full, payload: { ...full.payload, fingerprint: "forged" } })).toThrow(/Payload hash mismatch/);
    expect(() => applyEvent(target.db, { ...full, entryId: after.split("/").at(-1)! })).toThrow(/does not match its notice/);
    expect(applyEvent(target.db, full).outcome).toBe("fast-forward");
    expect(applyEvent(target.db, full).outcome).toBe("already-known");
  });

  /** A target that knows of a purge through a relay, and a stale peer that still has the entry. */
  async function noticedBeforeEntry() {
    const origin = await setup();
    const [stale, target] = [node(), node()];
    const ref = note(origin, "erase me");
    await pull(stale, origin, "home");
    note(stale, "later"); // so the entry is not on the stale peer's last page
    await pool(origin, "set-defaults", POOL, "--replication", "local");
    purgeEntry(context(origin, origin.humanId), ref, "r");
    await pull(target, origin, "home");
    const id = ref.split("/").at(-1)!;
    const original = toWireEvent(stale.db.prepare("SELECT * FROM events WHERE entry_id = ? AND op = 'create'").get(id) as Parameters<typeof toWireEvent>[0]);
    const leftovers = () => JSON.stringify(["entries", "events", "sync_rejections"].map((table) => target.db.prepare(`SELECT * FROM ${table}`).all()));
    return { stale, target, id, original, leftovers };
  }

  it("PA-8: content already known to be purged is not kept by a page whose pull then fails", async () => {
    const { stale, target, id, leftovers } = await noticedBeforeEntry();
    const arrived = () => target.db.prepare("SELECT 1 FROM events WHERE entry_id = ? AND op = 'create'").get(id) !== undefined;
    expect(arrived()).toBe(false);
    const failing = pull(target, stale, "home", {
      limit: 1,
      before: () => {
        if (arrived()) throw new TypeError("fetch failed");
      },
    });
    await expect(failing).rejects.toThrow("fetch failed");
    expect(arrived()).toBe(true); // the page with the entry was committed
    expect(leftovers()).not.toContain("erase me");
    expect(target.db.prepare("SELECT title, body FROM entries WHERE entry_id = ?").get(id)).toEqual({ title: "[purged]", body: "" });
    expect(searchHits(target, "erase")).toBe(0);
  });

  it.each(["applies now", "is refused again"])("PA-8: a kept item for an entry already known to be purged is erased when its retry %s", async (outcome) => {
    const { stale, target, original, leftovers } = await noticedBeforeEntry();
    await pull(target, stale, "home", { failOn: 1 }).catch(() => undefined); // registers the peer, stores nothing
    const item = outcome === "applies now" ? original : { ...original, hlc: "not a clock" };
    target.db
      .prepare("INSERT INTO sync_rejections (peer_node, event_id, origin_node, origin_seq, entry_id, raw, reason, first_rejected_at, last_rejected_at) VALUES (?, ?, ?, ?, ?, ?, 'r', 't', 't')")
      .run(stale.nodeId, original.eventId, original.originNode, original.originSeq, original.entryId, JSON.stringify(item));
    expect(leftovers()).toContain("erase me");
    await expect(pull(target, stale, "home", { failOn: 1 })).rejects.toThrow("fetch failed");
    expect(leftovers()).not.toContain("erase me");
  });

  it.each(sealedProviders)("PA-8: a restricted purge in a sealed pool travels encrypted, to enrolled nodes only, also through a relay ($name provider)", async (provider) => {
    const hub = await setup();
    const [relay, target] = [node(), node()];
    await pull(relay, hub, "roaming"); // the grant, but never the entry
    const ref = note(hub, "erase me");
    const id = ref.split("/").at(-1)!;
    await pull(target, hub, "roaming");
    const key = randomBytes(32);
    const [from, via, to] = [seal(hub, key, provider), seal(relay, key, provider), seal(target, key, provider)];
    await pool(hub, "set-defaults", POOL, "--replication", "home");
    from.store.withPool(POOL_ID, (db) => purgeEntry({ ...context(hub, hub.humanId), db }, ref, "private reason"));
    const purge = from.store.withPool(POOL_ID, (db) => db.prepare("SELECT event_id, hlc FROM events WHERE op = 'purge'").get()) as { event_id: string; hlc: string };
    const secrets = [purge.event_id, purge.hlc, id, createHash("sha256").update(id).digest("hex"), "private reason", "erase me"];

    const serve = (server: Sealed, client: Fixture, role: NodeRole, req: PullRequest) => servePull(server.db, role, { ...req, node: client.nodeId }, server.keys, server.store);
    const sealedPull = async (client: Sealed, server: Sealed, role: NodeRole) => {
      const peer = { peerId: server.nodeId, name: server.nodeId, url: "http://127.0.0.1:1", outgoingToken: "t" };
      const responses: ReturnType<typeof serve>[] = [];
      const transport = (async (_url: unknown, init?: RequestInit) => {
        const response = serve(server, client, role, JSON.parse(String(init?.body)) as PullRequest);
        responses.push(response);
        return new Response(JSON.stringify(response));
      }) as typeof fetch;
      const outcome = await pullFromPeer(client.db, client.nodeId, peer, transport, client.keys, client.store);
      expect(outcome.rejected).toBe(0);
      return responses.at(-1)!;
    };
    /** The response has one notice, and nothing of it can be read outside the envelope. */
    const expectOnlyCiphertext = (response: ReturnType<typeof serve>) => {
      expect(response.purge_notices).toHaveLength(1);
      expect(Object.keys(response.purge_notices![0]!).sort()).toEqual(["envelope", "event_id", "pool_id", "sealed"]);
      for (const secret of secrets) expect(JSON.stringify(response)).not.toContain(secret);
      for (const field of [hub.nodeId, hub.humanId, deterministicId("scope", SCOPE)]) expect(JSON.stringify(response.purge_notices)).not.toContain(field);
    };

    expect(serve(from, relay, "roaming", { node: "", vector: {}, limit: 500 }).purge_notices).toBeUndefined();
    enroll(hub, relay);
    expectOnlyCiphertext(await sealedPull(via, from, "roaming"));
    await sealedPull(via, from, "roaming"); // sent again under another envelope, kept once
    const notices = (db: Database.Database) => (db.prepare("SELECT COUNT(*) AS n FROM purge_notices").get() as { n: number }).n;
    expect(notices(relay.db)).toBe(0); // never in the unencrypted database
    expect(via.store.withPool(POOL_ID, notices)).toBe(1);

    expect(serve(via, target, "home", { node: "", vector: {}, limit: 500 }).purge_notices).toBeUndefined();
    enroll(relay, target);
    expectOnlyCiphertext(await sealedPull(to, via, "home"));
    const left = to.store.withPool(POOL_ID, (db) => JSON.stringify([db.prepare("SELECT title, body FROM entries").all(), db.prepare("SELECT payload FROM events").all()]));
    expect(left).toContain("[purged]");
    for (const secret of ["erase me", "private reason"]) expect(left).not.toContain(secret);

    // Lifted again, the full event replaces the notice in the sealed file.
    await pool(hub, "set-defaults", POOL, "--replication", "unset");
    await sealedPull(via, from, "roaming");
    expect(via.store.withPool(POOL_ID, notices)).toBe(0);
    expect(via.store.withPool(POOL_ID, (db) => JSON.stringify(db.prepare("SELECT payload FROM events WHERE op = 'purge'").all()))).toContain("private reason");
    for (const f of [from, via, to]) f.store.close();
  });

  it.each(sealedProviders)("PA-8: an event id in the main database does not let a bound peer deliver an unsigned sealed notice ($name provider)", async (provider) => {
    const w = await purgedEntry(provider);
    const target = (await w.receiver()) as Sealed;
    await pullContent(target, w.stale);
    const known = target.db.prepare("SELECT event_id, scope_id, hlc FROM events WHERE op = 'acl' LIMIT 1").get() as { event_id: string; hlc: string };
    const notice = {
      eventId: known.event_id, schemaVersion: 1, originNode: newId(), originSeq: 1, hlc: known.hlc, scopeId: deterministicId("scope", SCOPE),
      entryId: createHash("sha256").update(w.id).digest("hex"), rev: makeRev(1, known.event_id), clientId: newId(),
    };
    target.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at, remote_node_id, remote_public_key) VALUES ('b', 'b', 'http://127.0.0.1:1', 'home', 'b', ?, ?, 'key')").run(now(), newId());
    const item = { sealed: true, pool_id: POOL_ID, event_id: "e", envelope: encryptSealed(Buffer.from(JSON.stringify(notice)), w.key, "e") };
    const outcome = await pullFromPeer(
      target.db, target.nodeId, { peerId: "b", name: "b", url: "http://127.0.0.1:1", outgoingToken: "t" },
      (async () => new Response(JSON.stringify({ events: [], through: {}, more: false, purge_notices: [item] }))) as typeof fetch, target.keys, target.store,
    );
    expect(outcome).toMatchObject({ pulled: 0, rejected: 1 });
    const state = onContent(target, (db) => [db.prepare("SELECT body FROM entries").all(), db.prepare("SELECT * FROM purge_notices").all()]);
    expect(state).toEqual([[{ body: "secret two" }], []]);
    w.close(target, ...w.all);
  });

  it.each(sealedProviders)("PA-8: a sealed notice that could not be verified is tried again on a pull from any peer ($name provider)", async (provider) => {
    const w = await purgedEntry(provider);
    const target = (await w.receiver()) as Sealed;
    const pending = () => target.db.prepare("SELECT pool_id FROM sealed_notice_retries").all();
    const body = () => onContent(target, (db) => db.prepare("SELECT body FROM entries").get());
    await pullContent(target, w.stale);
    expect(pending()).toEqual([]);
    expect((await pullContent(target, w.relay)).rejected).toBe(1); // no key for the origin yet
    expect(pending()).toEqual([{ pool_id: POOL_ID }]);
    expect(body()).toEqual({ body: "secret two" });

    w.trust(target);
    // The pool cannot be opened: the pull goes on, and the notice is not given up.
    target.store.close();
    target.keys.remove(POOL_ID);
    await pullContent(target, w.empty);
    expect(pending()).toEqual([{ pool_id: POOL_ID }]);
    target.keys.store(POOL_ID, w.key);
    expect((await pullContent(target, w.empty)).rejected).toBe(0);
    expect(body()).toEqual({ body: "" });
    expect(pending()).toEqual([]);

    target.store.close(); // with nothing to try again, a pull leaves the pool locked
    await pullContent(target, w.empty);
    expect(target.store.isUnlocked(POOL_ID)).toBe(false);
    w.close(target, ...w.all);
  });

  it.each(sealedProviders)("PA-8: an unencrypted notice for a pool sealed here is kept in the sealed file and tried again on a pull from any peer ($name provider)", async (provider) => {
    const w = await purgedEntry(provider);
    const target = (await w.receiver()) as Sealed;
    const pending = () => target.db.prepare("SELECT pool_id FROM sealed_notice_retries").all();
    const body = () => onContent(target, (db) => db.prepare("SELECT body FROM entries").get());
    const noticeCount = (db: Database.Database) => (db.prepare("SELECT COUNT(*) AS n FROM purge_notices").get() as { n: number }).n;
    await pullContent(target, w.stale);
    expect(pending()).toEqual([]);

    // A relay that does not know the pool is sealed passes the notice on as it got it.
    const { notice } = onContent(w.relay, (db) => db.prepare("SELECT notice FROM purge_notices").get()) as { notice: string };
    const outcome = await pullFromPeer(
      target.db, target.nodeId, { peerId: w.stale.nodeId, name: w.stale.nodeId, url: "http://127.0.0.1:1", outgoingToken: "t" },
      (async () => new Response(JSON.stringify({ events: [], through: {}, more: false, purge_notices: [JSON.parse(notice)] }))) as typeof fetch, target.keys, target.store,
    );
    expect(outcome).toMatchObject({ pulled: 0, rejected: 1 }); // no key for the origin yet
    expect(noticeCount(target.db)).toBe(0); // never in the unencrypted database
    expect(onContent(target, noticeCount)).toBe(1);
    expect(pending()).toEqual([{ pool_id: POOL_ID }]);
    expect(body()).toEqual({ body: "secret two" });

    w.trust(target);
    expect((await pullContent(target, w.empty)).rejected).toBe(0);
    expect(body()).toEqual({ body: "" });
    expect(pending()).toEqual([]);
    w.close(target, ...w.all);
  });

  it.each(
    sealedProviders.flatMap((provider) =>
      (["the notice is stored", "the entry arrives after its notice", "a refused entry is retried after its notice"] as const).map((when) => ({ name: provider.name, provider, when })),
    ),
  )("PA-8: a page rolled back after $when keeps the sealed pool marked for the next pull ($name provider)", async ({ provider, when }) => {
    const w = await purgedEntry(provider);
    const target = (await w.receiver()) as Sealed;
    const pending = () => target.db.prepare("SELECT pool_id FROM sealed_notice_retries").all();
    const body = () => onContent(target, (db) => db.prepare("SELECT body FROM entries").get());
    const noticeCount = () => onContent(target, (db) => db.prepare("SELECT COUNT(*) AS n FROM purge_notices").get());
    const fail = (sql: string) => target.db.exec(`CREATE TEMP TRIGGER fail_page ${sql} BEGIN SELECT RAISE(ABORT, 'page failed'); END`);

    if (when === "the notice is stored") {
      await pullContent(target, w.stale);
      // An unsealed blocker on the same page: refreshing its scope's signals is the last step before the commit.
      expect(scope(w.relay, "add", "notes")).toBe(0);
      writeEntry(context(w.relay, w.relay.humanId), { scope: "notes", kind: "journal", significance: "blocker", title: "h", summary: "h", body: "h" } as Parameters<typeof writeEntry>[1]);
      fail("BEFORE INSERT ON signals");
      await expect(pullContent(target, w.relay)).rejects.toThrow("page failed");
    } else if (when === "the entry arrives after its notice") {
      await pullContent(target, w.relay);
      expect(pending()).toEqual([]);
      fail("BEFORE INSERT ON sync_state");
      await expect(pullContent(target, w.stale)).rejects.toThrow("page failed");
    } else {
      target.store.close();
      target.keys.remove(POOL_ID);
      expect((await pullContent(target, w.stale)).rejected).toBeGreaterThan(0);
      target.keys.store(POOL_ID, w.key);
      await pullContent(target, w.relay);
      expect(pending()).toEqual([]);
      fail("BEFORE DELETE ON sync_rejections");
      await expect(pullContent(target, w.stale)).rejects.toThrow("page failed");
    }
    target.db.exec("DROP TRIGGER fail_page");
    // The sealed file committed on its own: the entry is readable beside its unverified notice.
    expect(noticeCount()).toEqual({ n: 1 });
    expect(JSON.stringify(body())).toContain("secret");
    expect(pending()).toEqual([{ pool_id: POOL_ID }]);

    w.trust(target);
    expect((await pullContent(target, w.empty)).rejected).toBe(0);
    expect(body()).toEqual({ body: "" });
    expect(pending()).toEqual([]);
    w.close(target, ...w.all);
  });

  it.each([{ name: "unsealed", provider: undefined, runs: 25 }, ...sealedProviders.map((provider) => ({ name: provider.name, provider, runs: 12 }))])(
    "PA-8: property: a purge converges whatever order its notice, its entry and the origin's key arrive in ($name)",
    async ({ provider, runs }) => {
      const w = await purgedEntry(provider);
      const servers = { stale: w.stale, relay: w.relay, empty: w.empty };
      const step = fc.oneof(
        { weight: 5, arbitrary: fc.record({ from: fc.constantFrom("stale" as const, "relay" as const, "empty" as const), limit: fc.constantFrom(1, 2, 3, 500), failOn: fc.integer({ min: 0, max: 4 }) }) },
        { weight: 1, arbitrary: fc.constant("trust" as const) },
      );
      const schedule = fc.array(step, { maxLength: 6 });
      const complete = (from: "stale" | "relay") => ({ from, limit: 500, failOn: 0 });
      const run = async (steps: (typeof step extends fc.Arbitrary<infer T> ? T : never)[]) => {
        const target = await w.receiver();
        const missing = new Set<"stale" | "relay">(["stale", "relay"]);
        for (const s of steps) {
          if (s === "trust") {
            w.trust(target);
            continue;
          }
          const failed = await pullContent(target, servers[s.from], s).then(() => false, (err: Error) => {
            expect(err.message).toBe("fetch failed");
            return true;
          });
          if (!failed && s.from !== "empty") missing.delete(s.from);
        }
        // Heal: the key, then only the peers not yet heard out, then one that has nothing for the pool.
        w.trust(target);
        for (const from of missing) await pullContent(target, servers[from]);
        await pullContent(target, w.empty);
        const row = () => onContent(target, (db) => db.prepare("SELECT kind, slug, title, summary, body, status, purged_at, content_rev, created_hlc FROM entries WHERE entry_id = ?").get(w.id));
        const check = (use: () => unknown) => {
          const live = use();
          onContent(target, (db) => rebuild(db));
          expect(use()).toEqual(live);
          return live;
        };
        const erased = check(row);
        expect(erased).toMatchObject({ title: "[purged]", body: "" });
        const left = () => JSON.stringify([target.db, ...(target.store ? [undefined] : [])].map((db) => (db ? ["events", "sync_rejections", "entries"].map((t) => db.prepare(`SELECT * FROM ${t}`).all()) : onContent(target, (sealed) => ["events", "entries"].map((t) => sealed.prepare(`SELECT * FROM ${t}`).all())))));
        expect(left()).not.toMatch(/secret|private reason/);
        const stripped = onContent(target, (db) => db.prepare("SELECT DISTINCT payload FROM events WHERE entry_id = ? AND op != 'purge'").all(w.id));
        expect(stripped).toEqual([{ payload: '{"purged":true}' }]);

        await pullContent(target, w.lifted);
        const full = check(() => [row(), w.fingerprintOf(target)]);
        expect(full).toEqual([erased, w.fingerprint]);
        expect(onContent(target, (db) => db.prepare("SELECT COUNT(*) AS n FROM purge_notices").get())).toEqual({ n: 0 });
        w.close(target);
        return erased;
      };
      await fc.assert(
        fc.asyncProperty(schedule, schedule, async (a, b) => {
          expect(await run(a)).toEqual(await run(b));
        }),
        // Key before the notice, and key after the notice with nothing more from the relay.
        { numRuns: runs, examples: [[["trust", complete("stale"), complete("relay")], [complete("stale"), complete("relay"), "trust"]]] },
      );
      w.close(...w.all);
    },
    60_000,
  );

  it("PA-8: sealing a pool moves the notices of its scopes into the sealed file", async () => {
    const hub = await setup();
    const relay = node();
    const ref = note(hub, "erase me");
    await pool(hub, "set-defaults", POOL, "--replication", "home");
    purgeEntry(context(hub, hub.humanId), ref, "r");
    await pull(relay, hub, "roaming");
    const notices = (db: Database.Database) => db.prepare("SELECT * FROM purge_notices").all();
    const before = notices(relay.db);
    expect(before).toHaveLength(1);
    const store = new SealedPoolStore(relay.db, relay.dataDir, new TestKeyProvider(), sealedProviders[0]!.make(), 1);
    const file = store.seal(POOL_ID, relay.nodeId);
    relay.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(file, POOL_ID);
    expect(notices(relay.db)).toEqual([]);
    expect(store.withPool(POOL_ID, notices)).toEqual(before);
    expect(relay.db.prepare("SELECT pool_id FROM sealed_notice_retries").all()).toEqual([{ pool_id: POOL_ID }]);
    store.close();
  });

  it("PA-8: a delayed page shows downstream nodes nothing before its gaps are on record", async () => {
    const [origin, relay, last] = [await setup(), node(), node()];
    await pull(relay, origin, "home");
    await pull(last, relay, "home");
    await pool(origin, "create", "pool-ops"); // allowed, before the withheld note
    await pool(origin, "set-defaults", POOL, "--replication", "local");
    const ref = note(origin, "one");
    await pool(origin, "create", "pool-notes"); // allowed, after it
    await pull(relay, origin, "home", {
      answered: (request) =>
        request === 1
          ? pull(relay, origin, "home", { limit: 1, failOn: 2 }).catch(() => undefined) // a smaller page is stored first
          : undefined,
      before: async (request) => {
        if (request !== 2) return; // between the delayed page and the retry
        await pull(last, relay, "home");
        await pool(origin, "set-defaults", POOL, "--replication", "unset");
      },
    });
    await pull(last, relay, "home");
    edit(origin, ref, "one, edited");
    await pull(relay, origin, "home");
    await pull(last, relay, "home");
    for (const f of [relay, last]) {
      expect(bodies(f)).toEqual(["one, edited"]);
      expect(deferred(f)).toBe(0);
    }
  });

  it.each([1, 500])("PA-8: withheld history also reaches a peer behind a relay (%i events a page)", async (limit) => {
    const [origin, relay, target, last] = [await setup(), node(), node(), node()];
    const sync = async () => {
      await pull(relay, origin, "home", { limit });
      await pull(target, relay, "roaming", { limit });
      await pull(last, target, "roaming", { limit });
    };
    await pool(origin, "set-defaults", POOL, "--replication", "local");
    const ref = note(origin, "one");
    await pool(origin, "create", "pool-ops"); // a later event that is allowed, so every cursor passes the note
    await sync();
    expect([relay, target, last].map(bodies)).toEqual([[], [], []]);
    await pool(origin, "set-defaults", POOL, "--replication", "unset");
    await sync();
    edit(origin, ref, "one, edited");
    await sync();
    for (const f of [relay, target, last]) {
      expect(bodies(f)).toEqual(["one, edited"]);
      expect([marks(f), deferred(f)]).toEqual([0, 0]);
      expect((await pull(target, relay, "roaming", { limit })).pulled).toBe(0);
    }
  });

  it("PA-8: a requester without a late cursor is not kept in a loop", async () => {
    const [origin, relay] = [await setup(), node()];
    await pool(origin, "set-defaults", POOL, "--replication", "local");
    for (const title of ["one", "two", "three"]) note(origin, title);
    await pull(relay, origin, "home");
    await pool(origin, "set-defaults", POOL, "--replication", "unset");
    await pull(relay, origin, "home");
    expect((relay.db.prepare("SELECT COUNT(*) AS n FROM late_events").get() as { n: number }).n).toBeGreaterThan(1);
    const { through } = servePull(relay.db, "home", { node: "", vector: {}, limit: 500 });
    expect(servePull(relay.db, "home", { node: "", vector: through, limit: 1 })).toEqual({ events: [], through: {}, more: false });
  });

  it("PA-8: a delayed catch-up response does not clear a mark set by a newer restriction", async () => {
    const hub = await setup();
    const target = node();
    await pool(hub, "set-defaults", POOL, "--replication", "local");
    note(hub, "one");
    await pull(target, hub, "home");
    await pool(hub, "set-defaults", POOL, "--replication", "unset");
    let late: string | undefined;
    await pull(target, hub, "home", {
      // This response, "caught up, clear the mark", is held back while other pulls run to the end.
      answered: (request) =>
        request === 1
          ? (async () => {
              await pull(target, hub, "home");
              expect(marks(target)).toBe(0);
              await pool(hub, "set-defaults", POOL, "--replication", "local");
              late = note(hub, "two");
              await pull(target, hub, "home");
              expect(marks(target)).toBe(1);
            })()
          : undefined,
    });
    expect(marks(target)).toBe(1);
    await pool(hub, "set-defaults", POOL, "--replication", "unset");
    edit(hub, late!, "two, edited");
    await pull(target, hub, "home");
    expect(bodies(target)).toEqual(bodies(hub));
    expect([marks(target), deferred(target)]).toEqual([0, 0]);
  });

  it("PA-8: property: filtering, relaying, purging and lifting defaults in any order converge on three nodes", async () => {
    const op = fc.oneof(
      { weight: 3, arbitrary: fc.record({ do: fc.constantFrom("note", "relay note"), n: fc.nat() }) },
      { weight: 3, arbitrary: fc.record({ do: fc.constantFrom("edit", "purge"), n: fc.nat() }) },
      { weight: 3, arbitrary: fc.record({ do: fc.constantFrom("local", "home", "unset"), n: fc.nat() }) },
      { weight: 6, arbitrary: fc.record({ do: fc.constantFrom("pull relay", "pull target", "pull origin"), n: fc.integer({ min: 1, max: 4 }) }) },
    );
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 6, maxLength: 24 }), async (ops) => {
        const [origin, relay, target] = [node(), node(), node()];
        const human = context(origin, origin.humanId);
        const scopeId = deterministicId("scope", SCOPE);
        appendAclEvent(human, scopeId, { action: "scope_create", name: SCOPE, kind: "project", replication: "all", vendor_policy: "any" });
        appendAclEvent(human, POOL_ID, { action: "pool_create", name: POOL, description: "" });
        appendAclEvent(human, POOL_ID, { action: "pool_grant", scope_id: scopeId, level: "write" });
        await pull(relay, origin, "home");
        const live: string[] = [];
        const erased: string[] = [];
        const setDefault = (value: string | null) => appendAclEvent(human, POOL_ID, { action: "pool_defaults_set", defaults: { replication: value } });
        for (const [i, step] of ops.entries()) {
          const at = live.length ? step.n % live.length : -1;
          if (step.do === "note") live.push(note(origin, `note ${i}`));
          else if (step.do === "relay note") note(relay, `relay ${i}`);
          else if (step.do === "edit" && at >= 0) edit(origin, live[at]!, `edit ${i}`);
          else if (step.do === "purge" && at >= 0) {
            const [ref] = live.splice(at, 1);
            purgeEntry(human, ref!, "r");
            erased.push(ref!.split("/").at(-1)!);
          }
          else if (step.do === "pull relay") await pull(relay, origin, "home", { limit: step.n });
          else if (step.do === "pull target") await pull(target, relay, "roaming", { limit: step.n });
          else if (step.do === "pull origin") await pull(origin, relay, "home", { limit: step.n });
          else if (["local", "home", "unset"].includes(step.do)) setDefault(step.do === "unset" ? null : step.do);
        }
        // Whatever the default is now, a purge erases the entry everywhere.
        await pull(relay, origin, "home");
        await pull(target, relay, "roaming");
        for (const f of [relay, target]) {
          const rows = f.db.prepare("SELECT entry_id, payload FROM events WHERE op != 'purge'").all() as { entry_id: string; payload: string }[];
          for (const row of rows) if (erased.includes(row.entry_id)) expect(row.payload).toBe('{"purged":true}');
        }
        setDefault(null);
        // Twice: the relay learns that the default is lifted, then the origin can get the relay's own notes.
        for (let round = 0; round < 2; round++) {
          await pull(relay, origin, "home");
          await pull(origin, relay, "home");
          await pull(target, relay, "roaming");
        }
        const state = (f: Fixture) => f.db.prepare("SELECT entry_id, kind, body, status, purged_at, purge_fingerprint FROM entries ORDER BY entry_id").all();
        for (const f of [relay, target]) {
          expect(state(f)).toEqual(state(origin));
          rebuild(f.db);
          expect(state(f)).toEqual(state(origin));
        }
        for (const f of [origin, relay, target]) {
          expect([marks(f), deferred(f)]).toEqual([0, 0]);
          f.db.close();
        }
      }),
      {
        numRuns: 150,
        // The shortest case the version without `late_events` failed: the relay gets the note after serving past it.
        examples: [[[{ do: "note", n: 0 }, { do: "local", n: 0 }, { do: "pull relay", n: 1 }, { do: "local", n: 0 }, { do: "pull target", n: 1 }, { do: "pull relay", n: 1 }, { do: "pull relay", n: 1 }]]],
      },
    );
  }, 60_000); // each run creates three databases on disk

  it.each([1, 2, 500])("PA-8: withheld history is sent once the default is lifted, so later edits apply (%i events a page)", async (limit) => {
    const hub = await setup();
    const target = node();
    const early = note(hub, "early");
    await pull(target, hub, "home", { limit });
    await pool(hub, "set-defaults", POOL, "--replication", "local");
    edit(hub, early, "early, edited while withheld");
    const refs = ["one", "two", "three"].map((title) => note(hub, title));
    await pull(target, hub, "home", { limit });
    await pull(target, hub, "home", { limit });
    expect(bodies(target)).toEqual(["early"]);
    expect(marks(target)).toBe(1);

    await pool(hub, "set-defaults", POOL, "--replication", "unset");
    edit(hub, refs[0]!, "one, edited");
    edit(hub, early, "early, edited again");
    // The first response is served and then lost: nothing may be marked as sent by that.
    await expect(pull(target, hub, "home", { limit, failOn: 1 })).rejects.toThrow("fetch failed");
    expect(marks(target)).toBe(1);
    await pull(target, hub, "home", { limit });
    expect(bodies(target)).toEqual(bodies(hub));
    expect(deferred(target)).toBe(0);
    expect(marks(target)).toBe(0);
    expect((await pull(target, hub, "home", { limit })).pulled).toBe(0);
  });

  it("PA-8: a default restored halfway through the catch-up withholds the rest, and nothing is lost", async () => {
    const hub = await setup();
    const target = node();
    await pool(hub, "set-defaults", POOL, "--replication", "local");
    for (const title of ["one", "two", "three"]) note(hub, title);
    await pull(target, hub, "home");
    await pool(hub, "set-defaults", POOL, "--replication", "unset");
    await pull(target, hub, "home", {
      limit: 1,
      before: (request) => {
        if (request === 2) {
          appendAclEvent(context(hub, hub.humanId), POOL_ID, { action: "pool_defaults_set", defaults: { replication: "local" } });
        }
      },
    });
    expect(bodies(target)).toEqual(["one"]);
    expect(marks(target)).toBe(1);
    await pool(hub, "set-defaults", POOL, "--replication", "unset");
    await pull(target, hub, "home");
    expect(bodies(target)).toEqual(bodies(hub));
    expect(marks(target)).toBe(0);
  });

  it("PA-8: the catch-up works through the sync listener", async () => {
    const hub = await setup();
    const target = node();
    const token = "test-token";
    hub.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES ('t', 'target', 'http://127.0.0.1:1', 'roaming', ?, ?)").run(createHash("sha256").update(token).digest("hex"), now());
    const server = await startSyncServer({ db: hub.db, nodeId: hub.nodeId, listen: "127.0.0.1:0" });
    try {
      target.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES ('hub', 'hub', 'http://127.0.0.1:1', 'home', 'h', ?)").run(now());
      const httpPull = () => pullFromPeer(target.db, target.nodeId, { peerId: "hub", name: "hub", url: `http://127.0.0.1:${server.port}`, outgoingToken: token });
      await pool(hub, "set-defaults", POOL, "--replication", "home");
      const ref = note(hub, "one");
      await httpPull();
      expect(bodies(target)).toEqual([]);
      await pool(hub, "set-defaults", POOL, "--replication", "unset");
      edit(hub, ref, "one, edited");
      await httpPull();
      expect(bodies(target)).toEqual(["one, edited"]);
      await pool(hub, "set-defaults", POOL, "--replication", "home");
      purgeEntry(context(hub, hub.humanId), ref, "r");
      await httpPull();
      expect(purgeEvents(target)).toBe(1);
      expect(bodies(target).join()).not.toContain("one, edited");
    } finally {
      await server.close();
    }
  });

  it("PA-8: a version 31 database gains the tables that track withheld events", () => {
    const f = node();
    f.db.exec("DROP TABLE sync_withheld; DROP TABLE late_events; DROP TABLE sync_late; DROP TABLE purge_notices; DROP TABLE sealed_notice_retries;");
    f.db.pragma("user_version = 31");
    f.db.close();
    const migrated = openDatabase(join(f.dataDir, "ctxd.db"));
    for (const table of ["sync_withheld", "late_events", "sync_late", "purge_notices", "sealed_notice_retries"]) expect(migrated.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    migrated.close();
  });
});

describe("overlap rows and policy changes (PA-8, CL-4, RP-AC-5)", () => {
  const overlaps = (db: Database.Database): unknown[] => db.prepare("SELECT * FROM claim_overlaps ORDER BY task_id, other_task_id").all();
  const policies = (db: Database.Database): string[] => (db.prepare("SELECT DISTINCT policy FROM claim_overlaps").all() as { policy: string }[]).map((r) => r.policy);

  it("PA-8: a rebuild keeps the policy a claim was made under when a default or the scope's own policy changes later", async () => {
    const f = await setup();
    expect(overlapCode(f, f.agent)).toBeUndefined();
    const before = overlaps(f.db);
    expect(policies(f.db)).toEqual(["warn"]);
    await pool(f, "set-defaults", POOL, "--intent-policy", "strict");
    scope(f, "set", SCOPE, "--intent-policy", "strict");
    rebuild(f.db);
    expect(overlaps(f.db)).toEqual(before);
    rebuild(f.db);
    expect(overlaps(f.db)).toEqual(before);
  });

  it("PA-8: an overlap takes the later claim's time and policy when the earlier claim arrives last", () => {
    const f = node();
    const scopeId = deterministicId("scope", SCOPE);
    const send = (physical: number, entryId: string, payload: Record<string, unknown>, rest: Partial<WireEvent> = {}) => applyEvent(f.db, { ...aclEvent(payload, physical), entryId, ...rest });
    const claim = (physical: number, taskId: string) =>
      send(physical, taskId, { holder: taskId, paths: ["src/**"], ttl_minutes: 60, session_ref: null, base_head: null, taken_over_from: null }, { scopeId, op: "claim", part: "claim" });
    send(1000, scopeId, { action: "scope_create", name: SCOPE, kind: "project", replication: "all", vendor_policy: "any" });
    applyEvent(f.db, create(2000));
    send(3000, POOL_ID, { action: "pool_grant", scope_id: scopeId, level: "write" });
    claim(20_000, "task-b");
    applyEvent(f.db, change({ intent_policy: "strict" }, 18_000));
    claim(15_000, "task-a");
    const live = overlaps(f.db);
    expect(live).toHaveLength(2);
    for (const row of live) expect(row).toMatchObject({ policy: "strict", detected_hlc: encodeHlc({ physical: 20_000, counter: 0, node: "node-a" }) });
    rebuild(f.db);
    expect(overlaps(f.db)).toEqual(live);
  });

  it("PA-8: property: complete overlap rows converge when claims, grants and policy changes arrive in any order", async () => {
    const scopeId = deterministicId("scope", SCOPE);
    const at = (physical: number, entryId: string, payload: Record<string, unknown>): WireEvent => ({ ...aclEvent(payload, physical), entryId });
    const tasks = ["01AAAAAAAAAAAAAAAAAAAAAAAA", "01BBBBBBBBBBBBBBBBBBBBBBBB", "01CCCCCCCCCCCCCCCCCCCCCCCC"];
    const claimAt = (physical: number, taskId: string, paths: string[]): WireEvent => ({
      ...at(physical, taskId, { holder: taskId, paths, ttl_minutes: 60, session_ref: null, base_head: null, taken_over_from: null }),
      scopeId,
      op: "claim",
      part: "claim",
    });
    const policyEvent = fc.oneof(
      fc.constantFrom("observe", "warn", "strict").map((v) => ({ entryId: scopeId, payload: { action: "scope_intent_policy_set", intent_policy: v } })),
      fc.constantFrom("observe", "warn", "strict", null, "bogus").map((v) => ({ entryId: POOL_ID, payload: { action: "pool_defaults_set", defaults: { intent_policy: v } } })),
      fc.constantFrom("pool_grant", "pool_revoke").map((action) => ({ entryId: POOL_ID, payload: { action, scope_id: scopeId, level: "write" } })),
    );
    const scenario = fc.uniqueArray(fc.tuple(fc.integer({ min: 10, max: 30 }), policyEvent), { minLength: 1, maxLength: 6, selector: ([t]) => t }).chain((changes) => {
      // Three overlapping claims, each with patterns in its own order, before, between and after the changes.
      const claims = [["src/**", "docs/a.md"], ["docs/**", "src/a.ts"], ["src/a.ts", "docs/a.md"]].map((paths, i) => claimAt(12_500 + i * 5000, tasks[i]!, paths));
      const events = [...claims, ...changes.map(([t, c]) => at(t * 1000, c.entryId, c.payload))];
      const order = fc.shuffledSubarray(events, { minLength: events.length, maxLength: events.length });
      return fc.tuple(order, order);
    });
    await fc.assert(
      fc.property(scenario, (orders) => {
        const results = orders.map((order) => {
          const f = node();
          applyEvent(f.db, at(1000, scopeId, { action: "scope_create", name: SCOPE, kind: "project", replication: "all", vendor_policy: "any" }));
          applyEvent(f.db, create(2000));
          for (const event of order) expect(applyEvent(f.db, event).outcome).not.toBe("deferred");
          const live = overlaps(f.db);
          expect(live).toHaveLength(6);
          rebuild(f.db);
          expect(overlaps(f.db)).toEqual(live);
          f.db.close();
          return live;
        });
        expect(results[0]).toEqual(results[1]);
      }),
      { numRuns: 40 },
    );
  }, 30_000); // each run creates two databases on disk
});
