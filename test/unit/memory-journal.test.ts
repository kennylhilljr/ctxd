import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { CtxdError } from "../../src/core/errors.js";
import { runRemember } from "../../src/cli/remember.js";
import { runLog } from "../../src/cli/log.js";
import { printJournal } from "../../src/cli/journal.js";
import { printSignals } from "../../src/cli/signals.js";
import { contextWrite } from "../../src/tools/write.js";
import { assembleBrief } from "../../src/brief/assemble.js";
import { resolveEntry } from "../../src/store/review.js";
import { performSessionEnd, postToolUseHandler } from "../../src/hooks/writeMoments.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";
import type { HookContext } from "../../src/cli/hook.js";
import type { RequestContext } from "../../src/server/context.js";

/**
 * Tests for the M2 memory and journal CLI (SPEC v6 sections 4.3, 11.4, 13): remember, log,
 * journal and signals, built on the existing write path and signal materialization.
 */

process.env.TZ = "UTC";

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-memory-journal-")), "ctxd.db");
  return openDatabase(path, { create: true });
}

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
}

function setup(): Fixture {
  const db = freshDb();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, kind, created_at) VALUES (?, '_me', 'me', ?)").run(newId(), now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(newId(), now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(
    humanId,
    nodeId,
    newId(),
    now(),
  );
  return { db, clock: new HlcClock(nodeId), nodeId, humanId };
}

/** A WriteContext whose clock reports a fixed instant, for entries that need a specific created_hlc. */
function writeCtxAt(f: Fixture, atMs: number): WriteContext {
  return { db: f.db, clock: new HlcClock(f.nodeId, () => atMs), nodeId: f.nodeId, clientId: f.humanId };
}

/** An agent client with a write grant on "notes" (access is default deny for agents; _me is readable by everyone). */
function addAgent(f: Fixture, name: string, vendor: string): string {
  const clientId = newId();
  f.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    clientId,
    name,
    vendor,
    f.nodeId,
    newId(),
    now(),
  );
  const notes = f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'notes'").get() as { scope_id: string };
  f.db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(
    clientId,
    notes.scope_id,
    new Date(Date.now() + 86_400_000).toISOString(),
  );
  return clientId;
}

function requestCtx(f: Fixture, clientId: string, clientName: string, vendor: string): RequestContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId, clientName, vendor, assumedPools: [] };
}

let lines: string[] = [];
let errLines: string[] = [];
beforeEach(() => {
  lines = [];
  errLines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errLines.push(args.join(" "));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("ctxd remember (CLI)", () => {
  it("creates a _me-scoped entry with the given kind, default scope", () => {
    const f = setup();
    runRemember(f.db, "Prefer tabs over spaces in this repo.", "preference", "_me");

    const row = f.db.prepare("SELECT e.kind, e.title, e.body, e.status FROM entries e JOIN scopes s ON s.scope_id = e.scope_id WHERE s.name = '_me'").get() as {
      kind: string;
      title: string;
      body: string;
      status: string;
    };
    expect(row.kind).toBe("preference");
    expect(row.body).toBe("Prefer tabs over spaces in this repo.");
    expect(row.status).toBe("active"); // written by the human client (SPEC v6 section 6 step 6)
    expect(row.title.length).toBeLessThanOrEqual(60);
  });

  it("records a convention or fact when --kind says so", () => {
    const f = setup();
    runRemember(f.db, "Always run npm run typecheck before committing.", "convention", "_me");
    const row = f.db.prepare("SELECT kind FROM entries").get() as { kind: string };
    expect(row.kind).toBe("convention");
  });
});

// MJ-AC-1, agent path: an agent asked to remember a lasting preference writes it to _me through
// context_write; it lands `proposed`, stays out of every brief until the human approves it, and
// then appears in the brief of every client, not only the one that wrote it.
describe("remember through an agent (MJ-AC-1)", () => {
  function preferencesSection(f: Fixture, clientId: string, clientName: string, vendor: string): string | undefined {
    const { brief } = assembleBrief(requestCtx(f, clientId, clientName, vendor), { scope: "notes", size: "normal" }) as { brief: string };
    return brief.split("\n\n").find((s) => s.startsWith("From your preferences:"));
  }

  it("creates a proposed _me preference that every client's brief shows once the human approves it", async () => {
    const f = setup();
    const claudeId = addAgent(f, "claude-code", "anthropic");
    const codexId = addAgent(f, "codex", "openai");

    const written = (await contextWrite(requestCtx(f, claudeId, "claude-code", "anthropic"), {
      scope: "_me",
      kind: "preference",
      title: "Tabs over spaces",
      summary: "Prefer tabs over spaces",
      body: "Prefer tabs over spaces in every repository.",
      request_id: newId(),
    } as never)) as { ref: string; status: string };
    expect(written.status).toBe("proposed");
    const row = f.db.prepare("SELECT e.status, s.name AS scope FROM entries e JOIN scopes s ON s.scope_id = e.scope_id WHERE e.kind = 'preference'").get() as {
      status: string;
      scope: string;
    };
    expect(row).toEqual({ status: "proposed", scope: "_me" });

    // Proposed: no client's brief carries it yet.
    expect(preferencesSection(f, claudeId, "claude-code", "anthropic")).toBeUndefined();
    expect(preferencesSection(f, codexId, "codex", "openai")).toBeUndefined();

    resolveEntry({ db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: f.humanId }, written.ref);

    for (const [clientId, name, vendor] of [
      [claudeId, "claude-code", "anthropic"],
      [codexId, "codex", "openai"],
      [f.humanId, "human", "human"],
    ] as const) {
      expect(preferencesSection(f, clientId, name, vendor), name).toContain("- Prefer tabs over spaces");
    }
  });
});

describe("ctxd log (CLI)", () => {
  it("creates a journal entry with the given significance in the named scope", () => {
    const f = setup();
    runLog(f.db, "Shipped the sync property tests.", "milestone", "notes");

    const row = f.db.prepare("SELECT kind, significance, body, status FROM entries").get() as {
      kind: string;
      significance: string;
      body: string;
      status: string;
    };
    expect(row.kind).toBe("journal");
    expect(row.significance).toBe("milestone");
    expect(row.body).toBe("Shipped the sync property tests.");
  });

  it("rejects a body over 1,000 characters with a clear error", () => {
    const f = setup();
    const tooLong = "x".repeat(1001);
    expect(() => runLog(f.db, tooLong, "routine", "notes")).toThrow(CtxdError);
    expect(() => runLog(f.db, tooLong, "routine", "notes")).toThrow(/1,000 characters/);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
  });

  it("accepts a body of exactly 1,000 characters", () => {
    const f = setup();
    const exact = "x".repeat(1000);
    expect(() => runLog(f.db, exact, "routine", "notes")).not.toThrow();
  });

  it("--resolves adds a resolved link to the given entry", () => {
    const f = setup();
    const blocker = writeEntry(writeCtxAt(f, Date.now()), {
      scope: "notes",
      kind: "journal",
      title: "Blocked",
      body: "Waiting on the fixture.",
      significance: "blocker",
      request_id: newId(),
    } as never);
    if ("held" in blocker) throw new Error("unexpected hold");

    runLog(f.db, "Fixture landed.", "routine", "notes", blocker.ref);

    const rel = f.db.prepare("SELECT type, target FROM relations WHERE type = 'resolved'").get() as { type: string; target: string };
    expect(rel.type).toBe("resolved");
    expect(rel.target).toBe(blocker.ref);
  });

  it("rejects an unparseable --resolves reference", () => {
    const f = setup();
    expect(() => runLog(f.db, "Fixed something.", "routine", "notes", "not-a-ref")).toThrow(/Invalid --resolves/);
  });
});

describe("ctxd journal (CLI)", () => {
  it("filters entries by --day, a single calendar day", () => {
    const f = setup();
    const dayStart = Date.parse("2026-10-18T00:00:00Z");
    writeEntry(writeCtxAt(f, Date.parse("2026-10-17T12:00:00Z")), {
      scope: "notes", kind: "journal", title: "J", body: "Yesterday entry.", request_id: newId(),
    } as never);
    writeEntry(writeCtxAt(f, dayStart + 8 * 3_600_000), {
      scope: "notes", kind: "journal", title: "J", body: "Today entry.", request_id: newId(),
    } as never);
    writeEntry(writeCtxAt(f, Date.parse("2026-10-19T01:00:00Z")), {
      scope: "notes", kind: "journal", title: "J", body: "Tomorrow entry.", request_id: newId(),
    } as never);

    printJournal(f.db, "notes", "2026-10-18", undefined);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Today entry.");
  });

  // MJ-AC-2: the day view shows that day's session summaries and commits, as the hooks write them
  // (SessionEnd's mechanical entry, PostToolUse's commit entry), in time order regardless of the
  // order they were written in, and nothing from the days either side.
  it("shows a day's session summaries and commits in time order (MJ-AC-2)", () => {
    const f = setup();
    const agentId = addAgent(f, "claude-code", "anthropic");
    const notesId = (f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'notes'").get() as { scope_id: string }).scope_id;
    const repo = mkdtempSync(join(tmpdir(), "ctxd-memory-journal-repo-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
    const commit = (subject: string, file: string) => {
      writeFileSync(join(repo, file), subject);
      git("add", file);
      git("commit", "-m", subject, "-q");
    };
    git("init", "-q");
    git("commit", "--allow-empty", "-m", "initial commit", "-q");

    const hookCtx = (sessionRef: string): HookContext => ({
      db: f.db,
      nodeId: f.nodeId,
      clientId: agentId,
      clientName: "claude-code",
      adapter: CLAUDE_CODE_ADAPTER,
      event: "post-tool-use",
      sessionRef,
      scope: "notes",
      scopeNotice: null,
      input: { cwd: repo, tool_name: "Bash", tool_input: { command: "git commit -m 'work'" } },
      dataDir: "",
      config: undefined,
    });
    const endSession = (sessionRef: string) =>
      performSessionEnd({ db: f.db, nodeId: f.nodeId, clientId: agentId, clientName: "claude-code", sessionRef, scope: "notes", scopeId: notesId, cwd: repo, startedAtMs: null });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Written in time order: a local event's hlc follows the largest stored hlc (Spec 7.3, #206),
      // so setting this node's clock back cannot date an entry before one it already wrote.
      vi.setSystemTime(Date.parse("2026-10-17T22:00:00Z"));
      endSession("claude-code:s0");
      vi.setSystemTime(Date.parse("2026-10-18T09:00:00Z"));
      endSession("claude-code:s1");
      commit("Add the sync property tests (v2.1, retry-safe)", "sync-property.test.ts");
      vi.setSystemTime(Date.parse("2026-10-18T10:30:00Z"));
      postToolUseHandler(hookCtx("claude-code:s1"));
      commit("Fix the flaky retry test", "flaky-retry.test.ts");
      vi.setSystemTime(Date.parse("2026-10-18T14:00:00Z"));
      postToolUseHandler(hookCtx("claude-code:s2"));
      vi.setSystemTime(Date.parse("2026-10-18T17:00:00Z"));
      endSession("claude-code:s2");
      commit("Next day work", "next-day");
      vi.setSystemTime(Date.parse("2026-10-19T08:00:00Z"));
      postToolUseHandler(hookCtx("claude-code:s3"));
    } finally {
      vi.useRealTimers();
    }

    printJournal(f.db, "notes", "2026-10-18", undefined);
    expect(lines).toHaveLength(4);
    expect(lines.every((l) => l.startsWith("2026-10-18  routine      notes  "))).toBe(true);
    // A session's line is its summary: client, duration and changed-file count (#217). Duration is
    // unknown here (no session start recorded); the tree is clean, so no files are changed.
    expect(lines[0]).toBe("2026-10-18  routine      notes  Session ended: claude-code, duration unknown, 0 changed files");
    // A commit's line is its full subject, punctuation included, not its first changed file (#217).
    expect(lines[1]).toBe("2026-10-18  routine      notes  Add the sync property tests (v2.1, retry-safe)");
    expect(lines[2]).toBe("2026-10-18  routine      notes  Fix the flaky retry test");
    expect(lines[3]).toBe("2026-10-18  routine      notes  Session ended: claude-code, duration unknown, 0 changed files");
    // The two entry types are the hooks' own: each commit line's entry points at its commit, a session summary's does not.
    const dayEntries = f.db
      .prepare(
        `SELECT e.title, (SELECT COUNT(*) FROM relations r WHERE r.entry_id = e.entry_id AND r.type = 'points_to' AND r.target LIKE 'commit:%') AS commits
         FROM entries e WHERE e.kind = 'journal' AND e.scope_id = ? ORDER BY e.created_hlc`,
      )
      .all(notesId) as { title: string; commits: number }[];
    expect(dayEntries.slice(1, 5)).toEqual([
      { title: "Session ended: claude-code", commits: 0 },
      { title: "Add the sync property tests (v2.1, retry-safe)", commits: 1 },
      { title: "Fix the flaky retry test", commits: 1 },
      { title: "Session ended: claude-code", commits: 0 },
    ]);
  });

  it("includes the last millisecond of the day and excludes the first millisecond of the next (day boundary)", () => {
    const f = setup();
    writeEntry(writeCtxAt(f, Date.parse("2026-10-18T23:59:59.999Z")), {
      scope: "notes", kind: "journal", title: "J", body: "Last ms of day.", request_id: newId(),
    } as never);
    writeEntry(writeCtxAt(f, Date.parse("2026-10-19T00:00:00.000Z")), {
      scope: "notes", kind: "journal", title: "J", body: "First ms of next day.", request_id: newId(),
    } as never);

    printJournal(f.db, "notes", "2026-10-18", undefined);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Last ms of day.");
  });

  it("filters entries by --since, a relative age", () => {
    const f = setup();
    const nowMs = Date.now();
    writeEntry(writeCtxAt(f, nowMs - 10 * 86_400_000), {
      scope: "notes", kind: "journal", title: "J", body: "Ten days ago.", request_id: newId(),
    } as never);
    writeEntry(writeCtxAt(f, nowMs - 1 * 86_400_000), {
      scope: "notes", kind: "journal", title: "J", body: "One day ago.", request_id: newId(),
    } as never);

    printJournal(f.db, "notes", undefined, "2d");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("One day ago.");
  });

  it("reads across every scope when none is given", () => {
    const f = setup();
    writeEntry(writeCtxAt(f, Date.now()), { scope: "notes", kind: "journal", title: "InNotes", body: "x", request_id: newId() } as never);
    writeEntry(writeCtxAt(f, Date.now()), { scope: "_me", kind: "journal", title: "InMe", body: "x", request_id: newId() } as never);

    printJournal(f.db, undefined, undefined, undefined);
    expect(lines).toHaveLength(2);
  });

  it("rejects both --day and --since together", () => {
    const f = setup();
    expect(() => printJournal(f.db, "notes", "2026-10-18", "2d")).toThrow(/either --day or --since/);
  });
});

describe("ctxd signals (CLI)", () => {
  it("lists an open blocker signal, materialized automatically by the write path", () => {
    const f = setup();
    const blocker = writeEntry(writeCtxAt(f, Date.now()), {
      scope: "notes",
      kind: "journal",
      title: "Blocked",
      body: "Waiting on the test fixture.",
      significance: "blocker",
      request_id: newId(),
    } as never);
    if ("held" in blocker) throw new Error("unexpected hold");

    // Sanity check (per the task): confirm the signal row exists before asserting on the CLI output.
    const row = f.db.prepare("SELECT source, resolved_hlc FROM signals WHERE entry_id = ?").get(blocker.id) as
      | { source: string; resolved_hlc: string | null }
      | undefined;
    expect(row).toBeDefined();
    expect(row?.source).toBe("journal");
    expect(row?.resolved_hlc).toBeNull();

    printSignals(f.db, "notes");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("BLOCKER");
    expect(lines[0]).toContain(blocker.ref);
  });

  it("excludes a signal once it is resolved by a later entry", () => {
    const f = setup();
    const blocker = writeEntry(writeCtxAt(f, Date.now()), {
      scope: "notes",
      kind: "journal",
      title: "Blocked",
      body: "Waiting on the test fixture.",
      significance: "blocker",
      request_id: newId(),
    } as never);
    if ("held" in blocker) throw new Error("unexpected hold");

    writeEntry(writeCtxAt(f, Date.now() + 1000), {
      scope: "notes",
      kind: "journal",
      title: "Fixed",
      body: "Fixture landed.",
      links: [{ type: "resolved", ref: blocker.ref }],
      request_id: newId(),
    } as never);

    const row = f.db.prepare("SELECT resolved_hlc FROM signals WHERE entry_id = ?").get(blocker.id) as { resolved_hlc: string | null };
    expect(row.resolved_hlc).not.toBeNull();

    printSignals(f.db, "notes");
    expect(lines).toEqual(["No open signals."]);
  });

  it("reads across every scope when none is given", () => {
    const f = setup();
    writeEntry(writeCtxAt(f, Date.now()), {
      scope: "notes", kind: "journal", title: "Blocked", body: "x", significance: "incident", request_id: newId(),
    } as never);

    printSignals(f.db, undefined);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("INCIDENT");
  });
});
