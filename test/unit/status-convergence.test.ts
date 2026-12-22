import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compareHlc, decodeHlc, encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { setEntryStatus } from "../../src/store/tidy.js";
import { rebuild } from "../../src/store/rebuild.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent } from "../../src/sync/apply.js";
import { makeRev, revVersion } from "../../src/core/ids.js";
import { appendSideEvent, seqAllocator } from "../../src/store/write.js";
import { applyEvent as materialize } from "../../src/store/materialize.js";
import { nextEventHlc } from "../../src/store/hlc.js";
import { contentConflictSiblingIds, openFlagIds } from "../../src/store/status-history.js";
import { resolveEntry } from "../../src/store/review.js";
import { unflagEntry } from "../../src/store/flag.js";
import { purgeEntry } from "../../src/store/purge.js";

/**
 * RP-AC-5, Spec 7.4 "Status (all kinds)": a human-client event wins, otherwise the later HLC.
 * Every node has its own human client id and knows only its own clients (clients do not
 * replicate), so the precedence must come from the event itself (#198). Fixture names are
 * invented (AGENTS.md).
 */

interface Node {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
  agentId: string;
}

function now(): string {
  return new Date().toISOString();
}

function makeNode(notesId: string): Node {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-status-conv-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesId, now());
  // Distinct per node, as `ctxd init` makes them; neither node registers the other's clients.
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const agentId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(agentId, nodeId, newId(), now());
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, agentId };
}

function ctx(n: Node, clientId: string): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId };
}

/** Everything `from` has that `to` lacks. `fresh` re-sends from the start, so every event arrives a second time. */
function pull(from: Node, to: Node, vectors: Map<string, Record<string, number>>, fresh = false): void {
  const key = `${from.nodeId}>${to.nodeId}`;
  const vector = fresh ? {} : { ...(vectors.get(key) ?? {}) };
  let more = true;
  while (more) {
    const res = servePull(from.db, "home", { node: to.nodeId, vector, limit: 500 });
    for (const event of res.events) applyEvent(to.db, event);
    Object.assign(vector, res.through);
    more = res.more;
  }
  vectors.set(key, vector);
}

function statusState(n: Node, entryId: string): string {
  return JSON.stringify([
    n.db.prepare("SELECT status, status_before, status_rev FROM entries WHERE entry_id = ?").get(entryId),
    n.db.prepare("SELECT part, rev, event_id, reason FROM entry_siblings WHERE entry_id = ? ORDER BY part, rev, event_id").all(entryId),
  ]);
}

/** The status event written on `n` for this entry with this status. */
function statusEvent(n: Node, entryId: string, status: string): { event_id: string; hlc: string; rev: string } {
  return n.db
    .prepare("SELECT event_id, hlc, rev FROM events WHERE entry_id = ? AND op = 'status' AND json_extract(payload, '$.status') = ?")
    .get(entryId, status) as never;
}

type Actor = "human" | "agent";

interface Scenario {
  actorA: Actor;
  actorB: Actor;
  aFirst: boolean;
  syncAFirst: boolean;
  duplicate: boolean;
  legacy: boolean;
}

/**
 * One entry replicated to two home nodes; then, partitioned, node A sets it `archived` and node B
 * sets it `superseded`, each as the given actor, on the same status_rev. Returns both nodes after
 * syncing both ways. `legacy` strips `author` from the two status events before they replicate,
 * as an event written before schema 29 would look.
 */
function runScenario(s: Scenario): { a: Node; b: Node; entryId: string } {
  const notesId = newId();
  const a = makeNode(notesId);
  const b = makeNode(notesId);
  const vectors = new Map<string, Record<string, number>>();
  const created = writeEntry(ctx(a, a.humanId), { scope: "notes", kind: "task", title: "Ship the sample-app beta", body: "b", request_id: newId() } as never) as { id: string; ref: string };
  pull(a, b, vectors);

  const writeA = () => setEntryStatus(ctx(a, s.actorA === "human" ? a.humanId : a.agentId), created.ref, "archived");
  const writeB = () => setEntryStatus(ctx(b, s.actorB === "human" ? b.humanId : b.agentId), created.ref, "superseded");
  // Each node has its own clock: let the physical time move between the two writes, so the
  // second write's HLC is the later one whatever the random node ids are.
  const nextMillisecond = () => {
    const start = Date.now();
    while (Date.now() === start);
  };
  if (s.aFirst) {
    writeA();
    nextMillisecond();
    writeB();
  } else {
    writeB();
    nextMillisecond();
    writeA();
  }
  if (s.legacy) {
    for (const n of [a, b]) n.db.prepare("UPDATE events SET payload = json_remove(payload, '$.author') WHERE op = 'status'").run();
  }

  const order: [Node, Node][] = s.syncAFirst ? [[a, b], [b, a]] : [[b, a], [a, b]];
  for (const [from, to] of order) pull(from, to, vectors);
  if (s.duplicate) for (const [from, to] of order) pull(from, to, vectors, true);
  return { a, b, entryId: created.id };
}

function expectedWinner(s: Scenario, a: Node, b: Node, entryId: string): string {
  const evA = statusEvent(a, entryId, "archived");
  const evB = statusEvent(b, entryId, "superseded");
  const humanA = !s.legacy && s.actorA === "human";
  const humanB = !s.legacy && s.actorB === "human";
  if (humanA !== humanB) return humanA ? "archived" : "superseded";
  return compareHlc(evA.hlc, evB.hlc) > 0 ? "archived" : "superseded";
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  actorA: fc.constantFrom<Actor>("human", "agent"),
  actorB: fc.constantFrom<Actor>("human", "agent"),
  aFirst: fc.boolean(),
  syncAFirst: fc.boolean(),
  duplicate: fc.boolean(),
  legacy: fc.boolean(),
});

describe("RP-AC-5: status conflicts converge across nodes with distinct human clients (Spec 7.4, #198)", () => {
  it("RP-AC-5: both nodes pick the same winner, status_before, status_rev and loser sibling, before and after rebuild", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const { a, b, entryId } = runScenario(s);
        const winner = expectedWinner(s, a, b, entryId);
        expect((a.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(entryId) as { status: string }).status).toBe(winner);
        expect(statusState(b, entryId)).toBe(statusState(a, entryId));
        const loser = winner === "archived" ? statusEvent(b, entryId, "superseded") : statusEvent(a, entryId, "archived");
        expect(a.db.prepare("SELECT reason FROM entry_siblings WHERE entry_id = ? AND part = 'status' AND event_id = ?").get(entryId, loser.event_id)).toEqual({ reason: "lww" });
        const before = statusState(a, entryId);
        rebuild(a.db);
        rebuild(b.db);
        expect(statusState(a, entryId)).toBe(before);
        expect(statusState(b, entryId)).toBe(before);
      }),
      { numRuns: 40 },
    );
  }, 60_000);

  it("RP-AC-5: the human's change wins on both nodes when the two humans' ids differ and only one side is human", () => {
    for (const aFirst of [true, false]) {
      const s: Scenario = { actorA: "human", actorB: "agent", aFirst, syncAFirst: !aFirst, duplicate: false, legacy: false };
      const { a, b, entryId } = runScenario(s);
      for (const n of [a, b]) expect((n.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(entryId) as { status: string }).status).toBe("archived");
    }
  });

  it("RP-AC-5: two humans on different nodes resolve by HLC on both nodes, not each toward its own human", () => {
    const s: Scenario = { actorA: "human", actorB: "human", aFirst: true, syncAFirst: true, duplicate: false, legacy: false };
    const { a, b, entryId } = runScenario(s);
    expect(compareHlc(statusEvent(b, entryId, "superseded").hlc, statusEvent(a, entryId, "archived").hlc)).toBeGreaterThan(0);
    for (const n of [a, b]) expect((n.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(entryId) as { status: string }).status).toBe("superseded");
  });

  it("RP-AC-5: a legacy status event without author gets no human precedence, even on the node whose human wrote it", () => {
    // A's human writes first (earlier HLC), B's agent later: with no author field, the later HLC wins everywhere.
    const s: Scenario = { actorA: "human", actorB: "agent", aFirst: true, syncAFirst: true, duplicate: false, legacy: true };
    const { a, b, entryId } = runScenario(s);
    expect(compareHlc(statusEvent(b, entryId, "superseded").hlc, statusEvent(a, entryId, "archived").hlc)).toBeGreaterThan(0);
    for (const n of [a, b]) expect((n.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(entryId) as { status: string }).status).toBe("superseded");
  });
});

/**
 * #253: every op that moves status_rev (status, the Markdown mirror's review_after-only status
 * event, flag, unflag, resolve, quarantine, unquarantine and content-part delete), plus content
 * edits that close flags, goes through the same Spec 7.4 status check. Each op is written here the
 * way its production writer writes it (parent = the status_rev it read; `closes_flags` on closers),
 * without the writers' preconditions, so every pair is exercised.
 */
type StatusOp = "archive" | "supersede" | "activate" | "reviewDate" | "flag" | "unsafeFlag" | "unflag" | "resolve" | "quarantine" | "unquarantine" | "delete" | "edit";
const STATUS_OPS: StatusOp[] = ["archive", "supersede", "activate", "reviewDate", "flag", "unsafeFlag", "unflag", "resolve", "quarantine", "unquarantine", "delete", "edit"];

/** `fields` replaces an edit's default body change (an update carries only the fields it changes). */
function writeOp(n: Node, clientId: string, entryId: string, op: StatusOp, fields?: Record<string, unknown>): string {
  const row = n.db.prepare("SELECT scope_id, status, status_rev, content_rev, review_after, body FROM entries WHERE entry_id = ?").get(entryId) as {
    scope_id: string;
    status: string;
    status_rev: string;
    content_rev: string;
    review_after: string | null;
    body: string;
  };
  const eventId = newId();
  const hlc = nextEventHlc(n.db, n.clock);
  let part: "status" | "content" = "status";
  let name: string = op;
  let base = row.status_rev;
  let payload: Record<string, unknown> = {};
  let prev: Record<string, unknown> | null = { status: row.status };
  const closes = () => openFlagIds(n.db, entryId);
  switch (op) {
    case "archive":
      [name, payload] = ["status", { status: "archived", closes_flags: closes() }];
      break;
    case "supersede":
      [name, payload] = ["status", { status: "superseded", closes_flags: closes() }];
      break;
    case "activate":
      [name, payload] = ["status", { status: "active" }];
      break;
    case "reviewDate":
      [name, payload, prev] = ["status", { review_after: `2027-0${1 + (hlc.charCodeAt(hlc.length - 1) % 9)}-15` }, { review_after: row.review_after }];
      break;
    case "flag":
    case "unsafeFlag":
      [name, payload, prev] = ["flag", { flag_id: newId(), problem: op === "flag" ? "stale" : "unsafe", reason: "sample reason" }, null];
      break;
    case "unflag":
      [payload, prev] = [{ closes_flags: closes() }, null];
      break;
    case "resolve":
      // As `ctxd review --approve` writes it: the content conflict losers it saw (#322).
      [payload, prev] = [{ resolves_siblings: row.status === "conflicted" ? contentConflictSiblingIds(n.db, entryId) : [] }, null];
      break;
    case "delete":
      part = "content";
      break;
    case "edit":
      [part, name, base, payload, prev] = ["content", "update", row.content_rev, { ...(fields ?? { body: `edit ${eventId}` }), closes_flags: closes() }, fields ? null : { body: row.body }];
      break;
  }
  const rev = makeRev(revVersion(base) + 1, eventId);
  const c = ctx(n, clientId);
  n.db.transaction(() => {
    appendSideEvent(n.db, c, seqAllocator(n.db, n.nodeId), { scopeId: row.scope_id, entryId, op: name, part, rev, parentRevs: [base], payload, prev, eventId, hlc });
    materialize(n.db, { eventId, scopeId: row.scope_id, entryId, op: name, part, rev, clientId, hlc, payload, prev });
  })();
  return eventId;
}

/**
 * Replicated, rebuildable state of one entry: the whole status part, content head, every sibling
 * (status and content: #322 makes an edit chain record the same content losers on every node) and
 * flag rows.
 */
function fullState(n: Node, entryId: string): string {
  return JSON.stringify([
    n.db.prepare("SELECT status, status_before, review_after, approved_by, approved_hlc, status_rev, content_rev, title, summary, body, tags FROM entries WHERE entry_id = ?").get(entryId),
    n.db.prepare("SELECT part, rev, event_id, reason FROM entry_siblings WHERE entry_id = ? ORDER BY part, rev, event_id").all(entryId),
    n.db.prepare("SELECT flag_id, problem, flagged_hlc, resolved FROM flags WHERE entry_id = ? ORDER BY flag_id").all(entryId),
  ]);
}

function nextMillisecond(): void {
  const start = Date.now();
  while (Date.now() === start);
}

interface OpsScenario {
  /** Entry kind: `status` (default) has last-writer-wins content; `task` gets the `conflicted` overlay on a content conflict. */
  kind?: "status" | "task";
  pre: "none" | "flagged" | "quarantined";
  opsA: StatusOp[];
  opsB: StatusOp[];
  /** Per op, whether the node's human writes it (otherwise its agent); missing entries mean `humanA`/`humanB`. */
  humansA?: boolean[];
  humansB?: boolean[];
  humanA: boolean;
  humanB: boolean;
  aFirst: boolean;
  syncAFirst: boolean;
  duplicate: boolean;
}

/**
 * One entry of `s.kind` (default `status`, whose content is last-writer-wins, so concurrent edits
 * never add the `conflicted` overlay; `task` adds it) replicated to two nodes, optionally flagged or quarantined first;
 * then, partitioned, each node writes its ops as one actor; then both sync, in either order.
 */
function runOps(s: OpsScenario): { a: Node; b: Node; entryId: string; flagEvents: number } {
  const notesId = newId();
  const a = makeNode(notesId);
  const b = makeNode(notesId);
  const vectors = new Map<string, Record<string, number>>();
  const created = writeEntry(ctx(a, a.humanId), { scope: "notes", kind: s.kind ?? "status", title: "Sample-app rollout", body: "v0", request_id: newId() } as never) as { id: string };
  if (s.pre === "flagged") writeOp(a, a.agentId, created.id, "flag");
  if (s.pre === "quarantined") writeOp(a, a.humanId, created.id, "quarantine");
  pull(a, b, vectors);

  const side = (n: Node, human: boolean, humans: boolean[] | undefined, ops: StatusOp[]) => () => {
    ops.forEach((op, i) => {
      writeOp(n, (humans?.[i] ?? human) ? n.humanId : n.agentId, created.id, op);
      nextMillisecond();
    });
  };
  const sideA = side(a, s.humanA, s.humansA, s.opsA);
  const sideB = side(b, s.humanB, s.humansB, s.opsB);
  const [first, second] = s.aFirst ? [sideA, sideB] : [sideB, sideA];
  first();
  nextMillisecond();
  second();

  const order: [Node, Node][] = s.syncAFirst ? [[a, b], [b, a]] : [[b, a], [a, b]];
  for (const [from, to] of order) pull(from, to, vectors);
  if (s.duplicate) for (const [from, to] of order) pull(from, to, vectors, true);
  const flagEvents = (a.db.prepare("SELECT COUNT(*) AS n FROM events WHERE entry_id = ? AND op = 'flag'").get(created.id) as { n: number }).n;
  return { a, b, entryId: created.id, flagEvents };
}

const opsArb = fc.array(fc.constantFrom(...STATUS_OPS), { minLength: 1, maxLength: 2 });
const opsScenarioArb: fc.Arbitrary<OpsScenario> = fc.record({
  pre: fc.constantFrom<OpsScenario["pre"]>("none", "flagged", "quarantined"),
  opsA: opsArb,
  opsB: opsArb,
  humansA: fc.array(fc.boolean(), { minLength: 2, maxLength: 2 }),
  humansB: fc.array(fc.boolean(), { minLength: 2, maxLength: 2 }),
  humanA: fc.boolean(),
  humanB: fc.boolean(),
  aFirst: fc.boolean(),
  syncAFirst: fc.boolean(),
  duplicate: fc.boolean(),
});

function statusOf(n: Node, entryId: string): { status: string; status_before: string | null; review_after: string | null } {
  return n.db.prepare("SELECT status, status_before, review_after FROM entries WHERE entry_id = ?").get(entryId) as never;
}

function flagRows(n: Node, entryId: string): { flag_id: string; problem: string; resolved: string | null }[] {
  return n.db.prepare("SELECT flag_id, problem, resolved FROM flags WHERE entry_id = ? ORDER BY flagged_hlc").all(entryId) as never;
}

/** A synthetic concurrent event from a third node, delivered by sync, for the deterministic cases below. */
function remoteEvent(n: Node, entryId: string, args: { op: string; part?: "status" | "content"; parentRev: string; hlc: string; payload: Record<string, unknown>; prev?: Record<string, unknown> | null }) {
  const eventId = newId();
  const scopeId = (n.db.prepare("SELECT scope_id FROM entries WHERE entry_id = ?").get(entryId) as { scope_id: string }).scope_id;
  return {
    eventId,
    originNode: newId(),
    originSeq: 1,
    hlc: args.hlc,
    scopeId,
    entryId,
    op: args.op,
    part: args.part ?? "status",
    parentRevs: [args.parentRev],
    rev: makeRev(revVersion(args.parentRev) + 1, eventId),
    clientId: newId(),
    sessionRef: null,
    requestId: null,
    requestHash: null,
    payload: args.payload,
    prev: args.prev ?? null,
  } as const;
}

describe("RP-AC-5: every op that moves status_rev goes through the status conflict check (Spec 7.4, #253)", () => {
  it("RP-AC-5: random pairs of flag, unflag, resolve, quarantine, unquarantine, delete, review-date, status and edit events converge on both nodes, before and after rebuild", async () => {
    await fc.assert(
      fc.property(opsScenarioArb, (s) => {
        const { a, b, entryId, flagEvents } = runOps(s);
        const state = fullState(a, entryId);
        expect(fullState(b, entryId)).toBe(state);
        // A losing flag stays visible: every flag event has its row on both nodes.
        expect(flagRows(a, entryId)).toHaveLength(flagEvents);
        rebuild(a.db);
        rebuild(b.db);
        expect(fullState(a, entryId)).toBe(state);
        expect(fullState(b, entryId)).toBe(state);
      }),
      { numRuns: Number(process.env.CTXD_PROPERTY_RUNS ?? 150) },
    );
  }, 180_000);

  it("RP-AC-5: a concurrent quarantine and status change pick the same winner in both delivery orders (the issue's example)", () => {
    for (const syncAFirst of [true, false]) {
      const { a, b, entryId } = runOps({ pre: "none", opsA: ["quarantine"], opsB: ["archive"], humanA: true, humanB: false, aFirst: false, syncAFirst, duplicate: false });
      for (const n of [a, b]) expect(statusOf(n, entryId).status).toBe("quarantined"); // the human's quarantine beats the agent's later archive
      expect(fullState(b, entryId)).toBe(fullState(a, entryId));
    }
  });

  it("RP-AC-5: a winning review_after-only event keeps its causal parent's status, whichever event a node applied first", () => {
    for (const syncAFirst of [true, false]) {
      const { a, b, entryId } = runOps({ pre: "none", opsA: ["archive"], opsB: ["reviewDate"], humanA: false, humanB: false, aFirst: true, syncAFirst, duplicate: false });
      for (const n of [a, b]) {
        const st = statusOf(n, entryId);
        expect(st.status).toBe("active"); // the review date (later HLC) wins the whole part over its parent, the active entry
        expect(st.review_after).toMatch(/^2027-/);
      }
    }
  });

  it("RP-AC-5: a flag concurrent with an archive stays open on both nodes, in both delivery orders", () => {
    for (const syncAFirst of [true, false]) {
      const { a, b, entryId } = runOps({ pre: "none", opsA: ["unsafeFlag"], opsB: ["archive"], humanA: false, humanB: false, aFirst: true, syncAFirst, duplicate: false });
      for (const n of [a, b]) {
        expect(statusOf(n, entryId).status).toBe("archived");
        expect(flagRows(n, entryId).map((f) => f.resolved)).toEqual([null]); // the archive never saw it, so it does not close it
      }
    }
  });

  it("RP-AC-5: an archive displaced by a later concurrent winner reopens the flags it closed while it was provisional", () => {
    for (const syncAFirst of [true, false]) {
      const { a, b, entryId } = runOps({ pre: "flagged", opsA: ["archive"], opsB: ["activate"], humanA: false, humanB: true, aFirst: true, syncAFirst, duplicate: false });
      for (const n of [a, b]) {
        expect(statusOf(n, entryId).status).toBe("active");
        expect(flagRows(n, entryId).map((f) => f.resolved)).toEqual([null]);
      }
    }
  });

  it("RP-AC-5: a losing unflag closes nothing and restores nothing; a winning one restores the status_before its own history recorded", () => {
    // Loses: the human's unflag is earlier than the other human's archive (equal precedence, later HLC wins).
    const lost = runOps({ pre: "flagged", opsA: ["unflag"], opsB: ["supersede"], humanA: true, humanB: true, aFirst: true, syncAFirst: true, duplicate: false });
    for (const n of [lost.a, lost.b]) {
      expect(statusOf(n, lost.entryId).status).toBe("superseded");
      expect(flagRows(n, lost.entryId).map((f) => f.resolved)).toEqual(["supersede"]); // the supersede saw the flag open
    }
    // Wins: the human's unflag beats the agent's quarantine, on the node that quarantined first too.
    const won = runOps({ pre: "flagged", opsA: ["unflag"], opsB: ["quarantine"], humanA: true, humanB: false, aFirst: false, syncAFirst: false, duplicate: false });
    for (const n of [won.a, won.b]) {
      expect(statusOf(n, won.entryId)).toMatchObject({ status: "active", status_before: null });
      expect(flagRows(n, won.entryId).map((f) => f.resolved)).toEqual(["unflagged"]);
    }
  });

  it("RP-AC-5: an additional flag on an already-flagged entry adds its row without contending for the status part", () => {
    for (const syncAFirst of [true, false]) {
      const { a, b, entryId } = runOps({ pre: "flagged", opsA: ["unsafeFlag"], opsB: ["archive"], humanA: false, humanB: false, aFirst: true, syncAFirst, duplicate: false });
      for (const n of [a, b]) {
        expect(statusOf(n, entryId).status).toBe("archived");
        expect(flagRows(n, entryId).map((f) => [f.problem, f.resolved])).toEqual([["stale", "archive"], ["unsafe", null]]);
        expect(n.db.prepare("SELECT COUNT(*) AS n FROM entry_siblings WHERE entry_id = ?").get(entryId)).toEqual({ n: 0 });
      }
    }
  });

  it("RP-AC-5: a concurrent content-part delete is checked against status_rev, not content_rev", () => {
    const { a, b, entryId } = runOps({ pre: "none", opsA: ["delete"], opsB: ["edit"], humanA: true, humanB: false, aFirst: true, syncAFirst: false, duplicate: false });
    for (const n of [a, b]) expect(statusOf(n, entryId).status).toBe("deleted"); // nothing else touched status: a fast-forward, not a conflict
    expect(a.db.prepare("SELECT COUNT(*) AS n FROM entry_siblings WHERE entry_id = ?").get(entryId)).toEqual({ n: 0 });
    // A delete really concurrent with a status change contends with it.
    const raced = runOps({ pre: "none", opsA: ["delete"], opsB: ["archive"], humanA: true, humanB: false, aFirst: true, syncAFirst: false, duplicate: false });
    for (const n of [raced.a, raced.b]) expect(statusOf(n, raced.entryId).status).toBe("deleted");
    expect(raced.a.db.prepare("SELECT reason FROM entry_siblings WHERE entry_id = ? AND part = 'status'").all(raced.entryId)).toEqual([{ reason: "lww" }]);
  });

  it("RP-AC-5: a late concurrent unsafe flag delivered after an edit stays open (the edit never observed it)", () => {
    const notesId = newId();
    const a = makeNode(notesId);
    const created = writeEntry(ctx(a, a.humanId), { scope: "notes", kind: "status", title: "Sample-app rollout", body: "v0", request_id: newId() } as never) as { id: string };
    const createdRev = (a.db.prepare("SELECT status_rev FROM entries WHERE entry_id = ?").get(created.id) as { status_rev: string }).status_rev;
    writeOp(a, a.agentId, created.id, "edit");
    // Written on another node, unaware of the edit, with a lower HLC than the edit's.
    const editHlc = (a.db.prepare("SELECT hlc FROM events WHERE entry_id = ? AND op = 'update'").get(created.id) as { hlc: string }).hlc;
    const flagHlc = encodeHlc({ physical: decodeHlc(editHlc).physical - 1, counter: 0, node: newId() });
    applyEvent(a.db, remoteEvent(a, created.id, { op: "flag", parentRev: createdRev, hlc: flagHlc, payload: { flag_id: newId(), problem: "unsafe", reason: "sample reason" } }) as never);
    expect(flagRows(a, created.id).map((f) => f.resolved)).toEqual([null]);
  });
});

describe("RP-AC-5: flags closed before #253 stay closed after an upgrade rebuild", () => {
  it("RP-AC-5: closers without closes_flags close the flags with a lower HLC, so a rebuild does not reopen them", () => {
    const notesId = newId();
    const a = makeNode(notesId);
    const created = writeEntry(ctx(a, a.humanId), { scope: "notes", kind: "status", title: "Sample-app rollout", body: "v0", request_id: newId() } as never) as { id: string };
    writeOp(a, a.agentId, created.id, "unsafeFlag");
    nextMillisecond();
    writeOp(a, a.agentId, created.id, "edit"); // closes it ("edit")
    nextMillisecond();
    writeOp(a, a.agentId, created.id, "flag");
    nextMillisecond();
    writeOp(a, a.humanId, created.id, "archive"); // closes the second one ("archive")
    nextMillisecond();
    writeOp(a, a.agentId, created.id, "flag"); // after the archive: stays open
    const before = flagRows(a, created.id).map((f) => [f.problem, f.resolved]);
    expect(before).toEqual([["unsafe", "edit"], ["stale", "archive"], ["stale", null]]);
    // As those events were written before the field existed.
    a.db.prepare("UPDATE events SET payload = json_remove(payload, '$.closes_flags') WHERE entry_id = ?").run(created.id);
    rebuild(a.db);
    expect(flagRows(a, created.id).map((f) => [f.problem, f.resolved])).toEqual(before);
  });
});

/**
 * #322, Spec 7.4 content of a non-LWW kind: concurrent edits are decided by fork choice, like the
 * status part, so every node records the same content losers for an edit chain; and the
 * `conflicted` overlay is derived from those losers and the winning status history, so it does not
 * depend on whether a status event arrived before or after the conflict.
 */
/** Weighted toward edits, so most runs put a content fork against status-moving events. */
const contentOpsArb = fc.array(fc.oneof({ arbitrary: fc.constant<StatusOp>("edit"), weight: 3 }, { arbitrary: fc.constantFrom(...STATUS_OPS), weight: 2 }), { minLength: 1, maxLength: 3 });
const contentScenarioArb: fc.Arbitrary<OpsScenario> = opsScenarioArb.chain((s) => fc.record({ opsA: contentOpsArb, opsB: contentOpsArb }).map((ops) => ({ ...s, ...ops, humansA: [...(s.humansA ?? []), false], humansB: [...(s.humansB ?? []), false] })));

describe("RP-AC-5: content conflicts on an edit chain and the conflicted overlay converge (Spec 7.4, #322)", () => {
  it("RP-AC-5: random pairs of edits and status-moving events on a conflicting kind converge on both nodes, before and after rebuild", async () => {
    await fc.assert(
      fc.property(contentScenarioArb, (s) => {
        const { a, b, entryId } = runOps({ ...s, kind: "task" });
        const state = fullState(a, entryId);
        expect(fullState(b, entryId)).toBe(state);
        rebuild(a.db);
        rebuild(b.db);
        expect(fullState(a, entryId)).toBe(state);
        expect(fullState(b, entryId)).toBe(state);
      }),
      { numRuns: Number(process.env.CTXD_PROPERTY_RUNS ?? 150) },
    );
  }, 180_000);

  it("RP-AC-5: one edit against a chain of two records the whole losing branch on both nodes (the issue's counterexample)", () => {
    for (const kind of ["status", "task"] as const) {
      for (const aFirst of [true, false]) {
        for (const syncAFirst of [true, false]) {
          const { a, b, entryId } = runOps({ kind, pre: "none", opsA: ["edit"], opsB: ["edit", "edit"], humanA: false, humanB: false, aFirst, syncAFirst, duplicate: false });
          expect(fullState(b, entryId)).toBe(fullState(a, entryId));
          const siblings = a.db.prepare("SELECT reason FROM entry_siblings WHERE entry_id = ? AND part = 'content'").all(entryId) as { reason: string }[];
          // The earlier branch loses as a whole: A's single edit, or both of B's.
          expect(siblings.length).toBe(aFirst ? 1 : 2);
          for (const sib of siblings) expect(sib.reason).toBe(kind === "task" ? "conflict" : "lww");
        }
      }
    }
  });

  it("RP-AC-5: a content winner is merged over its own parent, not over the losing branch's fields", () => {
    for (const syncAFirst of [true, false]) {
      const notesId = newId();
      const a = makeNode(notesId);
      const b = makeNode(notesId);
      const vectors = new Map<string, Record<string, number>>();
      const created = writeEntry(ctx(a, a.humanId), { scope: "notes", kind: "task", title: "Sample-app rollout", body: "v0", summary: "s0", request_id: newId() } as never) as { id: string; ref: string };
      pull(a, b, vectors);
      // A changes the summary; later, B (unaware) changes only the body and wins by HLC.
      writeOp(a, a.agentId, created.id, "edit", { summary: "summary from A" });
      nextMillisecond();
      writeOp(b, b.agentId, created.id, "edit", { body: "body from B" });
      const order: [Node, Node][] = syncAFirst ? [[a, b], [b, a]] : [[b, a], [a, b]];
      for (const [from, to] of order) pull(from, to, vectors);
      for (const n of [a, b]) {
        expect(n.db.prepare("SELECT summary, body, status FROM entries WHERE entry_id = ?").get(created.id)).toEqual({ summary: "s0", body: "body from B", status: "conflicted" });
      }
      expect(fullState(b, created.id)).toBe(fullState(a, created.id));
    }
  });

  it("RP-AC-5: a status event concurrent with a content conflict leaves the same status in both delivery orders", () => {
    for (const syncAFirst of [true, false]) {
      // A edits; B edits and then flags. On main, A applied the flag after the conflict (flagged) and B the conflict after the flag (conflicted).
      // The overlay leaves a flagged status part alone, so unflag still finds it; both nodes show flagged.
      const { a, b, entryId } = runOps({ kind: "task", pre: "none", opsA: ["edit"], opsB: ["edit", "flag"], humanA: false, humanB: false, aFirst: true, syncAFirst, duplicate: false });
      for (const n of [a, b]) expect(statusOf(n, entryId)).toMatchObject({ status: "flagged", status_before: "active" });
      expect(fullState(b, entryId)).toBe(fullState(a, entryId));
    }
  });

  it("RP-AC-5: an approval settles only the conflict losers it saw; a later conflict makes the entry conflicted again", () => {
    const { a, b, entryId } = runOps({ kind: "task", pre: "none", opsA: ["edit"], opsB: ["edit"], humanA: false, humanB: false, aFirst: true, syncAFirst: true, duplicate: false });
    const vectors = new Map<string, Record<string, number>>();
    pull(a, b, vectors);
    pull(b, a, vectors);
    expect(statusOf(a, entryId).status).toBe("conflicted");
    writeOp(a, a.humanId, entryId, "resolve");
    pull(a, b, vectors);
    for (const n of [a, b]) expect(statusOf(n, entryId).status).toBe("active");
    // B, unaware of a further edit on A, edits concurrently: a new conflict loser the approval never saw.
    writeOp(a, a.agentId, entryId, "edit");
    nextMillisecond();
    writeOp(b, b.agentId, entryId, "edit");
    pull(a, b, vectors);
    pull(b, a, vectors);
    for (const n of [a, b]) expect(statusOf(n, entryId).status).toBe("conflicted");
    expect(fullState(b, entryId)).toBe(fullState(a, entryId));
  });

  /** A content conflict on a task, synced both ways: both nodes show `conflicted`. */
  function conflicted(): { a: Node; b: Node; entryId: string; vectors: Map<string, Record<string, number>> } {
    const { a, b, entryId } = runOps({ kind: "task", pre: "none", opsA: ["edit"], opsB: ["edit"], humanA: false, humanB: false, aFirst: true, syncAFirst: true, duplicate: false });
    const vectors = new Map<string, Record<string, number>>();
    pull(a, b, vectors);
    pull(b, a, vectors);
    for (const n of [a, b]) expect(statusOf(n, entryId).status).toBe("conflicted");
    return { a, b, entryId, vectors };
  }

  it("RP-AC-5: a quarantine on a conflicted entry stays quarantined on both nodes, and unquarantine shows the conflict again", () => {
    const { a, b, entryId, vectors } = conflicted();
    writeOp(a, a.humanId, entryId, "quarantine");
    pull(a, b, vectors);
    for (const n of [a, b]) expect(statusOf(n, entryId).status).toBe("quarantined");
    writeOp(b, b.humanId, entryId, "unquarantine");
    pull(b, a, vectors);
    for (const n of [a, b]) expect(statusOf(n, entryId).status).toBe("conflicted");
    expect(fullState(b, entryId)).toBe(fullState(a, entryId));
  });

  it("RP-AC-5: a flagged conflicted entry shows flagged and can be unflagged, which shows the conflict again", () => {
    const { a, b, entryId, vectors } = conflicted();
    writeOp(a, a.humanId, entryId, "flag");
    pull(a, b, vectors);
    for (const n of [a, b]) expect(statusOf(n, entryId).status).toBe("flagged");
    unflagEntry(ctx(a, a.humanId), entryId);
    pull(a, b, vectors);
    for (const n of [a, b]) expect(statusOf(n, entryId).status).toBe("conflicted");
    expect(fullState(b, entryId)).toBe(fullState(a, entryId));
  });

  it("RP-AC-5: approving a proposed entry writes an empty resolves_siblings, so a concurrent conflict stays conflicted", () => {
    const { a, b, entryId } = runOps({ kind: "task", pre: "none", opsA: [], opsB: [], humanA: false, humanB: false, aFirst: true, syncAFirst: true, duplicate: false });
    const vectors = new Map<string, Record<string, number>>();
    writeOp(a, a.agentId, entryId, "edit");
    nextMillisecond();
    writeOp(b, b.agentId, entryId, "edit");
    // The approver on A sees a proposed entry, not B's concurrent edit.
    a.db.prepare("UPDATE entries SET status = 'proposed' WHERE entry_id = ?").run(entryId);
    nextMillisecond();
    resolveEntry(ctx(a, a.humanId), entryId);
    const payload = JSON.parse((a.db.prepare("SELECT payload FROM events WHERE entry_id = ? AND op = 'resolve'").get(entryId) as { payload: string }).payload);
    expect(payload.resolves_siblings).toEqual([]);
    pull(a, b, vectors);
    pull(b, a, vectors);
    for (const n of [a, b]) expect(statusOf(n, entryId).status).toBe("conflicted");
    expect(fullState(b, entryId)).toBe(fullState(a, entryId));
  });

  it("RP-AC-5: a purge drops the entry's content conflict siblings, so a rebuilt node matches one that was not rebuilt", () => {
    const { a, b, entryId, vectors } = conflicted();
    purgeEntry(ctx(a, a.humanId), entryId, "sample reason");
    pull(a, b, vectors);
    expect(contentConflictSiblingIds(a.db, entryId)).toEqual([]);
    expect(fullState(b, entryId)).toBe(fullState(a, entryId));
    const before = fullState(a, entryId);
    rebuild(a.db);
    expect(fullState(a, entryId)).toBe(before);
  });

  it("RP-AC-5: a resolve written before resolves_siblings settles the losers older than it, so a rebuild keeps an approved entry active", () => {
    const { a, entryId } = runOps({ kind: "task", pre: "none", opsA: ["edit"], opsB: ["edit"], humanA: false, humanB: false, aFirst: true, syncAFirst: true, duplicate: false });
    expect(statusOf(a, entryId).status).toBe("conflicted");
    nextMillisecond();
    writeOp(a, a.humanId, entryId, "resolve");
    a.db.prepare("UPDATE events SET payload = json_remove(payload, '$.resolves_siblings') WHERE entry_id = ? AND op = 'resolve'").run(entryId);
    rebuild(a.db);
    expect(statusOf(a, entryId).status).toBe("active");
  });
});

