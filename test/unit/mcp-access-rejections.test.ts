import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/hash.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { formatRef } from "../../src/model/refs.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import { startServer } from "../../src/server/mcp.js";
import type { SealedPoolStore } from "../../src/sealed/store.js";

/**
 * PA-AC-1 through the real loopback MCP listener: a get, search, brief or claim in a scope outside
 * the persona is refused and leaves exactly one metadata-only rejection row, whether the refusal
 * comes from the pre-dispatch check (a sealed store is configured) or from the handler (no sealed
 * store), and the error envelope is unchanged.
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

function now(): string {
  return new Date().toISOString();
}

/** Routes every scope to the main database and counts the calls, standing in for a SealedPoolStore with no sealed pools. */
function countingStore(db: Database.Database): { store: SealedPoolStore; calls: string[] } {
  const calls: string[] = [];
  const store = {
    forScope<T>(scopeId: string, request: (routed: Database.Database) => T): T {
      calls.push(scopeId);
      return request(db);
    },
  } as unknown as SealedPoolStore;
  return { store, calls };
}

async function fixture(sealed: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-mcp-rejections-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  dbs.push(db);
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, now());
  const notesScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesScopeId, now());
  const privateAScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'private-a', ?)").run(privateAScopeId, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const clientId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'codex', 'openai', ?, ?, ?)").run(clientId, nodeId, newId(), now());
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${clientId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(notesScopeId);
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-private', 'pool-private', ?)").run(now());
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-private', ?, 'write')").run(privateAScopeId);
  const token = newId();
  db.prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, ?, ?, ?)").run(
    sha256Hex(token),
    clientId,
    JSON.stringify(["pool-dev"]),
    nodeId,
    now(),
  );
  const created = writeEntry({ db, clock: new HlcClock(nodeId), nodeId, clientId: humanId }, {
    scope: "private-a",
    kind: "note",
    title: "Private plan",
    body: "Only pool-private reads this.",
    request_id: newId(),
  } as never) as { id: string };
  const counting = sealed ? countingStore(db) : null;
  const server = await startServer({ db, nodeId, listen: "127.0.0.1:0", sealedStore: counting?.store });
  mcpPort = server.port;
  closers.push(() => server.close());
  return { db, token, clientId, privateAScopeId, privateRef: formatRef("private-a", created.id), calls: counting?.calls ?? [] };
}

let rpcId = 0;
async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, connection: "close" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  return res.text();
}

function denials(db: Database.Database): Record<string, unknown>[] {
  return db.prepare("SELECT client_id, scope_id, entry_id, tool, code, detail FROM rejections").all() as Record<string, unknown>[];
}

const deniedCalls = (privateRef: string): [string, Record<string, unknown>, boolean][] => [
  // [tool, arguments, refusal is an error envelope (false: an empty result)]
  ["context_get", { ids: [privateRef] }, false],
  ["context_search", { scope: "private-a", query: "Private" }, false],
  ["context_brief", { scope: "private-a" }, true],
  ["context_claim", { scope: "private-a", action: "claim", title: "Secret task" }, true],
];

describe("MCP access denials are recorded as rejections (PA-AC-1)", () => {
  for (const sealed of [true, false]) {
    const mode = sealed ? "with a sealed store (pre-dispatch check)" : "without a sealed store (handler check)";

    it(`records exactly one rejection per denied get, search, brief and claim ${mode} (PA-AC-1)`, async () => {
      const f = await fixture(sealed);
      for (const [tool, args, isError] of deniedCalls(f.privateRef)) {
        f.db.exec("DELETE FROM rejections");
        const text = await callTool(f.token, tool, args);
        if (isError || sealed) expect(text, tool).toContain("SCOPE_FORBIDDEN");
        else expect(text, tool).not.toContain("SCOPE_FORBIDDEN");
        expect(denials(f.db), tool).toEqual([{ client_id: f.clientId, scope_id: f.privateAScopeId, entry_id: null, tool, code: "SCOPE_FORBIDDEN", detail: null }]);
        const rows = JSON.stringify(f.db.prepare("SELECT * FROM rejections").all());
        for (const leaked of ["Private plan", "Only pool-private", "Secret task", f.privateRef]) expect(rows, tool).not.toContain(leaked);
      }
      // The pre-dispatch refusal never reaches the routed store.
      expect(f.calls).toEqual([]);
    });

    it(`records nothing for permitted calls ${mode} (PA-AC-1)`, async () => {
      const f = await fixture(sealed);
      await callTool(f.token, "context_search", { scope: "notes", query: "anything" });
      await callTool(f.token, "context_brief", { scope: "notes" });
      await callTool(f.token, "context_claim", { scope: "notes", action: "list" });
      expect(denials(f.db)).toEqual([]);
      if (sealed) expect(f.calls.length).toBe(3);
    });
  }
});
