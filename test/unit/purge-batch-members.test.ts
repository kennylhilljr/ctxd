import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { CtxdError } from "../../src/core/errors.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { purgeEntry } from "../../src/store/purge.js";
import { handleClaim } from "../../src/store/claim.js";
import { openQuarantine, releaseBatch, revertBatch, showBatch } from "../../src/store/hygiene.js";
import { executeRollback, previewRollback } from "../../src/store/rollback.js";
import { rebuild } from "../../src/store/rebuild.js";

/**
 * #360: a purge keeps an entry's events (it only strips their payloads), so quarantine and scope
 * rollback used to select a purged stub, make it a batch member and append status events every
 * peer strips. A purged entry is never selected, and revert and release leave an entry purged after
 * its batch opened alone (LLD context hygiene 7.6.2 to 7.6.6).
 */

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  time: { current: number };
  nodeId: string;
  humanId: string;
  agentAId: string;
  agentBId: string;
}

function now(): string {
  return new Date().toISOString();
}

function setup(): Fixture {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-purge-batch-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  const scopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(scopeId, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const agentAId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(agentAId, nodeId, newId(), now());
  const agentBId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-b', 'openai', ?, ?, ?)").run(agentBId, nodeId, newId(), now());
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentAId}`);
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentBId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(scopeId);
  const time = { current: Date.now() };
  return { db, clock: new HlcClock(nodeId, () => time.current), time, nodeId, humanId, agentAId, agentBId };
}

function ctx(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId, assumedPools: ["pool-dev"] };
}

/** Moves the fixture clock forward, never past real time (rollback's window ends at the real now). */
function advance(f: Fixture): number {
  f.time.current = Math.max(Date.now(), f.time.current + 1);
  return f.time.current;
}

function writeNote(f: Fixture, clientId: string, body: string, update?: { id: string; expectedRev: string }): { id: string; rev: string; ref: string } {
  const result = writeEntry(ctx(f, clientId), {
    scope: "sample-app",
    kind: "note",
    title: "Note",
    body,
    request_id: newId(),
    ...(update ? { id: update.id, expected_rev: update.expectedRev } : {}),
  } as never);
  if ("held" in result) throw new Error("unexpected hold");
  return { id: result.id, rev: result.rev, ref: result.ref };
}

function purge(f: Fixture, ref: string): void {
  advance(f);
  purgeEntry(ctx(f, f.humanId), ref, "contains a mistake");
}

/** Everything a batch action must leave alone on a purged stub: its events, row and siblings. */
function stub(f: Fixture, id: string): unknown {
  return {
    events: f.db.prepare("SELECT event_id, op, part, payload FROM events WHERE entry_id = ? ORDER BY origin_seq").all(id),
    entry: f.db.prepare("SELECT status, status_before, status_rev, content_rev, relations_rev, purged_at FROM entries WHERE entry_id = ?").get(id),
    siblings: f.db.prepare("SELECT part, rev, reason FROM entry_siblings WHERE entry_id = ?").all(id),
  };
}

function expectNotFound(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CtxdError);
  expect((caught as CtxdError).code).toBe("NOT_FOUND");
}

function expectRebuildKeeps(f: Fixture, id: string): void {
  const before = stub(f, id);
  rebuild(f.db);
  expect(stub(f, id)).toEqual(before);
}

describe("quarantine never selects a purged entry (#360, LLD context hygiene 7.6.2)", () => {
  it("RP-AC-5: leaves a purged stub out of the batch and archived, and quarantines only the live entry", () => {
    const f = setup();
    const purged = writeNote(f, f.agentAId, "from agent-a, later purged");
    const live = writeNote(f, f.agentAId, "from agent-a, kept");
    purge(f, purged.ref);
    const before = stub(f, purged.id);

    advance(f);
    const result = openQuarantine(ctx(f, f.humanId), { client: "agent-a" });
    expect(result.entries).toBe(1);
    expect(showBatch(f.db, result.batch_id).members.map((m) => m.entry_id)).toEqual([live.id]);
    expect(stub(f, purged.id)).toEqual(before);
    expect((stub(f, purged.id) as { entry: { status: string } }).entry.status).toBe("archived");
    expect((f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(live.id) as { status: string }).status).toBe("quarantined");
    expectRebuildKeeps(f, purged.id);
  });

  it("RP-AC-5: reports no match, opening no batch, when the selector matches only purged entries", () => {
    const f = setup();
    const purged = writeNote(f, f.agentAId, "only entry, later purged");
    purge(f, purged.ref);
    const events = f.db.prepare("SELECT COUNT(*) AS n FROM events").get();

    advance(f);
    expectNotFound(() => openQuarantine(ctx(f, f.humanId), { client: "agent-a" }));
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM batches").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(events);
  });

  it("RP-AC-5: rolls back, suspending no claim, when every selected entry is purged before its transaction runs", () => {
    const f = setup();
    const task = writeEntry(ctx(f, f.agentBId), { scope: "sample-app", kind: "task", title: "Task", body: "Do it.", request_id: newId() } as never);
    if ("held" in task) throw new Error("unexpected hold");
    handleClaim(ctx(f, f.agentAId), { scope: "sample-app", task_id: task.ref, action: "claim", ttl_minutes: 120 });
    const note = writeNote(f, f.agentAId, "from agent-a, purged by another connection mid-quarantine");
    // Another connection's purge lands between selection and the batch transaction.
    const original = f.db.transaction.bind(f.db);
    f.db.transaction = ((fn: never) => {
      f.db.transaction = original;
      purge(f, note.ref);
      return original(fn);
    }) as typeof f.db.transaction;

    advance(f);
    expectNotFound(() => openQuarantine(ctx(f, f.humanId), { client: "agent-a" }));
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM batches").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT suspended_at FROM leases WHERE task_id = ?").get(task.id)).toEqual({ suspended_at: null });
  });
});

describe("revert and release leave an entry purged after its batch opened alone (#360, LLD context hygiene 7.6.3, 7.6.4)", () => {
  it("RP-AC-5: revert writes no tombstone for a purged member created in the window and closes the batch", () => {
    const f = setup();
    const a = writeNote(f, f.agentAId, "created in the window");
    advance(f);
    const q = openQuarantine(ctx(f, f.humanId), { client: "agent-a" });
    purge(f, a.ref);
    const before = stub(f, a.id);

    advance(f);
    const reverted = revertBatch(ctx(f, f.humanId), q.batch_id);
    expect(reverted.state).toBe("reverted");
    expect(reverted.members).toEqual([{ entry_id: a.id, outcome: "reverted" }]);
    expect(stub(f, a.id)).toEqual(before);
    expectRebuildKeeps(f, a.id);
  });

  it("RP-AC-5: revert writes no restore, conflict status or sibling for a purged member edited in the window", () => {
    const f = setup();
    const a = writeNote(f, f.agentBId, "v1 by agent-b");
    advance(f);
    const edited = writeNote(f, f.agentAId, "v2 by agent-a", { id: a.id, expectedRev: a.rev });
    advance(f);
    const q = openQuarantine(ctx(f, f.humanId), { client: "agent-a" });
    // A later edit by another source would make a live member conflicted; the purge makes it moot.
    advance(f);
    writeNote(f, f.humanId, "v3 by the human", { id: a.id, expectedRev: edited.rev });
    purge(f, a.ref);
    const before = stub(f, a.id);

    advance(f);
    const reverted = revertBatch(ctx(f, f.humanId), q.batch_id, a.ref);
    expect(reverted.members).toEqual([{ entry_id: a.id, outcome: "reverted" }]);
    expect(stub(f, a.id)).toEqual(before);
    expectRebuildKeeps(f, a.id);
  });

  it("RP-AC-5: release writes no unquarantine for a purged member and still releases the live one", () => {
    const f = setup();
    const purged = writeNote(f, f.agentAId, "later purged");
    const live = writeNote(f, f.agentAId, "kept");
    advance(f);
    const q = openQuarantine(ctx(f, f.humanId), { client: "agent-a" });
    purge(f, purged.ref);
    const before = stub(f, purged.id);

    advance(f);
    const released = releaseBatch(ctx(f, f.humanId), q.batch_id);
    expect(released.state).toBe("released");
    expect(released.members).toHaveLength(2);
    expect(released.members.every((m) => m.outcome === "released")).toBe(true);
    expect(stub(f, purged.id)).toEqual(before);
    expect((f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(live.id) as { status: string }).status).toBe("active");
    expectRebuildKeeps(f, purged.id);
  });
});

describe("scope rollback never selects a purged entry (#360, LLD context hygiene 7.6.5)", () => {
  it("RP-AC-5: preview and rollback leave a purged stub out and tombstone only the live entry", () => {
    const f = setup();
    const sinceIso = new Date(advance(f)).toISOString();
    const purged = writeNote(f, f.agentAId, "created after the boundary, later purged");
    const live = writeNote(f, f.agentAId, "created after the boundary, kept");
    purge(f, purged.ref);
    const before = stub(f, purged.id);

    advance(f);
    expect(previewRollback(f.db, "sample-app", sinceIso).entries.map((e) => e.ref)).toEqual([live.ref]);
    const result = executeRollback(ctx(f, f.humanId), "sample-app", sinceIso);
    expect(result.entries).toBe(1);
    expect(showBatch(f.db, result.batch_id).members.map((m) => m.entry_id)).toEqual([live.id]);
    expect(stub(f, purged.id)).toEqual(before);
    expect((f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(live.id) as { status: string }).status).toBe("deleted");
    expectRebuildKeeps(f, purged.id);
  });

  it("RP-AC-5: reports no match when only purged entries changed after the boundary", () => {
    const f = setup();
    const sinceIso = new Date(advance(f)).toISOString();
    const purged = writeNote(f, f.agentAId, "created after the boundary, later purged");
    purge(f, purged.ref);

    advance(f);
    expectNotFound(() => executeRollback(ctx(f, f.humanId), "sample-app", sinceIso));
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM batches").get()).toEqual({ n: 0 });
  });
});
