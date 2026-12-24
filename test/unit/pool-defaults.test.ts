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
import { handleClaim } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import { rebuild } from "../../src/store/rebuild.js";
import { addRule } from "../../src/store/review.js";
import { loadAccessSnapshot, loadClient, loadScopeByName } from "../../src/store/snapshot.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { applyEvent, type WireEvent } from "../../src/sync/apply.js";
import { servePull } from "../../src/sync/pull.js";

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
      [POOL, "--review-policy", '[{"kind":"skill","confirmed_by_user":true,"action":"auto-accept"}]'],
    ];
    for (const args of refused) expect(await pool(f, "set-defaults", ...args), args.join(" ")).toBe(1);
    expect(setPoolDefaults(context(f, f.agent), POOL, { replication: "all" })).toBe(1);
    expect(await pool(f, "create", "pool-notes", "--replication", "home")).toBe(1);
    expect(errors).toHaveLength(refused.length + 2);
    expect(defaultEvents(f.db)).toBe(0);
    expect(defaultsOf(f.db)).toEqual({});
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
  });
});
