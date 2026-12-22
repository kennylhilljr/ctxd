import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { handleClaim } from "../../src/store/claim.js";
import { sessionStartBrief, subagentStartBrief } from "../../src/hooks/readMoments.js";
import "../../src/hooks/handlers.js"; // registers HOOK_HANDLERS["session-start"]/["subagent-start"] for the dispatchWithDb tests below
import { dispatchWithDb, type HookContext } from "../../src/cli/hook.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";

/** Tests for read moments R1 to R5 (PRD-hooks-v5 7.2): the session-start and subagent-start briefs. */

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-read-moments-")), "ctxd.db");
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
}

function setup(): Fixture {
  const db = freshDb();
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
  // Access is default deny (AGENTS.md): a non-human, non-local client needs an explicit grant to
  // read or write a "project"-kind scope like "notes". This fixture uses a `client_grants`
  // temporary grant (what `ctxd grant` writes), which is checked unconditionally regardless of
  // assumed pools; the pool-grant path (what `ctxd pool grant` plus `ctxd persona issue` writes)
  // is covered separately below, since it depends on resolveAssumedPools reading a real persona
  // token rather than just an access grant.
  db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(
    clientId,
    scopeId,
    new Date(Date.now() + 86_400_000).toISOString(),
  );
  return { db, nodeId, clientId, scopeId };
}

function writeCtxOf(f: Fixture): WriteContext {
  return { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.clientId };
}

function writeStatus(f: Fixture, body: string): void {
  writeEntry(writeCtxOf(f), { scope: "notes", kind: "status", title: "Status", body, request_id: newId() } as never);
}

function baseCtx(f: Fixture, overrides: Partial<HookContext>): HookContext {
  return {
    db: f.db,
    nodeId: f.nodeId,
    clientId: f.clientId,
    clientName: "claude-code",
    adapter: CLAUDE_CODE_ADAPTER,
    event: "session-start",
    sessionRef: "claude-code:s1",
    scope: null,
    scopeNotice: null,
    input: {},
    dataDir: "",
    config: undefined,
    ...overrides,
  };
}

describe("sessionStartBrief (R1 to R4)", () => {
  it("returns the scope notice, not the unavailable fallback, when no scope is bound", () => {
    const f = setup();
    const ctx = baseCtx(f, { scopeNotice: "This directory is not bound to a ctxd scope and has no git remote to bind." });
    expect(sessionStartBrief(ctx)).toEqual({ text: "This directory is not bound to a ctxd scope and has no git remote to bind." });
  });

  it("returns undefined (no output) when there is no scope and no notice", () => {
    const f = setup();
    expect(sessionStartBrief(baseCtx(f, {}))).toBeUndefined();
  });

  it("builds a normal-size brief for a bound scope on startup, containing real content", () => {
    const f = setup();
    writeStatus(f, "On track.");

    const ctx = baseCtx(f, { scope: "notes", input: { source: "startup" } });
    const result = sessionStartBrief(ctx);
    expect(result?.text).toContain("On track.");
  });

  it("builds a micro-size brief for resume, omitting a normal-only section", () => {
    const f = setup();
    writeEntry(writeCtxOf(f), { scope: "notes", kind: "convention", title: "Convention", body: "Always do X.", request_id: newId() } as never);

    const ctx = baseCtx(f, { scope: "notes", input: { source: "resume" } });
    const result = sessionStartBrief(ctx);
    // "Active conventions:" is a normal-only section (assembleBrief guards it with `if (!micro)`).
    expect(result?.text).not.toContain("Active conventions:");
  });

  it("falls back to the spec-literal unavailable notice if assembling the brief throws", () => {
    const f = setup();
    const ctx = baseCtx(f, { scope: "no-such-scope", input: { source: "startup" } });
    expect(sessionStartBrief(ctx)).toEqual({ text: "ctxd unavailable; proceeding without shared context." });
  });
});

// MJ-AC-3: while a blocker journal entry is unresolved, every brief the hooks inject for its scope
// (SessionStart on startup, normal; on resume, micro; SubagentStart, micro) lists it in open signals.
describe("an unresolved blocker in every hook-injected brief (MJ-AC-3)", () => {
  it("lists the blocker in the startup, resume and subagent briefs", () => {
    const f = setup();
    const blocker = writeEntry(writeCtxOf(f), {
      scope: "notes",
      kind: "journal",
      significance: "blocker",
      title: "Blocked on fixture",
      summary: "Waiting on the sealed-pool fixture",
      body: "Waiting on the test fixture for sealed pools.",
      request_id: newId(),
    } as never);
    if ("held" in blocker) throw new Error("unexpected hold");

    const briefs = {
      startup: sessionStartBrief(baseCtx(f, { scope: "notes", input: { source: "startup" } }))?.text,
      resume: sessionStartBrief(baseCtx(f, { scope: "notes", input: { source: "resume" } }))?.text,
      subagent: subagentStartBrief(baseCtx(f, { scope: "notes", event: "subagent-start" }))?.text,
    };
    for (const [moment, text] of Object.entries(briefs)) {
      expect(text, moment).toContain("Open signals:");
      expect(text, moment).toContain(`BLOCKER (<1d): Waiting on the sealed-pool fixture, ${blocker.ref}`);
    }
  });
});

describe("subagentStartBrief (R5)", () => {
  it("skips silently (no output) when there is no bound scope", () => {
    const f = setup();
    expect(subagentStartBrief(baseCtx(f, {}))).toBeUndefined();
  });

  it("skips silently, not with the R1 unavailable notice, if assembling the brief throws", () => {
    const f = setup();
    expect(subagentStartBrief(baseCtx(f, { scope: "no-such-scope" }))).toBeUndefined();
  });

  it("returns a micro brief for a bound scope", () => {
    const f = setup();
    writeStatus(f, "On track.");

    const result = subagentStartBrief(baseCtx(f, { scope: "notes" }));
    expect(result?.text).toContain("On track.");
  });
});

describe("wired end to end via dispatchWithDb", () => {
  it("session-start resolves scope through scope_map and returns a real brief", async () => {
    const f = setup();
    writeStatus(f, "On track.");

    const result = await dispatchWithDb(
      f.db,
      "session-start",
      CLAUDE_CODE_ADAPTER,
      "claude-code",
      undefined,
      "/scratch/sample-app",
      { session_id: "s1", cwd: "/scratch/sample-app", source: "startup" },
      { "/scratch/sample-app": "notes" },
      "/scratch/ctxd-data",
      undefined,
    );

    expect(result?.text).toContain("On track.");
  });

  it("HK-AC-1: the session-start brief carries status, the latest handoff and open claims together, with no user action", async () => {
    const f = setup();
    writeStatus(f, "Release candidate is green.");
    writeEntry(writeCtxOf(f), {
      scope: "notes",
      kind: "handoff",
      title: "Handoff",
      summary: "Next: wire the export flag.",
      body: "Next: wire the export flag.",
      request_id: newId(),
    } as never);
    handleClaim(writeCtxOf(f), { scope: "notes", action: "claim", title: "Rework the importer", ttl_minutes: 120 } as never);

    const result = await dispatchWithDb(
      f.db,
      "session-start",
      CLAUDE_CODE_ADAPTER,
      "claude-code",
      undefined,
      "/scratch/sample-app",
      { session_id: "s-hk-ac-1", cwd: "/scratch/sample-app", source: "startup" },
      { "/scratch/sample-app": "notes" },
      "/scratch/ctxd-data",
      undefined,
    );

    const text = result?.text ?? "";
    expect(text).toContain("Release candidate is green.");
    expect(text).toContain("Latest handoff:");
    expect(text).toContain("Next: wire the export flag.");
    expect(text).toContain("Open claims / ready tasks:");
    expect(text).toContain("claimed by claude-code: Rework the importer");
  });

  it("subagent-start resolves scope the same way and returns a micro brief", async () => {
    const f = setup();
    writeStatus(f, "On track.");

    const result = await dispatchWithDb(
      f.db,
      "subagent-start",
      CLAUDE_CODE_ADAPTER,
      "claude-code",
      undefined,
      "/scratch/sample-app",
      { session_id: "s2", cwd: "/scratch/sample-app" },
      { "/scratch/sample-app": "notes" },
      "/scratch/ctxd-data",
      undefined,
    );

    expect(result?.text).toContain("On track.");
  });
});

describe("regression: a pool-granted scope is reachable via the client's issued persona token", () => {
  it("resolves assumedPools from persona_tokens, not an empty array, so a pool-only grant works", () => {
    // Found live: `ctxd pool grant <pool> <scope> --level write` plus `ctxd persona issue
    // <client> <pool>` (the real onboarding path for a client, not just `ctxd grant`) left every
    // hook-driven brief throwing SCOPE_FORBIDDEN, since assumedPools was hardcoded to []
    // regardless of any persona token the client had actually been issued.
    const f = setup();
    const poolScopeId = newId();
    f.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'pool-notes', ?)").run(poolScopeId, now());
    f.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
    f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${f.clientId}`);
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(poolScopeId);
    f.db
      .prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, '[\"pool-dev\"]', ?, ?)")
      .run(newId(), f.clientId, f.nodeId, now());

    writeEntry(
      { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.clientId, assumedPools: ["pool-dev"] },
      { scope: "pool-notes", kind: "status", title: "Status", body: "Pool access works.", request_id: newId() } as never,
    );

    const result = sessionStartBrief(baseCtx(f, { scope: "pool-notes", input: { source: "startup" } }));
    expect(result?.text).toContain("Pool access works.");
    expect(result?.text).not.toContain("ctxd unavailable");
  });
});

describe("BS-AC-5: the SessionStart brief drops low-priority sections to fit session_start_max_chars (SPEC 11.1)", () => {
  const capCtx = (f: Fixture, source: string, maxChars: number): HookContext =>
    baseCtx(f, { scope: "notes", input: { source }, config: { hooks: { session_start_max_chars: maxChars } } as never });

  function write(f: Fixture, kind: string, title: string, body: string, extra: Record<string, unknown> = {}): string {
    const created = writeEntry(writeCtxOf(f), { scope: "notes", kind, title, body, request_id: newId(), ...extra } as never);
    if ("held" in created) throw new Error("unexpected hold");
    // An agent's write of some kinds lands proposed (SPEC 10.4); these fixtures want it active.
    f.db.prepare("UPDATE entries SET status = 'active' WHERE entry_id = ?").run(created.id);
    return created.id;
  }

  /** An open signal (priority 3) and a proposed-count notice (priority 2), the parts that must survive any cut. */
  function protectedParts(f: Fixture): void {
    write(f, "journal", "Blocked on fixture", "Waiting on the fixture.", { significance: "blocker" });
    write(f, "decision", "Pending call", "x");
    f.db.prepare("UPDATE entries SET status = 'proposed' WHERE title = 'Pending call'").run();
  }

  const long = (word: string, n: number): string => Array.from({ length: n }, (_, i) => `${word}${i}`).join(" ");

  it("normal size (startup): stays within the cap, keeps notices, open signals and status, drops the lowest sections whole", () => {
    const f = setup();
    protectedParts(f);
    writeStatus(f, "On track.");
    write(f, "brief", "Overview", long("pinned", 400)); // priority 6, oversized
    write(f, "convention", "Style", long("convention", 300)); // priority 8, oversized
    for (let i = 0; i < 5; i++) write(f, "decision", `Decision ${i}`, long(`decision${i}x`, 60)); // priority 9

    const full = sessionStartBrief(capCtx(f, "startup", 1_000_000))!.text;
    expect(full).toContain("Recent decisions:");
    const protectedOnly = full.slice(0, full.indexOf("\n\nLatest status:"));
    expect(protectedOnly).toContain("Open signals:");

    for (const maxChars of [full.length - 1, Math.floor(full.length / 2), protectedOnly.length + 200]) {
      const text = sessionStartBrief(capCtx(f, "startup", maxChars))!.text;
      expect(text.length).toBeLessThanOrEqual(maxChars);
      expect(text.startsWith(protectedOnly)).toBe(true); // notices and open signals intact
      const fullChunks = full.split("\n\n");
      for (const chunk of text.split("\n\n")) expect(fullChunks).toContain(chunk); // whole sections dropped, nothing cut mid-text
      expect(text).not.toContain("Recent decisions:"); // the lowest priority goes first
    }
    const tight = sessionStartBrief(capCtx(f, "startup", protectedOnly.length + 200))!.text;
    expect(tight).toContain("On track."); // priority 4 still fits
    expect(tight).not.toContain("Pinned brief:");
    expect(tight).not.toContain("Active conventions:");
  });

  it("micro size (resume): stays within the cap, keeps notices and open signals, drops the handoff before the status", () => {
    const f = setup();
    protectedParts(f);
    writeStatus(f, "On track.");
    write(f, "handoff", "Handoff", long("handoff", 300)); // priority 5, oversized

    const full = sessionStartBrief(capCtx(f, "resume", 1_000_000))!.text;
    expect(full).toContain("Latest handoff:");
    const keep = full.slice(0, full.indexOf("\n\nLatest handoff:"));
    expect(keep).toContain("On track.");

    const text = sessionStartBrief(capCtx(f, "resume", keep.length + 10))!.text;
    expect(text).toBe(keep);
    expect(text).toContain("proposed entry awaiting review.");
    expect(text).toContain("Open signals:");
  });

  it("never exceeds the cap even when notices and open signals alone are longer", () => {
    const f = setup();
    protectedParts(f);
    for (const maxChars of [40, 2, 1]) {
      const text = sessionStartBrief(capCtx(f, "startup", maxChars))!.text;
      expect(text.length).toBeLessThanOrEqual(maxChars);
    }
  });

  it("bumps read_stats.briefed only for entries in sections that were kept", () => {
    const f = setup();
    protectedParts(f);
    const status = write(f, "status", "Status", "On track.");
    const handoff = write(f, "handoff", "Handoff", long("handoff", 300));
    const full = sessionStartBrief(capCtx(f, "resume", 1_000_000))!.text;
    const keep = full.slice(0, full.indexOf("\n\nLatest handoff:"));
    sessionStartBrief(capCtx(f, "resume", keep.length));
    const briefed = (id: string) => (f.db.prepare("SELECT briefed FROM read_stats WHERE entry_id = ?").get(id) as { briefed: number } | undefined)?.briefed ?? 0;
    expect(briefed(status)).toBe(2);
    expect(briefed(handoff)).toBe(1);
  });
});

describe("PA-AC-9: an unassigned agent's SessionStart brief", () => {
  const UNASSIGNED_NOTICE =
    "This agent is unassigned (in no pool), so only global _me is shared with it; its writes are held for the owner's review. To assign it: ctxd pool add-member <pool> claude-code";
  /** setup()'s client in no pool, a global _me with one active convention, and a project scope it holds no grant on. */
  function unassigned(): Fixture {
    const f = setup();
    f.db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, '_me', 'me', 'all', 'any', ?)").run(newId(), now());
    const appId = newId();
    f.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(appId, now());
    const convention = writeEntry(writeCtxOf(f), {
      scope: "_me",
      kind: "convention",
      title: "Dates",
      summary: "Dates are ISO 8601",
      body: "Dates are ISO 8601.",
      request_id: newId(),
    } as never);
    if ("held" in convention) throw new Error("unexpected hold");
    f.db.prepare("UPDATE entries SET status = 'active' WHERE entry_id = ?").run(convention.id);
    const writerId = newId();
    f.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'writer', 'anthropic', ?, ?, ?)").run(
      writerId,
      f.nodeId,
      newId(),
      now(),
    );
    f.db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(
      writerId,
      appId,
      new Date(Date.now() + 86_400_000).toISOString(),
    );
    writeEntry(
      { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: writerId },
      { scope: "sample-app", kind: "status", title: "Status", body: "Project status is secret.", request_id: newId() } as never,
    );
    return f;
  }

  it("PA-AC-9: an unassigned agent in a bound project scope gets global _me and the unassigned notice, not the unavailable fallback", () => {
    const f = unassigned();
    const text = sessionStartBrief(baseCtx(f, { scope: "sample-app", input: { source: "startup" } }))!.text;
    expect(text.startsWith(UNASSIGNED_NOTICE)).toBe(true);
    expect(text).toContain("Dates are ISO 8601");
    expect(text).not.toContain("ctxd unavailable");
    expect(text).not.toContain("Project status is secret.");
  });

  it("PA-AC-9: on resume the unassigned agent also gets the notice instead of the fallback", () => {
    const f = unassigned();
    const text = sessionStartBrief(baseCtx(f, { scope: "sample-app", input: { source: "resume" } }))!.text;
    expect(text).toContain(UNASSIGNED_NOTICE);
    expect(text).not.toContain("ctxd unavailable");
    expect(text).not.toContain("Project status is secret.");
  });

  it("PA-AC-9: an unknown scope still gets the unavailable fallback, not the unassigned notice", () => {
    const f = unassigned();
    const text = sessionStartBrief(baseCtx(f, { scope: "project-b", input: { source: "startup" } }))!.text;
    expect(text).toBe("ctxd unavailable; proceeding without shared context.");
  });

  it("PA-AC-9: with no global _me scope the unassigned agent still gets the notice, within the cap", () => {
    const f = setup();
    f.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(newId(), now());
    const ctx = (maxChars: number): HookContext =>
      baseCtx(f, { scope: "sample-app", input: { source: "startup" }, config: { hooks: { session_start_max_chars: maxChars } } as never });
    expect(sessionStartBrief(ctx(100_000))!.text).toBe(UNASSIGNED_NOTICE);
    expect(sessionStartBrief(ctx(40))!.text.length).toBeLessThanOrEqual(40);
  });

  it("PA-AC-9: an agent in a pool keeps its own access path and gets no unassigned notice", () => {
    const f = setup();
    f.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-notes', 'pool-notes', ?)").run(now());
    f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-notes', ?)").run(`client:${f.clientId}`);
    writeStatus(f, "Pool member status.");
    const text = sessionStartBrief(baseCtx(f, { scope: "notes", input: { source: "startup" } }))!.text;
    expect(text).toContain("Pool member status.");
    expect(text).not.toContain(UNASSIGNED_NOTICE);
  });
});

describe("regression (#268): a pool reached only through a tag:<tag> member is reachable in hook briefs", () => {
  it("clientInfoOf carries clients.tags, so a tag-only pool member gets its brief, not SCOPE_FORBIDDEN", () => {
    // Bug: clientInfoOf built ClientInfo with tags: [], so a client in a pool only via a
    // `tag:<tag>` member resolved to no pool on every RequestContext path. The SessionStart hook's
    // unassigned check read tags itself and saw the pool, so assembleBriefParts then threw
    // SCOPE_FORBIDDEN and the session got "ctxd unavailable".
    const f = setup();
    f.db.prepare("UPDATE clients SET tags = ? WHERE client_id = ?").run(JSON.stringify(["dev"]), f.clientId);
    const poolScopeId = newId();
    f.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'pool-notes', ?)").run(poolScopeId, now());
    f.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
    f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', 'tag:dev')").run();
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(poolScopeId);
    f.db
      .prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, '[\"pool-dev\"]', ?, ?)")
      .run(newId(), f.clientId, f.nodeId, now());

    writeEntry(
      { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.clientId, assumedPools: ["pool-dev"] },
      { scope: "pool-notes", kind: "status", title: "Status", body: "Tag pool access works.", request_id: newId() } as never,
    );

    const text = sessionStartBrief(baseCtx(f, { scope: "pool-notes", input: { source: "startup" } }))?.text;
    expect(text).toContain("Tag pool access works.");
    expect(text).not.toContain("ctxd unavailable");
    expect(text).not.toContain("unassigned");
  });
});
