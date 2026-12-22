import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../src/core/ids.js";
import { syncSignalsForScope } from "../../src/journal/sync.js";
import { formatRef } from "../../src/model/refs.js";
import { writeEntry } from "../../src/store/write.js";
import { applyEvent, type WireEvent } from "../../src/sync/apply.js";
import type { PullResponse } from "../../src/sync/pull.js";
import {
  BENCH_SCOPE,
  BENCH_SCOPE_ID,
  addBenchPeer,
  allSignals,
  benchNode,
  pullPages,
  runSignalsBench,
  servePages,
  writeHistory,
  type BenchNode,
} from "../../src/bench/signalsBench.js";

/**
 * #270: signals (Spec 11.4) are refreshed once per touched scope per local write and per pull
 * page, not once per event, with the same rows as before. The spy counts full-scope refreshes;
 * every other module calls the real function through it.
 */
vi.mock("../../src/journal/sync.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/journal/sync.js")>();
  return { ...real, syncSignalsForScope: vi.fn(real.syncSignalsForScope) };
});
const refreshes = vi.mocked(syncSignalsForScope);

const open: BenchNode[] = [];
function node(name: string): BenchNode {
  const n = benchNode(":memory:", name);
  open.push(n);
  return n;
}
afterEach(() => {
  for (const n of open.splice(0)) n.db.close();
  refreshes.mockClear();
});

function write(n: BenchNode, input: Record<string, unknown>): { id: string; ref: string } {
  const result = writeEntry({ db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId }, { scope: BENCH_SCOPE, request_id: newId(), ...input } as never);
  if ("held" in result) throw new Error("unexpected hold");
  return result;
}

function blocker(n: BenchNode, title: string, extra: Record<string, unknown> = {}) {
  return write(n, { kind: "journal", title, body: "Waiting on a fixture.", significance: "blocker", ...extra });
}

/** Signals as live apply left them, and unchanged by a from-scratch recompute. */
function expectRecomputeAgrees(n: BenchNode): unknown[] {
  const live = allSignals(n.db);
  syncSignalsForScope(n.db, BENCH_SCOPE_ID);
  expect(allSignals(n.db)).toEqual(live);
  return live;
}

/** A receiver that applies every page's events one by one through standalone sync apply (a refresh per event). */
function standalone(pages: readonly PullResponse[]): BenchNode {
  const n = node("standalone");
  for (const page of pages) for (const event of page.events) applyEvent(n.db, event as WireEvent);
  return n;
}

function count(n: BenchNode, table: string): number {
  return (n.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

describe("signals refresh once per batch, not once per event (#270)", () => {
  it("CH-AC-1: a write that supersedes an entry and adds several links refreshes its scope once", () => {
    const hub = node("hub");
    const old = blocker(hub, "Old blocker");
    const a = blocker(hub, "Blocker A");
    const b = blocker(hub, "Blocker B");
    refreshes.mockClear();
    blocker(hub, "New blocker", {
      supersedes: old.ref,
      links: [
        { type: "resolved", ref: formatRef(BENCH_SCOPE, a.id) },
        { type: "resolved", ref: formatRef(BENCH_SCOPE, b.id) },
        { type: "relates_to", ref: formatRef(BENCH_SCOPE, a.id) },
      ],
    });
    expect(refreshes).toHaveBeenCalledTimes(1);
    expect(refreshes).toHaveBeenCalledWith(hub.db, BENCH_SCOPE_ID);
    const resolved = hub.db.prepare("SELECT entry_id FROM signals WHERE resolved_hlc IS NOT NULL ORDER BY entry_id").all() as { entry_id: string }[];
    expect(resolved.map((r) => r.entry_id)).toEqual([old.id, a.id, b.id].sort());
    expectRecomputeAgrees(hub);
  });

  it("a write that fails rolls back with no signal change", () => {
    const hub = node("hub");
    blocker(hub, "Blocker");
    const before = allSignals(hub.db);
    expect(() => blocker(hub, "Bad", { supersedes: formatRef(BENCH_SCOPE, newId()) })).toThrow();
    expect(allSignals(hub.db)).toEqual(before);
  });

  it("RP-AC-5: a pull refreshes the scope once per page, not once per event, and matches standalone apply", async () => {
    const hub = node("hub");
    writeHistory(hub, 40, 240);
    const target = node("target");
    const pages = servePages(hub, target.nodeId, 50);
    expect(pages.length).toBeGreaterThan(3);
    const reference = standalone(pages);
    refreshes.mockClear();

    const outcome = await pullPages(target, addBenchPeer(target), pages);
    expect(outcome.rejected).toBe(0);
    expect(refreshes.mock.calls.filter(([db]) => db === target.db)).toHaveLength(pages.length);
    expect(allSignals(target.db)).toEqual(allSignals(reference.db));
    expect(expectRecomputeAgrees(target)).toEqual(allSignals(hub.db));
  });

  it("more events in one page do not mean more refreshes", async () => {
    for (const events of [20, 200]) {
      const hub = node("hub");
      writeHistory(hub, 15, events);
      const target = node("target");
      const pages = servePages(hub, target.nodeId, 1000);
      expect(pages).toHaveLength(1);
      refreshes.mockClear();
      await pullPages(target, addBenchPeer(target), pages);
      expect(refreshes.mock.calls.filter(([db]) => db === target.db)).toHaveLength(1);
    }
  });

  it("a page of events already known refreshes nothing", async () => {
    const hub = node("hub");
    writeHistory(hub, 10, 40);
    const target = node("target");
    const peerId = addBenchPeer(target);
    const pages = servePages(hub, target.nodeId, 15);
    await pullPages(target, peerId, pages);
    refreshes.mockClear();
    const again = await pullPages(target, peerId, pages);
    expect(again).toMatchObject({ pulled: 0, conflicts: 0, deferred: 0, rejected: 0 });
    expect(refreshes).not.toHaveBeenCalled();
  });

  it("RP-AC-4: a refresh failure rolls the page back, watermark included, and the next pull applies it", async () => {
    const hub = node("hub");
    writeHistory(hub, 10, 40);
    const target = node("target");
    const peerId = addBenchPeer(target);
    const pages = servePages(hub, target.nodeId, 1000);

    refreshes.mockImplementationOnce(() => {
      throw new Error("refresh failed");
    });
    await expect(pullPages(target, peerId, pages)).rejects.toThrow("refresh failed");
    expect(count(target, "events")).toBe(0);
    expect(count(target, "entries")).toBe(0);
    expect(count(target, "sync_state")).toBe(0);
    expect(count(target, "sync_rejections")).toBe(0);

    const outcome = await pullPages(target, peerId, pages);
    expect(outcome.rejected).toBe(0);
    expect(count(target, "events")).toBe(count(hub, "events"));
    expect(expectRecomputeAgrees(target)).toEqual(allSignals(hub.db));
  });

  it("a refused event is recorded and the rest of its page still refreshes signals", async () => {
    const hub = node("hub");
    writeHistory(hub, 10, 40);
    const target = node("target");
    const [page] = servePages(hub, target.nodeId, 1000);
    // Mid-page, so the refusal comes after earlier events already collected their scope.
    const mid = Math.floor(page!.events.length / 2);
    const bad = { ...(page!.events[mid] as WireEvent), eventId: newId(), hlc: "not-an-hlc" };
    const events = [...page!.events.slice(0, mid), bad, ...page!.events.slice(mid)];
    const outcome = await pullPages(target, addBenchPeer(target), [{ ...page!, events }]);
    expect(outcome.rejected).toBe(1);
    expect(count(target, "sync_rejections")).toBe(1);
    expect(expectRecomputeAgrees(target)).toEqual(allSignals(hub.db));
  });

  it("RP-AC-5 property: under any page boundaries, and any arrival order, a pull derives the signals of per-event apply and of a full recompute", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 4, max: 20 }),
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: 1, max: 30 }),
        fc.boolean(),
        fc.iterator(fc.nat(), { minLength: Number.POSITIVE_INFINITY }),
        async (entries, extra, pageSize, shuffle, rand) => {
          const hub = node("hub");
          writeHistory(hub, entries, entries + extra);
          const target = node("target");
          const [whole] = servePages(hub, target.nodeId, 10_000);
          const flat = [...whole!.events];
          const through = whole!.through;
          if (shuffle) {
            // Out of origin order (not a valid Spec 7.1 delivery), so events arrive before their parents
            // and wait as deferred, and the result may differ from the hub's. Batching must still
            // match per-event apply of the same order exactly, deferred retries included.
            const it = rand[Symbol.iterator]();
            for (let i = flat.length - 1; i > 0; i--) {
              const j = it.next().value! % (i + 1);
              [flat[i], flat[j]] = [flat[j]!, flat[i]!];
            }
          }
          const pages: PullResponse[] = [];
          for (let i = 0; i < flat.length; i += pageSize) {
            const last = i + pageSize >= flat.length;
            pages.push({ events: flat.slice(i, i + pageSize), through: last ? through : {}, more: !last });
          }
          const reference = standalone(pages);
          const outcome = await pullPages(target, addBenchPeer(target), pages);
          expect(outcome.rejected).toBe(0);
          expect(allSignals(target.db)).toEqual(allSignals(reference.db));
          const live = expectRecomputeAgrees(target);
          if (!shuffle) expect(live).toEqual(allSignals(hub.db));
          for (const n of open.splice(0)) n.db.close();
        },
      ),
      { numRuns: 25 },
    );
  }, 120_000);

  it("the benchmark harness converges at a small size", async () => {
    const r = await runSignalsBench({ entries: 30, events: 120, pageSize: 40 });
    expect(r).toMatchObject({ entries: 30, converged: true });
    expect(r.events).toBeGreaterThanOrEqual(120);
    expect(r.pages).toBe(Math.ceil(r.events / 40));
  });
});
