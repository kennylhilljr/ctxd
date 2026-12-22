import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { deterministicId, newId } from "../../src/core/ids.js";
import { SYSTEM_SCOPE_ID } from "../../src/core/kinds.js";
import { openDatabase } from "../../src/store/db.js";
import { purgeEntry } from "../../src/store/purge.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { pinPublicKey } from "../../src/security/event-signatures.js";
import { toWireEvent, type EventRow, type WireEvent } from "../../src/sync/apply.js";
import { pullFromPeer } from "../../src/sync/pull.js";

/**
 * LLD context hygiene v3 7.6.6 step 6 (#252), CH-AC-4: when a pull applies a purge to the main
 * database, the purged text is gone from the raw bytes of the receiving node's database file and
 * WAL once the pull finishes. The marker rule is the one in purge-scrub.test.ts: it starts with
 * "zz" and no other word here starts with "z", so FTS5 stores the term whole.
 */

const MARKER = "zzqxsyncscrubmarker";

function now(): string {
  return new Date().toISOString();
}

function node(name: string) {
  const path = join(mkdtempSync(join(tmpdir(), `ctxd-sync-scrub-${name}-`)), "ctxd.db");
  const db = openDatabase(path, { create: true });
  const nodeId = newId();
  const humanId = newId();
  const scopeId = deterministicId("scope", "sample-app");
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, name, now());
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(scopeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, '_system', 'system', 'all', 'local-only', ?)").run(SYSTEM_SCOPE_ID, now());
  return { db, path, nodeId, humanId };
}

type Node = ReturnType<typeof node>;

function ctx(n: Node): WriteContext {
  return { db: n.db, clock: new HlcClock(n.nodeId), nodeId: n.nodeId, clientId: n.humanId, flags: new Map([["signed_events", true]]) };
}

function events(n: Node): WireEvent[] {
  return (n.db.prepare("SELECT * FROM events ORDER BY origin_seq").all() as EventRow[]).map(toWireEvent);
}

/** Registers the key-bound peer `hub` on `target`, as `ctxd node add-peer --node-id --public-key` does. */
function addPeer(target: Database.Database, peerNodeId: string, publicKey: string): string {
  const peerId = newId();
  target.prepare(
    "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, remote_node_id, remote_public_key) VALUES (?, 'hub', 'http://127.0.0.1:1', 'home', ?, 'token', ?, ?, ?)",
  ).run(peerId, newId(), now(), peerNodeId, publicKey);
  pinPublicKey(target, peerNodeId, publicKey, 0);
  return peerId;
}

/** A fake peer serving `items` in one page. */
function serving(items: WireEvent[]): typeof fetch {
  return (async () => {
    const through: Record<string, number> = {};
    for (const e of items) through[e.originNode] = Math.max(through[e.originNode] ?? 0, e.originSeq);
    return new Response(JSON.stringify({ events: items, through, more: false }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function pull(target: Node, peerId: string, items: WireEvent[]) {
  return pullFromPeer(target.db, target.nodeId, { peerId, name: "hub", url: "http://127.0.0.1:1", outgoingToken: "token" }, serving(items));
}

function rawContains(dbPath: string): boolean {
  const needle = Buffer.from(MARKER);
  for (const path of [dbPath, `${dbPath}-wal`]) {
    if (existsSync(path) && readFileSync(path).includes(needle)) return true;
  }
  return false;
}

describe("a sync-applied purge scrubs the receiving node's database file (LLD context hygiene v3 7.6.6 step 6, CH-AC-4, #252)", () => {
  it("leaves the purged text in no FTS segment, page or WAL frame after the pull", async () => {
    const hub = node("hub");
    const target = node("target");
    const created = writeEntry(ctx(hub), { scope: "sample-app", kind: "note", title: `Alpha ${MARKER}`, body: `beta ${MARKER}`, request_id: newId() } as never) as { id: string; ref: string };
    const [create] = events(hub);
    const peerId = addPeer(target.db, hub.nodeId, create!.publicKey!);

    await expect(pull(target, peerId, [create!])).resolves.toMatchObject({ pulled: 1, rejected: 0 });
    target.db.pragma("wal_checkpoint(TRUNCATE)");
    expect(rawContains(target.path)).toBe(true); // sanity: the detection method sees the marker

    purgeEntry(ctx(hub), created.ref, "Leaked a credential.");
    const purge = events(hub).find((e) => e.op === "purge")!;
    await expect(pull(target, peerId, [purge])).resolves.toMatchObject({ rejected: 0 });

    expect((target.db.prepare("SELECT purged_at FROM entries WHERE entry_id = ?").get(created.id) as { purged_at: string | null }).purged_at).not.toBeNull();
    expect((target.db.prepare("SELECT count(*) AS n FROM entries_fts_data WHERE instr(block, ?) > 0").get(Buffer.from(MARKER)) as { n: number }).n).toBe(0);
    expect(rawContains(target.path)).toBe(false);
    target.db.close();
    hub.db.close();
    expect(rawContains(target.path)).toBe(false);
  });

  it("still scrubs when a later page of the same pull fails", async () => {
    const hub = node("hub");
    const target = node("target");
    const created = writeEntry(ctx(hub), { scope: "sample-app", kind: "note", title: `Alpha ${MARKER}`, body: `beta ${MARKER}`, request_id: newId() } as never) as { id: string; ref: string };
    const [create] = events(hub);
    const peerId = addPeer(target.db, hub.nodeId, create!.publicKey!);
    await pull(target, peerId, [create!]);
    target.db.pragma("wal_checkpoint(TRUNCATE)");
    expect(rawContains(target.path)).toBe(true);

    purgeEntry(ctx(hub), created.ref, "Leaked a credential.");
    const purge = events(hub).find((e) => e.op === "purge")!;
    let page = 0;
    const flaky = (async () => {
      page++;
      if (page > 1) return new Response("down", { status: 503 });
      const through = { [purge.originNode]: purge.originSeq };
      return new Response(JSON.stringify({ events: [purge], through, more: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    await expect(
      pullFromPeer(target.db, target.nodeId, { peerId, name: "hub", url: "http://127.0.0.1:1", outgoingToken: "token" }, flaky),
    ).rejects.toThrow("HTTP 503");

    expect((target.db.prepare("SELECT purged_at FROM entries WHERE entry_id = ?").get(created.id) as { purged_at: string | null }).purged_at).not.toBeNull();
    expect(rawContains(target.path)).toBe(false);
    target.db.close();
    hub.db.close();
  });
});
