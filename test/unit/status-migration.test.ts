import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { compareHlc, HlcClock } from "../../src/core/hlc.js";
import { makeRev, newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { SCHEMA_VERSION } from "../../src/store/schema.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { setEntryStatus } from "../../src/store/tidy.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent } from "../../src/sync/apply.js";
import { TestDatabaseProvider } from "../../src/sealed/store.js";

/**
 * Schema 29 (#198, Spec 7.4): opening a version 28 database replays its event log, so status
 * materialized under the old per-node human lookup converges on the rule every node now shares.
 * Stored events are not rewritten. Fixture names are invented (AGENTS.md).
 */

interface Node {
  db: Database.Database;
  path: string;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
}

function makeNode(notesId: string): Node {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-status-mig-")), "ctxd.db");
  const db = openDatabase(path, { create: true });
  const nodeId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesId, at);
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), at);
  return { db, path, clock: new HlcClock(nodeId), nodeId, humanId };
}

function ctx(n: Node): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId };
}

function pull(from: Node, to: Node): void {
  const res = servePull(from.db, "home", { node: to.nodeId, vector: {}, limit: 500 });
  for (const event of res.events) applyEvent(to.db, event);
}

type Row = { status: string; status_rev: string };
const rowOf = (db: Database.Database, id: string): Row => db.prepare("SELECT status, status_rev FROM entries WHERE entry_id = ?").get(id) as Row;
const statusSiblings = (db: Database.Database, id: string) => db.prepare("SELECT event_id, reason FROM entry_siblings WHERE entry_id = ? AND part = 'status' ORDER BY event_id").all(id);

/**
 * Two nodes whose humans changed one entry's status while partitioned, with events as schema 28
 * wrote them (no `author`), and each node's materialized state as the old rule left it: each
 * node's own human won locally. Both files are closed at version 28.
 */
function divergedPair(): { a: Node; b: Node; entryId: string; winner: { event_id: string; rev: string; status: string }; loser: { event_id: string; rev: string; status: string } } {
  const notesId = newId();
  const a = makeNode(notesId);
  const b = makeNode(notesId);
  const created = writeEntry(ctx(a), { scope: "notes", kind: "task", title: "Ship the sample-app beta", body: "b", request_id: newId() } as never) as { id: string; ref: string };
  pull(a, b);
  setEntryStatus(ctx(a), created.ref, "archived");
  setEntryStatus(ctx(b), created.ref, "superseded");
  for (const n of [a, b]) n.db.prepare("UPDATE events SET payload = json_remove(payload, '$.author')").run();
  pull(a, b);
  pull(b, a);

  const evOf = (n: Node, status: string) =>
    n.db.prepare("SELECT event_id, rev, hlc FROM events WHERE op = 'status' AND json_extract(payload, '$.status') = ?").get(status) as { event_id: string; rev: string; hlc: string };
  const archived = { ...evOf(a, "archived"), status: "archived" };
  const superseded = { ...evOf(b, "superseded"), status: "superseded" };
  const [winner, loser] = compareHlc(archived.hlc, superseded.hlc) > 0 ? [archived, superseded] : [superseded, archived];

  // The old rule: node A kept A's human's change, node B kept B's.
  for (const [n, own, other] of [[a, archived, superseded], [b, superseded, archived]] as const) {
    n.db.prepare("UPDATE entries SET status = ?, status_rev = ? WHERE entry_id = ?").run(own.status, own.rev, created.id);
    n.db.prepare("DELETE FROM entry_siblings WHERE entry_id = ? AND part = 'status'").run(created.id);
    n.db.prepare("INSERT INTO entry_siblings (entry_id, part, rev, event_id, reason) VALUES (?, 'status', ?, ?, 'lww')").run(created.id, other.rev, other.event_id);
    // A sibling the replay does not derive (hygiene's revert-conflict) must survive the migration.
    n.db.prepare("INSERT INTO entry_siblings (entry_id, part, rev, event_id, reason) VALUES (?, 'content', ?, ?, 'revert-conflict')").run(created.id, own.rev, own.event_id);
    n.db.pragma("user_version = 28");
    n.db.close();
  }
  return { a, b, entryId: created.id, winner, loser };
}

// RP-AC-5: the upgrade must leave every node on the same status for the same event log (#198).
describe("schema 29 status replay (Spec 7.4, #198)", () => {
  it("RP-AC-5: two version 28 nodes with opposite materialized winners converge on open, events untouched", () => {
    const { a, b, entryId, winner, loser } = divergedPair();
    const eventsBefore = new Database(a.path).prepare("SELECT event_id, payload, prev FROM events ORDER BY event_id").all();
    const opened = [openDatabase(a.path), openDatabase(b.path)];
    for (const db of opened) {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(rowOf(db, entryId)).toEqual({ status: winner.status, status_rev: winner.rev });
      expect(statusSiblings(db, entryId)).toEqual([{ event_id: loser.event_id, reason: "lww" }]);
      expect(db.prepare("SELECT reason FROM entry_siblings WHERE entry_id = ? AND part = 'content'").all(entryId)).toEqual([{ reason: "revert-conflict" }]);
    }
    expect(opened[0]!.prepare("SELECT event_id, payload, prev FROM events ORDER BY event_id").all()).toEqual(eventsBefore);
    for (const db of opened) db.close();
    // A second open is a no-op.
    const again = openDatabase(a.path);
    expect(rowOf(again, entryId)).toEqual({ status: winner.status, status_rev: winner.rev });
    again.close();
  });

  it("RP-AC-5: an event sync is holding for a missing parent stays pending through the replay", () => {
    const notesId = newId();
    const n = makeNode(notesId);
    const created = writeEntry(ctx(n), { scope: "notes", kind: "task", title: "Ship the sample-app beta", body: "b", request_id: newId() } as never) as { id: string };
    const eventId = newId();
    const orphan = {
      eventId, originNode: newId(), originSeq: 1, hlc: n.clock.tick(), scopeId: notesId, entryId: created.id, op: "status", part: "status",
      parentRevs: [makeRev(5, newId())], rev: makeRev(6, eventId), clientId: newId(), sessionRef: null, requestId: null, requestHash: null,
      payload: { status: "archived", author: "human" }, prev: { status: "active" },
    };
    expect(applyEvent(n.db, orphan as never).outcome).toBe("deferred");
    n.db.pragma("user_version = 28");
    n.db.close();
    const db = openDatabase(n.path);
    expect(db.prepare("SELECT materialized FROM events WHERE event_id = ?").get(eventId)).toEqual({ materialized: 0 });
    expect(rowOf(db, created.id).status).toBe("active");
    db.close();
  });

  it("walks an older database (version 22) through every step to 29", () => {
    const { a, entryId, winner } = divergedPair();
    const raw = new Database(a.path);
    raw.exec("ALTER TABLE entries DROP COLUMN origin");
    raw.pragma("user_version = 22");
    raw.close();
    const db = openDatabase(a.path);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(rowOf(db, entryId).status).toBe(winner.status);
    db.close();
  });

  it("a sealed pool file opened through its provider replays the same way", () => {
    const { a, entryId, winner } = divergedPair();
    const db = new TestDatabaseProvider().open(a.path, Buffer.alloc(32), false);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(rowOf(db, entryId).status).toBe(winner.status);
    db.close();
  });

  it("a replay that fails rolls back: version stays 28 and materialized state is unchanged", () => {
    const { a, entryId } = divergedPair();
    const raw = new Database(a.path);
    const before = rowOf(raw, entryId);
    const siblingsBefore = raw.prepare("SELECT * FROM entry_siblings ORDER BY event_id, part").all();
    raw.prepare("UPDATE events SET payload = 'not json' WHERE op = 'status' AND json_extract(payload, '$.status') = 'archived'").run();
    raw.close();
    expect(() => openDatabase(a.path)).toThrow();
    const after = new Database(a.path);
    expect(after.pragma("user_version", { simple: true })).toBe(28);
    expect(rowOf(after, entryId)).toEqual(before);
    expect(after.prepare("SELECT * FROM entry_siblings ORDER BY event_id, part").all()).toEqual(siblingsBefore);
    after.close();
  });
});
