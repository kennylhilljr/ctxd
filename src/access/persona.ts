import type Database from "better-sqlite3";
import { poolsOf } from "./level.js";
import { loadAccessSnapshot, loadClient } from "../store/snapshot.js";
import { isBypassed, resolveScope } from "../hooks/scope.js";

/** Step 1: the session's directory, `CLAUDE_PROJECT_DIR` when the client sets it, else the working directory. */
export function sessionDir(env: NodeJS.ProcessEnv, cwd: string): string {
  return env.CLAUDE_PROJECT_DIR || cwd;
}

/**
 * The scope that picks the persona in step 3, for the launcher and the hooks alike: an explicit
 * `--scope`, else none for a bypassed session directory (step 2), else the scope of the session
 * directory (section 3). `resolvedForCwd` lets a hook reuse the scope it already resolved for `cwd`.
 */
export function personaScope(
  db: Database.Database,
  opts: { scopeArg?: string; cwd: string; scopeMap: Record<string, string>; bypassPatterns: readonly string[]; env: NodeJS.ProcessEnv; resolvedForCwd?: string | null },
): string | null {
  if (opts.scopeArg) return opts.scopeArg;
  const dir = sessionDir(opts.env, opts.cwd);
  if (isBypassed(dir, opts.bypassPatterns, opts.env)) return null;
  if (dir === opts.cwd && opts.resolvedForCwd !== undefined) return opts.resolvedForCwd;
  return resolveScope(db, dir, opts.scopeMap).scope;
}

/**
 * Session persona resolution shared by the `ctxd mcp` launcher and the hook CLI (LLD MCP server
 * 8.4 steps 3 and 4, PRD-hooks HK-23), so a session's brief, its hook writes and its MCP tools run
 * under the same pools (issue 286). Before this, hooks took the pools of the client's newest
 * unrevoked persona token, which differed from the launcher's choice whenever a client had more
 * than one persona or the chosen one had no token.
 */

/** What decides a session's persona: `CTXD_POOL` (pool names, comma separated) and the session's resolved scope name. */
export interface PersonaInputs {
  ctxdPool?: string;
  scope?: string | null;
}

export interface PersonaChoice {
  /** Sorted, distinct pool ids; `[]` is the `_me`-only persona. */
  poolIds: string[];
  /** Why the session fell back to `_me`-only, when it did for a reason the user can fix. */
  notice?: string;
}

/** Step 3: choose the persona from `CTXD_POOL`, else from the pools granting the scope (one pool, or the client's preference among several). */
export function selectPersona(db: Database.Database, clientId: string, inputs: PersonaInputs): PersonaChoice {
  const names = (inputs.ctxdPool ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length > 0) {
    const ids: string[] = [];
    for (const name of names) {
      const row = db.prepare("SELECT pool_id FROM pools WHERE name = ?").get(name) as { pool_id: string } | undefined;
      if (!row) return { poolIds: [], notice: `CTXD_POOL names an unknown pool "${name}"; falling back to _me-only.` };
      ids.push(row.pool_id);
    }
    return { poolIds: [...new Set(ids)].sort() };
  }

  if (!inputs.scope) return { poolIds: [] };
  const scope = db.prepare("SELECT scope_id FROM scopes WHERE name = ?").get(inputs.scope) as { scope_id: string } | undefined;
  if (!scope) return { poolIds: [], notice: `Scope "${inputs.scope}" is not a ctxd scope; falling back to _me-only.` };
  // Membership directly or by tag (poolsOf, the rule every access check uses; #268), not only `client:<id>`.
  const client = loadClient(db, clientId);
  if (!client) return { poolIds: [] };
  const snapshot = loadAccessSnapshot(db);
  const member = new Set(poolsOf(client, snapshot));
  const distinct = [...new Set(snapshot.grants.filter((g) => g.scopeId === scope.scope_id && member.has(g.poolId)).map((g) => g.poolId))].sort();
  if (distinct.length === 1) return { poolIds: distinct };
  if (distinct.length > 1) {
    const pref = db.prepare("SELECT pool_id FROM persona_prefs WHERE client_id = ? AND scope_id = ?").get(clientId, scope.scope_id) as
      | { pool_id: string }
      | undefined;
    if (pref) return { poolIds: [pref.pool_id] };
    return {
      poolIds: [],
      notice: `${distinct.length} pools grant "${inputs.scope}"; falling back to _me-only. Use ctxd persona prefer to resolve.`,
    };
  }
  return { poolIds: [] };
}

/** True when the client holds an unrevoked persona token for exactly these (sorted) pools, the token step 4 reads from the Keychain. */
export function isPersonaIssued(db: Database.Database, clientId: string, poolIds: readonly string[]): boolean {
  if (poolIds.length === 0) return true; // the _me-only persona is the client's own token
  return (
    db
      .prepare("SELECT 1 FROM persona_tokens WHERE client_id = ? AND pools = ? AND revoked_at IS NULL")
      .get(clientId, JSON.stringify([...poolIds].sort())) !== undefined
  );
}

export interface SessionPersona extends PersonaChoice {
  /** The pools the session actually runs under: the chosen persona's, or `[]` when it has no issued token (step 4's fallback). */
  assumedPools: string[];
}

/** Steps 3 and 4 against the store: the chosen persona, and `_me`-only with a notice when that persona has no issued token. */
export function resolveSessionPersona(db: Database.Database, clientId: string, inputs: PersonaInputs): SessionPersona {
  const choice = selectPersona(db, clientId, inputs);
  if (isPersonaIssued(db, clientId, choice.poolIds)) return { ...choice, assumedPools: choice.poolIds };
  return {
    ...choice,
    assumedPools: [],
    notice: choice.notice ?? `No persona token issued for [${choice.poolIds.join(", ")}]; using the _me-only token instead.`,
  };
}

/**
 * A hook's session pools: the `assumedPools` the hook CLI resolved for it, or, for a context built
 * without one (a test literal, an older SessionEnd ticket), the persona for its scope alone.
 */
export function hookAssumedPools(ctx: {
  db: Database.Database;
  clientId: string;
  scope?: string | null;
  assumedPools?: readonly string[];
}): string[] {
  return [...(ctx.assumedPools ?? resolveSessionPersona(ctx.db, ctx.clientId, { scope: ctx.scope }).assumedPools)];
}
