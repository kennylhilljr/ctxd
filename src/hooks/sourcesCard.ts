/**
 * Sources-used card recording (HK-20): track which ctxd entries were included in
 * SessionStart briefs so agents see which content influenced their context.
 */
import { promises as fs } from "fs";
import { dirname } from "path";
import type Database from "better-sqlite3";
import type { Kind } from "../core/kinds.js";

interface SourceRecord {
  ref: string;
  kind: Kind;
}

/**
 * Query the database for the kind of each referenced entry.
 * Returns an array of {ref, kind} pairs for entries found in the database.
 */
export function kindsForRefs(db: Database.Database, refStrs: string[]): SourceRecord[] {
  const sources: SourceRecord[] = [];

  for (const refStr of refStrs) {
    // Parse "ctxd:scope/id" format
    const match = refStr.match(/^ctxd:([a-z0-9_][a-z0-9._@-]{0,99})\/([0-9A-HJKMNP-TV-Z]{26})$/);
    if (!match) continue;

    const [, scope, id] = match;

    // Query the entry's kind from the database
    const row = db
      .prepare(
        `SELECT e.kind FROM entries e
       JOIN scopes s ON e.scope_id = s.scope_id
       WHERE e.entry_id = ? AND s.name = ?`
      )
      .get(id, scope) as { kind: Kind } | undefined;

    if (row) {
      sources.push({ ref: refStr, kind: row.kind });
    }
  }

  return sources;
}

/**
 * Record the sources used in a SessionStart brief to a session file.
 * Writes a JSON array of {ref, kind} pairs to <sessionDir>/sources-used.json.
 */
export async function recordSources(dataDir: string, sessionRef: string, sources: SourceRecord[]): Promise<void> {
  if (sources.length === 0) return;

  const sessionDir = `${dataDir}/sessions/${sessionRef}`;
  const sourcesPath = `${sessionDir}/sources-used.json`;

  try {
    // Ensure session directory exists
    await fs.mkdir(sessionDir, { recursive: true });

    // Write sources as JSON
    await fs.writeFile(sourcesPath, JSON.stringify(sources, null, 2), "utf-8");
  } catch {
    // Never break a hook over sources recording (error is logged but not thrown)
  }
}
