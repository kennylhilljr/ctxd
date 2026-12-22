/**
 * Sources-used card (HK-20, LLD: Hooks v2 section 9.11), behind `hooks.sources_card` (off by
 * default). The hook layer records each ctxd reference it injects (the SessionStart brief, R7
 * prompt hints) or sees read (a ctxd MCP tool result reaching PostToolUse) in a small per-session
 * state file next to the nudge state (9.8): `<data>/sessions/<client>-<session>.sources.json`.
 * `ctxd sources-card` turns the references recorded since a given time into one line, and the
 * `ctxd-sources` Claude Code mod (tools/claude-mods/ctxd-sources) prints that line under each
 * answer from its `turn.complete` hook. Recording never throws and never blocks a hook; the
 * reader reads only this file, never the database.
 */
import { dirname, resolve } from "node:path";
import type Database from "better-sqlite3";
import { findRefs, formatRef } from "../model/refs.js";
import type { HookContext } from "../cli/hook.js";
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import { readStateFile, withLock } from "./stateFile.js";

/** Oldest references are dropped past this many, so the file stays small however long the session runs. */
export const MAX_RECORDED_REFS = 200;

export interface RecordedRef {
  /** Milliseconds since the epoch when the hook recorded it. */
  at: number;
  ref: string;
  kind: string;
}

export interface SourcesState {
  version: 1;
  refs: RecordedRef[];
}

/**
 * The session's sources file, or undefined when the session reference could escape
 * `<data>/sessions` (a path separator, NUL, or a leading dot, the same rule as `readCheckpoint`).
 * The client's session id is untrusted hook input.
 */
export function sourcesFilePath(dataDir: string, sessionRef: string): string | undefined {
  if (!sessionRef || /[/\\\0]/.test(sessionRef) || sessionRef.startsWith(".")) return undefined;
  const dir = resolve(dataDir, "sessions");
  const path = resolve(dir, `${sessionRef.replace(":", "-")}.sources.json`);
  return dirname(path) === dir ? path : undefined;
}

/** The ctxd entry references (`ctxd:<scope>/<ULID>`) in any JSON-ish tool result, deduplicated, in order. */
export function refsInToolResponse(response: unknown): string[] {
  if (response === undefined || response === null) return [];
  const text = typeof response === "string" ? response : JSON.stringify(response);
  return [...new Set(findRefs(text).map((r) => `ctxd:${r.scope}/${r.id}`))];
}

/** Entry ids to references with their kinds, skipping any id no longer in `entries`. */
export function refsForEntryIds(db: Database.Database, entryIds: readonly string[]): { ref: string; kind: string }[] {
  const out: { ref: string; kind: string }[] = [];
  const stmt = db.prepare("SELECT e.kind, s.name AS scope FROM entries e JOIN scopes s ON s.scope_id = e.scope_id WHERE e.entry_id = ?");
  for (const id of new Set(entryIds)) {
    const row = stmt.get(id) as { kind: string; scope: string } | undefined;
    if (!row) continue;
    try {
      out.push({ ref: formatRef(row.scope, id), kind: row.kind });
    } catch {
      // an id or scope name that doesn't form a valid reference is not worth recording
    }
  }
  return out;
}

/** References to their kinds; a reference whose entry isn't on this node is kept as kind "entry". */
export function kindsForRefs(db: Database.Database, refs: readonly string[]): { ref: string; kind: string }[] {
  const stmt = db.prepare("SELECT kind FROM entries WHERE entry_id = ?");
  return refs.map((ref) => {
    const id = ref.slice(ref.lastIndexOf("/") + 1);
    const row = stmt.get(id) as { kind: string } | undefined;
    return { ref, kind: row?.kind ?? "entry" };
  });
}

/** Appends references to the session's sources file. Never throws; a lost record only means a shorter card. `lockWaitMs` 0 skips the record on contention instead of waiting (SessionStart). */
export async function recordSources(
  dataDir: string,
  sessionRef: string,
  refs: readonly { ref: string; kind: string }[],
  now: number = Date.now(),
  lockWaitMs?: number,
): Promise<void> {
  if (refs.length === 0) return;
  try {
    const path = sourcesFilePath(dataDir, sessionRef);
    if (!path) return;
    // Read and write under one lock (9.8): parallel async PostToolUse hooks must not drop each other's references.
    await withLock(path, () => {
      const prev = readStateFile<SourcesState>(path);
      const kept = prev?.version === 1 && Array.isArray(prev.refs) ? prev.refs : [];
      const next: SourcesState = { version: 1, refs: [...kept, ...refs.map((r) => ({ at: now, ref: r.ref, kind: r.kind }))].slice(-MAX_RECORDED_REFS) };
      const tmp = `${path}.${process.pid}.tmp`;
      const fd = openSync(tmp, "w");
      try {
        writeSync(fd, JSON.stringify(next));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
    }, lockWaitMs);
  } catch {
    // never break a hook over the card
  }
}

/** Distinct references recorded at or after `sinceMs`. */
export function refsSince(state: SourcesState | undefined, sinceMs: number): RecordedRef[] {
  if (!state || state.version !== 1 || !Array.isArray(state.refs)) return [];
  const seen = new Set<string>();
  const out: RecordedRef[] = [];
  for (const r of state.refs) {
    if (typeof r?.at !== "number" || r.at < sinceMs || seen.has(r.ref)) continue;
    seen.add(r.ref);
    out.push(r);
  }
  return out;
}

function plural(n: number, kind: string): string {
  if (n === 1) return `1 ${kind}`;
  if (kind.endsWith("y")) return `${n} ${kind.slice(0, -1)}ies`;
  return kind.endsWith("s") ? `${n} ${kind}es` : `${n} ${kind}s`;
}

/**
 * The card line, for example `ctxd · 6 entries · 2 decisions · 1 handoff`: the distinct entry
 * count, then each kind by count (most first, then by name). Empty when nothing was recorded.
 */
export function formatSourcesCard(refs: readonly RecordedRef[]): string {
  if (refs.length === 0) return "";
  const counts = new Map<string, number>();
  for (const r of refs) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
  const kinds = [...counts.entries()]
    .filter(([kind]) => kind !== "entry")
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([kind, n]) => plural(n, kind));
  return ["ctxd", plural(refs.length, "entry"), ...kinds].join(" · ");
}

/** ctxd's own MCP tools, as Claude Code names them (`mcp__<server>__<tool>`, server registered as `ctxd`). */
const CTXD_MCP_TOOL = /^mcp__ctxd__/;

/** PostToolUse: the references a ctxd MCP tool returned this turn ("read" entries). Ignores every other tool. Never throws. */
export async function recordToolSources(ctx: HookContext): Promise<void> {
  try {
    const toolName = ctx.adapter.fields.toolName ? ctx.input[ctx.adapter.fields.toolName] : undefined;
    if (typeof toolName !== "string" || !CTXD_MCP_TOOL.test(toolName)) return;
    if (typeof toolName !== "string" || !CTXD_MCP_TOOL.test(toolName)) return;
    const response = ctx.adapter.fields.toolResponse ? ctx.input[ctx.adapter.fields.toolResponse] : undefined;
    const refs = refsInToolResponse(response);
    if (refs.length) await recordSources(ctx.dataDir, ctx.sessionRef, kindsForRefs(ctx.db, refs));
  } catch {
    // never break a hook over the card
  }
}
