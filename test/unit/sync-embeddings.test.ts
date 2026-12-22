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
import { purgeEntry } from "../../src/store/purge.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent, retryPendingEmbeddings, toWireEvent, type EventRow, type WireEvent } from "../../src/sync/apply.js";
import { rebuild } from "../../src/store/rebuild.js";
import { embedPendingEntries } from "../../src/embed/compute.js";
import { EMBEDDING_DIM, type Embedder } from "../../src/embed/model.js";

/**
 * Replicated embedding events (Spec 11.2.1, RP-16, RP-17; the synced-vector half of RP-AC-6,
 * #227): a node that never computes a vector still materializes the ones a computing peer sends,
 * whatever order the events arrive in, and a vector for a superseded revision never replaces a
 * current one.
 */

interface SimNode {
  db: Database.Database;
  nodeId: string;
  clock: HlcClock;
  humanId: string;
  dataDir: string;
}

function makeNode(scopeId: string): SimNode {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-sync-emb-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node', 'home', ?)").run(nodeId, now);
  db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, 'notes', 'project', 'all', 'any', ?)").run(scopeId, now);
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now);
  return { db, nodeId, clock: new HlcClock(nodeId), humanId, dataDir: mkdtempSync(join(tmpdir(), "ctxd-sync-emb-data-")) };
}

function wctx(n: SimNode): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId };
}

function note(n: SimNode, title: string, body: string): { id: string; ref: string } {
  const result = writeEntry(wctx(n), { scope: "notes", kind: "note", title, body, request_id: newId() } as never);
  if ("held" in result) throw new Error("unexpected hold");
  return result;
}

function edit(n: SimNode, id: string, body: string): void {
  const current = n.db.prepare("SELECT content_rev, title FROM entries WHERE entry_id = ?").get(id) as { content_rev: string; title: string };
  writeEntry(wctx(n), { scope: "notes", kind: "note", id, expected_rev: current.content_rev, title: current.title, body, request_id: newId() } as never);
}

/** A deterministic fake embedder; `salt` makes two computing nodes produce different vectors for the same text, so the test can tell whose vector a node kept. */
function loaderFor(salt: number): () => Promise<Embedder> {
  const embed = async (text: string): Promise<number[]> => {
    const vec = new Array<number>(EMBEDDING_DIM).fill(0);
    for (const c of `${salt}:${text}`) vec[(c.charCodeAt(0) * 7 + salt) % EMBEDDING_DIM]! += 1;
    const norm = Math.sqrt(vec.reduce((s, x) => s + x * x, 0)) || 1;
    return vec.map((x) => x / norm);
  };
  return async () => ({ embed });
}

/** Everything `to` has not yet seen from `from`, via servePull and applyEvent (the HTTP puller's logic minus the transport). */
function pull(from: SimNode, to: SimNode): void {
  const vector: Record<string, number> = {};
  let more = true;
  while (more) {
    const res = servePull(from.db, "home", { node: to.nodeId, vector, limit: 500 });
    for (const event of res.events) {
      if ("sealed" in event) throw new Error("unexpected sealed event");
      applyEvent(to.db, event);
    }
    Object.assign(vector, res.through);
    more = res.more;
  }
}

function allEvents(nodes: readonly SimNode[]): WireEvent[] {
  const byId = new Map<string, WireEvent>();
  for (const n of nodes) {
    const rows = n.db
      .prepare(
        `SELECT event_id, schema_version, origin_node, origin_seq, hlc, scope_id, entry_id, op, part, parent_revs, rev,
                client_id, session_ref, request_id, request_hash, payload, prev, payload_hash, prev_hash, signature, public_key, payload_stripped
         FROM events ORDER BY origin_node, origin_seq`,
      )
      .all() as EventRow[];
    for (const row of rows) if (!byId.has(row.event_id)) byId.set(row.event_id, toWireEvent(row));
  }
  return [...byId.values()];
}

/** Every embedding row, keyed by entry and model (rowids are local), plus the vec0 vector each one indexes. */
function currentVectors(db: Database.Database): unknown[] {
  return db
    .prepare(
      `SELECT emb.entry_id, emb.model_id, emb.rev, emb.updated_hlc, emb.vector, hex(v.embedding) AS indexed
       FROM embeddings emb LEFT JOIN embeddings_vec0 v ON v.rowid = emb.rowid
       ORDER BY emb.entry_id, emb.model_id`,
    )
    .all();
}

function staleVectorCount(db: Database.Database): number {
  return (
    db.prepare("SELECT COUNT(*) AS n FROM embeddings emb JOIN entries e ON e.entry_id = emb.entry_id WHERE e.content_rev != emb.rev").get() as { n: number }
  ).n;
}

function pendingEmbeddingEvents(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM events WHERE part = 'embedding' AND materialized = 0").get() as { n: number }).n;
}

function siblingCount(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM entry_siblings").get() as { n: number }).n;
}

describe("sync: replicated embedding events (Spec 11.2.1, RP-16, RP-17, #227)", () => {
  it("RP-AC-6 (partial, synced vectors): a non-computing node materializes a computing peer's vectors", async () => {
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const computing = makeNode(scopeId);
    const a = note(writer, "First", "alpha body");
    note(writer, "Second", "beta body");
    pull(writer, computing);
    await expect(embedPendingEntries(wctx(computing), computing.dataDir, 20, loaderFor(1))).resolves.toEqual({ embedded: 2 });

    pull(computing, writer);
    expect(writer.db.prepare("SELECT op, materialized FROM events WHERE part = 'embedding'").all()).toEqual([
      { op: "update", materialized: 1 },
      { op: "update", materialized: 1 },
    ]);
    expect(currentVectors(writer.db)).toEqual(currentVectors(computing.db));
    expect((writer.db.prepare("SELECT COUNT(*) AS n FROM embeddings_vec0").get() as { n: number }).n).toBe(2);
    expect(writer.db.prepare("SELECT rev FROM embeddings WHERE entry_id = ?").get(a.id)).toEqual(
      writer.db.prepare("SELECT content_rev AS rev FROM entries WHERE entry_id = ?").get(a.id),
    );
    expect(siblingCount(writer.db)).toBe(0);
  });

  it("defers an embedding that arrives before its entry, then materializes it when the entry arrives", async () => {
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const computing = makeNode(scopeId);
    const receiver = makeNode(scopeId);
    note(writer, "First", "alpha body");
    pull(writer, computing);
    await embedPendingEntries(wctx(computing), computing.dataDir, 20, loaderFor(1));

    const events = allEvents([writer, computing]);
    for (const e of events.filter((x) => x.part === "embedding")) expect(applyEvent(receiver.db, e).outcome).toBe("deferred");
    expect(currentVectors(receiver.db)).toEqual([]);
    for (const e of events.filter((x) => x.part !== "embedding")) applyEvent(receiver.db, e);
    expect(pendingEmbeddingEvents(receiver.db)).toBe(0);
    expect(currentVectors(receiver.db)).toEqual(currentVectors(computing.db));
  });

  it("defers an embedding for a content revision that has not arrived yet (another origin's edit)", async () => {
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const editor = makeNode(scopeId);
    const computing = makeNode(scopeId);
    const receiver = makeNode(scopeId);
    const a = note(writer, "First", "alpha body");
    pull(writer, editor);
    edit(editor, a.id, "alpha body, edited elsewhere");
    pull(writer, computing);
    pull(editor, computing);
    await embedPendingEntries(wctx(computing), computing.dataDir, 20, loaderFor(1));

    // The receiver has the create (rev 1) but not the editor's update (rev 2) the vector describes.
    pull(writer, receiver);
    const embedding = allEvents([computing]).find((e) => e.part === "embedding")!;
    expect(applyEvent(receiver.db, embedding).outcome).toBe("deferred");
    expect(currentVectors(receiver.db)).toEqual([]);
    pull(editor, receiver);
    expect(pendingEmbeddingEvents(receiver.db)).toBe(0);
    expect(currentVectors(receiver.db)).toEqual(currentVectors(computing.db));
  });

  it("never lets a vector for a superseded revision replace the current one", async () => {
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const computing = makeNode(scopeId);
    const receiver = makeNode(scopeId);
    const a = note(writer, "First", "alpha body");
    pull(writer, computing);
    await embedPendingEntries(wctx(computing), computing.dataDir, 20, loaderFor(1)); // rev 1
    edit(writer, a.id, "alpha body, second revision");
    pull(writer, computing);
    await embedPendingEntries(wctx(computing), computing.dataDir, 20, loaderFor(1)); // rev 2

    const events = allEvents([writer, computing]);
    const [oldVector, newVector] = events.filter((e) => e.part === "embedding").sort((x, y) => (x.hlc < y.hlc ? -1 : 1));
    for (const e of events.filter((x) => x.part !== "embedding")) applyEvent(receiver.db, e);
    expect(applyEvent(receiver.db, newVector!).outcome).toBe("fast-forward");
    expect(applyEvent(receiver.db, oldVector!).outcome).toBe("fast-forward"); // consumed: its revision is known and superseded
    expect(applyEvent(receiver.db, oldVector!).outcome).toBe("already-known");
    expect(currentVectors(receiver.db)).toEqual(currentVectors(computing.db));
    expect((receiver.db.prepare("SELECT rev FROM embeddings WHERE entry_id = ?").get(a.id) as { rev: string }).rev).toBe(newVector!.rev);
    expect(siblingCount(receiver.db)).toBe(0);
  });

  it("keeps the greater-HLC vector when two nodes compute the same revision, and keeps separate models apart", async () => {
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const c1 = makeNode(scopeId);
    const c2 = makeNode(scopeId);
    note(writer, "First", "alpha body");
    pull(writer, c1);
    pull(writer, c2);
    await embedPendingEntries(wctx(c1), c1.dataDir, 20, loaderFor(1));
    await embedPendingEntries(wctx(c2), c2.dataDir, 20, loaderFor(2));
    const vectors = allEvents([c1, c2]).filter((e) => e.part === "embedding");
    const later = vectors.reduce((x, y) => (x.hlc > y.hlc ? x : y));

    const forward = makeNode(scopeId);
    const backward = makeNode(scopeId);
    pull(writer, forward);
    pull(writer, backward);
    for (const e of vectors) applyEvent(forward.db, e);
    for (const e of [...vectors].reverse()) applyEvent(backward.db, e);
    expect(currentVectors(forward.db)).toEqual(currentVectors(backward.db));
    expect(forward.db.prepare("SELECT updated_hlc FROM embeddings").all()).toEqual([{ updated_hlc: later.hlc }]);

    // A vector from another model is stored alongside, never replacing the first.
    const otherModel: WireEvent = { ...later, eventId: newId(), originSeq: later.originSeq + 1000, payload: { ...later.payload, model_id: "other/model@rev" } };
    applyEvent(forward.db, otherModel);
    expect(forward.db.prepare("SELECT model_id FROM embeddings ORDER BY model_id").all()).toHaveLength(2);
    // Only the local model is indexed for search, so another model's vectors never crowd the k-nearest candidates.
    expect(forward.db.prepare("SELECT COUNT(*) AS n FROM embeddings_vec0").get()).toEqual({ n: 1 });
  });

  it("stores a malformed vector as an event only, never as a vector", async () => {
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const computing = makeNode(scopeId);
    note(writer, "First", "alpha body");
    pull(writer, computing);
    await embedPendingEntries(wctx(computing), computing.dataDir, 20, loaderFor(1));
    const good = allEvents([computing]).find((e) => e.part === "embedding")!;
    pull(computing, writer);
    const before = currentVectors(writer.db);
    const local = good.payload.vector as number[];
    const malformed = [
      { dim: 2, vector: [1, 0] },
      { dim: local.length, vector: [...local.slice(1), Number.NaN] },
      { model_id: "other/model@q8", dim: null, vector: [1, 0] },
      { model_id: "other/model@q8", dim: 3, vector: [1, 0] },
    ];
    for (const [i, fields] of malformed.entries()) {
      const bad: WireEvent = { ...good, eventId: newId(), originSeq: good.originSeq + 1000 + i, payload: { ...good.payload, ...fields } };
      expect(applyEvent(writer.db, bad).outcome).toBe("fast-forward");
    }
    expect(currentVectors(writer.db)).toEqual(before);
  });

  it("drops a vector for a purged entry, whichever order the purge and the vector arrive in", async () => {
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const computing = makeNode(scopeId);
    const a = note(writer, "First", "alpha body");
    pull(writer, computing);
    await embedPendingEntries(wctx(computing), computing.dataDir, 20, loaderFor(1));
    purgeEntry(wctx(writer), a.ref, "test purge");

    const events = allEvents([writer, computing]);
    const embedding = events.find((e) => e.part === "embedding")!;
    const rest = events.filter((e) => e.part !== "embedding");
    const vectorFirst = makeNode(scopeId);
    applyEvent(vectorFirst.db, embedding);
    for (const e of rest) applyEvent(vectorFirst.db, e);
    const vectorLast = makeNode(scopeId);
    for (const e of rest) applyEvent(vectorLast.db, e);
    applyEvent(vectorLast.db, embedding);
    for (const n of [vectorFirst, vectorLast]) {
      expect(n.db.prepare("SELECT COUNT(*) AS n FROM embeddings").get()).toEqual({ n: 0 });
      expect(pendingEmbeddingEvents(n.db)).toBe(0);
    }
  });

  it("drops a vector once its entry's content moves on, so search falls back to full text until a current vector arrives", async () => {
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const computing = makeNode(scopeId);
    const a = note(writer, "First", "alpha body");
    pull(writer, computing);
    await embedPendingEntries(wctx(computing), computing.dataDir, 20, loaderFor(1));
    pull(computing, writer);
    expect(currentVectors(writer.db)).toHaveLength(1);
    edit(writer, a.id, "alpha body, second revision");
    expect(currentVectors(writer.db)).toEqual([]);
    expect((writer.db.prepare("SELECT COUNT(*) AS n FROM embeddings_vec0").get() as { n: number }).n).toBe(0);
    pull(writer, computing);
    expect(currentVectors(computing.db)).toEqual([]);
  });

  it("opens a version 28 database that lacks the vector index: the schema 29 replay creates it", async () => {
    const node = makeNode(newId());
    note(node, "First", "alpha body");
    await embedPendingEntries(wctx(node), node.dataDir, 20, loaderFor(1));
    const before = currentVectors(node.db);
    const path = node.db.name;
    node.db.exec("DROP TABLE embeddings_vec0");
    node.db.pragma("user_version = 28");
    node.db.close();
    const reopened = openDatabase(path);
    expect(currentVectors(reopened)).toEqual(before);
    expect(reopened.prepare("SELECT COUNT(*) AS n FROM embeddings_vec0").get()).toEqual({ n: 1 });
    reopened.close();
  });

  it("applies embeddings left pending before the fix once, on the next pull, even for an entry that never changes again", async () => {
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const computing = makeNode(scopeId);
    const receiver = makeNode(scopeId);
    note(writer, "First", "alpha body");
    pull(writer, computing);
    await embedPendingEntries(wctx(computing), computing.dataDir, 20, loaderFor(1));
    pull(computing, receiver);
    // What a node running the old apply holds: the embedding event stored, never materialized.
    receiver.db.prepare("UPDATE events SET materialized = 0 WHERE part = 'embedding'").run();
    receiver.db.exec("DELETE FROM embeddings_vec0; DELETE FROM embeddings;");
    pull(computing, receiver); // redelivery is already-known, so it cannot repair this by itself
    expect(pendingEmbeddingEvents(receiver.db)).toBe(1);
    retryPendingEmbeddings(receiver.db);
    expect(pendingEmbeddingEvents(receiver.db)).toBe(0);
    expect(currentVectors(receiver.db)).toEqual(currentVectors(computing.db));
  });

  it("rebuild re-derives vectors from embedding events and keeps one waiting for its content pending", async () => {
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const editor = makeNode(scopeId);
    const computing = makeNode(scopeId);
    const receiver = makeNode(scopeId);
    const a = note(writer, "First", "alpha body");
    const b = note(writer, "Second", "beta body");
    pull(writer, editor);
    edit(editor, b.id, "beta body, edited elsewhere");
    pull(writer, computing);
    pull(editor, computing);
    await embedPendingEntries(wctx(computing), computing.dataDir, 20, loaderFor(1));
    pull(writer, receiver);
    for (const e of allEvents([computing]).filter((x) => x.part === "embedding")) applyEvent(receiver.db, e); // b's vector describes the editor's revision, not here yet
    expect(pendingEmbeddingEvents(receiver.db)).toBe(1);
    const before = currentVectors(receiver.db);
    expect(before).toHaveLength(1);

    receiver.db.exec("DELETE FROM embeddings_vec0; DELETE FROM embeddings;"); // a lost vector comes back
    rebuild(receiver.db);
    expect(currentVectors(receiver.db)).toEqual(before);
    expect(pendingEmbeddingEvents(receiver.db)).toBe(1);
    pull(editor, receiver);
    expect(pendingEmbeddingEvents(receiver.db)).toBe(0);
    expect(currentVectors(receiver.db)).toEqual(currentVectors(computing.db));
    expect(receiver.db.prepare("SELECT entry_id FROM embeddings ORDER BY entry_id").all()).toEqual([a.id, b.id].sort().map((entry_id) => ({ entry_id })));
  });

  it("converges (RP-AC-5): any delivery order and duplication of content and embedding events gives every replica the same vectors", async () => {
    // A fixed multi-origin history: a writer, an editor on another node, and two computing nodes
    // (one lagging), so the log holds current, superseded and duplicate-revision vectors.
    const scopeId = newId();
    const writer = makeNode(scopeId);
    const editor = makeNode(scopeId);
    const c1 = makeNode(scopeId);
    const c2 = makeNode(scopeId);
    const a = note(writer, "First", "alpha body");
    const b = note(writer, "Second", "beta body");
    pull(writer, c1);
    pull(writer, c2);
    await embedPendingEntries(wctx(c1), c1.dataDir, 20, loaderFor(1));
    await embedPendingEntries(wctx(c2), c2.dataDir, 20, loaderFor(2));
    pull(writer, editor);
    edit(editor, a.id, "alpha body, edited elsewhere");
    edit(writer, b.id, "beta body, second revision");
    pull(editor, c1);
    pull(writer, c1);
    await embedPendingEntries(wctx(c1), c1.dataDir, 20, loaderFor(1));
    pull(writer, c2);
    await embedPendingEntries(wctx(c2), c2.dataDir, 20, loaderFor(2)); // c2 has b's edit but not a's

    const events = allEvents([writer, editor, c1, c2]);
    expect(events.filter((e) => e.part === "embedding").length).toBe(7);
    // The reference: a node that received everything in causal (per-origin pull) order.
    const reference = makeNode(scopeId);
    for (const from of [writer, editor, c1, c2]) pull(from, reference);
    for (const from of [writer, editor, c1, c2]) pull(from, reference);
    const expected = currentVectors(reference.db);
    expect(expected).toHaveLength(2);
    for (const from of [writer, editor, c2]) pull(from, c1);
    expect(currentVectors(c1.db)).toEqual(expected); // a computing node that saw everything agrees

    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(events, { minLength: events.length, maxLength: events.length }),
        fc.array(fc.nat({ max: events.length - 1 }), { maxLength: 6 }),
        async (order, duplicates) => {
          const replica = makeNode(scopeId);
          const delivery = [...order];
          for (const i of duplicates) delivery.splice(i % (delivery.length + 1), 0, events[i]!);
          for (const e of delivery) applyEvent(replica.db, e);
          expect(pendingEmbeddingEvents(replica.db)).toBe(0);
          expect(siblingCount(replica.db)).toBe(0);
          expect(currentVectors(replica.db)).toEqual(expected);
          expect(staleVectorCount(replica.db)).toBe(0);
          rebuild(replica.db);
          expect(currentVectors(replica.db)).toEqual(expected);
          replica.db.close();
        },
      ),
      { numRuns: 25 },
    );
  }, 60_000);
});
