import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { flagEntry, unflagEntry } from "../../src/store/flag.js";
import { CtxdError } from "../../src/core/errors.js";
import { assembleBrief } from "../../src/brief/assemble.js";
import type { RequestContext } from "../../src/server/context.js";

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-flag-")), "ctxd.db");
  return openDatabase(path, { create: true });
}

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
  agentId: string;
  notesScopeId: string;
  privateAScopeId: string;
}

function setup(): Fixture {
  const db = freshDb();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  const notesScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesScopeId, now());
  const privateAScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'private-a', ?)").run(privateAScopeId, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(
    humanId,
    nodeId,
    newId(),
    now(),
  );
  const agentId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'codex@laptop', 'openai', ?, ?, ?)").run(
    agentId,
    nodeId,
    newId(),
    now(),
  );
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'read')").run(notesScopeId);
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, agentId, notesScopeId, privateAScopeId };
}

function writeCtx(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId };
}

describe("flagEntry (SPEC v6 section 7.6.1)", () => {
  it("flags an entry and sets status to flagged, recording status_before", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");

    const result = flagEntry(writeCtx(f, f.humanId), { ref: created.ref, problem: "stale", reason: "No longer true.", request_id: newId() });
    expect(result).toEqual({ ref: created.ref, status: "flagged", flags: 1 });
    const row = f.db.prepare("SELECT status, status_before FROM entries WHERE entry_id = ?").get(created.id) as {
      status: string;
      status_before: string;
    };
    expect(row.status).toBe("flagged");
    expect(row.status_before).toBe("active");
  });

  it("a read-only agent client (with only read access) can still flag", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");

    const result = flagEntry({ ...writeCtx(f, f.agentId), assumedPools: ["pool-dev"] }, {
      ref: created.ref,
      problem: "wrong",
      reason: "Incorrect.",
      request_id: newId(),
    });
    expect(result.status).toBe("flagged");
  });

  it("rejects flagging an entry in a scope with no access at all", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "private-a", kind: "note", title: "N", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");

    expect(() =>
      flagEntry({ ...writeCtx(f, f.agentId), assumedPools: ["pool-dev"] }, { ref: created.ref, problem: "wrong", reason: "x", request_id: newId() }),
    ).toThrow(CtxdError);
  });

  it("additional flags on an already-flagged entry leave status and status_before unchanged (regression: SPEC 7.6.1)", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");

    flagEntry(writeCtx(f, f.humanId), { ref: created.ref, problem: "stale", reason: "First.", request_id: newId() });
    const second = flagEntry(writeCtx(f, f.humanId), { ref: created.ref, problem: "wrong", reason: "Second.", request_id: newId() });
    expect(second.flags).toBe(2);
    const row = f.db.prepare("SELECT status, status_before FROM entries WHERE entry_id = ?").get(created.id) as {
      status: string;
      status_before: string;
    };
    expect(row.status).toBe("flagged");
    expect(row.status_before).toBe("active");
  });

  it("is idempotent on a retried request_id and does not add a second flag row", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    const reqId = newId();

    const first = flagEntry(writeCtx(f, f.humanId), { ref: created.ref, problem: "stale", reason: "x", request_id: reqId });
    const second = flagEntry(writeCtx(f, f.humanId), { ref: created.ref, problem: "stale", reason: "x", request_id: reqId });
    expect(first).toEqual(second);
    const count = (f.db.prepare("SELECT COUNT(*) AS n FROM flags WHERE entry_id = ?").get(created.id) as { n: number }).n;
    expect(count).toBe(1);
  });

  it("CH-AC-1: a decision an agent flags as wrong leaves the next session's brief, shown only as a FLAGGED signal", () => {
    const f = setup();
    const decision = writeEntry(writeCtx(f, f.humanId), {
      scope: "notes",
      kind: "decision",
      title: "Cache layer",
      summary: "Use the cache layer for reads",
      body: "Reads go through the cache layer.",
      request_id: newId(),
    } as never);
    if ("held" in decision) throw new Error("unexpected hold");
    const brief = (size: "normal" | "full"): string => {
      const ctx: RequestContext = { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: f.humanId, clientName: "human", vendor: "human", assumedPools: [] };
      return (assembleBrief(ctx, { scope: "notes", size }) as { brief: string }).brief;
    };
    const mentions = (text: string): string[] => text.split("\n").filter((line) => line.includes("Use the cache layer for reads"));

    // Before the flag the decision is briefed under Recent decisions.
    expect(brief("normal")).toContain("Recent decisions:\n- Cache layer: Use the cache layer for reads");

    flagEntry({ ...writeCtx(f, f.agentId), assumedPools: ["pool-dev"] }, { ref: decision.ref, problem: "wrong", reason: "Reads bypass the cache now.", request_id: newId() });

    // The next brief, at every size that lists decisions (full also lists proposed entries), no
    // longer carries the decision. The only mention it may keep is its open flag signal (Spec 11.4),
    // which names the flag rather than briefing the decision.
    for (const size of ["normal", "full"] as const) {
      const text = brief(size);
      expect(text).not.toContain("Recent decisions:");
      expect(text).not.toContain("Cache layer:");
      for (const line of mentions(text)) expect(line).toMatch(/^FLAGGED \(/);
    }

    // Once the scope's signals are refreshed (today, by the next write: #226) the flag signal is
    // shown, and it stays the only mention.
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "Other", body: "Unrelated.", request_id: newId() } as never);
    const after = brief("normal");
    expect(after).not.toContain("Recent decisions:");
    expect(mentions(after)).toEqual([expect.stringMatching(/^FLAGGED \(/)]);
  });

  it("records an open unsafe flag (regression: search/fts.ts excludes these until resolved)", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "Secret leak", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    flagEntry(writeCtx(f, f.humanId), { ref: created.ref, problem: "unsafe", reason: "Leaked a token.", request_id: newId() });

    const row = f.db.prepare("SELECT problem, resolved FROM flags WHERE entry_id = ?").get(created.id) as {
      problem: string;
      resolved: string | null;
    };
    expect(row.problem).toBe("unsafe");
    expect(row.resolved).toBeNull();
  });
});

describe("unflagEntry (SPEC v6 section 7.6.1)", () => {
  it("restores status_before and closes all open flags, human only", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    flagEntry(writeCtx(f, f.humanId), { ref: created.ref, problem: "stale", reason: "First.", request_id: newId() });
    flagEntry(writeCtx(f, f.humanId), { ref: created.ref, problem: "wrong", reason: "Second.", request_id: newId() });

    const result = unflagEntry(writeCtx(f, f.humanId), created.ref);
    expect(result.status).toBe("active");
    expect(result.flags_closed).toBe(2);
    const row = f.db.prepare("SELECT status, status_before FROM entries WHERE entry_id = ?").get(created.id) as {
      status: string;
      status_before: string | null;
    };
    expect(row.status).toBe("active");
    expect(row.status_before).toBeNull();
    const openCount = (f.db.prepare("SELECT COUNT(*) AS n FROM flags WHERE entry_id = ? AND resolved IS NULL").get(created.id) as { n: number }).n;
    expect(openCount).toBe(0);
    const resolutions = (f.db.prepare("SELECT resolved FROM flags WHERE entry_id = ?").all(created.id) as { resolved: string }[]).map((r) => r.resolved);
    expect(resolutions).toEqual(["unflagged", "unflagged"]);
  });

  it("rejects unflag from a non-human client", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    flagEntry({ ...writeCtx(f, f.agentId), assumedPools: ["pool-dev"] }, { ref: created.ref, problem: "stale", reason: "x", request_id: newId() });
    expect(() => unflagEntry(writeCtx(f, f.agentId), created.ref)).toThrow(CtxdError);
  });

  it("rejects unflag on an entry that isn't currently flagged", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    expect(() => unflagEntry(writeCtx(f, f.humanId), created.ref)).toThrow(CtxdError);
  });

  it("closes open flags automatically when the entry is edited (regression: SPEC 7.6.1's edit-closes-flags rule)", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    flagEntry(writeCtx(f, f.humanId), { ref: created.ref, problem: "stale", reason: "x", request_id: newId() });

    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "Updated body.", id: created.id, expected_rev: created.rev, request_id: newId() } as never);

    const row = f.db.prepare("SELECT resolved FROM flags WHERE entry_id = ?").get(created.id) as { resolved: string | null };
    expect(row.resolved).toBe("edit");
  });

  it("closes open flags automatically when the entry is superseded", () => {
    const f = setup();
    const original = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "decision", title: "Old", body: "x", request_id: newId() } as never);
    if ("held" in original) throw new Error("unexpected hold");
    flagEntry(writeCtx(f, f.humanId), { ref: original.ref, problem: "stale", reason: "x", request_id: newId() });

    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "decision", title: "New", body: "y", supersedes: original.ref, request_id: newId() } as never);

    const row = f.db.prepare("SELECT resolved FROM flags WHERE entry_id = ?").get(original.id) as { resolved: string | null };
    expect(row.resolved).toBe("supersede");
  });
});
