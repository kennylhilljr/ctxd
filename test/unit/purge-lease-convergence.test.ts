import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import type { WriteContext } from "../../src/store/write.js";
import { handleClaim } from "../../src/store/claim.js";
import { purgeEntry } from "../../src/store/purge.js";
import { rebuild } from "../../src/store/rebuild.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent } from "../../src/sync/apply.js";

/**
 * RP-AC-5, Spec 7.3 and 7.6.6 (#354): a claimed task's lease, its claim race losers and its
 * overlap pairs derive from claim events, which a purge strips. `ctxd rebuild` clears leases and
 * replays the log, and a node that first syncs after the purge only ever sees the stripped events,
 * so the winning purge drops them live and in replay alike. Fixture names are invented (AGENTS.md).
 */

interface Node {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
}

function now(): string {
  return new Date().toISOString();
}

function makeNode(notesId: string): Node {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-purge-lease-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesId, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  return { db, clock: new HlcClock(nodeId), nodeId, humanId };
}

function ctx(n: Node): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId };
}

/** Everything `from` has, re-sent from the start; apply is idempotent. */
function pull(from: Node, to: Node): void {
  const vector: Record<string, number> = {};
  let more = true;
  while (more) {
    const res = servePull(from.db, "home", { node: to.nodeId, vector, limit: 500 });
    for (const event of res.events) applyEvent(to.db, event);
    Object.assign(vector, res.through);
    more = res.more;
  }
}

function claim(n: Node, title: string, paths: string[]): string {
  const res = handleClaim(ctx(n), { scope: "notes", action: "claim", title, paths, ttl_minutes: 120, request_id: newId() }) as { lease: { task_id: string } };
  return res.lease.task_id;
}

/** Every claim-derived row that mentions the task. */
function claimState(n: Node, id: string): { leases: number; siblings: number; overlaps: number } {
  const one = (sql: string, ...args: string[]): number => (n.db.prepare(sql).get(...args) as { n: number }).n;
  return {
    leases: one("SELECT COUNT(*) AS n FROM leases WHERE task_id = ?", id),
    siblings: one("SELECT COUNT(*) AS n FROM entry_siblings WHERE entry_id = ? AND part = 'claim'", id),
    overlaps: one("SELECT COUNT(*) AS n FROM claim_overlaps WHERE task_id = ? OR other_task_id = ?", id, id),
  };
}

function otherLease(n: Node, id: string): unknown {
  return n.db.prepare("SELECT task_id, holder, state, paths, claim_hlc FROM leases WHERE task_id = ?").get(id);
}

const GONE = { leases: 0, siblings: 0, overlaps: 0 };

describe("RP-AC-5: a purge drops a claimed task's lease, so rebuild and late sync converge (Spec 7.6.6, #354)", () => {
  it("RP-AC-5: a claimed task's lease, claim siblings and overlap pairs are gone after a purge, a rebuild and a late sync", () => {
    const notesId = newId();
    const a = makeNode(notesId);
    const b = makeNode(notesId);
    const purged = claim(a, "Ship the sample-app beta", ["src/**"]);
    const kept = claim(a, "Tidy the sample-app docs", ["src/shared.ts"]);
    // A losing concurrent claim on the purged task, recorded as a claim sibling (Spec 7.4).
    a.db.prepare("INSERT INTO entry_siblings (entry_id, part, rev, event_id, reason) VALUES (?, 'claim', ?, ?, 'lost')").run(purged, "rev-x", newId());
    pull(a, b);
    expect(claimState(a, purged).leases).toBe(1);
    expect(claimState(a, purged).overlaps).toBeGreaterThan(0);
    expect(claimState(b, purged).leases).toBe(1);

    purgeEntry(ctx(a), purged, "x");
    pull(a, b);
    const c = makeNode(notesId);
    pull(a, c);
    rebuild(b.db);

    const keptLease = otherLease(a, kept);
    expect(keptLease).toBeDefined();
    for (const n of [a, b, c]) {
      expect(claimState(n, purged)).toEqual(GONE);
      expect(otherLease(n, kept)).toEqual(keptLease);
    }
    rebuild(a.db);
    expect(claimState(a, purged)).toEqual(GONE);
    expect(otherLease(a, kept)).toEqual(keptLease);
  });

  it("RP-AC-5: rebuilding a node that purged a claimed task leaves the same leases table as before the rebuild", () => {
    const a = makeNode(newId());
    const purged = claim(a, "Ship the sample-app beta", ["src/a.ts"]);
    claim(a, "Tidy the sample-app docs", ["docs/b.md"]);
    purgeEntry(ctx(a), purged, "x");
    const leases = (n: Node): unknown => n.db.prepare("SELECT * FROM leases ORDER BY task_id").all();
    const before = leases(a);
    expect(claimState(a, purged)).toEqual(GONE);
    rebuild(a.db);
    expect(leases(a)).toEqual(before);
  });
});
