import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { CtxdError } from "../../src/core/errors.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { flagEntry } from "../../src/store/flag.js";
import { purgeEntry } from "../../src/store/purge.js";
import { applyTidyFinding, setEntryStatus } from "../../src/store/tidy.js";
import { confirmArchiveRequest } from "../../src/mirror/markdown.js";
import { rebuild } from "../../src/store/rebuild.js";

/** #355: a purge is terminal (LLD context hygiene 7.6.6), so flag and status writes on a purged entry are rejected as not found, as an update is. */

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
  agentId: string;
}

function now(): string {
  return new Date().toISOString();
}

function setup(): Fixture {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-purge-terminal-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  const scopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(scopeId, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const agentId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'codex@laptop', 'openai', ?, ?, ?)").run(agentId, nodeId, newId(), now());
  // The agent only reads notes: enough for context_flag (SPEC 7.6.1), never for a content write.
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'read')").run(scopeId);
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, agentId };
}

function ctx(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId };
}

function purgedEntry(f: Fixture): { id: string; ref: string } {
  const created = writeEntry(ctx(f, f.humanId), { scope: "notes", kind: "note", title: "Stale note", body: "Old body.", request_id: newId() } as never);
  if ("held" in created) throw new Error("unexpected hold");
  purgeEntry(ctx(f, f.humanId), created.ref, "contains a mistake");
  return { id: created.id, ref: created.ref };
}

/** Everything a rejected write must leave alone: the event log, the stub row, its flag rows and the signals derived from it. */
function snapshot(f: Fixture, id: string): unknown {
  return {
    events: f.db.prepare("SELECT event_id, op, payload FROM events ORDER BY origin_seq").all(),
    entry: f.db.prepare("SELECT status, status_before, status_rev, purged_at FROM entries WHERE entry_id = ?").get(id),
    flags: f.db.prepare("SELECT * FROM flags WHERE entry_id = ?").all(id),
    signals: f.db.prepare("SELECT source, entry_id, resolved_hlc FROM signals ORDER BY source, entry_id").all(),
  };
}

function expectNotFound(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CtxdError);
  expect((caught as CtxdError).code).toBe("NOT_FOUND");
}

describe("a purged entry takes no flag or status write (#355, LLD context hygiene 7.6.6)", () => {
  it("RP-AC-5: flagEntry rejects a purged entry as not found, from an agent (context_flag) and from the human, and changes nothing", () => {
    const f = setup();
    const entry = purgedEntry(f);
    const before = snapshot(f, entry.id);
    for (const clientId of [f.agentId, f.humanId]) {
      expectNotFound(() => flagEntry(ctx(f, clientId), { ref: entry.ref, problem: "wrong", reason: "Mentions the purged words.", request_id: newId() }));
    }
    expect(snapshot(f, entry.id)).toEqual(before);
    expect(f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(entry.id)).toEqual({ status: "archived" });
  });

  it("RP-AC-5: retrying a flag's request_id after the entry was purged reports it as not found", () => {
    const f = setup();
    const created = writeEntry(ctx(f, f.humanId), { scope: "notes", kind: "note", title: "Flagged note", body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    const input = { ref: created.ref, problem: "stale" as const, reason: "No longer true.", request_id: newId() };
    flagEntry(ctx(f, f.agentId), input);
    purgeEntry(ctx(f, f.humanId), created.ref, "contains a mistake");
    const before = snapshot(f, created.id);
    expectNotFound(() => flagEntry(ctx(f, f.agentId), input));
    expect(snapshot(f, created.id)).toEqual(before);
  });

  it("RP-AC-5: setEntryStatus and a tidy archive reject a purged entry as not found, and change nothing", () => {
    const f = setup();
    const entry = purgedEntry(f);
    const before = snapshot(f, entry.id);
    for (const status of ["active", "archived", "superseded"]) {
      expectNotFound(() => setEntryStatus(ctx(f, f.humanId), entry.ref, status));
    }
    expectNotFound(() => applyTidyFinding(ctx(f, f.humanId), { kind: "archive-stale", ref: entry.ref, reason: "old and unread" }));
    expect(snapshot(f, entry.id)).toEqual(before);
  });

  it("confirming a mirror archive request for an entry purged since drops the request without a status event", () => {
    const f = setup();
    const entry = purgedEntry(f);
    f.db.prepare("INSERT INTO archive_requests (entry_id, path, created_at) VALUES (?, ?, ?)").run(entry.id, "notes/stale-note.md", now());
    const before = snapshot(f, entry.id);
    confirmArchiveRequest(ctx(f, f.humanId), entry.ref);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM archive_requests").get()).toEqual({ n: 0 });
    expect(snapshot(f, entry.id)).toEqual(before);
  });

  it("RP-AC-5: after the refused writes a rebuild reproduces the same stub, flag rows and signals", () => {
    const f = setup();
    const entry = purgedEntry(f);
    expectNotFound(() => flagEntry(ctx(f, f.agentId), { ref: entry.ref, problem: "wrong", reason: "r", request_id: newId() }));
    expectNotFound(() => setEntryStatus(ctx(f, f.humanId), entry.ref, "active"));
    const live = snapshot(f, entry.id);
    rebuild(f.db);
    expect(snapshot(f, entry.id)).toEqual(live);
  });

  it("RP-AC-5: a new entry that names a purged entry in supersedes is rejected, and nothing is written", () => {
    const f = setup();
    const entry = purgedEntry(f);
    const before = snapshot(f, entry.id);
    let caught: unknown;
    try {
      writeEntry(ctx(f, f.humanId), { scope: "notes", kind: "note", title: "Replacement", body: "New body.", supersedes: entry.ref, request_id: newId() } as never);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CtxdError);
    expect((caught as CtxdError).code).toBe("VALIDATION");
    expect((caught as CtxdError).field).toBe("supersedes");
    expect(snapshot(f, entry.id)).toEqual(before);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE title = 'Replacement'").get()).toEqual({ n: 0 });
  });
});
