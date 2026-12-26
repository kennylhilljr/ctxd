import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import {
  performSessionEnd,
  preCompactHandler,
  sessionSummary,
  sessionEndHandler,
  stopHandler,
  postToolUseHandler,
  type SessionEndParams,
  type SessionEndTicket,
} from "../../src/hooks/writeMoments.js";
import { handleClaim } from "../../src/store/claim.js";
import { printJournal } from "../../src/cli/journal.js";
import { localDate } from "../../src/core/dates.js";
import { dispatchWithDb, type HookContext } from "../../src/cli/hook.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";

/** Tests for write moments W1 to W4 (PRD-hooks-v5 7.3): the mechanical PreCompact/Stop/SessionEnd/PostToolUse hooks. */

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-write-moments-")), "ctxd.db");
  return openDatabase(path, { create: true });
}

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  nodeId: string;
  clientId: string;
  scopeId: string;
  dataDir: string;
}

function setup(): Fixture {
  const db = freshDb();
  const dataDir = mkdtempSync(join(tmpdir(), "ctxd-write-moments-data-"));
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  const scopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(scopeId, now());
  const clientId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'claude-code', 'anthropic', ?, ?, ?)").run(
    clientId,
    nodeId,
    newId(),
    now(),
  );
  // Access is default deny: a non-human client needs an explicit grant (see read-moments.test.ts).
  db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(
    clientId,
    scopeId,
    new Date(Date.now() + 86_400_000).toISOString(),
  );
  return { db, nodeId, clientId, scopeId, dataDir };
}

function initSession(f: Fixture, sessionRef: string): void {
  f.db
    .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc) VALUES (?, ?, ?, 'active', ?, ?)")
    .run(sessionRef, f.clientId, f.scopeId, new Date(Date.now() - 10 * 60_000).toISOString(), `0000000000000-0000-${f.nodeId}`);
}

function baseCtx(f: Fixture, overrides: Partial<HookContext>): HookContext {
  return {
    db: f.db,
    nodeId: f.nodeId,
    clientId: f.clientId,
    clientName: "claude-code",
    adapter: CLAUDE_CODE_ADAPTER,
    event: "stop",
    sessionRef: "claude-code:s1",
    scope: null,
    scopeNotice: null,
    input: {},
    dataDir: f.dataDir,
    config: undefined,
    ...overrides,
  };
}

function initGitRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "ctxd-write-moments-repo-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial commit", "-q");
  return repo;
}

describe("preCompactHandler (W2)", () => {
  it("writes a checkpoint file and never produces output", async () => {
    const f = setup();
    const repo = initGitRepo();
    const result = await preCompactHandler(baseCtx(f, { event: "pre-compact", input: { cwd: repo } }));
    expect(result).toBeUndefined();

    const checkpointPath = join(f.dataDir, "sessions", "claude-code-s1.checkpoint.json");
    expect(existsSync(checkpointPath)).toBe(true);
    const checkpoint = JSON.parse(readFileSync(checkpointPath, "utf8")) as { head: string | null; branch: string | null };
    expect(checkpoint.head).toMatch(/^[0-9a-f]{40}$/);
  });

  it("hooks.checkpoint off (PRD-feature-flags-v1): writes no checkpoint file", async () => {
    const f = setup();
    const repo = initGitRepo();
    const result = await preCompactHandler(
      baseCtx(f, { event: "pre-compact", input: { cwd: repo }, flags: new Map([["hooks.checkpoint", false]]) }),
    );
    expect(result).toBeUndefined();
    expect(existsSync(join(f.dataDir, "sessions", "claude-code-s1.checkpoint.json"))).toBe(false);
  });
});

describe("stopHandler (W1)", () => {
  it("writes a checkpoint and returns no block when there is no scope", async () => {
    const f = setup();
    const repo = initGitRepo();
    const result = await stopHandler(baseCtx(f, { scope: null, input: { cwd: repo } }));
    expect(result).toBeUndefined();
    expect(existsSync(join(f.dataDir, "sessions", "claude-code-s1.checkpoint.json"))).toBe(true);
  });

  it("blocks once the turns threshold is reached, then the loop guard stops a second block", async () => {
    const f = setup();
    const repo = initGitRepo();
    const ctx = baseCtx(f, {
      scope: "notes",
      config: { nudge: { enabled: true, min_minutes_between: 30, turns_threshold: 1, completion_markers: ["done"] } } as HookContext["config"],
      input: { cwd: repo, last_assistant_message: "still working" },
    });

    const first = await stopHandler(ctx);
    expect(first?.block?.reason).toMatch(/context_handoff/);

    // The client's own "stop hook active" flag simulates the loop guard on the very next call.
    const second = await stopHandler(baseCtx(f, { ...ctx, input: { cwd: repo, stop_hook_active: true } }));
    expect(second).toBeUndefined();
  });

  it("does not block when nudging is disabled", async () => {
    const f = setup();
    const repo = initGitRepo();
    const ctx = baseCtx(f, {
      scope: "notes",
      config: { nudge: { enabled: false, min_minutes_between: 30, turns_threshold: 1, completion_markers: [] } } as HookContext["config"],
      input: { cwd: repo },
    });
    expect(await stopHandler(ctx)).toBeUndefined();
  });

  it("hooks.nudge off (PRD-feature-flags-v1): never blocks even past the turns threshold, but still checkpoints", async () => {
    const f = setup();
    const repo = initGitRepo();
    const ctx = baseCtx(f, {
      scope: "notes",
      config: { nudge: { enabled: true, min_minutes_between: 30, turns_threshold: 1, completion_markers: ["done"] } } as HookContext["config"],
      input: { cwd: repo, last_assistant_message: "still working" },
      flags: new Map([["hooks.nudge", false]]),
    });
    expect(await stopHandler(ctx)).toBeUndefined();
    expect(existsSync(join(f.dataDir, "sessions", "claude-code-s1.checkpoint.json"))).toBe(true);
  });
});

function sessionEndParams(f: Fixture, overrides: Partial<SessionEndParams> = {}): SessionEndParams {
  return {
    db: f.db,
    nodeId: f.nodeId,
    clientId: f.clientId,
    clientName: "claude-code",
    sessionRef: "claude-code:s1",
    scope: "notes",
    scopeId: f.scopeId,
    cwd: "",
    startedAtMs: null,
    ...overrides,
  };
}

describe("sessionEndHandler (W3, SPEC 9.7): writes a ticket and spawns ctxd worker, rather than doing the work inline", () => {
  it("writes a session-end ticket naming the scope and cwd, and spawns a worker for it", async () => {
    const f = setup();
    const repo = initGitRepo();
    initSession(f, "claude-code:s1");
    let spawnedArgs: [string, string, string] | undefined;
    const fakeSpawn = (ticketPath: string, dataDir: string, configPath: string): void => {
      spawnedArgs = [ticketPath, dataDir, configPath];
    };

    const result = await sessionEndHandler(baseCtx(f, { event: "session-end", scope: "notes", input: { cwd: repo } }), fakeSpawn);
    expect(result).toBeUndefined();

    expect(spawnedArgs).toBeDefined();
    const [ticketPath, dataDir] = spawnedArgs!;
    expect(dataDir).toBe(f.dataDir);
    expect(existsSync(ticketPath)).toBe(true);
    const ticket = JSON.parse(readFileSync(ticketPath, "utf8")) as SessionEndTicket;
    expect(ticket.kind).toBe("session-end");
    expect(ticket.sessionRef).toBe("claude-code:s1");
    expect(ticket.clientName).toBe("claude-code");
    expect(ticket.scope).toBe("notes");
    expect(ticket.cwd).toBe(repo);

    // No work happens inline; that is performSessionEnd's job once ctxd worker picks the ticket up.
    const row = f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE scope_id = ? AND kind = 'journal'").get(f.scopeId) as { n: number };
    expect(row.n).toBe(0);
  });

  it("writes no ticket and spawns nothing without a bound scope", async () => {
    const f = setup();
    let spawned = false;
    const fakeSpawn = (): void => {
      spawned = true;
    };
    expect(await sessionEndHandler(baseCtx(f, { event: "session-end", scope: null }), fakeSpawn)).toBeUndefined();
    expect(spawned).toBe(false);
  });
});

describe("performSessionEnd (W3, SPEC 9.7): the work a session-end ticket defers onto ctxd worker", () => {
  it("writes a mechanical journal entry with client, branch, HEAD and changed-file count", () => {
    const f = setup();
    const repo = initGitRepo();
    writeFileSync(join(repo, "untracked.txt"), "x");
    initSession(f, "claude-code:s1");

    performSessionEnd(sessionEndParams(f, { cwd: repo }));

    const row = f.db.prepare("SELECT title, body, significance, tags FROM entries WHERE scope_id = ? AND kind = 'journal'").get(f.scopeId) as {
      title: string;
      body: string;
      significance: string;
      tags: string;
    };
    expect(row.title).toBe("Session ended: claude-code");
    expect(row.body).toContain("Client: claude-code");
    expect(row.body).toContain("Changed files: 1");
    expect(row.significance).toBe("routine");
    expect(JSON.parse(row.tags)).toEqual(["auto"]);
  });
});

describe("performSessionEnd's mechanical claim release (M2 slice 9)", () => {
  function claimWithBaseHead(f: Fixture, sessionRef: string, head: string): string {
    f.db
      .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, head) VALUES (?, ?, ?, 'active', ?, ?, ?)")
      .run(sessionRef, f.clientId, f.scopeId, now(), now(), head);
    const result = handleClaim(
      { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.clientId },
      { scope: "notes", action: "claim", title: "Task", ttl_minutes: 120, session: sessionRef } as never,
    ) as { lease: { task_id: string } };
    return result.lease.task_id;
  }

  function leaseState(f: Fixture, taskId: string): string {
    return (f.db.prepare("SELECT state FROM leases WHERE task_id = ?").get(taskId) as { state: string }).state;
  }

  it("releases a lease whose work is committed and the tree is clean", () => {
    const f = setup();
    const repo = initGitRepo();
    const taskId = claimWithBaseHead(f, "claude-code:s1", execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim());

    execFileSync("git", ["commit", "--allow-empty", "-m", "more work", "-q"], { cwd: repo });
    performSessionEnd(sessionEndParams(f, { cwd: repo }));

    expect(leaseState(f, taskId)).toBe("released");
  });

  it("leaves a lease active when the working tree is still dirty", () => {
    const f = setup();
    const repo = initGitRepo();
    const taskId = claimWithBaseHead(f, "claude-code:s1", execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim());

    execFileSync("git", ["commit", "--allow-empty", "-m", "more work", "-q"], { cwd: repo });
    writeFileSync(join(repo, "dirty.txt"), "uncommitted");
    performSessionEnd(sessionEndParams(f, { cwd: repo }));

    expect(leaseState(f, taskId)).toBe("active");
  });

  it("leaves a lease active when HEAD has not moved past base_head", () => {
    const f = setup();
    const repo = initGitRepo();
    const taskId = claimWithBaseHead(f, "claude-code:s1", execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim());

    performSessionEnd(sessionEndParams(f, { cwd: repo }));

    expect(leaseState(f, taskId)).toBe("active");
  });

  it("claims.mechanical_release off (PRD-feature-flags-v1): a committed, clean lease stays active, but the journal entry still writes", () => {
    const f = setup();
    const repo = initGitRepo();
    const taskId = claimWithBaseHead(f, "claude-code:s1", execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim());

    execFileSync("git", ["commit", "--allow-empty", "-m", "more work", "-q"], { cwd: repo });
    performSessionEnd(sessionEndParams(f, { cwd: repo, flags: new Map([["claims.mechanical_release", false]]) }));

    expect(leaseState(f, taskId)).toBe("active");
    const row = f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE scope_id = ? AND kind = 'journal'").get(f.scopeId) as { n: number };
    expect(row.n).toBe(1);
  });
});

describe("postToolUseHandler (W4)", () => {
  it("ignores a non-Bash tool call", () => {
    const f = setup();
    const result = postToolUseHandler(baseCtx(f, { event: "post-tool-use", scope: "notes", input: { tool_name: "Read", tool_input: { file_path: "x" } } }));
    expect(result).toBeUndefined();
  });

  it("ignores a Bash call that is not a git commit", () => {
    const f = setup();
    const result = postToolUseHandler(
      baseCtx(f, { event: "post-tool-use", scope: "notes", input: { tool_name: "Bash", tool_input: { command: "echo hi" } } }),
    );
    expect(result).toBeUndefined();
  });

  it("journals a successful git commit, linked to its sha, and is idempotent on replay", () => {
    const f = setup();
    const repo = initGitRepo();

    const ctx = baseCtx(f, {
      event: "post-tool-use",
      scope: "notes",
      input: { cwd: repo, tool_name: "Bash", tool_input: { command: "git commit -am 'done'" } },
    });
    expect(postToolUseHandler(ctx)).toBeUndefined();

    const rows = f.db.prepare("SELECT title FROM entries WHERE scope_id = ? AND kind = 'journal'").all(f.scopeId) as { title: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).toBe("initial commit");

    const links = f.db.prepare("SELECT target FROM relations WHERE type = 'points_to'").all() as { target: string }[];
    expect(links).toHaveLength(1);
    expect(links[0]!.target).toMatch(/^commit:[0-9a-f]{40}$/);

    // Same HEAD, another PostToolUse call (e.g. a second unrelated git command): no duplicate.
    postToolUseHandler(ctx);
    const after = f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE scope_id = ? AND kind = 'journal'").get(f.scopeId) as { n: number };
    expect(after.n).toBe(1);
  });
});

describe("HK-AC-8: the journal day view after three commits and two ended sessions", () => {
  it("shows five auto entries for the day", () => {
    const f = setup();
    const repo = initGitRepo();
    const commitAndJournal = (subject: string | null): void => {
      if (subject) execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", subject, "-q"], { cwd: repo });
      postToolUseHandler(baseCtx(f, { event: "post-tool-use", scope: "notes", input: { cwd: repo, tool_name: "Bash", tool_input: { command: "git commit -m 'work'" } } }));
    };
    commitAndJournal(null); // the repository's first commit, "initial commit"
    commitAndJournal("second commit");
    commitAndJournal("third commit");
    for (const sessionRef of ["claude-code:day-1", "claude-code:day-2"]) {
      initSession(f, sessionRef);
      performSessionEnd(sessionEndParams(f, { sessionRef, cwd: repo }));
    }

    const journal = f.db
      .prepare("SELECT title, summary, tags FROM entries WHERE scope_id = ? AND kind = 'journal' ORDER BY created_hlc ASC")
      .all(f.scopeId) as { title: string; summary: string; tags: string }[];
    expect(journal.map((e) => e.title)).toEqual(["initial commit", "second commit", "third commit", "Session ended: claude-code", "Session ended: claude-code"]);
    for (const row of journal) expect(JSON.parse(row.tags)).toContain("auto");

    const { year, month, day } = localDate(Date.now());
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      expect(printJournal(f.db, "notes", `${year}-${month}-${day}`, undefined)).toBe(0);
    } finally {
      log.mockRestore();
    }
    // The day view prints one line per entry, ending with its summary: exactly the five auto entries, in order.
    expect(lines).toHaveLength(5);
    lines.forEach((line, i) => expect(line.endsWith(`  notes  ${journal[i]!.summary}`)).toBe(true));
  });
});

describe("regression: a pool-granted scope is reachable via the client's issued persona token", () => {
  it("performSessionEnd's mechanical journal write applies, not held, for a pool-only grant", () => {
    // Same root cause as read-moments.test.ts's regression test: buildWriteContext (formerly
    // writeCtxOf) had no assumedPools lookup, so a client onboarded via `ctxd pool grant` +
    // `ctxd persona issue` (not `ctxd grant`) silently got its mechanical SessionEnd journal
    // entry held for review instead of applied, since the pool grant never counted.
    const f = setup();
    const repo = initGitRepo();
    initSession(f, "claude-code:s1");
    f.db.prepare("DELETE FROM client_grants WHERE client_id = ?").run(f.clientId); // this scope is reachable through the pool grant alone
    f.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
    f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${f.clientId}`);
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(f.scopeId);
    f.db
      .prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, '[\"pool-dev\"]', ?, ?)")
      .run(newId(), f.clientId, f.nodeId, now());

    performSessionEnd(sessionEndParams(f, { cwd: repo }));

    const row = f.db.prepare("SELECT status FROM entries WHERE scope_id = ? AND kind = 'journal'").get(f.scopeId) as { status: string } | undefined;
    expect(row?.status).toBe("active"); // "held" or undefined (never applied) would both mean the regression is back
  });
});

describe("MJ-AC-2: hook journal entries carry a summary the day view can print (#217)", () => {
  const summaryOf = (f: Fixture, title: string): string =>
    (f.db.prepare("SELECT summary FROM entries WHERE scope_id = ? AND kind = 'journal' AND title = ?").get(f.scopeId, title) as { summary: string }).summary;

  it("a SessionEnd entry's summary names the client, duration and changed-file count", () => {
    const f = setup();
    const repo = initGitRepo();
    writeFileSync(join(repo, "a.ts"), "x");
    writeFileSync(join(repo, "b.ts"), "y");
    initSession(f, "claude-code:s1");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.parse("2026-10-18T10:42:00Z"));
      performSessionEnd(sessionEndParams(f, { cwd: repo, startedAtMs: Date.parse("2026-10-18T10:00:00Z") }));
    } finally {
      vi.useRealTimers();
    }
    expect(summaryOf(f, "Session ended: claude-code")).toBe("Session ended: claude-code, 42 min, 2 changed files");
  });

  it("formats zero and one changed files, and unknown duration or Git metadata", () => {
    expect(sessionSummary("claude-code", 5, [])).toBe("Session ended: claude-code, 5 min, 0 changed files");
    expect(sessionSummary("claude-code", 5, ["a.ts"])).toBe("Session ended: claude-code, 5 min, 1 changed file");
    expect(sessionSummary("codex", null, null)).toBe("Session ended: codex, duration unknown, changed files unknown");
    // Outside a Git repository the changed-file count is unknown, and no start time means no duration.
    const f = setup();
    performSessionEnd(sessionEndParams(f, { cwd: mkdtempSync(join(tmpdir(), "ctxd-no-git-")) }));
    expect(summaryOf(f, "Session ended: claude-code")).toBe("Session ended: claude-code, duration unknown, changed files unknown");
  });

  it("a commit entry's summary is its full subject, also for a root commit with no file list, and replay adds nothing", () => {
    const f = setup();
    const repo = initGitRepo(); // root commit "initial commit", no files
    const ctx = baseCtx(f, { event: "post-tool-use", scope: "notes", input: { cwd: repo, tool_name: "Bash", tool_input: { command: "git commit -m 'work'" } } });
    postToolUseHandler(ctx);
    expect(summaryOf(f, "initial commit")).toBe("initial commit");

    writeFileSync(join(repo, "src.config.ts"), "x");
    execFileSync("git", ["add", "src.config.ts"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "Fix parser. Handle v1.2 input!"], { cwd: repo });
    postToolUseHandler(ctx);
    postToolUseHandler(ctx);
    expect(summaryOf(f, "Fix parser. Handle v1.2 input!")).toBe("Fix parser. Handle v1.2 input!");
    const n = f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE scope_id = ? AND kind = 'journal'").get(f.scopeId) as { n: number };
    expect(n.n).toBe(2);
  });
});

import "../../src/hooks/handlers.js"; // registers the handlers dispatchWithDb runs

describe("NFR-3, HK-6: the Stop and PreCompact handlers start few git processes", () => {
  /** Runs `fn` with a `git` first on PATH that logs each call and then runs the real one. */
  async function gitCalls(fn: () => Promise<unknown>): Promise<string[]> {
    const bin = mkdtempSync(join(tmpdir(), "ctxd-write-moments-bin-"));
    const log = join(bin, "calls.log");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      await fn();
    } finally {
      vi.unstubAllEnvs();
    }
    return readFileSync(log, "utf8").trim().split("\n");
  }

  it("reads HEAD once, with the branch, and still records both", async () => {
    const f = setup();
    const repo = initGitRepo();
    execFileSync("git", ["checkout", "-q", "-b", "work"], { cwd: repo });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const checkpoint = () => JSON.parse(readFileSync(join(f.dataDir, "sessions", "claude-code-s1.checkpoint.json"), "utf8")) as { head: string | null; branch: string | null };

    const stop = await gitCalls(() => stopHandler(baseCtx(f, { scope: "notes", input: { cwd: repo } })));
    expect(stop.filter((c) => c.startsWith("rev-parse"))).toHaveLength(1);
    expect(stop).toHaveLength(3); // and the two status forms: the checkpoint's files and the fingerprint
    expect(checkpoint()).toMatchObject({ head, branch: "work" });

    execFileSync("git", ["checkout", "-q", "--detach"], { cwd: repo });
    const compact = await gitCalls(() => preCompactHandler(baseCtx(f, { event: "pre-compact", input: { cwd: repo } })));
    expect(compact).toHaveLength(2);
    expect(checkpoint()).toMatchObject({ head, branch: null }); // detached
  });

  it("a dispatched Stop or PreCompact reads HEAD once for the session row and the checkpoint", async () => {
    const f = setup();
    const repo = initGitRepo();
    execFileSync("git", ["checkout", "-q", "-b", "work"], { cwd: repo });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const input = { session_id: "s1", cwd: repo };
    for (const [event, calls] of [["stop", 3], ["pre-compact", 2]] as const) {
      const git = await gitCalls(() => dispatchWithDb(f.db, event, CLAUDE_CODE_ADAPTER, "claude-code", "notes", repo, input, {}, f.dataDir));
      expect(git, event).toHaveLength(calls);
      expect(JSON.parse(readFileSync(join(f.dataDir, "sessions", "claude-code-s1.checkpoint.json"), "utf8")), event).toMatchObject({ head, branch: "work" });
    }
  });
});
