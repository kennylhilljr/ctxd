import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { HlcClock } from "../../src/core/hlc.js";
import { deterministicId, newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { flagEntry } from "../../src/store/flag.js";
import { pinPublicKey } from "../../src/security/event-signatures.js";
import { pullFromPeer, servePull, type PullRequest } from "../../src/sync/pull.js";

/**
 * RP-AC-4: if sync stops mid-transfer and restarts, ctxd neither duplicates nor drops events.
 * The real `pullFromPeer` loop pulls from a fake transport that answers with the hub's own
 * `servePull` in small pages and fails partway through the transfer, the way a dropped connection
 * or a peer going away would; the next pull resumes from the persisted watermark.
 */

const PAGE = 3;

function now(): string {
  return new Date().toISOString();
}

function node(name: string) {
  const db = openDatabase(":memory:", { create: true });
  const nodeId = newId();
  const humanId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, name, now());
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(deterministicId("scope", "sample-app"), now());
  return { db, nodeId, humanId, clock: new HlcClock(nodeId) };
}

type Node = ReturnType<typeof node>;

function ctx(n: Node): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId, flags: new Map([["signed_events", true]]) };
}

/** Writes `count` notes (and flags every third one, so status events travel too). */
function writeNotes(hub: Node, count: number, prefix: string): void {
  for (let i = 0; i < count; i++) {
    const w = writeEntry(ctx(hub), { scope: "sample-app", kind: "note", title: `${prefix} ${i}`, body: `Body ${i}`, request_id: newId() } as never);
    if ("held" in w) throw new Error("unexpected hold");
    if (i % 3 === 0) flagEntry(ctx(hub), { ref: w.ref, problem: "stale", reason: `Check ${i}`, request_id: newId() });
  }
}

/** Registers `hub` as a key-bound peer of `target`, as `ctxd node add-peer --node-id --public-key` does. */
function addPeer(target: Node, hub: Node): string {
  const publicKey = (hub.db.prepare("SELECT public_key FROM events WHERE public_key IS NOT NULL LIMIT 1").get() as { public_key: string }).public_key;
  const peerId = newId();
  target.db.prepare(
    "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, remote_node_id, remote_public_key) VALUES (?, 'hub', 'http://127.0.0.1:1', 'home', ?, 'token', ?, ?, ?)",
  ).run(peerId, newId(), now(), hub.nodeId, publicKey);
  pinPublicKey(target.db, hub.nodeId, publicKey, 0);
  return peerId;
}

type Failure = "connection" | "truncated-body";

/**
 * A transport serving the hub's real pull responses `PAGE` events at a time. The request numbered
 * `failOn` (1-based) fails: either the connection drops before any response, or the response
 * arrives with a body cut off mid-transfer.
 */
function transport(hub: Node, failOn?: { request: number; how: Failure }): { fetch: typeof fetch; requests: () => number } {
  let requests = 0;
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    requests++;
    const req = JSON.parse(String(init?.body)) as PullRequest;
    const body = JSON.stringify(servePull(hub.db, "home", { ...req, limit: PAGE }));
    if (failOn?.request === requests) {
      if (failOn.how === "connection") throw new TypeError("fetch failed: socket hang up");
      return new Response(body.slice(0, Math.floor(body.length / 2)), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests: () => requests };
}

function pull(target: Node, peerId: string, fetchImpl: typeof fetch) {
  return pullFromPeer(target.db, target.nodeId, { peerId, name: "hub", url: "http://127.0.0.1:1", outgoingToken: "token" }, fetchImpl);
}

function eventIds(db: Database.Database): string[] {
  return (db.prepare("SELECT event_id FROM events ORDER BY origin_node, origin_seq").all() as { event_id: string }[]).map((r) => r.event_id);
}

function materialized(db: Database.Database): unknown {
  return {
    entries: db.prepare("SELECT entry_id, title, body, status, status_before, content_rev, status_rev FROM entries ORDER BY entry_id").all(),
    flags: db.prepare("SELECT flag_id, entry_id, problem, reason, resolved FROM flags ORDER BY flag_id").all(),
  };
}

function seqs(db: Database.Database): number[] {
  return (db.prepare("SELECT origin_seq FROM events ORDER BY origin_node, origin_seq").all() as { origin_seq: number }[]).map((r) => r.origin_seq);
}

function throughSeq(target: Node, origin: string): number | undefined {
  return (target.db.prepare("SELECT through_seq FROM sync_state WHERE peer_node = 'hub' AND origin_node = ?").get(origin) as { through_seq: number } | undefined)?.through_seq;
}

describe("RP-AC-4: sync stopped mid-transfer and restarted", () => {
  for (const how of ["connection", "truncated-body"] as const) {
    it(`RP-AC-4: a transfer cut off partway resumes from the last completed page with no event duplicated or dropped (${how})`, async () => {
      const hub = node("hub");
      const target = node("target");
      writeNotes(hub, 8, "Note");
      const peerId = addPeer(target, hub);
      const total = eventIds(hub.db).length;
      expect(total).toBeGreaterThan(PAGE * 3); // enough pages that the cut lands mid-transfer

      // The third request fails: two pages are in, the rest is not.
      const first = transport(hub, { request: 3, how });
      await expect(pull(target, peerId, first.fetch)).rejects.toThrow();
      const partial = eventIds(target.db);
      expect(partial).toEqual(eventIds(hub.db).slice(0, PAGE * 2));
      expect(throughSeq(target, hub.nodeId)).toBe(seqs(hub.db)[PAGE * 2 - 1]);
      expect(target.db.prepare("SELECT COUNT(*) AS n FROM sync_rejections").get()).toEqual({ n: 0 });

      // Restarted: the next pull asks only for what is missing and completes the transfer.
      const second = transport(hub);
      const outcome = await pull(target, peerId, second.fetch);
      expect(outcome.rejected).toBe(0);
      expect(outcome.pulled + outcome.conflicts + outcome.deferred).toBe(total - PAGE * 2);
      expect(second.requests()).toBe(Math.ceil((total - PAGE * 2) / PAGE));
      expect(eventIds(target.db)).toEqual(eventIds(hub.db));
      expect(materialized(target.db)).toEqual(materialized(hub.db));
      expect(throughSeq(target, hub.nodeId)).toBe(seqs(hub.db).at(-1));

      // A later pull with nothing new applies nothing.
      await expect(pull(target, peerId, transport(hub).fetch)).resolves.toMatchObject({ pulled: 0, conflicts: 0, deferred: 0, rejected: 0 });
      expect(eventIds(target.db)).toEqual(eventIds(hub.db));
    });
  }

  it("RP-AC-4: a page applied but not yet recorded (a crash before its watermark is stored) is re-sent on restart and applied once", async () => {
    const hub = node("hub");
    const target = node("target");
    writeNotes(hub, 6, "Note");
    const peerId = addPeer(target, hub);

    await pull(target, peerId, transport(hub).fetch);
    expect(eventIds(target.db)).toEqual(eventIds(hub.db));
    const before = materialized(target.db);

    // Simulate a crash after the last page's events were applied but before its `through` was
    // stored: pullFromPeer applies each event in its own transaction and stores the page's
    // watermark afterwards, so that window exists. The watermark is wound back one page, so the
    // restart is sent those events again.
    const hubSeqs = seqs(hub.db);
    target.db.prepare("UPDATE sync_state SET through_seq = ? WHERE peer_node = 'hub'").run(hubSeqs[hubSeqs.length - 1 - PAGE]);
    const already = eventIds(hub.db).length;
    writeNotes(hub, 2, "Later");
    const outcome = await pull(target, peerId, transport(hub).fetch);

    expect(outcome.rejected).toBe(0);
    // The re-sent page is already known: only the later events count as applied.
    expect(outcome.pulled + outcome.conflicts + outcome.deferred).toBe(eventIds(hub.db).length - already);
    expect(eventIds(target.db)).toEqual(eventIds(hub.db));
    expect(new Set(eventIds(target.db)).size).toBe(eventIds(target.db).length);
    expect(materialized(target.db)).toEqual(materialized(hub.db));
    expect(materialized(target.db)).not.toEqual(before); // the later notes arrived too
  });
});
