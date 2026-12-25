import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { makeRev, newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { openQuarantine, releaseBatch } from "../../src/store/hygiene.js";
import { discardHeld } from "../../src/store/hold.js";
import { purgeEntry } from "../../src/store/purge.js";
import { buildReviewReport, REVIEW_LIMITS } from "../../src/store/review.js";
import { printReport, VERSION_FIELD_CHARS } from "../../src/cli/review.js";
import { applyEvent, type WireEvent } from "../../src/sync/apply.js";

/** TS-5: the `ctxd review` sections for quarantine batches, holding scopes and losing versions. */

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
  agentId: string;
}

function setup(): Fixture {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-review-sections-")), "ctxd.db"), { create: true });
  const at = new Date().toISOString();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES ('scope-1', 'notes', ?)").run(at);
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), at);
  const agentId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(agentId, nodeId, newId(), at);
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, agentId };
}

function wctx(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId };
}

function write(f: Fixture, clientId: string, kind: string, title: string, body: string): { id: string; ref: string; rev: string } {
  return writeEntry(wctx(f, clientId), { scope: "notes", kind, title, body, request_id: newId() } as never) as { id: string; ref: string; rev: string };
}

/** A synthetic event from another node, concurrent with `parentRev`. */
function remote(f: Fixture, entryId: string, parentRev: string, physical: number, part: "content" | "status", payload: Record<string, unknown>): WireEvent {
  const eventId = newId();
  return {
    eventId,
    originNode: newId(),
    originSeq: 1,
    hlc: encodeHlc({ physical, counter: 0, node: f.nodeId }),
    scopeId: "scope-1",
    entryId,
    op: part === "content" ? "update" : "status",
    part,
    parentRevs: [parentRev],
    rev: makeRev(2, eventId),
    clientId: f.humanId,
    sessionRef: null,
    requestId: null,
    requestHash: null,
    payload,
    prev: null,
  };
}

/** A brief with two concurrent edits: `losing` has the earlier HLC. */
function lwwConflict(f: Fixture, title: string, losing: string, winning: string): { id: string; ref: string; wonRev: string } {
  const created = write(f, f.humanId, "brief", title, "v0");
  applyEvent(f.db, remote(f, created.id, created.rev, 1000, "content", { body: losing }));
  const winner = remote(f, created.id, created.rev, 2000, "content", { body: winning });
  applyEvent(f.db, winner);
  return { ...created, wonRev: winner.rev };
}

function output(f: Fixture): string {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
  printReport(buildReviewReport(f.db));
  spy.mockRestore();
  return lines.join("\n");
}

afterEach(() => vi.restoreAllMocks());

describe("TS-5: auto-resolved conflicts show the losing version", () => {
  it("shows the winner and the losing version of a content conflict", () => {
    const f = setup();
    lwwConflict(f, "Daily", "losing line one\nlosing line two", "winning text");

    const out = output(f);
    expect(out).toContain("winning text");
    expect(out).toContain("        | losing line one\n        | losing line two");
  });

  it("shows the losing status of a status conflict", () => {
    const f = setup();
    const created = write(f, f.humanId, "task", "T", "b");
    applyEvent(f.db, remote(f, created.id, created.rev, 2000, "status", { status: "archived" }));
    applyEvent(f.db, remote(f, created.id, created.rev, 1000, "status", { status: "superseded" }));

    expect(output(f)).toContain("winning status: archived; losing status: superseded");
  });

  it("keeps showing the original winner after later edits and a second conflict", () => {
    const f = setup();
    const first = lwwConflict(f, "Daily", "first loser", "first winner");
    const later = remote(f, first.id, first.wonRev, 3000, "content", { body: "later edit" });
    applyEvent(f.db, later);

    expect(buildReviewReport(f.db).auto_resolved).toMatchObject([{ won: { body: "first winner" }, lost: { body: "first loser" }, current: { body: "later edit" } }]);
    expect(output(f)).toMatch(/winning version:[^]*\| first winner[^]*losing version:[^]*\| first loser[^]*current version:[^]*\| later edit/);

    applyEvent(f.db, remote(f, first.id, later.rev, 4000, "content", { body: "second loser" }));
    applyEvent(f.db, remote(f, first.id, later.rev, 5000, "content", { body: "second winner" }));

    expect(buildReviewReport(f.db).auto_resolved).toMatchObject([
      { won: { body: "second winner" }, lost: { body: "second loser" } },
      { won: { body: "first winner" }, lost: { body: "first loser" } },
    ]);
  });

  it("keeps showing the winning status after the status changes again", () => {
    const f = setup();
    const created = write(f, f.humanId, "task", "T", "b");
    const winner = remote(f, created.id, created.rev, 2000, "status", { status: "archived" });
    applyEvent(f.db, winner);
    applyEvent(f.db, remote(f, created.id, created.rev, 1000, "status", { status: "superseded" }));
    applyEvent(f.db, remote(f, created.id, winner.rev, 3000, "status", { status: "active" }));

    const out = output(f);
    expect(out).toContain("winning status: archived; losing status: superseded");
    expect(out).toContain("current status: active");
  });

  it("never shows a purged losing version, even if its sibling row survives", () => {
    const f = setup();
    const kept = lwwConflict(f, "Kept", "kept loser", "kept winner");
    const gone = lwwConflict(f, "Gone", "erased loser", "erased winner");
    const sibling = f.db.prepare("SELECT * FROM entry_siblings WHERE entry_id = ?").get(gone.id) as Record<string, string>;
    purgeEntry(wctx(f, f.humanId), gone.ref, "test");
    expect(output(f)).not.toContain("erased");

    f.db.prepare("INSERT INTO entry_siblings (entry_id, part, rev, event_id, reason) VALUES (@entry_id, @part, @rev, @event_id, @reason)").run(sibling);
    const out = output(f);
    expect(out).not.toContain("erased");
    expect(out).toContain("kept loser");
    expect(buildReviewReport(f.db).auto_resolved.map((i) => i.ref)).toEqual([kept.ref]);
  });

  it("bounds the list and long bodies, and says how much was left out", () => {
    const f = setup();
    for (let i = 0; i < REVIEW_LIMITS.autoResolved + 2; i++) lwwConflict(f, `B${i}`, "x".repeat(VERSION_FIELD_CHARS + 7), "w");

    const report = buildReviewReport(f.db);
    expect(report.auto_resolved).toHaveLength(REVIEW_LIMITS.autoResolved);
    const out = output(f);
    expect(out).toContain(`${REVIEW_LIMITS.autoResolved + 2} auto-resolved`);
    expect(out).toContain("2 more auto-resolved left out");
    expect(out).toContain("[7 more characters left out]");
  });
});

describe("TS-5: quarantine batches", () => {
  it("lists each open batch with its entry count and the release and revert commands", () => {
    const f = setup();
    write(f, f.agentId, "note", "One", "1");
    write(f, f.agentId, "note", "Two", "2");
    const { batch_id } = openQuarantine(wctx(f, f.humanId), { client: "agent-a" });

    const out = output(f);
    expect(out).toContain(`${batch_id}: 2 entry(ies)`);
    expect(out).toContain(`ctxd batch release ${batch_id}`);
    expect(out).toContain(`ctxd batch revert ${batch_id}`);

    releaseBatch(wctx(f, f.humanId), batch_id);
    expect(output(f)).not.toContain("Quarantine batches:");
  });

  it("counts the batches it leaves out", () => {
    const f = setup();
    const insert = f.db.prepare("INSERT INTO batches (batch_id, kind, selector, state, created_by, created_hlc) VALUES (?, ?, '{}', 'open', ?, ?)");
    for (let i = 0; i < REVIEW_LIMITS.quarantineBatches + 3; i++) insert.run(newId(), "quarantine", f.humanId, String(i));
    insert.run(newId(), "rollback", f.humanId, "z");

    expect(output(f)).toContain("3 more quarantine batch(es) left out");
  });
});

describe("TS-5: holding scopes", () => {
  it("lists waiting entries and the owning client, and drops them once discarded", () => {
    const f = setup();
    write(f, f.agentId, "note", "Held note", "b");
    const ref = buildReviewReport(f.db).holding_scopes[0]!.waiting[0]!.ref;

    const out = output(f);
    expect(out).toContain("_hold.agent-a (owner agent-a): 1 waiting");
    expect(out).toContain(`${ref}  [note] Held note`);

    discardHeld(wctx(f, f.humanId), ref);
    expect(output(f)).not.toContain("Holding scopes");
  });

  it("bounds the entries of one scope, counts the rest and lists none of them under Proposed", () => {
    const f = setup();
    for (let i = 0; i < REVIEW_LIMITS.heldPerScope + 4; i++) write(f, f.agentId, "note", `Held ${i}`, "b");
    const ids = (f.db.prepare("SELECT entry_id FROM entries ORDER BY created_hlc").all() as { entry_id: string }[]).map((r) => r.entry_id);

    const out = output(f);
    const times = (id: string) => out.split(`ctxd:_hold.agent-a/${id}`).length - 1;
    expect(ids.map(times)).toEqual(ids.map((_, i) => (i < REVIEW_LIMITS.heldPerScope ? 1 : 0)));
    expect(out).not.toContain("Proposed:");
    expect(out).toContain(`${REVIEW_LIMITS.heldPerScope + 4} waiting`);
    expect(out).toContain("4 more waiting left out");
  });
});

describe("TS-5: empty sections", () => {
  it("are omitted", () => {
    const out = output(setup());
    for (const heading of ["Auto-resolved:", "Quarantine batches:", "Holding scopes"]) expect(out).not.toContain(heading);
  });
});
