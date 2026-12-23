import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/hash.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { formatRef } from "../../src/model/refs.js";
import { openDatabase } from "../../src/store/db.js";
import { SCHEMA_VERSION } from "../../src/store/schema.js";
import { writeEntry } from "../../src/store/write.js";
import { purgeEntry } from "../../src/store/purge.js";
import { startServer } from "../../src/server/mcp.js";
import { TestKeyProvider } from "../../src/sealed/key-provider.js";
import { sealedPoolsForEntry, sealedPoolsForSkill, sealedSkillHash } from "../../src/sealed/lookup.js";
import { SealedPoolStore, TestDatabaseProvider } from "../../src/sealed/store.js";

/**
 * #273, PA-AC-1 and PA-AC-7: a get by bare entry ID or skill:<name> for an entry held in a sealed
 * pool the caller cannot read records one metadata-only rejection with scope `pool:<id>`, through
 * the main database's sealed-entry lookup, without opening the sealed file or asking for its key.
 */

/** Set from the listener each setup starts on port 0, so parallel suites never share a port (#350). */
let mcpPort = 0;
const closers: (() => Promise<void>)[] = [];
const dbs: Database.Database[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const db of dbs.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const now = () => new Date().toISOString();

/** Counts key and database requests, so a test can prove a denied get opened nothing (PA-AC-7). */
class CountingKeys extends TestKeyProvider {
  gets = 0;
  override get(poolId: string): Buffer { this.gets++; return super.get(poolId); }
}
class CountingDatabases extends TestDatabaseProvider {
  opens = 0;
  override open(path: string, key: Buffer, create: boolean): Database.Database { this.opens++; return super.open(path, key, create); }
}

function base() {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-sealed-get-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  dbs.push(db);
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const notesScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesScopeId, now());
  const privateScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'private-a', ?)").run(privateScopeId, now());
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(notesScopeId);
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-private', 'pool-private', ?)").run(now());
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-private', ?, 'write')").run(privateScopeId);
  const ctx = { db, clock: new HlcClock(nodeId), nodeId, clientId: humanId };
  const note = writeEntry(ctx, { scope: "private-a", kind: "note", title: "Private plan", body: "Only pool-private reads this.", request_id: newId() } as never) as { id: string };
  const skill = writeEntry(ctx, { scope: "private-a", kind: "note", title: "Private skill", body: "Steps nobody else sees.", request_id: newId() } as never) as { id: string };
  db.prepare("UPDATE entries SET kind = 'skill', skill_name = 'sealed-skill', status = 'active' WHERE entry_id = ?").run(skill.id);
  const keys = new CountingKeys();
  const databases = new CountingDatabases();
  const store = new SealedPoolStore(db, dir, keys, databases, 60);
  return { dir, db, nodeId, humanId, notesScopeId, privateScopeId, noteId: note.id, skillId: skill.id, keys, databases, store, ctx };
}

function seal(f: ReturnType<typeof base>): void {
  const file = f.store.seal("pool-private", f.nodeId);
  f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = 'pool-private'").run(file);
}

function lookupRows(db: Database.Database) {
  return db.prepare("SELECT entry_id, pool_id, state, skill_hash FROM sealed_entry_lookup ORDER BY entry_id").all() as { entry_id: string; pool_id: string; state: string; skill_hash: string | null }[];
}

describe("sealed-entry lookup schema (#273, Spec 10.6)", () => {
  it("a fresh database has the table, with only entry, pool, state and skill-hash columns", () => {
    const f = base();
    const cols = (f.db.pragma("table_info(sealed_entry_lookup)") as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(["entry_id", "pool_id", "state", "skill_hash"]);
    expect(f.db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  });

  it("migrates a schema 30 database by adding the empty table, and reopens cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxd-sealed-lookup-mig-"));
    dirs.push(dir);
    const path = join(dir, "ctxd.db");
    openDatabase(path, { create: true }).close();
    const raw = new BetterSqlite3(path);
    raw.exec("DROP TABLE sealed_entry_lookup");
    raw.pragma("user_version = 30");
    raw.close();
    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(lookupRows(migrated)).toEqual([]);
    migrated.close();
    const again = openDatabase(path);
    expect(again.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    again.close();
  });
});

describe("sealed-entry lookup lifecycle (#273)", () => {
  it("seal indexes every entry by pool with a skill hash, and stores no scope, name or content", () => {
    const f = base();
    seal(f);
    const rows = lookupRows(f.db);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.entry_id === f.noteId)).toEqual({ entry_id: f.noteId, pool_id: "pool-private", state: "active", skill_hash: null });
    expect(rows.find((r) => r.entry_id === f.skillId)).toEqual({ entry_id: f.skillId, pool_id: "pool-private", state: "active", skill_hash: sealedSkillHash("sealed-skill") });
    const dump = JSON.stringify(f.db.prepare("SELECT * FROM sealed_entry_lookup").all());
    for (const leaked of ["private-a", f.privateScopeId, "sealed-skill", "Private plan", "Only pool-private"]) expect(dump).not.toContain(leaked);
    // The content itself left the main database.
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE scope_id = ?").get(f.privateScopeId)).toEqual({ n: 0 });
  });

  it("a pool sealed before the lookup existed is indexed on its next authorized unlock", () => {
    const f = base();
    seal(f);
    f.db.exec("DELETE FROM sealed_entry_lookup"); // as if sealed at schema 30
    expect(sealedPoolsForEntry(f.db, f.noteId)).toEqual([]);
    f.store.unlock("pool-private");
    expect(sealedPoolsForEntry(f.db, f.noteId)).toEqual(["pool-private"]);
    expect(sealedPoolsForSkill(f.db, "sealed-skill")).toEqual(["pool-private"]);
    f.store.close();
  });

  it("tracks writes, deletes and purges made inside an unlocked pool, and drops a stale skill hash", () => {
    const f = base();
    seal(f);
    const added = f.store.withPool("pool-private", (sealed) =>
      writeEntry({ ...f.ctx, db: sealed }, { scope: "private-a", kind: "note", title: "Later note", body: "Written while unlocked.", request_id: newId() } as never) as { id: string });
    expect(sealedPoolsForEntry(f.db, added.id)).toEqual(["pool-private"]);

    // Deactivating the skill clears its hash; its id stays known as an active or tombstoned entry.
    f.store.withPool("pool-private", (sealed) => { sealed.prepare("UPDATE entries SET status = 'deleted' WHERE entry_id = ?").run(f.skillId); });
    expect(sealedPoolsForSkill(f.db, "sealed-skill")).toEqual([]);
    expect(lookupRows(f.db).find((r) => r.entry_id === f.skillId)).toMatchObject({ state: "tombstoned", skill_hash: null });

    // A purge keeps the id (as a tombstone) so a later denied get of it is still audited.
    f.store.withPool("pool-private", (sealed) => purgeEntry({ ...f.ctx, db: sealed }, formatRef("private-a", f.noteId), "test purge"));
    expect(lookupRows(f.db).find((r) => r.entry_id === f.noteId)).toMatchObject({ pool_id: "pool-private", state: "tombstoned" });
    f.store.close();
  });

  it("a callback that commits and then throws is still reflected", () => {
    const f = base();
    seal(f);
    expect(() => f.store.withPool("pool-private", (sealed) => {
      sealed.prepare("UPDATE entries SET status = 'deleted' WHERE entry_id = ?").run(f.skillId);
      throw new Error("after commit");
    })).toThrow("after commit");
    expect(sealedPoolsForSkill(f.db, "sealed-skill")).toEqual([]);
    f.store.close();
  });

  it("a read-only request does not rewrite the lookup, and a write does", () => {
    const f = base();
    seal(f);
    f.store.withPool("pool-private", () => undefined); // first open indexes
    const sentinel = newId();
    f.db.prepare("INSERT INTO sealed_entry_lookup (entry_id, pool_id, state, skill_hash) VALUES (?, 'pool-private', 'active', NULL)").run(sentinel);
    f.store.withPool("pool-private", (sealed) => sealed.prepare("SELECT COUNT(*) AS n FROM entries").get());
    f.store.withPool("pool-private", (sealed) => sealed.prepare("SELECT COUNT(*) AS n FROM entries").get());
    expect(sealedPoolsForEntry(f.db, sentinel)).toEqual(["pool-private"]); // untouched: no rebuild ran
    f.store.withPool("pool-private", (sealed) => { sealed.prepare("UPDATE entries SET status = 'deleted' WHERE entry_id = ?").run(f.skillId); });
    expect(sealedPoolsForEntry(f.db, sentinel)).toEqual([]); // rebuilt from the file
    f.store.close();
  });

  it("ignores rows for a pool the main database no longer records as sealed", () => {
    const f = base();
    seal(f);
    expect(sealedPoolsForEntry(f.db, f.noteId)).toEqual(["pool-private"]);
    f.db.prepare("UPDATE pools SET storage = 'shared' WHERE pool_id = 'pool-private'").run();
    expect(sealedPoolsForEntry(f.db, f.noteId)).toEqual([]);
    expect(sealedPoolsForSkill(f.db, "sealed-skill")).toEqual([]);
  });

  it("an async callback's writes are reflected once it settles", async () => {
    const f = base();
    seal(f);
    await f.store.withPool("pool-private", async (sealed) => {
      await Promise.resolve();
      sealed.prepare("UPDATE entries SET status = 'deleted' WHERE entry_id = ?").run(f.skillId);
    });
    expect(sealedPoolsForSkill(f.db, "sealed-skill")).toEqual([]);
    f.store.close();
  });
});

async function mcpFixture(opts: { member: boolean }) {
  const f = base();
  seal(f);
  const clientId = newId();
  f.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'codex', 'openai', ?, ?, ?)").run(clientId, f.nodeId, newId(), now());
  f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${clientId}`);
  const pools = ["pool-dev"];
  if (opts.member) {
    f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-private', ?)").run(`client:${clientId}`);
    pools.push("pool-private");
  }
  const token = newId();
  f.db.prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, ?, ?, ?)").run(sha256Hex(token), clientId, JSON.stringify(pools), f.nodeId, now());
  const server = await startServer({ db: f.db, nodeId: f.nodeId, listen: "127.0.0.1:0", sealedStore: f.store });
  mcpPort = server.port;
  closers.push(async () => { await server.close(); f.store.close(); });
  f.keys.gets = 0;
  f.databases.opens = 0;
  return { ...f, clientId, token };
}

let rpcId = 0;
async function getIds(token: string, ids: string[]): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, connection: "close" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "context_get", arguments: { ids } } }),
  });
  const text = await res.text();
  const json = text.startsWith("event:") ? JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))!.slice(5)) : JSON.parse(text);
  return JSON.parse(json.result.content[0].text);
}

function denials(db: Database.Database) {
  return db.prepare("SELECT client_id, scope_id, entry_id, tool, code, detail FROM rejections").all();
}

describe("denied get of a sealed entry by bare ID or skill name (PA-AC-1, PA-AC-7, #273)", () => {
  it("records one pool rejection for a bare ID, a skill name and a duplicate, and opens nothing (PA-AC-1, PA-AC-7)", async () => {
    const f = await mcpFixture({ member: false });
    const unknown = await getIds(f.token, [newId()]);
    expect(denials(f.db)).toEqual([]); // an unknown id is not a denial

    const result = await getIds(f.token, [f.noteId, f.noteId, "skill:sealed-skill"]);
    expect(result).toEqual(unknown); // same empty response as a missing target
    expect(denials(f.db)).toEqual([{ client_id: f.clientId, scope_id: "pool:pool-private", entry_id: null, tool: "context_get", code: "SCOPE_FORBIDDEN", detail: null }]);
    const rows = JSON.stringify(f.db.prepare("SELECT * FROM rejections").all());
    for (const leaked of [f.noteId, "sealed-skill", "private-a", "Private plan"]) expect(rows).not.toContain(leaked);
    expect(f.keys.gets).toBe(0);
    expect(f.databases.opens).toBe(0);
  });

  it("a skill name alone is audited (PA-AC-1)", async () => {
    const f = await mcpFixture({ member: false });
    await getIds(f.token, ["skill:sealed-skill"]);
    expect(denials(f.db)).toEqual([{ client_id: f.clientId, scope_id: "pool:pool-private", entry_id: null, tool: "context_get", code: "SCOPE_FORBIDDEN", detail: null }]);
  });

  it("a tombstoned sealed entry is still audited (PA-AC-1)", async () => {
    const f = await mcpFixture({ member: false });
    f.db.prepare("UPDATE sealed_entry_lookup SET state = 'tombstoned' WHERE entry_id = ?").run(f.noteId);
    await getIds(f.token, [f.noteId]);
    expect(denials(f.db)).toHaveLength(1);
  });

  it("records nothing for a caller who can read the pool, and the result is unchanged (PA-AC-1)", async () => {
    const f = await mcpFixture({ member: true });
    const unknown = await getIds(f.token, [newId()]);
    const result = await getIds(f.token, [f.noteId, "skill:sealed-skill"]);
    expect(result).toEqual(unknown);
    expect(denials(f.db)).toEqual([]);
    expect(f.databases.opens).toBe(0);
  });

  it("a pool sealed before the lookup existed is audited only after its next authorized unlock (PA-AC-1)", async () => {
    const f = await mcpFixture({ member: false });
    f.db.exec("DELETE FROM sealed_entry_lookup");
    await getIds(f.token, [f.noteId]);
    expect(denials(f.db)).toEqual([]);
    f.store.unlock("pool-private"); // an authorized unlock, e.g. by the owner
    f.store.lock("pool-private");
    await getIds(f.token, [f.noteId]);
    expect(denials(f.db)).toHaveLength(1);
  });
});
