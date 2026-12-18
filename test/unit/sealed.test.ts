import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import { HlcClock } from "../../src/core/hlc.js";
import { makeRev, newId } from "../../src/core/ids.js";
import { FileEventKeyProvider, pinPublicKey, signingCutoffAttestation } from "../../src/security/event-signatures.js";
import { decryptSealed, encryptSealed } from "../../src/sealed/crypto.js";
import { TestKeyProvider } from "../../src/sealed/key-provider.js";
import { createSealedPurgeReplay, SealedPoolStore, TestDatabaseProvider } from "../../src/sealed/store.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import { purgeEntry } from "../../src/store/purge.js";
import { toWireEvent, type EventRow } from "../../src/sync/apply.js";
import { pullFromPeer, servePull } from "../../src/sync/pull.js";

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ctxd-sealed-")); scratch.push(root);
  const db = openDatabase(join(root, "ctxd.db"), { create: true });
  const nodeId = newId(); const clientId = newId(); const scopeId = newId(); const poolId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, new Date().toISOString());
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(clientId, nodeId, newId(), new Date().toISOString());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'private-a', ?)").run(scopeId, new Date().toISOString());
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES (?, 'pool-private', ?)").run(poolId, new Date().toISOString());
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(poolId, scopeId);
  writeEntry({ db, clock: new HlcClock(nodeId), nodeId, clientId }, { scope: "private-a", kind: "note", title: "Sealed note", body: "Sensitive body", request_id: newId() } as never);
  const keys = new TestKeyProvider();
  const store = new SealedPoolStore(db, root, keys, new TestDatabaseProvider(), 1);
  return { root, db, nodeId, humanId: clientId, poolId, keys, store };
}

describe("sealed pools (Spec v9 section 10.6)", () => {
  it("refuses to enroll a node for a pool that is not sealed", () => {
    const f = fixture(); // the fixture's pool defaults to 'shared' storage; store.seal() is never called
    expect(() => f.store.enroll(f.poolId, "node-b", Buffer.alloc(32, 1))).toThrow(/not sealed/);
    expect(f.db.prepare("SELECT 1 FROM pool_enrollments WHERE pool_id = ? AND node_id = 'node-b'").get(f.poolId)).toBeUndefined();
  });

  it("enroll (W2) installs the received key and records the enrollment, once the pool is actually sealed", () => {
    const f = fixture();
    const sealedFile = f.store.seal(f.poolId, f.nodeId);
    // store.seal() moves the data but, same as the live CLI's own "seal" case, leaves the
    // pools.storage/sealed_file columns to the acl event that normally follows; set them
    // directly here rather than pulling the whole acl-event machinery into this fixture.
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(sealedFile, f.poolId);
    const receivedKey = Buffer.alloc(32, 2);

    f.store.enroll(f.poolId, "node-b", receivedKey);

    expect(f.keys.get(f.poolId)).toEqual(receivedKey);
    expect(f.db.prepare("SELECT 1 FROM pool_enrollments WHERE pool_id = ? AND node_id = 'node-b'").get(f.poolId)).toBeDefined();
  });

  it("the recipient unlocks the sealed pool only after enroll, once the sealed file has also arrived (W2 exit criterion)", () => {
    const source = fixture();
    const sealedFile = source.store.seal(source.poolId, source.nodeId);
    source.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(sealedFile, source.poolId);

    // A second local node: its own database, with the same pool metadata (as normal acl-event
    // sync would replicate) and a copy of the sealed file (as normal sealed-event sync would
    // eventually produce) -- but no key at all, until enroll() installs one.
    const recipientRoot = mkdtempSync(join(tmpdir(), "ctxd-sealed-recipient-"));
    scratch.push(recipientRoot);
    const recipientDb = openDatabase(join(recipientRoot, "ctxd.db"), { create: true });
    recipientDb.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES ('node-b', 'node-b', 'home', ?)").run(new Date().toISOString());
    recipientDb.prepare("INSERT INTO pools (pool_id, name, storage, sealed_file, created_at) VALUES (?, 'pool-private', 'sealed', ?, ?)").run(source.poolId, sealedFile, new Date().toISOString());
    mkdirSync(join(recipientRoot, "sealed"), { recursive: true });
    copyFileSync(join(source.root, sealedFile), join(recipientRoot, sealedFile));

    const recipientKeys = new TestKeyProvider();
    const recipientStore = new SealedPoolStore(recipientDb, recipientRoot, recipientKeys, new TestDatabaseProvider(), 1);

    expect(() => recipientStore.unlock(source.poolId)).toThrow(); // the sealed file arrived, but there is still no key

    recipientStore.enroll(source.poolId, "node-b", source.keys.get(source.poolId));
    expect(() => recipientStore.unlock(source.poolId)).not.toThrow();
    recipientStore.lock(source.poolId);
  });
  it("round trips XChaCha20-Poly1305 envelopes and authenticates event ids", () => {
    const key = Buffer.alloc(32, 7);
    const envelope = encryptSealed(Buffer.from("payload"), key, "event-a");
    expect(decryptSealed(envelope, key, "event-a").toString()).toBe("payload");
    expect(() => decryptSealed(envelope, key, "event-b")).toThrow();
  });

  it("round trips arbitrary replicated payloads", () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 4096 }), fc.string(), (bytes, eventId) => {
      const key = Buffer.alloc(32, 11);
      const envelope = encryptSealed(Buffer.from(bytes), key, eventId);
      expect(decryptSealed(envelope, key, eventId)).toEqual(Buffer.from(bytes));
    }), { numRuns: 100 });
  });

  it("routes each unlocked request to the sealed database without copying plaintext into main", () => {
    const f = fixture();
    const relative = f.store.seal(f.poolId, f.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(relative, f.poolId);
    f.db.prepare("INSERT INTO pool_enrollments (pool_id, node_id, enrolled_at) VALUES (?, ?, ?)").run(f.poolId, f.nodeId, new Date().toISOString());
    expect(relative).toBe(`sealed/${f.poolId}.db`);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    expect(readFileSync(join(f.root, relative)).length).toBeGreaterThan(0);
    expect(f.db.prepare("SELECT storage FROM pools WHERE pool_id = ?").get(f.poolId)).toEqual({ storage: "sealed" });
    expect(f.db.prepare("SELECT node_id FROM pool_enrollments WHERE pool_id = ?").get(f.poolId)).toEqual({ node_id: f.nodeId });

    f.store.unlock(f.poolId);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    expect(f.store.withPool(f.poolId, (db) => db.prepare("SELECT title, body FROM entries").get())).toEqual({ title: "Sealed note", body: "Sensitive body" });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    f.store.lock(f.poolId);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
  });

  it("allocates one origin sequence across shared and sealed databases", () => {
    const f = fixture();
    const relative = f.store.seal(f.poolId, f.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(relative, f.poolId);
    f.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(newId(), new Date().toISOString());
    writeEntry({ db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.humanId }, { scope: "sample-app", kind: "note", title: "Shared", body: "Shared body", request_id: newId() } as never);
    f.store.withPool(f.poolId, (db) => {
      writeEntry({ db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.humanId }, { scope: "private-a", kind: "note", title: "Second sealed", body: "Body", request_id: newId() } as never);
    });
    const shared = f.db.prepare("SELECT origin_seq FROM events ORDER BY origin_seq DESC LIMIT 1").get() as { origin_seq: number };
    const sealed = f.store.withPool(f.poolId, (db) => db.prepare("SELECT origin_seq FROM events ORDER BY origin_seq DESC LIMIT 1").get() as { origin_seq: number });
    expect(shared.origin_seq).not.toBe(sealed.origin_seq);
  });

  it("replays queued purges inside the sealed store and removes the queue only after success", () => {
    const f = fixture();
    const relative = f.store.seal(f.poolId, f.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(relative, f.poolId);
    const entryId = f.store.withPool(f.poolId, (db) => (db.prepare("SELECT entry_id FROM entries").get() as { entry_id: string }).entry_id);
    f.store.lock(f.poolId);
    f.store.queuePurge(f.poolId, entryId);
    // A refused replicated event for this entry kept for retry (#74) lives in the main database.
    f.db.prepare(
      "INSERT INTO sync_rejections (peer_node, event_id, entry_id, raw, reason, first_rejected_at, last_rejected_at) VALUES ('node-b', 'e1', ?, '{}', 'r', 't', 't')",
    ).run(entryId);

    f.store.close();
    const replayingStore = new SealedPoolStore(
      f.db, f.root, f.keys, new TestDatabaseProvider(), 1, createSealedPurgeReplay(f.nodeId, f.humanId),
    );
    replayingStore.unlock(f.poolId);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM sealed_purge_queue").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM sync_rejections").get()).toEqual({ n: 0 });
    expect(replayingStore.withPool(f.poolId, (db) => db.prepare("SELECT title, body FROM entries WHERE entry_id = ?").get(entryId))).toEqual({ title: "[purged]", body: "" });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
  });

  it("does not keep a refused sealed event for an entry already purged in its pool (#74)", async () => {
    const f = fixture();
    const relative = f.store.seal(f.poolId, f.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(relative, f.poolId);
    const create = f.store.withPool(f.poolId, (db) => toWireEvent(db.prepare("SELECT * FROM events ORDER BY origin_seq LIMIT 1").get() as EventRow));
    f.store.withPool(f.poolId, (db) => purgeEntry({ db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.humanId }, create.entryId, "Leaked a credential."));
    // A late event for the purged entry that fails to apply (a signature with nothing behind it).
    const late = { ...create, eventId: newId(), signature: "bogus" };
    const item = { sealed: true, pool_id: f.poolId, event_id: late.eventId, envelope: encryptSealed(Buffer.from(JSON.stringify(late)), f.keys.get(f.poolId), late.eventId) };
    const peerId = newId();
    f.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES (?, 'node-b', 'http://127.0.0.1:1', 'home', ?, 'token', ?)").run(peerId, newId(), new Date().toISOString());
    const peerFetch = (async () => new Response(JSON.stringify({ events: [item], through: { [late.originNode]: 99 }, more: false }), { status: 200 })) as typeof fetch;

    await expect(pullFromPeer(f.db, f.nodeId, { peerId, name: "node-b", url: "http://127.0.0.1:1", outgoingToken: "token" }, peerFetch, f.keys, f.store))
      .resolves.toMatchObject({ rejected: 1 });
    expect(f.db.prepare("SELECT entry_id, raw FROM sync_rejections").all()).toEqual([{ entry_id: create.entryId, raw: null }]);
  });

  it("keeps a refused sealed event whose pool can't be opened yet, instead of aborting the pull (#74)", async () => {
    const f = fixture();
    const relative = f.store.seal(f.poolId, f.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(relative, f.poolId);
    const create = f.store.withPool(f.poolId, (db) => toWireEvent(db.prepare("SELECT * FROM events ORDER BY origin_seq LIMIT 1").get() as EventRow));
    const late = { ...create, eventId: newId() };
    const item = { sealed: true, pool_id: f.poolId, event_id: late.eventId, envelope: encryptSealed(Buffer.from(JSON.stringify(late)), f.keys.get(f.poolId), late.eventId) };
    f.store.lock(f.poolId);
    rmSync(join(f.root, relative)); // the pool key is here, but its database file is not (yet)
    const peerId = newId();
    f.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES (?, 'node-b', 'http://127.0.0.1:1', 'home', ?, 'token', ?)").run(peerId, newId(), new Date().toISOString());
    const peerFetch = (async () => new Response(JSON.stringify({ events: [item], through: { [late.originNode]: 99 }, more: false }), { status: 200 })) as typeof fetch;

    await expect(pullFromPeer(f.db, f.nodeId, { peerId, name: "node-b", url: "http://127.0.0.1:1", outgoingToken: "token" }, peerFetch, f.keys, f.store))
      .resolves.toMatchObject({ rejected: 1 });
    expect(f.db.prepare("SELECT entry_id, raw FROM sync_rejections").all()).toEqual([{ entry_id: create.entryId, raw: JSON.stringify(item) }]);
  });

  // RP-AC-12 (#113): a sealed pool keeps its own copy of node_keys, so the bound peer's adopted cutoff is carried into it.
  it("accepts a key-bound peer's own unsigned sealed history below its signed cutoff", async () => {
    const f = fixture();
    // The hub's key is pinned (as add-peer does) before the pool is sealed, so the pool's copy holds cutoff 0.
    const hubId = newId();
    const hubKeys = new FileEventKeyProvider(":memory:").keyPair(hubId);
    const hubKey = hubKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    pinPublicKey(f.db, hubId, hubKey, 0);
    const relative = f.store.seal(f.poolId, f.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(relative, f.poolId);
    const own = f.store.withPool(f.poolId, (db) => toWireEvent(db.prepare("SELECT * FROM events ORDER BY origin_seq LIMIT 1").get() as EventRow));
    const eventId = newId();
    const history = {
      ...own, eventId, originNode: hubId, originSeq: 3, entryId: newId(), rev: makeRev(1, eventId), requestId: null, requestHash: null,
      payload: { ...own.payload, slug: "note-hub", title: "Hub history" }, payloadHash: null, prevHash: null, signature: null, publicKey: null,
    };
    const item = { sealed: true, pool_id: f.poolId, event_id: eventId, envelope: encryptSealed(Buffer.from(JSON.stringify(history)), f.keys.get(f.poolId), eventId) };
    const hubDb = openDatabase(":memory:", { create: true });
    hubDb.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 5)").run(hubId, hubKey, new Date().toISOString());
    const signing = signingCutoffAttestation(hubDb, hubId, { keyPair: () => hubKeys })!;
    const peerId = newId();
    f.db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, remote_node_id, remote_public_key) VALUES (?, 'hub', 'http://127.0.0.1:1', 'home', ?, 'token', ?, ?, ?)",
    ).run(peerId, newId(), new Date().toISOString(), hubId, hubKey);
    const peerFetch = (body: object) => (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
    const peer = { peerId, name: "hub", url: "http://127.0.0.1:1", outgoingToken: "token" };

    // Without the hub's signed cutoff the unsigned event is refused, as before #113.
    await expect(pullFromPeer(f.db, f.nodeId, peer, peerFetch({ events: [item], through: { [hubId]: 3 }, more: false }), f.keys, f.store))
      .resolves.toMatchObject({ rejected: 1 });
    // With it, the refused item is retried and applies in the pool, and the pool's pin follows the main one.
    await expect(pullFromPeer(f.db, f.nodeId, peer, peerFetch({ events: [], through: {}, more: false, signing }), f.keys, f.store))
      .resolves.toMatchObject({ rejected: 0, pulled: 1 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM sync_rejections").get()).toEqual({ n: 0 });
    expect(f.store.withPool(f.poolId, (db) => db.prepare("SELECT title FROM entries WHERE entry_id = ?").get(history.entryId))).toEqual({ title: "Hub history" });
    expect(f.store.withPool(f.poolId, (db) => db.prepare("SELECT first_signed_seq FROM node_keys WHERE node_id = ?").get(hubId))).toEqual({ first_signed_seq: 5 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
  });

  it("rejects unlock when the key provider is locked", () => {
    const f = fixture();
    const relative = f.store.seal(f.poolId, f.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(relative, f.poolId);
    f.keys.remove(f.poolId);
    expect(() => f.store.unlock(f.poolId)).toThrow(/locked/);
  });

  it("serves sealed events only to enrolled nodes and encrypts them in transit", () => {
    const f = fixture();
    const relative = f.store.seal(f.poolId, f.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(relative, f.poolId);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
    const denied = servePull(f.db, "home", { node: "node-b", vector: {}, limit: 100 }, f.keys, f.store);
    expect(denied.events).toEqual([]);
    f.db.prepare("INSERT INTO pool_enrollments (pool_id, node_id, enrolled_at) VALUES (?, 'node-b', ?)").run(f.poolId, new Date().toISOString());
    const allowed = servePull(f.db, "home", { node: "node-b", vector: {}, limit: 100 }, f.keys, f.store);
    expect(allowed.events).toHaveLength(1);
    expect(allowed.events[0]).toMatchObject({ sealed: true, pool_id: f.poolId });
    expect(JSON.stringify(allowed.events[0])).not.toContain("Sensitive body");
  });
});

/**
 * A sealed file gets its schema once, at creation (`SealedDatabaseProvider.open`'s `create &&
 * user_version === 0` branch), and `openDatabase`'s migration chain only ever ran against the main
 * database. So a pool sealed before a schema bump stayed at its old version forever, and the first
 * write that used a newly added column failed inside the encrypted file. W10 made that concrete by
 * adding `entries.origin` at schema 23.
 */
describe("sealed pools are migrated, not frozen at the schema they were created with (W10 review)", () => {
  it("accepts an entry written into a sealed file created at schema 22", () => {
    const f = fixture();
    const relative = f.store.seal(f.poolId, f.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(relative, f.poolId);
    f.store.lock(f.poolId);

    // Roll the sealed file back to look like one sealed before schema 23, the same way
    // test/unit/db.test.ts simulates an older main database.
    const sealedPath = join(f.root, relative);
    const old = openDatabase(sealedPath, { create: false });
    old.exec("ALTER TABLE entries DROP COLUMN origin");
    old.pragma("user_version = 22");
    old.close();

    // The real write path into a sealed scope: open the pool and write through it. Before sealed
    // files were migrated on open this threw "no such column: origin".
    const written = f.store.withPool(f.poolId, (sealed) =>
      writeEntry(
        { db: sealed, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.humanId, origin: { source: "mobile-inbox", captured_at: "2026-10-21T09:30:00.000Z" } },
        { scope: "private-a", kind: "note", title: "Captured later", body: "Written after the bump.", request_id: newId() } as never,
      ),
    );
    if ("held" in written) throw new Error("unexpected hold");

    const row = f.store.withPool(f.poolId, (sealed) => sealed.prepare("SELECT origin FROM entries WHERE entry_id = ?").get(written.id)) as { origin: string | null };
    expect(JSON.parse(row.origin as string)).toEqual({ source: "mobile-inbox", captured_at: "2026-10-21T09:30:00.000Z" });
    f.store.close();
  });
});
