import type Database from "better-sqlite3";
import { decodeHlc, encodeHlc, isCanonicalHlc, type HlcClock } from "../core/hlc.js";

/**
 * How far ahead of this node's wall clock a stored hlc may be and still be merged: 24 hours, far
 * beyond real clock skew between nodes. A stored event further ahead (a peer with a badly wrong
 * clock) is not merged, so it cannot drag every later local timestamp, and with it lease expiry,
 * journal dates and cleanup windows, into the future.
 */
export const MAX_MERGED_HLC_AHEAD_MS = 24 * 60 * 60_000;

/**
 * HLC for a new local event (Spec 7.3): the clock's next timestamp after merging the largest hlc
 * already stored in `events`, deferred (`materialized = 0`) rows included.
 *
 * Every `HlcClock` starts at zero in its process and sync apply never feeds it remote timestamps,
 * so ticking alone lets a node whose wall clock is behind a peer's write an event that sorts
 * before the peer event it causally continues (an update after pulling the create, a release
 * naming the peer's claim). Rebuild replays `ORDER BY hlc` without live apply's deferral, so that
 * inversion could rebuild to a different state. Reading the stored maximum on every allocation,
 * never cached, also covers a restarted process, several clocks in one process, and events pulled
 * through another connection. Events rejected before storage do not raise this bound, events more
 * than MAX_MERGED_HLC_AHEAD_MS ahead of the wall clock are skipped, and events already stored out
 * of causal order are not rewritten.
 */
export function nextEventHlc(db: Database.Database, clock: HlcClock): string {
  const max = maxMergeableHlc(db, clock.wallTime());
  return max ? clock.receive(max) : clock.tick();
}

/**
 * The largest stored canonical hlc whose physical time is at most `wall` + MAX_MERGED_HLC_AHEAD_MS,
 * if any. Sync rejects a malformed hlc before storage; a malformed row already stored (legacy data)
 * is stepped over rather than allowed to make every local write throw.
 */
function maxMergeableHlc(db: Database.Database, wall: number): string | null {
  // Every hlc whose physical part is at most wall + MAX_MERGED_HLC_AHEAD_MS sorts below this bound.
  let below = encodeHlc({ physical: wall + MAX_MERGED_HLC_AHEAD_MS + 1, counter: 0, node: "" });
  const next = db.prepare("SELECT MAX(hlc) AS hlc FROM events WHERE hlc < ?");
  for (;;) {
    const hlc = (next.get(below) as { hlc: string | null } | undefined)?.hlc ?? null;
    if (hlc === null || isCanonicalHlc(hlc)) return hlc;
    below = hlc;
  }
}

/**
 * Upper bound, in ms, for a time window that ends "now" (quarantine and rollback without `until`,
 * Spec 7.6): the wall clock, or the physical time of the largest stored hlc nextEventHlc would merge
 * when that is later. Under skew, nextEventHlc can stamp a local event ahead of this node's wall
 * clock, and an event written a moment ago must still fall inside "everything so far"; an event
 * beyond the merge bound does not stretch the window.
 */
export function windowEndNow(db: Database.Database, now: number): number {
  const max = maxMergeableHlc(db, now);
  return max ? Math.max(now, decodeHlc(max).physical) : now;
}
