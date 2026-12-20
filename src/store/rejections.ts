import type Database from "better-sqlite3";
import { newId } from "../core/ids.js";
import { nowIso } from "../core/time.js";

/**
 * Append one metadata-only row to the `rejections` audit table (SPEC v6 section 6). Shared by
 * writes, inbox pulls and denied reads, searches, briefs and claims, so every refusal lands in the
 * same trail. Callers never pass request content or entry text here.
 */
export function recordRejection(
  db: Database.Database,
  args: { clientId: string; scopeId?: string; entryId?: string; tool: string; code: string; detail?: string },
): void {
  db.prepare(
    "INSERT INTO rejections (rejection_id, client_id, scope_id, entry_id, tool, code, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(newId(), args.clientId, args.scopeId ?? null, args.entryId ?? null, args.tool, args.code, args.detail ?? null, nowIso());
}

/** A read, search, brief or claim refused by access evaluation (PA-AC-1): client, scope, tool and code only. */
export function recordAccessDenied(db: Database.Database, clientId: string, scopeId: string, tool: string): void {
  recordRejection(db, { clientId, scopeId, tool, code: "SCOPE_FORBIDDEN" });
}
