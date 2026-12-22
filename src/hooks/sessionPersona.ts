import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type Database from "better-sqlite3";
import { sessionStatePath } from "./checkpoint.js";
import { readStateFile } from "./stateFile.js";
import { ticketPools } from "./writeMoments.js";

/**
 * The pools a session's SessionStart hook resolved (issue 286), kept in
 * `<dataDir>/sessions/<sessionRef>.persona.json` for the crash sweep: a session that crashes
 * leaves no SessionEnd ticket, and the sweep sees neither its CTXD_POOL nor its directory, so it
 * would otherwise have to guess a persona the session may never have had.
 */
export function sessionPersonaPath(dataDir: string, sessionRef: string): string {
  return sessionStatePath(dataDir, sessionRef, ".persona.json");
}

/** Record the session's pools; best effort, since a missing file only makes the sweep fall back to `_me`-only. */
export function recordSessionPersona(dataDir: string, sessionRef: string, assumedPools: readonly string[]): void {
  try {
    const path = sessionPersonaPath(dataDir, sessionRef);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ assumedPools }));
    renameSync(tmp, path);
  } catch {
    // Never breaks a session (SPEC 9.1).
  }
}

/**
 * The recorded pools of a swept session, honored only while still an issued persona of the client;
 * `[]` (`_me`-only, default deny) when nothing was recorded, so the sweep never writes under a
 * persona chosen without the session's own inputs.
 */
export function sweptSessionPools(db: Database.Database, dataDir: string | undefined, sessionRef: string, clientId: string): string[] {
  if (!dataDir) return [];
  try {
    const recorded = readStateFile<{ assumedPools?: unknown }>(sessionPersonaPath(dataDir, sessionRef));
    return ticketPools(db, clientId, recorded?.assumedPools) ?? [];
  } catch {
    return [];
  }
}
