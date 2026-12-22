import * as fc from "fast-check";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/hash.js";
import { startSyncServer } from "../../src/server/sync.js";
import type Database from "better-sqlite3";
import { encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { deterministicId, makeRev, newId } from "../../src/core/ids.js";
import { SYSTEM_SCOPE_ID } from "../../src/core/kinds.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { FileEventKeyProvider, pinPublicKey, signingCutoffAttestation, type SigningCutoff } from "../../src/security/event-signatures.js";
import { rebuild } from "../../src/store/rebuild.js";
import { toWireEvent, type EventRow, type WireEvent } from "../../src/sync/apply.js";
import { pullFromPeer, type PullResponse } from "../../src/sync/pull.js";

/**
 * Peer binding (LLD replication 7.7, issue 69): a key-bound peer may deliver only signed events.
 * Each test drives the real `pullFromPeer` loop against a fake peer that serves one fixed page.
 */

function now(): string {
  return new Date().toISOString();
}

function node(name: string) {
  const db = openDatabase(":memory:", { create: true });
  const nodeId = newId();
  const humanId = newId();
  const scopeId = deterministicId("scope", "sample-app");
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, name, now());
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(scopeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, '_system', 'system', 'all', 'local-only', ?)").run(SYSTEM_SCOPE_ID, now());
  return { db, nodeId, humanId, scopeId };
}

type Node = ReturnType<typeof node>;

function ctx(n: Node, signed: boolean): WriteContext {
  return { db: n.db, clock: new HlcClock(n.nodeId), nodeId: n.nodeId, clientId: n.humanId, flags: new Map([["signed_events", signed]]) };
}

/** Writes one note on `n` and returns its create event as it would travel on the wire. */
function wroteNote(n: Node, signed: boolean): WireEvent {
  writeEntry(ctx(n, signed), { scope: "sample-app", kind: "note", title: "Note", body: "Body text", request_id: newId() });
  return toWireEvent(n.db.prepare("SELECT * FROM events ORDER BY origin_seq DESC LIMIT 1").get() as EventRow);
}

/** Registers `peerNodeId` as a peer of `target`; bound peers also get their key pinned, as `ctxd node add-peer --node-id --public-key` does. */
function addPeer(target: Database.Database, peerNodeId: string | null, publicKey: string | null): string {
  const peerId = newId();
  target.prepare(
    "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, remote_node_id, remote_public_key) VALUES (?, 'hub', 'http://127.0.0.1:1', 'home', ?, 'token', ?, ?, ?)",
  ).run(peerId, newId(), now(), peerNodeId, publicKey);
  if (peerNodeId && publicKey) pinPublicKey(target, peerNodeId, publicKey, 0);
  return peerId;
}

/** A fake peer serving `events` in pages of `pageSize`, ignoring the request's vector, with its signed signature cutoff when given (#113). */
function serving(events: WireEvent[], pageSize = Number.MAX_SAFE_INTEGER, signing?: SigningCutoff): typeof fetch {
  let offset = 0;
  return (async () => {
    const page = events.slice(offset, offset + pageSize);
    offset += page.length;
    const through: Record<string, number> = {};
    for (const e of page) through[e.originNode] = Math.max(through[e.originNode] ?? 0, e.originSeq);
    const body: PullResponse = { events: page, through, more: offset < events.length, ...(signing ? { signing } : {}) };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function pull(target: Node, peerId: string, events: WireEvent[], pageSize?: number, signing?: SigningCutoff) {
  return pullFromPeer(target.db, target.nodeId, { peerId, name: "hub", url: "http://127.0.0.1:1", outgoingToken: "token" }, serving(events, pageSize, signing));
}

/** An unsigned acl event granting a client write access, claiming an arbitrary origin. */
function forgedGrant(target: Node, originNode: string, originSeq = 1): WireEvent {
  const eventId = newId();
  return {
    eventId, originNode, originSeq, hlc: encodeHlc({ physical: Date.now(), counter: 0, node: originNode }),
    scopeId: SYSTEM_SCOPE_ID, entryId: deterministicId("pool", "pool-dev"), op: "acl", part: "meta", parentRevs: [], rev: makeRev(1, eventId),
    clientId: target.humanId, sessionRef: null, requestId: null, requestHash: null,
    payload: { action: "pool_create", name: "pool-dev", description: "forged" }, prev: null,
  };
}

/** The reason recorded for a refused event (#74), or undefined when none was recorded. */
function rejection(target: Node, eventId: string): string | undefined {
  return (target.db.prepare("SELECT reason FROM sync_rejections WHERE event_id = ?").get(eventId) as { reason: string } | undefined)?.reason;
}

function bound(target: Node): { peerId: string; hub: Node; hubKey: string } {
  const hub = node("hub");
  const hubKey = wroteNote(hub, true).publicKey!;
  return { peerId: addPeer(target.db, hub.nodeId, hubKey), hub, hubKey };
}

describe("peer-bound replication (LLD replication 7.7)", () => {
  // RP-AC-7, RP-AC-8
  it("refuses an unsigned acl event a key-bound peer relays under a forged origin", async () => {
    const target = node("target");
    const { peerId } = bound(target);
    const forged = forgedGrant(target, newId());

    await expect(pull(target, peerId, [forged])).resolves.toMatchObject({ rejected: 1 });
    expect(rejection(target, forged.eventId)).toMatch(/refused unsigned event/);
    expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(forged.eventId)).toBeUndefined();
    expect(target.db.prepare("SELECT 1 FROM pools WHERE name = 'pool-dev'").get()).toBeUndefined();
  });

  // RP-AC-7, RP-AC-8: without the peer's signed signature cutoff, nothing shows the event is history from before it signed.
  it("refuses an unsigned event a key-bound peer sends under its own origin without its signed cutoff", async () => {
    const target = node("target");
    const { peerId, hub } = bound(target);
    const forged = forgedGrant(target, hub.nodeId);
    await expect(pull(target, peerId, [forged])).resolves.toMatchObject({ rejected: 1 });
    expect(rejection(target, forged.eventId)).toMatch(/refused unsigned event/);
    expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(forged.eventId)).toBeUndefined();
    expect(target.db.prepare("SELECT 1 FROM pools WHERE name = 'pool-dev'").get()).toBeUndefined();
  });

  // RP-AC-7: the refusal does not depend on the operation; an ordinary content create is refused too.
  it("refuses an unsigned content create a key-bound peer sends under its own origin without its signed cutoff", async () => {
    const target = node("target");
    const { peerId, hub } = bound(target);
    const unsigned: WireEvent = { ...wroteNote(hub, false), payloadHash: null, prevHash: null, signature: null, publicKey: null }; // the hub has signed, so its writes stay signed (#130); strip them to model a peer sending unsigned anyway
    await expect(pull(target, peerId, [unsigned])).resolves.toMatchObject({ rejected: 1, pulled: 0 });
    expect(rejection(target, unsigned.eventId)).toMatch(/refused unsigned event/);
    expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(unsigned.eventId)).toBeUndefined();
    expect(target.db.prepare("SELECT 1 FROM entries WHERE entry_id = ?").get(unsigned.entryId)).toBeUndefined();
  });

  // RP-AC-7: an unsigned purge is refused too, and the entry it targets keeps its content.
  it("refuses an unsigned purge event a key-bound peer relays, leaving the entry intact", async () => {
    const target = node("target");
    const { peerId } = bound(target);
    const note = wroteNote(target, false);
    const eventId = newId();
    const originNode = newId();
    const purge: WireEvent = {
      eventId, originNode, originSeq: 1, hlc: encodeHlc({ physical: Date.now(), counter: 0, node: originNode }),
      scopeId: target.scopeId, entryId: note.entryId, op: "purge", part: "meta", parentRevs: [], rev: makeRev(1, eventId),
      clientId: target.humanId, sessionRef: null, requestId: null, requestHash: null,
      payload: { fingerprint: "deadbeef", reason: "forged", scope_id: target.scopeId, kind: "note", slug: "note" }, prev: null,
    };
    await expect(pull(target, peerId, [purge])).resolves.toMatchObject({ rejected: 1 });
    expect(rejection(target, eventId)).toMatch(/refused unsigned event/);
    expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(eventId)).toBeUndefined();
    expect(target.db.prepare("SELECT title, purged_at FROM entries WHERE entry_id = ?").get(note.entryId)).toEqual({ title: "Note", purged_at: null });
  });

  // RP-AC-10
  it("applies a signed event a key-bound peer relays from another pinned origin", async () => {
    const target = node("target");
    const { peerId } = bound(target);
    const third = node("third");
    const relayed = wroteNote(third, true);
    pinPublicKey(target.db, third.nodeId, relayed.publicKey!, 0);

    expect((await pull(target, peerId, [relayed])).pulled).toBe(1);
    expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(relayed.eventId)).toBeDefined();
  });

  // RP-AC-10: the relay is verified against the origin's pinned key, not merely accepted because it is signed.
  it("refuses a signed event a key-bound peer relays when it fails verification against its origin's pinned key", async () => {
    const target = node("target");
    const { peerId } = bound(target);
    const third = node("third");
    const fourth = node("fourth");
    const genuine = wroteNote(third, true);
    pinPublicKey(target.db, third.nodeId, genuine.publicKey!, 0);
    const tampered: WireEvent = { ...genuine, payload: { ...genuine.payload, title: "Forged" } };
    const otherKey: WireEvent = { ...wroteNote(third, true), publicKey: wroteNote(fourth, true).publicKey };

    await expect(pull(target, peerId, [tampered, otherKey])).resolves.toMatchObject({ pulled: 0, rejected: 2 });
    for (const event of [tampered, otherKey]) {
      expect(rejection(target, event.eventId)).toMatch(/signature|public key|hash/i);
      expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(event.eventId)).toBeUndefined();
    }
    expect(target.db.prepare("SELECT 1 FROM entries WHERE entry_id = ?").get(genuine.entryId)).toBeUndefined();
  });

  // RP-AC-9
  it("lets a key-bound peer echo back this node's own older unsigned events", async () => {
    const target = node("target");
    const { peerId } = bound(target);
    const own = wroteNote(target, false);
    await expect(pull(target, peerId, [own])).resolves.toMatchObject({ pulled: 0, rejected: 0 });
  });

  // RP-AC-7
  it("treats a peer row with only a bound key as key-bound", async () => {
    const target = node("target");
    const peerId = addPeer(target.db, null, "some-public-key");
    const forged = forgedGrant(target, newId());
    await expect(pull(target, peerId, [forged])).resolves.toMatchObject({ rejected: 1 });
    expect(rejection(target, forged.eventId)).toMatch(/refused unsigned event/);
    expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(forged.eventId)).toBeUndefined();
  });

  // RP-AC-7
  it("treats a peer row with only a bound node id as key-bound", async () => {
    const target = node("target");
    const peerId = addPeer(target.db, newId(), null);
    const forged = forgedGrant(target, newId());
    await expect(pull(target, peerId, [forged])).resolves.toMatchObject({ rejected: 1 });
    expect(rejection(target, forged.eventId)).toMatch(/refused unsigned event/);
    expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(forged.eventId)).toBeUndefined();
  });

  // RP-AC-8
  it("records a refused unsigned event and still applies the rest of the page", async () => {
    const target = node("target");
    const { peerId, hub } = bound(target);
    const forged = forgedGrant(target, newId());
    const good = wroteNote(hub, true);
    await expect(pull(target, peerId, [forged, good])).resolves.toMatchObject({ rejected: 1, pulled: 1 });
    expect(rejection(target, forged.eventId)).toMatch(/refused unsigned event/);
    expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(good.eventId)).toBeDefined();
  });

  // RP-AC-5, RP-AC-7, RP-AC-8, RP-AC-10
  it("property (RP-AC-5): forged unsigned events are never stored, never stall the pull, and the signed events converge whatever the order and paging (#74)", async () => {
    const hub = node("hub");
    const third = node("third");
    const signed = [wroteNote(hub, true), wroteNote(hub, true), wroteNote(third, true), wroteNote(third, true), wroteNote(third, true)];
    const keys = new Map(signed.map((e) => [e.originNode, e.publicKey!]));
    const snapshot = (n: Node) => ({
      events: n.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      entries: n.db.prepare("SELECT entry_id, title, body, content_rev, status FROM entries ORDER BY entry_id").all(),
      pools: n.db.prepare("SELECT name FROM pools").all(),
    });
    const receiver = (): { target: Node; peerId: string } => {
      const target = node("target");
      const peerId = addPeer(target.db, hub.nodeId, keys.get(hub.nodeId)!);
      pinPublicKey(target.db, third.nodeId, keys.get(third.nodeId)!, 0);
      return { target, peerId };
    };

    const reference = receiver();
    await pull(reference.target, reference.peerId, signed);
    const expected = snapshot(reference.target);
    expect(expected.events).toHaveLength(signed.length);

    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(signed, { minLength: signed.length, maxLength: signed.length }),
        fc.array(fc.tuple(fc.nat({ max: signed.length }), fc.boolean()), { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 1, max: signed.length + 3 }),
        async (order, forgeries, pageSize) => {
          const { target, peerId } = receiver();
          const delivered: WireEvent[] = [...order];
          const forged: WireEvent[] = [];
          for (const [at, asHub] of forgeries) {
            // Under the hub's own origin a forgery sits above its signed events: below the first one
            // it would be the hub's own pre-signing history, which a bound hub may deliver (#113).
            const event = asHub ? forgedGrant(target, hub.nodeId, 100) : forgedGrant(target, newId());
            forged.push(event);
            delivered.splice(Math.min(at, delivered.length), 0, event);
          }
          // One pull of the mixed stream converges: the forged events are recorded and skipped, not a stall.
          await expect(pull(target, peerId, delivered, pageSize)).resolves.toMatchObject({ rejected: forged.length });
          for (const event of forged) {
            expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(event.eventId)).toBeUndefined();
            expect(rejection(target, event.eventId)).toMatch(/refused unsigned event/);
          }
          expect(snapshot(target)).toEqual(expected);
          const through = Object.fromEntries(
            (target.db.prepare("SELECT origin_node, through_seq FROM sync_state WHERE peer_node = 'hub'").all() as { origin_node: string; through_seq: number }[])
              .map((r) => [r.origin_node, r.through_seq]),
          );
          // The watermark moved past the forged events: each origin's through is what the last page
          // carrying it reported (this fake peer serves shuffled pages, so that is the page's max).
          const lastReported: Record<string, number> = {};
          for (let at = 0; at < delivered.length; at += pageSize) {
            const page = delivered.slice(at, at + pageSize);
            for (const origin of new Set(page.map((e) => e.originNode))) {
              lastReported[origin] = Math.max(...page.filter((e) => e.originNode === origin).map((e) => e.originSeq));
            }
          }
          expect(through).toEqual(lastReported);
          // The peer keeps serving the forged events: a second pull still resolves, changes nothing
          // and adds no rows (each forged event's attempts go up instead).
          await expect(pull(target, peerId, delivered, pageSize)).resolves.toBeDefined();
          expect(snapshot(target)).toEqual(expected);
          expect((target.db.prepare("SELECT COUNT(*) AS n FROM sync_rejections").get() as { n: number }).n).toBe(forged.length);
        },
      ),
      { numRuns: 25 },
    );
  });

  // RP-AC-11
  it("still applies unsigned events from a legacy peer with no bound node id", async () => {
    const target = node("target");
    const peerId = addPeer(target.db, null, null);
    const legacy = node("legacy");
    const unsigned = wroteNote(legacy, false);

    expect((await pull(target, peerId, [unsigned])).pulled).toBe(1);
  });
});

/**
 * Issue 113: a node created before signing existed keeps its older events unsigned after turning
 * `signed_events` on. A peer bound to it accepts that history when the node delivers it directly,
 * below the signature cutoff the node reports signed with its key, and nothing else unsigned.
 */
describe("a key-bound peer's own unsigned history from before it signed (#113)", () => {
  /** A hub that wrote `unsigned` notes before turning signing on and `signed` after, with its signed cutoff as it serves it. */
  function hubWithHistory(unsigned: number, signed: number) {
    const hub = node("hub");
    const history = Array.from({ length: unsigned }, () => wroteNote(hub, false));
    const after = Array.from({ length: signed }, () => wroteNote(hub, true));
    const signing = signingCutoffAttestation(hub.db, hub.nodeId)!;
    return { hub, history, after, hubKey: after[0]!.publicKey!, signing };
  }

  const cutoff = (target: Node, nodeId: string) =>
    (target.db.prepare("SELECT first_signed_seq FROM node_keys WHERE node_id = ?").get(nodeId) as { first_signed_seq: number }).first_signed_seq;
  const storedEvent = (target: Node, eventId: string) => target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(eventId) !== undefined;

  // RP-AC-12, RP-AC-8
  it("accepts the bound peer's own unsigned history below its signed cutoff and pins that cutoff", async () => {
    const target = node("target");
    const { hub, history, after, hubKey, signing } = hubWithHistory(3, 2);
    const peerId = addPeer(target.db, hub.nodeId, hubKey);
    expect(signing.first_signed_seq).toBe(after[0]!.originSeq);

    await expect(pull(target, peerId, [...history, ...after], 2, signing)).resolves.toMatchObject({ rejected: 0 });
    for (const event of [...history, ...after]) {
      expect(storedEvent(target, event.eventId)).toBe(true);
      expect(target.db.prepare("SELECT 1 FROM entries WHERE entry_id = ?").get(event.entryId)).toBeDefined();
    }
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM sync_rejections").get()).toEqual({ n: 0 });
    expect(cutoff(target, hub.nodeId)).toBe(after[0]!.originSeq);
    expect(() => rebuild(target.db)).not.toThrow();
  });

  // RP-AC-12: a node that upgraded with the history already refused (#74 rows) heals once the peer reports its cutoff.
  it("heals history refused by an earlier pull once the peer serves its signed cutoff", async () => {
    const target = node("target");
    const { hub, history, after, hubKey, signing } = hubWithHistory(2, 1);
    const peerId = addPeer(target.db, hub.nodeId, hubKey);
    await expect(pull(target, peerId, [...history, ...after])).resolves.toMatchObject({ rejected: 2, pulled: 1 });

    await expect(pull(target, peerId, [], undefined, signing)).resolves.toMatchObject({ rejected: 0, pulled: 2 });
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM sync_rejections").get()).toEqual({ n: 0 });
    for (const event of history) expect(storedEvent(target, event.eventId)).toBe(true);
  });

  // RP-AC-7, RP-AC-12: at or above the signed cutoff, the peer's own unsigned events are still refused, in any order.
  it("refuses an unsigned event under the peer's own origin at or above its signed cutoff, whenever it arrives", async () => {
    const target = node("target");
    const { hub, history, after, hubKey, signing } = hubWithHistory(1, 1);
    const peerId = addPeer(target.db, hub.nodeId, hubKey);
    // A node that has signed keeps signing (#130), so a later unsigned event can only be a signed one stripped.
    const late: WireEvent = { ...wroteNote(hub, true), payloadHash: null, prevHash: null, signature: null, publicKey: null };
    const atCutoff = forgedGrant(target, hub.nodeId, signing.first_signed_seq);

    await expect(pull(target, peerId, [atCutoff, late, ...history, ...after], 1, signing)).resolves.toMatchObject({ rejected: 2 });
    for (const event of [late, atCutoff]) {
      expect(rejection(target, event.eventId)).toMatch(/refused unsigned event/);
      expect(storedEvent(target, event.eventId)).toBe(false);
    }
    expect(target.db.prepare("SELECT 1 FROM pools WHERE name = 'pool-dev'").get()).toBeUndefined();
    expect(cutoff(target, hub.nodeId)).toBe(signing.first_signed_seq);
  });

  // RP-AC-7, RP-AC-12: the bound peer's exception ends at its signed cutoff even when the pin was set higher at binding.
  it("bounds the exception by the signed cutoff, not by a higher pin set from history stored before binding", async () => {
    const target = node("target");
    const { hub, history, after, hubKey, signing } = hubWithHistory(1, 1);
    const peerRow = newId();
    target.db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, remote_node_id, remote_public_key) VALUES (?, 'hub', 'http://127.0.0.1:1', 'home', ?, 'token', ?, ?, ?)",
    ).run(peerRow, newId(), now(), hub.nodeId, hubKey);
    // As if unsigned events up to seq 99 claiming the hub's origin had been stored from an unbound peer before binding.
    pinPublicKey(target.db, hub.nodeId, hubKey, 100);
    const between = forgedGrant(target, hub.nodeId, signing.first_signed_seq + 1);

    await expect(pull(target, peerRow, [...history, ...after, between], undefined, signing)).resolves.toMatchObject({ rejected: 1, pulled: 2 });
    expect(rejection(target, between.eventId)).toMatch(/refused unsigned event/);
    expect(storedEvent(target, between.eventId)).toBe(false);
    expect(cutoff(target, hub.nodeId)).toBe(100);
  });

  // RP-AC-7: the exception covers only events delivered directly by their origin, never relays.
  it("refuses another origin's unsigned history the bound peer relays, even with that origin's signed cutoff", async () => {
    const target = node("target");
    const { hub, hubKey } = hubWithHistory(0, 1);
    const peerId = addPeer(target.db, hub.nodeId, hubKey);
    const third = hubWithHistory(2, 1);
    pinPublicKey(target.db, third.hub.nodeId, third.hubKey, 0);

    await expect(pull(target, peerId, [...third.history, ...third.after], undefined, third.signing)).resolves.toMatchObject({ rejected: 2, pulled: 1 });
    for (const event of third.history) expect(rejection(target, event.eventId)).toMatch(/refused unsigned event/);
    expect(cutoff(target, third.hub.nodeId)).toBe(0);
  });

  // RP-AC-7, RP-AC-12: a cutoff that does not verify against the bound key is ignored.
  it("ignores a signed cutoff that is forged, altered or for another node", async () => {
    const other = hubWithHistory(0, 1);
    for (const tamper of ["other key", "raised", "other node"] as const) {
      const target = node("target");
      const { hub, history, after, hubKey, signing } = hubWithHistory(2, 1);
      const peerId = addPeer(target.db, hub.nodeId, hubKey);
      const forged: SigningCutoff =
        tamper === "other key" ? { ...signing, signature: signingCutoffAttestationFor(other.hub, hub.nodeId, signing.first_signed_seq) }
        : tamper === "raised" ? { ...signing, first_signed_seq: signing.first_signed_seq + 100 }
        : other.signing;

      await expect(pull(target, peerId, [...history, ...after], undefined, forged)).resolves.toMatchObject({ rejected: 2, pulled: 1 });
      expect(cutoff(target, hub.nodeId)).toBe(0);
    }
  });

  // RP-AC-7, RP-AC-12: a binding with only one identity column, or a key other than the pinned one, gets no exception.
  it("gives no exception to a peer bound by node id alone or whose bound key is not the pinned one", async () => {
    for (const setup of ["node id only", "other key"] as const) {
      const target = node("target");
      const { hub, history, after, hubKey, signing } = hubWithHistory(1, 1);
      const other = wroteNote(node("other"), true).publicKey!;
      pinPublicKey(target.db, hub.nodeId, hubKey, 0);
      const peerId = addPeer(target.db, hub.nodeId, null);
      if (setup === "other key") target.db.prepare("UPDATE peers SET remote_public_key = ? WHERE peer_id = ?").run(other, peerId);

      await expect(pull(target, peerId, [...history, ...after], undefined, signing)).resolves.toMatchObject({ rejected: 1, pulled: 1 });
      expect(rejection(target, history[0]!.eventId)).toMatch(/refused unsigned event/);
      expect(cutoff(target, hub.nodeId)).toBe(0);
    }
  });

  // RP-AC-12, RP-AC-5: whatever the order, paging and forgeries, every receiver converges on the same state.
  it("property (RP-AC-5): receivers of the bound peer's history converge whatever the order, paging and forgeries", async () => {
    const { hub, history, after, hubKey, signing } = hubWithHistory(3, 2);
    const third = hubWithHistory(0, 2);
    const valid = [...history, ...after, ...third.after];
    const snapshot = (n: Node) => ({
      events: n.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      entries: n.db.prepare("SELECT entry_id, title, body, content_rev, status FROM entries ORDER BY entry_id").all(),
      pools: n.db.prepare("SELECT name FROM pools").all(),
      cutoff: cutoff(n, hub.nodeId),
    });
    const receiver = () => {
      const target = node("target");
      const peerId = addPeer(target.db, hub.nodeId, hubKey);
      pinPublicKey(target.db, third.hub.nodeId, third.hubKey, 0);
      return { target, peerId };
    };
    const reference = receiver();
    await pull(reference.target, reference.peerId, valid, undefined, signing);
    const expected = snapshot(reference.target);
    expect(expected.events).toHaveLength(valid.length);

    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(valid, { minLength: valid.length, maxLength: valid.length }),
        fc.array(fc.tuple(fc.nat({ max: valid.length }), fc.constantFrom("relay", "own-late")), { maxLength: 3 }),
        fc.integer({ min: 1, max: valid.length + 2 }),
        async (order, forgeries, pageSize) => {
          const { target, peerId } = receiver();
          const delivered: WireEvent[] = [...order];
          const forged = forgeries.map(([at, kind]) => {
            const event = kind === "relay" ? forgedGrant(target, newId()) : forgedGrant(target, hub.nodeId, signing.first_signed_seq + at);
            delivered.splice(Math.min(at, delivered.length), 0, event);
            return event;
          });

          await expect(pull(target, peerId, delivered, pageSize, signing)).resolves.toMatchObject({ rejected: forged.length });
          expect(snapshot(target)).toEqual(expected);
          for (const event of forged) expect(storedEvent(target, event.eventId)).toBe(false);
          expect(() => rebuild(target.db)).not.toThrow();
          await expect(pull(target, peerId, delivered, pageSize, signing)).resolves.toMatchObject({ pulled: 0 });
          expect(snapshot(target)).toEqual(expected);
        },
      ),
      { numRuns: 40 },
    );
  });
});

// RP-AC-12, end to end: the real sync listener serves its signed cutoff and the real puller adopts it.
describe("the sync listener serves this node's signed signature cutoff (#113)", () => {
  const SYNC_PORT = 18436;
  const cleanup: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  });

  it("lets a bound puller receive a real node's history from before it signed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxd-113-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    // The hub needs a database file, so its key lives in a key file beside it as on a real node.
    const hubDb = openDatabase(join(dir, "ctxd.db"), { create: true });
    cleanup.push(() => hubDb.close());
    const hub = { ...node("hub"), db: hubDb };
    hubDb.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'hub', 'home', ?)").run(hub.nodeId, now());
    hubDb.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(hub.humanId, hub.nodeId, newId(), now());
    hubDb.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(hub.scopeId, now());
    const history = [wroteNote(hub, false), wroteNote(hub, false)];
    const signed = wroteNote(hub, true);
    const target = node("target");
    const token = newId();
    hubDb.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at, remote_node_id, remote_public_key) VALUES (?, 'target', 'http://127.0.0.1:1', 'home', ?, ?, ?, ?)")
      .run(newId(), sha256Hex(token), now(), target.nodeId, wroteNote(target, true).publicKey);
    const server = await startSyncServer({ db: hubDb, nodeId: hub.nodeId, listen: `127.0.0.1:${SYNC_PORT}` });
    cleanup.push(() => server.close());
    const peerId = addPeer(target.db, hub.nodeId, signed.publicKey!);

    await expect(pullFromPeer(target.db, target.nodeId, { peerId, name: "hub", url: `http://127.0.0.1:${SYNC_PORT}`, outgoingToken: token }))
      .resolves.toMatchObject({ rejected: 0 });
    for (const event of [...history, signed]) expect(target.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(event.eventId)).toBeDefined();
    expect(target.db.prepare("SELECT first_signed_seq FROM node_keys WHERE node_id = ?").get(hub.nodeId)).toEqual({ first_signed_seq: signed.originSeq });
  });
});

/** A signature by `signer`'s key over a cutoff claimed for `nodeId`: well formed, but not by that node's key. */
function signingCutoffAttestationFor(signer: Node, nodeId: string, firstSignedSeq: number): string {
  const pair = new FileEventKeyProvider(":memory:").keyPair(signer.nodeId);
  const fake = openDatabase(":memory:", { create: true });
  fake.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, ?)")
    .run(nodeId, pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"), now(), firstSignedSeq);
  return signingCutoffAttestation(fake, nodeId, { keyPair: () => pair })!.signature;
}
