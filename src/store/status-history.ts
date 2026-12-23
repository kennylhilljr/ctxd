import type Database from "better-sqlite3";
import { compareHlc } from "../core/hlc.js";
import { LWW_CONTENT_KINDS, type Kind } from "../core/kinds.js";

/**
 * Status history derived from the event log (Spec 7.4, LLD replication v12 7.4.1, #253). Two
 * questions about a concurrent status-part event can only be answered from history, not from the
 * entry's current row: what the entry's status part looked like at the revision the event was
 * written against (so a conflict winner materializes as a delta over its own causal parent, not
 * over whichever provisional winner this node happened to apply first), and which flags are
 * closed (only closers on the surviving winning history close a flag, so closures do not depend
 * on delivery order). Both walk one part's revision chain back through each event's own recorded
 * `parent_revs`, which every status-moving writer sets to the status_rev it read.
 */

export interface StatusState {
  status: string;
  status_before: string | null;
  review_after: string | null;
  approved_by: string | null;
  approved_hlc: string | null;
}

export interface ChainEvent {
  event_id: string;
  rev: string;
  op: string;
  part: string;
  parent_revs: string;
  client_id: string;
  hlc: string;
  payload: string;
  prev: string | null;
}

/** The event holding `rev` and its causal ancestors on that part's chain, newest first. Stops at the create event, at a link this node does not hold, or at a cycle. */
export function revChain(db: Database.Database, entryId: string, rev: string): ChainEvent[] {
  // An embedding event carries its content's rev (Spec 11.2.1) but never holds it.
  const holder = db.prepare("SELECT event_id, rev, op, part, parent_revs, client_id, hlc, payload, prev FROM events WHERE entry_id = ? AND rev = ? AND part != 'embedding'");
  const chain: ChainEvent[] = [];
  const seen = new Set<string>();
  let next: string | undefined = rev;
  while (next !== undefined && !seen.has(next)) {
    seen.add(next);
    const ev = holder.get(entryId, next) as ChainEvent | undefined;
    if (!ev) break;
    chain.push(ev);
    const parents = JSON.parse(ev.parent_revs) as string[];
    next = parents.length === 1 ? parents[0] : undefined;
  }
  return chain;
}

/** An event's payload, or undefined once purge has stripped it (Spec 7.6.6). */
function payloadOf(ev: { payload: string }): Record<string, unknown> | undefined {
  const p = JSON.parse(ev.payload) as Record<string, unknown>;
  return p.purged === true ? undefined : p;
}

/**
 * One status-moving event's effect on the status part, given the state at its parent. Mirrors
 * materialize.ts's fast-forward handlers exactly (they read the same fields from the current row,
 * which equals the parent's state on a fast-forward), so a node applying an event as a conflict
 * winner and a node applying it as a fast-forward reach the same state. Undefined for an op that
 * does not move status_rev.
 */
export function statusDelta(
  s: StatusState,
  e: { op: string; part: string; clientId: string; hlc: string; payload: Record<string, unknown>; prev: Record<string, unknown> | null },
): StatusState | undefined {
  if (e.part === "content") return e.op === "delete" ? { ...s, status: "deleted", status_before: s.status } : undefined;
  if (e.part !== "status") return undefined;
  switch (e.op) {
    case "status": {
      const p = e.payload as { status?: string; review_after?: string | null };
      if (!("status" in p)) return { ...s, review_after: p.review_after ?? null };
      return { ...s, status: p.status as string, status_before: (e.prev as { status?: string } | null)?.status ?? null };
    }
    case "flag":
      // "An entry already flagged gets an additional flag row; its status is unchanged" (SPEC 7.6.1).
      return s.status === "flagged" ? s : { ...s, status: "flagged", status_before: s.status };
    case "unflag":
    case "unquarantine":
      return { ...s, status: s.status_before ?? "active", status_before: null };
    case "resolve":
      return { ...s, status: "active", status_before: null, approved_by: e.clientId, approved_hlc: e.hlc };
    case "quarantine":
      return { ...s, status: "quarantined", status_before: s.status };
    default:
      return undefined;
  }
}

/**
 * The entry's status part as of status revision `rev`, replayed from the create event forward
 * along the recorded parent chain. Undefined when that chain is incomplete here (a missing link,
 * a purged payload, or an op this replay does not model), so the caller can fall back to the
 * current row.
 */
export function statusStateAt(db: Database.Database, entryId: string, rev: string): StatusState | undefined {
  const chain = revChain(db, entryId, rev);
  const root = chain[chain.length - 1];
  if (!root || root.part !== "content" || root.op !== "create") return undefined;
  const created = payloadOf(root) as { status?: string; review_after?: string | null; approved?: boolean } | undefined;
  if (!created || typeof created.status !== "string") return undefined;
  let state: StatusState | undefined = {
    status: created.status,
    status_before: null,
    review_after: created.review_after ?? null,
    approved_by: created.approved ? root.client_id : null,
    approved_hlc: created.approved ? root.hlc : null,
  };
  for (let i = chain.length - 2; i >= 0 && state !== undefined; i--) {
    const ev = chain[i]!;
    const payload = payloadOf(ev);
    if (!payload) return undefined;
    state = statusDelta(state, { op: ev.op, part: ev.part, clientId: ev.client_id, hlc: ev.hlc, payload, prev: ev.prev ? (JSON.parse(ev.prev) as Record<string, unknown>) : null });
  }
  return state;
}

/** The resolution a closing event writes on the flags it closes (SPEC 7.6.1), or undefined for an event that closes none. */
function closerResolution(ev: ChainEvent, payload: Record<string, unknown>): string | undefined {
  if (ev.part === "content" && ev.op === "update") return "edit";
  if (ev.part !== "status") return undefined;
  if (ev.op === "unflag") return "unflagged";
  if (ev.op === "status" && payload.status === "superseded") return "supersede";
  if (ev.op === "status" && payload.status === "archived") return "archive";
  return undefined;
}

/**
 * The open flags a new closing event observes: recorded in its payload as `closes_flags`, so that
 * once it is the final winner it closes exactly these and never a concurrent flag it could not
 * have seen (#253). Sorted so the payload is the same whatever order the rows come back in.
 */
export function openFlagIds(db: Database.Database, entryId: string): string[] {
  return (db.prepare("SELECT flag_id FROM flags WHERE entry_id = ? AND resolved IS NULL ORDER BY flag_id").all(entryId) as { flag_id: string }[]).map((r) => r.flag_id);
}

/**
 * Re-derives `flags.resolved` for one entry from the closers on its winning history: the events on
 * the current status_rev and content_rev chains. A closer that lost a conflict (or was displaced by
 * a later concurrent winner) is not on either chain, so it closes nothing, and a closure it made
 * while it was the provisional winner is undone here. A closer with `closes_flags` closes the
 * flags listed there; an older closer without the field closes the flags whose flag event has a
 * strictly lower HLC, which is what it closed on a single node before replication, so a rebuild
 * keeps today's closed flags closed. When several closers cover a flag, the earliest HLC names the
 * resolution. A purged entry is left alone: purge deletes the entry's flag rows and is terminal (7.6.6).
 */
export function recomputeFlagClosures(db: Database.Database, entryId: string): void {
  const flags = db.prepare("SELECT flag_id, flagged_hlc, resolved FROM flags WHERE entry_id = ?").all(entryId) as {
    flag_id: string;
    flagged_hlc: string;
    resolved: string | null;
  }[];
  if (flags.length === 0) return;
  const entry = db.prepare("SELECT content_rev, status_rev, purged_at FROM entries WHERE entry_id = ?").get(entryId) as
    | { content_rev: string; status_rev: string; purged_at: string | null }
    | undefined;
  if (!entry || entry.purged_at !== null) return;
  const history = [...revChain(db, entryId, entry.status_rev), ...revChain(db, entryId, entry.content_rev)];
  // No log to derive from (the `ctxd show --as-of` scratch replay materializes without one).
  if (history.length === 0) return;

  const closers: { hlc: string; resolution: string; ids: Set<string> | null }[] = [];
  for (const ev of history) {
    const payload = payloadOf(ev);
    if (!payload) continue;
    const resolution = closerResolution(ev, payload);
    if (resolution === undefined) continue;
    const listed = payload.closes_flags;
    const ids = Array.isArray(listed) ? new Set(listed.filter((x): x is string => typeof x === "string")) : null;
    closers.push({ hlc: ev.hlc, resolution, ids });
  }
  closers.sort((x, y) => compareHlc(x.hlc, y.hlc));

  const update = db.prepare("UPDATE flags SET resolved = ? WHERE flag_id = ?");
  for (const flag of flags) {
    const closer = closers.find((c) => (c.ids ? c.ids.has(flag.flag_id) : compareHlc(flag.flagged_hlc, c.hlc) < 0));
    const resolved = closer?.resolution ?? null;
    if (resolved !== flag.resolved) update.run(resolved, flag.flag_id);
  }
}

/** The content part's fields as stored on `entries` (tags as a JSON array string). */
export interface ContentState {
  title: string;
  summary: string;
  body: string;
  tags: string;
}

/** One content update over the state it was written against: absent fields keep their value. Shared with materialize.ts's update handler. */
export function mergeContent(s: ContentState, payload: Record<string, unknown>): ContentState {
  const p = payload as { title?: string; body?: string; summary?: string; tags?: string[] };
  return {
    title: p.title ?? s.title,
    summary: p.summary ?? s.summary,
    body: p.body ?? s.body,
    tags: p.tags !== undefined ? JSON.stringify(p.tags) : s.tags,
  };
}

/**
 * The entry's content part as of content revision `rev`, replayed from the create event along the
 * recorded parent chain (#322), so a content conflict winner materializes over its own causal
 * parent, not over a provisional winner it never saw. Undefined when the chain is incomplete here
 * (a missing link, a purged payload, or an op other than create and update).
 */
export function contentStateAt(db: Database.Database, entryId: string, rev: string): ContentState | undefined {
  const chain = revChain(db, entryId, rev);
  const root = chain[chain.length - 1];
  if (!root || root.part !== "content" || root.op !== "create") return undefined;
  const created = payloadOf(root) as { title?: unknown; summary?: unknown; body?: unknown; tags?: unknown } | undefined;
  if (!created || typeof created.title !== "string" || typeof created.summary !== "string" || typeof created.body !== "string" || !Array.isArray(created.tags)) {
    return undefined;
  }
  let state: ContentState = { title: created.title, summary: created.summary, body: created.body, tags: JSON.stringify(created.tags) };
  for (let i = chain.length - 2; i >= 0; i--) {
    const ev = chain[i]!;
    if (ev.part !== "content" || ev.op !== "update") return undefined;
    const payload = payloadOf(ev);
    if (!payload) return undefined;
    state = mergeContent(state, payload);
  }
  return state;
}

/** The losing content revisions a `ctxd review --approve` sees (reason `conflict`), recorded in its payload as `resolves_siblings` (#322). Sorted, like `closes_flags`. */
export function contentConflictSiblingIds(db: Database.Database, entryId: string): string[] {
  return (
    db.prepare("SELECT event_id FROM entry_siblings WHERE entry_id = ? AND part = 'content' AND reason = 'conflict' ORDER BY event_id").all(entryId) as {
      event_id: string;
    }[]
  ).map((r) => r.event_id);
}

/**
 * Statuses the `conflicted` overlay never replaces: an entry already conflicted, retired from
 * reads, or held by a cleanup state whose own writers key off it (quarantine hides the entry and
 * batch release and revert look for `quarantined`; unflag looks for `flagged`). The conflict shows
 * again once that state is lifted, because the overlay is re-derived after every status event.
 */
const OVERLAY_EXEMPT = new Set(["conflicted", "deleted", "archived", "superseded", "quarantined", "flagged"]);

/**
 * Re-derives the `conflicted` overlay for one entry (Spec 7.4, #322). A content conflict on a
 * non-LWW kind does not move `status_rev`, so instead of writing `conflicted` when the conflict is
 * detected (which a concurrent status event then overwrote, or not, depending on arrival order),
 * the shown status is derived after every content or status event from two converged inputs: the
 * status part replayed at the current `status_rev`, and the content conflict siblings. A sibling
 * is settled by a `resolve` on the winning status chain that lists it in `resolves_siblings`, or,
 * for a resolve written before the field, one with a later HLC than the losing event. While any
 * sibling is unsettled the entry shows `conflicted`, unless its status part is in OVERLAY_EXEMPT
 * (conflicted, deleted, archived, superseded, quarantined or flagged). An entry with no content conflict siblings is left as the
 * status rule made it. Falls back to the current row when the status chain cannot be replayed.
 */
export function recomputeConflictedOverlay(db: Database.Database, entryId: string): void {
  const entry = db.prepare("SELECT kind, status, status_before, status_rev, purged_at FROM entries WHERE entry_id = ?").get(entryId) as
    | { kind: Kind; status: string; status_before: string | null; status_rev: string; purged_at: string | null }
    | undefined;
  if (!entry || entry.purged_at !== null || LWW_CONTENT_KINDS.has(entry.kind)) return;
  const siblings = db
    .prepare(
      "SELECT s.event_id, ev.hlc FROM entry_siblings s JOIN events ev ON ev.event_id = s.event_id WHERE s.entry_id = ? AND s.part = 'content' AND s.reason = 'conflict'",
    )
    .all(entryId) as { event_id: string; hlc: string }[];
  if (siblings.length === 0) return;

  const resolvers: { hlc: string; ids: Set<string> | null }[] = [];
  for (const ev of revChain(db, entryId, entry.status_rev)) {
    if (ev.part !== "status" || ev.op !== "resolve") continue;
    const payload = payloadOf(ev);
    if (!payload) continue;
    const listed = payload.resolves_siblings;
    resolvers.push({ hlc: ev.hlc, ids: Array.isArray(listed) ? new Set(listed.filter((x): x is string => typeof x === "string")) : null });
  }
  const pending = siblings.some((s) => !resolvers.some((r) => (r.ids ? r.ids.has(s.event_id) : compareHlc(s.hlc, r.hlc) < 0)));

  const base = statusStateAt(db, entryId, entry.status_rev);
  // Without a replayable chain the status part under the overlay is unknown: only add the overlay.
  const baseStatus = base?.status ?? entry.status;
  const statusBefore = base ? base.status_before : entry.status_before;
  const status = pending && !OVERLAY_EXEMPT.has(baseStatus) ? "conflicted" : base ? baseStatus : entry.status;
  if (status !== entry.status || statusBefore !== entry.status_before) {
    db.prepare("UPDATE entries SET status = ?, status_before = ? WHERE entry_id = ?").run(status, statusBefore, entryId);
  }
}
