/**
 * Stop-hook nudge state machine (PRD-hooks-v5 section 6, SPEC v6 section 9.3).
 * Pure function: callers load and persist SessionState and gather the observations.
 */

import type { CtxdConfig } from "../config/config.js";

export interface NudgeConfig {
  enabled: boolean;
  minMinutesBetween: number;
  turnsThreshold: number;
  completionMarkers: string[];
}

export interface SessionState {
  scope: string;
  turns: number;
  lastHead: string | null;
  lastHandoffAt: number | null;
  lastNudgeAt: number | null;
  nudgePending: boolean;
  /** State of the other scopes this session has stopped in, by scope name. */
  parked?: Record<string, SessionState>;
}

export interface StopObservation {
  now: number;
  /** Current git HEAD plus a working-tree fingerprint, or null outside git. */
  head: string | null;
  /** Latest handoff by this client in this scope, from the server. */
  latestHandoffAt: number | null;
  lastAssistantMessage: string | null;
  /** The client's own "stop hook already active" flag, when it provides one. */
  stopHookActive: boolean;
}

export interface NudgeDecision {
  block: boolean;
  reason?: string;
  state: SessionState;
}

/**
 * The rules for one session's scope (FR-8): `[nudge.scopes.<scope>]` over `[nudge]`, key by key.
 * A global `enabled = false` stays off whatever a scope says.
 */
export function resolveNudgeConfig(nudge: CtxdConfig["nudge"] | undefined, scope: string | null): NudgeConfig {
  const scopes = nudge?.scopes;
  const own = scope !== null && scopes && Object.hasOwn(scopes, scope) ? scopes[scope] : undefined;
  return {
    enabled: (nudge?.enabled ?? true) && (own?.enabled ?? true),
    minMinutesBetween: own?.min_minutes_between ?? nudge?.min_minutes_between ?? 30,
    turnsThreshold: own?.turns_threshold ?? nudge?.turns_threshold ?? 20,
    completionMarkers: own?.completion_markers ?? nudge?.completion_markers ?? ["done", "implemented", "merged", "complete"],
  };
}

export function nudgeReason(scope: string): string {
  return (
    `Before finishing: call context_handoff for scope "${scope}" with what you did, what is next, ` +
    `and open questions. Record new decisions with context_write, and anything worth keeping: a lesson ` +
    `(kind lesson), a lasting preference the user stated (kind preference), or a procedure that worked ` +
    `and will recur (kind skill). If you are blocked, log it (kind journal, significance blocker). ` +
    `If nothing material changed since the last handoff, reply "no handoff needed" and stop.`
  );
}

export function evaluateStop(
  prev: SessionState,
  obs: StopObservation,
  config: NudgeConfig,
): NudgeDecision {
  const minGapMs = config.minMinutesBetween * 60_000;
  const state: SessionState = {
    ...prev,
    lastHandoffAt: maxOrNull(prev.lastHandoffAt, obs.latestHandoffAt),
  };

  // 1. Loop guard: never block twice in a row.
  if (state.nudgePending || obs.stopHookActive) {
    return { block: false, state: { ...state, nudgePending: false, lastHead: obs.head } };
  }

  // 2. Count the turn.
  state.turns += 1;

  if (!config.enabled) return { block: false, state };

  // 3. A recent handoff satisfies the nudge.
  if (state.lastHandoffAt !== null && obs.now - state.lastHandoffAt < minGapMs) {
    return { block: false, state: { ...state, turns: 0, lastHead: obs.head } };
  }

  // 4. Triggers.
  const headChanged = obs.head !== null && obs.head !== state.lastHead;
  const manyTurns = state.turns >= config.turnsThreshold;
  const message = (obs.lastAssistantMessage ?? "").toLowerCase();
  const completed = config.completionMarkers.some((m) => message.includes(m.toLowerCase()));
  const triggered = headChanged || manyTurns || completed;

  // 5. Rate limit.
  const nudgedRecently = state.lastNudgeAt !== null && obs.now - state.lastNudgeAt < minGapMs;
  if (triggered && !nudgedRecently) {
    return {
      block: true,
      reason: nudgeReason(state.scope),
      state: { ...state, nudgePending: true, lastNudgeAt: obs.now, turns: 0, lastHead: obs.head },
    };
  }

  return { block: false, state };
}

export function initialSessionState(scope: string, head: string | null): SessionState {
  return { scope, turns: 0, lastHead: head, lastHandoffAt: null, lastNudgeAt: null, nudgePending: false };
}

/**
 * The session's state for `scope` (FR-8). When the session has moved to another scope, the old
 * scope's state is parked and the new scope's is resumed or started, so turns, handoffs and the
 * rate limit stay per scope. `nudgePending` carries over: the loop guard belongs to the session.
 */
export function stateForScope(prev: SessionState, scope: string): SessionState {
  if (prev.scope === scope) return prev;
  const { parked: before = {}, ...current } = prev;
  const parked = { ...before, [current.scope]: current };
  const own = Object.hasOwn(parked, scope) ? parked[scope]! : initialSessionState(scope, null);
  delete parked[scope];
  return { ...own, nudgePending: current.nudgePending, parked };
}

function maxOrNull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}
