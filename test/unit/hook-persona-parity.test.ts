import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { dispatchWithDb, HOOK_HANDLERS, type HookContext } from "../../src/cli/hook.js";
import { launcherScope, launcherToken } from "../../src/cli/mcp.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";
import { sessionEndHandler, ticketPools, type SessionEndTicket } from "../../src/hooks/writeMoments.js";
import { readStateFile } from "../../src/hooks/stateFile.js";
import { sessionPersonaPath, sweptSessionPools } from "../../src/hooks/sessionPersona.js";

/**
 * Issue 286, HK-23: hooks and the `ctxd mcp` launcher resolve the same persona for a session
 * (LLD MCP server 8.4 steps 1, 3 and 4). Before the fix, hooks took the pools of the client's
 * newest unrevoked persona token, so with two personas issued, or a chosen persona with no token,
 * a session's brief and hook writes ran under different pools from its MCP tools.
 */

const KEYCHAIN = Symbol.for("ctxd.testKeychainExec");
const now = (): string => new Date().toISOString();

interface Fixture {
  db: Database.Database;
  root: string;
  configPath: string;
  dataDir: string;
  clientId: string;
  dirs: { app: string; b: string; notes: string; unbound: string };
  scopeMap: Record<string, string>;
  keychain: Map<string, string>;
}

let f: Fixture;
let captured: HookContext | undefined;
const savedHandler = HOOK_HANDLERS["pre-compact"];
const savedStart = HOOK_HANDLERS["session-start"];

function issue(db: Database.Database, clientId: string, nodeId: string, pools: string[], createdAt: string, keychain: Map<string, string>): void {
  db.prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, ?, ?, ?)").run(
    newId(),
    clientId,
    JSON.stringify(pools),
    nodeId,
    createdAt,
  );
  keychain.set(`claude-code/${pools.join(",")}`, `secret-${pools.join("+")}`);
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "ctxd-persona-parity-"));
  const db = openDatabase(join(root, "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  const clientId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'claude-code', 'anthropic', ?, ?, ?)").run(
    clientId,
    nodeId,
    newId(),
    now(),
  );
  const scope = (name: string): string => {
    const id = newId();
    db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(id, name, now());
    return id;
  };
  const app = scope("sample-app");
  const b = scope("project-b");
  const notes = scope("notes");
  for (const pool of ["pool-dev", "pool-ops"]) {
    db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES (?, ?, ?)").run(pool, pool, now());
    db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES (?, ?)").run(pool, `client:${clientId}`);
  }
  const grant = (pool: string, scopeId: string): void => {
    db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(pool, scopeId);
  };
  grant("pool-ops", app); // sample-app: one pool
  grant("pool-dev", b); // project-b: one pool
  grant("pool-dev", notes); // notes: two pools, ambiguous without a preference
  grant("pool-ops", notes);

  const keychain = new Map<string, string>();
  // pool-ops issued first, pool-dev later: the newest token, which the old hook rule always took.
  issue(db, clientId, nodeId, ["pool-ops"], "2026-01-01T00:00:00.000Z", keychain);
  issue(db, clientId, nodeId, ["pool-dev"], "2026-02-01T00:00:00.000Z", keychain);
  (globalThis as Record<symbol, unknown>)[KEYCHAIN] = (args: readonly string[]) => {
    const account = args[args.indexOf("-a") + 1] ?? "";
    const secret = keychain.get(account);
    if (args[0] !== "find-generic-password" || secret === undefined) throw new Error("not found");
    return `${secret}\n`;
  };

  const configPath = join(root, "config.toml");
  mkdirSync(join(root, "tokens"));
  writeFileSync(join(root, "tokens", "claude-code.token"), "me-only-token\n");
  const dirs = { app: join(root, "app"), b: join(root, "b"), notes: join(root, "notes"), unbound: join(root, "unbound") };
  for (const d of Object.values(dirs)) mkdirSync(d);
  const scopeMap = { [dirs.app]: "sample-app", [dirs.b]: "project-b", [dirs.notes]: "notes" };
  f = { db, root, configPath, dataDir: root, clientId, dirs, scopeMap, keychain };

  captured = undefined;
  const capture = (ctx: HookContext): undefined => {
    captured = ctx;
    return undefined;
  };
  HOOK_HANDLERS["pre-compact"] = capture;
  HOOK_HANDLERS["session-start"] = capture;
});

afterEach(() => {
  HOOK_HANDLERS["pre-compact"] = savedHandler;
  HOOK_HANDLERS["session-start"] = savedStart;
  delete (globalThis as Record<symbol, unknown>)[KEYCHAIN];
  f.db.close();
  rmSync(f.root, { recursive: true, force: true });
});

/** The pools a hook in `cwd` runs under, via the real dispatch path. */
async function hookPools(cwd: string, env: NodeJS.ProcessEnv = {}, scopeArg?: string, event: "pre-compact" | "session-start" = "pre-compact", sessionId: string = newId(), bypass: string[] = []): Promise<readonly string[] | undefined> {
  await dispatchWithDb(
    f.db,
    event,
    CLAUDE_CODE_ADAPTER,
    "claude-code",
    scopeArg,
    cwd,
    { session_id: sessionId, cwd },
    f.scopeMap,
    f.dataDir,
    bypass.length ? ({ hooks: { bypass_patterns: bypass } } as never) : undefined,
    new Map(),
    f.configPath,
    env,
  );
  return captured?.assumedPools;
}

/** The launcher's pools and token for a session started in `cwd`, via its real scope and token steps. */
function launcher(cwd: string, env: NodeJS.ProcessEnv = {}, scopeArg?: string, bypass: string[] = []): { token: string; assumedPools: string[]; notices: string[] } {
  const scope = launcherScope(f.db, scopeArg, f.scopeMap, bypass, env, cwd);
  return launcherToken(f.db, f.configPath, { id: f.clientId, name: "claude-code" }, { ctxdPool: env.CTXD_POOL, scope });
}

describe("issue 286, HK-23: hooks resolve the persona the ctxd mcp launcher resolves", () => {
  it("with two personas issued, uses the scope's persona, not the newest token", async () => {
    expect(await hookPools(f.dirs.app)).toEqual(["pool-ops"]);
    expect(launcher(f.dirs.app)).toMatchObject({ assumedPools: ["pool-ops"], token: "secret-pool-ops" });
  });

  it("honors CTXD_POOL in both", async () => {
    expect(await hookPools(f.dirs.app, { CTXD_POOL: "pool-dev" })).toEqual(["pool-dev"]);
    expect(launcher(f.dirs.app, { CTXD_POOL: "pool-dev" })).toMatchObject({ assumedPools: ["pool-dev"], token: "secret-pool-dev" });
  });

  it("an unknown CTXD_POOL is _me-only in both", async () => {
    expect(await hookPools(f.dirs.app, { CTXD_POOL: "no-such-pool" })).toEqual([]);
    expect(launcher(f.dirs.app, { CTXD_POOL: "no-such-pool" })).toMatchObject({ assumedPools: [], token: "me-only-token" });
  });

  it("an explicit --scope picks the persona in both", async () => {
    expect(await hookPools(f.dirs.unbound, {}, "sample-app")).toEqual(["pool-ops"]);
    expect(launcher(f.dirs.unbound, {}, "sample-app").assumedPools).toEqual(["pool-ops"]);
  });

  it("a scope granted by two pools is _me-only without a preference, and the preferred pool with one", async () => {
    expect(await hookPools(f.dirs.notes)).toEqual([]);
    expect(launcher(f.dirs.notes)).toMatchObject({ assumedPools: [], token: "me-only-token" });

    const notesId = (f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'notes'").get() as { scope_id: string }).scope_id;
    f.db.prepare("INSERT INTO persona_prefs (client_id, scope_id, pool_id) VALUES (?, ?, 'pool-dev')").run(f.clientId, notesId);
    expect(await hookPools(f.dirs.notes)).toEqual(["pool-dev"]);
    expect(launcher(f.dirs.notes)).toMatchObject({ assumedPools: ["pool-dev"], token: "secret-pool-dev" });
  });

  it("counts pool membership by tag, as access checks do (#268)", async () => {
    f.db.prepare("DELETE FROM pool_members WHERE pool_id = 'pool-ops'").run();
    f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-ops', 'tag:ops')").run();
    expect(await hookPools(f.dirs.app)).toEqual([]); // not a member at all yet
    f.db.prepare("UPDATE clients SET tags = ? WHERE client_id = ?").run(JSON.stringify(["ops"]), f.clientId);
    expect(await hookPools(f.dirs.app)).toEqual(["pool-ops"]);
    expect(launcher(f.dirs.app)).toMatchObject({ assumedPools: ["pool-ops"], token: "secret-pool-ops" });
  });

  it("a directory bound to no scope is _me-only in both, even with personas issued", async () => {
    expect(await hookPools(f.dirs.unbound)).toEqual([]);
    expect(launcher(f.dirs.unbound)).toMatchObject({ assumedPools: [], token: "me-only-token" });
  });

  it("a chosen persona with no issued token falls back to _me-only in both, not to another persona", async () => {
    f.db.prepare("UPDATE persona_tokens SET revoked_at = ? WHERE pools = '[\"pool-ops\"]'").run(now());
    expect(await hookPools(f.dirs.app)).toEqual([]);
    const l = launcher(f.dirs.app);
    expect(l).toMatchObject({ assumedPools: [], token: "me-only-token" });
    expect(l.notices.join("\n")).toContain("No persona token issued for [pool-ops]");
  });

  it("uses CLAUDE_PROJECT_DIR, as the launcher does, when the hook's cwd is elsewhere", async () => {
    const env = { CLAUDE_PROJECT_DIR: f.dirs.app };
    expect(await hookPools(f.dirs.b, env)).toEqual(["pool-ops"]);
    expect(captured?.scope).toBe("project-b"); // the hook's own scope still follows its cwd
    expect(launcher(f.dirs.b, env).assumedPools).toEqual(["pool-ops"]);
  });

  it("the launcher falls back to the _me-only token with a notice when the Keychain secret is missing", () => {
    f.keychain.delete("claude-code/pool-ops");
    const l = launcher(f.dirs.app);
    expect(l).toMatchObject({ assumedPools: [], token: "me-only-token" });
    expect(l.notices.join("\n")).toContain("No Keychain secret for persona [pool-ops]");
  });
});

describe("issue 286: a SessionEnd ticket carries the session's pools to the worker", () => {
  it("writes the hook's resolved pools into the ticket", async () => {
    mkdirSync(join(f.dataDir, "sessions"));
    let ticketPath = "";
    HOOK_HANDLERS["pre-compact"] = (ctx) => sessionEndHandler(ctx, (path) => (ticketPath = path));
    await hookPools(f.dirs.app, { CTXD_POOL: "pool-dev" });
    expect(readStateFile<SessionEndTicket>(ticketPath)?.assumedPools).toEqual(["pool-dev"]);
  });

  it("honors a ticket's pools only while they are an issued persona of the client", () => {
    expect(ticketPools(f.db, f.clientId, ["pool-dev"])).toEqual(["pool-dev"]);
    expect(ticketPools(f.db, f.clientId, ["pool-dev", "pool-ops"])).toEqual([]); // no combined token issued
    expect(ticketPools(f.db, f.clientId, "pool-dev")).toEqual([]);
    expect(ticketPools(f.db, f.clientId, undefined)).toBeUndefined(); // a ticket from before issue 286
    f.db.prepare("UPDATE persona_tokens SET revoked_at = ? WHERE pools = '[\"pool-dev\"]'").run(now());
    expect(ticketPools(f.db, f.clientId, ["pool-dev"])).toEqual([]);
  });
});

describe("issue 286: the crash sweep uses the pools the session's SessionStart recorded", () => {
  it("records the SessionStart persona and honors it only while still issued", async () => {
    const sessionId = newId();
    const ref = `claude-code:${sessionId}`;
    await hookPools(f.dirs.app, { CTXD_POOL: "pool-dev" }, undefined, "session-start", sessionId);
    expect(readStateFile<{ assumedPools: string[] }>(sessionPersonaPath(f.dataDir, ref))?.assumedPools).toEqual(["pool-dev"]);
    expect(sweptSessionPools(f.db, f.dataDir, ref, f.clientId)).toEqual(["pool-dev"]);
    f.db.prepare("UPDATE persona_tokens SET revoked_at = ? WHERE pools = '[\"pool-dev\"]'").run(now());
    expect(sweptSessionPools(f.db, f.dataDir, ref, f.clientId)).toEqual([]);
  });

  it("is _me-only for a session with nothing recorded, not the scope's persona", () => {
    expect(sweptSessionPools(f.db, f.dataDir, `claude-code:${newId()}`, f.clientId)).toEqual([]);
    expect(sweptSessionPools(f.db, undefined, `claude-code:${newId()}`, f.clientId)).toEqual([]);
  });
});

describe("issue 286: the launcher takes no pool persona from a bypassed directory (8.4 step 2)", () => {
  it("resolves no scope there, by pattern or CTXD_BYPASS, but still honors an explicit --scope", () => {
    expect(launcher(f.dirs.app, {}, undefined, [`${f.dirs.app}/**`])).toMatchObject({ assumedPools: [], token: "me-only-token" });
    expect(launcher(f.dirs.app, { CTXD_BYPASS: "1" })).toMatchObject({ assumedPools: [], token: "me-only-token" });
    expect(launcher(f.dirs.app, {}, "sample-app", [`${f.dirs.app}/**`]).assumedPools).toEqual(["pool-ops"]);
  });

  it("hooks match: a bypassed CLAUDE_PROJECT_DIR gives no pool persona even when the hook's cwd is elsewhere", async () => {
    const env = { CLAUDE_PROJECT_DIR: f.dirs.app };
    const bypass = [`${f.dirs.app}/**`];
    expect(await hookPools(f.dirs.b, env, undefined, "pre-compact", newId(), bypass)).toEqual([]);
    expect(launcher(f.dirs.b, env, undefined, bypass).assumedPools).toEqual([]);
  });
});
