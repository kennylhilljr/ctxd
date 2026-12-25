import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { handleClaim } from "../../src/store/claim.js";
import { purgeEntry } from "../../src/store/purge.js";
import { rebuild } from "../../src/store/rebuild.js";
import { applyEvent } from "../../src/sync/apply.js";
import { servePull } from "../../src/sync/pull.js";
import { dispatchWithDb, HOOK_HANDLERS, type HookResult } from "../../src/cli/hook.js";
import "../../src/hooks/handlers.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";
import type { CtxdHookEvent } from "../../src/hooks/adapters.js";
import { applySessionEndTicket } from "../../src/hooks/writeMoments.js";

/** HK-13: hooks record which task a session was working on, without content (LLD Hooks v7 9.2). */

const SESSION = "claude-code:s1";

interface Fixture {
  db: Database.Database;
  nodeId: string;
  clientId: string;
  scopeId: string;
  dataDir: string;
}

function setup(): Fixture {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-recovery-")), "ctxd.db"), { create: true });
  const dataDir = mkdtempSync(join(tmpdir(), "ctxd-recovery-data-"));
  const now = new Date().toISOString();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now);
  const scopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(scopeId, now);
  const clientId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'claude-code', 'anthropic', ?, ?, ?)").run(clientId, nodeId, newId(), now);
  db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(
    clientId,
    scopeId,
    new Date(Date.now() + 86_400_000).toISOString(),
  );
  return { db, nodeId, clientId, scopeId, dataDir };
}

function hook(f: Fixture, event: CtxdHookEvent, extra: Record<string, unknown> = {}): Promise<HookResult> {
  const input = { session_id: "s1", cwd: f.dataDir, ...extra };
  return dispatchWithDb(f.db, event, CLAUDE_CODE_ADAPTER, "claude-code", "notes", f.dataDir, input, {}, f.dataDir, undefined, undefined, "", {});
}

function claim(f: Fixture, title: string, session = SESSION): string {
  const result = handleClaim(
    { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.clientId },
    { scope: "notes", action: "claim", title, ttl_minutes: 120, session },
  ) as { lease: { task_id: string } };
  return result.lease.task_id;
}

function release(f: Fixture, taskId: string): void {
  handleClaim(
    { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.clientId },
    { scope: "notes", action: "release", task_id: taskId, ttl_minutes: 120, session: SESSION },
  );
}

function recovery(f: Fixture): unknown {
  const row = f.db.prepare("SELECT recovery FROM sessions WHERE session_ref = ?").get(SESSION) as { recovery: string | null };
  return row.recovery === null ? null : JSON.parse(row.recovery);
}

/** Purges as a human client, on `db` (the fixture's own connection unless another one is given). */
function purge(f: Fixture, taskId: string, db = f.db): void {
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, 'human', ?, ?, ?)").run(humanId, `human-${humanId}`, f.nodeId, newId(), new Date().toISOString());
  purgeEntry({ db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: humanId }, taskId, "test purge");
}

/** Runs `action` once, at the moment the hook touches the store with a statement matching `sql`. */
function interleave(f: Fixture, sql: RegExp, when: "before" | "after", action: () => void): () => boolean {
  const prepare = f.db.prepare.bind(f.db) as (source: string) => Database.Statement;
  let fired = false;
  f.db.prepare = ((source: string) => {
    const stmt = prepare(source);
    if (!sql.test(source)) return stmt;
    for (const method of ["get", "run"] as const) {
      const original = stmt[method].bind(stmt) as (...args: unknown[]) => unknown;
      stmt[method] = ((...args: unknown[]) => {
        const fire = !fired;
        fired = true;
        if (fire && when === "before") action();
        const result = original(...args);
        if (fire && when === "after") action();
        return result;
      }) as never;
    }
    return stmt;
  }) as never;
  return () => fired;
}

/** A session that has stopped once while holding a claim. */
async function stoppedWithClaim(f: Fixture): Promise<{ taskId: string; recorded: unknown }> {
  await hook(f, "session-start", { source: "startup" });
  const taskId = claim(f, "Write the sample-app importer");
  await hook(f, "stop");
  return { taskId, recorded: { task_id: taskId, phase: "Write the sample-app importer", last_request_summary: "" } };
}

describe("HK-13 recovery intent", () => {
  it("HK-13: Stop with an active claim records the task id and the claimed task as the phase", async () => {
    const f = setup();
    const { recorded } = await stoppedWithClaim(f);
    expect(recovery(f)).toEqual(recorded);
  });

  it("HK-13: Stop without a claim of its own records nothing", async () => {
    const f = setup();
    await hook(f, "session-start", { source: "startup" });
    claim(f, "Another session's task", "claude-code:other");
    await hook(f, "stop");
    expect(recovery(f)).toBeNull();
  });

  it("HK-13: an expired claim is not recorded", async () => {
    const f = setup();
    await hook(f, "session-start", { source: "startup" });
    claim(f, "Old task");
    f.db.prepare("UPDATE leases SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
    await hook(f, "stop");
    expect(recovery(f)).toBeNull();
  });

  it("HK-13: the stored title is redacted and kept to one line", async () => {
    const f = setup();
    await hook(f, "session-start", { source: "startup" });
    const taskId = claim(f, "Placeholder title");
    // Built at run time so no secret-shaped literal sits in the repository.
    const fake = `ghp_${"a".repeat(36)}`;
    f.db.prepare("UPDATE entries SET title = ? WHERE entry_id = ?").run(`Rotate\n${fake}`, taskId);
    await hook(f, "stop");
    expect(recovery(f)).toEqual({ task_id: taskId, phase: "Rotate [REDACTED]", last_request_summary: "" });
  });

  it("HK-13: SessionEnd keeps the value while a claim is still held", async () => {
    const f = setup();
    const { recorded } = await stoppedWithClaim(f);
    await hook(f, "session-end");
    expect(recovery(f)).toEqual(recorded);
  });

  it("HK-13: SessionEnd clears the value when the session holds no claim", async () => {
    const f = setup();
    const { taskId } = await stoppedWithClaim(f);
    release(f, taskId);
    await hook(f, "session-end");
    expect(recovery(f)).toBeNull();
  });

  it("HK-13: the SessionEnd worker clears the value once no claim is held", async () => {
    const f = setup();
    const { taskId, recorded } = await stoppedWithClaim(f);
    const ticket = { kind: "session-end" as const, sessionRef: SESSION, clientName: "claude-code", scope: "notes", cwd: f.dataDir, createdAt: new Date().toISOString() };
    applySessionEndTicket(f.db, f.nodeId, ticket);
    expect(recovery(f)).toEqual(recorded);
    release(f, taskId);
    applySessionEndTicket(f.db, f.nodeId, ticket);
    expect(recovery(f)).toBeNull();
  });

  it("HK-13: a new startup clears the value", async () => {
    const f = setup();
    await stoppedWithClaim(f);
    await hook(f, "session-start", { source: "startup" });
    expect(recovery(f)).toBeNull();
  });

  it.each(["resume", "compact"])("HK-13: SessionStart %s keeps the value", async (source) => {
    const f = setup();
    const { recorded } = await stoppedWithClaim(f);
    await hook(f, "session-start", { source });
    expect(recovery(f)).toEqual(recorded);
  });

  it("HK-13: PreCompact keeps the value", async () => {
    const f = setup();
    const { recorded } = await stoppedWithClaim(f);
    await hook(f, "pre-compact", { trigger: "auto" });
    expect(recovery(f)).toEqual(recorded);
  });

  it("HK-13: no prompt or reply text is stored", async () => {
    const f = setup();
    await hook(f, "session-start", { source: "startup" });
    claim(f, "Sample task");
    const text = { prompt: "private prompt words", last_assistant_message: "private reply words" };
    await hook(f, "stop", text);
    await hook(f, "pre-compact", text);
    await hook(f, "session-end", text);
    const rows = JSON.stringify(f.db.prepare("SELECT * FROM sessions").all());
    expect(rows).toContain("Sample task");
    expect(rows).not.toContain("private");
  });

  it("HK-13: a failure to record leaves the Stop decision unchanged", async () => {
    const f = setup();
    await hook(f, "session-start", { source: "startup" });
    f.db.exec("DROP TABLE leases");
    const result = await hook(f, "stop", { last_assistant_message: "Done. The task is complete." });
    expect(result?.block).toBeDefined();
    expect(recovery(f)).toBeNull();
  });

  it("HK-13: purging the task removes its title from the recovery value", async () => {
    const f = setup();
    const { taskId } = await stoppedWithClaim(f);
    purge(f, taskId);
    expect(recovery(f)).toBeNull();
  });

  it("HK-13: a recovery write that fails leaves the Stop decision and the session state unchanged", async () => {
    const f = setup();
    await hook(f, "session-start", { source: "startup" });
    claim(f, "Sample task");
    f.db.exec("CREATE TRIGGER refuse_recovery BEFORE UPDATE ON sessions WHEN NEW.recovery IS NOT NULL BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const result = await hook(f, "stop", { last_assistant_message: "Done. The task is complete." });
    expect(result?.block).toBeDefined();
    expect(recovery(f)).toBeNull();
    expect(f.db.prepare("SELECT state FROM sessions WHERE session_ref = ?").get(SESSION)).toEqual({ state: "idle" });
  });

  it("HK-13: a purge arriving between the claim lookup and the write cannot leave the title behind", async () => {
    const f = setup();
    await hook(f, "session-start", { source: "startup" });
    const taskId = claim(f, "Sample task");
    const other = openDatabase(f.db.name, { busyTimeoutMs: 1 });
    let purged = false;
    const tryPurge = (): void => {
      try {
        purge(f, taskId, other);
        purged = true;
      } catch (err) {
        expect((err as { code?: string }).code).toBe("SQLITE_BUSY");
      }
    };
    const fired = interleave(f, /FROM leases l /, "after", tryPurge);
    await hook(f, "stop");
    expect(fired()).toBe(true);
    if (!purged) tryPurge(); // held off by the hook's write lock: it goes through once the hook commits
    expect(purged).toBe(true);
    expect(recovery(f)).toBeNull();
    other.close();
  });

  it("HK-13: an event that keeps the value does not restore one a purge has just cleared", async () => {
    const f = setup();
    const { taskId } = await stoppedWithClaim(f);
    const other = openDatabase(f.db.name, { busyTimeoutMs: 1 });
    const fired = interleave(f, /INSERT INTO sessions/, "before", () => purge(f, taskId, other));
    await hook(f, "pre-compact", { trigger: "auto" });
    expect(fired()).toBe(true);
    expect(recovery(f)).toBeNull();
    other.close();
  });

  // With the clock frozen both hooks stamp the same last_seen_hlc, as two processes in one millisecond can.
  it.each([
    ["later", false],
    ["in the same millisecond", true],
  ])("HK-13: a Stop still running when a new startup arrives %s does not bring the value back", async (_when, frozen) => {
    const f = setup();
    await stoppedWithClaim(f);
    const stop = HOOK_HANDLERS.stop!;
    let resumeStop!: () => void;
    const paused = new Promise<void>((resolve) => (resumeStop = resolve));
    HOOK_HANDLERS.stop = async (ctx) => {
      await paused;
      return stop(ctx);
    };
    if (frozen) vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
    try {
      const stopping = hook(f, "stop", { last_assistant_message: "Done. The task is complete." });
      if (!frozen) await new Promise((resolve) => setTimeout(resolve, 5));
      await hook(f, "session-start", { source: "startup" });
      expect(recovery(f)).toBeNull();
      resumeStop();
      await stopping;
    } finally {
      vi.useRealTimers();
      HOOK_HANDLERS.stop = stop;
    }
    expect(recovery(f)).toBeNull();
    expect(f.db.prepare("SELECT state FROM sessions WHERE session_ref = ?").get(SESSION)).toEqual({ state: "active" });

    await hook(f, "stop"); // the new session's own Stop still records
    expect(recovery(f)).not.toBeNull();
  });
});

/** Every event `from` has, re-sent from the start; apply is idempotent. */
function pull(from: Fixture, to: Fixture): void {
  const vector: Record<string, number> = {};
  let more = true;
  while (more) {
    const res = servePull(from.db, "home", { node: to.nodeId, vector, limit: 500 });
    for (const event of res.events) applyEvent(to.db, event);
    Object.assign(vector, res.through);
    more = res.more;
  }
}

describe("HK-13 recovery intent under replication (Spec 7.3, 7.6.6)", () => {
  it("HK-13: purges in any delivery order, repeated or replayed by a rebuild, erase matching recovery and keep the rest (property)", async () => {
    const TASKS = ["Sample task one", "Sample task two", "Sample task three"];
    const node = fc.integer({ min: 0, max: 2 });
    const op = fc.oneof(
      fc.record({ kind: fc.constant("purge" as const), node, task: fc.integer({ min: 0, max: 2 }) }),
      fc.record({ kind: fc.constant("sync" as const), node, from: node }),
      fc.record({ kind: fc.constant("rebuild" as const), node }),
    );
    // Final delivery: every ordered pair twice, so all nodes see all purges whatever order comes first.
    const pairs = [0, 1, 2].flatMap((to) => [0, 1, 2].filter((from) => from !== to).map((from) => ({ to, from })));
    const delivery = fc.shuffledSubarray(pairs, { minLength: pairs.length });
    await fc.assert(
      fc.property(fc.array(op, { minLength: 1, maxLength: 8 }), delivery, delivery, (ops, first, second) => {
        const nodes = [setup(), setup(), setup()];
        const [a] = nodes as [Fixture, Fixture, Fixture];
        // One shared scope id: scopes are registered per node, events carry the id.
        for (const n of nodes) n.db.prepare("UPDATE scopes SET scope_id = ? WHERE name = 'notes'").run(a.scopeId);
        const ids = TASKS.map((title, i) => claim(a, title, `claude-code:t${i}`));
        for (const n of nodes) if (n !== a) pull(a, n);
        // Each node holds one session per task, plus one whose recovery names no replicated task.
        const values = [...ids.map((task_id, i) => ({ task_id, phase: TASKS[i] })), { task_id: "unrelated", phase: "Unrelated" }];
        for (const n of nodes) {
          for (const v of values) {
            n.db
              .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, recovery) VALUES (?, ?, ?, 'idle', '', '', ?)")
              .run(`claude-code:${v.task_id}`, n.clientId, a.scopeId, JSON.stringify({ ...v, last_request_summary: "" }));
          }
        }
        const remaining = (n: Fixture): string[] =>
          (n.db.prepare("SELECT json_extract(recovery, '$.task_id') AS id FROM sessions WHERE recovery IS NOT NULL").all() as { id: string }[]).map((r) => r.id).sort();

        const seen = nodes.map(() => new Set<string>()); // the purges each node has applied
        const sync = (from: number, to: number): void => {
          if (from === to) return;
          pull(nodes[from]!, nodes[to]!);
          for (const id of seen[from]!) seen[to]!.add(id);
        };
        const check = (i: number): void => {
          expect(remaining(nodes[i]!)).toEqual(values.map((v) => v.task_id).filter((id) => !seen[i]!.has(id)).sort());
        };
        for (const o of ops) {
          if (o.kind === "purge") {
            purge(nodes[o.node]!, ids[o.task]!);
            seen[o.node]!.add(ids[o.task]!);
          } else if (o.kind === "sync") sync(o.from, o.node);
          else rebuild(nodes[o.node]!.db);
          check(o.node);
        }
        for (const { from, to } of [...first, ...second]) {
          sync(from, to);
          check(to);
        }
        expect(new Set(seen.map((s) => [...s].sort().join())).size).toBe(1);
        nodes.forEach((n, i) => {
          rebuild(n.db);
          check(i);
          n.db.close();
        });
      }),
      { numRuns: 30 },
    );
  }, 60_000);

  it("HK-13: replaying a purge during a rebuild erases a recovery value that names the purged task", () => {
    const f = setup();
    const taskId = claim(f, "Sample task");
    purge(f, taskId);
    f.db
      .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, recovery) VALUES (?, ?, ?, 'idle', '', '', ?)")
      .run(SESSION, f.clientId, f.scopeId, JSON.stringify({ task_id: taskId, phase: "Sample task", last_request_summary: "" }));
    rebuild(f.db);
    expect(recovery(f)).toBeNull();
  });

  it("HK-13: a purge older than the one already applied still erases a matching recovery value", () => {
    const a = setup();
    const b = setup();
    b.db.prepare("UPDATE scopes SET scope_id = ? WHERE name = 'notes'").run(a.scopeId);
    const taskId = claim(a, "Sample task");
    pull(a, b);
    purge(a, taskId); // the older purge
    purge(b, taskId);
    b.db
      .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, recovery) VALUES (?, ?, ?, 'idle', '', '', ?)")
      .run(SESSION, b.clientId, a.scopeId, JSON.stringify({ task_id: taskId, phase: "Sample task", last_request_summary: "" }));
    pull(a, b);
    expect(recovery(b)).toBeNull();
  });
});
