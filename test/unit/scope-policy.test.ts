import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run as runScope } from "../../src/cli/scope.js";
import { CtxdError } from "../../src/core/errors.js";
import { encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { deterministicId, makeRev, newId } from "../../src/core/ids.js";
import { SYSTEM_SCOPE_ID } from "../../src/core/kinds.js";
import { handleClaim } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import { rebuild } from "../../src/store/rebuild.js";
import type { WriteContext } from "../../src/store/write.js";
import { applyEvent, type WireEvent } from "../../src/sync/apply.js";

/** `ctxd scope set <name> --intent-policy` (issue #377): CL-4 (the policy governs the claim result) and CL-11 (the CLI changes it). */

const SCOPE = "sample-app";
const SCOPE_ID = deterministicId("scope", SCOPE);
const POLICIES = ["observe", "warn", "strict"] as const;

interface Fixture {
  dataDir: string;
  db: Database.Database;
  nodeId: string;
  humanId: string;
}

function now(): string {
  return new Date().toISOString();
}

/** A node with the genesis `_system` scope and human client, but no other scope. */
function setup(): Fixture {
  const dataDir = mkdtempSync(join(tmpdir(), "ctxd-scope-policy-"));
  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare(
    "INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, '_system', 'system', 'all', 'local-only', ?)",
  ).run(SYSTEM_SCOPE_ID, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  return { dataDir, db, nodeId, humanId };
}

function scope(f: Fixture, ...args: string[]): number {
  return runScope([...args, "--data-dir", f.dataDir]);
}

function policyOf(db: Database.Database, scopeId = SCOPE_ID): string | undefined {
  return (db.prepare("SELECT intent_policy FROM scopes WHERE scope_id = ?").get(scopeId) as { intent_policy: string } | undefined)?.intent_policy;
}

function policyEvents(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM events WHERE payload LIKE '%scope_intent_policy_set%'").get() as { n: number }).n;
}

function aclEvent(payload: Record<string, unknown>, physical: number, node: string, entryId = SCOPE_ID): WireEvent {
  const eventId = newId();
  return {
    eventId,
    originNode: newId(),
    originSeq: 1,
    hlc: encodeHlc({ physical, counter: 0, node }),
    scopeId: SYSTEM_SCOPE_ID,
    entryId,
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

const create = (physical = 1000, node = "node-a"): WireEvent =>
  aclEvent({ action: "scope_create", name: SCOPE, kind: "project", replication: "all", vendor_policy: "any" }, physical, node);

const policySet = (policy: unknown, physical: number, node = "node-a"): WireEvent =>
  aclEvent({ action: "scope_intent_policy_set", intent_policy: policy }, physical, node);

let errors: string[];
let output: string[];
beforeEach(() => {
  errors = [];
  output = [];
  vi.spyOn(console, "error").mockImplementation((message: string) => void errors.push(message));
  vi.spyOn(console, "log").mockImplementation((message: string) => void output.push(message));
});
afterEach(() => vi.restoreAllMocks());

/** Two agents claim overlapping paths; returns the second claim's result or its refusal. */
function claimTwice(f: Fixture): { overlaps: number; code?: string; rows: number } {
  const agents = ["agent-a", "agent-b"].map((name) => {
    const id = newId();
    f.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, 'openai', ?, ?, ?)").run(id, name, f.nodeId, newId(), now());
    return id;
  });
  f.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  for (const id of agents) f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${id}`);
  f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(SCOPE_ID);

  const clock = new HlcClock(f.nodeId);
  const claim = (clientId: string, title: string) => {
    const ctx: WriteContext = { db: f.db, clock, nodeId: f.nodeId, clientId, assumedPools: ["pool-dev"] };
    return handleClaim(ctx, { scope: SCOPE, action: "claim", title, paths: ["src/**"], ttl_minutes: 60 }) as { overlaps: unknown[] };
  };
  const rows = () => (f.db.prepare("SELECT COUNT(*) AS n FROM claim_overlaps").get() as { n: number }).n;
  claim(agents[0]!, "first task");
  try {
    return { overlaps: claim(agents[1]!, "second task").overlaps.length, rows: rows() };
  } catch (err) {
    if (!(err instanceof CtxdError)) throw err;
    return { overlaps: 0, code: err.code, rows: rows() };
  }
}

describe("ctxd scope set --intent-policy (CL-4, CL-11)", () => {
  it.each([
    { policy: "observe", refused: false },
    { policy: "warn", refused: false },
    { policy: "strict", refused: true },
  ])("CL-4, CL-11: $policy gives the documented claim result", ({ policy, refused }) => {
    const f = setup();
    expect(scope(f, "add", SCOPE)).toBe(0);
    // Start from a different policy, so the default 'warn' row also proves the command wrote it.
    expect(scope(f, "set", SCOPE, "--intent-policy", policy === "strict" ? "observe" : "strict")).toBe(0);
    expect(scope(f, "set", SCOPE, "--intent-policy", policy)).toBe(0);
    expect(policyOf(f.db)).toBe(policy);

    const result = claimTwice(f);
    if (refused) {
      expect(result).toEqual({ overlaps: 0, code: "CLAIM_OVERLAP", rows: 0 });
    } else {
      expect(result.code).toBeUndefined();
      expect(result.overlaps).toBe(1);
      expect(result.rows).toBeGreaterThan(0);
    }
  });

  it.each(POLICIES)("CL-11: %s survives ctxd rebuild", (policy) => {
    const f = setup();
    scope(f, "add", SCOPE);
    expect(scope(f, "set", SCOPE, "--intent-policy", policy)).toBe(0);
    // `scopes` is not wiped by a rebuild, so overwrite the column to prove the replay restores it.
    f.db.prepare("UPDATE scopes SET intent_policy = ? WHERE scope_id = ?").run(policy === "warn" ? "strict" : "warn", SCOPE_ID);
    rebuild(f.db);
    expect(policyOf(f.db)).toBe(policy);
  });

  it("CL-11: rejects an unknown scope, _system, a bad policy and a missing policy, writing no event", () => {
    const f = setup();
    scope(f, "add", SCOPE);
    expect(scope(f, "set", "project-b", "--intent-policy", "strict")).toBe(1);
    expect(scope(f, "set", "_system", "--intent-policy", "strict")).toBe(1);
    expect(scope(f, "set", SCOPE, "--intent-policy", "block")).toBe(1);
    expect(scope(f, "set", SCOPE)).toBe(1);
    expect(errors).toHaveLength(4);
    expect(policyEvents(f.db)).toBe(0);
    expect(policyOf(f.db)).toBe("warn");
    expect(policyOf(f.db, SYSTEM_SCOPE_ID)).toBe("warn");
  });

  it("CL-4: an invalid value from a peer is not applied, and does not block an earlier valid change", () => {
    const f = setup();
    applyEvent(f.db, create());
    for (const bad of ["block", "", null, 1, undefined]) {
      expect(() => applyEvent(f.db, policySet(bad, 3000))).toThrow(/invalid intent policy/);
    }
    expect(policyOf(f.db)).toBe("warn");
    expect(policyEvents(f.db)).toBe(0);
    applyEvent(f.db, policySet("strict", 2000));
    expect(policyOf(f.db)).toBe("strict");
  });

  it("CL-4: a policy change that arrives before its scope's create still applies", () => {
    const f = setup();
    applyEvent(f.db, policySet("observe", 2000, "node-b"));
    applyEvent(f.db, policySet("strict", 3000, "node-b"));
    applyEvent(f.db, create());
    expect(policyOf(f.db)).toBe("strict");
  });

  it.each(["strict", "block"])("CL-4: a purged %s policy event is skipped whether it arrives before or after the scope's create", (policy) => {
    const skipped = aclEvent({ action: "scope_intent_policy_set", intent_policy: policy, purged: true }, 3000, "node-b");
    for (const order of [
      [create(), skipped],
      [skipped, create()],
    ]) {
      const f = setup();
      for (const event of order) applyEvent(f.db, event);
      expect(policyOf(f.db)).toBe("warn");
      rebuild(f.db);
      expect(policyOf(f.db)).toBe("warn");
    }
  });

  it("CL-4: a later skipped event does not hide an earlier valid change that arrived before the create", () => {
    const f = setup();
    applyEvent(f.db, policySet("strict", 2000, "node-b"));
    applyEvent(f.db, aclEvent({ action: "scope_intent_policy_set", intent_policy: "observe", purged: true }, 3000, "node-b"));
    applyEvent(f.db, create());
    expect(policyOf(f.db)).toBe("strict");
  });

  it("CL-4: property: two nodes converge on the latest policy whatever the order of events, and a rebuild agrees", () => {
    const change = fc.record({ policy: fc.constantFrom(...POLICIES), physical: fc.integer({ min: 2000, max: 2010 }), node: fc.constantFrom("node-a", "node-b") });
    const scenario = fc
      .uniqueArray(change, { minLength: 1, maxLength: 6, selector: (c) => `${c.physical}:${c.node}` })
      .chain((changes) => {
        const events = [create(), ...changes.map((c) => policySet(c.policy, c.physical, c.node))];
        const order = fc.shuffledSubarray(events, { minLength: events.length, maxLength: events.length });
        return fc.tuple(fc.constant(changes), order, order);
      });
    fc.assert(
      fc.property(scenario, ([changes, orderA, orderB]) => {
        // Physical time first, then node id: the HLC order (counters are all 0).
        const latest = [...changes].sort((x, y) => x.physical - y.physical || x.node.localeCompare(y.node)).at(-1)!.policy;
        for (const order of [orderA, orderB]) {
          const f = setup();
          for (const event of order) applyEvent(f.db, event);
          expect(policyOf(f.db)).toBe(latest);
          rebuild(f.db);
          expect(policyOf(f.db)).toBe(latest);
          f.db.close();
        }
      }),
      { numRuns: 40 },
    );
  });
});
