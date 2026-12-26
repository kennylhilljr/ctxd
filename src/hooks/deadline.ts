/**
 * The process-wide deadline for one `ctxd hook` call (HK-6, LLD Hooks 9.1). `withDeadline` races
 * a timer, so it cannot interrupt synchronous work such as `execFileSync`; code that blocks the
 * event loop reads the time left from here and bounds itself by it. Unset outside a hook call
 * (for example in `ctxd worker`), where every caller keeps its own default.
 */

import { runInNewContext } from "node:vm";

/** Time kept back after any bounded synchronous call, so the rest of dispatch and process exit still fit inside the cap. */
export const HOOK_EXIT_RESERVE_MS = 150;

let deadlineAt: number | undefined;

/** Sets the absolute deadline (epoch ms) for this process's hook call; undefined clears it. */
export function setHookDeadline(at: number | undefined): void {
  deadlineAt = at;
}

/** Milliseconds left before the deadline (negative once past it), or Infinity when none is set. */
export function remainingHookMs(): number {
  return deadlineAt === undefined ? Infinity : deadlineAt - Date.now();
}

/** `defaultMs`, or less when the deadline leaves less time after the exit reserve. A result <= 0 means "do not start the call". */
export function boundedTimeoutMs(defaultMs: number): number {
  if (deadlineAt === undefined) return defaultMs;
  return Math.min(defaultMs, Math.floor(remainingHookMs() - HOOK_EXIT_RESERVE_MS));
}

/**
 * Runs synchronous `fn` for at most `timeoutMs` (less near the hook deadline), or returns undefined
 * when it ran out of time or threw. A timer cannot stop a backtracking regular expression, but the
 * vm timeout interrupts whatever JavaScript is running, host functions included. The context is
 * there only for that timeout; it isolates nothing. `fn` must be safe to stop halfway.
 */
export function runInterruptible<T>(timeoutMs: number, fn: () => T): T | undefined {
  const timeout = Math.floor(boundedTimeoutMs(timeoutMs));
  if (timeout <= 0) return undefined;
  try {
    return runInNewContext("fn()", { fn }, { timeout }) as T;
  } catch {
    return undefined;
  }
}
