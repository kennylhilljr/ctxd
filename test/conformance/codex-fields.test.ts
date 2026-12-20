import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import "../../src/hooks/handlers.js"; // registers HOOK_HANDLERS for dispatchWithDb
import { dispatchBudgetMs, dispatchWithDb, hookBudgetMs } from "../../src/cli/hook.js";
import { CLAUDE_CODE_ADAPTER, CODEX_ADAPTER } from "../../src/hooks/adapters.js";
import { upsertSession } from "../../src/hooks/sessions.js";

/**
 * Codex hook inputs against a bound scope (Spec v11 section 16 items 1 and 9; LLD Hooks v3 9.1,
 * 9.3 and 9.7). The unbound conformance fixtures print the same notice whether or not ctxd reads
 * `source` and `stop_hook_active`, so the Codex SessionStart `compact` and Stop loop-guard cases
 * are exercised here, where the micro brief and the Stop block differ.
 */

const CWD = "/scratch/sample-app";
const SCOPE_MAP = { [CWD]: "sample-app" };

interface Fixture {
  db: Database.Database;
  nodeId: string;
  clientId: string;
  dataDir: string;
}

function now(): string {
  return new Date().toISOString();
}

function setup(): Fixture {
  const dataDir = mkdtempSync(join(tmpdir(), "ctxd-codex-fields-"));
  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  const scopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(scopeId, now());
  const clientId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'codex', 'openai', ?, ?, ?)").run(
    clientId,
    nodeId,
    newId(),
    now(),
  );
  db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(
    clientId,
    scopeId,
    new Date(Date.now() + 86_400_000).toISOString(),
  );
  const clock = new HlcClock(nodeId);
  writeEntry({ db, clock, nodeId, clientId }, { scope: "sample-app", kind: "status", title: "Status", body: "On track.", request_id: newId() } as never);
  // A convention written by the human is active at once (an agent's would be proposed), so the
  // normal brief's "Active conventions:" section, absent from the micro brief, tells the two apart.
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(
    humanId,
    nodeId,
    newId(),
    now(),
  );
  const human: WriteContext = { db, clock, nodeId, clientId: humanId };
  writeEntry(human, { scope: "sample-app", kind: "convention", title: "Convention", body: "Always do X.", request_id: newId() } as never);
  return { db, nodeId, clientId, dataDir };
}

function dispatch(f: Fixture, event: "session-start" | "stop", input: Record<string, unknown>) {
  return dispatchWithDb(f.db, event, CODEX_ADAPTER, "codex", undefined, CWD, input, SCOPE_MAP, f.dataDir, undefined);
}

describe("Codex adapter fields (Spec v11 section 16 items 1 and 9)", () => {
  it("maps source and stop_hook_active and carries the confirmed Codex limits", () => {
    expect(CODEX_ADAPTER.fields.source).toBe("source");
    expect(CODEX_ADAPTER.fields.stopHookActive).toBe("stop_hook_active");
    expect(CODEX_ADAPTER.fields.trigger).toBe("trigger");
    expect(CODEX_ADAPTER.limits.defaultTimeoutMs).toBe(600_000);
    expect(CODEX_ADAPTER.limits.sessionEndBudgetMs).toBe(3000);
    expect(CODEX_ADAPTER.limits.asyncSupported).toBe(false);
  });

  it("budgets each Codex hook against ctxd's installed 3 s timeout, not Codex's 600 s default (LLD Hooks 9.1)", () => {
    expect(CODEX_ADAPTER.limits.installedTimeoutMs).toBe(3000);
    for (const event of ["pre-compact", "pre-tool-use", "post-tool-use", "session-end", "user-prompt-submit", "subagent-start"] as const) {
      expect(hookBudgetMs(event, CODEX_ADAPTER)).toBe(2400);
    }
    expect(hookBudgetMs("session-start", CODEX_ADAPTER)).toBe(1000);
    expect(hookBudgetMs("stop", CODEX_ADAPTER)).toBe(1000);
    // Claude Code is unchanged: 80% of its 600 s default.
    expect(hookBudgetMs("pre-compact", CLAUDE_CODE_ADAPTER)).toBe(480_000);
  });

  it("time spent before dispatch (config, stdin) comes out of the Codex budget, so the whole hook stays under 3 s", () => {
    expect(dispatchBudgetMs("pre-compact", CODEX_ADAPTER, 0)).toBe(2400);
    expect(dispatchBudgetMs("pre-compact", CODEX_ADAPTER, 1000)).toBe(1400);
    expect(dispatchBudgetMs("session-start", CODEX_ADAPTER, 1000)).toBe(1000);
    expect(dispatchBudgetMs("session-start", CODEX_ADAPTER, 1900)).toBe(500);
    expect(dispatchBudgetMs("stop", CODEX_ADAPTER, 3000)).toBe(0);
    expect(dispatchBudgetMs("session-start", CLAUDE_CODE_ADAPTER, 1000)).toBe(1000);
  });

  it("control: SessionStart startup prints the full brief", async () => {
    const f = setup();
    const result = await dispatch(f, "session-start", { session_id: "cx-bound-startup", cwd: CWD, source: "startup" });
    expect(result?.text).toContain("Active conventions:");
  });

  it("SessionStart compact prints the micro brief and keeps the recovery intent", async () => {
    const f = setup();
    const sessionRef = "codex:cx-bound-compact";
    upsertSession(f.db, {
      sessionRef,
      clientId: f.clientId,
      scopeId: null,
      event: "pre-compact",
      nodeId: f.nodeId,
      recovery: { phase: "editing", last_request_summary: "fix the bug" } as never,
    });
    const result = await dispatch(f, "session-start", { session_id: "cx-bound-compact", cwd: CWD, source: "compact" });
    expect(result?.text).toContain("On track.");
    expect(result?.text).not.toContain("Active conventions:");
    const row = f.db.prepare("SELECT recovery FROM sessions WHERE session_ref = ?").get(sessionRef) as { recovery: string | null };
    expect(row.recovery).not.toBeNull();
  });

  it("control: Stop with stop_hook_active false blocks with a handoff nudge", async () => {
    const f = setup();
    const result = await dispatch(f, "stop", {
      session_id: "cx-bound-stop-1",
      cwd: CWD,
      last_assistant_message: "Implemented it; done.",
      stop_hook_active: false,
    });
    expect(result?.block?.reason).toContain("context_handoff");
  });

  it("Stop with stop_hook_active true is let through by the loop guard", async () => {
    const f = setup();
    const result = await dispatch(f, "stop", {
      session_id: "cx-bound-stop-2",
      cwd: CWD,
      last_assistant_message: "Implemented it; done.",
      stop_hook_active: true,
    });
    expect(result).toBeUndefined();
  });
});
