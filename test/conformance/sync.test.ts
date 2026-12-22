import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse, stringify } from "smol-toml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";

/**
 * Two real `ctxd` processes converging over a real HTTP sync listener (Spec v8 7.1), the M3
 * exit criterion's minimal case: node A writes locally, node B pulls from A's listener and ends
 * up with the same entry. `CTXD_BYPASS` is cleared for the same reason test/conformance/hooks.test.ts
 * clears it: this sandbox's ambient shell may set it, which has nothing to do with sync but would
 * otherwise make `ctxd server`'s own hook-adjacent paths behave unexpectedly under test.
 */

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const MCP_PORT = 18411;
const SYNC_PORT = 18412;
// The CLI runs through tsx directly, as test/conformance/hooks.test.ts does: no npx layer to start
// on every call, and a SIGTERM reaches tsx itself, which relays it to the server so its port is freed.
const TSX = join(REPO_ROOT, "node_modules", ".bin", "tsx");
const CLI = join(REPO_ROOT, "src", "cli", "index.ts");
// Each CLI call is a fresh tsx process with its own cap. A test's budget is the sum of its calls'
// caps, so a slow start under a full parallel run is not cut off by vitest's 5 s default first.
const SPAWN_TIMEOUT_MS = 15_000;
const LISTENER_TIMEOUT_MS = 10_000;
const budgetFor = (spawns: number, extraMs = 0): number => spawns * SPAWN_TIMEOUT_MS + extraMs;
// Outgoing peer tokens live in the keychain; real subprocesses cannot take an injected fake, so they
// use a file-backed test keychain preloaded into each one, never the developer's real Keychain.
const KEYCHAIN_ENV = {
  CTXD_TEST_KEYCHAIN_DIR: mkdtempSync(join(tmpdir(), "ctxd-sync-keychain-")),
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(join(REPO_ROOT, "test", "fixtures", "test-keychain.mjs")).href}`.trim(),
};

interface Node {
  name: string;
  configPath: string;
  dataDir: string;
  syncUrl: string;
}

function run(args: string[], env: Record<string, string> = {}): { stdout: string; stderr: string; status: number } {
  const result = spawnSync(TSX, [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT_MS,
    env: { ...process.env, CTXD_BYPASS: "", ...KEYCHAIN_ENV, ...env },
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? -1 };
}

function initNode(name: string, mcpPort: number, syncPort: number): Node {
  const scratch = mkdtempSync(join(tmpdir(), `ctxd-sync-${name}-`));
  const configPath = join(scratch, "config", "ctxd.toml");
  const dataDir = join(scratch, "data");
  const init = run(["init", "--config", configPath, "--data-dir", dataDir, "--name", name, "--role", "home"]);
  expect(init.status, init.stderr).toBe(0);

  const config = parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  (config.mcp as Record<string, unknown>).listen = `127.0.0.1:${mcpPort}`;
  (config.sync as Record<string, unknown>).listen = `127.0.0.1:${syncPort}`;
  writeFileSync(configPath, stringify(config));

  return { name, configPath, dataDir, syncUrl: `http://127.0.0.1:${syncPort}` };
}

interface Identity { nodeId: string; publicKey: string }

/** What `ctxd node identity` prints for pairing (#69). */
function identity(node: Node): Identity {
  const result = run(["node", "identity", "--config", node.configPath, "--data-dir", node.dataDir]);
  expect(result.status, result.stderr).toBe(0);
  const nodeId = /^node id:\s+(\S+)$/m.exec(result.stdout)?.[1];
  const publicKey = /^public key:\s+(\S+)$/m.exec(result.stdout)?.[1];
  if (!nodeId || !publicKey) throw new Error(`could not parse identity from: ${result.stdout}`);
  return { nodeId, publicKey };
}

function addPeer(node: Node, peerName: string, peerUrl: string, peer: Identity | undefined, token?: string): { stdout: string; stderr: string; status: number } {
  const args = ["node", "add-peer", peerName, peerUrl, "--role", "home", "--config", node.configPath, "--data-dir", node.dataDir];
  if (peer) args.push("--node-id", peer.nodeId, "--public-key", peer.publicKey);
  if (token) args.push("--token", token);
  return run(args);
}

/** The raw token `ctxd node add-peer` just generated, read from the token file it printed. */
function generatedTokenFor(node: Node, peerName: string): string {
  return readFileSync(join(node.configPath, "..", "tokens", `peer-${peerName}.token`), "utf8");
}

function remember(node: Node, text: string): { ref: string } {
  const result = run(["remember", text, "--scope", "_me", "--config", node.configPath, "--data-dir", node.dataDir]);
  expect(result.status, result.stderr).toBe(0);
  const match = /ctxd remember: (\S+)/.exec(result.stdout);
  if (!match) throw new Error(`could not parse ref from: ${result.stdout}`);
  return { ref: match[1]! };
}

function entryByTitle(dataDir: string, title: string): { title: string; body: string } | undefined {
  const db = new Database(join(dataDir, "ctxd.db"), { readonly: true });
  try {
    return db.prepare("SELECT title, body FROM entries WHERE title = ?").get(title) as { title: string; body: string } | undefined;
  } finally {
    db.close();
  }
}

describe("sync: two real nodes converge over a real HTTP listener", () => {
  let a: Node;
  let b: Node;
  let serverA: ReturnType<typeof spawn> | undefined;
  let serverAOutput = "";
  let validTokenForA = "";

  beforeAll(async () => {
    a = initNode("sync-test-node-a", MCP_PORT, SYNC_PORT);
    b = initNode("sync-test-node-b", MCP_PORT + 10, SYNC_PORT + 10);

    // A generates the token B must present; B generates the token A must present and supplies
    // A's token as its own outgoing one; A's own peer record for B is updated with B's token
    // (the three-call bootstrap src/cli/node.ts documents).
    // Each side binds the other's node id and public key, the default since #69, so every event
    // B pulls from A must carry A's signature (a new node signs from ctxd init on).
    const idA = identity(a);
    const idB = identity(b);
    expect(addPeer(a, "sync-test-node-b", b.syncUrl, idB).status).toBe(0);
    const tokenForBToUseOnA = generatedTokenFor(a, "sync-test-node-b");
    expect(addPeer(b, "sync-test-node-a", a.syncUrl, idA, tokenForBToUseOnA).status).toBe(0);
    const tokenForAToUseOnB = generatedTokenFor(b, "sync-test-node-a");
    expect(addPeer(a, "sync-test-node-b", b.syncUrl, undefined, tokenForAToUseOnB).status).toBe(0);
    validTokenForA = tokenForBToUseOnA;

    // Only A's sync listener needs to run for this test: B pulls from A one-shot via the CLI.
    // CTXD_FEATURE_SYNC=1 is both the master switch and (sync.serve defaulting on) what turns
    // the listener on; there is no "serve but never pull" flag combination, by design (a server
    // with no peer to pull from just never has anything for its own interval loop to do).
    serverA = spawn(TSX, [CLI, "server", "--config", a.configPath, "--data-dir", a.dataDir], {
      cwd: REPO_ROOT,
      env: { ...process.env, CTXD_BYPASS: "", ...KEYCHAIN_ENV, CTXD_FEATURE_SYNC: "1" },
    });
    serverA.stdout?.on("data", (d: Buffer) => (serverAOutput += d.toString()));
    serverA.stderr?.on("data", (d: Buffer) => (serverAOutput += d.toString()));
    try {
      await waitForListener(SYNC_PORT, LISTENER_TIMEOUT_MS);
    } catch (err) {
      throw new Error(`${(err as Error).message}\nnode A's server output so far:\n${serverAOutput}`);
    }
  }, budgetFor(7, LISTENER_TIMEOUT_MS)); // two inits, two identities, three add-peers, then the listener

  afterAll(async () => {
    if (!serverA || serverA.exitCode !== null) return;
    const exited = new Promise((resolve) => serverA!.once("exit", resolve));
    serverA.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  });

  it("B pulls A's locally-written entry and ends up with the same content", () => {
    const text = "sync e2e: this line should reach node B";
    remember(a, text);

    const sync = run(["sync", "--peer", "sync-test-node-a", "--config", b.configPath, "--data-dir", b.dataDir]);
    expect(sync.status, sync.stderr).toBe(0);
    expect(sync.stdout).toContain("1 applied");

    const onB = entryByTitle(b.dataDir, text);
    expect(onB?.body).toBe(text);
  }, budgetFor(2));

  it("A's own doctor and status report real, non-guessed numbers after B's real pull (W3 exit criterion)", () => {
    const statusA = run(["status", "--config", a.configPath, "--data-dir", a.dataDir]);
    expect(statusA.status, statusA.stderr).toBe(0);
    expect(statusA.stdout).toContain("0 unsynced"); // B is fully caught up: a real served watermark, not "not tracked yet"

    // A has never itself pulled from B (only B pulled from A), so A's own "last sync age" for
    // peer B is "never synced" -- an honest real answer, not a guess, and distinct from the old
    // "not tracked yet" placeholder this check used to print unconditionally. B's own listener
    // is never started in this test (see beforeAll), so the peer-reachability check itself still
    // fails and doctor's overall exit code is non-zero for that unrelated, pre-existing reason.
    const doctorA = run(["doctor", "--config", a.configPath, "--data-dir", a.dataDir]);
    expect(doctorA.stdout).toContain("sync-test-node-b: unreachable (never synced)");
    expect(doctorA.stdout).not.toContain("not tracked yet");
  }, budgetFor(2));

  it("B's database holds only a keychain reference, never the raw token it presents to A (regression, RP-AC-13)", () => {
    const db = new Database(join(b.dataDir, "ctxd.db"), { readonly: true });
    try {
      const row = db.prepare("SELECT outgoing_token FROM peers WHERE name = 'sync-test-node-a'").get() as { outgoing_token: string };
      expect(row.outgoing_token).toMatch(/^keychain:/);
    } finally {
      db.close();
    }
    for (const file of [join(b.dataDir, "ctxd.db"), join(b.dataDir, "ctxd.db-wal")]) {
      if (existsSync(file)) expect(readFileSync(file).toString("latin1")).not.toContain(validTokenForA);
    }
  });

  it("a new pair is key-bound and signs: B stored A's entry with A's signature and its pinned key (#69, RP-AC-18)", () => {
    const db = new Database(join(b.dataDir, "ctxd.db"), { readonly: true });
    try {
      const peer = db.prepare("SELECT remote_node_id, remote_public_key FROM peers WHERE name = 'sync-test-node-a'").get() as { remote_node_id: string; remote_public_key: string };
      const idA = identity(a);
      expect(peer).toEqual({ remote_node_id: idA.nodeId, remote_public_key: idA.publicKey });
      const unsigned = db.prepare("SELECT COUNT(*) AS n FROM events WHERE origin_node = ? AND signature IS NULL").get(idA.nodeId) as { n: number };
      const signed = db.prepare("SELECT COUNT(*) AS n FROM events WHERE origin_node = ? AND signature IS NOT NULL AND public_key = ?").get(idA.nodeId, idA.publicKey) as { n: number };
      expect(unsigned.n).toBe(0);
      expect(signed.n).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  }, budgetFor(1));

  it("add-peer refuses a new peer without --node-id/--public-key unless --insecure-unbound is given (#69, RP-AC-17)", () => {
    const refused = addPeer(a, "sync-test-node-c", "http://127.0.0.1:1", undefined);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("--insecure-unbound");
    const unbound = run(["node", "add-peer", "sync-test-node-c", "http://127.0.0.1:1", "--role", "home", "--insecure-unbound", "--config", a.configPath, "--data-dir", a.dataDir]);
    expect(unbound.status, unbound.stderr).toBe(0);
    expect(unbound.stderr).toContain("not key-bound");
    expect(run(["node", "revoke", "sync-test-node-c", "--config", a.configPath, "--data-dir", a.dataDir]).status).toBe(0);
  }, budgetFor(3));

  it("a second sync with nothing new applies zero events", () => {
    const sync = run(["sync", "--peer", "sync-test-node-a", "--config", b.configPath, "--data-dir", b.dataDir]);
    expect(sync.status, sync.stderr).toBe(0);
    expect(sync.stdout).toContain("0 applied");
  }, budgetFor(1));

  it("rejects a pull with no bearer token", async () => {
    const res = await fetch(`http://127.0.0.1:${SYNC_PORT}/v1/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node: "nobody", vector: {}, limit: 10 }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects an authenticated pull with vector: null as a 400, not a 500 (regression)", async () => {
    const res = await fetch(`http://127.0.0.1:${SYNC_PORT}/v1/pull`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${validTokenForA}` },
      body: JSON.stringify({ node: "sync-test-node-b", vector: null, limit: 10 }),
    });
    expect(res.status).toBe(400);
  });
});

async function waitForListener(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/v1/pull`, { method: "POST", body: "{}" });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`sync listener on ${port} did not come up in time`);
}
