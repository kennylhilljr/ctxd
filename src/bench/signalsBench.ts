/**
 * Large-pull signals benchmark (#270), shared by `npm run bench:signals` and
 * test/unit/signals-batch.test.ts. A hub writes a history of signal-affecting events into one
 * scope (blocker journals, notes, `resolved` links, flags, unflags and note edits); two
 * fresh receivers then apply the identical pages, one through standalone `applyEvent` (one
 * full-scope signals refresh per event, the cost before #270) and one through the real
 * `pullFromPeer` with an injected transport (one refresh per touched scope per page). Fixture
 * construction and page serving are outside the timings.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { HlcClock } from "../core/hlc.js";
import { deterministicId, newId } from "../core/ids.js";
import { openDatabase } from "../store/db.js";
import { writeEntry, type WriteContext } from "../store/write.js";
import { flagEntry, unflagEntry } from "../store/flag.js";
import { syncSignalsForScope } from "../journal/sync.js";
import { formatRef } from "../model/refs.js";
import { applyEvent } from "../sync/apply.js";
import { pullFromPeer, servePull, type PullResponse } from "../sync/pull.js";

export const BENCH_SCOPE = "sample-app";
export const BENCH_SCOPE_ID = deterministicId("scope", BENCH_SCOPE);

export interface BenchNode {
  db: Database.Database;
  nodeId: string;
  humanId: string;
  clock: HlcClock;
}

export function benchNode(path: string, name: string): BenchNode {
  const db = openDatabase(path, { create: true });
  const nodeId = newId();
  const humanId = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, name, now);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(BENCH_SCOPE_ID, BENCH_SCOPE, now);
  return { db, nodeId, humanId, clock: new HlcClock(nodeId) };
}

function benchCtx(n: BenchNode): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId };
}

function eventCount(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
}

/**
 * Fills `hub` with about `events` signal-affecting events over `entries` entries: blockers (each
 * opens a signal), notes, and resolvers that close blockers with a `resolved` link; then flag,
 * unflag and edit notes until the event count is reached. Deterministic for given sizes.
 */
export function writeHistory(hub: BenchNode, entries: number, events: number): void {
  const ctx = benchCtx(hub);
  const write = (input: Record<string, unknown>) => {
    const result = writeEntry(ctx, { scope: BENCH_SCOPE, request_id: newId(), ...input } as never);
    if ("held" in result) throw new Error("unexpected hold");
    return result;
  };
  const blockers: string[] = [];
  const notes: { id: string; rev: string }[] = [];
  const blockerCount = Math.ceil(entries / 2);
  const resolverCount = Math.floor(entries / 5);
  const noteCount = entries - blockerCount - resolverCount;
  for (let i = 0; i < blockerCount; i++) blockers.push(write({ kind: "journal", title: `Blocked ${i}`, body: "Waiting on a fixture.", significance: "blocker" }).id);
  for (let i = 0; i < noteCount; i++) {
    const d = write({ kind: "note", title: `Note ${i}`, body: "Local first." });
    notes.push({ id: d.id, rev: d.rev });
  }
  for (let i = 0; i < resolverCount; i++) {
    write({ kind: "journal", title: `Fixed ${i}`, body: "Fixture landed.", links: [{ type: "resolved", ref: formatRef(BENCH_SCOPE, blockers[i % blockers.length]!) }] });
  }
  if (notes.length === 0) return;
  for (let i = 0; eventCount(hub.db) < events; i++) {
    const d = notes[i % notes.length]!;
    const round = Math.floor(i / notes.length);
    if (round % 3 === 0) flagEntry(ctx, { ref: d.id, problem: "stale", reason: `Check ${i}`, request_id: newId() });
    else if (round % 3 === 1) unflagEntry(ctx, d.id);
    else d.rev = write({ kind: "note", id: d.id, expected_rev: d.rev, title: `Note ${i % notes.length} v${round}`, body: `Revised ${round}.` }).rev;
  }
}

/** The hub's history as the successive pull pages a receiver would be served, `pageSize` events each. */
export function servePages(hub: BenchNode, receiverNodeId: string, pageSize: number): PullResponse[] {
  const pages: PullResponse[] = [];
  const vector: Record<string, number> = {};
  for (let more = true; more; ) {
    const page = servePull(hub.db, "home", { node: receiverNodeId, vector, limit: pageSize });
    if (page.events.length === 0 && Object.keys(page.through).length === 0) break;
    pages.push(page);
    Object.assign(vector, page.through);
    more = page.more;
  }
  return pages;
}

/** Registers an unauthenticated (legacy, unbound) peer named "hub" on `target`. */
export function addBenchPeer(target: BenchNode): string {
  const peerId = newId();
  target.db.prepare(
    "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES (?, 'hub', 'http://127.0.0.1:1', 'home', ?, 'token', ?)",
  ).run(peerId, newId(), new Date().toISOString());
  return peerId;
}

/** A transport that answers the n-th pull request with the n-th prepared page, whatever it asks. */
export function pagedTransport(pages: readonly PullResponse[]): typeof fetch {
  const bodies = pages.map((p) => JSON.stringify(p));
  let next = 0;
  return (async () => {
    const body = bodies[next++] ?? JSON.stringify({ events: [], through: {}, more: false } satisfies PullResponse);
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

export function pullPages(target: BenchNode, peerId: string, pages: readonly PullResponse[]) {
  return pullFromPeer(target.db, target.nodeId, { peerId, name: "hub", url: "http://127.0.0.1:1", outgoingToken: "token" }, pagedTransport(pages));
}

export function allSignals(db: Database.Database): unknown[] {
  return db.prepare("SELECT entry_id, scope_id, source, opened_hlc, resolved_hlc, resolved_by FROM signals ORDER BY entry_id, source").all();
}

export interface SignalsBenchResult {
  entries: number;
  events: number;
  pages: number;
  pageSize: number;
  signals: number;
  perEventMs: number;
  batchedMs: number;
  /** Both receivers derived the same signals, and a from-scratch recompute changes neither. */
  converged: boolean;
}

export async function runSignalsBench(opts: { entries: number; events: number; pageSize: number }): Promise<SignalsBenchResult> {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-bench-signals-"));
  const nodes: BenchNode[] = [];
  try {
    const hub = benchNode(join(dir, "hub.db"), "hub");
    nodes.push(hub);
    writeHistory(hub, opts.entries, opts.events);
    const perEvent = benchNode(join(dir, "per-event.db"), "per-event");
    const batched = benchNode(join(dir, "batched.db"), "batched");
    nodes.push(perEvent, batched);
    const pages = servePages(hub, batched.nodeId, opts.pageSize);
    const peerId = addBenchPeer(batched);

    let start = performance.now();
    for (const page of pages) for (const event of page.events) applyEvent(perEvent.db, event as Parameters<typeof applyEvent>[1]);
    const perEventMs = performance.now() - start;

    start = performance.now();
    const outcome = await pullPages(batched, peerId, pages);
    const batchedMs = performance.now() - start;
    if (outcome.rejected !== 0) throw new Error(`bench pull rejected ${outcome.rejected} events`);

    const a = allSignals(perEvent.db);
    const b = allSignals(batched.db);
    syncSignalsForScope(batched.db, BENCH_SCOPE_ID);
    const converged = JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(allSignals(batched.db)) === JSON.stringify(b);
    return {
      entries: (hub.db.prepare("SELECT COUNT(*) AS n FROM entries").get() as { n: number }).n,
      events: eventCount(hub.db),
      pages: pages.length,
      pageSize: opts.pageSize,
      signals: b.length,
      perEventMs,
      batchedMs,
      converged,
    };
  } finally {
    for (const n of nodes) n.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
