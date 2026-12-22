import type Database from "better-sqlite3";
import { sha256Hex } from "../core/hash.js";

/**
 * Sealed-entry lookup (Spec 10.6, #273): a derived, local-only table in the main database that maps
 * each entry held in a sealed pool to that pool, so a denied `context_get` by bare ID or
 * `skill:<name>` can be audited (PA-AC-1) without opening the encrypted file (PA-AC-7).
 *
 * What it holds, and nothing else: the entry ULID, the pool id, whether the entry is active or a
 * tombstone (deleted or purged), and for an active skill the SHA-256 of `skill:<name>`. No scope
 * id, scope name, plaintext skill name, title, kind or body. It is rebuilt from the sealed file
 * whenever that file is open, so it never needs an event of its own: it is not replicated and not
 * part of the event log (ADR 0002 covers materialized entry state, which this is not).
 */

/** SHA-256 hex of the canonical `skill:<name>` string. Names follow the skill grammar exactly; no case folding. */
export function sealedSkillHash(name: string): string {
  return sha256Hex(`skill:${name}`);
}

/**
 * Replace one pool's lookup rows with a projection of the entries in its open sealed database.
 * One transaction in the main database, so a reader sees the old projection or the new one.
 */
export function refreshSealedLookup(main: Database.Database, poolId: string, sealed: Database.Database): void {
  const rows = sealed
    .prepare("SELECT entry_id, kind, status, skill_name, purged_at FROM entries")
    .all() as { entry_id: string; kind: string; status: string; skill_name: string | null; purged_at: string | null }[];
  const insert = main.prepare("INSERT OR REPLACE INTO sealed_entry_lookup (entry_id, pool_id, state, skill_hash) VALUES (?, ?, ?, ?)");
  main.transaction(() => {
    main.prepare("DELETE FROM sealed_entry_lookup WHERE pool_id = ?").run(poolId);
    for (const row of rows) {
      const tombstoned = row.purged_at !== null || row.status === "deleted" || row.status === "purged";
      // Matches resolveSkillName: only an active skill answers to skill:<name>.
      const skillHash = row.kind === "skill" && row.status === "active" && row.skill_name ? sealedSkillHash(row.skill_name) : null;
      insert.run(row.entry_id, poolId, tombstoned ? "tombstoned" : "active", skillHash);
    }
  })();
}

// Rows are honoured only for a pool the main database still records as sealed, so a row left
// behind for a pool that was rebuilt away or is no longer sealed is ignored, never audited.
const STILL_SEALED = "JOIN pools p ON p.pool_id = l.pool_id AND p.storage = 'sealed'";

/** Sealed pools holding this entry ID, active or tombstoned. Metadata only; opens nothing. */
export function sealedPoolsForEntry(main: Database.Database, entryId: string): string[] {
  return (main.prepare(`SELECT DISTINCT l.pool_id FROM sealed_entry_lookup l ${STILL_SEALED} WHERE l.entry_id = ? ORDER BY l.pool_id`).all(entryId) as { pool_id: string }[]).map((r) => r.pool_id);
}

/** Sealed pools holding an active skill with this name. Metadata only; opens nothing. */
export function sealedPoolsForSkill(main: Database.Database, name: string): string[] {
  return (main.prepare(`SELECT DISTINCT l.pool_id FROM sealed_entry_lookup l ${STILL_SEALED} WHERE l.skill_hash = ? ORDER BY l.pool_id`).all(sealedSkillHash(name)) as { pool_id: string }[]).map((r) => r.pool_id);
}
