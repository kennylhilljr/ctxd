import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock, encodeHlc } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { handleClaim } from "../../src/store/claim.js";
import { purgeEntry } from "../../src/store/purge.js";
import { applyReplicatedEvent } from "../../src/store/materialize.js";
import { recordRecovery, upsertSession } from "../../src/hooks/sessions.js";
import { assembleBrief, BASE_CHARS, type BriefInput } from "../../src/brief/assemble.js";
import { sessionStartBrief } from "../../src/hooks/readMoments.js";
import type { HookContext } from "../../src/cli/hook.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";
import { formatRef } from "../../src/model/refs.js";
import type { RequestContext } from "../../src/server/context.js";

/** The claim and session notices of a brief's Notices section (LLD briefs-search v3 11.1). */

const DAY_MS = 86_400_000;

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
  agentId: string;
  otherId: string;
  notesId: string;
  hiddenId: string;
}

function addClient(db: Database.Database, nodeId: string, name: string, vendor: string): string {
  const id = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    name,
    vendor,
    nodeId,
    newId(),
    now(),
  );
  return id;
}

/** Two agents that can write "notes" and cannot read "project-b"; the human reads both. */
function setup(): Fixture {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-notices-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  const scope = (name: string): string => {
    const id = newId();
    db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(id, name, now());
    return id;
  };
  const notesId = scope("notes");
  const hiddenId = scope("project-b");
  const humanId = addClient(db, nodeId, "human", "human");
  const agentId = addClient(db, nodeId, "claude-code", "anthropic");
  const otherId = addClient(db, nodeId, "codex", "openai");
  for (const id of [agentId, otherId]) {
    db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(
      id,
      notesId,
      new Date(Date.now() + DAY_MS).toISOString(),
    );
  }
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, agentId, otherId, notesId, hiddenId };
}

function writeCtx(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId };
}

function write(f: Fixture, input: Record<string, unknown>): { id: string; ref: string } {
  const result = writeEntry(writeCtx(f, f.humanId), { scope: "notes", body: "Body.", request_id: newId(), ...input } as never);
  if ("held" in result) throw new Error("unexpected hold");
  return result;
}

function claim(f: Fixture, clientId: string, extra: Record<string, unknown>): string {
  const result = handleClaim(writeCtx(f, clientId), { scope: "notes", action: "claim", ttl_minutes: 120, ...extra }) as { lease: { task_id: string } };
  return result.lease.task_id;
}

function release(f: Fixture, clientId: string, taskId: string, changed: string[]): void {
  handleClaim(writeCtx(f, clientId), { scope: "notes", action: "release", task_id: taskId, changed_files: changed, ttl_minutes: 120 });
}

function expire(f: Fixture, taskId: string): void {
  f.db.prepare("UPDATE leases SET expires_at = ? WHERE task_id = ?").run(new Date(Date.now() - 1000).toISOString(), taskId);
}

function ago(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

function request(f: Fixture, clientId: string): RequestContext {
  const row = f.db.prepare("SELECT name, vendor FROM clients WHERE client_id = ?").get(clientId) as { name: string; vendor: "human" | "anthropic" | "openai" };
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId, clientName: row.name, vendor: row.vendor, assumedPools: [] };
}

function notices(f: Fixture, clientId: string, extra: Partial<BriefInput> = {}): string[] {
  return (assembleBrief(request(f, clientId), { scope: "notes", size: "normal", ...extra }) as { notices: string[] }).notices;
}

const starting = (list: string[], prefix: string): string[] => list.filter((n) => n.startsWith(prefix));

function hookSession(f: Fixture, ref: string, event: "session-start" | "stop" | "session-end", clearRecovery = false): void {
  const upserted = upsertSession(f.db, { sessionRef: ref, clientId: f.agentId, scopeId: f.notesId, event, nodeId: f.nodeId, clearRecovery });
  recordRecovery(f.db, event, ref, f.agentId, upserted?.update);
}

/** Session s1 claims a task and stops without ever ending. */
function interrupted(f: Fixture, title = "Sync apply"): string {
  hookSession(f, "claude-code:s1", "session-start", true);
  const taskId = claim(f, f.agentId, { title, session: "claude-code:s1" });
  hookSession(f, "claude-code:s1", "stop");
  return taskId;
}

const startup = { ref: "claude-code:s2", source: "startup" };
const INTERRUPTED = "Interrupted work: ";

describe("interrupted-work notice (BS-2, BS-3, HK-13)", () => {
  it("tells a new session about a previous one that never ended, on one line", () => {
    const f = setup();
    interrupted(f);
    const [notice, ...rest] = notices(f, f.agentId, { session: startup });
    expect(notice).toMatch(
      /^Interrupted work: your previous session was working on "Sync apply" \(last seen \d{4}-\d\d-\d\dT\d\d:\d\dZ\)\. Check recent commits and the working tree before redoing anything; do not repeat side effects\.$/,
    );
    expect(starting(rest, INTERRUPTED)).toEqual([]);
  });

  it("is shown when a session resumes or compacts, with the time it was seen before", () => {
    const f = setup();
    interrupted(f);
    const previousSeenHlc = encodeHlc({ physical: Date.now() - DAY_MS, counter: 0, node: f.nodeId });
    for (const source of ["resume", "compact"]) {
      const [notice] = notices(f, f.agentId, { session: { ref: "claude-code:s1", source, previousSeenHlc } });
      expect(notice).toContain(`(last seen ${ago(1).slice(0, 10)}`);
    }
  });

  it("stays quiet without a session, after a clean end, once released, and after 7 days", () => {
    const f = setup();
    const taskId = interrupted(f);
    expect(starting(notices(f, f.agentId), INTERRUPTED)).toEqual([]);
    expect(starting(notices(f, f.otherId, { session: startup }), INTERRUPTED)).toEqual([]);
    f.db.prepare("UPDATE sessions SET state = 'ended' WHERE session_ref = 'claude-code:s1'").run();
    expect(starting(notices(f, f.agentId, { session: startup }), INTERRUPTED)).toEqual([]);
    f.db.prepare("UPDATE sessions SET ended_by = 'sweep' WHERE session_ref = 'claude-code:s1'").run();
    expect(starting(notices(f, f.agentId, { session: startup }), INTERRUPTED)).toHaveLength(1);
    f.db.prepare("UPDATE sessions SET last_seen_hlc = ?").run(encodeHlc({ physical: Date.now() - 8 * DAY_MS, counter: 0, node: f.nodeId }));
    expect(starting(notices(f, f.agentId, { session: startup }), INTERRUPTED)).toEqual([]);
    f.db.prepare("UPDATE sessions SET last_seen_hlc = ?").run(f.clock.tick());
    release(f, f.agentId, taskId, []);
    expect(starting(notices(f, f.agentId, { session: startup }), INTERRUPTED)).toEqual([]);
  });

  it("is what the SessionStart hook's brief opens with", () => {
    const f = setup();
    interrupted(f);
    const ctx: HookContext = {
      db: f.db,
      nodeId: f.nodeId,
      clientId: f.agentId,
      clientName: "claude-code",
      adapter: CLAUDE_CODE_ADAPTER,
      event: "session-start",
      sessionRef: "claude-code:s2",
      scope: "notes",
      scopeNotice: null,
      input: { source: "startup" },
      dataDir: "",
      config: undefined,
    };
    expect(sessionStartBrief(ctx)?.text.startsWith(INTERRUPTED)).toBe(true);
  });
});

describe("drift notice (BS-2, CL-7)", () => {
  it("names the holder, task and files of a recent release, to any reader", () => {
    const f = setup();
    const taskId = claim(f, f.agentId, { title: "Docs pass", paths: ["docs/**"] });
    release(f, f.agentId, taskId, ["docs/a.md", "src/b.ts"]);
    const [notice] = starting(notices(f, f.otherId), "Drift: ");
    expect(notice).toMatch(/^Drift: claude-code changed 1 file outside the declared paths on "Docs pass": src\/b\.ts \(released .*Z\)\.$/);
  });

  it("stops after 7 days, or once the task is claimed again", () => {
    const f = setup();
    const taskId = claim(f, f.agentId, { title: "Docs pass", paths: ["docs/**"] });
    release(f, f.agentId, taskId, ["src/b.ts"]);
    f.db.prepare("UPDATE leases SET released_at = ?").run(ago(8));
    expect(starting(notices(f, f.agentId), "Drift: ")).toEqual([]);
    f.db.prepare("UPDATE leases SET released_at = ?").run(ago(6));
    expect(starting(notices(f, f.agentId), "Drift: ")).toHaveLength(1);
    claim(f, f.agentId, { task_id: taskId });
    expect(starting(notices(f, f.agentId), "Drift: ")).toEqual([]);
  });
});

const YOURS = "Your claim on ";

/** A claim by codex made before claude-code's, without having seen it, arriving by sync. */
function syncEarlierClaim(f: Fixture, taskId: string): void {
  const eventId = newId();
  const hlc = encodeHlc({ physical: Date.now() - 60_000, counter: 0, node: newId() });
  const payload = { holder: f.otherId, paths: null, ttl_minutes: 120, session_ref: null, base_head: null, taken_over_from: null };
  const rev = `1-${eventId}`;
  f.db
    .prepare(
      `INSERT INTO events (event_id, origin_node, origin_seq, hlc, scope_id, entry_id, op, part, parent_revs, rev, client_id, payload, received_at)
       VALUES (?, ?, 1, ?, ?, ?, 'claim', 'claim', '[]', ?, ?, ?, ?)`,
    )
    .run(eventId, newId(), hlc, f.notesId, taskId, rev, f.otherId, JSON.stringify(payload), now());
  applyReplicatedEvent(f.db, {
    eventId,
    scopeId: f.notesId,
    entryId: taskId,
    op: "claim",
    part: "claim",
    rev,
    clientId: f.otherId,
    hlc,
    payload,
    prev: null,
    parentRevs: [],
  });
}

describe("lost and taken-over claim notices (BS-2, CL-8, CL-9)", () => {
  function takenOver(f: Fixture): string {
    const taskId = claim(f, f.agentId, { title: "Migrate index" });
    expire(f, taskId);
    claim(f, f.otherId, { task_id: taskId, take_over: true });
    return taskId;
  }

  it("tells only the previous holder that a claim was taken over, even after the new holder renews", () => {
    const f = setup();
    const taskId = takenOver(f);
    claim(f, f.otherId, { task_id: taskId });
    const [notice] = starting(notices(f, f.agentId), YOURS);
    expect(notice).toMatch(/^Your claim on "Migrate index" was taken over by codex at .*Z\.$/);
    expect(starting(notices(f, f.otherId), YOURS)).toEqual([]);
    expect(starting(notices(f, f.humanId), YOURS)).toEqual([]);
  });

  it("stops after 7 days, or once the client holds the claim again", () => {
    const f = setup();
    const taskId = takenOver(f);
    f.db.prepare("UPDATE events SET received_at = ?").run(ago(8));
    expect(starting(notices(f, f.agentId), YOURS)).toEqual([]);
    f.db.prepare("UPDATE events SET received_at = ?").run(ago(6));
    expect(starting(notices(f, f.agentId), YOURS)).toHaveLength(1);
    release(f, f.otherId, taskId, []);
    claim(f, f.agentId, { task_id: taskId });
    expect(starting(notices(f, f.agentId), YOURS)).toEqual([]);
  });

  it("tells the loser of a race that an earlier claim won", () => {
    const f = setup();
    const taskId = claim(f, f.agentId, { title: "Migrate index" });
    syncEarlierClaim(f, taskId);
    expect(starting(notices(f, f.agentId), YOURS)).toEqual(['Your claim on "Migrate index" was lost to an earlier claim by codex.']);
    expect(starting(notices(f, f.otherId), YOURS)).toEqual([]);
  });
});

const CLAIMED = "Your claimed task ";

/** claude-code claims a task implementing a decision in `scope`, which the human then replaces. */
function superseded(f: Fixture, scope: "notes" | "project-b", title = "Build cache"): { old: string; next: { id: string; ref: string } } {
  const old = write(f, { scope, kind: "decision", title: "Use flat files" });
  const task = write(f, { kind: "task", title, links: [{ type: "implements", ref: old.ref }] });
  claim(f, f.agentId, { task_id: task.id });
  const next = write(f, { scope, kind: "decision", title: "Use a database", supersedes: old.ref });
  return { old: old.ref, next };
}

describe("superseded-decision notice (BS-2, CL-13, KM-5)", () => {
  it("names the new decision to the holder only, and stops at release", () => {
    const f = setup();
    const { next } = superseded(f, "notes");
    expect(starting(notices(f, f.agentId), CLAIMED)).toEqual([
      `Your claimed task "Build cache" implements "Use flat files", which was superseded by "Use a database" (${next.ref}).`,
    ]);
    expect(starting(notices(f, f.otherId), CLAIMED)).toEqual([]);
    const task = f.db.prepare("SELECT task_id FROM leases").get() as { task_id: string };
    release(f, f.agentId, task.task_id, []);
    expect(starting(notices(f, f.agentId), CLAIMED)).toEqual([]);
  });

  it("shows an unreadable target and replacement only as opaque refs", () => {
    const f = setup();
    const { old, next } = superseded(f, "project-b");
    const found = notices(f, f.agentId);
    expect(starting(found, CLAIMED)).toEqual([`Your claimed task "Build cache" implements ${old}, which was superseded by ${next.ref}.`]);
    expect(found.join(" ")).not.toMatch(/flat files|database/);
  });

  it("never names a purged entry by title", () => {
    const f = setup();
    const { next } = superseded(f, "notes");
    purgeEntry(writeCtx(f, f.humanId), next.ref, "test");
    const found = notices(f, f.agentId);
    expect(starting(found, CLAIMED)).toHaveLength(1);
    expect(found.join(" ")).not.toContain("Use a database");
  });
});

describe("notices and the brief's budget (BS-2, BS-AC-1)", () => {
  it("orders the notices as LLD 11.1 lists them", () => {
    const f = setup();
    interrupted(f);
    const lost = claim(f, f.agentId, { title: "Lost one" });
    syncEarlierClaim(f, lost);
    const drifted = claim(f, f.agentId, { title: "Drifted", paths: ["docs/**"] });
    release(f, f.agentId, drifted, ["src/b.ts"]);
    superseded(f, "notes");
    write(f, { kind: "decision", title: "Pending" });
    f.db.prepare("UPDATE entries SET status = 'proposed' WHERE title = 'Pending'").run();
    const found = notices(f, f.agentId, { session: startup });
    expect(found.map((n) => n.split(" ").slice(0, 2).join(" "))).toEqual([
      "Interrupted work:",
      "Your claim",
      "Drift: claude-code",
      "Your claimed",
      "1 proposed",
    ]);
  });

  it("keeps each notice to one line, caps each kind and counts them against the budget", () => {
    const f = setup();
    const long = (i: number): string => `Task ${i} ${"very long title ".repeat(12)}`;
    for (let i = 0; i < 5; i++) {
      const drifted = claim(f, f.agentId, { title: long(i), paths: ["docs/**"] });
      release(f, f.agentId, drifted, [`src/${"deep/".repeat(40)}${i}.ts`]);
      const gone = claim(f, f.agentId, { title: long(i + 10) });
      syncEarlierClaim(f, gone);
      superseded(f, "notes", long(i + 20));
    }
    write(f, { kind: "status", title: "Status", body: "word ".repeat(700) });

    for (const [size, shown] of [["normal", 3], ["micro", 1]] as const) {
      const out = assembleBrief(request(f, f.agentId), { scope: "notes", size }) as { brief: string; notices: string[] };
      for (const prefix of ["Drift: ", YOURS, CLAIMED]) expect(starting(out.notices, prefix)).toHaveLength(shown);
      expect(out.notices).toContain(`Releases with drift: ${5 - shown} more not shown.`);
      expect(out.notices).toContain(`Lost or taken-over claims: ${5 - shown} more not shown.`);
      expect(out.notices).toContain(`Superseded decisions: ${5 - shown} more not shown.`);
      for (const n of out.notices) {
        expect(n).not.toContain("\n");
        expect(n.length).toBeLessThanOrEqual(400);
      }
      expect([...out.notices, out.brief].join("  ").length).toBeLessThanOrEqual(BASE_CHARS[size]);
    }
  });
});
