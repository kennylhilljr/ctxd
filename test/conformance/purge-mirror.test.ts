import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse, stringify } from "smol-toml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";

/**
 * The M6 exit checks (#162) run against real `ctxd` processes: a purge that reaches a second node
 * through signed sync and survives `ctxd rebuild` on both (CH-AC-4, LLD Context hygiene 7.6.6,
 * LLD Replication 7.7), and mirror edits reconciled by a running `ctxd server` with the `mirror`
 * flag on (FS-AC-3, FS-AC-4, LLD Operations 12.1). Ports differ from every other test file so the
 * files can run in parallel. `CTXD_BYPASS` is cleared as in sync.test.ts.
 */

const REPO_ROOT = join(import.meta.dirname, "..", "..");
// No other test file uses 1847x to 1849x.
const A_MCP = 18471;
const A_SYNC = 18472;
const B_MCP = 18481;
const B_SYNC = 18482;
const M_MCP = 18491;
const M_SYNC = 18492;
// Outgoing peer tokens live in the keychain; subprocesses use the file-backed test keychain, never the real one.
const KEYCHAIN_ENV = {
  CTXD_TEST_KEYCHAIN_DIR: mkdtempSync(join(tmpdir(), "ctxd-purge-mirror-keychain-")),
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(join(REPO_ROOT, "test", "fixtures", "test-keychain.mjs")).href}`.trim(),
};

interface Node {
  name: string;
  configPath: string;
  dataDir: string;
  syncUrl: string;
  mcpPort: number;
}

function run(args: string[], env: Record<string, string> = {}): { stdout: string; stderr: string; status: number } {
  const result = spawnSync("npx", ["tsx", "src/cli/index.ts", ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, CTXD_BYPASS: "", ...KEYCHAIN_ENV, ...env },
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? -1 };
}

function on(node: Node, args: string[], env: Record<string, string> = {}): { stdout: string; stderr: string; status: number } {
  return run([...args, "--config", node.configPath, "--data-dir", node.dataDir], env);
}

function initNode(name: string, mcpPort: number, syncPort: number, edit: (config: Record<string, unknown>) => void = () => {}): Node {
  const scratch = mkdtempSync(join(tmpdir(), `ctxd-${name}-`));
  const configPath = join(scratch, "config", "ctxd.toml");
  const dataDir = join(scratch, "data");
  const init = run(["init", "--config", configPath, "--data-dir", dataDir, "--name", name, "--role", "home"]);
  expect(init.status, init.stderr).toBe(0);
  const config = parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  (config.mcp as Record<string, unknown>).listen = `127.0.0.1:${mcpPort}`;
  (config.sync as Record<string, unknown>).listen = `127.0.0.1:${syncPort}`;
  edit(config);
  writeFileSync(configPath, stringify(config));
  return { name, configPath, dataDir, syncUrl: `http://127.0.0.1:${syncPort}`, mcpPort };
}

function identity(node: Node): { nodeId: string; publicKey: string } {
  const result = on(node, ["node", "identity"]);
  expect(result.status, result.stderr).toBe(0);
  const nodeId = /^node id:\s+(\S+)$/m.exec(result.stdout)?.[1];
  const publicKey = /^public key:\s+(\S+)$/m.exec(result.stdout)?.[1];
  if (!nodeId || !publicKey) throw new Error(`could not parse identity from: ${result.stdout}`);
  return { nodeId, publicKey };
}

/** The key-bound three-call pairing sync.test.ts documents: each side pins the other's node id and key. */
function pair(a: Node, b: Node): void {
  const idA = identity(a);
  const idB = identity(b);
  const tokenFile = (node: Node, peer: string): string => readFileSync(join(node.configPath, "..", "tokens", `peer-${peer}.token`), "utf8");
  expect(on(a, ["node", "add-peer", b.name, b.syncUrl, "--role", "home", "--node-id", idB.nodeId, "--public-key", idB.publicKey]).status).toBe(0);
  expect(on(b, ["node", "add-peer", a.name, a.syncUrl, "--role", "home", "--node-id", idA.nodeId, "--public-key", idA.publicKey, "--token", tokenFile(a, b.name)]).status).toBe(0);
  expect(on(a, ["node", "add-peer", b.name, b.syncUrl, "--role", "home", "--token", tokenFile(b, a.name)]).status).toBe(0);
}

function remember(node: Node, text: string): string {
  const result = on(node, ["remember", text, "--scope", "_me"]);
  expect(result.status, result.stderr).toBe(0);
  const ref = /ctxd remember: (\S+)/.exec(result.stdout)?.[1];
  if (!ref) throw new Error(`could not parse ref from: ${result.stdout}`);
  return ref;
}

function withDb<T>(node: Node, read: (db: Database.Database) => T): T {
  const db = new Database(join(node.dataDir, "ctxd.db"), { readonly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

interface EntryRow { title: string; summary: string; body: string; tags: string; purged_at: string | null; content_rev: string; status: string }

function entry(node: Node, entryId: string): EntryRow | undefined {
  return withDb(node, (db) => db.prepare("SELECT title, summary, body, tags, purged_at, content_rev, status FROM entries WHERE entry_id = ?").get(entryId) as EntryRow | undefined);
}

function entryId(ref: string): string {
  return ref.slice(ref.lastIndexOf("/") + 1);
}

/** Starts `ctxd server` for `node`, resolving once `port` answers. */
async function startServer(node: Node, port: number, path: string, env: Record<string, string>): Promise<{ proc: ChildProcess; output: () => string }> {
  let output = "";
  const proc = spawn("npx", ["tsx", "src/cli/index.ts", "server", "--config", node.configPath, "--data-dir", node.dataDir], {
    cwd: REPO_ROOT,
    env: { ...process.env, CTXD_BYPASS: "", ...KEYCHAIN_ENV, ...env },
  });
  proc.stdout?.on("data", (d: Buffer) => (output += d.toString()));
  proc.stderr?.on("data", (d: Buffer) => (output += d.toString()));
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`${node.name}'s server exited with ${proc.exitCode}; output:\n${output}`);
    try {
      await fetch(`http://127.0.0.1:${port}${path}`, { method: path === "/healthz" ? "GET" : "POST", body: path === "/healthz" ? undefined : "{}" });
      return { proc, output: () => output };
    } catch {
      if (Date.now() > deadline) {
        proc.kill("SIGTERM");
        throw new Error(`${node.name}'s server did not listen on ${port}; output:\n${output}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function stopServer(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  proc.kill("SIGTERM");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

async function waitFor<T>(what: string, probe: () => T | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * One `context_search` call over the node's real MCP listener, as its human client. A fresh socket per
 * call (`agent: false`): a pooled keep-alive socket the server has just closed resets the next request.
 */
async function contextSearch(node: Node, query: string): Promise<string> {
  const token = readFileSync(join(node.configPath, "..", "tokens", "human.token"), "utf8").trim();
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "context_search", arguments: { scope: "_me", query } } });
  const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1", port: node.mcpPort, path: "/mcp", method: "POST", agent: false,
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
  expect(status, text).toBe(200);
  const data = /^data: (.*)$/m.exec(text)?.[1] ?? text;
  const message = JSON.parse(data) as { result?: { isError?: boolean; content: { type: string; text: string }[] }; error?: unknown };
  expect(message.error, text).toBeUndefined();
  expect(message.result?.isError ?? false, text).toBe(false);
  return message.result!.content.map((c) => c.text).join("\n");
}

describe("purge across two real servers, then rebuild on both (#162, CH-AC-4)", () => {
  let a: Node;
  let b: Node;
  let serverA: Awaited<ReturnType<typeof startServer>> | undefined;
  let serverB: Awaited<ReturnType<typeof startServer>> | undefined;
  const secretText = "purge e2e: zanzibarquokka travel itinerary";
  const keptText = "purge e2e: marmalade lighthouse keeps its place";
  let purgedRef = "";
  let keptRef = "";

  async function expectSearchMissesPurged(): Promise<void> {
    const kept = await contextSearch(b, "marmalade lighthouse");
    expect(kept).toContain(entryId(keptRef)); // search works on B, so the miss below is the purge
    const purged = await contextSearch(b, "zanzibarquokka");
    expect(purged).not.toContain(entryId(purgedRef));
    expect(purged).not.toContain("zanzibarquokka travel");
  }

  beforeAll(async () => {
    a = initNode("purge-test-node-a", A_MCP, A_SYNC);
    b = initNode("purge-test-node-b", B_MCP, B_SYNC);
    pair(a, b);
    serverA = await startServer(a, A_SYNC, "/v1/pull", { CTXD_FEATURE_SYNC: "1" });
    // B's server serves only MCP here (sync off), so context_search runs against B's live database.
    serverB = await startServer(b, B_MCP, "/healthz", {});
  }, 60_000);

  afterAll(async () => {
    await stopServer(serverA?.proc);
    await stopServer(serverB?.proc);
  });

  it("B pulls A's entry signed, then A's purge, and holds only the stub (CH-AC-4)", async () => {
    purgedRef = remember(a, secretText);
    keptRef = remember(a, keptText);
    const first = on(b, ["sync", "--peer", a.name]);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("2 applied");
    expect(entry(b, entryId(purgedRef))?.body).toBe(secretText);
    expect(await contextSearch(b, "zanzibarquokka")).toContain(entryId(purgedRef)); // indexed on B before the purge

    const holding = (): number => withDb(b, (db) => (db.prepare("SELECT COUNT(*) AS n FROM events WHERE payload LIKE ? OR prev LIKE ?").get(`%${secretText}%`, `%${secretText}%`) as { n: number }).n);
    expect(holding()).toBeGreaterThan(0);
    const idA = identity(a);
    const unsigned = withDb(b, (db) => (db.prepare("SELECT COUNT(*) AS n FROM events WHERE origin_node = ? AND signature IS NULL").get(idA.nodeId) as { n: number }).n);
    expect(unsigned).toBe(0);

    const purge = on(a, ["purge", purgedRef, "--reason", "test purge", "--yes"]);
    expect(purge.status, purge.stderr).toBe(0);

    const second = on(b, ["sync", "--peer", a.name]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("1 applied");
    for (const node of [a, b]) {
      const stub = entry(node, entryId(purgedRef));
      expect(stub).toMatchObject({ title: "[purged]", summary: "", body: "", tags: "[]" });
      expect(stub?.purged_at).not.toBeNull();
    }
    // The purge event itself arrived signed by A, and B's copy of A's create event now holds no content.
    const purgeEvent = withDb(b, (db) => db.prepare("SELECT signature, public_key FROM events WHERE entry_id = ? AND op = 'purge'").get(entryId(purgedRef)) as { signature: string | null; public_key: string | null });
    expect(purgeEvent).toEqual({ signature: expect.any(String), public_key: idA.publicKey });
    // The title and body text are gone from every stored event. The purge event's slug still carries
    // words of the title on main (filed separately), so this matches the text as written, not one word.
    expect(holding()).toBe(0);
  }, 60_000);

  it("context_search on B, which got the purge through sync, does not find the purged text (CH-AC-4)", async () => {
    await expectSearchMissesPurged();
  }, 60_000);

  it("ctxd rebuild on both nodes re-verifies every signature and keeps the stub (CH-AC-4)", () => {
    for (const node of [a, b]) {
      const rebuild = on(node, ["rebuild"]);
      expect(rebuild.status, `${node.name}: ${rebuild.stderr}`).toBe(0);
      expect(rebuild.stdout).toContain("rebuilt from the event log");
      const stub = entry(node, entryId(purgedRef));
      expect(stub).toMatchObject({ title: "[purged]", body: "" });
      expect(stub?.purged_at).not.toBeNull();
      expect(entry(node, entryId(keptRef))?.body).toBe(keptText);
      const show = on(node, ["show", purgedRef]);
      expect(show.status, show.stderr).toBe(0);
      expect(show.stdout).toContain("[purged]");
      expect(show.stdout).not.toContain("zanzibarquokka");
    }
  }, 60_000);

  it("after the rebuild, context_search on B still does not find the purged text (CH-AC-4)", async () => {
    await expectSearchMissesPurged();
  }, 60_000);
});

describe("mirror edits through a running server (#162, FS-AC-3, FS-AC-4)", () => {
  let m: Node;
  let mirrorDir = "";
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let ref = "";
  let humanClientId = "";

  function mirrorFile(): string | undefined {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : d.name.endsWith(".md") && !d.name.endsWith(".conflict.md") ? [join(dir, d.name)] : []));
    if (!existsSync(mirrorDir)) return undefined;
    return walk(mirrorDir).find((file) => readFileSync(file, "utf8").includes(entryId(ref)));
  }

  function conflictRow(): { file_rev: string | null; current_rev: string; reason: string } | undefined {
    return withDb(m, (db) => db.prepare("SELECT file_rev, current_rev, reason FROM mirror_conflicts WHERE entry_id = ?").get(entryId(ref)) as { file_rev: string | null; current_rev: string; reason: string } | undefined);
  }

  beforeAll(async () => {
    m = initNode("mirror-test-node", M_MCP, M_SYNC, (config) => {
      mirrorDir = join(mkdtempSync(join(tmpdir(), "ctxd-mirror-dir-")), "mirror");
      (config.mirror as Record<string, unknown>).dir = mirrorDir;
    });
    humanClientId = withDb(m, (db) => (db.prepare("SELECT client_id FROM clients WHERE name = 'human'").get() as { client_id: string }).client_id);
    ref = remember(m, "mirror e2e: original line");
    server = await startServer(m, M_MCP, "/healthz", { CTXD_FEATURE_MIRROR: "1" });
  }, 60_000);

  afterAll(async () => {
    await stopServer(server?.proc);
  });

  it("a stale-revision edit gets a .conflict.md copy and a mirror_conflicts row, and applies nothing; a fresh edit applies (FS-AC-4)", async () => {
    const file = await waitFor("the server to write the mirror file", mirrorFile);
    const original = readFileSync(file, "utf8");
    const rev1 = entry(m, entryId(ref))!.content_rev;
    expect(original).toContain(`rev: "${rev1}"`);

    // A fresh edit against the current revision applies through the server's reconcile loop.
    writeFileSync(file, original.replace(/\n\nmirror e2e: original line\n$/, "\n\nmirror e2e: fresh edit\n"));
    const rev2 = await waitFor("the fresh edit to apply", () => {
      const row = entry(m, entryId(ref));
      return row?.body === "mirror e2e: fresh edit" ? row.content_rev : undefined;
    });
    expect(rev2).not.toBe(rev1);
    await waitFor("the server to re-render the file at the new revision", () => readFileSync(file, "utf8").includes(`rev: "${rev2}"`));
    expect(conflictRow()).toBeUndefined();

    // The same file edited from the old copy is against a stale revision.
    writeFileSync(file, original.replace(/\n\nmirror e2e: original line\n$/, "\n\nmirror e2e: stale edit\n"));
    const conflictFile = file.replace(/\.md$/, ".conflict.md");
    await waitFor("the conflict copy", () => existsSync(conflictFile));
    const row = await waitFor("the mirror_conflicts review item", conflictRow);
    expect(row).toMatchObject({ file_rev: rev1, current_rev: rev2 });
    expect(readFileSync(conflictFile, "utf8")).toContain("mirror e2e: stale edit");
    expect(entry(m, entryId(ref))).toMatchObject({ body: "mirror e2e: fresh edit", content_rev: rev2 });
    const staleEvents = withDb(m, (db) => (db.prepare("SELECT COUNT(*) AS n FROM events WHERE entry_id = ? AND payload LIKE ?").get(entryId(ref), "%stale edit%") as { n: number }).n);
    expect(staleEvents).toBe(0);

    // A fresh edit made after the conflict, against the current revision, still applies.
    const current = await waitFor("the file at the current revision", () => {
      const text = readFileSync(file, "utf8");
      return text.includes(`rev: "${rev2}"`) && text.includes("mirror e2e: fresh edit") ? text : undefined;
    });
    writeFileSync(file, current.replace("mirror e2e: fresh edit", "mirror e2e: second fresh edit"));
    await waitFor("the second fresh edit to apply", () => entry(m, entryId(ref))?.body === "mirror e2e: second fresh edit");
  }, 90_000);

  it("a status edit in the mirror is recorded as a human-client event (FS-AC-3)", async () => {
    const file = await waitFor("the mirror file", mirrorFile);
    const current = await waitFor("the file at the current revision", () => {
      const text = readFileSync(file, "utf8");
      return text.includes("mirror e2e: second fresh edit") && text.includes(`rev: "${entry(m, entryId(ref))!.content_rev}"`) ? text : undefined;
    });
    expect(current).toContain('status: "active"');
    writeFileSync(file, current.replace('status: "active"', 'status: "archived"'));
    await waitFor("the status edit to apply", () => entry(m, entryId(ref))?.status === "archived");
    const event = withDb(m, (db) => db.prepare("SELECT client_id, payload FROM events WHERE entry_id = ? AND op = 'status' ORDER BY hlc DESC LIMIT 1").get(entryId(ref)) as { client_id: string; payload: string } | undefined);
    expect(event?.payload).toContain("archived");
    expect(event?.client_id).toBe(humanClientId);
  }, 60_000);
});
