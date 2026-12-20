import type Database from "better-sqlite3";

/**
 * Shared by the apply direction (src/inbox/pull.ts) and the publish direction
 * (src/inbox/publishBriefs.ts): "Sealed pools never touch the inbox, in either direction. local-
 * only and home scopes are never published" (M7 kickoff section 2; MI-7).
 */
export interface ScopeExclusionRow {
  id: string;
  replication: string;
  vendorPolicy: string;
  /** Granted by a pool with storage `sealed` (the same test as `isSealedScope` in src/mirror/markdown.ts). */
  sealed: boolean;
}

export function loadScopeExclusionRow(db: Database.Database, name: string): ScopeExclusionRow | null {
  const row = db
    .prepare(
      `SELECT s.scope_id, s.replication, s.vendor_policy,
              EXISTS (SELECT 1 FROM pool_grants pg JOIN pools p ON p.pool_id = pg.pool_id
                       WHERE pg.scope_id = s.scope_id AND p.storage = 'sealed') AS sealed
         FROM scopes s WHERE s.name = ?`,
    )
    .get(name) as { scope_id: string; replication: string; vendor_policy: string; sealed: number } | undefined;
  return row ? { id: row.scope_id, replication: row.replication, vendorPolicy: row.vendor_policy, sealed: row.sealed === 1 } : null;
}

/**
 * A scope granted by a pool with storage `sealed` keeps a row in the main `scopes` table, so it is
 * excluded explicitly here (MI-AC-8), alongside `home` replication and `local-only` vendor policy.
 */
export function exclusionReason(scope: ScopeExclusionRow): string | null {
  if (scope.sealed) return "scope is in a sealed pool";
  if (scope.replication === "home") return "scope is home replication-only";
  if (scope.vendorPolicy === "local-only") return "scope is local-only";
  return null;
}
