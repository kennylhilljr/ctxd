import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { resolveEntry } from "../../src/store/review.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent } from "../../src/sync/apply.js";

/**
 * RP-AC-2: when one node approves an entry while another adds a relation to it, ctxd merges both
 * without a conflict. Two in-process nodes, pulled with servePull and applyEvent (the HTTP
 * puller's logic minus the transport, as in sync-partition-property.test.ts).
 */

interface SimNode {
  db: Database.Database;
  nodeId: string;
  clock: HlcClock;
  humanId: string;
  agentId: string;
  vector: Record<string, number>;
}

const SCOPE_ID = newId();

function makeNode(name: string): SimNode {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-approve-relate-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, name, now);
  db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, 'sample-app', 'project', 'all', 'any', ?)").run(SCOPE_ID, now);
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now);
  const agentId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, 'openai', ?, ?, ?)").run(agentId, `agent@${name}`, nodeId, newId(), now);
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now);
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(SCOPE_ID);
  return { db, nodeId, clock: new HlcClock(nodeId), humanId, agentId, vector: {} };
}

function ctx(n: SimNode, clientId: string): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId, assumedPools: ["pool-dev"] };
}

/** Everything `to` has not yet seen from `from`, page by page. */
function pull(from: SimNode, to: SimNode): void {
  let more = true;
  while (more) {
    const res = servePull(from.db, "home", { node: to.nodeId, vector: to.vector, limit: 500 });
    for (const event of res.events) {
      if ("sealed" in event) throw new Error("unexpected sealed event");
      applyEvent(to.db, event);
    }
    Object.assign(to.vector, res.through);
    more = res.more;
  }
}

function view(n: SimNode, entryId: string) {
  return {
    entry: n.db.prepare("SELECT status, status_rev, approved_by FROM entries WHERE entry_id = ?").get(entryId),
    relations: n.db.prepare("SELECT link_id, entry_id, type, target, removed_event FROM relations ORDER BY link_id").all(),
    siblings: n.db.prepare("SELECT * FROM entry_siblings").all(),
    conflicted: (n.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE status = 'conflicted'").get() as { n: number }).n,
  };
}

describe("RP-AC-2: approve on one node, relation to the same entry on another", () => {
  it("RP-AC-2: both apply after sync in either order, with no conflict and identical state", () => {
    for (const order of ["a-first", "b-first"] as const) {
      const a = makeNode("node-a");
      const b = makeNode("node-b");

      // An agent on A writes a decision; with no auto-accept rule it waits for review.
      const decision = writeEntry(ctx(a, a.agentId), { scope: "sample-app", kind: "decision", title: "Use SQLite", body: "Simple and local.", request_id: newId() } as never);
      if ("held" in decision) throw new Error("unexpected hold");
      expect(decision.status).toBe("proposed");
      pull(a, b);

      // Partitioned: the human approves on A while an agent on B relates a new entry to it.
      expect(resolveEntry(ctx(a, a.humanId), decision.ref).status).toBe("active");
      const note = writeEntry(ctx(b, b.agentId), {
        scope: "sample-app",
        kind: "note",
        title: "SQLite file location",
        body: "The database lives in the data directory.",
        links: [{ type: "relates_to", ref: decision.ref }],
        request_id: newId(),
      } as never);
      if ("held" in note) throw new Error("unexpected hold");

      if (order === "a-first") {
        pull(a, b);
        pull(b, a);
      } else {
        pull(b, a);
        pull(a, b);
      }

      for (const n of [a, b]) {
        const v = view(n, decision.id);
        expect(v.entry).toMatchObject({ status: "active", approved_by: a.humanId });
        expect(n.db.prepare("SELECT title, status FROM entries WHERE entry_id = ?").get(note.id)).toEqual({ title: "SQLite file location", status: "active" });
        expect(v.relations).toEqual([expect.objectContaining({ entry_id: note.id, type: "relates_to", target: decision.ref, removed_event: null })]);
        expect(v.siblings).toEqual([]);
        expect(v.conflicted).toBe(0);
      }
      expect(view(a, decision.id)).toEqual(view(b, decision.id));
    }
  });
});
