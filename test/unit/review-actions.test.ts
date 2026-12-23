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
import { reviewArchive, reviewEdit, reviewSupersede, reviewUnflag } from "../../src/store/review-actions.js";

/** CH-AC-1, CH-3: review actions on flagged entries (SPEC 7.6.1, #294): human only, flagged entries only, through existing write paths. */

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
  agentAId: string;
}

function setup(): Fixture {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-review-actions-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, intent_policy, created_at) VALUES ('scope-1', 'sample-app', 'warn', ?)").run(now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const agentAId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(agentAId, nodeId, newId(), now());
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentAId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', 'scope-1', 'write')").run();
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, agentAId };
}

function wctx(f: Fixture, clientId: string, assumedPools: string[] = ["pool-dev"]): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId, assumedPools };
}

const human = (f: Fixture) => wctx(f, f.humanId, []);
const agent = (f: Fixture) => wctx(f, f.agentAId);

function humanEntry(f: Fixture, kind: string, title: string, body = "Body."): { id: string; ref: string } {
  const r = writeEntry(human(f), { scope: "sample-app", kind, title, body, request_id: newId() } as never);
  if ("held" in r) throw new Error("unexpected hold");
  return { id: r.id, ref: r.ref };
}

function flagged(f: Fixture, kind: string, title: string): { id: string; ref: string } {
  const e = humanEntry(f, kind, title);
  flagEntry(agent(f), { ref: e.ref, problem: "stale", reason: "Out of date.", request_id: newId() });
  return e;
}

function entry(f: Fixture, id: string): { status: string; body: string; title: string; status_before: string | null; supersedes: string | null } {
  return f.db.prepare("SELECT status, body, title, status_before, supersedes FROM entries WHERE entry_id = ?").get(id) as never;
}

function flags(f: Fixture, id: string): (string | null)[] {
  return (f.db.prepare("SELECT resolved FROM flags WHERE entry_id = ? ORDER BY rowid").all(id) as { resolved: string | null }[]).map((r) => r.resolved);
}

function eventCount(f: Fixture, id: string, op: string): number {
  return (f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE entry_id = ? AND op = ?").get(id, op) as { n: number }).n;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof CtxdError ? err.code : `non-CtxdError: ${String(err)}`;
  }
  return undefined;
}

describe("CH-3 review actions on flagged entries (#294)", () => {
  it("edit updates the body, then the human unflag restores status, with no status event of its own", () => {
    const f = setup();
    const e = flagged(f, "note", "Ports");
    const statusEventsBefore = eventCount(f, e.id, "status");

    const result = reviewEdit(human(f), e.ref, { body: "New." });

    expect(result).toMatchObject({ ref: e.ref, kind: "note", status: "active" });
    expect(entry(f, e.id)).toMatchObject({ body: "New.", title: "Ports", status: "active", status_before: null });
    expect(flags(f, e.id)).toEqual(["edit"]);
    expect(eventCount(f, e.id, "unflag")).toBe(1);
    expect(eventCount(f, e.id, "status")).toBe(statusEventsBefore);
  });

  it("edit can change only the title", () => {
    const f = setup();
    const e = flagged(f, "note", "Ports");
    reviewEdit(human(f), e.ref, { title: "Ports moved" });
    expect(entry(f, e.id)).toMatchObject({ title: "Ports moved", body: "Body.", status: "active" });
  });

  it("edit of an immutable decision fails and leaves it flagged, its flag open and no unflag event", () => {
    const f = setup();
    const e = flagged(f, "decision", "Use SQLite");
    expect(codeOf(() => reviewEdit(human(f), e.ref, { body: "Changed." }))).toBe("IMMUTABLE_KIND");
    expect(entry(f, e.id).status).toBe("flagged");
    expect(flags(f, e.id)).toEqual([null]);
    expect(eventCount(f, e.id, "unflag")).toBe(0);
  });

  it("edit with neither title nor body is a validation error", () => {
    const f = setup();
    const e = flagged(f, "note", "Ports");
    expect(codeOf(() => reviewEdit(human(f), e.ref, {}))).toBe("VALIDATION");
    expect(entry(f, e.id).status).toBe("flagged");
  });

  it("supersede writes a new decision that supersedes the flagged one and closes its flag", () => {
    const f = setup();
    const e = flagged(f, "decision", "Use SQLite");

    const result = reviewSupersede(human(f), e.ref, { title: "Use SQLite with WAL", body: "WAL mode." });

    expect(result.superseded).toBe(e.ref);
    const created = f.db.prepare("SELECT kind, supersedes FROM entries WHERE entry_id = ?").get(result.ref.split("/").pop()) as { kind: string; supersedes: string };
    expect(created).toEqual({ kind: "decision", supersedes: e.ref });
    expect(entry(f, e.id).status).toBe("superseded");
    expect(flags(f, e.id)).toEqual(["supersede"]);
  });

  it("archive sets the entry archived, closes its flag and drops its pending mirror archive request", () => {
    const f = setup();
    const e = flagged(f, "note", "Ports");
    f.db.prepare("INSERT INTO archive_requests (entry_id, path, created_at) VALUES (?, 'sample-app/note/ports.md', ?)").run(e.id, now());

    expect(reviewArchive(human(f), e.ref)).toEqual({ ref: e.ref, status: "archived" });

    expect(entry(f, e.id).status).toBe("archived");
    expect(flags(f, e.id)).toEqual(["archive"]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM archive_requests WHERE entry_id = ?").get(e.id)).toEqual({ n: 0 });
  });

  it("unflag restores status_before and closes the open flags", () => {
    const f = setup();
    const e = flagged(f, "note", "Ports");
    const result = reviewUnflag(human(f), e.ref);
    expect(result).toMatchObject({ status: "active", flags_closed: 1 });
    expect(entry(f, e.id)).toMatchObject({ status: "active", status_before: null });
    expect(flags(f, e.id).every((r) => r !== null)).toBe(true);
  });

  it("accepts a bare entry id as the ref", () => {
    const f = setup();
    const e = flagged(f, "note", "Ports");
    expect(reviewUnflag(human(f), e.id).ref).toBe(e.ref);
  });

  it("refuses every action for an agent client and changes nothing", () => {
    const f = setup();
    const e = flagged(f, "note", "Ports");
    const eventsBefore = (f.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    expect(codeOf(() => reviewUnflag(agent(f), e.ref))).toBe("NOT_ALLOWED");
    expect(codeOf(() => reviewEdit(agent(f), e.ref, { body: "x" }))).toBe("NOT_ALLOWED");
    expect(codeOf(() => reviewSupersede(agent(f), e.ref, { title: "x", body: "x" }))).toBe("NOT_ALLOWED");
    expect(codeOf(() => reviewArchive(agent(f), e.ref))).toBe("NOT_ALLOWED");
    expect(entry(f, e.id)).toMatchObject({ status: "flagged", body: "Body." });
    expect(flags(f, e.id)).toEqual([null]);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(eventsBefore);
  });

  it("refuses every action on an entry that is not flagged", () => {
    const f = setup();
    const e = humanEntry(f, "note", "Ports");
    expect(codeOf(() => reviewUnflag(human(f), e.ref))).toBe("VALIDATION");
    expect(codeOf(() => reviewEdit(human(f), e.ref, { body: "x" }))).toBe("VALIDATION");
    expect(codeOf(() => reviewSupersede(human(f), e.ref, { title: "x", body: "x" }))).toBe("VALIDATION");
    expect(codeOf(() => reviewArchive(human(f), e.ref))).toBe("VALIDATION");
    expect(entry(f, e.id)).toMatchObject({ status: "active", body: "Body." });
  });

  it("reports an unknown ref as not found", () => {
    const f = setup();
    expect(codeOf(() => reviewUnflag(human(f), "ctxd://sample-app/nope"))).toBe("NOT_FOUND");
  });
});
