import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/hash.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { startServer } from "../../src/server/mcp.js";
import type { SealedPoolStore } from "../../src/sealed/store.js";

/**
 * #272: the sealed-store pre-dispatch check in src/server/mcp.ts applies the same context_claim
 * thresholds as the handler (list at read, claim and release at propose), so a persona at each
 * level gets the same answer with and without a sealed store. A refusal still leaves exactly one
 * rejection row (PA-AC-1); a permitted call leaves none.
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

type Level = "none" | "read" | "propose" | "write";
const LEVELS: Level[] = ["none", "read", "propose", "write"];

async function fixture(sealed: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-mcp-claim-precheck-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  dbs.push(db);
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, now());
  const scopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(scopeId, now());
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(newId(), nodeId, newId(), now());
  const tokens = {} as Record<Level, string>;
  for (const level of LEVELS) {
    const clientId = newId();
    const pool = `pool-${level}`;
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, 'openai', ?, ?, ?)").run(clientId, `agent-${level}`, nodeId, newId(), now());
    db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES (?, ?, ?)").run(pool, pool, now());
    db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES (?, ?)").run(pool, `client:${clientId}`);
    if (level !== "none") db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, ?)").run(pool, scopeId, level);
    const token = newId();
    db.prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, ?, ?, ?)").run(
      sha256Hex(token),
      clientId,
      JSON.stringify([pool]),
      nodeId,
      now(),
    );
    tokens[level] = token;
  }
  const counting = sealed ? countingStore(db) : null;
  const server = await startServer({ db, nodeId, listen: "127.0.0.1:0", sealedStore: counting?.store });
  mcpPort = server.port;
  closers.push(() => server.close());
  return { db, tokens, calls: counting?.calls ?? [] };
}

let rpcId = 0;
async function callTool(token: string, args: Record<string, unknown>): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, connection: "close" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "context_claim", arguments: { scope: "sample-app", ...args } } }),
  });
  return res.text();
}

/** The tool result's inner JSON from a JSON or event-stream response body. */
function toolResult(text: string): Record<string, unknown> {
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  const message = JSON.parse(line ? line.slice("data: ".length) : text) as { result: { content: { text: string }[] } };
  return JSON.parse(message.result.content[0]!.text) as Record<string, unknown>;
}

function rejectionCount(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM rejections WHERE tool = 'context_claim'").get() as { n: number }).n;
}

describe("sealed-store pre-check uses the context_claim thresholds (#272, PA-AC-1)", () => {
  for (const sealed of [true, false]) {
    const mode = sealed ? "with a sealed store" : "without a sealed store";

    /** Runs one call, asserting refused (SCOPE_FORBIDDEN, one rejection, no routed call) or permitted. */
    async function expectCall(f: Awaited<ReturnType<typeof fixture>>, level: Level, args: Record<string, unknown>, permitted: boolean): Promise<string> {
      const label = `${level} ${String(args.action)}`;
      f.db.exec("DELETE FROM rejections");
      const routedBefore = f.calls.length;
      const text = await callTool(f.tokens[level], args);
      if (permitted) {
        expect(text, label).not.toContain("SCOPE_FORBIDDEN");
        expect(text, label).not.toContain('"isError":true');
        expect(rejectionCount(f.db), label).toBe(0);
        if (sealed) expect(f.calls.length, label).toBe(routedBefore + 1);
      } else {
        expect(text, label).toContain("SCOPE_FORBIDDEN");
        expect(rejectionCount(f.db), label).toBe(1);
        expect(f.calls.length, label).toBe(routedBefore);
      }
      return text;
    }

    it(`list needs read ${mode}`, async () => {
      const f = await fixture(sealed);
      for (const level of LEVELS) await expectCall(f, level, { action: "list" }, level !== "none");
    });

    it(`claim needs propose ${mode}`, async () => {
      const f = await fixture(sealed);
      for (const level of LEVELS) await expectCall(f, level, { action: "claim", title: `Task for ${level}` }, level === "propose" || level === "write");
    });

    it(`release needs propose ${mode}`, async () => {
      const f = await fixture(sealed);
      for (const level of ["propose", "write"] as const) {
        const claimed = toolResult(await expectCall(f, level, { action: "claim", title: `Release by ${level}` }, true));
        const taskId = (claimed.lease as { task_id: string }).task_id;
        if (level === "propose") await expectCall(f, "read", { action: "release", task_id: taskId }, false);
        await expectCall(f, level, { action: "release", task_id: taskId }, true);
      }
    });
  }
});
