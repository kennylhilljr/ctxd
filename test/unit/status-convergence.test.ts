import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compareHlc, HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { setEntryStatus } from "../../src/store/tidy.js";
import { rebuild } from "../../src/store/rebuild.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent } from "../../src/sync/apply.js";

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
