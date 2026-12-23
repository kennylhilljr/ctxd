import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/core/hash.js";
import { startSyncServer } from "../../src/server/sync.js";
import { pullFromPeer, type PullResponse } from "../../src/sync/pull.js";
import type Database from "better-sqlite3";
import { generateKeyPairSync } from "node:crypto";
import { configSchema } from "../../src/config/config.js";
import { run as features } from "../../src/cli/features.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { FileEventKeyProvider, pinPublicKey, signingCutoffAttestation, verifyEventSignature, verifySigningCutoff } from "../../src/security/event-signatures.js";
import { TestKeyProvider } from "../../src/sealed/key-provider.js";
import { SealedPoolStore } from "../../src/sealed/store.js";
import { sealedProviders, type SealedProviderCase } from "./sealed-providers.js";
import { openDatabase } from "../../src/store/db.js";
import { rebuild } from "../../src/store/rebuild.js";
import { writeEntry } from "../../src/store/write.js";
import { toWireEvent, type EventRow, type WireEvent } from "../../src/sync/apply.js";

/**
 * This node's signing pin is held by the main database, also for writes into a sealed pool (#134,
 * TS-12, LLD Replication v8 7.7). Before, a sealed-first signature pinned the key only in the sealed
 * database, so `ctxd features set signed_events off` and later unsealed writes did not see it.
 */

const scratch: string[] = [];
/** Database handles to close before their directories are removed, newest first. */
const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
beforeEach(() => { vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {}); });

function fixture(provider: SealedProviderCase, options: { memoryMain?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ctxd-sealed-signing-")); scratch.push(root);
  // memoryMain: the main database in memory (tests, embedded use), which signs with an in-process key.
  const db = openDatabase(options.memoryMain ? ":memory:" : join(root, "ctxd.db"), { create: true });
  const nodeId = newId(); const clientId = newId(); const poolId = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, now);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(clientId, nodeId, newId(), now);
  for (const name of ["private-a", "sample-app"]) db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(newId(), name, now);
  const sealedScope = (db.prepare("SELECT scope_id FROM scopes WHERE name = 'private-a'").get() as { scope_id: string }).scope_id;
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES (?, 'pool-private', ?)").run(poolId, now);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(poolId, sealedScope);
  const databases = provider.make();
  const keys = new TestKeyProvider();
  const store = new SealedPoolStore(db, root, keys, databases, 60);
  closers.push(() => { if (db.open) db.close(); }, () => { if (db.open) store.lock(poolId); });
  const sealedFile = store.seal(poolId, nodeId);
  db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(sealedFile, poolId);
  const configPath = join(root, "ctxd.toml");
  writeFileSync(configPath, stringify(configSchema.parse({ node: { name: "node-a", role: "home", data_dir: root } })));

  const write = (scope: "private-a" | "sample-app", flags: Map<string, boolean> | undefined) => {
    const scopeId = (db.prepare("SELECT scope_id FROM scopes WHERE name = ?").get(scope) as { scope_id: string } | undefined)?.scope_id ?? sealedScope;
    return store.forScope(scopeId, (target) => writeEntry(
      { db: target, clock: new HlcClock(nodeId), nodeId, clientId, flags },
      { scope, kind: "note", title: `Note ${newId()}`, body: "Body", request_id: newId() } as never,
    ));
  };
  const sealedPath = join(root, sealedFile);
  /** The sealed database opened directly, as a legacy or out-of-band view of the file. */
  const rawSealed = () => databases.open(sealedPath, keys.get(poolId), false);
  return { root, db, nodeId, poolId, store, write, rawSealed, configPath, sealedFile };
}

type Pin = { public_key: string; first_signed_seq: number };
const pinOf = (db: Database.Database, nodeId: string) => db.prepare("SELECT public_key, first_signed_seq FROM node_keys WHERE node_id = ?").get(nodeId) as Pin | undefined;
const rootKey = (root: string, nodeId: string) => new FileEventKeyProvider(join(root, "ctxd.db")).keyPair(nodeId).publicKey.export({ type: "spki", format: "der" }).toString("base64");
const on = () => new Map([["signed_events", true]]);
const off = () => new Map([["signed_events", false]]);
const lastEvent = (db: Database.Database, nodeId: string) => toWireEvent(db.prepare("SELECT * FROM events WHERE origin_node = ? ORDER BY origin_seq DESC LIMIT 1").get(nodeId) as EventRow);
const verifyOn = (peer: Database.Database, event: WireEvent) => verifyEventSignature(peer, { ...event, schemaVersion: event.schemaVersion ?? 1 });
/** A peer bound to the node by its main key, as `ctxd node add-peer --node-id --public-key` pins it. */
const boundPeer = (nodeId: string, publicKey: string, firstSignedSeq = 0) => {
  const peer = openDatabase(":memory:", { create: true });
  closers.push(() => peer.close());
  pinPublicKey(peer, nodeId, publicKey, firstSignedSeq);
  return peer;
};

// Runs over both the unencrypted test provider and the production SQLCipher one (#144).
describe.each(sealedProviders)("signing pin across sealed and main databases (#134, TS-12, Spec 7.7), $name provider", (provider) => {
  it("a first signed event in a sealed scope pins this node's key in the main database, with the root key file", () => {
    const f = fixture(provider);
    f.write("private-a", on());
    const mainPin = pinOf(f.db, f.nodeId);
    expect(mainPin).toBeDefined();
    const sealedPin = f.store.withPool(f.poolId, (db) => pinOf(db, f.nodeId));
    expect(sealedPin).toEqual(mainPin);
    expect(mainPin!.public_key).toBe(rootKey(f.root, f.nodeId));
    expect(existsSync(join(f.root, "node.ed25519.pem"))).toBe(true);
    expect(existsSync(join(f.root, "sealed", "node.ed25519.pem"))).toBe(false);
  });

  it("later unsealed and sealed writes keep signing with the flag off or absent, and both databases rebuild", () => {
    const f = fixture(provider);
    f.write("private-a", on());
    f.write("sample-app", off());
    f.write("sample-app", undefined);
    f.write("private-a", off());
    f.write("private-a", undefined);
    const unsigned = (db: Database.Database) => (db.prepare("SELECT COUNT(*) AS n FROM events WHERE origin_node = ? AND signature IS NULL").get(f.nodeId) as { n: number }).n;
    expect(unsigned(f.db)).toBe(0);
    expect(f.store.withPool(f.poolId, unsigned)).toBe(0);
    expect(() => rebuild(f.db)).not.toThrow();
    expect(() => f.store.withPool(f.poolId, (db) => rebuild(db))).not.toThrow();
  });

  it("a sealed signed write after an unsealed one uses the same key (no key-change refusal)", () => {
    const f = fixture(provider);
    f.write("sample-app", on());
    expect(() => f.write("private-a", on())).not.toThrow();
    expect(f.store.withPool(f.poolId, (db) => pinOf(db, f.nodeId))).toEqual(pinOf(f.db, f.nodeId));
  });

  it("ctxd features set signed_events off refuses after a sealed-first signature, with the pool locked", () => {
    const f = fixture(provider);
    f.write("private-a", on());
    f.store.close();
    f.db.close();
    const before = readFileSync(f.configPath, "utf8");
    expect(features(["set", "signed_events", "off", "--config", f.configPath])).toBe(1);
    expect(readFileSync(f.configPath, "utf8")).toBe(before);
  });

  it("a main pin for another key refuses the sealed write before the event is stored", () => {
    const f = fixture(provider);
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    f.db.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 1)").run(f.nodeId, other, new Date().toISOString());
    // Since #289 unlock() copies the main pin into the sealed database (it holds none, so nothing to check),
    // and the routed request's own reconcile then checks that pin against the key file and refuses it,
    // before the write path's "Public key changed" check is reached.
    expect(() => f.write("private-a", on())).toThrow(/disagree on this node's signing key/);
    expect(f.store.isUnlocked(f.poolId)).toBe(false);
    f.store.close();
    const sealed = f.rawSealed();
    expect((sealed.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(0);
    sealed.close();
    expect(pinOf(f.db, f.nodeId)!.public_key).toBe(other);
  });

  it("a main pin for another key refuses an unsealed signed write with a key-change error", () => {
    const f = fixture(provider);
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    f.db.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 1)").run(f.nodeId, other, new Date().toISOString());
    expect(() => f.write("sample-app", on())).toThrow(/Public key changed/);
    expect(f.db.prepare("SELECT 1 FROM events WHERE origin_node = ?").get(f.nodeId)).toBeUndefined();
  });

  it("a failure writing the main pin aborts the sealed write instead of leaving it unsigned", () => {
    const f = fixture(provider);
    f.db.exec("CREATE TRIGGER refuse_pin BEFORE INSERT ON node_keys BEGIN SELECT RAISE(ABORT, 'pin refused'); END;");
    expect(() => f.write("private-a", on())).toThrow(/pin refused/);
    f.db.exec("DROP TRIGGER refuse_pin");
    expect(f.store.withPool(f.poolId, (db) => (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n)).toBe(0);
    expect(pinOf(f.db, f.nodeId)).toBeUndefined();
  });

  it("matching pins with a different main key file: refused", () => {
    const f = fixture(provider);
    const other = generateKeyPairSync("ed25519");
    const otherKey = other.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    writeFileSync(join(f.root, "node.ed25519.pem"), other.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const pinned = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    f.db.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 1)").run(f.nodeId, pinned, new Date().toISOString());
    const sealed = f.rawSealed();
    sealed.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 1)").run(f.nodeId, pinned, new Date().toISOString());
    sealed.close();
    expect(otherKey).not.toBe(pinned);
    expect(() => f.store.withPool(f.poolId, () => undefined)).toThrow(/disagree on this node's signing key/);
    expect(f.store.isUnlocked(f.poolId)).toBe(false);
  });

  it("a main pin made by a sealed write that then rolls back is kept, so later writes stay signed", () => {
    const f = fixture(provider);
    expect(() => f.store.forScope(
      (f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'private-a'").get() as { scope_id: string }).scope_id,
      (db) => db.transaction(() => {
        writeEntry({ db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: (f.db.prepare("SELECT client_id FROM clients").get() as { client_id: string }).client_id, flags: on() },
          { scope: "private-a", kind: "note", title: "Rolled back", body: "Body", request_id: newId() } as never);
        throw new Error("abort");
      })(),
    )).toThrow("abort");
    expect(pinOf(f.db, f.nodeId)).toBeDefined();
    f.write("sample-app", off());
    expect(f.db.prepare("SELECT 1 FROM events WHERE origin_node = ? AND signature IS NULL").get(f.nodeId)).toBeUndefined();
  });

  describe("a sealed-only pin written before #134 is reconciled when the pool is opened", () => {
    it("same key as the root key file: promoted to main", () => {
      const f = fixture(provider);
      const sealed = f.rawSealed();
      sealed.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 3)").run(f.nodeId, rootKey(f.root, f.nodeId), new Date().toISOString());
      sealed.close();
      f.store.withPool(f.poolId, () => undefined);
      expect(pinOf(f.db, f.nodeId)).toMatchObject({ public_key: rootKey(f.root, f.nodeId), first_signed_seq: 3 });
      f.store.withPool(f.poolId, () => undefined); // repeated routing is stable
      expect(pinOf(f.db, f.nodeId)!.first_signed_seq).toBe(3);
    });

    it("same key as the main pin: the main cutoff is never lowered", () => {
      const f = fixture(provider);
      const key = rootKey(f.root, f.nodeId);
      f.db.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 7)").run(f.nodeId, key, new Date().toISOString());
      const sealed = f.rawSealed();
      sealed.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 0)").run(f.nodeId, key, new Date().toISOString());
      sealed.close();
      expect(f.store.withPool(f.poolId, (db) => pinOf(db, f.nodeId)!.first_signed_seq)).toBe(7);
      expect(pinOf(f.db, f.nodeId)!.first_signed_seq).toBe(7);
    });

    it("unsigned main events after the sealed cutoff: the promoted cutoff starts after them, and main still rebuilds", () => {
      const f = fixture(provider);
      f.write("sample-app", off());
      f.write("sample-app", off());
      const sealed = f.rawSealed();
      sealed.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 1)").run(f.nodeId, rootKey(f.root, f.nodeId), new Date().toISOString());
      sealed.close();
      f.store.withPool(f.poolId, () => undefined);
      const last = (f.db.prepare("SELECT MAX(origin_seq) AS seq FROM events WHERE origin_node = ?").get(f.nodeId) as { seq: number }).seq;
      expect(pinOf(f.db, f.nodeId)!.first_signed_seq).toBe(last + 1);
      expect(() => rebuild(f.db)).not.toThrow();
      f.write("sample-app", off());
      expect(f.db.prepare("SELECT signature FROM events ORDER BY origin_seq DESC LIMIT 1").get()).toMatchObject({ signature: expect.any(String) });
    });

    it("key file only beside the sealed database (the old location): adopted as the node's key file", () => {
      const f = fixture(provider);
      const legacy = generateKeyPairSync("ed25519");
      writeFileSync(join(f.root, "sealed", "node.ed25519.pem"), legacy.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
      const legacyKey = legacy.publicKey.export({ type: "spki", format: "der" }).toString("base64");
      const sealed = f.rawSealed();
      sealed.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 1)").run(f.nodeId, legacyKey, new Date().toISOString());
      sealed.close();
      f.store.withPool(f.poolId, () => undefined);
      expect(pinOf(f.db, f.nodeId)!.public_key).toBe(legacyKey);
      expect(rootKey(f.root, f.nodeId)).toBe(legacyKey);
      expect(() => f.write("private-a", undefined)).not.toThrow();
      expect(() => f.write("sample-app", undefined)).not.toThrow();
      expect(() => rebuild(f.db)).not.toThrow();
    });

    it("another key: refused, and neither pin is replaced", () => {
      const f = fixture(provider);
      const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
      const sealed = f.rawSealed();
      sealed.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 2)").run(f.nodeId, other, new Date().toISOString());
      sealed.close();
      expect(() => f.store.withPool(f.poolId, () => undefined)).toThrow(/disagree on this node's signing key/);
      expect(f.store.isUnlocked(f.poolId)).toBe(false);
      expect(pinOf(f.db, f.nodeId)).toBeUndefined();
      f.store.close();
      const after = f.rawSealed();
      expect(pinOf(after, f.nodeId)!.public_key).toBe(other);
      after.close();
    });

    it("unlock() alone refuses another key and leaves the pool locked (#289)", () => {
      const f = fixture(provider);
      const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
      const sealed = f.rawSealed();
      sealed.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 2)").run(f.nodeId, other, new Date().toISOString());
      sealed.close();
      expect(() => f.store.unlock(f.poolId)).toThrow(/disagree on this node's signing key/);
      expect(f.store.isUnlocked(f.poolId)).toBe(false);
      expect(pinOf(f.db, f.nodeId)).toBeUndefined();
      f.store.close();
      const after = f.rawSealed();
      expect(pinOf(after, f.nodeId)!.public_key).toBe(other);
      after.close();
    });

    it("unlock() alone refuses matching pins when the main key file differs (#289)", () => {
      const f = fixture(provider);
      const other = generateKeyPairSync("ed25519");
      writeFileSync(join(f.root, "node.ed25519.pem"), other.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
      const pinned = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
      f.db.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 1)").run(f.nodeId, pinned, new Date().toISOString());
      const sealed = f.rawSealed();
      sealed.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 1)").run(f.nodeId, pinned, new Date().toISOString());
      sealed.close();
      expect(() => f.store.unlock(f.poolId)).toThrow(/disagree on this node's signing key/);
      expect(f.store.isUnlocked(f.poolId)).toBe(false);
    });

    it("unlock() alone promotes a sealed-only pin that matches the root key file (#289)", () => {
      const f = fixture(provider);
      const sealed = f.rawSealed();
      sealed.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, 3)").run(f.nodeId, rootKey(f.root, f.nodeId), new Date().toISOString());
      sealed.close();
      f.store.unlock(f.poolId);
      expect(f.store.isUnlocked(f.poolId)).toBe(true);
      expect(pinOf(f.db, f.nodeId)).toMatchObject({ public_key: rootKey(f.root, f.nodeId), first_signed_seq: 3 });
    });

    it("a peer's pin in the sealed database is not promoted, and an unpinned node still writes unsigned", () => {
      const f = fixture(provider);
      const sealed = f.rawSealed();
      sealed.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES ('peer-node', 'key-1', ?, 0)").run(new Date().toISOString());
      sealed.close();
      f.write("private-a", off());
      expect(pinOf(f.db, "peer-node")).toBeUndefined();
      expect(pinOf(f.db, f.nodeId)).toBeUndefined();
      expect(f.store.withPool(f.poolId, (db) => db.prepare("SELECT 1 FROM events WHERE signature IS NOT NULL").get())).toBeUndefined();
    });
  });
});

/**
 * A peer that pinned this node's main key verifies the node's sealed writes, and the cutoff the node
 * serves on `/v1/pull` covers a first signed event written into a sealed pool (#141, LLD Replication
 * v9 7.7). Before #134 a sealed write signed with a key file beside the sealed database and pinned it
 * there only, so a bound peer refused it ("Public key changed") and the served cutoff missed it.
 */
describe.each(sealedProviders)("a peer that pinned this node's main key, for sealed writes (#141, TS-12, Spec 7.7), $name provider", (provider) => {
  it("a signed sealed write verifies on a peer that pinned the node's main key, before and after an unsealed one", () => {
    const f = fixture(provider);
    const peer = boundPeer(f.nodeId, rootKey(f.root, f.nodeId));
    f.write("private-a", on());
    const sealedFirst = f.store.withPool(f.poolId, (db) => lastEvent(db, f.nodeId));
    expect(sealedFirst.publicKey).toBe(rootKey(f.root, f.nodeId));
    expect(() => verifyOn(peer, sealedFirst)).not.toThrow();
    f.write("sample-app", undefined);
    expect(() => verifyOn(peer, lastEvent(f.db, f.nodeId))).not.toThrow();
    f.write("private-a", undefined);
    expect(() => verifyOn(peer, f.store.withPool(f.poolId, (db) => lastEvent(db, f.nodeId)))).not.toThrow();
  });

  it("the served cutoff is the sealed event's seq when the first signed event is sealed, and a bound peer accepts the unsigned history below it", () => {
    const f = fixture(provider);
    f.write("sample-app", off());
    f.write("sample-app", off());
    const unsigned = (f.db.prepare("SELECT * FROM events WHERE origin_node = ? ORDER BY origin_seq").all(f.nodeId) as EventRow[]).map(toWireEvent);
    f.write("private-a", on());
    const sealed = f.store.withPool(f.poolId, (db) => lastEvent(db, f.nodeId));
    const cutoff = signingCutoffAttestation(f.db, f.nodeId);
    expect(cutoff?.first_signed_seq).toBe(sealed.originSeq);
    expect(cutoff!.first_signed_seq).toBeGreaterThan(Math.max(...unsigned.map((e) => e.originSeq)));
    expect(verifySigningCutoff(rootKey(f.root, f.nodeId), f.nodeId, cutoff)).toBe(true);
    const peer = boundPeer(f.nodeId, rootKey(f.root, f.nodeId), cutoff!.first_signed_seq);
    for (const event of unsigned) expect(() => verifyOn(peer, event)).not.toThrow();
    expect(() => verifyOn(peer, sealed)).not.toThrow();
  });

  it("a bound peer pulling over /v1/pull gets the sealed event's seq as the cutoff and accepts the unsigned history below it", async () => {
    const f = fixture(provider);
    f.write("sample-app", off());
    f.write("sample-app", off());
    const unsigned = (f.db.prepare("SELECT event_id, origin_seq FROM events WHERE origin_node = ? ORDER BY origin_seq").all(f.nodeId) as { event_id: string; origin_seq: number }[]);
    f.write("private-a", on());
    const sealed = f.store.withPool(f.poolId, (db) => lastEvent(db, f.nodeId));
    const nodeKey = rootKey(f.root, f.nodeId);

    // The puller: its own node row, and the node registered as a key-bound peer.
    const target = openDatabase(":memory:", { create: true });
    const targetId = newId();
    target.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-b', 'home', ?)").run(targetId, new Date().toISOString());
    // The fixture inserts the node, client and scope rows directly (no events), so the puller gets them the same way.
    for (const table of ["nodes", "clients", "scopes"]) {
      for (const row of f.db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) {
        const cols = Object.keys(row);
        target.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
      }
    }
    const targetKey = new FileEventKeyProvider(":memory:").keyPair(targetId).publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const token = newId();
    f.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at, remote_node_id, remote_public_key) VALUES (?, 'node-b', 'http://127.0.0.1:1', 'home', ?, ?, ?, ?)")
      .run(newId(), sha256Hex(token), new Date().toISOString(), targetId, targetKey);
    const server = await startSyncServer({ db: f.db, nodeId: f.nodeId, listen: "127.0.0.1:0" });
    try {
      const peerId = newId();
      target.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, remote_node_id, remote_public_key) VALUES (?, 'node-a', ?, 'home', ?, 'token', ?, ?, ?)")
        .run(peerId, `http://127.0.0.1:${server.port}`, newId(), new Date().toISOString(), f.nodeId, nodeKey);
      pinPublicKey(target, f.nodeId, nodeKey, 0);
      const served = async () => {
        const res = await fetch(`http://127.0.0.1:${server.port}/v1/pull`, {
          method: "POST",
          // No keep-alive: the other provider's run may get the same free port, and a pooled socket to its closed server would be reset.
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" },
          body: JSON.stringify({ node: targetId, vector: {}, limit: 100 }),
        });
        expect(res.status).toBe(200);
        return ((await res.json()) as PullResponse).signing;
      };
      const signing = await served();
      expect(signing?.first_signed_seq).toBe(sealed.originSeq);
      expect(verifySigningCutoff(nodeKey, f.nodeId, signing)).toBe(true);
      // A later signed unsealed write does not move the served cutoff.
      f.write("sample-app", on());
      const later = await served();
      expect(later?.first_signed_seq).toBe(sealed.originSeq);
      expect(verifySigningCutoff(nodeKey, f.nodeId, later)).toBe(true);

      await expect(pullFromPeer(target, targetId, { peerId, name: "node-a", url: `http://127.0.0.1:${server.port}`, outgoingToken: token }))
        .resolves.toMatchObject({ rejected: 0 });
      for (const event of unsigned) expect(target.prepare("SELECT 1 FROM events WHERE event_id = ?").get(event.event_id)).toBeDefined();
      expect(pinOf(target, f.nodeId)?.first_signed_seq).toBe(sealed.originSeq);
    } finally {
      await server.close();
      target.close();
    }
  });
});

/**
 * A main database in memory (tests, embedded use) signs with this process's in-memory key and never
 * writes a key file, so reopening a sealed pool reconciles its pin against that key instead of a key
 * file beside the main database (#241, TS-12, LLD Replication v12 7.7).
 */
describe.each(sealedProviders)("a main database in memory, for sealed pins (#241, TS-12, Spec 7.7), $name provider", (provider) => {
  const processKey = (nodeId: string) => new FileEventKeyProvider(":memory:").keyPair(nodeId).publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const otherKey = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const insertPin = (db: Database.Database, nodeId: string, key: string, cutoff: number) =>
    db.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, ?)").run(nodeId, key, new Date().toISOString(), cutoff);
  const noKeyFiles = (root: string) => {
    expect(existsSync(join(root, "node.ed25519.pem"))).toBe(false);
    expect(existsSync(join(root, "sealed", "node.ed25519.pem"))).toBe(false);
  };
  /** The sealed pin read from the file itself, with the store's handle closed. */
  const rawSealedPin = (f: ReturnType<typeof fixture>) => {
    f.store.close();
    const sealed = f.rawSealed();
    try { return pinOf(sealed, f.nodeId); } finally { sealed.close(); }
  };

  it("the pool reopens after a signed sealed write, and later writes keep signing with the flag absent or off (FF-AC-5)", () => {
    const f = fixture(provider, { memoryMain: true });
    const key = processKey(f.nodeId);
    const peer = boundPeer(f.nodeId, key);
    f.write("private-a", on());
    expect(pinOf(f.db, f.nodeId)?.public_key).toBe(key);
    expect(f.store.withPool(f.poolId, (db) => pinOf(db, f.nodeId))).toEqual(pinOf(f.db, f.nodeId));
    // Close the cached handle so the next request reopens the file and reconciles the pin again.
    f.store.lock(f.poolId);
    expect(f.store.isUnlocked(f.poolId)).toBe(false);
    expect(() => f.store.withPool(f.poolId, () => undefined)).not.toThrow();
    expect(f.store.isUnlocked(f.poolId)).toBe(true);
    for (const flags of [undefined, off()]) {
      f.write("private-a", flags);
      expect(() => verifyOn(peer, f.store.withPool(f.poolId, (db) => lastEvent(db, f.nodeId)))).not.toThrow();
      f.write("sample-app", flags);
      expect(() => verifyOn(peer, lastEvent(f.db, f.nodeId))).not.toThrow();
    }
    noKeyFiles(f.root);
  });

  it("no main pin and a sealed pin for the process key: promoted with a cutoff after the main database's last event", () => {
    const f = fixture(provider, { memoryMain: true });
    f.write("sample-app", off());
    f.write("sample-app", off());
    const sealed = f.rawSealed();
    insertPin(sealed, f.nodeId, processKey(f.nodeId), 1);
    sealed.close();
    f.store.withPool(f.poolId, () => undefined);
    const last = (f.db.prepare("SELECT MAX(origin_seq) AS seq FROM events WHERE origin_node = ?").get(f.nodeId) as { seq: number }).seq;
    expect(pinOf(f.db, f.nodeId)).toMatchObject({ public_key: processKey(f.nodeId), first_signed_seq: last + 1 });
    expect(() => rebuild(f.db)).not.toThrow();
    noKeyFiles(f.root);
  });

  it("a main pin for the process key: its cutoff is kept, never lowered", () => {
    const f = fixture(provider, { memoryMain: true });
    insertPin(f.db, f.nodeId, processKey(f.nodeId), 7);
    const sealed = f.rawSealed();
    insertPin(sealed, f.nodeId, processKey(f.nodeId), 0);
    sealed.close();
    expect(f.store.withPool(f.poolId, (db) => pinOf(db, f.nodeId)!.first_signed_seq)).toBe(7);
    expect(pinOf(f.db, f.nodeId)!.first_signed_seq).toBe(7);
  });

  it("main and sealed pins that disagree: refused, the pool stays closed and neither pin changes", () => {
    const f = fixture(provider, { memoryMain: true });
    const sealedKey = otherKey();
    insertPin(f.db, f.nodeId, processKey(f.nodeId), 1);
    const sealed = f.rawSealed();
    insertPin(sealed, f.nodeId, sealedKey, 2);
    sealed.close();
    expect(() => f.store.withPool(f.poolId, () => undefined)).toThrow(/disagree on this node's signing key/);
    expect(f.store.isUnlocked(f.poolId)).toBe(false);
    expect(pinOf(f.db, f.nodeId)).toMatchObject({ public_key: processKey(f.nodeId), first_signed_seq: 1 });
    expect(rawSealedPin(f)).toMatchObject({ public_key: sealedKey, first_signed_seq: 2 });
  });

  it("matching pins for a key other than the process key: refused, and a key file holding it beside the sealed database is not adopted", () => {
    const f = fixture(provider, { memoryMain: true });
    const legacy = generateKeyPairSync("ed25519");
    const legacyKey = legacy.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    writeFileSync(join(f.root, "sealed", "node.ed25519.pem"), legacy.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    expect(legacyKey).not.toBe(processKey(f.nodeId));
    insertPin(f.db, f.nodeId, legacyKey, 1);
    const sealed = f.rawSealed();
    insertPin(sealed, f.nodeId, legacyKey, 1);
    sealed.close();
    expect(() => f.store.withPool(f.poolId, () => undefined)).toThrow(/disagree on this node's signing key/);
    expect(f.store.isUnlocked(f.poolId)).toBe(false);
    expect(pinOf(f.db, f.nodeId)).toMatchObject({ public_key: legacyKey, first_signed_seq: 1 });
    expect(rawSealedPin(f)).toMatchObject({ public_key: legacyKey, first_signed_seq: 1 });
    expect(existsSync(join(f.root, "node.ed25519.pem"))).toBe(false);
  });

  it("no main pin and a sealed pin for another key: refused, and no pin is promoted", () => {
    const f = fixture(provider, { memoryMain: true });
    const sealedKey = otherKey();
    const sealed = f.rawSealed();
    insertPin(sealed, f.nodeId, sealedKey, 2);
    sealed.close();
    expect(() => f.store.withPool(f.poolId, () => undefined)).toThrow(/disagree on this node's signing key/);
    expect(f.store.isUnlocked(f.poolId)).toBe(false);
    expect(pinOf(f.db, f.nodeId)).toBeUndefined();
    expect(rawSealedPin(f)).toMatchObject({ public_key: sealedKey, first_signed_seq: 2 });
    noKeyFiles(f.root);
  });
});
