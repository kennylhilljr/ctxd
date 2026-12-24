import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { handleClaim } from "../../src/store/claim.js";
import { purgeEntry } from "../../src/store/purge.js";
import { dispatchWithDb, type HookResult } from "../../src/cli/hook.js";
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
    const humanId = newId();
    f.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, f.nodeId, newId(), new Date().toISOString());
    purgeEntry({ db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: humanId }, taskId, "test purge");
    expect(recovery(f)).toBeNull();
  });
});
