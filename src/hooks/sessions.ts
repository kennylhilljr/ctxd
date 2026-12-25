/**
 * Sessions table upserts (SPEC v6 section 9.2's "session state and recovery intent" table, and
 * 9.3's HK-12/HK-13): every hook call upserts the `sessions` row for its session reference.
 */
import type Database from "better-sqlite3";
import { HlcClock } from "../core/hlc.js";
import { nowIso } from "../core/time.js";
import { sanitizeCapture } from "../security/redact.js";
import type { CtxdHookEvent } from "./adapters.js";

export interface RecoveryIntent {
  task_id?: string;
  phase: string;
  last_request_summary: string;
}

type SessionState = "active" | "compacting" | "idle" | "ended";

/** SPEC 9.2's event -> state column. Events not listed here don't change session state at all. */
const STATE_FOR_EVENT: Partial<Record<CtxdHookEvent, SessionState>> = {
  "session-start": "active",
  "pre-compact": "compacting",
  stop: "idle",
  "session-end": "ended",
};

export interface UpsertSessionInput {
  sessionRef: string;
  clientId: string;
  scopeId: string | null;
  event: CtxdHookEvent;
  nodeId: string;
  /** SessionStart "startup" clears recovery; "resume" and "compact" keep it (SPEC 9.2). */
  clearRecovery?: boolean;
  /** Explicit recovery to set (null clears it); omit to leave the existing value alone. Hooks record theirs with recordRecovery instead. */
  recovery?: RecoveryIntent | null;
  head?: string | null;
  /** The session's cwd, recorded only on its first upsert (SessionStart): left out of the ON CONFLICT SET below so it survives for the session's life rather than tracking whatever cwd a later event happens to report. */
  cwd?: string | null;
}

/** Whether this event changes session state at all (subagent-start, user-prompt-submit, pre/post-tool-use don't). */
export function eventTouchesSessionState(event: CtxdHookEvent): boolean {
  return event in STATE_FOR_EVENT;
}

/** When `clientId`'s session `sessionRef` was last seen, or undefined when it has no row. */
export function lastSeenHlc(db: Database.Database, sessionRef: string, clientId: string): string | undefined {
  const row = db.prepare("SELECT last_seen_hlc FROM sessions WHERE session_ref = ? AND client_id = ?").get(sessionRef, clientId) as
    | { last_seen_hlc: string }
    | undefined;
  return row?.last_seen_hlc;
}

/**
 * What one event wrote to its session row, to tell later whether a newer event has replaced it.
 * The state is part of it because hook processes that start in the same millisecond can stamp the
 * same HLC; two that also share a state are the same kind of event and record the same thing.
 */
export interface SessionUpdate {
  state: SessionState;
  lastSeenHlc: string;
}

const PHASE_MAX_CHARS = 200;

/** The session's newest active claim: not released, expired or suspended (SPEC 7.6.2). */
function activeClaim(db: Database.Database, sessionRef: string, clientId: string): { task_id: string; title: string | null } | undefined {
  return db
    .prepare(
      `SELECT l.task_id, e.title FROM leases l LEFT JOIN entries e ON e.entry_id = l.task_id
       WHERE l.session_ref = ? AND l.holder = ? AND l.state = 'active' AND l.suspended_at IS NULL AND l.expires_at > ?
       ORDER BY l.claim_hlc DESC LIMIT 1`,
    )
    .get(sessionRef, clientId, nowIso()) as { task_id: string; title: string | null } | undefined;
}

/**
 * HK-13's `recovery` update for one event (SPEC 9.2): Stop records the claimed task, SessionEnd
 * clears the value when no claim is held, and every other event keeps it. The task title is the
 * only text stored, redacted; prompt and reply text never are. PreCompact has no request summary
 * to record (the LLD's accepted limitation), so it stays empty.
 *
 * Kept apart from upsertSession, and never throws, so a failure here cannot cost the session its
 * state update or the hook its result (SPEC 9.1). The claim is read under the write lock
 * (IMMEDIATE), so a purge commits either before it, and there is no claim to copy a title from, or
 * after it, and clears what was written (Spec 7.6.6).
 *
 * `update` is the session update this event made: when a newer event has replaced it (a startup
 * that cleared the value while a slow Stop was still running), nothing is written. The SessionEnd
 * worker passes none, since it only ever clears a value no claim backs.
 */
export function recordRecovery(db: Database.Database, event: CtxdHookEvent, sessionRef: string, clientId: string, update?: SessionUpdate): void {
  if (event !== "stop" && event !== "session-end") return;
  try {
    db.transaction(() => {
      const claim = activeClaim(db, sessionRef, clientId);
      if ((event === "stop") !== (claim !== undefined)) return; // Stop without a claim, or SessionEnd with one: keep the value
      const recovery: RecoveryIntent | null = claim
        ? { task_id: claim.task_id, phase: sanitizeCapture(claim.title ?? "", PHASE_MAX_CHARS).replace(/\s+/g, " ").trim(), last_request_summary: "" }
        : null;
      db.prepare(
        `UPDATE sessions SET recovery = ? WHERE session_ref = ? AND client_id = ?
         AND state = COALESCE(?, state) AND last_seen_hlc = COALESCE(?, last_seen_hlc)`,
      ).run(recovery && JSON.stringify(recovery), sessionRef, clientId, update?.state ?? null, update?.lastSeenHlc ?? null);
    }).immediate();
  } catch {
    // Best effort: the previous value stays.
  }
}

/**
 * Upserts the row and returns this call's update with the `last_seen_hlc` the row had before, which
 * this call overwrites (read moment R2; undefined for a new row). Undefined for an event that
 * changes no state.
 */
export function upsertSession(db: Database.Database, input: UpsertSessionInput): { previousSeen: string | undefined; update: SessionUpdate } | undefined {
  const state = STATE_FOR_EVENT[input.event];
  if (!state) return undefined;
  const previousSeen = lastSeenHlc(db, input.sessionRef, input.clientId);
  const hlc = new HlcClock(input.nodeId).tick();
  const existing = db.prepare("SELECT started_at FROM sessions WHERE session_ref = ?").get(input.sessionRef) as
    | { started_at: string }
    | undefined;
  const recovery = input.clearRecovery || !input.recovery ? null : JSON.stringify(input.recovery);
  // A kept value is left out of the update, not read and written back: that could restore a task
  // title another process purged in between.
  const setRecovery = input.clearRecovery || input.recovery !== undefined ? ", recovery = excluded.recovery" : "";
  const startedAt = existing?.started_at ?? nowIso();

  db.prepare(
    `INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, head, cwd, recovery)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (session_ref) DO UPDATE SET
       client_id = excluded.client_id, scope_id = excluded.scope_id, state = excluded.state,
       last_seen_hlc = excluded.last_seen_hlc, head = excluded.head${setRecovery}`,
  ).run(input.sessionRef, input.clientId, input.scopeId, state, startedAt, hlc, input.head ?? null, input.cwd ?? null, recovery);
  return { previousSeen, update: { state, lastSeenHlc: hlc } };
}
