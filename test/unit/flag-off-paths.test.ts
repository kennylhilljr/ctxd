import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type Database from "better-sqlite3";
import { stringify } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runBackupCommand } from "../../src/cli/backup.js";
import { setFlag } from "../../src/cli/features.js";
import { dispatchWithDb } from "../../src/cli/hook.js";
import { runPull } from "../../src/cli/inbox.js";
import { run as runPool } from "../../src/cli/pool.js";
import { run as runServer } from "../../src/cli/server.js";
import { runSourcesCardCommand } from "../../src/cli/sources-card.js";
import { configSchema, loadConfig } from "../../src/config/config.js";
import { FLAG_REGISTRY, resolveFlags } from "../../src/config/flags.js";
import { sha256Hex } from "../../src/core/hash.js";
import { encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { embedPendingEntries, ensureEmbedClient } from "../../src/embed/compute.js";
import { modelFiles } from "../../src/embed/model.js";
import { CLAUDE_CODE_ADAPTER, type CtxdHookEvent } from "../../src/hooks/adapters.js";
import "../../src/hooks/handlers.js"; // registers HOOK_HANDLERS for dispatchWithDb
import { sourcesFilePath } from "../../src/hooks/sourcesCard.js";
import { performSessionEnd } from "../../src/hooks/writeMoments.js";
import { FakeInboxTransport } from "../../src/inbox/fakeTransport.js";
import { formatRef } from "../../src/model/refs.js";
import { FileEncryptionKeyProvider, signEncryptionPrekey, type EncryptionKeyPair } from "../../src/sealed/encryptionKeys.js";
import { completeKeyTransfer, fetchWrappedKey, requestKeyTransfer, type SignedPrekey } from "../../src/sealed/keyTransfer.js";
import { FileEventKeyProvider } from "../../src/security/event-signatures.js";
import { startServer } from "../../src/server/mcp.js";
import { runSkillSyncTicket } from "../../src/skills/sync.js";
import { handleClaim } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { CLI, freePorts, REPO_ROOT } from "../conformance/processes.js";

/**
 * FF-8, NFR-11 (PRD-feature-flags-v1): every registered flag has a case proving its off path does
 * nothing and that switching it back on resumes. Flags are switched with the same code
 * `ctxd features set` runs, in temporary data directories, with loopback listeners, a fake inbox
 * transport, a fake embedding model and a fake `age`. A new flag without a case fails here.
 */

// The real embedding model is never fetched: a cached-model marker plus this embedder stands in.
vi.mock("../../src/embed/model.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/embed/model.js")>();
  const vector = Array.from({ length: real.EMBEDDING_DIM }, (_, i) => (i === 0 ? 1 : 0));
  return {
    ...real,
    loadEmbedder: async (dataDir: string) => (real.isModelCached(dataDir) ? { embed: async () => vector } : null),
  };
});

interface World {
  dataDir: string;
  repo: string;
  home: string;
  configPath: string;
  db: Database.Database;
  nodeId: string;
  scopeId: string;
  humanId: string;
  agentId: string;
  token: string;
  mcpPort: number;
  syncPort: number;
  /** Anything a case's `seed` needs to hand to `off` and `on`. */
  notes: Record<string, string>;
  inbox?: FakeInboxTransport;
  keyTransfer?: { transferId: string; sourcePrekey: SignedPrekey; peerId: string; peerEncryption: EncryptionKeyPair; poolKey: Buffer };
}

const scratch: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `ctxd-ff8-${prefix}-`)));
  scratch.push(dir);
  return dir;
}

/** Variables that point Git at a repository, or change how it reads one, whatever the working directory. */
const GIT_REPO_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_NO_REPLACE_OBJECTS",
];

/** Every fixture Git call goes through here, so it can only reach the repo at `cwd`. Identity and config variables stay. */
function gitWithInput(cwd: string, input: string, ...args: string[]): string {
  const env = { ...process.env };
  for (const name of GIT_REPO_VARS) delete env[name];
  return execFileSync("git", args, { cwd, env, input, encoding: "utf8" }).trim();
}

const git = (cwd: string, ...args: string[]): string => gitWithInput(cwd, "", ...args);

/**
 * Commits on the fixture repo's own HEAD with empty author and committer fields: a real parent chain
 * that names nobody and reads no configured identity, on any machine and from any checkout depth.
 */
function advanceHead(repo: string, parent?: string): void {
  const object = (type: string, content: string): string => gitWithInput(repo, content, "hash-object", "-t", type, "-w", "--stdin");
  const lines = [`tree ${object("tree", "")}`, ...(parent ? [`parent ${parent}`] : []), "author  <> 0 +0000", "committer  <> 0 +0000", "", "fixture commit", ""];
  git(repo, "update-ref", "HEAD", object("commit", lines.join("\n")));
}

const headOf = (repo: string): string => git(repo, "rev-parse", "HEAD");

function addClient(db: Database.Database, nodeId: string, name: string, vendor: string, scopeId?: string, level = "write"): string {
  const clientId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    clientId,
    name,
    vendor,
    nodeId,
    sha256Hex(`token-${name}`),
    new Date().toISOString(),
  );
  if (scopeId) {
    db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, ?, ?, 'human')").run(
      clientId,
      scopeId,
      level,
      new Date(Date.now() + 86_400_000).toISOString(),
    );
  }
  return clientId;
}

async function makeWorld(): Promise<World> {
  const dataDir = tempDir("data");
  const repo = tempDir("repo");
  const home = tempDir("home");
  git(repo, "init", "-q");
  advanceHead(repo);
  const [mcpPort, syncPort] = (await freePorts(2)) as [number, number];

  const configPath = join(home, "config.toml");
  const config = configSchema.parse({
    node: { name: "node-a", role: "home", data_dir: dataDir },
    mcp: { listen: `127.0.0.1:${mcpPort}` },
    sync: { listen: `127.0.0.1:${syncPort}` },
    scope_map: { [repo]: "notes" },
    nudge: { turns_threshold: 1 },
    mirror: { dir: join(home, "mirror") },
    skills: { sync_clients: ["claude-code"], include_scopes: ["notes"] },
    backup: { age_recipient: "age1sample", copy_to: join(home, "copies") },
    inbox: { publish_scopes: ["notes"] },
  });
  writeFileSync(configPath, stringify(config));

  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  const nodeId = newId();
  const scopeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, new Date().toISOString());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(scopeId, new Date().toISOString());
  const humanId = addClient(db, nodeId, "human", "human");
  const agentId = addClient(db, nodeId, "claude-code", "anthropic", scopeId);
  const w: World = { dataDir, repo, home, configPath, db, nodeId, scopeId, humanId, agentId, token: "token-claude-code", mcpPort, syncPort, notes: {} };
  write(w, { kind: "convention", title: "Deploy checklist", body: "Run the checks before a release." });
  return w;
}

function flagsOf(w: World): Map<string, boolean> {
  return resolveFlags(loadConfig(w.configPath));
}

function writeContext(w: World, clientId = w.humanId): WriteContext {
  return { db: w.db, clock: new HlcClock(w.nodeId), nodeId: w.nodeId, clientId, flags: flagsOf(w) };
}

function write(w: World, input: Record<string, unknown>, clientId?: string): { id: string } {
  const result = writeEntry(writeContext(w, clientId), { scope: "notes", request_id: newId(), ...input } as never);
  if ("held" in result) throw new Error(`write held: ${result.message}`);
  return result;
}

function set(w: World, name: string, on: boolean): void {
  expect(setFlag(w.configPath, name, on), `ctxd features set ${name} ${on ? "on" : "off"}`).toBe(0);
}

function count(w: World, sql: string, ...args: unknown[]): number {
  return (w.db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(...args) as { n: number }).n;
}

function counts(w: World): { events: number; entries: number } {
  return { events: count(w, "events"), entries: count(w, "entries") };
}

function ids(w: World): string[] {
  return (w.db.prepare("SELECT event_id AS id FROM events UNION ALL SELECT entry_id FROM entries").all() as { id: string }[]).map((r) => r.id);
}

const journals = (w: World): number => count(w, "entries WHERE kind = 'journal'");

/** One hook call in-process, its flags resolved from the config file as `ctxd hook` resolves them. */
async function hook(w: World, event: CtxdHookEvent, input: Record<string, unknown> = {}, session = "s1") {
  const config = loadConfig(w.configPath);
  return dispatchWithDb(
    w.db,
    event,
    CLAUDE_CODE_ADAPTER,
    "claude-code",
    undefined,
    w.repo,
    { session_id: session, cwd: w.repo, ...input },
    config.scope_map,
    w.dataDir,
    config,
    undefined,
    w.configPath,
  );
}

/**
 * Runs the real CLI in its own process, with no flag or bypass variable inherited. TypeScript is
 * loaded through NODE_OPTIONS, which the detached `ctxd worker` a hook starts inherits.
 */
function cli(w: World, args: string[], stdin = ""): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, CTXD_BYPASS: "", CLAUDE_PROJECT_DIR: "", NODE_OPTIONS: "--import tsx" };
    const proc = spawn(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, env, timeout: 20_000 });
    let stdout = "";
    proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    proc.on("error", reject);
    proc.on("close", (status) => resolve({ status, stdout }));
    proc.stdin.end(stdin);
  });
}

function cliHook(w: World, event: CtxdHookEvent, input: Record<string, unknown> = {}, session = "cli-1") {
  const stdin = JSON.stringify({ session_id: session, cwd: w.repo, ...input });
  return cli(w, ["hook", event, "--client", "claude-code", "--config", w.configPath, "--data-dir", w.dataDir], stdin);
}

/** Calls one JSON-RPC method on a real MCP listener that reads this world's config file. */
async function mcp(w: World, method: string, params?: Record<string, unknown>): Promise<string> {
  const server = await startServer({ db: w.db, nodeId: w.nodeId, listen: "127.0.0.1:0", configPath: w.configPath });
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${w.token}`, connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(res.status).toBe(200);
    return await res.text();
  } finally {
    await server.close();
  }
}

/**
 * Runs the real `ctxd server` in this process (so the fake model applies), calls `during` once it
 * listens, then stops it through its own SIGTERM handler. Startup ticks have run by then.
 */
async function withServer(w: World, during: () => Promise<void> | void): Promise<void> {
  let stop: (() => void) | undefined;
  const realOn = process.on.bind(process);
  const onSpy = vi.spyOn(process, "on").mockImplementation(((event: string, listener: (...args: unknown[]) => void) => {
    if (event === "SIGTERM") stop = listener as () => void;
    else if (event !== "SIGINT") realOn(event, listener);
    return process;
  }) as typeof process.on);
  let stopped!: () => void;
  const exited = new Promise<void>((resolve) => (stopped = resolve));
  const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => stopped()) as never);
  let listening!: () => void;
  const ready = new Promise<void>((resolve) => (listening = resolve));
  vi.mocked(console.log).mockImplementation((line: unknown) => {
    if (String(line).startsWith("ctxd server listening on")) listening();
  });
  // run() only settles when startup fails; on success it stays pending until process.exit.
  const failed = runServer(["--config", w.configPath, "--data-dir", w.dataDir]).then((code) => {
    throw new Error(`ctxd server exited ${code}`);
  });
  try {
    await Promise.race([ready, failed]);
    await during();
  } finally {
    if (stop) {
      stop();
      await exited;
    }
    onSpy.mockRestore();
    exitSpy.mockRestore();
  }
}

function fakeModelCache(dataDir: string): void {
  for (const file of modelFiles(dataDir)) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "presence marker, not a model");
  }
}

/** An `age` that copies its input, so `ctxd backup` runs without the real tool or a real key. */
function fakeAge(): void {
  const bin = tempDir("bin");
  writeFileSync(join(bin, "age"), '#!/bin/sh\ncp "$5" "$4"\n');
  chmodSync(join(bin, "age"), 0o755);
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
}

const filesIn = (dir: string): string[] => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]) : []);

function claim(w: World, session: string, title: string): string {
  w.db
    .prepare("INSERT OR IGNORE INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, head) VALUES (?, ?, ?, 'active', ?, ?, ?)")
    .run(session, w.agentId, w.scopeId, new Date().toISOString(), encodeHlc({ physical: Date.now(), counter: 0, node: w.nodeId }), headOf(w.repo));
  const result = handleClaim(writeContext(w, w.agentId), { scope: "notes", action: "claim", title, ttl_minutes: 120, session } as never) as { lease: { task_id: string } };
  return result.lease.task_id;
}

/** Moves HEAD to a child of the commit the session started on, leaving a clean tree. */
function advanceAndCheck(w: World): void {
  const start = headOf(w.repo);
  advanceHead(w.repo, start);
  expect(headOf(w.repo)).not.toBe(start);
  expect(git(w.repo, "rev-parse", "HEAD^")).toBe(start);
  expect(git(w.repo, "status", "--porcelain")).toBe("");
}

const leaseState = (w: World, taskId: string): string => (w.db.prepare("SELECT state FROM leases WHERE task_id = ?").get(taskId) as { state: string }).state;

function poolSeed(w: World): void {
  w.db.prepare("INSERT INTO pools (pool_id, name, created_at, storage) VALUES (?, 'pool-private', ?, 'sealed')").run(newId(), new Date().toISOString());
}

const pool = (w: World, ...args: string[]) => runPool([...args, "--config", w.configPath, "--data-dir", w.dataDir]);
const disabled = (name: string) => `Feature \`${name}\` is disabled on this machine.`;

interface Case {
  /** Other flags that must be on for this one to have any effect. */
  needs?: string[];
  /** A fixed clock, for work that depends on the date. */
  now?: Date;
  /** Hook events this flag affects: each must exit 0 through the real CLI while it is off. */
  hookEvents?: CtxdHookEvent[];
  /** What the off path may still write: the primary write the flag only changes, never its own feature's. */
  offAdds?: { events: number; entries: number };
  seed?: (w: World) => Promise<void> | void;
  off: (w: World) => Promise<void> | void;
  on: (w: World) => Promise<void> | void;
}

/** A flag whose off-and-on-again proof is an existing test; the shared off checks still run here. */
interface Pointer {
  hookEvents?: CtxdHookEvent[];
  provedBy: { file: string; title: string };
}

const isPointer = (c: Case | Pointer): c is Pointer => "provedBy" in c;

const guardedRead = (w: World) => ({ tool_name: "Read", tool_input: { file_path: join(w.dataDir, "ctxd.db") } });
const commitCall = { tool_name: "Bash", tool_input: { command: "git commit -m done" } };

/** A Sunday evening, local time: a node set as `journal.digest_node` writes its weekly digest when its server starts. */
const DIGEST_DUE = new Date(2026, 11, 20, 20, 0);

const CASES: Record<string, Case | Pointer> = {
  hooks: {
    hookEvents: ["session-start", "subagent-start", "user-prompt-submit", "pre-tool-use", "post-tool-use", "pre-compact", "stop", "session-end"],
    off: async (w) => {
      expect((await cliHook(w, "pre-tool-use", guardedRead(w))).stdout).toBe("");
      expect((await cliHook(w, "session-start", { source: "startup" })).stdout).toBe("");
      expect(count(w, "sessions")).toBe(0);
    },
    on: async (w) => {
      const result = await cliHook(w, "pre-tool-use", guardedRead(w));
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ decision: "block" });
    },
  },
  "hooks.session_start": {
    hookEvents: ["session-start", "subagent-start"],
    seed: (w) => {
      write(w, { kind: "status", title: "Current state", body: "Release is in progress." });
    },
    off: async (w) => {
      expect(await hook(w, "session-start", { source: "startup" })).toBeUndefined();
      expect(await hook(w, "subagent-start")).toBeUndefined();
    },
    on: async (w) => {
      expect((await hook(w, "session-start", { source: "startup" }))?.text).toBeTruthy();
      expect((await hook(w, "subagent-start"))?.text).toBeTruthy();
    },
  },
  "hooks.nudge": {
    hookEvents: ["stop"],
    off: async (w) => {
      expect((await hook(w, "stop", { last_assistant_message: "still working" }))?.block).toBeUndefined();
    },
    on: async (w) => {
      expect((await hook(w, "stop", { last_assistant_message: "still working" }))?.block?.reason).toContain("context_handoff");
    },
  },
  "hooks.commit_journal": {
    hookEvents: ["post-tool-use"],
    off: async (w) => {
      await hook(w, "post-tool-use", commitCall);
      expect(journals(w)).toBe(0);
    },
    on: async (w) => {
      await hook(w, "post-tool-use", commitCall);
      expect(journals(w)).toBe(1);
    },
  },
  "hooks.session_end": {
    hookEvents: ["session-end"],
    seed: async (w) => {
      await hook(w, "session-start", { source: "startup" });
    },
    off: async (w) => {
      await hook(w, "session-end");
      expect(filesIn(join(w.dataDir, "sessions")).filter((f) => f.endsWith(".ticket.json"))).toEqual([]);
      expect(journals(w)).toBe(0);
    },
    on: async (w) => {
      // Through the real CLI: the hook hands the work to a detached `ctxd worker`.
      expect((await cliHook(w, "session-end", {}, "s1")).status).toBe(0);
      await vi.waitFor(() => expect(journals(w)).toBe(1), { timeout: 30_000, interval: 200 });
    },
  },
  "hooks.checkpoint": {
    hookEvents: ["pre-compact"],
    off: async (w) => {
      await hook(w, "pre-compact");
      expect(existsSync(join(w.dataDir, "sessions", "claude-code-s1.checkpoint.json"))).toBe(false);
    },
    on: async (w) => {
      await hook(w, "pre-compact");
      expect(existsSync(join(w.dataDir, "sessions", "claude-code-s1.checkpoint.json"))).toBe(true);
    },
  },
  "hooks.crash_sweep": {
    hookEvents: ["session-start"],
    seed: (w) => {
      const stale = encodeHlc({ physical: Date.now() - 86_400_000, counter: 0, node: w.nodeId });
      w.db
        .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, cwd) VALUES ('claude-code:dead', ?, ?, 'active', ?, ?, ?)")
        .run(w.agentId, w.scopeId, new Date(Date.now() - 90_000_000).toISOString(), stale, w.repo);
    },
    off: async (w) => {
      await hook(w, "session-start", { source: "startup" });
      expect(count(w, "sessions WHERE session_ref = 'claude-code:dead' AND state = 'active'")).toBe(1);
    },
    on: async (w) => {
      await hook(w, "session-start", { source: "startup" });
      expect(count(w, "sessions WHERE session_ref = 'claude-code:dead' AND ended_by = 'sweep'")).toBe(1);
      expect(journals(w)).toBe(1);
    },
  },
  "hooks.path_guard": {
    hookEvents: ["pre-tool-use"],
    off: async (w) => {
      expect(await hook(w, "pre-tool-use", guardedRead(w))).toBeUndefined();
    },
    on: async (w) => {
      expect((await hook(w, "pre-tool-use", guardedRead(w)))?.block).toBeDefined();
    },
  },
  "hooks.prompt_search": {
    hookEvents: ["user-prompt-submit"],
    off: async (w) => {
      expect(await hook(w, "user-prompt-submit", { prompt: "deploy checklist" })).toBeUndefined();
    },
    on: async (w) => {
      expect((await hook(w, "user-prompt-submit", { prompt: "deploy checklist" }))?.text).toContain("Deploy checklist");
    },
  },
  "hooks.sources_card": {
    hookEvents: ["session-start", "post-tool-use"],
    off: async (w) => {
      await hook(w, "session-start", { source: "startup" });
      expect(existsSync(sourcesFilePath(w.dataDir, "claude-code:s1")!)).toBe(false);
      expect(await runSourcesCardCommand(["--session", "s1", "--config", w.configPath])).toBe(0);
      expect(console.log).not.toHaveBeenCalledWith(expect.stringMatching(/^ctxd · /));
    },
    on: async (w) => {
      await hook(w, "session-start", { source: "startup" });
      expect(await runSourcesCardCommand(["--session", "s1", "--config", w.configPath])).toBe(0);
      expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^ctxd · /));
    },
  },
  "claims.mechanical_release": {
    hookEvents: ["session-start"],
    offAdds: { events: 1, entries: 1 }, // the session journal entry is still written
    seed: (w) => {
      w.notes.task = claim(w, "claude-code:s1", "First task");
      advanceAndCheck(w);
    },
    off: (w) => {
      endSession(w, "claude-code:s1");
      expect(leaseState(w, w.notes.task!)).toBe("active");
    },
    on: (w) => {
      const task = claim(w, "claude-code:s2", "Second task");
      advanceAndCheck(w);
      endSession(w, "claude-code:s2");
      expect(leaseState(w, task)).toBe("released");
    },
  },
  "claims.activity_renewal": {
    hookEvents: ["post-tool-use"],
    now: new Date("2026-12-20T12:00:00Z"),
    seed: (w) => {
      claim(w, "claude-code:s1", "Long task");
      vi.setSystemTime(Date.now() + 61 * 60_000); // past half the TTL
    },
    off: async (w) => {
      await hook(w, "post-tool-use", { tool_name: "Bash", tool_input: { command: "ls" } });
    },
    on: async (w) => {
      const before = count(w, "events");
      await hook(w, "post-tool-use", { tool_name: "Bash", tool_input: { command: "ls" } });
      expect(count(w, "events WHERE json_extract(payload, '$.renewal_of') IS NOT NULL")).toBe(1);
      expect(count(w, "events")).toBe(before + 1);
    },
  },
  "review.remembered_rules": {
    hookEvents: ["post-tool-use"],
    offAdds: { events: 1, entries: 1 }, // the agent's own write, held as proposed
    seed: (w) => {
      w.db.prepare("UPDATE scopes SET review_policy = ?").run(JSON.stringify([{ action: "auto-accept", kind: "decision" }]));
    },
    off: (w) => {
      const { id } = write(w, { kind: "decision", title: "Use one queue", body: "One queue." }, w.agentId);
      expect(count(w, "entries WHERE entry_id = ? AND status = 'proposed'", id)).toBe(1);
    },
    on: (w) => {
      const { id } = write(w, { kind: "decision", title: "Use one log", body: "One log." }, w.agentId);
      expect(count(w, "entries WHERE entry_id = ? AND status = 'active'", id)).toBe(1);
    },
  },
  metering: {
    hookEvents: ["session-start"],
    off: async (w) => {
      await mcp(w, "tools/call", { name: "context_search", arguments: { scope: "notes", query: "deploy" } });
      await hook(w, "session-start", { source: "startup" });
      expect(count(w, "tool_metrics")).toBe(0);
    },
    on: async (w) => {
      await mcp(w, "tools/call", { name: "context_search", arguments: { scope: "notes", query: "deploy" } });
      await hook(w, "session-start", { source: "startup" });
      expect(count(w, "tool_metrics WHERE tool = 'context_search'")).toBe(1);
      expect(count(w, "tool_metrics WHERE tool = 'hook:session-start'")).toBe(1);
    },
  },
  sync: {
    hookEvents: ["session-start"],
    provedBy: { file: "test/conformance/sync-flag-reenable.test.ts", title: "FF-AC-2: A converges with B after sync is switched off, both nodes write, and it is switched back on" },
  },
  "sync.serve": {
    needs: ["sync"],
    off: async (w) => {
      await withServer(w, async () => {
        await expect(fetch(`http://127.0.0.1:${w.syncPort}/v1/pull`, { method: "POST", body: "{}" })).rejects.toThrow();
      });
    },
    on: async (w) => {
      await withServer(w, async () => {
        const res = await fetch(`http://127.0.0.1:${w.syncPort}/v1/pull`, { method: "POST", body: "{}", headers: { connection: "close" } });
        expect(res.status).toBe(401); // listening again, and still refusing a caller with no token
      });
    },
  },
  backups: {
    seed: () => fakeAge(),
    off: (w) => {
      expect(runBackupCommand(["--config", w.configPath])).toBe(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(disabled("backups")));
      expect(filesIn(join(w.dataDir, "backups"))).toEqual([]);
    },
    on: (w) => {
      expect(runBackupCommand(["--config", w.configPath])).toBe(0);
      expect(filesIn(join(w.dataDir, "backups")).filter((f) => f.endsWith(".db.age"))).toHaveLength(1);
    },
  },
  "backups.copy": {
    seed: () => fakeAge(),
    off: (w) => {
      expect(runBackupCommand(["--config", w.configPath])).toBe(0);
      expect(filesIn(join(w.home, "copies"))).toEqual([]);
    },
    on: (w) => {
      expect(runBackupCommand(["--config", w.configPath])).toBe(0);
      expect(filesIn(join(w.home, "copies")).filter((f) => f.endsWith(".db.age"))).toHaveLength(1);
    },
  },
  statusline: {
    off: async (w) => {
      expect(await cli(w, ["statusline", "--config", w.configPath, "--data-dir", w.dataDir])).toEqual({ status: 0, stdout: "" });
    },
    on: async (w) => {
      const result = await cli(w, ["statusline", "--config", w.configPath, "--data-dir", w.dataDir]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("ctxd");
    },
  },
  semantic_search: {
    hookEvents: ["user-prompt-submit"],
    seed: async (w) => {
      fakeModelCache(w.dataDir);
      await embedPendingEntries({ ...writeContext(w), clientId: ensureEmbedClient(w.db, w.nodeId) }, w.dataDir);
      expect(count(w, "embeddings")).toBe(1);
    },
    // No word of the query is in the entry, so only a vector match can return it.
    off: async (w) => {
      expect(await mcp(w, "tools/call", { name: "context_search", arguments: { scope: "notes", query: "zebra" } })).not.toContain("Deploy checklist");
    },
    on: async (w) => {
      expect(await mcp(w, "tools/call", { name: "context_search", arguments: { scope: "notes", query: "zebra" } })).toContain("Deploy checklist");
    },
  },
  "semantic_search.compute": {
    needs: ["semantic_search"],
    seed: (w) => fakeModelCache(w.dataDir),
    off: async (w) => {
      await withServer(w, () => {});
      expect(count(w, "clients WHERE name = 'embed'")).toBe(0);
      expect(count(w, "embeddings")).toBe(0);
    },
    on: async (w) => {
      await withServer(w, () => vi.waitFor(() => expect(count(w, "embeddings")).toBe(count(w, "entries"))));
    },
  },
  importance: {
    hookEvents: ["session-start"],
    seed: (w) => {
      const older = write(w, { kind: "convention", title: "Older rule", summary: "Older heavily linked rule", body: "x" });
      write(w, { kind: "convention", title: "Newer rule", summary: "Newer unlinked rule", body: "y" });
      const old = encodeHlc({ physical: Date.now() - 180 * 86_400_000, counter: 0, node: w.nodeId });
      w.db.prepare("UPDATE entries SET updated_hlc = ? WHERE entry_id = ?").run(old, older.id);
      for (let i = 0; i < 10; i++) {
        w.db.prepare("INSERT INTO relations (link_id, entry_id, type, target, added_event) VALUES (?, ?, 'relates_to', ?, ?)").run(newId(), newId(), formatRef("notes", older.id), newId());
      }
    },
    off: async (w) => {
      const text = (await hook(w, "session-start", { source: "startup" }))!.text!;
      expect(text).toContain("Older heavily linked rule");
      expect(text).toContain("Newer unlinked rule");
      expect(text.indexOf("Newer unlinked rule")).toBeLessThan(text.indexOf("Older heavily linked rule"));
    },
    on: async (w) => {
      const text = (await hook(w, "session-start", { source: "startup" }))!.text!;
      expect(text).toContain("Older heavily linked rule");
      expect(text).toContain("Newer unlinked rule");
      expect(text.indexOf("Older heavily linked rule")).toBeLessThan(text.indexOf("Newer unlinked rule"));
    },
  },
  digest: {
    now: DIGEST_DUE,
    seed: (w) => {
      const config = loadConfig(w.configPath);
      config.journal.digest_node = "node-a";
      writeFileSync(w.configPath, stringify(config));
    },
    off: async (w) => {
      await withServer(w, () => {});
      expect(journals(w)).toBe(0);
    },
    on: async (w) => {
      await withServer(w, () => {});
      expect(count(w, "entries WHERE kind = 'journal' AND title LIKE 'Weekly digest:%'")).toBe(1);
    },
  },
  "skills.native_sync": {
    hookEvents: ["session-start"],
    seed: (w) => {
      write(w, { kind: "skill", title: "sample-skill", body: "---\nname: sample-skill\ndescription: A sample skill\n---\n\nSteps." });
    },
    off: (w) => {
      runSkillSyncTicket(w.db, w.configPath, w.home);
      expect(existsSync(join(w.home, ".claude", "skills"))).toBe(false);
    },
    on: (w) => {
      runSkillSyncTicket(w.db, w.configPath, w.home);
      expect(existsSync(join(w.home, ".claude", "skills", "sample-skill", "SKILL.md"))).toBe(true);
    },
  },
  signed_events: {
    hookEvents: ["post-tool-use"],
    offAdds: { events: 1, entries: 1 }, // the write itself, unsigned
    off: (w) => {
      write(w, { kind: "note", title: "Unsigned", body: "Written with signing off." });
      expect(count(w, "events WHERE signature IS NOT NULL")).toBe(0);
    },
    on: (w) => {
      write(w, { kind: "note", title: "Signed", body: "Written with signing on." });
      expect(count(w, "events WHERE signature IS NOT NULL")).toBe(1);
    },
  },
  mirror: {
    hookEvents: ["pre-tool-use"],
    off: async (w) => {
      await withServer(w, () => {});
      expect(filesIn(join(w.home, "mirror"))).toEqual([]);
    },
    on: async (w) => {
      await withServer(w, () => {});
      const files = filesIn(join(w.home, "mirror")).filter((f) => f.endsWith(".md"));
      expect(files.map((f) => readFileSync(join(w.home, "mirror", f), "utf8")).join("\n")).toContain("Deploy checklist");
    },
  },
  sealed_pools: {
    seed: poolSeed,
    off: async (w) => {
      await expect(pool(w, "lock", "pool-private")).rejects.toThrow(disabled("sealed_pools"));
    },
    on: async (w) => {
      expect(await pool(w, "lock", "pool-private")).toBe(0);
    },
  },
  "sealed_pools.key_transfer": {
    needs: ["sealed_pools"],
    seed: (w) => {
      // The source's pool key comes from a fake key helper.
      const poolKey = Buffer.alloc(32, 7);
      const helper = join(tempDir("helper"), "keyhelper");
      writeFileSync(helper, `#!/bin/sh\necho ${poolKey.toString("base64")}\n`);
      chmodSync(helper, 0o755);
      const config = loadConfig(w.configPath);
      config.sealed.key_helper = helper;
      writeFileSync(w.configPath, stringify(config));
      poolSeed(w);
      const { poolId } = w.db.prepare("SELECT pool_id AS poolId FROM pools").get() as { poolId: string };

      // A trusted peer with its own identity asks for that key, leaving a pending transfer.
      const peerPath = join(tempDir("peer"), "ctxd.db");
      const peerId = newId();
      const peerSigning = new FileEventKeyProvider(peerPath).keyPair(peerId);
      const peerEncryption = new FileEncryptionKeyProvider(peerPath).keyPair(peerId);
      w.db
        .prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at, remote_node_id, remote_public_key) VALUES (?, 'node-b', 'https://peer.example/sync', 'home', 'h', ?, ?, ?)")
        .run(newId(), new Date().toISOString(), peerId, peerSigning.publicKey.export({ type: "spki", format: "der" }).toString("base64"));
      const sourcePath = join(w.dataDir, "ctxd.db");
      const { transferId, sourcePrekey } = requestKeyTransfer(
        w.db,
        poolId,
        { nodeId: peerId, ...signEncryptionPrekey(peerId, peerEncryption, peerSigning.privateKey) },
        w.nodeId,
        new FileEventKeyProvider(sourcePath).keyPair(w.nodeId).privateKey,
        new FileEncryptionKeyProvider(sourcePath).keyPair(w.nodeId),
        peerId,
      );
      w.keyTransfer = { transferId, sourcePrekey, peerId, peerEncryption, poolKey };
    },
    off: async (w) => {
      await expect(pool(w, "approve-key-transfer", w.keyTransfer!.transferId)).rejects.toThrow(disabled("sealed_pools.key_transfer"));
      expect(count(w, "sealed_key_transfers WHERE status = 'pending' AND wrapped_key IS NULL")).toBe(1);
    },
    on: async (w) => {
      const { transferId, sourcePrekey, peerId, peerEncryption, poolKey } = w.keyTransfer!;
      expect(await pool(w, "approve-key-transfer", transferId)).toBe(0);
      expect(count(w, "sealed_key_transfers WHERE status = 'approved' AND wrapped_key IS NOT NULL")).toBe(1);
      const wrapped = fetchWrappedKey(w.db, transferId, peerId);
      expect(completeKeyTransfer(transferId, peerEncryption, sourcePrekey, wrapped).poolKey).toEqual(poolKey);
    },
  },
  "sealed_pools.rekey": {
    needs: ["sealed_pools"],
    seed: poolSeed,
    off: async (w) => {
      await expect(pool(w, "rekey", "pool-private")).rejects.toThrow(disabled("sealed_pools.rekey"));
    },
    on: async (w) => {
      // Without --yes this previews the rotation and touches no key.
      expect(await pool(w, "rekey", "pool-private")).toBe(0);
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("would rotate the key"));
    },
  },
  local_model: {
    seed: async (w) => {
      let calls = 0;
      const model: HttpServer = createServer((req, res) => {
        calls++;
        w.notes.calls = String(calls);
        req.resume();
        res.writeHead(200, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ response: JSON.stringify({ summary: "A short summary." }) }));
      });
      await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
      cleanups.push(() => new Promise<void>((resolve) => model.close(() => resolve())));
      const config = loadConfig(w.configPath);
      config.local_model.endpoint = `http://127.0.0.1:${(model.address() as AddressInfo).port}/api/generate`;
      writeFileSync(w.configPath, stringify(config));
      addClient(w.db, w.nodeId, "local-model", "local", w.scopeId, "propose");
    },
    off: async (w) => {
      await withServer(w, () => {});
      expect(w.notes.calls).toBeUndefined();
    },
    on: async (w) => {
      await withServer(w, () => vi.waitFor(() => expect(count(w, "entries WHERE title = 'Machine summary: Deploy checklist' AND status = 'proposed'")).toBe(1)));
    },
  },
  mobile_inbox: {
    hookEvents: ["session-start"],
    seed: (w) => {
      addClient(w.db, w.nodeId, "mobile-inbox", "other", w.scopeId, "propose");
      w.inbox = new FakeInboxTransport([
        { inboxEntryId: "inbox-1", raw: { scope: "notes", kind: "note", title: "Captured away", body: "From a phone.", capturedAt: "2026-12-01T12:00:00.000Z" } },
      ]);
    },
    off: async (w) => {
      const transport = w.inbox!;
      const pull = vi.spyOn(transport, "pull");
      expect(await runPull(w.db, w.nodeId, loadConfig(w.configPath), transport)).toBe(0);
      expect(pull).not.toHaveBeenCalled();
      pull.mockRestore();
      expect((await transport.status()).pending).toBe(1);
    },
    on: async (w) => {
      const transport = w.inbox!; // the same hub, still holding what the off phase left
      for (let pulls = 0; pulls < 2; pulls++) {
        expect(await runPull(w.db, w.nodeId, loadConfig(w.configPath), transport)).toBe(0);
        expect(count(w, "entries WHERE title = 'Captured away' AND status = 'proposed'")).toBe(1);
        expect((await transport.status()).pending).toBe(0);
      }
    },
  },
  "mobile_inbox.publish_briefs": {
    needs: ["mobile_inbox"],
    hookEvents: ["session-start"],
    seed: (w) => {
      addClient(w.db, w.nodeId, "mobile-inbox", "other", w.scopeId, "propose");
    },
    off: async (w) => {
      const transport = new FakeInboxTransport();
      expect(await runPull(w.db, w.nodeId, loadConfig(w.configPath), transport)).toBe(0);
      expect(transport.publishedBriefs).toEqual([]);
    },
    on: async (w) => {
      const transport = new FakeInboxTransport();
      expect(await runPull(w.db, w.nodeId, loadConfig(w.configPath), transport)).toBe(0);
      expect(transport.publishedBriefs.map((b) => b.scope)).toEqual(["notes"]);
    },
  },
};

function endSession(w: World, sessionRef: string): void {
  performSessionEnd({
    db: w.db,
    nodeId: w.nodeId,
    clientId: w.agentId,
    clientName: "claude-code",
    sessionRef,
    scope: "notes",
    scopeId: w.scopeId,
    cwd: w.repo,
    startedAtMs: null,
    flags: flagsOf(w),
  });
}

beforeEach(() => {
  // An ambient CTXD_FEATURE_* or CTXD_BYPASS would override the config file under test.
  for (const def of FLAG_REGISTRY) vi.stubEnv(`CTXD_FEATURE_${def.name.toUpperCase().replace(/\./g, "_")}`, "");
  // The hooks under test run Git too, in this process and in the CLI they are spawned through.
  for (const name of GIT_REPO_VARS) vi.stubEnv(name, undefined);
  vi.stubEnv("CTXD_BYPASS", "");
  vi.stubEnv("CLAUDE_PROJECT_DIR", "");
  vi.stubEnv("CTXD_POOL", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("FF-8, NFR-11: every feature flag has an off and on-again case", () => {
  it("FF-8, NFR-11: the fixture repo ignores an inherited Git environment that points at another repo", async () => {
    const other = tempDir("other");
    git(other, "init", "-q");
    advanceHead(other);
    // Fixture commits are deterministic and a world makes at most two, so a third shows a stray write.
    advanceHead(other, headOf(other));
    advanceHead(other, headOf(other));
    const head = headOf(other);
    const files = filesIn(other).sort();
    const gitDir = join(other, ".git");
    vi.stubEnv("GIT_DIR", gitDir);
    vi.stubEnv("GIT_WORK_TREE", other);
    vi.stubEnv("GIT_COMMON_DIR", gitDir);
    vi.stubEnv("GIT_INDEX_FILE", join(gitDir, "index"));
    vi.stubEnv("GIT_OBJECT_DIRECTORY", join(gitDir, "objects"));

    const w = await makeWorld();
    cleanups.push(() => void w.db.close());
    advanceAndCheck(w);

    expect(readFileSync(join(gitDir, readFileSync(join(gitDir, "HEAD"), "utf8").replace("ref: ", "").trim()), "utf8").trim()).toBe(head);
    expect(filesIn(other).sort()).toEqual(files);
    expect(git(w.repo, "rev-parse", "--absolute-git-dir")).toBe(join(w.repo, ".git"));
  });

  // Only the digest case sets `journal.digest_node`. Otherwise every case that starts a server would
  // gain a journal entry, and fail, on Sundays after 18:00.
  it("FF-8, NFR-11: starting the server in the fixture world writes nothing when a weekly digest is due", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DIGEST_DUE);
    const w = await makeWorld();
    cleanups.push(() => void w.db.close());
    const before = counts(w);
    await withServer(w, () => {});
    expect(counts(w)).toEqual(before);
  });

  it("FF-8, NFR-11: the cases here are exactly the registered flags", () => {
    expect(Object.keys(CASES).sort()).toEqual(FLAG_REGISTRY.map((d) => d.name).sort());
  });

  it("FF-8, NFR-11: every pointed-at test title exists", () => {
    const pointers = Object.values(CASES).filter(isPointer);
    for (const { provedBy } of pointers) {
      expect(readFileSync(join(REPO_ROOT, provedBy.file), "utf8")).toContain(`it("${provedBy.title}"`);
    }
  });

  it.each(FLAG_REGISTRY.map((d) => d.name))(
    "FF-8, NFR-11: %s off deletes nothing and is inert, and on again resumes",
    async (name) => {
      const flag = CASES[name];
      expect(flag, `add a case for the new flag "${name}"`).toBeDefined();
      const c = flag!;
      if (!isPointer(c) && c.now) {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(c.now);
      }
      const w = await makeWorld();
      cleanups.push(() => void w.db.close());
      if (!isPointer(c)) {
        for (const needed of c.needs ?? []) set(w, needed, true);
        await c.seed?.(w);
      }
      set(w, name, true);
      const tools = await mcp(w, "tools/list");
      expect(tools).toContain("context_brief");
      const before = counts(w);
      const beforeIds = ids(w);

      set(w, name, false);
      expect(flagsOf(w).get(name)).toBe(false);
      expect(counts(w)).toEqual(before);
      if (!isPointer(c)) await c.off(w);
      const adds = (!isPointer(c) && c.offAdds) || { events: 0, entries: 0 };
      expect(counts(w)).toEqual({ events: before.events + adds.events, entries: before.entries + adds.entries });
      expect(ids(w)).toEqual(expect.arrayContaining(beforeIds));
      expect(await mcp(w, "tools/list")).toBe(tools);

      const offCounts = counts(w);
      // A commit call would be journaled unless commit journaling is off, so only those two flags get one.
      const commitsUnrecorded = name === "hooks" || name === "hooks.commit_journal";
      for (const event of c.hookEvents ?? []) {
        const toolCall = event === "post-tool-use" && commitsUnrecorded ? commitCall : guardedRead(w);
        const input = { source: "startup", prompt: "deploy checklist", ...toolCall };
        expect((await cliHook(w, event, input, "exit-check")).status, `${event} hook with ${name} off`).toBe(0);
      }
      expect(counts(w), `after the CLI hooks with ${name} off`).toEqual(offCounts);
      // A session-end ticket would mean a detached worker is about to write.
      expect(filesIn(join(w.dataDir, "sessions")).filter((f) => f.endsWith(".ticket.json"))).toEqual([]);
      expect(ids(w)).toEqual(expect.arrayContaining(beforeIds));

      set(w, name, true);
      expect(flagsOf(w).get(name)).toBe(true);
      expect(await mcp(w, "tools/list")).toBe(tools);
      if (!isPointer(c)) await c.on(w);
      expect(ids(w)).toEqual(expect.arrayContaining(beforeIds));
    },
    120_000,
  );
});
