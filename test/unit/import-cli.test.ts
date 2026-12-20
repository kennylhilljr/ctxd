import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInit } from "../../src/cli/init.js";
import { run as runScope } from "../../src/cli/scope.js";
import { run as runImport } from "../../src/cli/import.js";
import { resolveHumanWriteContext } from "../../src/cli/common.js";
import { ensureImportClient } from "../../src/skills/importSkills.js";
import { appendAclEvent } from "../../src/store/acl.js";
import { openDatabase } from "../../src/store/db.js";

// `ctxd import` end to end against a fresh data dir (issue #208): the import client's propose
// grant is a temporary client_grant (Spec 10.5), so it carries a bounded expiry.

interface Sandbox { configPath: string; dataDir: string; notesDir: string }

function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "ctxd-import-cli-"));
  const configPath = join(root, "config.toml");
  const dataDir = join(root, "data");
  expect(runInit({ configPath, dataDir, name: "air", role: "home" })).toBe(0);
  expect(runScope(["add", "sample-app", "--data-dir", dataDir, "--config", configPath])).toBe(0);
  const notesDir = join(root, "notes");
  mkdirSync(notesDir);
  writeFileSync(join(notesDir, "alpha.md"), "# Alpha\n\nFirst note.\n");
  writeFileSync(join(notesDir, "beta.md"), "# Beta\n\nSecond note.\n");
  return { configPath, dataDir, notesDir };
}

function importArgs(s: Sandbox, ...extra: string[]): string[] {
  return [s.notesDir, "--scope", "sample-app", "--data-dir", s.dataDir, "--config", s.configPath, ...extra];
}

function inspect<T>(s: Sandbox, fn: (db: ReturnType<typeof openDatabase>, scopeId: string) => T): T {
  const db = openDatabase(join(s.dataDir, "ctxd.db"));
  try {
    const { scope_id } = db.prepare("SELECT scope_id FROM scopes WHERE name = 'sample-app'").get() as { scope_id: string };
    return fn(db, scope_id);
  } finally { db.close(); }
}

function grants(s: Sandbox): { level: string; expires_at: string }[] {
  return inspect(s, (db, scopeId) => db.prepare("SELECT level, expires_at FROM client_grants WHERE scope_id = ?").all(scopeId) as { level: string; expires_at: string }[]);
}

describe("ctxd import CLI (issue #208)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("imports into a fresh scope with a bounded propose grant", () => {
    const s = sandbox();
    expect(runImport(importArgs(s))).toBe(0);
    const rows = inspect(s, (db, scopeId) => db.prepare("SELECT title, status FROM entries WHERE scope_id = ? ORDER BY title").all(scopeId));
    expect(rows).toEqual([{ title: "Alpha", status: "proposed" }, { title: "Beta", status: "proposed" }]);
    const g = grants(s);
    expect(g).toHaveLength(1);
    expect(g[0]!.level).toBe("propose");
    const expires = Date.parse(g[0]!.expires_at);
    expect(expires).toBeGreaterThan(Date.now());
    expect(expires).toBeLessThanOrEqual(Date.now() + 2 * 3_600_000);
  });

  it("re-grants after the previous import grant expired", () => {
    const s = sandbox();
    expect(runImport(importArgs(s))).toBe(0);
    // Expire the grant through an acl event, as the event log is the source of truth (ADR 0002).
    inspect(s, (db, scopeId) => {
      const { client_id } = db.prepare("SELECT client_id FROM clients WHERE name = 'import'").get() as { client_id: string };
      const human = resolveHumanWriteContext(db);
      appendAclEvent(human, client_id, { action: "client_grant", scope_id: scopeId, level: "propose", expires_at: new Date(Date.now() - 3_600_000).toISOString(), granted_by: human.clientId });
    });
    expect(Date.parse(grants(s)[0]!.expires_at)).toBeLessThan(Date.now());
    writeFileSync(join(s.notesDir, "gamma.md"), "# Gamma\n\nThird note.\n");
    expect(runImport(importArgs(s))).toBe(0);
    const gamma = inspect(s, (db, scopeId) => db.prepare("SELECT status FROM entries WHERE scope_id = ? AND title = 'Gamma'").get(scopeId));
    expect(gamma).toEqual({ status: "proposed" });
    expect(Date.parse(grants(s)[0]!.expires_at)).toBeGreaterThan(Date.now());
  });

  it("refreshes a propose grant with less than an hour left", () => {
    const s = sandbox();
    expect(runImport(importArgs(s))).toBe(0);
    inspect(s, (db, scopeId) => {
      const { client_id } = db.prepare("SELECT client_id FROM clients WHERE name = 'import'").get() as { client_id: string };
      const human = resolveHumanWriteContext(db);
      appendAclEvent(human, client_id, { action: "client_grant", scope_id: scopeId, level: "propose", expires_at: new Date(Date.now() + 600_000).toISOString(), granted_by: human.clientId });
    });
    expect(runImport(importArgs(s))).toBe(0);
    expect(Date.parse(grants(s)[0]!.expires_at)).toBeGreaterThan(Date.now() + 3_000_000);
  });

  it("keeps a human write grant that has more than a minute left", () => {
    const s = sandbox();
    const expires = new Date(Date.now() + 600_000).toISOString();
    inspect(s, (db, scopeId) => {
      const { node_id } = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string };
      const human = resolveHumanWriteContext(db);
      appendAclEvent(human, ensureImportClient(db, node_id), { action: "client_grant", scope_id: scopeId, level: "write", expires_at: expires, granted_by: human.clientId });
    });
    expect(runImport(importArgs(s))).toBe(0);
    expect(grants(s)).toEqual([{ level: "write", expires_at: expires }]);
  });

  it("upgrades an unexpired read grant to propose", () => {
    const s = sandbox();
    inspect(s, (db, scopeId) => {
      const { node_id } = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string };
      const human = resolveHumanWriteContext(db);
      appendAclEvent(human, ensureImportClient(db, node_id), { action: "client_grant", scope_id: scopeId, level: "read", expires_at: new Date(Date.now() + 3_600_000).toISOString(), granted_by: human.clientId });
    });
    expect(runImport(importArgs(s))).toBe(0);
    expect(grants(s)[0]!.level).toBe("propose");
    const statuses = inspect(s, (db, scopeId) => db.prepare("SELECT status FROM entries WHERE scope_id = ?").all(scopeId));
    expect(statuses).toEqual([{ status: "proposed" }, { status: "proposed" }]);
  });

  it("writes no import client or grant when sanitizer warnings need --yes", () => {
    const s = sandbox();
    writeFileSync(join(s.notesDir, "delta.md"), "# Delta\n\nHidden\u200b marker.\n");
    expect(runImport(importArgs(s))).toBe(1);
    expect(grants(s)).toHaveLength(0);
    expect(inspect(s, (db) => db.prepare("SELECT 1 FROM clients WHERE name = 'import'").get())).toBeUndefined();
    expect(runImport(importArgs(s, "--yes"))).toBe(0);
    expect(grants(s)).toHaveLength(1);
  });

  it("--dry-run writes no grant", () => {
    const s = sandbox();
    expect(runImport(importArgs(s, "--dry-run"))).toBe(0);
    expect(grants(s)).toHaveLength(0);
  });
});
