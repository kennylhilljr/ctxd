import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli/client.js";
import { resolveHumanWriteContext } from "../../src/cli/common.js";
import { addScope } from "../../src/cli/scope.js";
import { accessLevel } from "../../src/access/level.js";
import { deterministicId, newId } from "../../src/core/ids.js";
import { SYSTEM_SCOPE_ID } from "../../src/core/kinds.js";
import { resolveBearerAuth } from "../../src/server/auth.js";
import { appendAclEvent } from "../../src/store/acl.js";
import { openDatabase } from "../../src/store/db.js";
import { loadAccessSnapshot, loadClient, loadScopeByName } from "../../src/store/snapshot.js";

const HOLD = "_hold.cursor-laptop";

let dir: string;
let db: Database.Database;
let output: string[];

beforeEach(() => {
  output = [];
  const record = (...args: unknown[]): void => void output.push(args.join(" "));
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);

  dir = mkdtempSync(join(tmpdir(), "ctxd-client-add-"));
  db = openDatabase(join(dir, "ctxd.db"), { create: true });
  const nodeId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(newId(), nodeId, newId(), at);
  const scope = db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, ?, ?, 'all', ?, ?)");
  scope.run(newId(), "_me", "me", "any", at);
  scope.run(SYSTEM_SCOPE_ID, SYSTEM_SCOPE_ID, "system", "local-only", at);
  const ctx = resolveHumanWriteContext(db);
  for (const name of ["sample-app", "notes", "project-b"]) addScope(ctx, name, "all", "any");
  appendAclEvent(ctx, deterministicId("scope", HOLD), { action: "scope_create", name: HOLD, kind: "hold", owner: newId(), replication: "home", vendor_policy: "any" });
  output.length = 0;
});

afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

const tokenPath = (name: string): string => join(dir, "tokens", `${name}.token`);

function add(name: string, ...options: string[]): number {
  return run(["add", name, "--vendor", "openai", ...options, "--data-dir", dir, "--config", join(dir, "config.toml")]);
}

/** The level the server would give the holder of the client's token file. */
function levelOf(name: string, scopeName: string): string {
  const auth = resolveBearerAuth(db, readFileSync(tokenPath(name), "utf8"))!;
  const scope = loadScopeByName(db, scopeName)!;
  return accessLevel(loadClient(db, auth.clientId)!, scope, loadAccessSnapshot(db), Date.now(), auth.assumedPools);
}

const eventCount = (): number => (db.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n;

/** Runs an `add` that must be refused, and checks that it left nothing behind. */
function expectRefused(message: string, ...options: string[]): void {
  const before = eventCount();
  output.length = 0;
  expect(add("codex-laptop", ...options)).toBe(1);
  expect(output.join("\n")).toContain(message);
  expect(db.prepare("SELECT 1 FROM clients WHERE name = 'codex-laptop'").get()).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM client_grants").get()).toBeUndefined();
  expect(eventCount()).toBe(before);
  expect(existsSync(tokenPath("codex-laptop"))).toBe(false);
}

describe("ctxd client add --scopes --access (FR-33)", () => {
  it.each(["read", "propose", "write"])("FR-33: grants %s on the listed scopes only, through acl events", (access) => {
    expect(add("codex-laptop", "--scopes", "sample-app, notes,notes", "--access", access)).toBe(0);
    expect(levelOf("codex-laptop", "sample-app")).toBe(access);
    expect(levelOf("codex-laptop", "notes")).toBe(access);
    expect(levelOf("codex-laptop", "project-b")).toBe("none");

    const { client_id } = db.prepare("SELECT client_id FROM clients WHERE name = 'codex-laptop'").get() as { client_id: string };
    const human = resolveHumanWriteContext(db).clientId;
    const events = db.prepare("SELECT op, client_id, payload FROM events WHERE entry_id = ?").all(client_id) as { op: string; client_id: string; payload: string }[];
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(e).toMatchObject({ op: "acl", client_id: human });
      expect(JSON.parse(e.payload)).toMatchObject({ action: "client_grant", level: access, granted_by: human });
    }

    const token = readFileSync(tokenPath("codex-laptop"), "utf8");
    expect(output.join("\n")).toContain(tokenPath("codex-laptop"));
    expect(output.join("\n")).not.toContain(token);
    expect(JSON.stringify(events)).not.toContain(token);
  });

  it("FR-33: an unknown scope creates nothing, even after a valid one", () => {
    expectRefused('"no-such-scope"', "--scopes", "sample-app,no-such-scope", "--access", "read");
  });

  it("FR-33: refuses the reserved system scope and another client's holding scope", () => {
    expectRefused(SYSTEM_SCOPE_ID, "--scopes", `sample-app,${SYSTEM_SCOPE_ID}`, "--access", "read");
    expectRefused(HOLD, "--scopes", `sample-app,${HOLD}`, "--access", "read");
  });

  it("FR-33: --scopes and --access are refused without each other", () => {
    expectRefused("must be given together", "--scopes", "sample-app");
    expectRefused("must be given together", "--access", "read");
  });

  it("FR-33: refuses an unknown access level and an empty scope name", () => {
    expectRefused("--access must be one of", "--scopes", "sample-app", "--access", "none");
    expectRefused("empty scope name", "--scopes", "", "--access", "read");
    expectRefused("empty scope name", "--scopes", "sample-app,,notes", "--access", "read");
  });

  it("FR-33: refuses to limit a human client, which always has full access", () => {
    expectRefused("human", "--vendor", "human", "--scopes", "sample-app", "--access", "read");
  });

  it("FR-33: with neither option the client gets no grant", () => {
    const before = eventCount();
    expect(add("codex-laptop")).toBe(0);
    expect(eventCount()).toBe(before);
    expect(db.prepare("SELECT 1 FROM client_grants").get()).toBeUndefined();
    for (const scope of ["sample-app", "notes", "project-b", HOLD]) expect(levelOf("codex-laptop", scope)).toBe("none");
    expect(levelOf("codex-laptop", "_me")).toBe("propose");
  });

  it("FR-33: a token file that cannot be written leaves no client and no grant", () => {
    writeFileSync(join(dir, "tokens"), "not a directory");
    const before = eventCount();
    expect(() => add("codex-laptop", "--scopes", "sample-app", "--access", "read")).toThrow(/EEXIST|ENOTDIR/);
    expect(db.prepare("SELECT 1 FROM clients WHERE name = 'codex-laptop'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM client_grants").get()).toBeUndefined();
    expect(eventCount()).toBe(before);
  });

  it("FR-33: revoke and tag refuse the grant options instead of ignoring them", () => {
    expect(add("codex-laptop")).toBe(0);
    expect(run(["tag", "codex-laptop", "ci", "--scopes", "notes", "--access", "read", "--data-dir", dir, "--config", join(dir, "config.toml")])).toBe(1);
    expect(db.prepare("SELECT tags FROM clients WHERE name = 'codex-laptop'").get()).toEqual({ tags: "[]" });
  });
});
