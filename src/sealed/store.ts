import { createRequire } from "node:module";
import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";
import BetterSqlite3 from "better-sqlite3";
import { SCHEMA_SQL, SCHEMA_VERSION } from "../store/schema.js";
import { migrateSchema } from "../store/db.js";
import type { SealedKeyProvider } from "./key-provider.js";
import { loadVecExtension, VEC0_TABLE_SQL } from "../embed/vec.js";
import { HlcClock } from "../core/hlc.js";
import { purgeEntry } from "../store/purge.js";
import { retryPendingEmbeddings } from "../sync/apply.js";
import { registerOriginSequenceCoordinator } from "../store/origin-seq.js";
import { databasePath, FileEventKeyProvider, KEY_FILE, registerSigningAuthority } from "../security/event-signatures.js";
import { refreshSealedLookup } from "./lookup.js";

export interface SealedDatabaseProvider {
  open(path: string, key: Buffer, create: boolean): Database.Database;
  /** Re-encrypt an already-open sealed database in place under `newKey`. The handle stays usable afterwards, but `SealedPoolStore.rekey` closes it regardless. */
  rekey(db: Database.Database, newKey: Buffer): void;
}

/**
 * Production provider (Spec 10.6): `better-sqlite3-multiple-ciphers`, an optional dependency because
 * `sealed_pools` ships off. The file is SQLCipher 4 format (`cipher = 'sqlcipher'`, `legacy = 4`), so a
 * stock SQLCipher 4 build opens it with the same raw key. `cipher_compatibility` is a SQLCipher pragma
 * this library ignores; without the two pragmas below the file would be its default ChaCha20 format.
 */
export class SqlCipherDatabaseProvider implements SealedDatabaseProvider {
  open(path: string, key: Buffer, create: boolean): Database.Database {
    const require = createRequire(import.meta.url);
    let Driver: typeof BetterSqlite3;
    try { Driver = require("better-sqlite3-multiple-ciphers") as typeof BetterSqlite3; }
    catch { throw new Error("sealed pools require the optional dependency better-sqlite3-multiple-ciphers (^13.2.0); reinstall with optional dependencies enabled"); }
    if (key.length !== 32) throw new Error("sealed pool key must be 32 bytes");
    if (!create && !existsSync(path)) throw new Error(`sealed database not found: ${path}`);
    mkdirSync(dirname(path), { recursive: true });
    const db = new Driver(path);
    try {
      db.pragma("cipher = 'sqlcipher'");
      db.pragma("legacy = 4");
      db.pragma(`key = "x'${key.toString("hex")}'"`);
      // The first read is where a wrong key (or a plaintext file) shows up.
      try { db.pragma("user_version", { simple: true }); }
      catch (err) {
        if ((err as { code?: unknown }).code !== "SQLITE_NOTADB") throw err;
        throw new Error(`sealed database could not be decrypted (wrong key or not a sealed database): ${path}`, { cause: err });
      }
      loadVecExtension(db);
      if (create && (db.pragma("user_version", { simple: true }) as number) === 0) {
        db.exec(SCHEMA_SQL);
        db.exec(VEC0_TABLE_SQL);
        db.pragma(`user_version = ${SCHEMA_VERSION}`);
      }
      // Walk the same migration chain the main database gets: a sealed file created at an older
      // schema would otherwise stay there forever (see migrateSchema).
      migrateSchema(db);
      return db;
    } catch (err) {
      db.close(); // never leave a handle open on a file this call refused
      throw err;
    }
  }

  /** SQLCipher's own in-place re-encryption. Same quoted-hex form `open` uses for `key`, so a rekeyed file reopens identically with the new key. */
  rekey(db: Database.Database, newKey: Buffer): void {
    if (newKey.length !== 32) throw new Error("sealed pool key must be 32 bytes");
    db.pragma(`rekey = "x'${newKey.toString("hex")}'"`);
  }
}

export class TestDatabaseProvider implements SealedDatabaseProvider {
  /** Keys this provider was asked to re-encrypt under, in order. The test database is never actually encrypted, so this is how a test observes that the rekey step ran, and with what. */
  readonly rekeyCalls: Buffer[] = [];

  open(path: string, _key: Buffer, create: boolean): Database.Database {
    if (!create && !existsSync(path)) throw new Error(`sealed database not found: ${path}`);
    mkdirSync(dirname(path), { recursive: true });
    const db = new BetterSqlite3(path);
    loadVecExtension(db);
    if (create && (db.pragma("user_version", { simple: true }) as number) === 0) {
      db.exec(SCHEMA_SQL);
      db.exec(VEC0_TABLE_SQL);
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    }
    // Walk the same migration chain the main database gets: a sealed file created at an older
    // schema would otherwise stay there forever (see migrateSchema).
    migrateSchema(db);
    return db;
  }

  rekey(_db: Database.Database, newKey: Buffer): void {
    this.rekeyCalls.push(Buffer.from(newKey));
  }
}

const ENTRY_TABLES =["relations", "flags", "read_stats", "signals", "embeddings", "entry_siblings", "leases"] as const;

function columns(db: Database.Database, table: string): string[] {
  return (db.pragma(`table_info(${table})`) as { name: string }[]).map((row) => row.name);
}

function copyRows(source: Database.Database, target: Database.Database, table: string, where: string, args: unknown[]): void {
  const cols = columns(source, table);
  if (!cols.length || !columns(target, table).length) return;
  const rows = source.prepare(`SELECT ${cols.join(",")} FROM ${table} WHERE ${where}`).all(...args) as Record<string, unknown>[];
  if (!rows.length) return;
  const insert = target.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`);
  target.transaction(() => { for (const row of rows) insert.run(...cols.map((col) => row[col])); })();
}

function scopeIds(db: Database.Database, poolId: string): string[] {
  return (db.prepare("SELECT scope_id FROM pool_grants WHERE pool_id = ?").all(poolId) as { scope_id: string }[]).map((row) => row.scope_id);
}

function transferContent(source: Database.Database, target: Database.Database, scopes: string[]): void {
  if (!scopes.length) return;
  const marks = scopes.map(() => "?").join(",");
  copyRows(source, target, "scopes", `scope_id IN (${marks})`, scopes);
  copyRows(source, target, "entries", `scope_id IN (${marks})`, scopes);
  const indexed = target.prepare(`SELECT rowid, title, body, tags FROM entries WHERE scope_id IN (${marks})`).all(...scopes) as { rowid: number; title: string; body: string; tags: string }[];
  const insertFts = target.prepare("INSERT INTO entries_fts(rowid, title, body, tags) VALUES (?, ?, ?, ?)");
  target.transaction(() => {
    for (const row of indexed) insertFts.run(row.rowid, row.title, row.body, (JSON.parse(row.tags) as string[]).join(" "));
  })();
  copyRows(source, target, "events", `scope_id IN (${marks})`, scopes);
  copyRows(source, target, "purge_notices", `scope_id IN (${marks})`, scopes);
  const entryIds = (source.prepare(`SELECT entry_id FROM entries WHERE scope_id IN (${marks})`).all(...scopes) as { entry_id: string }[]).map((row) => row.entry_id);
  if (entryIds.length) {
    const entryMarks = entryIds.map(() => "?").join(",");
    for (const table of ENTRY_TABLES) {
      const key = table === "leases" ? "task_id" : "entry_id";
      copyRows(source, target, table, `${key} IN (${entryMarks})`, entryIds);
    }
  }
}

interface NodeKeyPin { public_key: string; first_signed_seq: number }

/** This node's public key from a key file, without creating one. */
function keyFilePublicKey(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  return createPublicKey(createPrivateKey(readFileSync(path))).export({ type: "spki", format: "der" }).toString("base64");
}

/**
 * Bring a pin for this node that exists only in a sealed database (written before #134, when sealed
 * writes pinned locally and signed with a key file beside the sealed database) into the main database,
 * before copyRoutingMetadata overwrites it. The main pin's cutoff is never lowered, since that could
 * invalidate unsigned events already stored there; a promoted pin starts after this node's last event
 * in the main database. A key other than the main pin's, or other than the main key file's (adopting the
 * old key file beside the sealed database when the main one is missing), is refused
 * and neither pin is replaced. A main database in memory has no key file: the pin must match this
 * process's in-memory key instead (#241). Peer pins in the sealed database are never promoted.
 */
function reconcileLocalPin(main: Database.Database, sealed: Database.Database): void {
  const node = main.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string } | undefined;
  if (!node) return;
  const select = "SELECT public_key, first_signed_seq FROM node_keys WHERE node_id = ?";
  const sealedPin = sealed.prepare(select).get(node.node_id) as NodeKeyPin | undefined;
  if (!sealedPin) return;
  const conflict = () => new Error(`the sealed pool database, the main database and the key file disagree on this node's signing key (node ${node.node_id}); refusing to replace either pin`);
  const mainPin = main.prepare(select).get(node.node_id) as NodeKeyPin | undefined;
  if (mainPin && mainPin.public_key !== sealedPin.public_key) throw conflict();
  const mainPath = databasePath(main);
  if (mainPath === "" || mainPath === ":memory:") {
    // A main database in memory signs with this process's in-memory key and has no key file, so it
    // is checked against that key and no key file is read or adopted (#241, Spec 7.7).
    const processKey = new FileEventKeyProvider(mainPath).keyPair(node.node_id).publicKey;
    if (processKey.export({ type: "spki", format: "der" }).toString("base64") !== sealedPin.public_key) throw conflict();
  } else {
    // The key file the main database signs with must hold the pinned key too.
    const keyFile = join(dirname(mainPath), KEY_FILE);
    const mainKey = keyFilePublicKey(keyFile);
    if (mainKey === undefined) {
      // The key exists only beside the sealed database: adopt it as this node's one key file.
      const legacyFile = join(dirname(databasePath(sealed)), KEY_FILE);
      if (keyFilePublicKey(legacyFile) !== sealedPin.public_key) throw conflict();
      writeFileSync(keyFile, readFileSync(legacyFile), { mode: 0o600, flag: "wx" });
    } else if (mainKey !== sealedPin.public_key) {
      throw conflict();
    }
  }
  if (mainPin) return;
  const last = (main.prepare("SELECT COALESCE(MAX(origin_seq), 0) AS seq FROM events WHERE origin_node = ?").get(node.node_id) as { seq: number }).seq;
  main.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, ?)")
    .run(node.node_id, sealedPin.public_key, new Date().toISOString(), Math.max(sealedPin.first_signed_seq, last + 1));
}

function copyRoutingMetadata(source: Database.Database, target: Database.Database): void {
  reconcileLocalPin(source, target);
  for (const table of ["nodes", "node_origin_sequences", "node_keys", "clients", "pools"] as const) {
    copyRows(source, target, table, "1 = 1", []);
  }
}

function copyAccessMetadata(source: Database.Database, target: Database.Database): void {
  copyRows(source, target, "pool_members", "1 = 1", []);
  const scopes = (target.prepare("SELECT scope_id FROM scopes").all() as { scope_id: string }[]).map((row) => row.scope_id);
  if (!scopes.length) return;
  const marks = scopes.map(() => "?").join(",");
  copyRows(source, target, "pool_grants", `scope_id IN (${marks})`, scopes);
  copyRows(source, target, "client_grants", `scope_id IN (${marks})`, scopes);
}

export function createSealedPurgeReplay(
  nodeId: string,
  humanClientId: string,
  flags?: Map<string, boolean>,
): (db: Database.Database, entryId: string) => void {
  return (db, entryId) => {
    purgeEntry({ db, clock: new HlcClock(nodeId), nodeId, clientId: humanClientId, flags }, entryId, "queued while sealed pool was locked");
  };
}

function eraseContent(db: Database.Database, scopes: string[]): void {
  if (!scopes.length) return;
  const marks = scopes.map(() => "?").join(",");
  const ids = (db.prepare(`SELECT entry_id FROM entries WHERE scope_id IN (${marks})`).all(...scopes) as { entry_id: string }[]).map((row) => row.entry_id);
  const indexed = db.prepare(`SELECT rowid, title, body, tags FROM entries WHERE scope_id IN (${marks})`).all(...scopes) as { rowid: number; title: string; body: string; tags: string }[];
  db.transaction(() => {
    const deleteFts = db.prepare("INSERT INTO entries_fts(entries_fts, rowid, title, body, tags) VALUES ('delete', ?, ?, ?, ?)");
    for (const row of indexed) deleteFts.run(row.rowid, row.title, row.body, (JSON.parse(row.tags) as string[]).join(" "));
    if (ids.length) {
      const entryMarks = ids.map(() => "?").join(",");
      for (const table of ENTRY_TABLES) {
        const key = table === "leases" ? "task_id" : "entry_id";
        db.prepare(`DELETE FROM ${table} WHERE ${key} IN (${entryMarks})`).run(...ids);
      }
    }
    db.prepare(`DELETE FROM events WHERE scope_id IN (${marks})`).run(...scopes);
    db.prepare(`DELETE FROM purge_notices WHERE scope_id IN (${marks})`).run(...scopes);
    db.prepare(`DELETE FROM entries WHERE scope_id IN (${marks})`).run(...scopes);
  })();
}

/** Rows this connection has inserted, updated or deleted since it opened (SQLite total_changes()). */
function totalChanges(db: Database.Database): number {
  return (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
}

export class SealedPoolStore {
  /** `lookupChanges` is the handle's total_changes() when the lookup was last refreshed from it (-1: never). */
  private readonly openPools = new Map<string, { db: Database.Database; expiresAt: number; lookupChanges: number }>();
  constructor(
    private readonly main: Database.Database,
    private readonly dataDir: string,
    private readonly keys: SealedKeyProvider,
    private readonly databases: SealedDatabaseProvider,
    private readonly unlockMinutes = 60,
    private readonly purgeReplay?: (db: Database.Database, entryId: string) => void,
  ) {}

  /** Sealed writes allocate origin seqs and pin this node's signing key through the main database. */
  private register(sealed: Database.Database): void {
    registerOriginSequenceCoordinator(sealed, this.main);
    registerSigningAuthority(sealed, this.main);
  }

  seal(poolId: string, nodeId: string): string {
    const pool = this.main.prepare("SELECT storage FROM pools WHERE pool_id = ?").get(poolId) as { storage: string } | undefined;
    if (!pool) throw new Error(`pool not found: ${poolId}`);
    if (pool.storage === "sealed") throw new Error("pool is already sealed");
    const relative = `sealed/${poolId}.db`;
    const key = this.keys.create(poolId);
    const sealed = this.databases.open(`${this.dataDir}/${relative}`, key, true);
    this.register(sealed);
    const scopes = scopeIds(this.main, poolId);
    copyRoutingMetadata(this.main, sealed);
    transferContent(this.main, sealed, scopes);
    copyAccessMetadata(this.main, sealed);
    // Before the erase: if indexing fails, the content is still in the main database and nothing is lost (#273).
    refreshSealedLookup(this.main, poolId, sealed);
    // A moved notice may still have failed its check here: the next pull tries it in the sealed file.
    if (sealed.prepare("SELECT 1 FROM purge_notices LIMIT 1").get()) this.main.prepare("INSERT OR IGNORE INTO sealed_notice_retries (pool_id) VALUES (?)").run(poolId);
    eraseContent(this.main, scopes);
    sealed.close();
    void nodeId;
    return relative;
  }

  unlock(poolId: string): void {
    const existing = this.openPools.get(poolId);
    if (existing) { existing.expiresAt = Date.now() + this.unlockMinutes * 60_000; return; }
    const pool = this.main.prepare("SELECT sealed_file FROM pools WHERE pool_id = ? AND storage = 'sealed'").get(poolId) as { sealed_file: string } | undefined;
    if (!pool?.sealed_file) throw new Error("sealed pool not found");
    const sealed = this.databases.open(`${this.dataDir}/${pool.sealed_file}`, this.keys.get(poolId), false);
    this.register(sealed);
    // Reconcile this node's signing pin each time the pool is opened (Spec 7.7, #289), before anything
    // else touches the handle; withPool still reconciles per request, since the main database can change.
    try {
      copyRoutingMetadata(this.main, sealed);
    } catch (err) {
      sealed.close(); // a refused signing pin must not leave a decrypted handle open or cached
      throw err;
    }
    // Embedding events stored pending before #227, possibly copied in when the pool was sealed. Best
    // effort: one that still cannot apply stays pending and must never block the unlock.
    try {
      retryPendingEmbeddings(sealed);
    } catch {
      // left pending for the next unlock or a later event for the same entry
    }
    const opened = { db: sealed, expiresAt: Date.now() + this.unlockMinutes * 60_000, lookupChanges: -1 };
    this.openPools.set(poolId, opened);
    // Index or re-index on every authorized open: this is how a pool sealed before schema 30 gets its lookup rows (#273).
    this.syncLookup(poolId, opened);
    if (this.purgeReplay) this.replayQueuedPurges(poolId, this.purgeReplay);
  }

  lock(poolId: string): void {
    let opened = this.openPools.get(poolId);
    if (!opened) {
      const pool = this.main.prepare("SELECT sealed_file FROM pools WHERE pool_id = ? AND storage = 'sealed'").get(poolId) as { sealed_file: string } | undefined;
      if (!pool?.sealed_file) return;
      opened = { db: this.databases.open(`${this.dataDir}/${pool.sealed_file}`, this.keys.get(poolId), false), expiresAt: 0, lookupChanges: -1 };
      this.register(opened.db);
    }
    opened.db.close();
    this.openPools.delete(poolId);
  }

  lockExpired(now = Date.now()): string[] {
    const locked: string[] = [];
    for (const [poolId, state] of this.openPools) if (state.expiresAt <= now) { this.lock(poolId); locked.push(poolId); }
    return locked;
  }

  /**
   * W2: installs a key this node received through an authenticated transfer
   * (src/sealed/keyTransfer.ts's completeKeyTransfer) and records the enrollment, so the next
   * sync pull starts receiving this pool's sealed events (servePull's own `pool_enrollments`
   * check) and a later `unlock` finds the key. The sealed database file itself is not written
   * here: it arrives through that same normal event sync, not through key transfer.
   */
  enroll(poolId: string, nodeId: string, key: Buffer): void {
    const pool = this.main.prepare("SELECT storage FROM pools WHERE pool_id = ?").get(poolId) as { storage: string } | undefined;
    if (!pool || pool.storage !== "sealed") throw new Error(`pool not found or not sealed: ${poolId}`);
    this.keys.store(poolId, key);
    this.main.prepare("INSERT INTO pool_enrollments (pool_id, node_id, enrolled_at) VALUES (?, ?, ?) ON CONFLICT (pool_id, node_id) DO NOTHING").run(poolId, nodeId, new Date().toISOString());
  }

  /** Where a rekey's new key is parked between generating it and committing it, so a crash in the one irreversible step is recoverable rather than fatal. */
  static stagingKeyId(poolId: string): string {
    return `${poolId}.rekey-pending`;
  }

  /**
   * Rotate a sealed pool's key (W7's approved follow-up to W2). Generates a fresh 32-byte key,
   * re-encrypts the pool's own database file under it, and reports which *other* nodes were
   * holding the old key, so the caller can emit one `pool_unenroll` acl event each: their copies
   * of the key stop being useful for anything new, and they have to re-enroll through W2's
   * authenticated transfer to get the new one. Deleting those rows is deliberately not done here,
   * since materialized access state only ever changes through an event (ADR 0002).
   *
   * Step order is the whole design, because exactly one step cannot be undone:
   *
   *   1. stage the new key under `stagingKeyId(poolId)`;
   *   2. re-encrypt the file (**irreversible**);
   *   3. promote the new key to `poolId`;
   *   4. drop the staging copy.
   *
   * A crash between 2 and 3 leaves a file on the new key while `poolId` still holds the old one,
   * so the pool will not unlock; the staging entry is the recovery path, and the thrown error
   * names it rather than leaving the owner to guess. Staging before step 2 (rather than after) is
   * what makes that window recoverable at all.
   *
   * What this deliberately does not do: re-wrap the new key for the remaining enrolled nodes.
   * That needs each one's prekey and the owner's approval per node, which is exactly W2's
   * transfer flow; doing it silently here would hand out a pool key without the confirmation
   * step W2 exists to provide.
   */
  rekey(poolId: string, selfNodeId: string): string[] {
    const pool = this.main.prepare("SELECT sealed_file FROM pools WHERE pool_id = ? AND storage = 'sealed'").get(poolId) as { sealed_file: string } | undefined;
    if (!pool?.sealed_file) throw new Error(`pool not found or not sealed: ${poolId}`);

    const current = this.keys.get(poolId); // throws if this node has no key for the pool
    const next = randomBytes(32);
    const staging = SealedPoolStore.stagingKeyId(poolId);
    this.keys.store(staging, next);

    if (this.isUnlocked(poolId)) this.lock(poolId); // re-encrypt a quiesced file, never an open handle
    const sealed = this.databases.open(`${this.dataDir}/${pool.sealed_file}`, current, false);
    try {
      this.databases.rekey(sealed, next);
    } catch (err) {
      this.keys.remove(staging); // step 2 never happened, so the old key is still the right one
      throw err;
    } finally {
      sealed.close();
    }

    try {
      this.keys.store(poolId, next);
      this.keys.remove(staging);
    } catch (err) {
      throw new Error(
        `sealed pool ${poolId} was re-encrypted but its new key could not be committed (${err instanceof Error ? err.message : String(err)}); the new key is still stored as "${staging}" and the pool will not unlock until it is promoted to "${poolId}"`,
      );
    }

    return (this.main.prepare("SELECT node_id FROM pool_enrollments WHERE pool_id = ? AND node_id <> ? ORDER BY node_id").all(poolId, selfNodeId) as { node_id: string }[]).map(
      (row) => row.node_id,
    );
  }

  /**
   * Route one request to an unlocked sealed database. The callback must not retain the handle.
   * Plaintext rows never enter the main database during the unlock window.
   */
  withPool<T>(poolId: string, request: (db: Database.Database) => T): T {
    this.unlock(poolId);
    const opened = this.openPools.get(poolId);
    if (!opened) throw new Error("sealed pool failed to unlock");
    opened.expiresAt = Date.now() + this.unlockMinutes * 60_000;
    // The metadata copies below rewrite rows on every request; they are not sealed-entry writes,
    // so they must not make the lookup look stale (#273).
    const beforeCopy = totalChanges(opened.db);
    try {
      copyRoutingMetadata(this.main, opened.db);
    } catch (err) {
      this.lock(poolId); // a refused signing pin must not leave the decrypted handle open
      throw err;
    }
    copyAccessMetadata(this.main, opened.db);
    if (opened.lookupChanges === beforeCopy) opened.lookupChanges = totalChanges(opened.db);
    let result: T;
    try {
      result = request(opened.db);
    } catch (err) {
      this.syncLookup(poolId, opened); // a callback can commit and then throw
      throw err;
    }
    if (result instanceof Promise) {
      return result.finally(() => this.syncLookup(poolId, opened)) as T;
    }
    this.syncLookup(poolId, opened);
    return result;
  }

  /**
   * Bring the main database's sealed-entry lookup (#273) up to date with an open sealed handle,
   * only when that handle has written something since the last refresh. Never throws: a failed
   * refresh leaves the old projection and is retried after the next routed request, and must not
   * turn an already committed sealed write into an error.
   */
  private syncLookup(poolId: string, opened: { db: Database.Database; lookupChanges: number }): void {
    if (!opened.db.open) return;
    try {
      const changes = totalChanges(opened.db);
      if (changes === opened.lookupChanges) return;
      refreshSealedLookup(this.main, poolId, opened.db);
      opened.lookupChanges = changes;
    } catch {
      // keep lookupChanges as it was, so the next request retries
    }
  }

  /** The main database: where the sealed-entry lookup and every rejection row live, whichever database a request was routed to. */
  mainDatabase(): Database.Database { return this.main; }

  /** Resolve a scope to its sealed store, or use the ordinary database for an unsealed scope. */
  forScope<T>(scopeId: string, request: (db: Database.Database) => T): T {
    const sealed = this.main.prepare(
      `SELECT p.pool_id FROM pool_grants pg JOIN pools p ON p.pool_id = pg.pool_id
       WHERE pg.scope_id = ? AND p.storage = 'sealed' LIMIT 1`,
    ).get(scopeId) as { pool_id: string } | undefined;
    return sealed ? this.withPool(sealed.pool_id, request) : request(this.main);
  }

  /** Queue a purge without opening the encrypted file. It is replayed on the next routed request. */
  queuePurge(poolId: string, entryId: string): void {
    this.main.prepare(
      "INSERT OR IGNORE INTO sealed_purge_queue (pool_id, entry_id, requested_at) VALUES (?, ?, ?)",
    ).run(poolId, entryId, new Date().toISOString());
  }

  /**
   * Replay queued purges inside the encrypted store. A queue row is removed only after its
   * callback succeeds, so a crash or rejected purge remains retryable.
   */
  replayQueuedPurges(poolId: string, purge: (db: Database.Database, entryId: string) => void): number {
    return this.withPool(poolId, (db) => {
      const queued = this.main.prepare(
        "SELECT entry_id FROM sealed_purge_queue WHERE pool_id = ? ORDER BY requested_at, entry_id",
      ).all(poolId) as { entry_id: string }[];
      let replayed = 0;
      for (const row of queued) {
        purge(db, row.entry_id);
        // One transaction: the queue row must not go before a refused replicated event kept for
        // retry (#74, held in the main database) for the same entry.
        this.main.transaction(() => {
          this.main.prepare("DELETE FROM sync_rejections WHERE entry_id = ?").run(row.entry_id);
          this.main.prepare("DELETE FROM sealed_purge_queue WHERE pool_id = ? AND entry_id = ?").run(poolId, row.entry_id);
        })();
        replayed++;
      }
      return replayed;
    });
  }

  isUnlocked(poolId: string): boolean { return this.openPools.has(poolId); }
  close(): void { for (const poolId of [...this.openPools.keys()]) this.lock(poolId); }
}
