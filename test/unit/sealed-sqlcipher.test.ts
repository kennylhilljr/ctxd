import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import BetterSqlite3 from "better-sqlite3";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { TestKeyProvider } from "../../src/sealed/key-provider.js";
import { SealedPoolStore, SqlCipherDatabaseProvider } from "../../src/sealed/store.js";
import { SCHEMA_VERSION } from "../../src/store/schema.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import { CipherDriver, openCipherFile } from "./sealed-providers.js";

/**
 * The production sealed provider against a real encrypted file (#144, PA-AC-7, PA-AC-13, Spec 10.6).
 * The behavior every sealed test shares runs over both providers in sealed.test.ts and
 * sealed-signing.test.ts; this file covers what only a real cipher can show.
 */

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const SQLITE_HEADER = "SQLite format 3\0";

function sealedFixture() {
  const root = mkdtempSync(join(tmpdir(), "ctxd-sqlcipher-")); scratch.push(root);
  const db = openDatabase(join(root, "ctxd.db"), { create: true });
  const nodeId = newId(); const humanId = newId(); const scopeId = newId(); const poolId = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, now);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'private-a', ?)").run(scopeId, now);
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES (?, 'pool-private', ?)").run(poolId, now);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(poolId, scopeId);
  writeEntry({ db, clock: new HlcClock(nodeId), nodeId, clientId: humanId }, { scope: "private-a", kind: "note", title: "Sealed note", body: "Sensitive body", request_id: newId() } as never);
  const keys = new TestKeyProvider();
  const store = new SealedPoolStore(db, root, keys, new SqlCipherDatabaseProvider(), 1);
  const sealedFile = store.seal(poolId, nodeId);
  db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(sealedFile, poolId);
  db.prepare("INSERT INTO pool_enrollments (pool_id, node_id, enrolled_at) VALUES (?, ?, ?)").run(poolId, nodeId, now);
  return { root, db, nodeId, humanId, poolId, keys, store, sealedPath: join(root, sealedFile) };
}

const titles = (store: SealedPoolStore, poolId: string) =>
  store.withPool(poolId, (db) => db.prepare("SELECT title, body FROM entries ORDER BY title").all());

describe("SqlCipherDatabaseProvider against a real encrypted file (#144)", () => {
  it("creates, writes, closes and reopens with the same key", () => {
    const f = sealedFixture();
    f.store.withPool(f.poolId, (db) => writeEntry(
      { db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.humanId },
      { scope: "private-a", kind: "note", title: "Second note", body: "Also sealed", request_id: newId() } as never,
    ));
    f.store.close();

    const reopened = new SealedPoolStore(f.db, f.root, f.keys, new SqlCipherDatabaseProvider(), 1);
    expect(titles(reopened, f.poolId)).toEqual([
      { title: "Sealed note", body: "Sensitive body" },
      { title: "Second note", body: "Also sealed" },
    ]);
    reopened.close();
  });

  it("refuses a wrong key and a plaintext file, with a clear error", () => {
    const f = sealedFixture();
    f.store.close();
    const provider = new SqlCipherDatabaseProvider();
    expect(() => provider.open(f.sealedPath, Buffer.alloc(32, 9), false)).toThrow(/could not be decrypted/);
    expect(() => provider.open(join(f.root, "ctxd.db"), f.keys.get(f.poolId), false)).toThrow(/could not be decrypted/);
    expect(() => provider.open(f.sealedPath, Buffer.alloc(16, 9), false)).toThrow(/32 bytes/);
    // The refused opens left nothing holding the file: the right key still opens it.
    provider.open(f.sealedPath, f.keys.get(f.poolId), false).close();
  });

  it("writes ciphertext in SQLCipher 4 format, never a plaintext SQLite file", () => {
    const f = sealedFixture();
    f.store.close();
    const bytes = readFileSync(f.sealedPath);
    expect(bytes.subarray(0, 16).toString("latin1")).not.toBe(SQLITE_HEADER);
    expect(bytes.includes(Buffer.from("Sensitive body"))).toBe(false);
    expect(bytes.includes(Buffer.from("private-a"))).toBe(false);
    expect(() => new BetterSqlite3(f.sealedPath).prepare("SELECT COUNT(*) FROM entries").get()).toThrow();

    // SQLCipher 4 settings read it; the library's default cipher (ChaCha20) does not, so the
    // `cipher` and `legacy` pragmas really took effect (`cipher_compatibility` alone is ignored).
    const asSqlCipher = openCipherFile(f.sealedPath, f.keys.get(f.poolId));
    expect(asSqlCipher.pragma("cipher", { simple: true })).toBe("sqlcipher");
    expect(asSqlCipher.prepare("SELECT body FROM entries").get()).toEqual({ body: "Sensitive body" });
    asSqlCipher.close();
    const asDefault = new CipherDriver(f.sealedPath);
    asDefault.pragma(`key = "x'${f.keys.get(f.poolId).toString("hex")}'"`);
    expect(() => asDefault.prepare("SELECT COUNT(*) FROM entries").get()).toThrow();
    asDefault.close();
  });

  it("rekey re-encrypts in place: the new key opens the file and the old key is refused (W9)", () => {
    const f = sealedFixture();
    const oldKey = f.keys.get(f.poolId);
    f.store.unlock(f.poolId);
    const before = readFileSync(f.sealedPath);

    expect(f.store.rekey(f.poolId, f.nodeId)).toEqual([]);
    const newKey = f.keys.get(f.poolId);
    expect(newKey.equals(oldKey)).toBe(false);
    expect(() => f.keys.get(SealedPoolStore.stagingKeyId(f.poolId))).toThrow();
    expect(readFileSync(f.sealedPath).equals(before)).toBe(false);

    const provider = new SqlCipherDatabaseProvider();
    expect(() => provider.open(f.sealedPath, oldKey, false)).toThrow(/could not be decrypted/);
    expect(titles(f.store, f.poolId)).toEqual([{ title: "Sealed note", body: "Sensitive body" }]);
    f.store.close();
  });

  it("migrates a sealed file created at an older schema when it is opened (W10)", () => {
    const f = sealedFixture();
    f.store.close();
    const old = openCipherFile(f.sealedPath, f.keys.get(f.poolId));
    old.exec("ALTER TABLE entries DROP COLUMN origin");
    old.pragma("user_version = 22");
    old.close();

    const db = new SqlCipherDatabaseProvider().open(f.sealedPath, f.keys.get(f.poolId), false);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect((db.pragma("table_info(entries)") as { name: string }[]).map((c) => c.name)).toContain("origin");
    db.close();
  });

  it("an expired unlock closes the decrypted handle, and the next request reopens it", () => {
    const f = sealedFixture();
    f.store.unlock(f.poolId);
    expect(f.store.isUnlocked(f.poolId)).toBe(true);
    expect(f.store.lockExpired(Date.now())).toEqual([]);
    expect(f.store.lockExpired(Date.now() + 2 * 60_000)).toEqual([f.poolId]);
    expect(f.store.isUnlocked(f.poolId)).toBe(false);
    expect(titles(f.store, f.poolId)).toEqual([{ title: "Sealed note", body: "Sensitive body" }]);
    f.store.close();
  });
});
