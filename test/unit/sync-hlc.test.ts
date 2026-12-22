import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { decodeHlc, encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { deterministicId, newId } from "../../src/core/ids.js";
import { SYSTEM_SCOPE_ID } from "../../src/core/kinds.js";
import { openDatabase } from "../../src/store/db.js";
import { MAX_MERGED_HLC_AHEAD_MS } from "../../src/store/hlc.js";
import { purgeEntry } from "../../src/store/purge.js";
import { rebuild } from "../../src/store/rebuild.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { pinPublicKey } from "../../src/security/event-signatures.js";
import { applyEvent, toWireEvent, type EventRow, type WireEvent } from "../../src/sync/apply.js";
import { pullFromPeer } from "../../src/sync/pull.js";

/**
 * #250, RP-AC-1, Spec 7.3: a replicated event whose hlc is more than MAX_MERGED_HLC_AHEAD_MS ahead
 * of the receiver's wall clock is held in sync_rejections (reason `hlc_ahead ...`) instead of
 * stored, retried on every later pull, and applied once the clock is within the bound. The rest of
 * the page applies and the cursor advances past the held event.
 */

const HOUR = 3_600_000;

afterEach(() => {
  vi.useRealTimers();
});

/** Freezes only Date (pulls use real promises) at `ms`. */
function setWall(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ms);
}

function iso(): string {
  return new Date().toISOString();
}

function node(name: string, skewMs = 0) {
  const db = openDatabase(":memory:", { create: true });
  const nodeId = newId();
  const humanId = newId();
  const scopeId = deterministicId("scope", "sample-app");
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, name, iso());
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), iso());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(scopeId, iso());
  db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, '_system', 'system', 'all', 'local-only', ?)").run(SYSTEM_SCOPE_ID, iso());
  const ctx: WriteContext = {
    db,
    clock: new HlcClock(nodeId, () => Date.now() + skewMs),
    nodeId,
    clientId: humanId,
    flags: new Map([["signed_events", true]]),
  };
  return { db, nodeId, humanId, scopeId, ctx };
}

type Node = ReturnType<typeof node>;

function lastEvent(n: Node): WireEvent {
  return toWireEvent(n.db.prepare("SELECT * FROM events WHERE origin_node = ? ORDER BY origin_seq DESC LIMIT 1").get(n.nodeId) as EventRow);
}

function wroteNote(n: Node, title = "Note"): WireEvent {
  writeEntry(n.ctx, { scope: "sample-app", kind: "note", title, body: "Body text", request_id: newId() });
  return lastEvent(n);
}

function addPeer(target: Database.Database, peerNodeId: string, publicKey: string): string {
  const peerId = newId();
  target.prepare(
    "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, remote_node_id, remote_public_key) VALUES (?, 'hub', 'http://127.0.0.1:1', 'home', ?, 'token', ?, ?, ?)",
  ).run(peerId, newId(), iso(), peerNodeId, publicKey);
  pinPublicKey(target, peerNodeId, publicKey, 0);
  return peerId;
}

function serving(items: unknown[], pageSize = Number.MAX_SAFE_INTEGER): typeof fetch {
  let offset = 0;
  return (async () => {
    const page = items.slice(offset, offset + pageSize);
    offset += page.length;
    const through: Record<string, number> = {};
    for (const e of page as WireEvent[]) through[e.originNode] = Math.max(through[e.originNode] ?? 0, e.originSeq);
    return new Response(JSON.stringify({ events: page, through, more: offset < items.length }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function pull(target: Node, peerId: string, items: unknown[], pageSize?: number) {
  return pullFromPeer(target.db, target.nodeId, { peerId, name: "hub", url: "http://127.0.0.1:1", outgoingToken: "token" }, serving(items, pageSize));
}

function rejections(target: Node) {
  return target.db.prepare("SELECT event_id, reason, attempts, raw FROM sync_rejections ORDER BY event_id").all() as
    { event_id: string; reason: string; attempts: number; raw: string | null }[];
}

function stored(target: Node, eventId: string): boolean {
  return target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(eventId) !== undefined;
}

function throughSeq(target: Node, origin: string): number | undefined {
  return (target.db.prepare("SELECT through_seq FROM sync_state WHERE peer_node = 'hub' AND origin_node = ?").get(origin) as { through_seq: number } | undefined)?.through_seq;
}

/** Materialized entries as comparable rows. */
function entries(n: Node) {
  return n.db.prepare("SELECT entry_id, title, body, content_rev FROM entries ORDER BY entry_id").all();
}

/** `event` re-stamped at `physical` (unsigned; for the direct-apply bound checks, which run on an unsigned-tolerant path). */
function at(event: WireEvent, physical: number): WireEvent {
  const { node: hlcNode } = decodeHlc(event.hlc);
  return { ...event, hlc: encodeHlc({ physical, counter: 0, node: hlcNode }), signature: null, publicKey: null };
}

describe("replicated events far ahead of the wall clock (#250, RP-AC-1, Spec 7.3)", () => {
  it("applies an event exactly at the bound and refuses one a millisecond beyond it, before storage", () => {
    const wall = Date.UTC(2026, 0, 1);
    setWall(wall);
    const hub = node("hub");
    hub.ctx.flags.set("signed_events", false);
    const target = node("target");
    const atBound = at(wroteNote(hub, "At bound"), wall + MAX_MERGED_HLC_AHEAD_MS);
    const beyond = at(wroteNote(hub, "Beyond"), wall + MAX_MERGED_HLC_AHEAD_MS + 1);

    expect(applyEvent(target.db, atBound).outcome).toBe("fast-forward");
    expect(() => applyEvent(target.db, beyond)).toThrow(`hlc_ahead physical_ms=${wall + MAX_MERGED_HLC_AHEAD_MS + 1} skew_ms=${MAX_MERGED_HLC_AHEAD_MS + 1} limit_ms=${MAX_MERGED_HLC_AHEAD_MS}`);
    expect(stored(target, beyond.eventId)).toBe(false);
    // A malformed hlc keeps its own reason.
    expect(() => applyEvent(target.db, { ...beyond, hlc: "not-an-hlc" })).toThrow(/Invalid HLC/);
  });

  it("lets a duplicate of an already-stored future event through as already-known (legacy data)", () => {
    const wall = Date.UTC(2026, 0, 1);
    setWall(wall);
    const hub = node("hub");
    hub.ctx.flags.set("signed_events", false);
    const target = node("target");
    const legacy = at(wroteNote(hub), wall + 2 * MAX_MERGED_HLC_AHEAD_MS);
    setWall(wall + 2 * MAX_MERGED_HLC_AHEAD_MS); // stored while it was within the bound
    applyEvent(target.db, legacy);
    setWall(wall);
    expect(applyEvent(target.db, legacy).outcome).toBe("already-known");
  });

  it("holds a signed event from a peer 48h ahead, applies the rest of the page, advances the cursor, and releases it on a later empty pull", async () => {
    const wall = Date.UTC(2026, 0, 1);
    setWall(wall);
    const target = node("target");
    const fast = node("hub", 48 * HOUR);
    const held = wroteNote(fast, "From the future");
    fast.ctx.clock = new HlcClock(fast.nodeId, () => Date.now()); // the peer fixes its clock
    // The allocator still merges nothing beyond the bound, so this one is stamped at the real wall clock.
    const later = wroteNote(fast, "After the fix");
    expect(decodeHlc(later.hlc).physical).toBe(wall);
    const peerId = addPeer(target.db, fast.nodeId, held.publicKey!);

    const first = await pull(target, peerId, [held, later], 1);
    expect(first).toMatchObject({ pulled: 1, rejected: 1 });
    expect(stored(target, held.eventId)).toBe(false);
    expect(stored(target, later.eventId)).toBe(true);
    expect(throughSeq(target, fast.nodeId)).toBe(later.originSeq);
    expect(rejections(target)).toEqual([{ event_id: held.eventId, attempts: 1, raw: expect.any(String), reason: expect.stringMatching(/^hlc_ahead physical_ms=\d+ skew_ms=\d+ limit_ms=86400000$/) }]);

    // Still beyond the bound: held again, attempts count up.
    setWall(wall + 12 * HOUR);
    expect(await pull(target, peerId, [])).toMatchObject({ pulled: 0, rejected: 1 });
    expect(rejections(target)[0]!.attempts).toBe(2);

    // Within the bound: the retry at the start of the next pull applies it and clears the row.
    setWall(wall + 24 * HOUR);
    expect(await pull(target, peerId, [])).toMatchObject({ pulled: 1, rejected: 0 });
    expect(stored(target, held.eventId)).toBe(true);
    expect(rejections(target)).toEqual([]);

    // A local update after the released create sorts after it, and rebuild matches live state.
    const entryId = held.entryId;
    writeEntry(target.ctx, { scope: "sample-app", id: entryId, kind: "note", title: "Edited here", body: "Body text", request_id: newId(), expected_rev: (target.db.prepare("SELECT content_rev FROM entries WHERE entry_id = ?").get(entryId) as { content_rev: string }).content_rev });
    const update = lastEvent(target);
    expect(update.hlc > held.hlc).toBe(true);
    const live = entries(target);
    rebuild(target.db);
    expect(entries(target)).toEqual(live);
  });

  it("holds a forged far-future event under its signature reason, not as a clock hold", async () => {
    const wall = Date.UTC(2026, 0, 1);
    setWall(wall);
    const target = node("target");
    const fast = node("hub", 48 * HOUR);
    const event = wroteNote(fast);
    const peerId = addPeer(target.db, fast.nodeId, event.publicKey!);
    await pull(target, peerId, [{ ...event, payload: { ...(event.payload as Record<string, unknown>), body: "Changed in transit" } }]);
    expect(rejections(target)[0]!.reason).not.toMatch(/^hlc_ahead/);
  });

  // A held row cannot keep the item of an entry purged here (7.6.6), so the event is stored stripped, as before #250, not dropped.
  it("stores a far-future event for an entry already purged here stripped, instead of holding it", async () => {
    const wall = Date.UTC(2026, 0, 1);
    setWall(wall);
    const target = node("target");
    const hub = node("hub");
    const { ref } = writeEntry(hub.ctx, { scope: "sample-app", kind: "note", title: "Leaky", body: "Body text", request_id: newId() });
    const created = lastEvent(hub);
    const peerId = addPeer(target.db, hub.nodeId, created.publicKey!);
    await pull(target, peerId, [created]);
    purgeEntry(target.ctx, ref, "Leaked a credential.");
    hub.ctx.clock = new HlcClock(hub.nodeId, () => Date.now() + 48 * HOUR);
    writeEntry(hub.ctx, { scope: "sample-app", id: created.entryId, kind: "note", title: "Leaky", body: "Still leaky", request_id: newId(), expected_rev: created.rev });
    const update = lastEvent(hub);

    expect(await pull(target, peerId, [update])).toMatchObject({ purged: 1, rejected: 0 });
    expect(target.db.prepare("SELECT payload_stripped FROM events WHERE event_id = ?").get(update.eventId)).toEqual({ payload_stripped: 1 });
    expect(rejections(target)).toEqual([]);
  });

  // RP-AC-1: convergence after clocks catch up, for any excess skew, paging, duplicate delivery and retry timing.
  it("converges with the sender once the clock catches up (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 72 * HOUR }), // excess skew beyond the bound
        fc.integer({ min: 1, max: 4 }), // page size
        fc.boolean(), // deliver the page twice
        fc.array(fc.integer({ min: 0, max: 48 * HOUR }), { minLength: 0, maxLength: 3 }), // intermediate retry times before catching up
        async (excess, pageSize, duplicate, retries) => {
          const wall = Date.UTC(2026, 0, 1);
          setWall(wall);
          const target = node("target");
          const fast = node("hub", MAX_MERGED_HLC_AHEAD_MS + excess);
          const created = wroteNote(fast, "Ahead");
          const second = wroteNote(fast, "Ahead too");
          const items = duplicate ? [created, second, created, second] : [created, second];
          const peerId = addPeer(target.db, fast.nodeId, created.publicKey!);
          await pull(target, peerId, items, pageSize);
          expect(stored(target, created.eventId)).toBe(false);
          expect(throughSeq(target, fast.nodeId)).toBe(second.originSeq);
          for (const r of [...retries].sort((a, b) => a - b)) {
            setWall(wall + r);
            await pull(target, peerId, []);
          }
          setWall(wall + excess);
          await pull(target, peerId, []);
          expect(rejections(target)).toEqual([]);
          expect(entries(target)).toEqual(entries(fast));
          const live = entries(target);
          rebuild(target.db);
          expect(entries(target)).toEqual(live);
          vi.useRealTimers();
        },
      ),
      { numRuns: 25 },
    );
  });
});
