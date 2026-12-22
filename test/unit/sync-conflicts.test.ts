import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { makeRev, newId, revVersion } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { buildReviewReport, resolveEntry } from "../../src/store/review.js";
import { flagEntry } from "../../src/store/flag.js";
import { setEntryStatus } from "../../src/store/tidy.js";
import { applyEvent, type WireEvent } from "../../src/sync/apply.js";

/** Tests for Spec v8 7.3's concurrent apply and 7.4's conflict policies, via sync's applyEvent. */

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-sync-conflicts-")), "ctxd.db");
  return openDatabase(path, { create: true });
}

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  nodeId: string;
  humanId: string;
  agentId: string;
  scopeId: string;
}

function setup(): Fixture {
  const db = freshDb();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  const scopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(scopeId, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const agentId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(agentId, nodeId, newId(), now());
  return { db, nodeId, humanId, agentId, scopeId };
}

function wctx(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId };
}

function hlcAt(physical: number, node: string): string {
  return encodeHlc({ physical, counter: 0, node });
}

/** A synthetic "update" WireEvent concurrent with `parentRev`, as if it arrived from a remote node. */
function concurrentUpdate(f: Fixture, args: { entryId: string; parentRev: string; clientId: string; hlc: string; payload: Record<string, unknown> }): WireEvent {
  const eventId = newId();
  return {
    eventId,
    originNode: newId(),
    originSeq: 1,
    hlc: args.hlc,
    scopeId: f.scopeId,
    entryId: args.entryId,
    op: "update",
    part: "content",
    parentRevs: [args.parentRev],
    rev: makeRev(2, eventId),
    clientId: args.clientId,
    sessionRef: null,
    requestId: null,
    requestHash: null,
    payload: args.payload,
    prev: null,
  };
}

/** `author` is what a schema 29 writer stamps (src/store/event-author.ts); omit it for a legacy event. */
function concurrentStatus(f: Fixture, args: { entryId: string; parentRev: string; clientId: string; hlc: string; status: string; author?: "human" | "agent" }): WireEvent {
  const eventId = newId();
  return {
    eventId,
    originNode: newId(),
    originSeq: 1,
    hlc: args.hlc,
    scopeId: f.scopeId,
    entryId: args.entryId,
    op: "status",
    part: "status",
    parentRevs: [args.parentRev],
    rev: makeRev(2, eventId),
    clientId: args.clientId,
    sessionRef: null,
    requestId: null,
    requestHash: null,
    payload: args.author ? { status: args.status, author: args.author } : { status: args.status },
    prev: { status: "active" },
  };
}

describe("content conflicts (Spec 7.4): convention/fact/lesson/note/task moves to conflicted", () => {
  it("the later-HLC side wins as head, the earlier side is kept as a conflict sibling, and ctxd review lists it", () => {
    const f = setup();
    const created = writeEntry(wctx(f, f.humanId), { scope: "notes", kind: "fact", title: "Original", body: "v0", request_id: newId() } as never) as {
      id: string;
      ref: string;
      rev: string;
    };

    const earlier = concurrentUpdate(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(1000, f.nodeId), payload: { body: "from node A" } });
    const later = concurrentUpdate(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(2000, f.nodeId), payload: { body: "from node B" } });

    applyEvent(f.db, earlier);
    const result = applyEvent(f.db, later);
    expect(result.outcome).toBe("conflict-resolved");

    const row = f.db.prepare("SELECT body, status, content_rev FROM entries WHERE entry_id = ?").get(created.id) as { body: string; status: string; content_rev: string };
    expect(row.body).toBe("from node B"); // later HLC is head
    expect(row.status).toBe("conflicted");
    expect(row.content_rev).toBe(later.rev);

    const siblings = f.db.prepare("SELECT rev, reason FROM entry_siblings WHERE entry_id = ?").all(created.id) as { rev: string; reason: string }[];
    expect(siblings).toEqual([{ rev: earlier.rev, reason: "conflict" }]);

    const report = buildReviewReport(f.db);
    expect(report.conflicted.map((r) => r.ref)).toContain(created.ref);
  });

  it("converges to the same outcome regardless of which concurrent event is applied first", () => {
    function run(order: "a-then-b" | "b-then-a"): { body: string; siblingReasons: string[] } {
      const f = setup();
      const created = writeEntry(wctx(f, f.humanId), { scope: "notes", kind: "convention", title: "C", body: "v0", request_id: newId() } as never) as { id: string; rev: string };
      const a = concurrentUpdate(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(1000, f.nodeId), payload: { body: "A" } });
      const b = concurrentUpdate(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(2000, f.nodeId), payload: { body: "B" } });
      if (order === "a-then-b") {
        applyEvent(f.db, a);
        applyEvent(f.db, b);
      } else {
        applyEvent(f.db, b);
        applyEvent(f.db, a);
      }
      const row = f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(created.id) as { body: string };
      const siblingReasons = (f.db.prepare("SELECT reason FROM entry_siblings WHERE entry_id = ?").all(created.id) as { reason: string }[]).map((r) => r.reason);
      return { body: row.body, siblingReasons };
    }

    const forward = run("a-then-b");
    const backward = run("b-then-a");
    expect(forward).toEqual(backward);
    expect(forward.body).toBe("B"); // later HLC wins either way
  });
});

describe("content conflicts (Spec 7.4): status/brief kinds are last-writer-wins, not conflicted", () => {
  it("records the loser as a sibling with reason lww, leaves status alone, and ctxd review lists it as auto-resolved", () => {
    const f = setup();
    const created = writeEntry(wctx(f, f.humanId), { scope: "notes", kind: "brief", title: "Daily", body: "v0", request_id: newId() } as never) as {
      id: string;
      ref: string;
      rev: string;
    };

    const earlier = concurrentUpdate(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(1000, f.nodeId), payload: { body: "stale" } });
    const later = concurrentUpdate(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(2000, f.nodeId), payload: { body: "fresh" } });

    applyEvent(f.db, later);
    applyEvent(f.db, earlier); // arrives after the event that already beat it

    const row = f.db.prepare("SELECT body, status FROM entries WHERE entry_id = ?").get(created.id) as { body: string; status: string };
    expect(row.body).toBe("fresh");
    expect(row.status).toBe("active"); // lww never moves status to conflicted

    const siblings = f.db.prepare("SELECT reason FROM entry_siblings WHERE entry_id = ?").all(created.id) as { reason: string }[];
    expect(siblings).toEqual([{ reason: "lww" }]);

    const report = buildReviewReport(f.db);
    expect(report.auto_resolved.map((r) => r.ref)).toContain(created.ref);
  });
});

// RP-AC-5: every status conflict case below must resolve the same way on every node (#198).
describe("status conflicts (Spec 7.4): a human event wins regardless of HLC", () => {
  it("a human's earlier status event beats an agent's later one", () => {
    const f = setup();
    const created = writeEntry(wctx(f, f.humanId), { scope: "notes", kind: "task", title: "T", body: "b", request_id: newId() } as never) as { id: string; rev: string };
    // The create event's own rev seeds content_rev/status_rev/relations_rev alike (Spec v6 4).
    const humanEvent = concurrentStatus(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(1000, f.nodeId), status: "archived", author: "human" });
    const agentEvent = concurrentStatus(f, { entryId: created.id, parentRev: created.rev, clientId: f.agentId, hlc: hlcAt(9000, f.nodeId), status: "active", author: "agent" });

    applyEvent(f.db, agentEvent);
    applyEvent(f.db, humanEvent);

    const row = f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(created.id) as { status: string };
    expect(row.status).toBe("archived"); // the human event, despite the earlier HLC
  });

  it("precedence comes from the event's author field, not this node's clients table (#198)", () => {
    const f = setup();
    const created = writeEntry(wctx(f, f.humanId), { scope: "notes", kind: "task", title: "T", body: "b", request_id: newId() } as never) as { id: string; rev: string };
    // A human client this node has never registered (another node's), stamped human, beats a later agent.
    const remoteHuman = concurrentStatus(f, { entryId: created.id, parentRev: created.rev, clientId: newId(), hlc: hlcAt(1000, f.nodeId), status: "archived", author: "human" });
    const agentEvent = concurrentStatus(f, { entryId: created.id, parentRev: created.rev, clientId: f.agentId, hlc: hlcAt(9000, f.nodeId), status: "active", author: "agent" });
    applyEvent(f.db, agentEvent);
    applyEvent(f.db, remoteHuman);
    expect((f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(created.id) as { status: string }).status).toBe("archived");
  });

  it("a legacy status event without author gets no precedence, even from this node's own human client (#198)", () => {
    const f = setup();
    const created = writeEntry(wctx(f, f.humanId), { scope: "notes", kind: "task", title: "T", body: "b", request_id: newId() } as never) as { id: string; rev: string };
    const legacyHuman = concurrentStatus(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(1000, f.nodeId), status: "archived" });
    const legacyAgent = concurrentStatus(f, { entryId: created.id, parentRev: created.rev, clientId: f.agentId, hlc: hlcAt(9000, f.nodeId), status: "active" });
    applyEvent(f.db, legacyAgent);
    applyEvent(f.db, legacyHuman);
    expect((f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(created.id) as { status: string }).status).toBe("active");
  });

  // The winning event decides the whole status part as a delta over its own causal parent (#253):
  // a review_after-only winner carries the parent's status, not the concurrent loser's.
  it("RP-AC-5: a winning concurrent review_after-only status event (the Markdown mirror's review date) carries its causal parent's status (#253)", () => {
    const f = setup();
    const created = writeEntry(wctx(f, f.humanId), { scope: "notes", kind: "task", title: "T", body: "b", request_id: newId() } as never) as { id: string; rev: string };
    const earlier = concurrentStatus(f, { entryId: created.id, parentRev: created.rev, clientId: f.agentId, hlc: hlcAt(1000, f.nodeId), status: "archived", author: "agent" });
    const reviewDate: WireEvent = { ...concurrentStatus(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(2000, f.nodeId), status: "unused" }), payload: { review_after: "2027-01-15", author: "human" }, prev: { review_after: null } };
    applyEvent(f.db, earlier);
    expect(() => applyEvent(f.db, reviewDate)).not.toThrow();
    expect(f.db.prepare("SELECT status, review_after, status_rev FROM entries WHERE entry_id = ?").get(created.id)).toEqual({ status: "active", review_after: "2027-01-15", status_rev: reviewDate.rev });
  });

  it("between two non-human events, the later HLC wins", () => {
    const f = setup();
    const created = writeEntry(wctx(f, f.humanId), { scope: "notes", kind: "task", title: "T", body: "b", request_id: newId() } as never) as { id: string; rev: string };
    const earlier = concurrentStatus(f, { entryId: created.id, parentRev: created.rev, clientId: f.agentId, hlc: hlcAt(1000, f.nodeId), status: "archived" });
    const later = concurrentStatus(f, { entryId: created.id, parentRev: created.rev, clientId: f.agentId, hlc: hlcAt(2000, f.nodeId), status: "active" });

    applyEvent(f.db, earlier);
    applyEvent(f.db, later);

    const row = f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(created.id) as { status: string };
    expect(row.status).toBe("active");
  });
});

describe("clearing a content conflict", () => {
  it("ctxd review --approve returns a conflicted entry to active, reusing the existing resolve path", () => {
    const f = setup();
    const created = writeEntry(wctx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "v0", request_id: newId() } as never) as { id: string; ref: string; rev: string };
    const a = concurrentUpdate(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(1000, f.nodeId), payload: { body: "A" } });
    const b = concurrentUpdate(f, { entryId: created.id, parentRev: created.rev, clientId: f.humanId, hlc: hlcAt(2000, f.nodeId), payload: { body: "B" } });
    applyEvent(f.db, a);
    applyEvent(f.db, b);
    expect((f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(created.id) as { status: string }).status).toBe("conflicted");

    const resolved = resolveEntry(wctx(f, f.humanId), created.ref);
    expect(resolved.status).toBe("active");
  });
});

describe("a winning conflict resolution closes open flags, like any other content edit (regression)", () => {
  it("content conflict", () => {
    const f = setup();
    const created = writeEntry(wctx(f, f.humanId), { scope: "notes", kind: "fact", title: "F", body: "v0", request_id: newId() } as never) as { id: string; ref: string; rev: string };
    flagEntry(wctx(f, f.humanId), { ref: created.ref, problem: "stale", reason: "outdated" });
    const { flag_id: flagId } = f.db.prepare("SELECT flag_id, resolved FROM flags WHERE entry_id = ?").get(created.id) as { flag_id: string; resolved: string | null };
    expect((f.db.prepare("SELECT resolved FROM flags WHERE entry_id = ?").get(created.id) as { resolved: string | null }).resolved).toBeNull();

    // The entry's status flipped to 'flagged' when flagEntry ran; re-read its post-flag content
    // rev as the baseline both concurrent updates build from.
    const flagged = f.db.prepare("SELECT content_rev FROM entries WHERE entry_id = ?").get(created.id) as { content_rev: string };
    const a = concurrentUpdate(f, { entryId: created.id, parentRev: flagged.content_rev, clientId: f.humanId, hlc: hlcAt(1000, f.nodeId), payload: { body: "A", closes_flags: [flagId] } });
    const b = concurrentUpdate(f, { entryId: created.id, parentRev: flagged.content_rev, clientId: f.humanId, hlc: hlcAt(2000, f.nodeId), payload: { body: "B", closes_flags: [flagId] } });
    applyEvent(f.db, a);
    applyEvent(f.db, b); // later HLC: wins, and closes the flag it observed, same as an ordinary edit

    const flag = f.db.prepare("SELECT resolved FROM flags WHERE entry_id = ?").get(created.id) as { resolved: string | null };
    expect(flag.resolved).toBe("edit");
  });
});

// KM-AC-1: the human approves a decision on one node while an agent on another node adds a
// relation to it. Status and relations are separate parts (Spec 7.3), so both apply after sync,
// in either delivery order, with no conflict.
describe("status and relations are separate parts (Spec 7.3)", () => {
  function run(order: "approve-first" | "relate-first") {
    const f = setup();
    const ctx = wctx(f, f.humanId);
    const decision = writeEntry(ctx, { scope: "notes", kind: "decision", title: "Use SQLite", body: "Body.", request_id: newId() } as never) as { id: string; ref: string };
    setEntryStatus(ctx, decision.ref, "proposed");
    const task = writeEntry(ctx, { scope: "notes", kind: "task", title: "Add storage", body: "Body.", request_id: newId() } as never) as { ref: string };
    const before = f.db.prepare("SELECT status_rev, relations_rev FROM entries WHERE entry_id = ?").get(decision.id) as { status_rev: string; relations_rev: string };

    const approveId = newId();
    const approve: WireEvent = {
      eventId: approveId,
      originNode: newId(), // node A
      originSeq: 1,
      hlc: hlcAt(Date.now() + 1000, f.nodeId),
      scopeId: f.scopeId,
      entryId: decision.id,
      op: "resolve",
      part: "status",
      parentRevs: [before.status_rev],
      rev: makeRev(revVersion(before.status_rev) + 1, approveId),
      clientId: f.humanId,
      sessionRef: null,
      requestId: null,
      requestHash: null,
      payload: {},
      prev: null,
    };
    const relateId = newId();
    const linkId = newId();
    const relate: WireEvent = {
      eventId: relateId,
      originNode: newId(), // node B, which never saw the approval
      originSeq: 1,
      hlc: hlcAt(Date.now() + 2000, f.nodeId),
      scopeId: f.scopeId,
      entryId: decision.id,
      op: "relate",
      part: "relations",
      parentRevs: [],
      rev: makeRev(revVersion(before.relations_rev) + 1, relateId),
      clientId: f.agentId,
      sessionRef: null,
      requestId: null,
      requestHash: null,
      payload: { type: "relates_to", ref: task.ref, note: null, link_id: linkId },
      prev: null,
    };

    const outcomes = (order === "approve-first" ? [approve, relate] : [relate, approve]).map((e) => applyEvent(f.db, e).outcome);
    expect(outcomes).toEqual(["fast-forward", "fast-forward"]);

    const row = f.db.prepare("SELECT status, approved_by, status_rev, relations_rev FROM entries WHERE entry_id = ?").get(decision.id) as Record<string, string>;
    expect(row).toEqual({ status: "active", approved_by: f.humanId, status_rev: approve.rev, relations_rev: relate.rev });
    const relations = f.db.prepare("SELECT link_id, type, target FROM relations WHERE entry_id = ? AND removed_event IS NULL").all(decision.id);
    expect(relations).toEqual([{ link_id: linkId, type: "relates_to", target: task.ref }]);
    const siblings = f.db.prepare("SELECT COUNT(*) AS n FROM entry_siblings WHERE entry_id = ?").get(decision.id) as { n: number };
    expect(siblings.n).toBe(0);
    expect(buildReviewReport(f.db).conflicted).toEqual([]);
    return { status: row.status, relations: relations.length };
  }

  it("KM-AC-1: a concurrent approval and relation on one decision both apply with no conflict, in either delivery order", () => {
    expect(run("approve-first")).toEqual(run("relate-first"));
  });
});
