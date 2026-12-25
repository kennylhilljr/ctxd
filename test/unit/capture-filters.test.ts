import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/config.js";
import { newId } from "../../src/core/ids.js";
import { HlcClock } from "../../src/core/hlc.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import { filterCapture } from "../../src/security/redact.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";
import { crashSweep, sweepLeftoverTickets } from "../../src/hooks/crashSweep.js";
import { runInterruptible, setHookDeadline } from "../../src/hooks/deadline.js";
import { loadCaptureFilters, newCaptureBudget, postToolUseHandler, preCompactHandler, sessionEndHandler, sessionEndTicketPath } from "../../src/hooks/writeMoments.js";
import { processTicketFile } from "../../src/cli/worker.js";
import { HOOK_HANDLERS, type HookContext } from "../../src/cli/hook.js";
import "../../src/hooks/handlers.js";

/** Milliseconds spent filtering, measured around the real runInterruptible. */
const filtering = vi.hoisted(() => ({ ms: 0 }));
vi.mock("../../src/hooks/deadline.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/hooks/deadline.js")>();
  return {
    ...actual,
    runInterruptible: <T>(timeoutMs: number, fn: () => T): T | undefined => {
      const startedAt = performance.now();
      try {
        return actual.runInterruptible(timeoutMs, fn);
      } finally {
        filtering.ms += performance.now() - startedAt;
      }
    },
  };
});

/** TS-15: the owner's capture filters run on mechanical hook captures, after built-in redaction (LLD Write path 6.1 step 4b). */

const HOST = "build.internal.example";
const FILTERS = `
[[capture_filters]]
pattern = "(?i)build\\\\.internal\\\\.example"
replace = "internal-host"

[[capture_filters]]
pattern = "internal-host"
replace = "[host]"
`;
const BAD_FILTERS = `
[[capture_filters]]
pattern = "fine"
replace = "ok"

[[capture_filters]]
pattern = "private-name("
replace = "x"
`;

function writeConfig(extra: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-capture-config-")), "config.toml");
  writeFileSync(path, `[node]\nname = "air"\nrole = "home"\n${extra}`);
  return path;
}

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "ctxd-capture-data-"));
  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  const nodeId = newId();
  const scopeId = newId();
  const clientId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(scopeId, at);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'claude-code', 'anthropic', ?, ?, ?)").run(clientId, nodeId, newId(), at);
  db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(
    clientId,
    scopeId,
    new Date(Date.now() + 86_400_000).toISOString(),
  );

  const repo = mkdtempSync(join(tmpdir(), "ctxd-capture-repo-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "fix-BUILD.internal.example");
  git("commit", "-q", "--allow-empty", "-m", "initial"); // the first commit lists no files
  writeFileSync(join(repo, `${HOST}.md`), "x");
  git("add", ".");
  git("commit", "-q", "-m", `point at ${HOST}`);
  writeFileSync(join(repo, `${HOST}.log`), "x");

  const ctx = (configPath: string, overrides: Partial<HookContext> = {}): HookContext => ({
    db,
    nodeId,
    clientId,
    clientName: "claude-code",
    adapter: CLAUDE_CODE_ADAPTER,
    event: "post-tool-use",
    sessionRef: "claude-code:s1",
    scope: "notes",
    scopeNotice: null,
    input: { cwd: repo, tool_name: "Bash", tool_input: { command: "git commit -m work" }, last_assistant_message: `deployed to ${HOST}` },
    dataDir,
    config: undefined,
    configPath,
    ...overrides,
  });
  const journal = () => db.prepare("SELECT title, summary, body FROM entries WHERE kind = 'journal'").all() as { title: string; summary: string; body: string }[];
  const checkpoint = () => readFileSync(join(dataDir, "sessions", "claude-code-s1.checkpoint.json"), "utf8");
  const handoff = () =>
    writeEntry({ db, clock: new HlcClock(nodeId), nodeId, clientId }, { scope: "notes", kind: "handoff", title: "Handoff", summary: `next: ${HOST}`, body: `agent text about ${HOST}`, request_id: newId() } as never);
  const ticket = () => {
    const path = sessionEndTicketPath(dataDir, "claude-code:s1", Date.now() - 3_600_000);
    mkdirSync(join(dataDir, "sessions"), { recursive: true });
    writeFileSync(path, JSON.stringify({ kind: "session-end", sessionRef: "claude-code:s1", clientName: "claude-code", scope: "notes", cwd: repo, createdAt: at }));
    return path;
  };
  return { db, dataDir, nodeId, clientId, scopeId, repo, ctx, journal, checkpoint, handoff, ticket };
}

describe("TS-15: capture filter helper and config", () => {
  it("TS-15: applies multiple filters in order, each to the previous one's output", () => {
    const config = loadConfig(writeConfig(FILTERS));
    expect(filterCapture("see BUILD.internal.example now", config.capture_filters!)).toBe("see [host] now");
    expect(filterCapture("see BUILD.internal.example now", [...config.capture_filters!].reverse())).toBe("see internal-host now");
  });

  it("TS-15: runs after built-in redaction, and redacts a secret a replacement produces", () => {
    const fake = "AKIA" + "Q".repeat(16);
    expect(filterCapture(`key ${fake}`, [{ pattern: "REDACTED", replace: "hidden" }])).toBe("key [hidden]");
    expect(filterCapture("key HERE", [{ pattern: "HERE", replace: fake }])).toBe("key [REDACTED]");
  });

  it("TS-15: lets a filter table be added to a config that ctxd rewrote", () => {
    const path = writeConfig("");
    writeFileSync(path, stringify(loadConfig(path)));
    writeFileSync(path, `${readFileSync(path, "utf8")}\n${FILTERS}`);
    expect(loadConfig(path).capture_filters).toHaveLength(2);
  });

  it("TS-15: reports a bad pattern by its position, without repeating it", () => {
    let message = "";
    try {
      loadConfig(writeConfig(BAD_FILTERS));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("capture_filters entry 2");
    expect(message).not.toContain("private-name");
  });
});

describe("TS-15: hooks filter what they capture", () => {
  it("TS-15: filters the commit subject and file list", () => {
    const f = setup();
    postToolUseHandler(f.ctx(writeConfig(FILTERS)));
    expect(f.journal()).toEqual([{ title: "point at [host]", summary: "point at [host]", body: "[host].md" }]);
  });

  it("TS-15: filters checkpoint text, using the already parsed config", async () => {
    const f = setup();
    const config = loadConfig(writeConfig(FILTERS));
    await preCompactHandler(f.ctx("", { config, event: "pre-compact" }));
    expect(f.checkpoint()).not.toMatch(/internal\.example/i);
    expect(JSON.parse(f.checkpoint())).toMatchObject({ branch: "fix-[host]", changedFiles: ["[host].log"], lastAssistantMessageExcerpt: "deployed to [host]" });
  });

  it("TS-15: filters session-end journal items and leaves the agent's handoff as written", async () => {
    const f = setup();
    f.handoff();
    await processTicketFile(f.ticket(), f.dataDir, writeConfig(FILTERS));
    const db = openDatabase(join(f.dataDir, "ctxd.db"));
    const bodies = db.prepare("SELECT kind, summary, body FROM entries ORDER BY created_hlc").all() as { kind: string; summary: string; body: string }[];
    expect(bodies[0]).toEqual({ kind: "handoff", summary: `next: ${HOST}`, body: `agent text about ${HOST}` });
    expect(bodies[1]!.body).toContain("Branch: fix-[host]");
    expect(bodies[1]!.body).toContain("Latest handoff: next: [host]");
    db.close();
  });

  it("TS-15: filters the crash sweep's leftover ticket", async () => {
    const f = setup();
    f.ticket();
    // Zero grace: the ticket just written counts as left over.
    await new Promise((r) => setTimeout(r, 20));
    await sweepLeftoverTickets(f.db, f.nodeId, f.dataDir, 0, undefined, writeConfig(FILTERS));
    expect(f.journal()[0]!.body).toContain("Branch: fix-[host]");
  });

  it("TS-15: filters the crash sweep's journal entry for a session that never ended", () => {
    const f = setup();
    f.db
      .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, cwd) VALUES ('claude-code:s1', ?, ?, 'active', ?, ?, ?)")
      .run(f.clientId, f.scopeId, new Date().toISOString(), `0000000000000-0000-${f.nodeId}`, f.repo);
    crashSweep(f.db, f.nodeId, 30, undefined, f.dataDir, loadConfig(writeConfig(FILTERS)).capture_filters);
    expect(f.journal()[0]!.body).toContain("Branch: fix-[host]");
  });
});

describe("TS-15: invalid config at hook time stores no unfiltered captured text", () => {
  it("TS-15: writes a checkpoint without captured text", async () => {
    const f = setup();
    await expect(preCompactHandler(f.ctx(writeConfig(BAD_FILTERS), { event: "pre-compact" }))).resolves.toBeUndefined();
    expect(JSON.parse(f.checkpoint())).toMatchObject({ branch: null, changedFiles: null, lastAssistantMessageExcerpt: null });
  });

  it("TS-15: journals no commit", () => {
    const f = setup();
    expect(postToolUseHandler(f.ctx(writeConfig(BAD_FILTERS)))).toBeUndefined();
    expect(f.journal()).toEqual([]);
  });

  it("TS-15: journals the session end without branch or handoff text", async () => {
    const f = setup();
    f.handoff();
    await processTicketFile(f.ticket(), f.dataDir, writeConfig(BAD_FILTERS));
    const db = openDatabase(join(f.dataDir, "ctxd.db"));
    const { body } = db.prepare("SELECT body FROM entries WHERE kind = 'journal'").get() as { body: string };
    expect(body).toContain("Client: claude-code");
    expect(body).not.toMatch(/Branch|Latest handoff|internal\.example/i);
    db.close();
  });
});

describe("TS-15: a config that cannot be read is not a missing one", () => {
  it("TS-15: no path or no file means no filters", () => {
    expect(loadCaptureFilters(undefined)).toEqual([]);
    expect(loadCaptureFilters(join(tmpdir(), "ctxd-no-such-config.toml"))).toEqual([]);
  });

  it("TS-15: a path that fails for another reason stores no captured text", async () => {
    const loop = join(mkdtempSync(join(tmpdir(), "ctxd-capture-loop-")), "config.toml");
    symlinkSync(loop, loop);
    expect(loadCaptureFilters(loop)).toBeNull();
    const f = setup();
    await preCompactHandler(f.ctx(loop, { event: "pre-compact" }));
    postToolUseHandler(f.ctx(loop));
    expect(f.checkpoint()).not.toMatch(/internal\.example/i);
    expect(f.journal()).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("TS-15: a config in a directory without search permission stores no captured text", () => {
    const path = writeConfig(FILTERS);
    chmodSync(dirname(path), 0o000);
    try {
      expect(loadCaptureFilters(path)).toBeNull();
    } finally {
      chmodSync(dirname(path), 0o700);
    }
  });
});

describe("TS-15: a SessionEnd under an invalid config stays suppressed after the config is fixed", () => {
  /** Runs SessionEnd with an invalid config, then replaces that config with a valid one without filters. */
  async function endThenFix(f: ReturnType<typeof setup>): Promise<{ ticketPath: string; configPath: string }> {
    f.handoff();
    const configPath = writeConfig(BAD_FILTERS);
    let ticketPath = "";
    await sessionEndHandler(f.ctx(configPath, { event: "session-end" }), (path) => void (ticketPath = path));
    renameSync(writeConfig(""), configPath);
    expect(loadCaptureFilters(configPath)).toEqual([]);
    return { ticketPath, configPath };
  }

  it("TS-15: in the worker", async () => {
    const f = setup();
    const { ticketPath, configPath } = await endThenFix(f);
    await processTicketFile(ticketPath, f.dataDir, configPath);
    expect(f.journal()).toHaveLength(1);
    expect(f.journal()[0]!.body).not.toMatch(/Branch|Latest handoff|internal\.example/i);
  });

  it("TS-15: in the leftover-ticket sweep", async () => {
    const f = setup();
    const { configPath } = await endThenFix(f);
    await new Promise((r) => setTimeout(r, 20));
    await sweepLeftoverTickets(f.db, f.nodeId, f.dataDir, 0, undefined, configPath);
    expect(f.journal()).toHaveLength(1);
    expect(f.journal()[0]!.body).not.toMatch(/Branch|Latest handoff|internal\.example/i);
  });

  it("TS-15: a valid config leaves the ticket unmarked", async () => {
    const f = setup();
    let ticketPath = "";
    await sessionEndHandler(f.ctx(writeConfig(FILTERS), { event: "session-end" }), (path) => void (ticketPath = path));
    expect(JSON.parse(readFileSync(ticketPath, "utf8"))).not.toHaveProperty("suppressCapture");
  });
});

describe("TS-15: truncation cannot complete a secret", () => {
  const filterTo = (replace: string) => writeConfig(`[[capture_filters]]\npattern = "HERE"\nreplace = "${replace}"\n`);

  it("TS-15: in the checkpoint excerpt", async () => {
    const f = setup();
    const ctx = f.ctx(filterTo("AKIA" + "Q".repeat(17)), { event: "pre-compact" });
    ctx.input.last_assistant_message = `${" ".repeat(480)}HERE`;
    await preCompactHandler(ctx);
    const excerpt = (JSON.parse(f.checkpoint()) as { lastAssistantMessageExcerpt: string }).lastAssistantMessageExcerpt;
    expect(excerpt.trim()).toBe("[REDACTED]");
    expect(excerpt.length).toBeLessThanOrEqual(500);
  });

  it("TS-15: in the commit summary, which is still journaled", () => {
    const f = setup();
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", `${"x".repeat(178)} HERE`], { cwd: f.repo });
    postToolUseHandler(f.ctx(filterTo("AKIA" + "Q".repeat(30))));
    expect(f.journal()).toHaveLength(1);
    expect(f.journal()[0]!.summary).toBe(`${"x".repeat(178)} [REDACTED]…`);
  });
});

describe("TS-15: a slow pattern cannot hold a hook past its deadline", () => {
  const SLOW = `[[capture_filters]]\npattern = "^(a+)+$"\nreplace = "x"\n`;
  const slowText = `${"a".repeat(5000)}!`;
  afterEach(() => setHookDeadline(undefined));

  it("TS-15: drops only the checkpoint text that ran out of time", async () => {
    const f = setup();
    const ctx = f.ctx(writeConfig(SLOW), { event: "pre-compact" });
    ctx.input.last_assistant_message = slowText;
    const startedAt = Date.now();
    setHookDeadline(startedAt + 1000);
    await expect(preCompactHandler(ctx)).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(JSON.parse(f.checkpoint())).toMatchObject({ branch: "fix-BUILD.internal.example", changedFiles: [`${HOST}.log`], lastAssistantMessageExcerpt: null });
  });

  it("TS-15: journals no commit whose subject ran out of time", () => {
    const f = setup();
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", slowText], { cwd: f.repo });
    const startedAt = Date.now();
    expect(postToolUseHandler(f.ctx(writeConfig(SLOW)))).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(f.journal()).toEqual([]);
  });

  it("TS-15: gives nothing when no time is left or the work throws", () => {
    expect(runInterruptible(200, () => "done")).toBe("done");
    expect(runInterruptible(200, () => { throw new Error("no"); })).toBeUndefined();
    setHookDeadline(Date.now() - 1);
    expect(runInterruptible(200, () => "done")).toBeUndefined();
  });
});

describe("TS-15: the SessionStart sweeps share one filtering limit", () => {
  const SLOW = `[[capture_filters]]\npattern = "^next: (a+)+$"\nreplace = "x"\n`;

  function staleSession(f: ReturnType<typeof setup>): void {
    f.db
      .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, cwd) VALUES ('claude-code:s0', ?, ?, 'active', ?, ?, ?)")
      .run(f.clientId, f.scopeId, new Date().toISOString(), `0000000000000-0000-${f.nodeId}`, f.repo);
  }

  it("TS-15: a stale session and a leftover ticket with slow captures stay inside the sweep deadline together", async () => {
    const f = setup();
    writeEntry({ db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.clientId }, { scope: "notes", kind: "handoff", title: "Handoff", summary: `next: ${"a".repeat(150)}!`, body: "text", request_id: newId() } as never);
    staleSession(f);
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(f.ticket(), old, old);

    filtering.ms = 0;
    await HOOK_HANDLERS["session-start"]!(f.ctx(writeConfig(SLOW), { event: "session-start", flags: new Map([["hooks.session_start", false]]) }));

    expect(f.journal()).toHaveLength(2); // both sweeps did their work
    for (const { body } of f.journal()) expect(body).not.toContain("Latest handoff");
    expect(filtering.ms).toBeGreaterThan(50); // the pattern really was slow
    expect(filtering.ms).toBeLessThan(300); // two separate budgets would spend about 400
  });

  it("TS-15: filters nothing once the sweep's own deadline has passed", () => {
    const f = setup();
    staleSession(f);
    crashSweep(f.db, f.nodeId, 30, undefined, f.dataDir, [], newCaptureBudget(Date.now() - 1));
    expect(f.journal()).toHaveLength(1);
    expect(f.journal()[0]!.body).not.toContain("Branch");
  });
});
