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
