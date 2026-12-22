import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import type { RequestContext } from "../../src/server/context.js";
import { assembleBrief, assembleBriefParts } from "../../src/brief/assemble.js";
import { formatRef } from "../../src/model/refs.js";
import { CtxdError } from "../../src/core/errors.js";
import { handleClaim } from "../../src/store/claim.js";

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-brief-")), "ctxd.db");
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
  notesScopeId: string;
}

function setup(): Fixture {
  const db = freshDb();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  const notesScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesScopeId, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(
    humanId,
    nodeId,
    newId(),
    now(),
  );
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, notesScopeId };
}

function writeCtx(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId };
}

function requestCtx(f: Fixture, clientId: string, clientName: string, flags?: Map<string, boolean>): RequestContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId, clientName, vendor: "human", assumedPools: [], flags };
}

describe("assembleBrief (SPEC v6 section 11.1)", () => {
  it("rejects an unknown scope", () => {
    const f = setup();
    expect(() => assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "nope", size: "normal" })).toThrow(CtxdError);
  });

  it("includes the latest status entry and the pinned brief body, but not in micro size", () => {
    const f = setup();
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "status", title: "Status", body: "On track.", request_id: newId() } as never);
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "brief", title: "Brief", body: "Pinned overview.", request_id: newId() } as never);

    const normal = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string; scope: string };
    expect(normal.scope).toBe("notes");
    expect(normal.brief).toContain("On track.");
    expect(normal.brief).toContain("Pinned overview.");

    const micro = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "micro" }) as { brief: string };
    expect(micro.brief).toContain("On track.");
    expect(micro.brief).not.toContain("Pinned overview.");
  });

  it("excludes a superseded decision and shows only its replacement", () => {
    const f = setup();
    const original = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "decision", title: "Old", body: "x", request_id: newId() } as never);
    if ("held" in original) throw new Error("unexpected hold");
    writeEntry(writeCtx(f, f.humanId), {
      scope: "notes",
      kind: "decision",
      title: "New",
      body: "y",
      supersedes: original.ref,
      request_id: newId(),
    } as never);

    const result = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    expect(result.brief).toContain("New");
    expect(result.brief).not.toContain("Old:");
  });

  it("bumps read_stats.briefed for entries included in the brief", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "status", title: "S", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");

    assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" });
    const row = f.db.prepare("SELECT briefed FROM read_stats WHERE entry_id = ?").get(created.id) as { briefed: number };
    expect(row.briefed).toBe(1);
  });

  it("surfaces a proposed-count notice without including proposed entries in normal size", () => {
    const f = setup();
    writeEntry(writeCtx(f, f.humanId), {
      scope: "notes",
      kind: "decision",
      title: "Proposed decision",
      body: "x",
      request_id: newId(),
    } as never);
    // The human client always writes active (SPEC 10.4); flip it to proposed directly to test this notice in isolation.
    f.db.prepare(`UPDATE entries SET status = 'proposed' WHERE scope_id = ? AND title = 'Proposed decision'`).run(f.notesScopeId);

    const result = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string; notices: string[] };
    expect(result.notices).toEqual(["1 proposed entry awaiting review."]);
    expect(result.brief).not.toContain("Proposed decision");
  });

  it("surfaces an open signal from a blocker journal entry (store/write.ts syncs signals on every write)", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), {
      scope: "notes",
      kind: "journal",
      significance: "blocker",
      title: "Blocked on fixture",
      body: "Waiting on the test fixture for sealed pools.",
      request_id: newId(),
    } as never);
    if ("held" in created) throw new Error("unexpected hold");

    const result = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    expect(result.brief).toContain("Open signals:");
    expect(result.brief).toContain("BLOCKER");
    expect(result.brief).toContain(created.ref);
  });

  // BS-AC-1: a normal brief for a scope with a handoff and open claims carries both, within the
  // normal budget (9,500 characters), alongside long status, convention, decision and pinned brief
  // entries competing for the same budget.
  it("includes the latest handoff and the open claims within the normal budget (BS-AC-1)", () => {
    const f = setup();
    const w = writeCtx(f, f.humanId);
    const filler = (i: number): string => `Filler ${i}: ${"lorem ipsum dolor sit amet ".repeat(40)}`;
    for (let i = 0; i < 6; i++) {
      writeEntry(w, { scope: "notes", kind: "status", title: `Status ${i}`, summary: filler(i).slice(0, 200), body: filler(i), request_id: newId() } as never);
      writeEntry(w, { scope: "notes", kind: "convention", title: `Convention ${i}`, summary: filler(i).slice(0, 200), body: filler(i), request_id: newId() } as never);
      writeEntry(w, { scope: "notes", kind: "decision", title: `Decision ${i}`, summary: filler(i).slice(0, 200), body: filler(i), request_id: newId() } as never);
    }
    writeEntry(w, { scope: "notes", kind: "brief", title: "Brief", body: filler(99).repeat(4), request_id: newId() } as never);
    writeEntry(w, {
      scope: "notes",
      kind: "handoff",
      title: "Handoff",
      summary: "Sync tests half done",
      body: "Next: finish the partition property test, then rerun the convergence suite.",
      request_id: newId(),
    } as never);
    handleClaim(w, { scope: "notes", action: "claim", title: "Wire the partition test", ttl_minutes: 120 });
    handleClaim(w, { scope: "notes", action: "claim", title: "Rerun the convergence suite", ttl_minutes: 120 });

    const result = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    expect(result.brief).toContain("Latest handoff:\n- human: Sync tests half done\nNext: finish the partition property test");
    expect(result.brief).toContain("Open claims / ready tasks:");
    expect(result.brief).toContain("- claimed by human: Wire the partition test");
    expect(result.brief).toContain("- claimed by human: Rerun the convergence suite");
    expect(result.brief).toContain("Pinned brief:"); // the other sections are really there, competing for the budget
    expect(result.brief).toContain("Active conventions:");
    expect(result.brief.length).toBeLessThanOrEqual(9500);
  });

  // BS-AC-1: a handoff longer than its section cap (40% of micro, 20% of normal and full) is
  // trimmed to its summary line plus a cut body, not dropped, and the brief stays in budget.
  it("keeps a handoff longer than its section cap as its summary plus a cut body, in micro, normal and full briefs (BS-AC-1)", () => {
    const f = setup();
    const body = `START-MARKER ${"x".repeat(10000)}`;
    const created = writeEntry(writeCtx(f, f.humanId), {
      scope: "notes",
      kind: "handoff",
      title: "Handoff",
      summary: "Long handoff summary",
      body,
      request_id: newId(),
    } as never);
    if ("held" in created) throw new Error("unexpected hold");

    const budgets = { micro: 3000, normal: 9500, full: 28_500 } as const;
    const caps = { micro: 1200, normal: 1900, full: 5700 } as const; // 40% of micro, 20% of normal and full
    for (const size of ["micro", "normal", "full"] as const) {
      const { brief } = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size }) as { brief: string };
      const s = brief.split("\n\n").find((x) => x.startsWith("Latest handoff:"));
      expect(s, size).toBeDefined();
      expect(s?.startsWith("Latest handoff:\n- human: Long handoff summary\nSTART-MARKER "), size).toBe(true);
      expect(s?.endsWith("…\n(more: ctxd://notes/handoffs/)"), size).toBe(true);
      // The cut uses the whole section cap and no more: heading line plus cap minus one newline.
      expect(s?.length, size).toBe("Latest handoff:\n".length + caps[size] - 1);
      expect(brief.length, size).toBeLessThanOrEqual(budgets[size]);
    }
    const row = f.db.prepare("SELECT briefed FROM read_stats WHERE entry_id = ?").get(created.id) as { briefed: number };
    expect(row.briefed).toBeGreaterThanOrEqual(1);
  });

  // BS-AC-1 with SPEC 11.1 "every entry included increments read_stats.briefed": a handoff left out
  // after a trimmed one is not counted as briefed.
  it("does not mark a handoff left out after a trimmed one as briefed (BS-AC-1)", () => {
    const f = setup();
    const otherId = newId();
    f.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'reviewer', 'human', ?, ?, ?)").run(
      otherId,
      f.nodeId,
      newId(),
      now(),
    );
    const older = writeEntry(writeCtx(f, otherId), { scope: "notes", kind: "handoff", title: "Short", summary: "Short handoff", body: "Short body.", request_id: newId() } as never);
    const newer = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "handoff", title: "Long", summary: "Long handoff", body: "y".repeat(5000), request_id: newId() } as never);
    if ("held" in older || "held" in newer) throw new Error("unexpected hold");

    const { brief } = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    expect(brief).toContain("- human: Long handoff\ny");
    expect(brief).not.toContain("Short handoff");
    const briefed = (id: string) => (f.db.prepare("SELECT briefed FROM read_stats WHERE entry_id = ?").get(id) as { briefed: number } | undefined)?.briefed ?? 0;
    expect(briefed(newer.id)).toBe(1);
    expect(briefed(older.id)).toBe(0);
  });

  // BS-AC-4 and MJ-AC-3: while a blocker signal is open, micro, normal and full briefs all list it
  // in the open-signals section; once a resolved link closes it, none of them do.
  it("shows an open blocker in micro, normal and full briefs, and drops it once resolved (BS-AC-4, MJ-AC-3)", () => {
    const f = setup();
    const blocker = writeEntry(writeCtx(f, f.humanId), {
      scope: "notes",
      kind: "journal",
      significance: "blocker",
      title: "Blocked on fixture",
      summary: "Waiting on the sealed-pool fixture",
      body: "Waiting on the test fixture for sealed pools.",
      request_id: newId(),
    } as never);
    if ("held" in blocker) throw new Error("unexpected hold");

    for (const size of ["micro", "normal", "full"] as const) {
      const { brief } = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size }) as { brief: string };
      const signals = brief.split("\n\n").find((s) => s.startsWith("Open signals:"));
      expect(signals, size).toBeDefined();
      expect(signals, size).toMatch(new RegExp(`^BLOCKER \\(<1d\\): Waiting on the sealed-pool fixture, ${blocker.ref}$`, "m"));
    }

    writeEntry(writeCtx(f, f.humanId), {
      scope: "notes",
      kind: "journal",
      title: "Fixture landed",
      body: "The sealed-pool fixture landed.",
      links: [{ type: "resolved", ref: blocker.ref }],
      request_id: newId(),
    } as never);
    for (const size of ["micro", "normal", "full"] as const) {
      const { brief } = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size }) as { brief: string };
      expect(brief, size).not.toContain("Open signals:");
    }
  });

  describe("sync freshness header and stale-sync notice (M3 slice 7)", () => {
    it("reports sync: null and no notice when this node has no peers at all", () => {
      const f = setup();
      const result = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { sync: unknown; notices: string[] };
      expect(result.sync).toBeNull();
      expect(result.notices).toEqual([]);
    });

    it("reports sync.stale: false and no notice when a peer synced recently", () => {
      const f = setup();
      f.db
        .prepare(
          "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at, last_synced_at) VALUES (?, 'laptop', 'https://laptop.example/ctxd-sync', 'home', ?, ?, ?)",
        )
        .run(newId(), newId(), now(), now());

      const result = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as {
        sync: { last_synced_at: string; stale: boolean } | null;
        notices: string[];
      };
      expect(result.sync?.stale).toBe(false);
      expect(result.notices).toEqual([]);
    });

    it("reports sync.stale: true and a stale-sync notice when no peer has synced in over 10 minutes", () => {
      const f = setup();
      const staleSync = new Date(Date.now() - 11 * 60_000).toISOString();
      f.db
        .prepare(
          "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at, last_synced_at) VALUES (?, 'laptop', 'https://laptop.example/ctxd-sync', 'home', ?, ?, ?)",
        )
        .run(newId(), newId(), now(), staleSync);

      const result = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as {
        sync: { last_synced_at: string; stale: boolean } | null;
        notices: string[];
      };
      expect(result.sync?.stale).toBe(true);
      expect(result.notices).toContain("No successful sync in over 10 minutes; this brief may be missing recent changes from other machines.");
    });
  });
});

describe("assembleBrief's importance ranking (SPEC 11.3, M5): the importance feature flag", () => {
  it("ranks a heavily-linked older convention above a newer unlinked one when importance is on, but by recency alone when it is off", () => {
    const f = setup();
    const older = writeEntry(writeCtx(f, f.humanId), {
      scope: "notes",
      kind: "convention",
      title: "Older convention",
      summary: "Older, heavily linked convention",
      body: "x",
      request_id: newId(),
    } as never);
    const newer = writeEntry(writeCtx(f, f.humanId), {
      scope: "notes",
      kind: "convention",
      title: "Newer convention",
      summary: "Newer, unlinked convention",
      body: "y",
      request_id: newId(),
    } as never);
    if ("held" in older || "held" in newer) throw new Error("unexpected hold");

    // Backdate `older` by 180 days (importance's recency half-life is 90 days), so its recency
    // score alone would lose to `newer`'s; ten inbound links should outweigh that under
    // importance, but recency-only ranking (the flag off) only ever sees the dates.
    const oldHlc = encodeHlc({ physical: Date.now() - 180 * 86_400_000, counter: 0, node: f.nodeId });
    f.db.prepare("UPDATE entries SET updated_hlc = ? WHERE entry_id = ?").run(oldHlc, older.id);
    const olderRef = formatRef("notes", older.id);
    for (let i = 0; i < 10; i++) {
      f.db
        .prepare("INSERT INTO relations (link_id, entry_id, type, target, added_event) VALUES (?, ?, 'relates_to', ?, ?)")
        .run(newId(), newId(), olderRef, newId());
    }

    const withImportance = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    const olderIdx = withImportance.brief.indexOf("Older, heavily linked convention");
    const newerIdx = withImportance.brief.indexOf("Newer, unlinked convention");
    expect(olderIdx).toBeGreaterThanOrEqual(0);
    expect(newerIdx).toBeGreaterThanOrEqual(0);
    expect(olderIdx).toBeLessThan(newerIdx); // importance on: links outweigh the 180-day recency gap

    const withoutImportance = assembleBrief(requestCtx(f, f.humanId, "human", new Map([["importance", false]])), {
      scope: "notes",
      size: "normal",
    }) as { brief: string };
    const olderIdxOff = withoutImportance.brief.indexOf("Older, heavily linked convention");
    const newerIdxOff = withoutImportance.brief.indexOf("Newer, unlinked convention");
    expect(newerIdxOff).toBeLessThan(olderIdxOff); // importance off: pure recency, newer sorts first
  });
});

describe("assembleBriefParts (SPEC 11.1 priorities, BS-AC-5)", () => {
  it("returns the body as sections tagged with their priority, in priority order, matching assembleBrief's text", () => {
    const f = setup();
    const w = (kind: string, title: string, extra: Record<string, unknown> = {}) =>
      writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind, title, body: `${title} body.`, request_id: newId(), ...extra } as never);
    w("journal", "Blocked", { significance: "blocker" });
    w("status", "Status");
    w("handoff", "Handoff");
    w("brief", "Overview");
    w("convention", "Style");
    w("decision", "Choice");

    const parts = assembleBriefParts(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" });
    expect(parts.sections.map((s) => s.priority)).toEqual([3, 4, 5, 6, 8, 9]);
    const whole = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    expect(whole.brief).toBe(parts.sections.map((s) => s.text).join("\n\n"));
  });

  it("records nothing itself: read_stats.briefed is left to the caller", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "status", title: "S", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    assembleBriefParts(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" });
    expect(f.db.prepare("SELECT briefed FROM read_stats WHERE entry_id = ?").get(created.id)).toBeUndefined();
  });
});

describe("brief claim overlaps (CL-AC-1 brief clause, CL-10)", () => {
  interface OverlapFixture extends Fixture {
    agentBId: string;
    taskA: string;
    taskB: string;
  }

  function agentCtx(f: Fixture, agentBId: string): WriteContext {
    return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: agentBId, assumedPools: ["pool-dev"] };
  }

  function overlapSetup(): OverlapFixture {
    const f = setup();
    const agentBId = newId();
    f.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-b', 'openai', ?, ?, ?)").run(
      agentBId,
      f.nodeId,
      newId(),
      now(),
    );
    f.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
    f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentBId}`);
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(f.notesScopeId);
    const a = handleClaim(writeCtx(f, f.humanId), { scope: "notes", action: "claim", title: "Task A", paths: ["src/foo/*.ts"], ttl_minutes: 120 }) as {
      lease: { task_id: string };
    };
    const b = handleClaim(agentCtx(f, agentBId), { scope: "notes", action: "claim", title: "Task B", paths: ["src/foo/bar.ts"], ttl_minutes: 120 }) as {
      lease: { task_id: string; state: string };
      overlaps: unknown[];
    };
    expect(b.lease.state).toBe("active");
    expect(b.overlaps).toHaveLength(1);
    return { ...f, agentBId, taskA: a.lease.task_id, taskB: b.lease.task_id };
  }

  const overlapNotices = (notices: string[]) => notices.filter((n) => n.startsWith("Overlapping claims: "));

  it("CL-AC-1: the next brief shows the overlap as a notice and on each claim line (CL-10)", () => {
    const f = overlapSetup();
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string; notices: string[] };
    const found = overlapNotices(out.notices);
    expect(found).toHaveLength(1);
    const notice = found[0]!;
    for (const s of ["Task A", "Task B", "human", "agent-b", "(policy warn)"]) expect(notice).toContain(s);
    expect(notice.includes("src/foo/*.ts vs src/foo/bar.ts") || notice.includes("src/foo/bar.ts vs src/foo/*.ts")).toBe(true);
    expect(out.brief).toContain('- claimed by human: Task A (<1d, writes: src/foo/*.ts; overlaps "Task B" (agent-b))');
    expect(out.brief).toContain('- claimed by agent-b: Task B (<1d, writes: src/foo/bar.ts; overlaps "Task A" (human))');
  });

  it("CL-AC-1: assembleBriefParts (the SessionStart hook's path) carries the same overlap notice", () => {
    const f = overlapSetup();
    const full = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { notices: string[] };
    const parts = assembleBriefParts(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" });
    expect(overlapNotices(parts.notices)).toEqual(overlapNotices(full.notices));
    expect(overlapNotices(parts.notices)).toHaveLength(1);
  });

  it("CL-10: a claim without paths shows write intent as unknown and no overlaps", () => {
    const f = setup();
    handleClaim(writeCtx(f, f.humanId), { scope: "notes", action: "claim", title: "Untargeted", ttl_minutes: 120 });
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    expect(out.brief).toContain("- claimed by human: Untargeted (<1d, writes: unknown)");
    expect(out.brief).not.toContain("overlaps");
  });

  it("CL-10: once one side releases, the overlap leaves the brief", () => {
    const f = overlapSetup();
    handleClaim(agentCtx(f, f.agentBId), { scope: "notes", action: "release", task_id: f.taskB, ttl_minutes: 120 });
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string; notices: string[] };
    expect(overlapNotices(out.notices)).toEqual([]);
    expect(out.brief).toContain("- claimed by human: Task A (<1d, writes: src/foo/*.ts)");
    expect(out.brief).not.toContain("overlaps");
  });

  it("CL-10: shows an overlap whose row was detected at an HLC older than either current claim (replicated, skewed)", () => {
    const f = overlapSetup();
    f.db.prepare("UPDATE claim_overlaps SET detected_hlc = ?").run(encodeHlc({ physical: 1, counter: 0, node: f.nodeId }));
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string; notices: string[] };
    expect(overlapNotices(out.notices)).toHaveLength(1);
    expect(out.brief).toContain('overlaps "Task B" (agent-b)');
  });

  it("CL-10: a claim with many long patterns is bounded and does not hide later claims", () => {
    const f = setup();
    const long = Array.from({ length: 20 }, (_, i) => `src/${"x".repeat(200)}${i}/*.ts`);
    handleClaim(writeCtx(f, f.humanId), { scope: "notes", action: "claim", title: "Wide", paths: long, ttl_minutes: 120 });
    handleClaim(writeCtx(f, f.humanId), { scope: "notes", action: "claim", title: "Narrow", paths: ["docs/a.md"], ttl_minutes: 120 });
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    const wide = out.brief.split("\n").find((l) => l.startsWith("- claimed by human: Wide"));
    expect(wide).toBeDefined();
    expect(wide!.length).toBeLessThan(400);
    expect(wide).toContain(", ...)");
    expect(out.brief).toContain("- claimed by human: Narrow (<1d, writes: docs/a.md)");
  });

  it("CL-10: a micro brief keeps later claims after one with a long title and paths", () => {
    const f = setup();
    const long = Array.from({ length: 5 }, (_, i) => `src/${"y".repeat(100)}${i}/*.ts`);
    handleClaim(writeCtx(f, f.humanId), { scope: "notes", action: "claim", title: "T".repeat(200), paths: long, ttl_minutes: 120 });
    handleClaim(writeCtx(f, f.humanId), { scope: "notes", action: "claim", title: "Narrow", paths: ["docs/a.md"], ttl_minutes: 120 });
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "micro" }) as { brief: string };
    expect(out.brief).toMatch(/- claimed by human: T+… \(<1d, writes: src\//);
    expect(out.brief).toContain("- claimed by human: Narrow (<1d, writes: docs/a.md)");
  });

  it("CL-10: two maximal micro claim lines both fit the section budget", () => {
    const f = setup();
    const long = Array.from({ length: 5 }, (_, i) => `src/${"y".repeat(100)}${i}/*.ts`);
    handleClaim(writeCtx(f, f.humanId), { scope: "notes", action: "claim", title: "A".repeat(200), paths: long, ttl_minutes: 120 });
    handleClaim(writeCtx(f, f.humanId), { scope: "notes", action: "claim", title: "B".repeat(200), paths: long, ttl_minutes: 120 });
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "micro" }) as { brief: string };
    expect(out.brief).toContain("- claimed by human: AAAA");
    expect(out.brief).toContain("- claimed by human: BBBB");
    expect(out.brief).toMatch(/Open claims \/ ready tasks:\n- claimed by human: A+[^\n]*\n- claimed by human: B+/); // both claim lines are kept, first (#261)
    // Both claims share their paths, so each line must keep its overlap tail even when cut.
    expect(out.brief.split("\n").filter((l) => l.startsWith("- claimed by human:") && l.endsWith("; overlaps 1)"))).toHaveLength(2);
  });

  it("CL-10: more than three overlapping pairs collapse into a count notice", () => {
    const f = setup();
    for (const t of ["P1", "P2", "P3", "P4"]) {
      handleClaim(writeCtx(f, f.humanId), { scope: "notes", action: "claim", title: t, paths: ["src/shared.ts"], ttl_minutes: 120 });
    }
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { notices: string[] };
    const found = overlapNotices(out.notices);
    expect(found).toHaveLength(4);
    expect(found[3]).toBe("Overlapping claims: 3 more overlapping pairs not shown.");
  });

  it("CL-10: a reclaim with paths that no longer overlap drops the stale overlap row", () => {
    const f = overlapSetup();
    handleClaim(agentCtx(f, f.agentBId), { scope: "notes", action: "release", task_id: f.taskB, ttl_minutes: 120 });
    handleClaim(agentCtx(f, f.agentBId), { scope: "notes", action: "claim", task_id: f.taskB, paths: ["docs/*.md"], ttl_minutes: 120 });
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string; notices: string[] };
    expect(overlapNotices(out.notices)).toEqual([]);
    expect(out.brief).toContain("- claimed by agent-b: Task B (<1d, writes: docs/*.md)");
    expect(out.brief).not.toContain("overlaps");
  });
});

// BS-AC-1 and SPEC 11.1's tool-call budget: the section soft caps alone add up to the whole budget,
// so headings, "(more: ...)" hints, notices and open signals could push a crowded scope's brief over
// it. assembleBrief drops whole sections from the lowest priority up until notices plus body fit.
describe("context_brief total character budget (BS-AC-1, SPEC 11.1)", () => {
  const budgets = { micro: 3000, normal: 9500, full: 28_500 } as const;
  const words = (word: string, n: number): string => Array.from({ length: n }, (_, i) => `${word}${i}`).join(" ");

  /** Every section of a full brief filled to (or past) its soft cap, plus a notice and open signals. */
  function crowd(f: Fixture): { handoffId: string; journalIds: string[] } {
    const w = writeCtx(f, f.humanId);
    const add = (kind: string, title: string, summary: string, body: string, extra: Record<string, unknown> = {}): string => {
      const created = writeEntry(w, { scope: "notes", kind, title, summary, body, request_id: newId(), ...extra } as never);
      if ("held" in created) throw new Error("unexpected hold");
      return created.id;
    };
    for (let i = 0; i < 5; i++) add("journal", `Blocker ${i}`, `Blocked on partition fixture ${i} ${words("blocked", 15)}`, "Waiting.", { significance: "blocker" });
    add("decision", "Pending call", "Pending call", "x");
    f.db.prepare("UPDATE entries SET status = 'proposed' WHERE title = 'Pending call'").run();
    for (let i = 0; i < 3; i++) add("status", `Status ${i}`, `partition convergence ${words(`status${i}x`, 40)}`, words("body", 50));
    const handoffId = add("handoff", "Handoff", "partition tests half done", words("handoff", 3000));
    add("brief", "Overview", "Overview", words("pinned", 3000));
    for (let i = 0; i < 5; i++) handleClaim(w, { scope: "notes", action: "claim", title: `Claim ${i} ${words("claim", 20)}`, paths: [`src/part${i}/*.ts`], ttl_minutes: 120 });
    for (let i = 0; i < 6; i++) add("convention", `Convention ${i}`, words(`convention${i}x`, 30), "x");
    for (let i = 0; i < 5; i++) add("decision", `Decision ${i}`, words(`decision${i}x`, 30), "x");
    for (let i = 0; i < 3; i++) add("lesson", `partition lesson ${i} ${words("lesson", 30)}`, "partition", "partition convergence");
    const journalIds = [0, 1, 2].map((i) => add("journal", `Milestone ${i}`, `Milestone ${i} ${words("milestone", 300)}`, "x", { significance: "milestone" }));
    return { handoffId, journalIds };
  }

  const totalOf = (notices: readonly string[], brief: string): number =>
    [notices.join(" "), brief].filter((s) => s.length > 0).join("\n\n").length;

  it("keeps notices plus body within the micro, normal and full budgets in a crowded scope, dropping whole sections (BS-AC-1)", () => {
    const f = setup();
    crowd(f);
    for (const size of ["micro", "normal", "full"] as const) {
      const parts = assembleBriefParts(requestCtx(f, f.humanId, "human"), { scope: "notes", size });
      const before = totalOf(parts.notices, parts.sections.map((s) => s.text).join("\n\n"));
      expect(before, `${size} fixture must start over budget`).toBeGreaterThan(budgets[size]);

      const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size }) as { brief: string; notices: string[] };
      expect(totalOf(out.notices, out.brief), size).toBeLessThanOrEqual(budgets[size]);
      expect(out.notices, size).toEqual(parts.notices); // notices are never dropped
      const kept = out.brief.split("\n\n");
      const all = parts.sections.map((s) => s.text);
      for (const chunk of kept) expect(all, size).toContain(chunk); // whole sections only, nothing cut mid-text
      expect(kept[0], size).toMatch(/^Open signals:/); // open signals are never dropped
      // Lowest priority goes first: every kept section outranks every dropped one.
      const keptPriorities = parts.sections.filter((s) => kept.includes(s.text)).map((s) => s.priority);
      const dropped = parts.sections.filter((s) => !kept.includes(s.text)).map((s) => s.priority);
      expect(dropped.length, size).toBeGreaterThan(0);
      expect(Math.max(...keptPriorities), size).toBeLessThan(Math.min(...dropped));
    }
  });

  it("a crowded normal brief still carries a cap-filling handoff and the open claims (BS-AC-1)", () => {
    const f = setup();
    crowd(f);
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string; notices: string[] };
    expect(out.brief).toContain("Latest handoff:\n- human: partition tests half done\nhandoff0");
    expect(out.brief).toContain("(more: ctxd://notes/handoffs/)");
    expect(out.brief).toContain("Open claims / ready tasks:");
    expect(out.brief).toContain("- claimed by human: Claim 0");
    expect(out.notices).toContain("1 proposed entry awaiting review.");
    expect(out.brief).not.toContain("Journal highlights:"); // priority 13, the first to go
  });

  it("does not count entries in a dropped section as briefed (BS-AC-1, SPEC 11.1 read_stats)", () => {
    const f = setup();
    const { handoffId, journalIds } = crowd(f);
    assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" });
    const briefed = (id: string) => (f.db.prepare("SELECT briefed FROM read_stats WHERE entry_id = ?").get(id) as { briefed: number } | undefined)?.briefed ?? 0;
    expect(briefed(handoffId)).toBe(1);
    for (const id of journalIds) expect(briefed(id)).toBe(0);
  });

  it("leaves a brief under its budget unchanged (BS-AC-1)", () => {
    const f = setup();
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "status", title: "Status", body: "On track.", request_id: newId() } as never);
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "journal", significance: "milestone", title: "M", summary: "Shipped", body: "x", request_id: newId() } as never);
    const parts = assembleBriefParts(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" });
    const out = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    expect(out.brief).toBe(parts.sections.map((s) => s.text).join("\n\n"));
    expect(out.brief).toContain("Journal highlights:");
  });
});

describe("brief browse hints (LLD Briefs and search)", () => {
  // LLD Briefs and search: a truncated section ends with the folder to browse (issue #261).
  it("ends a truncated open claims / ready tasks section with a tasks browse hint", () => {
    const f = setup();
    for (let i = 0; i < 5; i++) {
      const summary = `Task ${i} summary: `.padEnd(200, "x");
      writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "task", title: `Task ${i}`, summary, body: "b", request_id: newId() } as never);
    }
    const { brief } = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    const s = brief.split("\n\n").find((x) => x.startsWith("Open claims / ready tasks:"));
    expect(s).toBeDefined();
    expect(s?.endsWith("\n(more: ctxd://notes/tasks/)")).toBe(true);
    // The normal section cap (950 characters) can't hold five 202-character lines.
    expect(s?.split("\n").filter((l) => l.startsWith("- ")).length).toBeLessThan(5);
  });

  it("adds no browse hint when every open claim / ready task fits", () => {
    const f = setup();
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "task", title: "Task", summary: "Short task", body: "b", request_id: newId() } as never);
    const { brief } = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    const s = brief.split("\n\n").find((x) => x.startsWith("Open claims / ready tasks:"));
    expect(s).toBeDefined();
    expect(s).toContain("- Short task");
    expect(s).not.toContain("(more:");
  });
});

// SPEC 11.1 "every entry included increments read_stats.briefed" (BS-AC-1, issue #318): a line cut
// by a section's budget is not included, so its entry is not briefed; an open signal shown is.
describe("brief read_stats.briefed counts only delivered lines (BS-AC-1, SPEC 11.1, #318)", () => {
  const briefedOf = (f: Fixture, id: string): number =>
    (f.db.prepare("SELECT briefed FROM read_stats WHERE entry_id = ?").get(id) as { briefed: number } | undefined)?.briefed ?? 0;
  const add = (f: Fixture, fields: Record<string, unknown>): { id: string; ref: string } => {
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", body: "x", request_id: newId(), ...fields } as never);
    if ("held" in created) throw new Error("unexpected hold");
    return created;
  };

  it("counts only the conventions whose lines fit the section cap, and the open signal shown (BS-AC-1, #318)", () => {
    const f = setup();
    // Ten 300-character conventions; the normal section cap (950 characters) holds three.
    const conventions = Array.from({ length: 10 }, (_, i) => add(f, { kind: "convention", title: `Convention ${i}`, summary: `Convention ${i} `.padEnd(300, "c") }));
    const signal = add(f, { kind: "journal", significance: "blocker", title: "Blocked", summary: "Waiting on the fixture" });

    const parts = assembleBriefParts(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" });
    const section = parts.sections.find((s) => s.priority === 8);
    const shownLines = section?.text.split("\n").filter((l) => l.startsWith("- ")) ?? [];
    expect(shownLines.length).toBeGreaterThan(0);
    expect(shownLines.length).toBeLessThan(conventions.length);
    expect(section?.text).toContain("(more: ctxd://notes/conventions/)");
    expect(section?.entryIds).toHaveLength(shownLines.length);
    expect(parts.sections.find((s) => s.priority === 3)?.entryIds).toEqual([signal.id]);

    const { brief } = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    expect(briefedOf(f, signal.id)).toBe(1);
    let delivered = 0;
    for (const [i, c] of conventions.entries()) {
      const shown = brief.includes(`- Convention ${i} c`);
      if (shown) delivered++;
      expect(briefedOf(f, c.id), `Convention ${i}`).toBe(shown ? 1 : 0);
    }
    expect(delivered).toBe(shownLines.length);
  });

  it("counts only the ready tasks and decisions whose lines fit, after the claim lines (BS-AC-1, #318)", () => {
    const f = setup();
    handleClaim(writeCtx(f, f.humanId), { scope: "notes", action: "claim", title: "Claim A", paths: ["src/a/*.ts"], ttl_minutes: 60 });
    const claimed = (f.db.prepare("SELECT task_id FROM leases WHERE state = 'active'").get() as { task_id: string }).task_id;
    const tasks = Array.from({ length: 5 }, (_, i) => add(f, { kind: "task", title: `Task ${i}`, summary: `Task ${i} `.padEnd(300, "t") }));
    const decisions = Array.from({ length: 5 }, (_, i) => add(f, { kind: "decision", title: `Decision ${i}`, summary: "d".repeat(300) }));

    const { brief } = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    const taskShown = tasks.map((_, i) => brief.includes(`- Task ${i} t`));
    expect(brief).toContain("- claimed by human: Claim A");
    expect(briefedOf(f, claimed)).toBe(1); // the claim line shows its task's title, so it counts
    expect(taskShown.filter(Boolean).length).toBeGreaterThan(0);
    expect(taskShown.filter(Boolean).length).toBeLessThan(tasks.length);
    tasks.forEach((t, i) => expect(briefedOf(f, t.id), `Task ${i}`).toBe(taskShown[i] ? 1 : 0));
    const decisionShown = decisions.map((_, i) => brief.includes(`- Decision ${i}: d`));
    expect(decisionShown.filter(Boolean).length).toBeLessThan(decisions.length);
    decisions.forEach((d, i) => expect(briefedOf(f, d.id), `Decision ${i}`).toBe(decisionShown[i] ? 1 : 0));
  });

  it("counts only the skills listed in the catalog, not those cut by its budget (BS-AC-1, #318)", () => {
    const f = setup();
    const skills = Array.from({ length: 8 }, (_, i) =>
      add(f, { kind: "skill", title: `skill-${i}`, body: `---\nname: skill-${i}\ndescription: ${"Rotate the sample-app widgets ".repeat(4)}\n---\nSteps here.` }),
    );
    const { brief } = assembleBrief(requestCtx(f, f.humanId, "human"), { scope: "notes", size: "normal" }) as { brief: string };
    const shown = skills.map((_, i) => brief.includes(`- skill-${i}:`));
    expect(shown.filter(Boolean).length).toBeGreaterThan(0);
    expect(shown.filter(Boolean).length).toBeLessThan(skills.length);
    skills.forEach((s, i) => expect(briefedOf(f, s.id), `skill-${i}`).toBe(shown[i] ? 1 : 0));
  });
});
