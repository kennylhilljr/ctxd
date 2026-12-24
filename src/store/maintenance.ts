/**
 * Daily cleanup of local, never-replicated data past its retention limit (BS-20, HK-12):
 * - `rejections` rows: 90 days (LLD write path section 6);
 * - `tool_metrics` rows: 90 days (MCP tools contract section 8.5);
 * - hook session files in `<dataDir>/sessions`: 14 days (LLD hooks section 9.8).
 *
 * Nothing else is ever deleted here: no events, entries or leases, and no file ctxd did not name.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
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

/**
 * A pid as `process.pid` prints it. Both kernels allocate strictly below their limit: PID_MAX
 * (99999) on macOS, and at most 2^22 for pid_max on Linux.
 */
export function isPid(text: string, platform: NodeJS.Platform = process.platform): boolean {
  return /^[1-9]\d{0,6}$/.test(text) && Number(text) < (platform === "darwin" ? 99_999 : 4_194_304);
}

/** `Date.now()` in a ticket name: 13 digits from 2001 to 2286. */
const CREATED_AT_MS = "[1-9]\\d{12}";
const SKILL_SYNC_TICKET = new RegExp(`^skill-sync\\.${CREATED_AT_MS}\\.ticket\\.json$`);
const STATE_SUFFIX = new RegExp(`(\\.checkpoint|\\.persona|\\.sources|\\.${CREATED_AT_MS}\\.ticket)$`);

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
  const leftover = /\.(?:lock|(\d+)\.tmp)$/.exec(name);
  if (leftover?.[1] !== undefined && !isPid(leftover[1])) return undefined;
  const base = leftover ? name.slice(0, leftover.index) : name;
  const isTicket = base.endsWith(".ticket.json");
  if (isTicket && base === name) return undefined;
  const parsed = { base, isLock: name.endsWith(".lock") };
  if (SKILL_SYNC_TICKET.test(base)) return { ...parsed, stems: [] };

  if (!base.endsWith(".json")) return undefined;
  const whole = base.slice(0, -".json".length);
  const shorter = whole.replace(STATE_SUFFIX, "");
  if (isTicket && shorter === whole) return undefined; // a ticket name without its creation time is not ctxd's
  if (!clientNames.some((client) => shorter.startsWith(`${client}-`) && shorter.length > client.length + 1)) return undefined;
  return { ...parsed, stems: [whole, shorter] };
}

/** The stems of sessions that have not ended or hold an active claim, lowercased since the file system may ignore case. */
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

const DIR_REPLACED = "SESSIONS_DIR_REPLACED";

interface OpenedDirectory {
  /** Names the opened directory itself, so replacing its pathname cannot redirect an operation through this path. */
  anchor: string;
  /** Throws once the pathname no longer leads to the opened directory. */
  assertInPlace: () => void;
  close: () => void;
}

/**
 * Opens `dir` without following a link. Node has no `openat` or `unlinkat`, so the anchor is the
 * kernel's own path to an open directory: by device and inode on macOS (the open descriptor keeps
 * the inode from being reused), by descriptor on Linux. Throws where neither works.
 */
function openDirectory(dir: string): OpenedDirectory {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const isOpened = (stat: { dev: bigint; ino: bigint } | undefined): boolean => stat?.dev === opened.dev && stat.ino === opened.ino;
    const anchor = process.platform === "darwin" ? `/.vol/${opened.dev}/${opened.ino}` : `/proc/self/fd/${fd}`;
    if (!isOpened(statSync(anchor, { bigint: true }))) throw Object.assign(new Error("no anchored path"), { code: "SESSIONS_DIR_UNANCHORED" });
    return {
      anchor,
      assertInPlace: () => {
        if (!isOpened(lstatSync(dir, { bigint: true, throwIfNoEntry: false }))) throw Object.assign(new Error("sessions directory replaced"), { code: DIR_REPLACED });
      },
      close: () => closeSync(fd),
    };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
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

  const { anchor, assertInPlace, close } = openDirectory(dir);
  try {
    for (const name of readdirSync(anchor)) {
      if (signal?.aborted) return;
      const file = parseSessionFileName(name, clientNames);
      if (!file) continue;
      const path = join(anchor, name);
      const basePath = join(anchor, file.base);
      const inUse = (): boolean => {
        const stems = sessionStemsInUse(db);
        return file.stems.some((stem) => stems.has(stem.toLowerCase()));
      };
      try {
        // Checked before locking too: taking a lock replaces an abandoned one, which may itself
        // belong to a session in use, or be a link.
        if (!isOldRegularFile(path, cutoffMs) || inUse()) continue;
        if (lstatSync(`${basePath}.lock`, { throwIfNoEntry: false })?.isFile() === false) continue;
        assertInPlace();
        // Checked again under the state file's own lock, so a session resuming right now keeps its
        // files. A held lock means a hook is using the file: leave it for the next run.
        const removed = await withLock(
          basePath,
          () => {
            if (file.isLock) return true; // taking the lock replaced the abandoned one; releasing it removes the file
            if (inUse() || !isOldRegularFile(path, cutoffMs)) return false;
            assertInPlace();
            unlinkSync(path);
            return true;
          },
          0,
        );
        if (removed) onDeleted();
      } catch (err) {
        if (errorCode(err) === DIR_REPLACED) throw err; // stop here, not file by file
        onFailure(err);
      }
    }
  } finally {
    close();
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
