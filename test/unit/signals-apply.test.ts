import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { flagEntry, unflagEntry } from "../../src/store/flag.js";
import { rebuild } from "../../src/store/rebuild.js";
import { syncSignalsForScope } from "../../src/journal/sync.js";
import { formatRef } from "../../src/model/refs.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent } from "../../src/sync/apply.js";

/**
 * Spec 11.4: "the `signals` table is materialized during apply, so every node derives the same
 * rows from the same events." Flags, unflags and replicated events must open and close signals
 * on their own, not only at the next local write in the scope (#226). CH-AC-1 (a flag shows as a
 * FLAGGED signal) and RP-AC-5 (convergence) depend on it.
 */

interface SimNode {
  db: Database.Database;
  nodeId: string;
  clock: HlcClock;
  humanId: string;
  vectors: Map<string, Record<string, number>>;
}

function makeNode(name: string, scopeId: string): SimNode {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-signals-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, name, now);
  db.prepare(
    "INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, 'sample-app', 'project', 'all', 'any', ?)",
  ).run(scopeId, now);
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, 'human', ?, ?, ?)").run(
    humanId,
    name,
    nodeId,
    newId(),
    now,
  );
  return { db, nodeId, clock: new HlcClock(nodeId), humanId, vectors: new Map() };
}

function wctx(n: SimNode): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId };
}

function eventCount(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
}

/** One in-process pull of everything `to` lacks from `from` (the HTTP puller's loop minus transport). */
function pullOnce(from: SimNode, to: SimNode): void {
  let more = true;
  const vector = to.vectors.get(from.nodeId) ?? {};
  while (more) {
    const res = servePull(from.db, "home", { node: to.nodeId, vector, limit: 500 });
    for (const event of res.events) applyEvent(to.db, event);
    Object.assign(vector, res.through);
    more = res.more;
  }
  to.vectors.set(from.nodeId, vector);
}

function healAll(nodes: readonly SimNode[]): void {
  for (let round = 0; round <= nodes.length * 4; round++) {
    let changed = false;
    for (const to of nodes) {
      for (const from of nodes) {
        if (from === to) continue;
        const before = eventCount(to.db);
        pullOnce(from, to);
        if (eventCount(to.db) !== before) changed = true;
      }
    }
    if (!changed) return;
  }
  throw new Error("healAll did not reach a fixpoint");
}

function write(n: SimNode, input: Record<string, unknown>): { id: string; ref: string } {
  const result = writeEntry(wctx(n), { scope: "sample-app", request_id: newId(), ...input } as never);
  if ("held" in result) throw new Error("unexpected hold");
  return result;
}

const decision = (n: SimNode, title = "Use SQLite") => write(n, { kind: "decision", title, body: "Local first." });
const blocker = (n: SimNode, title = "Blocked") => write(n, { kind: "journal", title, body: "Waiting on a fixture.", significance: "blocker" });
const resolve = (n: SimNode, ref: string) => write(n, { kind: "journal", title: "Fixed", body: "Fixture landed.", links: [{ type: "resolved", ref }] });

function signal(db: Database.Database, entryId: string, source: string): { resolved_hlc: string | null } | undefined {
  return db.prepare("SELECT resolved_hlc FROM signals WHERE entry_id = ? AND source = ?").get(entryId, source) as
    | { resolved_hlc: string | null }
    | undefined;
}

function allSignals(db: Database.Database): unknown[] {
  return db.prepare("SELECT entry_id, scope_id, source, opened_hlc, resolved_hlc, resolved_by FROM signals ORDER BY entry_id, source").all();
}

describe("signals are materialized during apply (Spec 11.4, #226)", () => {
  it("a local flag opens the flag signal with no later write (the FLAGGED signal behind CH-AC-1)", () => {
    const a = makeNode("a", newId());
    const d = decision(a);
    flagEntry(wctx(a), { ref: d.ref, problem: "wrong", reason: "outdated" });
    expect(signal(a.db, d.id, "flag")).toEqual({ resolved_hlc: null });
  });

  it("a local unflag closes the flag signal with no later write", () => {
    const a = makeNode("a", newId());
    const d = decision(a);
    flagEntry(wctx(a), { ref: d.ref, problem: "wrong", reason: "outdated" });
    expect(signal(a.db, d.id, "flag")).toEqual({ resolved_hlc: null });
    unflagEntry(wctx(a), d.ref);
    expect(signal(a.db, d.id, "flag")).toEqual({ resolved_hlc: expect.any(String) });
  });

  it("a replicated blocker opens a journal signal on the receiving node", () => {
    const scopeId = newId();
    const [a, b] = [makeNode("a", scopeId), makeNode("b", scopeId)];
    const blk = blocker(a);
    pullOnce(a, b);
    expect(signal(b.db, blk.id, "journal")).toEqual({ resolved_hlc: null });
  });

  it("a replicated flag and unflag open and close the signal on the receiving node", () => {
    const scopeId = newId();
    const [a, b] = [makeNode("a", scopeId), makeNode("b", scopeId)];
    const d = decision(a);
    pullOnce(a, b);
    expect(signal(b.db, d.id, "flag")).toBeUndefined();

    flagEntry(wctx(a), { ref: d.ref, problem: "stale", reason: "superseded upstream" });
    pullOnce(a, b);
    expect(signal(b.db, d.id, "flag")).toEqual({ resolved_hlc: null });

    unflagEntry(wctx(a), d.ref);
    pullOnce(a, b);
    expect(signal(b.db, d.id, "flag")).toEqual({ resolved_hlc: expect.any(String) });
    expect(allSignals(b.db)).toEqual(allSignals(a.db));
  });

  it("a replicated resolved link closes the journal signal on the receiving node", () => {
    const scopeId = newId();
    const [a, b] = [makeNode("a", scopeId), makeNode("b", scopeId)];
    const blk = blocker(a);
    pullOnce(a, b);
    resolve(a, blk.ref);
    pullOnce(a, b);
    expect(signal(b.db, blk.id, "journal")).toEqual({ resolved_hlc: expect.any(String) });
    expect(allSignals(b.db)).toEqual(allSignals(a.db));
  });

  it("a replicated status change (supersede) closes the journal signal on the receiving node", () => {
    const scopeId = newId();
    const [a, b] = [makeNode("a", scopeId), makeNode("b", scopeId)];
    const blk = blocker(a);
    pullOnce(a, b);
    expect(signal(b.db, blk.id, "journal")).toEqual({ resolved_hlc: null });
    write(a, { kind: "journal", title: "Replaced", body: "Different approach.", significance: "blocker", supersedes: blk.ref });
    pullOnce(a, b);
    expect((b.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(blk.id) as { status: string }).status).toBe("superseded");
    expect(signal(b.db, blk.id, "journal")).toEqual({ resolved_hlc: expect.any(String) });
    expect(allSignals(b.db)).toEqual(allSignals(a.db));
  });

  it("rebuild still derives the same signals as live apply", () => {
    const a = makeNode("a", newId());
    const d = decision(a);
    flagEntry(wctx(a), { ref: d.ref, problem: "wrong", reason: "outdated" });
    const live = allSignals(a.db);
    rebuild(a.db);
    expect(allSignals(a.db)).toEqual(live);
  });
});

type Op =
  | { t: "decision"; node: number }
  | { t: "blocker"; node: number }
  | { t: "flag"; node: number; pick: number }
  | { t: "unflag"; node: number; pick: number }
  | { t: "resolve"; node: number; pick: number }
  | { t: "pull"; from: number; to: number };

const NODES = 3;
const nodeIdx = fc.integer({ min: 0, max: NODES - 1 });
const pick = fc.nat({ max: 1000 });
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ t: fc.constant("decision" as const), node: nodeIdx }),
  fc.record({ t: fc.constant("blocker" as const), node: nodeIdx }),
  fc.record({ t: fc.constant("flag" as const), node: nodeIdx, pick }),
  fc.record({ t: fc.constant("unflag" as const), node: nodeIdx, pick }),
  fc.record({ t: fc.constant("resolve" as const), node: nodeIdx, pick }),
  fc.record({ t: fc.constant("pull" as const), from: nodeIdx, to: nodeIdx }),
);

function choose(db: Database.Database, sql: string, n: number): string | undefined {
  const ids = (db.prepare(sql).all() as { entry_id: string }[]).map((r) => r.entry_id);
  return ids.length ? ids[n % ids.length] : undefined;
}

describe("signals convergence property (Spec 11.4, RP-AC-5, #226)", () => {
  it("every node derives identical signals, equal to a from-scratch recompute, under random flags, unflags, resolves and partitions", async () => {
    await fc.assert(
      fc.property(fc.array(opArb, { minLength: 5, maxLength: 20 }), (ops) => {
        const scopeId = newId();
        const nodes = Array.from({ length: NODES }, (_, i) => makeNode(`n${i}`, scopeId));
        try {
          for (const op of ops) {
            if (op.t === "pull") {
              if (op.from !== op.to) pullOnce(nodes[op.from]!, nodes[op.to]!);
              continue;
            }
            const n = nodes[op.node]!;
            // No try/catch: every generated operation is valid against the node's own state, so any
            // CtxdError here is a real failure, not a skipped no-op.
            {
              if (op.t === "decision") decision(n, `d-${newId()}`);
              else if (op.t === "blocker") blocker(n, `b-${newId()}`);
              else if (op.t === "flag") {
                const id = choose(n.db, "SELECT entry_id FROM entries WHERE kind = 'decision' ORDER BY entry_id", op.pick);
                if (id) flagEntry(wctx(n), { ref: id, problem: "wrong", reason: "random" });
              } else if (op.t === "unflag") {
                // Unflag runs fully healed on both sides: an unflag concurrent with another node's
                // flag materializes entries/flags in delivery order on main (#253, Spec 7.4), which
                // is a status-conflict gap, not a signals one, so this suite keeps it out.
                healAll(nodes);
                const id = choose(n.db, "SELECT entry_id FROM entries WHERE status = 'flagged' ORDER BY entry_id", op.pick);
                if (id) unflagEntry(wctx(n), id);
                healAll(nodes);
              } else {
                const id = choose(n.db, "SELECT entry_id FROM entries WHERE significance = 'blocker' ORDER BY entry_id", op.pick);
                if (id) resolve(n, formatRef("sample-app", id));
              }
            }
          }

          healAll(nodes);
          const first = allSignals(nodes[0]!.db);
          for (const n of nodes) {
            const live = allSignals(n.db);
            expect(live).toEqual(first);
            syncSignalsForScope(n.db, scopeId);
            expect(allSignals(n.db)).toEqual(live);
            const flaggedOpen = (n.db.prepare("SELECT DISTINCT entry_id FROM flags WHERE resolved IS NULL").all() as { entry_id: string }[]).map((r) => r.entry_id);
            for (const id of flaggedOpen) {
              const entry = n.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(id) as { status: string };
              if (entry.status === "flagged") expect(signal(n.db, id, "flag")).toEqual({ resolved_hlc: null });
            }
          }
        } finally {
          for (const n of nodes) n.db.close();
        }
      }),
      { numRuns: 30 },
    );
  }, 60_000);
});
