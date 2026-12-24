/**
 * Daily cleanup of local, never-replicated data past its retention limit (BS-20, HK-12):
 * - `rejections` rows: 90 days (LLD write path section 6);
 * - `tool_metrics` rows: 90 days (MCP tools contract section 8.5);
 * - hook session files in `<dataDir>/sessions`: 14 days (LLD hooks section 9.8).
 *
 * Nothing else is ever deleted here: no events, entries or leases, and no file ctxd did not name.
 */
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type Database from "better-sqlite3";
import { withLock } from "../hooks/stateFile.js";

const DAY_MS = 86_400_000;
export const LOCAL_ROW_RETENTION_MS = 90 * DAY_MS;
export const SESSION_FILE_RETENTION_MS = 14 * DAY_MS;
/** Rows per DELETE: each batch is its own short write transaction, so other writers get a turn. */
export const DELETE_BATCH_SIZE = 500;

export interface MaintenanceResult {
  rejections: number;
  toolMetrics: number;
  sessionFiles: number;
  /** What could not be cleaned: a part and an error code, never a file name, session id or row content. */
  failures: string[];
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : err instanceof Error ? err.name : "unknown error";
}

async function deleteOldRows(
  db: Database.Database,
  table: "rejections" | "tool_metrics",
  cutoff: string,
  signal: AbortSignal | undefined,
  onDeleted: (n: number) => void,
): Promise<void> {
  // Rows are found by a plain read first, so the scan (rejections has no index on `at`) never
  // happens while holding the write lock.
  const find = db.prepare(`SELECT rowid FROM ${table} WHERE at < ? LIMIT ${DELETE_BATCH_SIZE}`).pluck();
  const remove = db.prepare(`DELETE FROM ${table} WHERE at < ? AND rowid IN (SELECT value FROM json_each(?))`);
  while (!signal?.aborted) {
    const rowids = find.all(cutoff);
    if (rowids.length === 0) return;
    onDeleted(remove.run(cutoff, JSON.stringify(rowids)).changes);
    if (rowids.length < DELETE_BATCH_SIZE) return;
    await yieldToEventLoop();
  }
}

interface SessionFileName {
  /** The state file this is, or whose `.lock` or `.<pid>.tmp` leftover this is. */
  base: string;
  isLock: boolean;
  /** Every `<client>-<session id>` the name can mean: a session id may itself contain dots. Empty for a skill-sync leftover. */
  stems: string[];
}

/**
 * Parses a name as one the hooks write (`sessionStatePath`, `sessionEndTicketPath`,
 * `skillSyncTicketPath` and `writeStateFileLocked`'s lock and temporary files), or undefined.
 * Tickets themselves are not matched: one still on disk is work not done yet, and the crash sweep
 * (9.10) processes and removes it.
 */
function parseSessionFileName(name: string, clientNames: readonly string[]): SessionFileName | undefined {
  const base = name.replace(/(\.lock|\.\d+\.tmp)$/, "");
  const isTicket = base.endsWith(".ticket.json");
  if (isTicket && base === name) return undefined;
  const parsed = { base, isLock: name.endsWith(".lock") };
  if (/^skill-sync\.\d+\.ticket\.json$/.test(base)) return { ...parsed, stems: [] };

  if (!base.endsWith(".json")) return undefined;
  const whole = base.slice(0, -".json".length);
  const shorter = whole.replace(/(\.checkpoint|\.persona|\.sources|\.\d+\.ticket)$/, "");
  if (isTicket && shorter === whole) return undefined; // a ticket name without its creation time is not ctxd's
  if (!clientNames.some((client) => shorter.startsWith(`${client}-`) && shorter.length > client.length + 1)) return undefined;
  return { ...parsed, stems: [whole, shorter] };
}

/** File name stems of sessions that have not ended or hold an active claim, lowercased since the file system may ignore case. */
function sessionStemsInUse(db: Database.Database): Set<string> {
  const refs = db
    .prepare("SELECT session_ref FROM sessions WHERE state != 'ended' UNION SELECT session_ref FROM leases WHERE state = 'active' AND session_ref IS NOT NULL")
    .pluck()
    .all() as string[];
  return new Set(refs.map((ref) => ref.replace(":", "-").toLowerCase()));
}

/** A regular file last written before `cutoffMs`; lstat, so a symbolic link never qualifies. */
function isOldRegularFile(path: string, cutoffMs: number): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isFile() && stat.mtimeMs < cutoffMs;
}

async function deleteOldSessionFiles(
  db: Database.Database,
  dataDir: string,
  cutoffMs: number,
  signal: AbortSignal | undefined,
  onDeleted: () => void,
  onFailure: (err: unknown) => void,
): Promise<void> {
  const dir = join(dataDir, "sessions");
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return; // missing, or a link to somewhere else
  const clientNames = db.prepare("SELECT name FROM clients").pluck().all() as string[];

  for (const name of readdirSync(dir)) {
    if (signal?.aborted) return;
    const file = parseSessionFileName(name, clientNames);
    if (!file) continue;
    const path = join(dir, name);
    try {
      if (!isOldRegularFile(path, cutoffMs)) continue;
      // Under the state file's own lock, checked again, so a session resuming right now keeps its
      // files. A held lock means a hook is using the file: leave it for the next run.
      const removed = await withLock(
        join(dir, file.base),
        () => {
          const inUse = sessionStemsInUse(db);
          if (file.stems.some((stem) => inUse.has(stem.toLowerCase()))) return false;
          if (file.isLock) return true; // taking the lock replaced the abandoned one; releasing it removes the file
          if (!isOldRegularFile(path, cutoffMs)) return false;
          unlinkSync(path);
          return true;
        },
        0,
      );
      if (removed) onDeleted();
    } catch (err) {
      onFailure(err);
    }
  }
}

/**
 * Removes local rows and hook session files past their limit as of `nowMs`. Never throws: each
 * part fails on its own and is reported in `failures`. `signal` stops it between batches and files.
 */
export async function runMaintenance(db: Database.Database, dataDir: string, nowMs: number, signal?: AbortSignal): Promise<MaintenanceResult> {
  const result: MaintenanceResult = { rejections: 0, toolMetrics: 0, sessionFiles: 0, failures: [] };
  const attempt = async (part: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (err) {
      result.failures.push(`${part}: ${errorCode(err)}`);
    }
  };
  const rowCutoff = (): string => new Date(nowMs - LOCAL_ROW_RETENTION_MS).toISOString();
  await attempt("rejections", () => deleteOldRows(db, "rejections", rowCutoff(), signal, (n) => (result.rejections += n)));
  await attempt("tool_metrics", () => deleteOldRows(db, "tool_metrics", rowCutoff(), signal, (n) => (result.toolMetrics += n)));
  const fileFailures = new Map<string, number>();
  await attempt("session files", () =>
    deleteOldSessionFiles(db, dataDir, nowMs - SESSION_FILE_RETENTION_MS, signal, () => result.sessionFiles++, (err) => {
      fileFailures.set(errorCode(err), (fileFailures.get(errorCode(err)) ?? 0) + 1);
    }),
  );
  for (const [code, count] of fileFailures) result.failures.push(`session files: ${code} (${count})`);
  return result;
}
