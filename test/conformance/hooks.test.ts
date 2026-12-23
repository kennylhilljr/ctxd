import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { parse, stringify } from "smol-toml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hookBudgetMs } from "../../src/cli/hook.js";
import { ADAPTERS, CTXD_HOOK_EVENTS, type CtxdHookEvent } from "../../src/hooks/adapters.js";
import { FIXTURES, type ConformanceFixture } from "./fixtures.js";
import { freePorts, ProcessTracker, STOP_TIMEOUT_MS } from "./processes.js";

/**
 * Conformance runner (SPEC v6 section 9.7): drives the real `ctxd hook` CLI (via `tsx`, so it
 * runs from source without requiring a prior `npm run build`) against the fixtures, asserting
 * exit code and output shape. Runs under a scratch config/data directory created fresh for this
 * test file; never touches real client configuration or real ctxd data.
 */

const REPO_ROOT = join(import.meta.dirname, "..", "..");
// The CLI runs through tsx directly: no npx layer to start on every call (#328, #335).
const TSX = join(REPO_ROOT, "node_modules", ".bin", "tsx");
const CLI = join(REPO_ROOT, "src", "cli", "index.ts");
// Each `run` is a cold tsx process with its own cap. A test's budget is the sum of its calls' caps,
// so a slow start under a full parallel run is not cut off by vitest's 5 s default first (#335).
const SPAWN_TIMEOUT_MS = 10_000;
const budgetFor = (spawns: number): number => spawns * SPAWN_TIMEOUT_MS;

let configPath: string;
let dataDir: string;

beforeAll(() => {
  const scratch = mkdtempSync(join(tmpdir(), "ctxd-conformance-"));
  configPath = join(scratch, "config", "ctxd.toml");
  dataDir = join(scratch, "data");
  run(["init", "--config", configPath, "--data-dir", dataDir]);
  run(["client", "add", "claude-code", "--vendor", "anthropic", "--config", configPath, "--data-dir", dataDir]);
  run(["client", "add", "codex", "--vendor", "openai", "--config", configPath, "--data-dir", dataDir]);
}, budgetFor(3));

function run(args: string[], stdin = "", env: Record<string, string> = {}): { stdout: string; stderr: string; status: number } {
  const result = spawnSync(TSX, [CLI, ...args], {
    cwd: REPO_ROOT,
    // CTXD_BYPASS unset explicitly: the ambient shell may set it (a sandbox safety default for
    // this repo), which would make every fixture below exit 0 with no output regardless of the
    // flag under test, and silently pass for the wrong reason.
    env: { ...process.env, CTXD_BYPASS: "", ...env },
    input: stdin,
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT_MS,
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? -1 };
}

function runHook(event: string, client: string, stdin: Record<string, unknown>, env: Record<string, string> = {}): { stdout: string; stderr: string; status: number } {
  const substituted = JSON.stringify(stdin).replaceAll("GUARDED_DATA_DIR", dataDir);
  return run(["hook", event, "--client", client, "--config", configPath, "--data-dir", dataDir], substituted, env);
}

describe("conformance: descriptor cross-checks (SPEC v6 9.7)", () => {
  it("every adapter event has at least one fixture", () => {
    for (const [clientId, adapter] of Object.entries(ADAPTERS)) {
      for (const event of CTXD_HOOK_EVENTS) {
        const hasFixture = FIXTURES.some((f) => f.client === clientId && f.event === event);
        expect(hasFixture, `${clientId} declares "${event}" (native ${adapter.events[event].native}) but has no fixture`).toBe(true);
      }
    }
  });

  it("no fixture expects a block on an event the adapter declares as non-blocking", () => {
    for (const fixture of FIXTURES) {
      if (fixture.expected.blocked) {
        expect(ADAPTERS[fixture.client]!.events[fixture.event].canBlock, `${fixture.client}/${fixture.event}/${fixture.variant} expects a block but canBlock is false`).toBe(true);
      }
    }
  });
});

describe("conformance: fixture replay against the real ctxd hook CLI", () => {
  for (const fixture of FIXTURES) {
    it(`${fixture.client} ${fixture.event} (${fixture.variant})`, () => {
      const result = runHook(fixture.event, fixture.client, fixture.stdin);

      expect(result.status, `exit code; stderr was: ${result.stderr}`).toBe(fixture.expected.exitCode);

      if (fixture.expected.blocked) {
        const parsed = JSON.parse(result.stdout) as { decision: string; reason: string };
        expect(parsed.decision).toBe("block");
        if (fixture.expected.blockReasonContains) expect(parsed.reason).toContain(fixture.expected.blockReasonContains);
      } else if (fixture.expected.textPresent) {
        expect(result.stdout.length).toBeGreaterThan(0);
        if (fixture.expected.textContains) expect(result.stdout).toContain(fixture.expected.textContains);
      } else {
        // No handler registered for this event yet (see fixtures.ts's file note), or a
        // non-blocking outcome: no output at all is the correct, current behavior.
        expect(result.stdout).toBe("");
      }
    }, budgetFor(1));
  }
});

describe("conformance: a non-blocking event never exits non-zero", () => {
  it("every fixture whose event cannot block exits 0", () => {
    for (const fixture of FIXTURES) {
      if (!ADAPTERS[fixture.client]!.events[fixture.event].canBlock) {
        expect(fixture.expected.exitCode, `${fixture.client}/${fixture.event}/${fixture.variant}`).toBe(0);
      }
    }
  });
});

describe("conformance: feature flags (PRD-feature-flags-v1), against the real ctxd hook CLI", () => {
  it("CTXD_FEATURE_HOOKS=0: SessionStart exits 0 with no output at all (the master switch)", () => {
    const result = runHook("session-start", "claude-code", { session_id: "cc-flags-1", cwd: "/scratch/sample-app", source: "startup" }, { CTXD_FEATURE_HOOKS: "0" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  }, budgetFor(1));

  it("FF-AC-1: CTXD_FEATURE_HOOKS=0: every event of every client exits 0 with no output and no ctxd call, and no configuration file is edited", async () => {
    const configBefore = readFileSync(configPath, "utf8");
    const results = await replayEveryEvent("ff-ac-1", { config: configPath, dataDir }, { env: { CTXD_FEATURE_HOOKS: "0" }, probe: true });
    for (const r of results) {
      expect(r.status, r.label).toBe(0);
      expect(r.stdout, r.label).toBe("");
      expect(r.stderr, r.label).toBe("");
      expect(r.storeCalls, `${r.label} used ctxd's store`).toBe(0);
    }
    expect(readFileSync(configPath, "utf8")).toBe(configBefore);
  }, 60_000);

  it("CTXD_FEATURE_HOOKS_PATH_GUARD=0: a guarded-path tool call is no longer blocked", () => {
    const result = runHook(
      "pre-tool-use",
      "claude-code",
      { session_id: "cc-flags-2", cwd: "/scratch/sample-app", tool_name: "Read", tool_input: { file_path: "GUARDED_DATA_DIR/ctxd.db" } },
      { CTXD_FEATURE_HOOKS_PATH_GUARD: "0" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  }, budgetFor(1));

  it("turning CTXD_FEATURE_HOOKS_PATH_GUARD back on resumes blocking", () => {
    const result = runHook(
      "pre-tool-use",
      "claude-code",
      { session_id: "cc-flags-3", cwd: "/scratch/sample-app", tool_name: "Read", tool_input: { file_path: "GUARDED_DATA_DIR/ctxd.db" } },
      { CTXD_FEATURE_HOOKS_PATH_GUARD: "1" },
    );
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as { decision: string };
    expect(parsed.decision).toBe("block");
  }, budgetFor(1));
});

// ---------------------------------------------------------------------------------------------
// Replaying every hook event through the real CLI (HK-AC-3, HK-AC-7, TS-AC-9, FF-AC-1).
//
// Each replay is one session per client, as a client drives it: SessionStart first, then every
// other event under the same session id. `ctxd hook` reaches ctxd only through its store, so "no
// ctxd call" is asserted with test/fixtures/store-probe.mjs, preloaded into the hook process: it
// records every use of a SQLite database. The control test shows the probe sees every event's call
// when the hook is not bypassed.
// ---------------------------------------------------------------------------------------------

const REPLAY_CONCURRENCY = 4;
const STORE_PROBE = pathToFileURL(join(REPO_ROOT, "test", "fixtures", "store-probe.mjs")).href;
const HOOK_TIMING = pathToFileURL(join(REPO_ROOT, "test", "fixtures", "hook-timing.mjs")).href;

/** One fixture per client and event, SessionStart first: the replays are about every event, not every variant. */
const SESSION_EVENTS: ConformanceFixture[] = FIXTURES.filter((f, i, all) => all.findIndex((g) => g.client === f.client && g.event === f.event) === i).sort(
  (a, b) => Number(b.event === "session-start") - Number(a.event === "session-start"),
);

interface Replay {
  label: string;
  stdout: string;
  stderr: string;
  status: number;
  ms: number;
  /** Store uses the probe recorded; -1 when the replay ran without the probe. */
  storeCalls: number;
  /** With `timing`: milliseconds from the hook starting to read its input until it exited; -1 without it, or when it never read its input. */
  workMs: number;
}

interface Install {
  config: string;
  dataDir: string;
}

/** Spawns the CLI by absolute path, so the hook's own process cwd can be any directory; CLAUDE_PROJECT_DIR, which bypass also checks, is unset unless a test passes one. */
function spawnCli(args: string[], stdin: string, env: Record<string, string>, cwd: string): Promise<{ stdout: string; stderr: string; status: number; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const proc = spawn(TSX, [CLI, ...args], { cwd, env: { ...process.env, CTXD_BYPASS: "", CLAUDE_PROJECT_DIR: "", ...env } });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => proc.kill("SIGKILL"), 20_000);
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, status: code ?? -1, ms: Date.now() - started });
    });
    proc.stdin.end(stdin);
  });
}

/**
 * Replays SESSION_EVENTS as one session per client (`<prefix>-<client>`). SessionStart runs first;
 * the other events then run REPLAY_CONCURRENCY at a time, or one at a time with `sequential` (for timing
 * assertions). `probe` preloads the store probe; `timing` preloads the hook timer.
 */
async function replayEveryEvent(
  prefix: string,
  install: Install,
  opts: { env?: Record<string, string>; cwd?: string; sequential?: boolean; probe?: boolean; timing?: boolean } = {},
): Promise<Replay[]> {
  const probeDir = mkdtempSync(join(tmpdir(), `ctxd-store-probe-${prefix}-`));
  const one = async (fixture: ConformanceFixture, i: number): Promise<Replay> => {
    const stdin = JSON.stringify({ ...fixture.stdin, session_id: `${prefix}-${fixture.client}` }).replaceAll("GUARDED_DATA_DIR", install.dataDir);
    const args = ["hook", fixture.event, "--client", fixture.client, "--config", install.config, "--data-dir", install.dataDir];
    const probeLog = join(probeDir, `${i}.log`);
    const timingFile = join(probeDir, `${i}.ms`);
    const env: Record<string, string> = { ...opts.env };
    const preloads: string[] = [];
    if (opts.probe) {
      env.CTXD_TEST_STORE_PROBE = probeLog;
      preloads.push(`--import ${STORE_PROBE}`);
    }
    if (opts.timing) {
      env.CTXD_TEST_HOOK_TIMING = timingFile;
      preloads.push(`--import ${HOOK_TIMING}`);
    }
    if (preloads.length) env.NODE_OPTIONS = [process.env.NODE_OPTIONS ?? "", ...preloads].join(" ").trim();
    const result = await spawnCli(args, stdin, env, opts.cwd ?? REPO_ROOT);
    const storeCalls = !opts.probe ? -1 : existsSync(probeLog) ? readFileSync(probeLog, "utf8").split("\n").filter((l) => l.length > 0).length : 0;
    const workMs = opts.timing && existsSync(timingFile) ? Number(readFileSync(timingFile, "utf8")) : -1;
    return { label: `${fixture.client} ${fixture.event}`, ...result, storeCalls, workMs };
  };
  const indexed = SESSION_EVENTS.map((fixture, i) => ({ fixture, i }));
  const starts = indexed.filter(({ fixture }) => fixture.event === "session-start");
  const rest = indexed.filter(({ fixture }) => fixture.event !== "session-start");
  if (opts.sequential) {
    const results: Replay[] = [];
    for (const { fixture, i } of [...starts, ...rest]) results.push(await one(fixture, i));
    return results;
  }
  const first = await Promise.all(starts.map(({ fixture, i }) => one(fixture, i)));
  // A few at a time: sixteen tsx startups at once would starve the other conformance files, which run in parallel with this one.
  const later: Replay[] = [];
  for (let at = 0; at < rest.length; at += REPLAY_CONCURRENCY) {
    later.push(...(await Promise.all(rest.slice(at, at + REPLAY_CONCURRENCY).map(({ fixture, i }) => one(fixture, i)))));
  }
  return [...first, ...later];
}

describe("HK-AC-7, TS-AC-9: a bypassed session makes no ctxd call, through the real ctxd hook CLI", () => {
  it("control: the same replay without bypass uses the store on every event, so the probe sees a call", async () => {
    const results = await replayEveryEvent("bypass-control", { config: configPath, dataDir }, { probe: true });
    expect(results).toHaveLength(2 * CTXD_HOOK_EVENTS.length);
    for (const r of results) {
      expect(r.status, r.label).toBe(0);
      expect(r.storeCalls, r.label).toBeGreaterThan(0);
    }
  }, 60_000);

  it("CTXD_BYPASS=1: every event of every client exits 0 with no output and makes no ctxd call", async () => {
    const results = await replayEveryEvent("bypass-env", { config: configPath, dataDir }, { env: { CTXD_BYPASS: "1" }, probe: true });
    expect(results).toHaveLength(2 * CTXD_HOOK_EVENTS.length);
    for (const r of results) {
      expect(r.status, r.label).toBe(0);
      expect(r.stdout, r.label).toBe("");
      expect(r.storeCalls, `${r.label} used ctxd's store`).toBe(0);
    }
  }, 60_000);

  it("a working directory matching hooks.bypass_patterns: every event of every client exits 0 with no output and makes no ctxd call", async () => {
    const bypassed = realpathSync(mkdtempSync(join(tmpdir(), "ctxd-bypassed-")));
    const cwd = join(bypassed, "sample-app");
    mkdirSync(cwd);
    const config = parse(readFileSync(configPath, "utf8")) as { hooks: { bypass_patterns: string[] } };
    config.hooks.bypass_patterns = [`${bypassed}/**`];
    const bypassConfig = join(bypassed, "ctxd.toml");
    writeFileSync(bypassConfig, stringify(config));

    const results = await replayEveryEvent("bypass-pattern", { config: bypassConfig, dataDir }, { cwd, probe: true });
    expect(results).toHaveLength(2 * CTXD_HOOK_EVENTS.length);
    for (const r of results) {
      expect(r.status, r.label).toBe(0);
      expect(r.stdout, r.label).toBe("");
      expect(r.storeCalls, `${r.label} used ctxd's store`).toBe(0);
    }
  }, 60_000);
});

describe("HK-AC-3: ctxd stops in the middle of a session; every hook still exits 0 within its deadline", () => {
  // Picked free at run time, so a second suite on the same host never answers healthy() (#348).
  let mcpPort: number;
  const servers = new ProcessTracker();
  let install: Install;
  let server: ChildProcess | undefined;

  const ctl = (args: string[]): { stdout: string; stderr: string; status: number } => run([...args, "--config", install.config, "--data-dir", install.dataDir]);

  /** An event's deadline (LLD Hooks 9.1, 9.7): hookBudgetMs from src/cli/hook.ts, that is the adapter's own cap (Codex 1 s), else 80% of the timeout ctxd installs for the event (Claude Code) or of the client default, and never more than 1 second for SessionStart and Stop. */
  function deadlineMs(r: Replay): number {
    const [client, event] = r.label.split(" ") as [string, string];
    return hookBudgetMs(event as CtxdHookEvent, ADAPTERS[client]!);
  }

  /** Timed by test/fixtures/hook-timing.mjs from reading the hook input to exit, so tsx's startup on a loaded runner does not count. */
  function expectExitZeroInTime(results: Replay[]): void {
    expect(results).toHaveLength(2 * CTXD_HOOK_EVENTS.length);
    for (const r of results) {
      expect(r.status, `${r.label}; stderr: ${r.stderr}`).toBe(0);
      expect(r.workMs, `${r.label} never read its input`).toBeGreaterThanOrEqual(0);
      expect(r.workMs, `${r.label} ran ${r.workMs}ms`).toBeLessThanOrEqual(deadlineMs(r));
    }
  }

  async function healthy(): Promise<boolean> {
    try {
      return (await fetch(`http://127.0.0.1:${mcpPort}/healthz`)).ok;
    } catch {
      return false;
    }
  }

  beforeAll(async () => {
    const [mcp, sync] = (await freePorts(2)) as [number, number];
    mcpPort = mcp;
    const scratch = mkdtempSync(join(tmpdir(), "ctxd-conformance-stop-"));
    install = { config: join(scratch, "config", "ctxd.toml"), dataDir: join(scratch, "data") };
    expect(ctl(["init"]).status).toBe(0);
    const config = parse(readFileSync(install.config, "utf8")) as Record<string, Record<string, unknown>>;
    config.mcp!.listen = `127.0.0.1:${mcpPort}`;
    config.sync!.listen = `127.0.0.1:${sync}`;
    config.scope_map = { "/scratch/sample-app": "sample-app" };
    writeFileSync(install.config, stringify(config));
    expect(ctl(["scope", "add", "sample-app"]).status).toBe(0);
    for (const [client, vendor] of [["claude-code", "anthropic"], ["codex", "openai"]] as const) {
      expect(ctl(["client", "add", client, "--vendor", vendor]).status).toBe(0);
      expect(ctl(["grant", client, "sample-app", "--level", "write", "--for", "1d"]).status).toBe(0);
    }

    server = servers.track(spawn(TSX, [CLI, "server", "--config", install.config, "--data-dir", install.dataDir], { cwd: REPO_ROOT, env: { ...process.env, CTXD_BYPASS: "" } }));
    const deadline = Date.now() + 15_000;
    while (!(await healthy())) {
      if (server.exitCode !== null || Date.now() > deadline) {
        await servers.stop(server);
        throw new Error("ctxd server did not start");
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, 60_000);

  afterAll(async () => {
    // SIGTERM first (tsx relays it to the server, which frees its port), SIGKILL if it hangs.
    await servers.stopAll();
  }, STOP_TIMEOUT_MS + 5_000);

  it("the server is stopped after SessionStart: the rest of the session's events exit 0 within their deadlines", async () => {
    const start = await spawnCli(
      ["hook", "session-start", "--client", "claude-code", "--config", install.config, "--data-dir", install.dataDir],
      JSON.stringify({ session_id: "stop-1-claude-code", cwd: "/scratch/sample-app", source: "startup" }),
      {},
      REPO_ROOT,
    );
    expect(start.status).toBe(0);
    expect(start.stdout).not.toContain("not bound"); // a session in a bound scope, not the unbound fallback

    await servers.stop(server);
    expect(await healthy()).toBe(false);

    // `ctxd hook` reads and writes the store directly and never calls the server (LLD Hooks v4
    // 9.1), so with the server gone each event still does its normal work.
    expectExitZeroInTime(await replayEveryEvent("stop-1", install, { sequential: true, timing: true }));
  }, 120_000);

  it("the store becomes unreachable mid-session: every event exits 0 within its deadline, printing at most one line", async () => {
    // An unreachable store is the failure a hook can actually hit, since it reaches ctxd only through the store.
    renameSync(join(install.dataDir, "ctxd.db"), join(install.dataDir, "ctxd.db.away"));
    writeFileSync(join(install.dataDir, "ctxd.db"), "not a database");
    try {
      const results = await replayEveryEvent("stop-1", install, { sequential: true, timing: true });
      expectExitZeroInTime(results);
      for (const r of results) expect(r.stdout.split("\n").filter((l) => l.length > 0).length, `${r.label} printed: ${r.stdout}`).toBeLessThanOrEqual(1);
    } finally {
      renameSync(join(install.dataDir, "ctxd.db.away"), join(install.dataDir, "ctxd.db"));
    }
  }, 120_000);

  it("HK-AC-3: another process holds the store's write lock: every event exits 0 within its deadline, and SessionStart writes once it is released", async () => {
    // Hooks write the store alongside the server and other hooks (SQLite WAL, one writer at a
    // time). A lock wait is synchronous, so only the hook's short busy timeout keeps it inside the
    // deadline; with better-sqlite3's 5 s default, SessionStart would overrun its 1 s budget.
    const holder = new Database(join(install.dataDir, "ctxd.db"));
    const sessionRows = (prefix: string): number =>
      (holder.prepare("SELECT count(*) AS n FROM sessions WHERE session_ref LIKE ?").get(`%:${prefix}-%`) as { n: number }).n;
    try {
      holder.exec("BEGIN IMMEDIATE");
      let results: Replay[];
      try {
        results = await replayEveryEvent("lock-1", install, { sequential: true, timing: true });
        expect(sessionRows("lock-1"), "a SessionStart wrote while the store was locked").toBe(0);
      } finally {
        holder.exec("ROLLBACK");
      }
      expectExitZeroInTime(results);
      for (const r of results) expect(r.stdout.split("\n").filter((l) => l.length > 0).length, `${r.label} printed: ${r.stdout}`).toBeLessThanOrEqual(1);

      const start = await spawnCli(
        ["hook", "session-start", "--client", "claude-code", "--config", install.config, "--data-dir", install.dataDir],
        JSON.stringify({ session_id: "lock-2-claude-code", cwd: "/scratch/sample-app", source: "startup" }),
        {},
        REPO_ROOT,
      );
      expect(start.status).toBe(0);
      expect(sessionRows("lock-2")).toBe(1);
    } finally {
      holder.close();
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------
// MI-AC-11: while `mobile_inbox` (and `mobile_inbox.publish_briefs`) is off, every ctxd hook still
// exits 0 and makes no inbox network call. A scratch install of its own is configured for the
// cloudflare transport, pointed at a loopback stand-in for the Worker that records every request,
// with a hub token in the file-backed test keychain and a publish allowlist, so a hook that reached
// the inbox would have everything it needs to call out. Only the flags keep it off. Every fixture
// (both clients, every event, every variant) is replayed asynchronously: the stand-in server runs
// in this process, so a synchronous spawn would block it.
// ---------------------------------------------------------------------------------------------

describe("MI-AC-11: every ctxd hook exits 0 while mobile_inbox is off, through the real ctxd hook CLI", () => {
  const requests: string[] = [];
  let server: import("node:http").Server;
  let install: Install;
  let keychainEnv: Record<string, string>;
  const FLAGS_OFF = { CTXD_FEATURE_MOBILE_INBOX: "0", CTXD_FEATURE_MOBILE_INBOX_PUBLISH_BRIEFS: "0" };

  beforeAll(async () => {
    const { createServer } = await import("node:http");
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pending: 0, entries: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as import("node:net").AddressInfo;

    const scratch = mkdtempSync(join(tmpdir(), "ctxd-conformance-inbox-"));
    install = { config: join(scratch, "config", "ctxd.toml"), dataDir: join(scratch, "data") };
    keychainEnv = {
      CTXD_TEST_KEYCHAIN_DIR: join(scratch, "keychain"),
      NODE_OPTIONS: [process.env.NODE_OPTIONS ?? "", `--import ${pathToFileURL(join(REPO_ROOT, "test", "fixtures", "test-keychain.mjs")).href}`].join(" ").trim(),
    };
    const scoped = (args: string[]) => [...args, "--config", install.config, "--data-dir", install.dataDir];
    expect(run(scoped(["init"]), "", keychainEnv).status).toBe(0);
    expect(run(scoped(["client", "add", "claude-code", "--vendor", "anthropic"]), "", keychainEnv).status).toBe(0);
    expect(run(scoped(["client", "add", "codex", "--vendor", "openai"]), "", keychainEnv).status).toBe(0);
    const config = parse(readFileSync(install.config, "utf8")) as Record<string, Record<string, unknown> | undefined>;
    config.features = { ...config.features, mobile_inbox: false, "mobile_inbox.publish_briefs": false };
    config.inbox = { ...config.inbox, transport: "cloudflare", endpoint: `http://127.0.0.1:${port}`, publish_scopes: ["sample-app"] };
    writeFileSync(install.config, stringify(config));
    const setToken = run(["inbox", "set-token", "--config", install.config], "test-hub-token\n", keychainEnv);
    expect(setToken.status, setToken.stderr).toBe(0);
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const scopedArgs = (args: string[]) => [...args, "--config", install.config, "--data-dir", install.dataDir];

  it("control: with mobile_inbox on, ctxd inbox status calls the stand-in Worker", async () => {
    const before = requests.length;
    const result = await spawnCli(scopedArgs(["inbox", "status"]), "", { ...keychainEnv, CTXD_FEATURE_MOBILE_INBOX: "1" }, REPO_ROOT);
    expect(result.status, `stderr: ${result.stderr}`).toBe(0);
    expect(requests.slice(before)).toEqual(["GET /v1/inbox/status"]);
  }, 30_000);

  it("MI-AC-11: with mobile_inbox and mobile_inbox.publish_briefs off, every fixture of every client exits 0 and makes no inbox call", async () => {
    const before = requests.length;
    const one = async (fixture: ConformanceFixture) => {
      const stdin = JSON.stringify({ ...fixture.stdin, session_id: `mi-ac-11-${fixture.client}` }).replaceAll("GUARDED_DATA_DIR", install.dataDir);
      const result = await spawnCli(scopedArgs(["hook", fixture.event, "--client", fixture.client]), stdin, { ...keychainEnv, ...FLAGS_OFF }, REPO_ROOT);
      return { label: `${fixture.client} ${fixture.event} (${fixture.variant})`, ...result };
    };
    const results: Awaited<ReturnType<typeof one>>[] = [];
    for (let at = 0; at < FIXTURES.length; at += REPLAY_CONCURRENCY) {
      results.push(...(await Promise.all(FIXTURES.slice(at, at + REPLAY_CONCURRENCY).map(one))));
    }
    expect(results).toHaveLength(FIXTURES.length);
    expect(new Set(results.map((r) => r.label.split(" (")[0])).size).toBe(2 * CTXD_HOOK_EVENTS.length);
    for (const r of results) expect(r.status, `${r.label}; stderr: ${r.stderr}`).toBe(0);
    // A few seconds more catches a request from a process a hook left behind.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(requests.slice(before)).toEqual([]);
  }, 180_000);
});

// Issue 345: bypass also checks the session directory of LLD MCP server 8.4 step 1
// (CLAUDE_PROJECT_DIR when set), the directory the `ctxd mcp` launcher reads.
describe("HK-AC-7, TS-AC-9: bypass checks CLAUDE_PROJECT_DIR, the launcher's session directory, and still the working directory", () => {
  /** A config whose bypass pattern covers a new temporary directory, and a `sample-app` directory inside it. */
  function bypassInstall(): { config: string; inside: string } {
    const bypassed = realpathSync(mkdtempSync(join(tmpdir(), "ctxd-bypassed-")));
    const inside = join(bypassed, "sample-app");
    mkdirSync(inside);
    const config = parse(readFileSync(configPath, "utf8")) as { hooks: { bypass_patterns: string[] } };
    config.hooks.bypass_patterns = [`${bypassed}/**`];
    const bypassConfig = join(bypassed, "ctxd.toml");
    writeFileSync(bypassConfig, stringify(config));
    return { config: bypassConfig, inside };
  }

  it("a CLAUDE_PROJECT_DIR matching hooks.bypass_patterns bypasses every event even when the working directory does not match", async () => {
    const { config, inside } = bypassInstall();
    const results = await replayEveryEvent("bypass-project-dir", { config, dataDir }, { env: { CLAUDE_PROJECT_DIR: inside }, probe: true });
    expect(results).toHaveLength(2 * CTXD_HOOK_EVENTS.length);
    for (const r of results) {
      expect(r.status, r.label).toBe(0);
      expect(r.stdout, r.label).toBe("");
      expect(r.storeCalls, `${r.label} used ctxd's store`).toBe(0);
    }
  }, 60_000);

  it("a working directory matching hooks.bypass_patterns still bypasses every event when CLAUDE_PROJECT_DIR is set and does not match", async () => {
    const { config, inside } = bypassInstall();
    const results = await replayEveryEvent("bypass-cwd-only", { config, dataDir }, { cwd: inside, env: { CLAUDE_PROJECT_DIR: REPO_ROOT }, probe: true });
    expect(results).toHaveLength(2 * CTXD_HOOK_EVENTS.length);
    for (const r of results) {
      expect(r.status, r.label).toBe(0);
      expect(r.stdout, r.label).toBe("");
      expect(r.storeCalls, `${r.label} used ctxd's store`).toBe(0);
    }
  }, 60_000);
});
