import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse, stringify } from "smol-toml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";

/**
 * FF-AC-2 (PRD-feature-flags-v4): when `sync` is switched back on after a period off, the node
 * converges with its peers with no event lost. Two real `ctxd` processes, as in sync.test.ts:
 * node A's `sync` flag is switched off with `ctxd features set sync off` (the user-facing switch,
 * written into its config), both nodes write while it is off, then it is switched back on, A's
 * server restarts, and both nodes sync both ways. The test asserts identical events and
 * materialized entries on both nodes and that every event written while the flag was off arrived.
 * Ports are picked free at run time, so this file can run beside sync.test.ts and beside another
 * full suite on the same host (#335).
 */

const REPO_ROOT = join(import.meta.dirname, "..", "..");
// The CLI and both servers run through tsx directly, as sync.test.ts does (#328): no npx layer, so
// a signal reaches tsx itself, which relays it to the server it started (#335).
const TSX = join(REPO_ROOT, "node_modules", ".bin", "tsx");
const CLI = join(REPO_ROOT, "src", "cli", "index.ts");
// Each CLI call is a fresh tsx process with its own cap; a step's budget is the sum of its calls' caps.
const SPAWN_TIMEOUT_MS = 15_000;
const SERVER_START_MS = 15_000;
const SERVER_STOP_MS = 10_000;
const budgetFor = (spawns: number, extraMs = 0): number => spawns * SPAWN_TIMEOUT_MS + extraMs;
// Same file-backed test keychain as sync.test.ts: never the developer's real Keychain.
const KEYCHAIN_ENV = {
  CTXD_TEST_KEYCHAIN_DIR: mkdtempSync(join(tmpdir(), "ctxd-sync-reenable-keychain-")),
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(join(REPO_ROOT, "test", "fixtures", "test-keychain.mjs")).href}`.trim(),
};
// The flag must come from each node's own config, so clear any ambient override.
const BASE_ENV = { CTXD_BYPASS: "", CTXD_FEATURE_SYNC: "", CTXD_FEATURE_SYNC_SERVE: "", ...KEYCHAIN_ENV };

interface Node {
  name: string;
  configPath: string;
  dataDir: string;
  syncUrl: string;
}

function run(args: string[]): { stdout: string; stderr: string; status: number } {
  const result = spawnSync(TSX, [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT_MS,
    env: { ...process.env, ...BASE_ENV },
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? -1 };
}

function on(node: Node, args: string[]): { stdout: string; stderr: string; status: number } {
  return run([...args, "--config", node.configPath, "--data-dir", node.dataDir]);
}

function initNode(name: string, mcpPort: number, syncPort: number): Node {
  const scratch = mkdtempSync(join(tmpdir(), `ctxd-sync-reenable-${name}-`));
  const configPath = join(scratch, "config", "ctxd.toml");
  const dataDir = join(scratch, "data");
  const init = run(["init", "--config", configPath, "--data-dir", dataDir, "--name", name, "--role", "home"]);
  expect(init.status, init.stderr).toBe(0);
  const config = parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  (config.mcp as Record<string, unknown>).listen = `127.0.0.1:${mcpPort}`;
  (config.sync as Record<string, unknown>).listen = `127.0.0.1:${syncPort}`;
  // No interval pull during the test: every pull is an explicit `ctxd sync`, so each step is deterministic.
  (config.sync as Record<string, unknown>).interval_seconds = 3600;
  writeFileSync(configPath, stringify(config));
  return { name, configPath, dataDir, syncUrl: `http://127.0.0.1:${syncPort}` };
}

function identity(node: Node): { nodeId: string; publicKey: string } {
  const result = on(node, ["node", "identity"]);
  expect(result.status, result.stderr).toBe(0);
  const nodeId = /^node id:\s+(\S+)$/m.exec(result.stdout)?.[1];
  const publicKey = /^public key:\s+(\S+)$/m.exec(result.stdout)?.[1];
  if (!nodeId || !publicKey) throw new Error(`could not parse identity from: ${result.stdout}`);
  return { nodeId, publicKey };
}

function addPeer(node: Node, peer: Node, id?: { nodeId: string; publicKey: string }, token?: string): void {
  const args = ["node", "add-peer", peer.name, peer.syncUrl, "--role", "home"];
  if (id) args.push("--node-id", id.nodeId, "--public-key", id.publicKey);
  if (token) args.push("--token", token);
  const result = on(node, args);
  expect(result.status, result.stderr).toBe(0);
}

function generatedTokenFor(node: Node, peerName: string): string {
  return readFileSync(join(node.configPath, "..", "tokens", `peer-${peerName}.token`), "utf8");
}

function remember(node: Node, text: string): void {
  const result = on(node, ["remember", text, "--scope", "_me"]);
  expect(result.status, result.stderr).toBe(0);
}

function setSync(node: Node, state: "on" | "off"): void {
  const result = run(["features", "set", "sync", state, "--config", node.configPath]);
  expect(result.status, result.stderr).toBe(0);
}

function syncFrom(node: Node, peer: Node): { stdout: string; stderr: string; status: number } {
  return on(node, ["sync", "--peer", peer.name]);
}

function withDb<T>(node: Node, fn: (db: Database.Database) => T): T {
  const db = new Database(join(node.dataDir, "ctxd.db"), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function eventIds(node: Node): string[] {
  return withDb(node, (db) => (db.prepare("SELECT event_id FROM events ORDER BY event_id").all() as { event_id: string }[]).map((r) => r.event_id));
}

/** The replicated fields of every event, for an exact cross-node comparison. */
function events(node: Node): unknown[] {
  return withDb(node, (db) =>
    db.prepare("SELECT event_id, origin_node, origin_seq, hlc, scope_id, entry_id, op, part, rev, payload, payload_hash, signature FROM events ORDER BY event_id").all(),
  );
}

/** Materialized entries, every column. */
function entries(node: Node): unknown[] {
  return withDb(node, (db) => db.prepare("SELECT * FROM entries ORDER BY entry_id").all());
}

async function listenerUp(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/v1/pull`, { method: "POST", body: "{}" });
    return true;
  } catch {
    return false;
  }
}

async function waitForListener(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await listenerUp(port)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`sync listener on ${port} did not come up in time`);
}

/** `count` distinct free loopback ports, all held open together so none repeats, then released. */
async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, () => new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve(server));
    })),
  );
  const ports = servers.map((server) => (server.address() as { port: number }).port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

interface Server {
  proc: ChildProcess;
  output: () => string;
}

/** Every server this file started; afterAll stops any still running, whatever step failed. */
const started = new Set<ChildProcess>();

/**
 * Force-stops a server: the node process tsx started (found by parent pid), then tsx itself. The
 * server stays in the runner's process group, so a Ctrl-C or a CI job kill still reaches it.
 */
function killTree(proc: ChildProcess): void {
  const children = spawnSync("pgrep", ["-P", String(proc.pid)], { encoding: "utf8" }).stdout ?? "";
  for (const pid of children.split("\n").filter(Boolean)) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  proc.kill("SIGKILL");
}

/** Starts `ctxd server` and resolves once it prints its MCP listening line. */
async function startServer(node: Node): Promise<Server> {
  const proc = spawn(TSX, [CLI, "server", "--config", node.configPath, "--data-dir", node.dataDir], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...BASE_ENV },
  });
  started.add(proc);
  let output = "";
  proc.stdout?.on("data", (d: Buffer) => (output += d.toString()));
  proc.stderr?.on("data", (d: Buffer) => (output += d.toString()));
  const deadline = Date.now() + SERVER_START_MS;
  while (!output.includes("ctxd server listening on")) {
    if (Date.now() > deadline || proc.exitCode !== null) {
      await stopServer({ proc, output: () => output });
      throw new Error(`${node.name}'s server did not start:\n${output}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { proc, output: () => output };
}

/** SIGTERM (tsx relays it to the server, which frees its ports), then SIGKILL if it has not exited in time; resolves once it is gone. */
async function stopServer(server: Server | undefined): Promise<void> {
  if (!server) return;
  const { proc } = server;
  if (proc.exitCode === null && proc.signalCode === null) {
    const exited = new Promise((resolve) => proc.once("exit", resolve));
    proc.kill("SIGTERM");
    const timedOut = await Promise.race([exited.then(() => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), SERVER_STOP_MS))]);
    if (timedOut) {
      killTree(proc);
      await exited;
    }
  }
  started.delete(proc);
}

describe("FF-AC-2: switching sync back on converges with no event lost", () => {
  let a: Node;
  let b: Node;
  let serverA: Server | undefined;
  let serverB: Server | undefined;
  let aSyncPort: number;
  let bSyncPort: number;

  beforeAll(async () => {
    const [aMcpPort, aSync, bMcpPort, bSync] = (await freePorts(4)) as [number, number, number, number];
    aSyncPort = aSync;
    bSyncPort = bSync;
    a = initNode("reenable-node-a", aMcpPort, aSyncPort);
    b = initNode("reenable-node-b", bMcpPort, bSyncPort);
    // The three-call key-bound bootstrap from sync.test.ts.
    const idA = identity(a);
    const idB = identity(b);
    addPeer(a, b, idB);
    addPeer(b, a, idA, generatedTokenFor(a, b.name));
    addPeer(a, b, undefined, generatedTokenFor(b, a.name));
    setSync(a, "on");
    setSync(b, "on");
    [serverA, serverB] = await Promise.all([startServer(a), startServer(b)]);
    await Promise.all([waitForListener(aSyncPort), waitForListener(bSyncPort)]);
  }, budgetFor(9, SERVER_START_MS + 10_000)); // two inits, two identities, three add-peers, two flag sets, then both servers

  afterAll(async () => {
    await Promise.all([...started].map((proc) => stopServer({ proc, output: () => "" })));
  }, 2 * SERVER_STOP_MS + 5_000);

  it("FF-AC-2: A converges with B after sync is switched off, both nodes write, and it is switched back on", async () => {
    // Baseline: both nodes in sync before the flag goes off.
    remember(a, "reenable: written on A before sync went off");
    remember(b, "reenable: written on B before sync went off");
    expect(syncFrom(b, a).status).toBe(0);
    expect(syncFrom(a, b).status).toBe(0);
    expect(eventIds(a)).toEqual(eventIds(b));
    const before = new Set(eventIds(a));

    // Switch sync off on A and restart its server: it no longer serves peers.
    setSync(a, "off");
    await stopServer(serverA);
    serverA = await startServer(a);
    expect(serverA.output()).not.toContain("sync listener");
    expect(await listenerUp(aSyncPort)).toBe(false);

    // Both nodes write while it is off; B cannot reach A.
    for (let i = 1; i <= 2; i++) {
      remember(a, `reenable: written on A while sync was off (${i})`);
      remember(b, `reenable: written on B while sync was off (${i})`);
    }
    expect(syncFrom(b, a).status).not.toBe(0);
    const offOnA = eventIds(a).filter((id) => !before.has(id));
    const offOnB = eventIds(b).filter((id) => !before.has(id));
    expect(offOnA.length).toBeGreaterThanOrEqual(2);
    expect(offOnB.length).toBeGreaterThanOrEqual(2);
    const onB = new Set(eventIds(b));
    const onA = new Set(eventIds(a));
    expect(offOnA.filter((id) => onB.has(id))).toEqual([]);
    expect(offOnB.filter((id) => onA.has(id))).toEqual([]);

    // Switch sync back on and restart A's server: its listener is back.
    setSync(a, "on");
    await stopServer(serverA);
    serverA = await startServer(a);
    await waitForListener(aSyncPort);

    // Sync both ways.
    const bPull = syncFrom(b, a);
    expect(bPull.status, bPull.stderr).toBe(0);
    const aPull = syncFrom(a, b);
    expect(aPull.status, aPull.stderr).toBe(0);

    // No event lost: every event either node wrote while A was off is on both nodes.
    expect(eventIds(b)).toEqual(expect.arrayContaining(offOnA));
    expect(eventIds(a)).toEqual(expect.arrayContaining(offOnB));

    // Converged: identical events and identical materialized state.
    expect(events(a)).toEqual(events(b));
    expect(entries(a)).toEqual(entries(b));
    for (let i = 1; i <= 2; i++) {
      for (const node of [a, b]) {
        const titles = withDb(node, (db) => (db.prepare("SELECT title FROM entries").all() as { title: string }[]).map((r) => r.title));
        expect(titles).toContain(`reenable: written on A while sync was off (${i})`);
        expect(titles).toContain(`reenable: written on B while sync was off (${i})`);
      }
    }

    // A second round in each direction finds nothing new.
    expect(syncFrom(b, a).stdout).toContain("0 applied");
    expect(syncFrom(a, b).stdout).toContain("0 applied");
  }, 300_000);
});
