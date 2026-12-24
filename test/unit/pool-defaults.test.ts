import { createHash } from "node:crypto";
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
import { startSyncServer } from "../../src/server/sync.js";
import { appendAclEvent } from "../../src/store/acl.js";
import { handleClaim } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import { purgeEntry } from "../../src/store/purge.js";
import { rebuild } from "../../src/store/rebuild.js";
import { addRule } from "../../src/store/review.js";
import { loadAccessSnapshot, loadClient, loadScopeByName } from "../../src/store/snapshot.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { applyEvent, type WireEvent } from "../../src/sync/apply.js";
import { pullFromPeer, servePull, type PullRequest } from "../../src/sync/pull.js";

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

/** Pulls from `hub` as its peer `name`, over persisted cursors, `limit` events a page. */
async function pull(target: Fixture, hub: Fixture, role: NodeRole, { limit = 500, failOn = 0, before = () => {} }: { limit?: number; failOn?: number; before?: (request: number) => void } = {}) {
  target.db.prepare("INSERT OR IGNORE INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES ('hub', 'hub', 'http://127.0.0.1:1', 'home', 'h', ?)").run(now());
  let requests = 0;
  const transport = (async (_url: unknown, init?: RequestInit) => {
    before(++requests);
    const { node: claimedNode, ...req } = JSON.parse(String(init?.body)) as PullRequest;
    const body = JSON.stringify(servePull(hub.db, role, { ...req, node: "", claimedNode, limit }));
    if (requests === failOn) throw new TypeError("fetch failed"); // the server answered, the response was lost
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  const outcome = await pullFromPeer(target.db, target.nodeId, { peerId: "hub", name: "hub", url: "http://127.0.0.1:1", outgoingToken: "t" }, transport);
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
const purgeEvents = (f: Fixture): number => (f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE op = 'purge'").get() as { n: number }).n;
const marks = (f: Fixture): number => (f.db.prepare("SELECT COUNT(*) AS n FROM sync_withheld").get() as { n: number }).n;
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
    } finally {
      await server.close();
    }
  });

  it("PA-8: a version 31 database gains the table that tracks withheld events", () => {
    const f = node();
    f.db.exec("DROP TABLE sync_withheld");
    f.db.pragma("user_version = 31");
    f.db.close();
    const migrated = openDatabase(join(f.dataDir, "ctxd.db"));
    expect(migrated.prepare("SELECT COUNT(*) AS n FROM sync_withheld").get()).toEqual({ n: 0 });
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

  it("PA-8: property: overlap policies converge when claims, grants and policy changes arrive in any order", async () => {
    const scopeId = deterministicId("scope", SCOPE);
    const at = (physical: number, entryId: string, payload: Record<string, unknown>): WireEvent => ({ ...aclEvent(payload, physical), entryId });
    const [early, late] = ["01AAAAAAAAAAAAAAAAAAAAAAAA", "01BBBBBBBBBBBBBBBBBBBBBBBB"];
    const claimAt = (physical: number, taskId: string): WireEvent => ({
      ...at(physical, taskId, { holder: taskId, paths: ["src/**"], ttl_minutes: 60, session_ref: null, base_head: null, taken_over_from: null }),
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
      // The claims (at 15.5 and 20.5) keep their order; policy changes land anywhere around them.
      const claims = [claimAt(15_500, early!), claimAt(20_500, late!)];
      const events = changes.map(([t, c]) => at(t * 1000, c.entryId, c.payload));
      const order = fc.array(fc.nat(), { minLength: events.length, maxLength: events.length }).map((slots) => {
        const list = [...claims];
        events.forEach((e, i) => list.splice(slots[i]! % (list.length + 1), 0, e));
        return list;
      });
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
          expect(live).toHaveLength(2);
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
