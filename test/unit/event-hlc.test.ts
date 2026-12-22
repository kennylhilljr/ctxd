import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { decodeHlc, encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { MAX_MERGED_HLC_AHEAD_MS, nextEventHlc } from "../../src/store/hlc.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { handleClaim } from "../../src/store/claim.js";
import { flagEntry, unflagEntry } from "../../src/store/flag.js";
import { purgeEntry } from "../../src/store/purge.js";
import { openQuarantine, revertBatch } from "../../src/store/hygiene.js";
import { executeRollback, previewRollback } from "../../src/store/rollback.js";

/**
 * Issue 206 (RP-AC-1, CL-AC-6, Spec 7.3): every local event allocates its hlc after the largest
 * hlc already stored, so a slow or freshly started clock never writes an event that sorts before
 * one it causally follows. The convergence and rebuild consequences under skew are covered in
 * sync-partition-property.test.ts.
 */

const HOUR = 60 * 60_000;

function dbPath(): string {
  return join(mkdtempSync(join(tmpdir(), "ctxd-hlc-")), "ctxd.db");
}

interface Fixture {
  path: string;
  db: Database.Database;
  nodeId: string;
  humanId: string;
}

function setup(): Fixture {
  const path = dbPath();
  const db = openDatabase(path, { create: true });
  const nodeId = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(newId(), now);
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now);
  return { path, db, nodeId, humanId };
}

function ctxWith(f: Fixture, offsetMs: number, db: Database.Database = f.db, now: () => number = () => Date.now() + offsetMs): WriteContext {
  return { db, clock: new HlcClock(f.nodeId, now), nodeId: f.nodeId, clientId: f.humanId };
}

function maxStoredHlc(db: Database.Database): string {
  return (db.prepare("SELECT MAX(hlc) AS hlc FROM events").get() as { hlc: string }).hlc;
}

function hlcsAfter(db: Database.Database, bound: string): string[] {
  return (db.prepare("SELECT hlc FROM events WHERE hlc > ? ORDER BY origin_seq").all(bound) as { hlc: string }[]).map((r) => r.hlc);
}

function eventCount(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
}

describe("nextEventHlc (Spec 7.3, RP-AC-1)", () => {
  it("is the clock's own tick on an empty log", () => {
    const f = setup();
    const hlc = nextEventHlc(f.db, new HlcClock(f.nodeId, () => 5000));
    expect(hlc).toBe(encodeHlc({ physical: 5000, counter: 0, node: f.nodeId }));
    f.db.close();
  });

  it("sorts after a stored event from a clock an hour ahead, and after a stored event at the same physical time", () => {
    const f = setup();
    const fast = writeEntry(ctxWith(f, HOUR), { scope: "notes", kind: "note", title: "future", body: "b", request_id: newId() } as never);
    expect("held" in fast).toBe(false);
    const stored = maxStoredHlc(f.db);
    const next = nextEventHlc(f.db, new HlcClock(f.nodeId));
    expect(next > stored).toBe(true);
    expect(decodeHlc(next).physical).toBe(decodeHlc(stored).physical); // merged, not ticked from the slow wall clock
    f.db.close();
  });

  it("does not merge a stored event more than MAX_MERGED_HLC_AHEAD_MS ahead of the wall clock, but merges one just inside it", () => {
    const wall = 1_000_000_000;
    const tooFar = setup();
    writeEntry(ctxWith(tooFar, 0, tooFar.db, () => wall + MAX_MERGED_HLC_AHEAD_MS + 1), { scope: "notes", kind: "note", title: "bad peer clock", body: "b", request_id: newId() } as never);
    expect(nextEventHlc(tooFar.db, new HlcClock(tooFar.nodeId, () => wall))).toBe(encodeHlc({ physical: wall, counter: 0, node: tooFar.nodeId })); // not dragged forward
    tooFar.db.close();

    const edge = setup();
    writeEntry(ctxWith(edge, 0, edge.db, () => wall + MAX_MERGED_HLC_AHEAD_MS), { scope: "notes", kind: "note", title: "edge", body: "b", request_id: newId() } as never);
    expect(decodeHlc(nextEventHlc(edge.db, new HlcClock(edge.nodeId, () => wall))).physical).toBe(wall + MAX_MERGED_HLC_AHEAD_MS);
    edge.db.close();
  });

  it("steps over a malformed legacy hlc instead of failing every local write", () => {
    const f = setup();
    writeEntry(ctxWith(f, 0), { scope: "notes", kind: "note", title: "valid", body: "b", request_id: newId() } as never);
    const valid = maxStoredHlc(f.db);
    writeEntry(ctxWith(f, 0), { scope: "notes", kind: "note", title: "corrupted", body: "b", request_id: newId() } as never);
    // Sorts above every valid hlc but is not one; sync now refuses such an hlc before storage.
    f.db.prepare("UPDATE events SET hlc = ? WHERE hlc > ?").run(`${decodeHlc(valid).physical.toString(16).padStart(13, "0")}-zzzz`, valid);
    // Legacy data has no reservation row (#251); the row from the writes above would otherwise
    // still hold the corrupted event's slot and, correctly, place the next hlc above it.
    f.db.exec("DELETE FROM node_hlc_clocks");
    const next = nextEventHlc(f.db, new HlcClock(f.nodeId, () => Date.now() - HOUR));
    expect(next > valid).toBe(true);
    expect(decodeHlc(next).physical).toBe(decodeHlc(valid).physical);
    f.db.close();
  });

  it("counts deferred (unmaterialized) events in the bound", () => {
    const f = setup();
    writeEntry(ctxWith(f, HOUR), { scope: "notes", kind: "note", title: "deferred", body: "b", request_id: newId() } as never);
    f.db.prepare("UPDATE events SET materialized = 0").run();
    const stored = maxStoredHlc(f.db);
    expect(nextEventHlc(f.db, new HlcClock(f.nodeId)) > stored).toBe(true);
    f.db.close();
  });

  it("carries into the next millisecond when the stored counter is at its maximum", () => {
    const f = setup();
    const clock = new HlcClock(f.nodeId, () => 1000);
    // A stored maximum at the top of its counter, from a clock ahead of this one.
    const top = encodeHlc({ physical: 2000, counter: 0xffff, node: "zz-peer" });
    expect(clock.receive(top)).toBe(encodeHlc({ physical: 2001, counter: 0, node: f.nodeId }));
    f.db.close();
  });

  it("survives a restart: a fresh clock on a reopened database sorts after what was stored", () => {
    const f = setup();
    writeEntry(ctxWith(f, HOUR), { scope: "notes", kind: "note", title: "before restart", body: "b", request_id: newId() } as never);
    const stored = maxStoredHlc(f.db);
    f.db.close();
    const reopened = openDatabase(f.path);
    expect(nextEventHlc(reopened, new HlcClock(f.nodeId)) > stored).toBe(true);
    reopened.close();
  });

  it("sees an event committed through a second connection by another clock in the same process", () => {
    const f = setup();
    const slow = ctxWith(f, 0);
    writeEntry(slow, { scope: "notes", kind: "note", title: "first", body: "b", request_id: newId() } as never);
    const second = new Database(f.path);
    writeEntry(ctxWith(f, HOUR, second), { scope: "notes", kind: "note", title: "via second connection", body: "b", request_id: newId() } as never);
    const stored = maxStoredHlc(second);
    second.close();
    // The first context's clock already ticked once; it must still observe the other connection's write.
    writeEntry(slow, { scope: "notes", kind: "note", title: "after", body: "b", request_id: newId() } as never);
    expect(hlcsAfter(f.db, stored)).toHaveLength(1);
    f.db.close();
  });
});

describe("local writers allocate after the stored maximum (Spec 7.3, RP-AC-1, CL-AC-6)", () => {
  it("content writes, claims, releases, flags, quarantine, revert and purge all sort after a future stored event, in order", () => {
    const f = setup();
    const created = writeEntry(ctxWith(f, HOUR), { scope: "notes", kind: "note", title: "from a fast clock", body: "v1", request_id: newId() } as never);
    const task = writeEntry(ctxWith(f, HOUR), { scope: "notes", kind: "task", title: "task", body: "pending", request_id: newId() } as never);
    if ("held" in created || "held" in task) throw new Error("unexpected hold");
    const bound = maxStoredHlc(f.db);
    const before = eventCount(f.db);

    const slow = ctxWith(f, -HOUR); // an hour behind real time, two behind the stored event
    const current = f.db.prepare("SELECT content_rev FROM entries WHERE entry_id = ?").get(created.id) as { content_rev: string };
    writeEntry(slow, { scope: "notes", kind: "note", id: created.id, expected_rev: current.content_rev, title: "from a fast clock", body: "v2", request_id: newId() } as never);
    handleClaim(slow, { scope: "notes", action: "claim", task_id: task.id, ttl_minutes: 30, request_id: newId() });
    handleClaim(slow, { scope: "notes", action: "release", task_id: task.id, request_id: newId() });
    flagEntry(slow, { ref: created.ref, problem: "stale", reason: "check", request_id: newId() });
    unflagEntry(slow, created.ref);
    const batch = openQuarantine(slow, { client: "human" });
    revertBatch(slow, batch.batch_id);
    purgeEntry(slow, created.ref, "test purge");

    const after = hlcsAfter(f.db, bound);
    expect(after.length).toBe(eventCount(f.db) - before); // every new event, none sorting before the bound
    expect(after.length).toBeGreaterThanOrEqual(8);
    expect([...after].sort()).toEqual(after); // and in the order they were written
    f.db.close();
  });

  it("keeps a local event stamped ahead of the wall clock inside quarantine and rollback windows that end now (Spec 7.6)", () => {
    const f = setup();
    writeEntry(ctxWith(f, HOUR), { scope: "notes", kind: "note", title: "from a fast peer clock", body: "b", request_id: newId() } as never);
    const local = ctxWith(f, 0);
    writeEntry(local, { scope: "notes", kind: "note", title: "written a moment ago", body: "b", request_id: newId() } as never);
    const preview = previewRollback(f.db, "notes", new Date(Date.now() - 10 * 60_000).toISOString());
    expect(preview.entries.map((e) => e.title).sort()).toEqual(["from a fast peer clock", "written a moment ago"]);
    expect(executeRollback(local, "notes", new Date(Date.now() - 10 * 60_000).toISOString()).entries).toBe(2);
    f.db.close();
  });

  it("does not stretch a window that ends now to a stored event beyond the merge bound", () => {
    const f = setup();
    writeEntry(ctxWith(f, MAX_MERGED_HLC_AHEAD_MS + HOUR), { scope: "notes", kind: "note", title: "bad peer clock", body: "b", request_id: newId() } as never);
    writeEntry(ctxWith(f, 0), { scope: "notes", kind: "note", title: "written a moment ago", body: "b", request_id: newId() } as never);
    const preview = previewRollback(f.db, "notes", new Date(Date.now() - 10 * 60_000).toISOString());
    expect(preview.entries.map((e) => e.title)).toEqual(["written a moment ago"]);
    f.db.close();
  });

  it("appends nothing on an idempotent retry", () => {
    const f = setup();
    const ctx = ctxWith(f, 0);
    const input = { scope: "notes", kind: "note", title: "once", body: "b", request_id: newId() } as never;
    writeEntry(ctx, input);
    const count = eventCount(f.db);
    writeEntry(ctx, input);
    expect(eventCount(f.db)).toBe(count);
    f.db.close();
  });
});
