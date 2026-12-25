import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { parse, stringify } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runInit } from "../../src/cli/init.js";
import { run as runNode } from "../../src/cli/node.js";
import { loadConfig } from "../../src/config/config.js";
import { resolveFlags } from "../../src/config/flags.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { newToken } from "../../src/core/hash.js";
import { recordSessionPersona, sessionPersonaPath } from "../../src/hooks/sessionPersona.js";
import { withLock, writeStateFileLocked } from "../../src/hooks/stateFile.js";
import { resolveBearerAuth } from "../../src/server/auth.js";
import type { RequestContext } from "../../src/server/context.js";
import { openDatabase } from "../../src/store/db.js";
import { TOOL_HANDLERS } from "../../src/tools/handlers.js";

/** Parent requirements NFR-2 (offline-first), NFR-7 (portability) and NFR-10 (no partial state). */

/** Every rename made through node:fs, with what was on disk the instant before it happened. */
const renames: { from: string; to: string; tmp: string | null; target: string | null; locked: boolean }[] = [];
const fsFault = { failRename: false };

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (from: string, to: string): void => {
      const read = (path: string): string | null => (fs.existsSync(path) && fs.statSync(path).isFile() ? fs.readFileSync(path, "utf8") : null);
      renames.push({ from, to, tmp: read(from), target: read(to), locked: fs.existsSync(`${to}.lock`) });
      if (fsFault.failRename) throw new Error("nfr10 injected rename failure");
      fs.renameSync(from, to);
    },
  };
});

const scratch: string[] = [];
const openDbs: Database.Database[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fsFault.failRename = false;
  renames.length = 0;
  for (const db of openDbs.splice(0)) if (db.open) db.close();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ctxd-nfr-${label}-`));
  scratch.push(dir);
  return dir;
}

function open(dataDir: string): Database.Database {
  const db = openDatabase(join(dataDir, "ctxd.db"));
  openDbs.push(db);
  return db;
}

/** A node made by `ctxd init` in a temporary directory, with one project scope. */
function initNode(label: string): { configPath: string; dataDir: string; db: Database.Database } {
  const root = tempDir(label);
  const configPath = join(root, "config.toml");
  const dataDir = join(root, "data");
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(runInit({ configPath, dataDir, name: "node-a" })).toBe(0);
  const db = open(dataDir);
  addScope(db, "sample-app");
  return { configPath, dataDir, db };
}

function addScope(db: Database.Database, name: string): string {
  const id = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(id, name, new Date().toISOString());
  return id;
}

function contextFor(db: Database.Database, dataDir: string, configPath: string, token?: string): RequestContext {
  const { node_id: nodeId } = db.prepare("SELECT node_id FROM nodes").get() as { node_id: string };
  const auth = token
    ? resolveBearerAuth(db, token)!
    : {
        clientId: (db.prepare("SELECT client_id FROM clients WHERE name = 'human'").get() as { client_id: string }).client_id,
        clientName: "human",
        vendor: "human" as const,
        assumedPools: [],
      };
  return { db, nodeId, clock: new HlcClock(nodeId), flags: resolveFlags(loadConfig(configPath)), dataDir, configPath, ...auth };
}

/** Calls an MCP tool's handler with the defaults its input schema would fill in. */
async function call(ctx: RequestContext, tool: string, input: Record<string, unknown>): Promise<any> {
  const defaults: Record<string, Record<string, unknown>> = {
    context_brief: { size: "normal" },
    context_search: { limit: 8, max_tokens: 1000, include_proposed: true },
    context_get: { related: false, max_tokens: 3000 },
    context_claim: { ttl_minutes: 120 },
  };
  return await TOOL_HANDLERS[tool]!(ctx, { ...defaults[tool], ...input });
}

function note(title: string, body: string, scope = "sample-app"): Record<string, unknown> {
  return { scope, kind: "note", title, body, request_id: newId() };
}

/** Makes `fetch` and every outgoing socket fail, and records each attempt. */
function goOffline(): string[] {
  const attempts: string[] = [];
  vi.stubGlobal("fetch", async (input: unknown) => {
    attempts.push(`fetch ${String(input)}`);
    throw new Error("offline");
  });
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(() => {
    attempts.push("socket connect");
    throw new Error("offline");
  });
  return attempts;
}

describe("NFR-2: offline-first", () => {
  it("NFR-2: brief, search, get, write, flag, claim and handoff work with fetch and outgoing sockets failing", async () => {
    const { db, dataDir, configPath } = initNode("offline");
    // A configured peer that cannot be reached must not get in the way of local reads and writes.
    db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES ('peer-b', 'node-b', 'http://127.0.0.1:9', 'home', 'hash', ?)").run(new Date().toISOString());
    const attempts = goOffline();
    // The block itself is real.
    await expect(fetch("http://127.0.0.1:9")).rejects.toThrow("offline");
    expect(() => net.connect(9, "127.0.0.1")).toThrow("offline");
    attempts.length = 0;

    const ctx = contextFor(db, dataDir, configPath);
    const written = await call(ctx, "context_write", note("Offline note", "The sample-app quokka cache is local."));
    expect(written.status).toBe("active");

    const found = await call(ctx, "context_search", { scope: "sample-app", query: "quokka" });
    expect(JSON.stringify(found)).toContain(written.id);

    const got = await call(ctx, "context_get", { ids: [written.ref] });
    expect(JSON.stringify(got)).toContain("quokka cache is local");

    const claim = await call(ctx, "context_claim", { scope: "sample-app", action: "claim", title: "Tidy the cache", request_id: newId() });
    expect(JSON.stringify(claim)).toContain("Tidy the cache");
    expect(JSON.stringify(await call(ctx, "context_claim", { scope: "sample-app", action: "list" }))).toContain("Tidy the cache");

    await call(ctx, "context_handoff", { scope: "sample-app", action: "write", done: "Wrote the offline note.", request_id: newId() });
    const latest = await call(ctx, "context_handoff", { scope: "sample-app", action: "latest" });
    expect(JSON.stringify(latest)).toContain("Wrote the offline note.");

    const brief = await call(ctx, "context_brief", { scope: "sample-app" });
    expect(JSON.stringify(brief)).toContain("Tidy the cache");

    const flagged = await call(ctx, "context_flag", { ref: written.ref, problem: "stale", reason: "Checked offline.", request_id: newId() });
    expect(flagged).toMatchObject({ status: "flagged", flags: 1 });

    expect(attempts).toEqual([]);
  });
});

async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("NFR-7: portability", () => {
  it("NFR-7: a copied data directory and config file keep entries, search and access after ctxd node adopt", async () => {
    const old = initNode("old");
    // `ctxd node adopt` probes mcp.listen; keep the probe away from a real server on the default port.
    const config = parse(readFileSync(old.configPath, "utf8")) as Record<string, unknown>;
    writeFileSync(old.configPath, stringify({ ...config, mcp: { listen: `127.0.0.1:${await unusedPort()}` } }));

    // An agent whose pool may write sample-app and has no grant on private-a.
    const { node_id: nodeId } = old.db.prepare("SELECT node_id FROM nodes").get() as { node_id: string };
    const scopeId = (name: string) => (old.db.prepare("SELECT scope_id FROM scopes WHERE name = ?").get(name) as { scope_id: string }).scope_id;
    addScope(old.db, "private-a");
    const agentId = newId();
    const token = newToken();
    const now = new Date().toISOString();
    old.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'codex@laptop', 'openai', ?, ?, ?)").run(agentId, nodeId, newToken().hash, now);
    old.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now);
    old.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentId}`);
    old.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(scopeId("sample-app"));
    old.db.prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, '[\"pool-dev\"]', ?, ?)").run(token.hash, agentId, nodeId, now);

    const oldCtx = contextFor(old.db, old.dataDir, old.configPath);
    const portable = await call(oldCtx, "context_write", note("Portable note", "The wombat index travels with the data."));
    const secret = await call(oldCtx, "context_write", note("Private note", "The wombat ledger stays private.", "private-a"));
    const maxSeq = (db: Database.Database) => (db.prepare("SELECT MAX(origin_seq) AS n FROM events WHERE origin_node = ?").get(nodeId) as { n: number }).n;
    const seqBefore = maxSeq(old.db);
    const publicKeys = (db: Database.Database) => db.prepare("SELECT DISTINCT public_key FROM events WHERE public_key IS NOT NULL").all();
    const keysBefore = publicKeys(old.db);
    expect(keysBefore).toHaveLength(1);
    old.db.close();

    // Copy the data directory and config file, then take the originals away so nothing can read them.
    const root = tempDir("new");
    const dataDir = join(root, "data");
    const configPath = join(root, "config.toml");
    cpSync(old.dataDir, dataDir, { recursive: true });
    cpSync(old.configPath, configPath);
    renameSync(old.dataDir, `${old.dataDir}.gone`);
    renameSync(old.configPath, `${old.configPath}.gone`);

    // The documented rename step (LLD Operations, migration step 3; hub migration runbook section 4).
    expect(await runNode(["adopt", "node-b", "--config", configPath, "--data-dir", dataDir])).toBe(0);
    expect(existsSync(old.dataDir)).toBe(false);

    const db = open(dataDir);
    // The name is new. The node id is not: LLD Operations step 3 requires `adopt` to preserve it.
    expect(db.prepare("SELECT node_id, name FROM nodes").all()).toEqual([{ node_id: nodeId, name: "node-b" }]);
    expect(loadConfig(configPath).node.name).toBe("node-b");

    const human = contextFor(db, dataDir, configPath);
    expect(JSON.stringify(await call(human, "context_get", { ids: [portable.ref, secret.ref] }))).toContain("wombat ledger stays private");

    const agent = contextFor(db, dataDir, configPath, token.raw);
    expect(agent.assumedPools).toEqual(["pool-dev"]);
    const found = JSON.stringify(await call(agent, "context_search", { scope: "*", query: "wombat" }));
    expect(found).toContain(portable.id);
    expect(found).not.toContain(secret.id);
    expect(await call(agent, "context_search", { scope: "private-a", query: "wombat" })).toMatchObject({ results: [] });
    const got = JSON.stringify(await call(agent, "context_get", { ids: [portable.ref, secret.ref] }));
    expect(got).toContain("wombat index travels");
    expect(got).not.toContain("wombat ledger");

    // The moved node goes on writing with the same signing key and never reissues a sequence number.
    const after = await call(agent, "context_write", note("After the move", "Written on the new machine."));
    expect(after.status).toBe("active");
    expect(maxSeq(db)).toBeGreaterThan(seqBefore);
    expect(publicKeys(db)).toEqual(keysBefore);
  });

  it("NFR-7: ctxd node adopt refuses a name held by an active peer, leaving the copy unchanged", async () => {
    const { db, dataDir, configPath } = initNode("collision");
    const config = parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    writeFileSync(configPath, stringify({ ...config, mcp: { listen: `127.0.0.1:${await unusedPort()}` } }));
    db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES ('peer-c', 'node-c', 'http://127.0.0.1:9', 'home', 'hash', ?)").run(new Date().toISOString());
    db.close();
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await runNode(["adopt", "node-c", "--config", configPath, "--data-dir", dataDir])).toBe(1);
    expect(open(dataDir).prepare("SELECT name FROM nodes").get()).toEqual({ name: "node-a" });
    expect(loadConfig(configPath).node.name).toBe("node-a");
  });
});

/** Every event, entry, relation and index row, plus the other rows a write materializes. */
function snapshot(db: Database.Database): Record<string, unknown[]> {
  const tables = ["events", "entries", "relations", "entries_fts_data", "entries_fts_idx", "entries_fts_docsize", "flags", "leases", "claim_overlaps", "signals"];
  return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM ${t}`).all()]));
}

/** A temporary trigger that fails the statement after it has written its row. */
function failOn(db: Database.Database, event: string, when = "1"): () => void {
  db.exec(`CREATE TEMP TRIGGER nfr10_fault AFTER ${event} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'nfr10 injected'); END`);
  return () => db.exec("DROP TRIGGER nfr10_fault");
}

/**
 * SQLite refuses triggers on the search index (a virtual table and its shadow tables), so fail it
 * from the statement instead: run the real index statement, then throw.
 */
function failSearchIndex(db: Database.Database, sqlStart: string): () => void {
  const prepare = db.prepare.bind(db);
  let hits = 0;
  const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    if (!sql.startsWith(sqlStart)) return statement;
    return {
      run: (...args: unknown[]) => {
        statement.run(...args);
        hits++;
        throw new Error("nfr10 injected");
      },
    };
  }) as never);
  return () => {
    spy.mockRestore();
    expect(hits).toBeGreaterThan(0);
  };
}

interface Seeded {
  ctx: RequestContext;
  noteRef: string;
  noteId: string;
  noteRev: string;
  decisionRef: string;
}

interface Fault {
  name: string;
  inject: (db: Database.Database) => () => void;
  tool: string;
  input: (s: Seeded) => Record<string, unknown>;
}

const create = () => note("Faulted note", "A platypus that must not be stored.");
const createLinked = (s: Seeded) => ({
  ...create(),
  links: [
    { type: "relates_to", ref: s.noteRef },
    { type: "relates_to", ref: s.decisionRef },
  ],
});
const update = (s: Seeded) => ({ ...note("Seed note", "A platypus replaces the body."), id: s.noteId, expected_rev: s.noteRev });
const supersede = (s: Seeded) => ({ scope: "sample-app", kind: "decision", title: "New decision", body: "A platypus decision.", supersedes: s.decisionRef, request_id: newId() });

const FAULTS: Fault[] = [
  { name: "create, after the entry insert", inject: (db) => failOn(db, "INSERT ON entries"), tool: "context_write", input: create },
  { name: "create, after the search index insert", inject: (db) => failSearchIndex(db, "INSERT INTO entries_fts(rowid"), tool: "context_write", input: create },
  { name: "create with links, after the first relation", inject: (db) => failOn(db, "INSERT ON relations"), tool: "context_write", input: createLinked },
  { name: "create with links, after the last relation", inject: (db) => failOn(db, "INSERT ON relations", "(SELECT COUNT(*) FROM relations) = 2"), tool: "context_write", input: createLinked },
  { name: "update, after the entry update", inject: (db) => failOn(db, "UPDATE ON entries"), tool: "context_write", input: update },
  { name: "update, after the old index row is removed", inject: (db) => failSearchIndex(db, "INSERT INTO entries_fts(entries_fts"), tool: "context_write", input: update },
  { name: "update, after the new index row is added", inject: (db) => failSearchIndex(db, "INSERT INTO entries_fts(rowid"), tool: "context_write", input: update },
  { name: "supersede, after the old entry's status change", inject: (db) => failOn(db, "UPDATE OF status ON entries", "NEW.status = 'superseded'"), tool: "context_write", input: supersede },
  { name: "handoff, after the search index insert", inject: (db) => failSearchIndex(db, "INSERT INTO entries_fts(rowid"), tool: "context_handoff", input: () => ({ scope: "sample-app", action: "write", done: "A platypus handoff.", request_id: newId() }) },
  { name: "flag, after the flag insert", inject: (db) => failOn(db, "INSERT ON flags"), tool: "context_flag", input: (s) => ({ ref: s.noteRef, problem: "stale", reason: "Injected.", request_id: newId() }) },
  { name: "flag, after the entry update", inject: (db) => failOn(db, "UPDATE ON entries"), tool: "context_flag", input: (s) => ({ ref: s.noteRef, problem: "stale", reason: "Injected.", request_id: newId() }) },
  { name: "claim of a new task, after the lease insert", inject: (db) => failOn(db, "INSERT ON leases"), tool: "context_claim", input: () => ({ scope: "sample-app", action: "claim", title: "Platypus task", request_id: newId() }) },
];

describe("NFR-10: no partial state", () => {
  it.each(FAULTS)("NFR-10: a failed write leaves no event, entry or index row ($name)", async ({ inject, tool, input }) => {
    const { db, dataDir, configPath } = initNode("atomic");
    const ctx = contextFor(db, dataDir, configPath);
    const seedNote = await call(ctx, "context_write", note("Seed note", "An echidna body."));
    const seedDecision = await call(ctx, "context_write", { scope: "sample-app", kind: "decision", title: "Old decision", body: "An echidna decision.", request_id: newId() });
    const request = input({ ctx, noteRef: seedNote.ref, noteId: seedNote.id, noteRev: seedNote.rev, decisionRef: seedDecision.ref });
    const before = snapshot(db);

    const restore = inject(db);
    await expect(call(ctx, tool, request)).rejects.toThrow("nfr10 injected");
    restore();

    expect(db.inTransaction).toBe(false);
    expect(snapshot(db)).toEqual(before);
    db.exec("INSERT INTO entries_fts(entries_fts, rank) VALUES ('integrity-check', 1)");
    // The failure left nothing behind, so the same request, request_id included, now succeeds.
    await call(ctx, tool, request);
    expect(snapshot(db).events!.length).toBeGreaterThan(before.events!.length);
  });

  it("NFR-10: a hook state file is written to a temporary file and renamed over the target under its lock", async () => {
    const dir = tempDir("state");
    const path = join(dir, "codex-session.json");
    expect(await writeStateFileLocked(path, { turn: 1 })).toBe(true);
    renames.length = 0;

    expect(await writeStateFileLocked(path, { turn: 2 })).toBe(true);
    expect(renames).toEqual([{ from: `${path}.${process.pid}.tmp`, to: path, tmp: '{"turn":2}', target: '{"turn":1}', locked: true }]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ turn: 2 });
    expect(readdirSync(dir)).toEqual(["codex-session.json"]);
  });

  it("NFR-10: a hook state file is left unchanged while another holder has its lock", async () => {
    const path = join(tempDir("state-held"), "codex-session.json");
    await writeStateFileLocked(path, { turn: 1 });
    renames.length = 0;

    await withLock(path, async () => {
      expect(await writeStateFileLocked(path, { turn: 2 })).toBe(false);
    });
    expect(renames).toEqual([]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ turn: 1 });
  });

  it("NFR-10: a failed rename keeps the old hook state file, reports the error and frees the lock", async () => {
    const path = join(tempDir("state-fail"), "codex-session.json");
    await writeStateFileLocked(path, { turn: 1 });

    fsFault.failRename = true;
    await expect(writeStateFileLocked(path, { turn: 2 })).rejects.toThrow("nfr10 injected rename failure");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ turn: 1 });
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it("NFR-10: the session persona file is replaced through a temporary file and a rename", () => {
    const dataDir = tempDir("persona");
    const path = sessionPersonaPath(dataDir, "codex:session-1");
    recordSessionPersona(dataDir, "codex:session-1", ["pool-dev"]);
    renames.length = 0;

    recordSessionPersona(dataDir, "codex:session-1", ["pool-ops"]);
    expect(renames).toMatchObject([{ from: `${path}.${process.pid}.tmp`, to: path, tmp: '{"assumedPools":["pool-ops"]}', target: '{"assumedPools":["pool-dev"]}' }]);
  });

  // Known gap: recordSessionPersona does not take the session lock that NFR-10 requires. `it.fails`
  // passes only while that is so; once the write is locked it goes red, and becomes a plain `it`.
  it.fails("NFR-10: the session persona file is written under the session lock (known gap)", () => {
    const dataDir = tempDir("persona-lock");
    recordSessionPersona(dataDir, "codex:session-1", ["pool-dev"]);
    expect(renames.map((r) => r.locked)).toEqual([true]);
  });
});
