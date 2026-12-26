import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { handleClaim } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { FakeInboxTransport } from "../../src/inbox/fakeTransport.js";
import { runPublishBriefs } from "../../src/inbox/publishBriefs.js";

/** Slice 6 (PRD-mobile-inbox-v1 MI-9): publishing is off by default (D2), and even when
 * allowlisted, sealed/local-only/home scopes are never pushed (M7 kickoff section 2). */

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  nodeId: string;
  humanId: string;
}

function setup(): Fixture {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-inbox-briefs-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(newId(), now());
  db.prepare("INSERT INTO scopes (scope_id, name, vendor_policy, created_at) VALUES (?, 'private-a', 'local-only', ?)").run(newId(), now());
  db.prepare("INSERT INTO scopes (scope_id, name, replication, created_at) VALUES (?, 'pool-private', 'home', ?)").run(newId(), now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  return { db, nodeId, humanId };
}

describe("runPublishBriefs", () => {
  it("publishes nothing when mobile_inbox.publish_briefs is off, even with a non-empty allowlist", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    const outcome = await runPublishBriefs(f.db, f.nodeId, f.humanId, ["sample-app"], transport, new Map([["mobile_inbox.publish_briefs", false]]));
    expect(outcome).toEqual({ published: 0, skipped: 0 });
    expect(transport.publishedBriefs).toEqual([]);
  });

  it("publishes nothing when the allowlist is empty (D2's default), even with the flag on", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    const outcome = await runPublishBriefs(f.db, f.nodeId, f.humanId, [], transport, new Map([["mobile_inbox.publish_briefs", true]]));
    expect(outcome).toEqual({ published: 0, skipped: 0 });
  });

  it("publishes an allowlisted ordinary scope", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    const flags = new Map([["mobile_inbox.publish_briefs", true]]);
    const outcome = await runPublishBriefs(f.db, f.nodeId, f.humanId, ["sample-app"], transport, flags);
    expect(outcome).toEqual({ published: 1, skipped: 0 });
    expect(transport.publishedBriefs).toHaveLength(1);
    expect(transport.publishedBriefs[0]?.scope).toBe("sample-app");
  });

  it("skips a local-only scope and a home-replication scope even when allowlisted", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    const flags = new Map([["mobile_inbox.publish_briefs", true]]);
    const outcome = await runPublishBriefs(f.db, f.nodeId, f.humanId, ["private-a", "pool-private"], transport, flags);
    expect(outcome).toEqual({ published: 0, skipped: 2 });
    expect(transport.publishedBriefs).toEqual([]);
  });

  it("skips an allowlisted scope name that does not exist", async () => {
    // An unknown or mistyped scope name is skipped rather than crashing.
    const f = setup();
    const transport = new FakeInboxTransport();
    const flags = new Map([["mobile_inbox.publish_briefs", true]]);
    const outcome = await runPublishBriefs(f.db, f.nodeId, f.humanId, ["sample-app", "not-a-real-scope"], transport, flags);
    expect(outcome).toEqual({ published: 1, skipped: 1 });
  });

  it.each(["sample-app", "private-a", "pool-private"])("names a superseded decision of a claimed task only when its scope may be published (%s)", async (decisionScope) => {
    const f = setup();
    const ctx: WriteContext = { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.humanId };
    const write = (input: Record<string, unknown>): { id: string; ref: string } => {
      const result = writeEntry(ctx, { body: "Body.", request_id: newId(), ...input } as never);
      if ("held" in result) throw new Error("unexpected hold");
      return result;
    };
    const old = write({ scope: decisionScope, kind: "decision", title: "Use flat files" });
    const task = write({ scope: "sample-app", kind: "task", title: "Build cache", links: [{ type: "implements", ref: old.ref }] });
    handleClaim(ctx, { scope: "sample-app", action: "claim", task_id: task.id, ttl_minutes: 120 });
    const next = write({ scope: decisionScope, kind: "decision", title: "Use a database", supersedes: old.ref });

    const transport = new FakeInboxTransport();
    await runPublishBriefs(f.db, f.nodeId, f.humanId, ["sample-app"], transport, new Map([["mobile_inbox.publish_briefs", true]]));
    expect(transport.publishedBriefs).toHaveLength(1);
    const { notices } = transport.publishedBriefs[0]!.payload as { notices: string[] };
    const named = notices.filter((n) => n.startsWith("Your claimed task "));
    if (decisionScope === "sample-app") {
      expect(named).toEqual([`Your claimed task "Build cache" implements "Use flat files", which was superseded by "Use a database" (${next.ref}).`]);
      return;
    }
    expect(named).toEqual([]);
    const sent = JSON.stringify(transport.publishedBriefs);
    for (const secret of [decisionScope, old.id, next.id, "Use flat files", "Use a database"]) expect(sent).not.toContain(secret);
  });

  // MI-AC-8
  it("skips an allowlisted sealed pool's scope (MI-AC-8)", async () => {
    const f = setup();
    const sealedScopeId = newId();
    f.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(sealedScopeId, now());
    f.db.prepare("INSERT INTO pools (pool_id, name, storage, sealed_file, created_at) VALUES ('pool-notes', 'pool-notes', 'sealed', 'pool-notes.db', ?)").run(now());
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-notes', ?, 'read')").run(sealedScopeId);
    const transport = new FakeInboxTransport();
    const flags = new Map([["mobile_inbox.publish_briefs", true]]);
    const outcome = await runPublishBriefs(f.db, f.nodeId, f.humanId, ["sample-app", "notes"], transport, flags);
    expect(outcome).toEqual({ published: 1, skipped: 1 });
    expect(transport.publishedBriefs.map((b) => b.scope)).toEqual(["sample-app"]);
  });
});
