import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { setEntryStatus } from "../../src/store/tidy.js";
import { flagEntry } from "../../src/store/flag.js";
import { purgeEntry } from "../../src/store/purge.js";
import { rebuild } from "../../src/store/rebuild.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent } from "../../src/sync/apply.js";

/**
 * RP-AC-5, Spec 7.3 and 7.6.6 (#340): a purge strips the events an entry's flag rows and status
 * `lww` siblings derive from, and `ctxd rebuild` clears both and replays the log. The winning purge
 * therefore deletes them, live and in replay alike, and resets every column of the stub row, so a
 * rebuilt node matches one that was not rebuilt and one that first saw the entry after the purge.
 * Fixture names are invented (AGENTS.md).
 */

interface Node {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
}

function now(): string {
  return new Date().toISOString();
}

function makeNode(notesId: string): Node {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-purge-rebuild-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesId, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  return { db, clock: new HlcClock(nodeId), nodeId, humanId };
}

function ctx(n: Node): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId };
}

/** Everything `from` has, re-sent from the start; apply is idempotent. */
function pull(from: Node, to: Node): void {
  const vector: Record<string, number> = {};
  let more = true;
  while (more) {
    const res = servePull(from.db, "home", { node: to.nodeId, vector, limit: 500 });
    for (const event of res.events) applyEvent(to.db, event);
    Object.assign(vector, res.through);
    more = res.more;
  }
}

function entryState(n: Node, id: string): string {
  return JSON.stringify([
    n.db.prepare("SELECT * FROM entries WHERE entry_id = ?").get(id),
    n.db.prepare("SELECT * FROM entry_siblings WHERE entry_id = ? ORDER BY part, rev").all(id),
    n.db.prepare("SELECT * FROM flags WHERE entry_id = ? ORDER BY flag_id").all(id),
    n.db.prepare("SELECT * FROM signals WHERE entry_id = ? ORDER BY source").all(id),
  ]);
}

function count(n: Node, sql: string, id: string): number {
  return (n.db.prepare(sql).get(id) as { n: number }).n;
}

const FLAGS = "SELECT COUNT(*) AS n FROM flags WHERE entry_id = ?";
const SIBLINGS = "SELECT COUNT(*) AS n FROM entry_siblings WHERE entry_id = ?";
const STATUS_LWW = "SELECT COUNT(*) AS n FROM entry_siblings WHERE entry_id = ? AND part = 'status' AND reason = 'lww'";

function flag(n: Node, ref: string): void {
  flagEntry(ctx(n), { ref, problem: "stale", reason: "sample reason", request_id: newId() });
}

function create(n: Node, kind: string): { id: string; ref: string } {
  return writeEntry(ctx(n), { scope: "notes", kind, title: "Ship the sample-app beta", body: "b", request_id: newId() } as never) as { id: string; ref: string };
}

describe("RP-AC-5: a purge drops the rows a rebuild cannot re-derive (Spec 7.6.6, #340)", () => {
  it("RP-AC-5: a purge drops flag rows and status lww siblings, so a rebuilt node matches one that was not rebuilt", () => {
    const notesId = newId();
    const a = makeNode(notesId);
    const b = makeNode(notesId);
    const created = create(a, "task");
    pull(a, b);
    flag(a, created.ref);
    setEntryStatus(ctx(b), created.ref, "archived");
    pull(a, b);
    pull(b, a);
    for (const n of [a, b]) {
      expect(count(n, FLAGS, created.id)).toBe(1);
      expect(count(n, STATUS_LWW, created.id)).toBe(1);
    }

    purgeEntry(ctx(a), created.id, "x");
    pull(a, b);
    for (const n of [a, b]) {
      expect(count(n, FLAGS, created.id)).toBe(0);
      expect(count(n, SIBLINGS, created.id)).toBe(0);
    }
    const state = entryState(a, created.id);
    expect(entryState(b, created.id)).toBe(state);

    rebuild(a.db);
    expect(entryState(a, created.id)).toBe(state);
    expect(entryState(b, created.id)).toBe(state);

    const c = makeNode(notesId);
    pull(a, c);
    expect(entryState(c, created.id)).toBe(state);
  });

  it("RP-AC-5: a purge resets every entry column a rebuild cannot recover", () => {
    const a = makeNode(newId());
    const created = create(a, "note");
    a.db
      .prepare(
        "UPDATE entries SET significance = 'blocker', skill_name = 'sample-skill', status_before = 'active', review_after = '2027-01-01', approved_by = 'x', approved_hlc = 'x', supersedes = 'x', confirmed_by_user = 1 WHERE entry_id = ?",
      )
      .run(created.id);

    purgeEntry(ctx(a), created.id, "x");
    const state = entryState(a, created.id);
    rebuild(a.db);
    expect(entryState(a, created.id)).toBe(state);
    const row = a.db.prepare("SELECT status_before, review_after, skill_name FROM entries WHERE entry_id = ?").get(created.id);
    expect(row).toEqual({ status_before: null, review_after: null, skill_name: null });
  });

  it("RP-AC-5: flags, status conflicts and purges converge in any order, before and after rebuild (property)", async () => {
    await fc.assert(
      fc.property(
        fc.record({
          kind: fc.constantFrom("task", "fact", "note"),
          preFlag: fc.boolean(),
          opA: fc.constantFrom("flag", "archived"),
          opB: fc.constantFrom("flag", "archived", "superseded"),
          purgeBeforeSync: fc.boolean(),
          bothPurge: fc.boolean(),
          syncAFirst: fc.boolean(),
        }),
        (s) => {
          const notesId = newId();
          const a = makeNode(notesId);
          const b = makeNode(notesId);
          const created = create(a, s.kind);
          if (s.preFlag) flag(a, created.ref);
          pull(a, b);
          const apply = (n: Node, op: string) => (op === "flag" ? flag(n, created.ref) : setEntryStatus(ctx(n), created.ref, op));
          apply(a, s.opA);
          apply(b, s.opB);
          if (!s.purgeBeforeSync) {
            pull(a, b);
            pull(b, a);
          }
          purgeEntry(ctx(a), created.id, "x");
          if (s.bothPurge) purgeEntry(ctx(b), created.id, "x");
          const order: [Node, Node][] = s.syncAFirst ? [[a, b], [b, a]] : [[b, a], [a, b]];
          for (let i = 0; i < 2; i++) for (const [from, to] of order) pull(from, to);
          const c = makeNode(notesId);
          pull(a, c);
          pull(b, c);

          const state = entryState(a, created.id);
          expect(entryState(b, created.id)).toBe(state);
          expect(entryState(c, created.id)).toBe(state);
          for (const n of [a, b, c]) {
            expect(count(n, FLAGS, created.id)).toBe(0);
            expect(count(n, SIBLINGS, created.id)).toBe(0);
          }
          rebuild(a.db);
          expect(entryState(a, created.id)).toBe(entryState(b, created.id));
          // The second rebuild reads the event log the first one left behind (#356).
          rebuild(a.db);
          expect(entryState(a, created.id)).toBe(entryState(b, created.id));
        },
      ),
      { numRuns: 30 },
    );
  }, 60_000);

  it("RP-AC-5: rebuilding twice after two concurrent purges of different content keeps the later purge and its fingerprint", () => {
    const notesId = newId();
    const a = makeNode(notesId);
    const b = makeNode(notesId);
    const created = create(a, "fact");
    pull(a, b);
    const edit = (n: Node, body: string) => {
      const { content_rev } = n.db.prepare("SELECT content_rev FROM entries WHERE entry_id = ?").get(created.id) as { content_rev: string };
      writeEntry(ctx(n), { scope: "notes", id: created.id, kind: "fact", title: "Ship the sample-app beta", body, expected_rev: content_rev, request_id: newId() } as never);
    };
    edit(a, "edited on a");
    edit(b, "edited on b");
    const pa = purgeEntry(ctx(a), created.id, "x") as { fingerprint: string; purged_at: string };
    const pb = purgeEntry(ctx(b), created.id, "x") as { fingerprint: string; purged_at: string };
    expect(pa.fingerprint).not.toBe(pb.fingerprint);
    const [later, laterBody] = pa.purged_at > pb.purged_at ? [pa, "edited on a"] : [pb, "edited on b"];
    pull(a, b);
    pull(b, a);
    const state = entryState(a, created.id);
    expect(entryState(b, created.id)).toBe(state);

    for (const n of [a, b]) {
      for (let i = 0; i < 2; i++) {
        rebuild(n.db);
        expect(entryState(n, created.id)).toBe(state);
        const row = n.db.prepare("SELECT purge_fingerprint FROM entries WHERE entry_id = ?").get(created.id) as { purge_fingerprint: string };
        expect(row.purge_fingerprint).toBe(later.fingerprint);
        const purges = n.db.prepare("SELECT payload, payload_stripped FROM events WHERE entry_id = ? AND op = 'purge'").all(created.id) as { payload: string; payload_stripped: number }[];
        expect(purges).toHaveLength(2);
        for (const p of purges) expect(p.payload_stripped).toBe(0);
        expect(purges.map((p) => (JSON.parse(p.payload) as { fingerprint: string }).fingerprint).sort()).toEqual([pa.fingerprint, pb.fingerprint].sort());
        const others = n.db.prepare("SELECT payload, prev FROM events WHERE entry_id = ? AND op != 'purge'").all(created.id) as { payload: string; prev: string | null }[];
        expect(others.length).toBeGreaterThan(0);
        for (const o of others) expect(o).toEqual({ payload: '{"purged":true}', prev: null });
      }
      expect(() => writeEntry(ctx(n), { scope: "notes", kind: "fact", title: "Ship the sample-app beta", body: laterBody, request_id: newId() } as never)).toThrow("This content was purged");
    }
  });
});
