import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/hash.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { formatRef } from "../../src/model/refs.js";
import { TestKeyProvider } from "../../src/sealed/key-provider.js";
import { SealedPoolStore, type SealedDatabaseProvider } from "../../src/sealed/store.js";
import { startServer } from "../../src/server/mcp.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import { sealedProviders, type SealedProviderCase } from "./sealed-providers.js";

/**
 * PA-AC-7, the clauses software alone can prove: the sealed persona's first call asks for the pool
 * key once, and other personas never open the sealed file. The key provider is a fake, so the
 * Touch ID prompt stays a hardware check (#152).
 */

const closers: (() => Promise<void>)[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const now = () => new Date().toISOString();

class CountingKeys extends TestKeyProvider {
  gets = 0;
  override get(poolId: string): Buffer {
    this.gets++;
    return super.get(poolId);
  }
}

/** Counts every open of a sealed file, over either provider. */
function countingDatabases(inner: SealedDatabaseProvider) {
  return {
    opens: 0,
    open(path: string, key: Buffer, create: boolean): Database.Database {
      this.opens++;
      return inner.open(path, key, create);
    },
    rekey(db: Database.Database, newKey: Buffer): void {
      inner.rekey(db, newKey);
    },
  };
}

async function fixture(provider: SealedProviderCase) {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-sealed-proof-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, now());
  const insertClient = db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  const humanId = newId();
  insertClient.run(humanId, "human", "human", nodeId, newId(), now());
  const clientId = newId();
  insertClient.run(clientId, "codex", "openai", nodeId, newId(), now());

  // One client, two personas: the token decides which pools the session runs under.
  const tokens: Record<"sealed" | "other", string> = { sealed: newId(), other: newId() };
  for (const [persona, pool, scope] of [["sealed", "pool-private", "private-a"], ["other", "pool-dev", "notes"]] as const) {
    const scopeId = newId();
    db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(scopeId, scope, now());
    db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES (?, ?, ?)").run(pool, pool, now());
    db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(pool, scopeId);
    db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES (?, ?)").run(pool, `client:${clientId}`);
    db.prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, ?, ?, ?)").run(sha256Hex(tokens[persona]), clientId, JSON.stringify([pool]), nodeId, now());
  }
  const ctx = { db, clock: new HlcClock(nodeId), nodeId, clientId: humanId };
  const note = writeEntry(ctx, { scope: "private-a", kind: "note", title: "Private plan", body: "Only the sealed persona reads this.", request_id: newId() } as never) as { id: string };

  const keys = new CountingKeys();
  const databases = countingDatabases(provider.make());
  const store = new SealedPoolStore(db, dir, keys, databases, 60);
  const file = store.seal("pool-private", nodeId);
  db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = 'pool-private'").run(file);
  keys.gets = 0;
  databases.opens = 0;

  const server = await startServer({ db, nodeId, listen: "127.0.0.1:0", sealedStore: store });
  closers.push(async () => {
    await server.close();
    store.close();
    db.close();
  });

  let rpcId = 0;
  /** One tool call. A tool error is still a JSON-RPC result, so `isError` is returned for the caller to assert. */
  const call = async (persona: "sealed" | "other", name: string, args: object): Promise<{ text: string; isError: boolean }> => {
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tokens[persona]}`, connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await res.text();
    const json = text.startsWith("event:") ? JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))!.slice(5)) : JSON.parse(text);
    expect(json.result, text).toBeDefined();
    return { text: json.result.content[0].text as string, isError: json.result.isError === true };
  };
  /** A call that must succeed. */
  const ok = async (persona: "sealed" | "other", name: string, args: object): Promise<string> => {
    const result = await call(persona, name, args);
    expect(result.isError, `${name}: ${result.text}`).toBe(false);
    return result.text;
  };

  return { keys, databases, store, call, ok, noteRef: formatRef("private-a", note.id), noteId: note.id };
}

describe.each(sealedProviders)("sealed persona key requests (PA-AC-7), $name provider", (provider) => {
  it("asks for the pool key once, on the sealed persona's first call and not again (PA-AC-7)", async () => {
    const f = await fixture(provider);
    expect(f.keys.gets).toBe(0); // starting the server asks for nothing
    expect(f.databases.opens).toBe(0);

    expect(await f.ok("sealed", "context_search", { scope: "private-a", query: "private" })).toContain("Private plan");
    expect(f.keys.gets).toBe(1);
    expect(f.databases.opens).toBe(1);

    expect(await f.ok("sealed", "context_search", { scope: "private-a", query: "plan" })).toContain("Private plan");
    expect(await f.ok("sealed", "context_get", { ids: [f.noteRef] })).toContain("Only the sealed persona reads this.");
    await f.ok("sealed", "context_write", { scope: "private-a", kind: "note", title: "Later note", body: "Written while unlocked.", request_id: newId() });
    expect(await f.ok("sealed", "context_search", { scope: "private-a", query: "unlocked" })).toContain("Later note");
    expect(f.keys.gets).toBe(1);
    expect(f.databases.opens).toBe(1);
  });

  it("never asks for the key or opens the sealed file for another persona, before or after it is unlocked (PA-AC-7)", async () => {
    const f = await fixture(provider);
    const attempts = async (): Promise<void> => {
      const responses = [
        await f.call("other", "context_search", { query: "private" }),
        await f.call("other", "context_search", { scope: "private-a", query: "private" }),
        await f.call("other", "context_get", { ids: [f.noteId] }),
        await f.call("other", "context_get", { ids: [f.noteRef] }),
        await f.call("other", "context_brief", { scope: "private-a" }),
        await f.call("other", "context_search", { scope: "notes", query: "private" }),
      ];
      for (const { text } of responses) expect(text).not.toContain("Private plan");
      const write = await f.call("other", "context_write", { scope: "private-a", kind: "note", title: "Intrusion", body: "Must be refused.", request_id: newId() });
      expect(write.isError, write.text).toBe(true);
      expect(write.text).toContain("SCOPE_FORBIDDEN");
    };

    await attempts();
    expect(f.keys.gets).toBe(0);
    expect(f.databases.opens).toBe(0);

    await f.ok("sealed", "context_search", { scope: "private-a", query: "private" });
    await attempts();
    expect(f.keys.gets).toBe(1);
    expect(f.databases.opens).toBe(1);

    // Read back as the sealed persona, after the counters: neither refused write left an entry.
    expect(await f.ok("sealed", "context_search", { scope: "private-a", query: "private" })).toContain("Private plan");
    expect(await f.ok("sealed", "context_search", { scope: "private-a", query: "refused" })).not.toContain("Intrusion");
  });
});
