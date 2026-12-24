import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { makeRev, newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { purgeEntry } from "../../src/store/purge.js";
import { rebuild } from "../../src/store/rebuild.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent, type WireEvent } from "../../src/sync/apply.js";

/**
 * Convergence of the purge placeholder slug (#204, LLD context hygiene v2 7.6.6, Spec 7.3): two
 * nodes end with the same neutral stub, slug `purged-<entry_id lowercased>`, whatever order the
 * create and purge events arrive in, with or without a concurrent purge on the other node, with or
 * without an old-format purge event that still carries the title slug, and again after a rebuild.
 */

interface SimNode {
  db: Database.Database;
  nodeId: string;
  clock: HlcClock;
  humanId: string;
}

function makeNode(name: string, scopeId: string): SimNode {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-purge-slug-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, name, now);
  db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, 'notes', 'project', 'all', 'any', ?)").run(scopeId, now);
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, 'human', ?, ?, ?)").run(humanId, name, nodeId, newId(), now);
  return { db, nodeId, clock: new HlcClock(nodeId), humanId };
}

function wctx(n: SimNode): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId };
}

/** Every event `from` holds, in its serving order. */
function allEvents(from: SimNode, to: SimNode): WireEvent[] {
  const out: WireEvent[] = [];
  const vector: Record<string, number> = {};
  let more = true;
  while (more) {
    const res = servePull(from.db, "home", { node: to.nodeId, vector, limit: 500 });
    out.push(...res.events);
    Object.assign(vector, res.through);
    more = res.more;
  }
  return out;
}

function heal(a: SimNode, b: SimNode): void {
  for (let round = 0; round < 3; round++) {
    for (const event of allEvents(a, b)) applyEvent(b.db, event);
    for (const event of allEvents(b, a)) applyEvent(a.db, event);
  }
}

/** A purge event as an older node wrote it: its payload's slug is the title-derived one. */
function oldFormatPurge(scopeId: string, entryId: string, clientId: string, slug: string, offsetMs: number): WireEvent {
  const eventId = newId();
  const origin = newId();
  return {
    eventId,
    originNode: origin,
    originSeq: 1,
    hlc: `${(Date.now() + offsetMs).toString(16).padStart(13, "0")}-0000-${origin}`,
    scopeId,
    entryId,
    op: "purge",
    part: "meta",
    parentRevs: [],
    rev: makeRev(1, eventId),
    clientId,
    sessionRef: null,
    requestId: null,
    requestHash: null,
    payload: { fingerprint: "deadbeef", reason: "old node", scope_id: scopeId, kind: "fact", slug },
    prev: null,
  };
}

function stub(n: SimNode, entryId: string): string {
  return JSON.stringify(n.db.prepare("SELECT slug, title, body, tags, purged_at, purge_fingerprint FROM entries WHERE entry_id = ?").get(entryId));
}

function assertConverged(a: SimNode, b: SimNode, entryId: string, token: string, residualEventId: string | null): void {
  const placeholder = `purged-${entryId.toLowerCase()}`;
  for (const n of [a, b]) {
    expect((n.db.prepare("SELECT slug FROM entries WHERE entry_id = ?").get(entryId) as { slug: string }).slug).toBe(placeholder);
    expect(JSON.stringify(n.db.prepare("SELECT * FROM entries").all())).not.toContain(token);
    // The only allowed residual: an old-format purge event's own payload (LLD context hygiene v2 7.6.6).
    const events = n.db.prepare("SELECT * FROM events WHERE event_id IS NOT ?").all(residualEventId);
    expect(JSON.stringify(events)).not.toContain(token);
  }
  expect(stub(a, entryId)).toBe(stub(b, entryId));
}

describe("purge placeholder slug convergence (#204, Spec 7.3, property)", () => {
  it("CH-AC-4: converges to the same neutral stub across delivery orders, concurrent purges, old-format events and rebuilds", async () => {
    await fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{6,12}$/),
        fc.boolean(), // purge delivered before create
        fc.boolean(), // B purges the entry itself too
        fc.option(fc.integer({ min: -60_000, max: 60_000 }), { nil: undefined }), // old-format purge event, HLC offset
        (token, purgeFirst, bPurges, oldOffset) => {
          const scopeId = newId();
          const a = makeNode("node-a", scopeId);
          const b = makeNode("node-b", scopeId);
          const created = writeEntry(wctx(a), { scope: "notes", kind: "fact", title: `${token} is a fact`, body: "some body", request_id: newId() } as never);
          if ("held" in created) throw new Error("unexpected hold");
          const createEvents = allEvents(a, b);
          purgeEntry(wctx(a), created.ref, "a");
          const purgeEvents = allEvents(a, b).filter((e) => e.op === "purge");

          if (bPurges) {
            for (const e of createEvents) applyEvent(b.db, e);
            purgeEntry(wctx(b), created.ref, "b");
            for (const e of purgeEvents) applyEvent(b.db, e);
          } else {
            const delivery = purgeFirst ? [...purgeEvents, ...createEvents] : [...createEvents, ...purgeEvents];
            for (const e of delivery) applyEvent(b.db, e);
          }
          let residual: string | null = null;
          if (oldOffset !== undefined) {
            const old = oldFormatPurge(scopeId, created.id, a.humanId, `${token}-is-a-fact-${created.id.slice(-6).toLowerCase()}`, oldOffset);
            residual = old.eventId;
            applyEvent((purgeFirst ? a : b).db, old);
          }
          heal(a, b);
          assertConverged(a, b, created.id, token, residual);

          rebuild(a.db);
          rebuild(b.db);
          assertConverged(a, b, created.id, token, residual);
          a.db.close();
          b.db.close();
        },
      ),
      { numRuns: 30 },
    );
  }, 60_000);
});
