import type Database from "better-sqlite3";
import { revVersion } from "../core/ids.js";
import { compareHlc, decodeHlc } from "../core/hlc.js";
import { LWW_CONTENT_KINDS, type EntryOrigin, type Kind } from "../core/kinds.js";
import { persistOverlaps, scanOverlappingLeases } from "../claims/overlap.js";
import { canonicalJson } from "./idempotency.js";
import { isHumanAuthored } from "./event-author.js";
import { removeFromVecIndex, upsertVecIndex } from "../embed/vec.js";
import { EMBEDDING_DIM, FULL_MODEL_ID } from "../embed/model.js";
import { isValidScopeName, isValidSkillName, isValidSlug, purgedSlug } from "../fsview/paths.js";
import { CtxdError } from "../core/errors.js";
import { syncSignalsForScope } from "../journal/sync.js";
import { INTENT_POLICIES, intentPolicyAt, isPoolDefault, parsePoolDefaults, POOL_DEFAULT_KEYS, type IntentPolicy } from "./snapshot.js";
import { contentStateAt, mergeContent, recomputeConflictedOverlay, recomputeFlagClosures, revChain, statusDelta, statusStateAt, type ChainEvent, type ContentState } from "./status-history.js";

/**
 * Turns one already-appended event into its effect on `entries` and `relations` (SPEC v6
 * section 6, step 7; conflict policies, Spec v8 7.4). Shared by the live write path
 * (store/write.ts), `ctxd rebuild` (store/rebuild.ts) and sync's puller (src/sync/apply.ts), so
 * all three can never materialize an event differently.
 */

export interface EventForMaterialize {
  eventId: string;
  scopeId: string;
  entryId: string;
  op: string;
  part: "content" | "status" | "relations" | "claim" | "meta" | "embedding";
  rev: string;
  clientId: string;
  hlc: string;
  payload: Record<string, unknown>;
  prev: Record<string, unknown> | null;
}

/** A replicated event (Spec 7.3): its own stated parent revision(s), so this is checked for a genuinely concurrent arrival (Spec 7.4) rather than trusted as fast-forward. */
export type ReplicatedEvent = EventForMaterialize & { parentRevs: string[] };

/** The current head revision for a part that can conflict, or undefined for a part with none (relations/meta never reach a conflict check; claim has its own head, `currentClaimHeadFor`, since leases aren't rev-versioned the same way). */
function currentRevFor(db: Database.Database, entryId: string, part: "content" | "status"): string | undefined {
  const column = part === "content" ? "content_rev" : "status_rev";
  const row = db.prepare(`SELECT ${column} AS rev FROM entries WHERE entry_id = ?`).get(entryId) as { rev: string } | undefined;
  return row?.rev;
}

interface ClaimHead {
  /** The current epoch's own claim_hlc: what a renewal or release's parentRevs must match to be a fast-forward. */
  claimHlc: string;
  /** This task's smallest claim_hlc ever, across every epoch: what a genuine conflict is decided against (Spec 7.4). */
  earliestClaimHlc: string;
  /** The row's own `state`/`last_activity_hlc`, needed by the release branch's own-HLC guard (`isStaleByHlc`); fetched here too so that branch doesn't re-query the same row a second time. */
  state: string;
  lastActivityHlc: string;
}

/**
 * The claim state an incoming claim/release must be checked against (Spec 7.3's "head" for the
 * claim part), or undefined only when this task has no lease row at all. Unlike content/status,
 * a claim part's head is checked regardless of the lease's current `state`: `store/claim.ts`'s
 * `claimTask` and `releaseTask` always set a new event's parentRevs to whatever local row exists
 * (active or closed), never empty just because the row happens to be closed, so a renewal,
 * release or proven reclaim's parentRevs always names the live row's own claim_hlc as its parent
 * and fast-forwards through the match check below regardless of state. A claim made in total
 * ignorance of this task's history (parentRevs=[] while a row already exists here) can never
 * match that way, so it always falls through to a genuine conflict, resolved against
 * `earliestClaimHlc` -- deliberately not against whichever HLC it happens to carry relative to a
 * clock it never synced with (found via the N-node partition property suite: a node's own fresh,
 * never-synced claim could otherwise fast-forward in and overwrite an already-resolved,
 * already-released epoch purely because its claim's wall-clock HLC happened to sort later).
 *
 * Returns two different hlcs rather than one, because they answer two different questions.
 * `claimHlc` is the live epoch's own claim_hlc, which is what a renewal or release's own
 * parentRevs names as its parent (fast-forward vs concurrent). `earliestClaimHlc` is this task's
 * smallest claim_hlc ever, across every epoch, not just the current one: a straggler from a
 * long-closed-and-reclaimed epoch must still lose to the task's true earliest claimant once a
 * genuine conflict is confirmed, not to whichever claim happens to be active or most recently
 * closed right now (Spec 7.4's "earliest claim_hlc wins" is not undone by what later happens to
 * the winning side's own state, e.g. a release and reclaim the winner makes before ever learning
 * of the losing side's claim). It never resets, only ever shrinks, deliberately: resetting it at
 * the start of each new epoch was tried and reverted, because which epoch a given node considers
 * "current" when a late, cross-origin claim finally arrives depends on delivery order (per-origin
 * pull batching, Spec 7.1, does not guarantee cross-origin causal order), so two nodes could reset
 * at different points and end up comparing the same late claim against two different values. A
 * value every node agrees on regardless of delivery order has to be monotonic.
 */
function currentClaimHeadFor(db: Database.Database, taskId: string): ClaimHead | undefined {
  const row = db.prepare("SELECT claim_hlc, earliest_claim_hlc, state, last_activity_hlc FROM leases WHERE task_id = ?").get(taskId) as
    | { claim_hlc: string; earliest_claim_hlc: string; state: string; last_activity_hlc: string }
    | undefined;
  if (!row) return undefined;
  return { claimHlc: row.claim_hlc, earliestClaimHlc: row.earliest_claim_hlc, state: row.state, lastActivityHlc: row.last_activity_hlc };
}

/** The shared stale-by-HLC idiom (Spec 7.6.6's purge guard, and the claim-release guard below): true once something has already recorded a result at `referenceHlc` that this `incomingHlc` cannot improve on. */
function isStaleByHlc(incomingHlc: string, referenceHlc: string): boolean {
  return compareHlc(incomingHlc, referenceHlc) <= 0;
}

/** `INSERT OR IGNORE`: the same conflict can be detected more than once via different relay paths (or, for `revert-conflict`, a revert retried after a crash), with no new information the second time. */
export function recordSibling(db: Database.Database, entryId: string, part: string, rev: string, eventId: string, reason: string): void {
  db.prepare("INSERT OR IGNORE INTO entry_siblings (entry_id, part, rev, event_id, reason) VALUES (?, ?, ?, ?, ?)").run(entryId, part, rev, eventId, reason);
}

/** The shared shape of all three conflict policies: record the loser as a sibling, and if the incoming event won, run `applyWinner` to materialize it. */
function resolveConflict(
  db: Database.Database,
  part: "content" | "status" | "claim",
  entryId: string,
  reason: string,
  incomingWins: boolean,
  currentRev: string,
  local: { event_id: string },
  incoming: { eventId: string; rev: string },
  applyWinner: () => void,
): void {
  if (incomingWins) {
    recordSibling(db, entryId, part, currentRev, local.event_id, reason);
    applyWinner();
  } else {
    recordSibling(db, entryId, part, incoming.rev, incoming.eventId, reason);
  }
}

/** Writes one content update merged over `base` (the current row on a fast-forward; the winner's own parent state on a conflict, #322). `current` is the row being replaced, for the FTS index. */
function mergeAndUpdateContent(
  db: Database.Database,
  entryId: string,
  current: ContentState,
  payload: Record<string, unknown>,
  rev: string,
  clientId: string,
  hlc: string,
  skipFts: boolean,
  base: ContentState = current,
): void {
  const merged = mergeContent(base, payload);
  db.prepare(
    "UPDATE entries SET title = ?, summary = ?, body = ?, tags = ?, content_rev = ?, content_version = ?, updated_by = ?, updated_hlc = ? WHERE entry_id = ?",
  ).run(merged.title, merged.summary, merged.body, merged.tags, rev, revVersion(rev), clientId, hlc, entryId);
  if (!skipFts) syncFtsRow(db, entryId, current);
  dropStaleEmbeddings(db, entryId, rev);
}

function isWellFormedVector(p: { model_id: unknown; dim: unknown; vector: unknown } | null): boolean {
  return (
    typeof p === "object" &&
    p !== null &&
    typeof p.model_id === "string" &&
    Number.isInteger(p.dim) &&
    (p.dim as number) > 0 &&
    Array.isArray(p.vector) &&
    p.vector.length === p.dim &&
    p.vector.every((x) => typeof x === "number" && Number.isFinite(x))
  );
}

/**
 * Embeddings describe current content only (Spec 11.2.1): once content moves to `rev`, a vector for
 * any other revision is dropped, so search falls back to full text for this entry until a vector
 * for `rev` arrives, and every node holds the same vectors whatever order content and embedding
 * events reach it in.
 */
function dropStaleEmbeddings(db: Database.Database, entryId: string, rev: string): void {
  const stale = db.prepare("SELECT rowid FROM embeddings WHERE entry_id = ? AND rev != ?").all(entryId, rev) as { rowid: number }[];
  if (stale.length === 0) return;
  for (const row of stale) removeFromVecIndex(db, row.rowid);
  db.prepare("DELETE FROM embeddings WHERE entry_id = ? AND rev != ?").run(entryId, rev);
}

/** Materializes one status/status event: a status change, or a review_after-only change (the Markdown mirror's review date). Shared by the fast-forward path and a conflict's winner, so both apply it identically. */
function applyStatusEvent(db: Database.Database, e: Pick<EventForMaterialize, "entryId" | "rev" | "hlc" | "payload" | "prev">): void {
  const p = e.payload as { status?: string; review_after?: string | null };
  if (!("status" in p)) {
    db.prepare("UPDATE entries SET review_after = ?, status_rev = ?, updated_hlc = ? WHERE entry_id = ?").run(p.review_after ?? null, e.rev, e.hlc, e.entryId);
    return;
  }
  const prevStatus = (e.prev as { status?: string } | null)?.status ?? null;
  db.prepare("UPDATE entries SET status = ?, status_before = ?, status_rev = ?, updated_hlc = ? WHERE entry_id = ?").run(
    p.status,
    prevStatus,
    e.rev,
    e.hlc,
    e.entryId,
  );
  // "...supersede and archive also close open flags with that action as the resolution" (SPEC
  // 7.6.1): derived after every apply by `recomputeFlagClosures` (status-history.ts), not here. A
  // purge deletes the entry's flag rows instead (7.6.6).
}

/**
 * Ops that move status_rev, so Spec 7.4's status rule decides between two concurrent ones (#253).
 * `delete` is a content-part event (7.6.3's revert tombstone) but changes only the status part, and
 * its writer records the status_rev it read as its parent.
 */
function movesStatusRev(e: Pick<EventForMaterialize, "op" | "part">): boolean {
  if (e.part === "content") return e.op === "delete";
  return e.part === "status" && (e.op === "status" || e.op === "flag" || e.op === "unflag" || e.op === "resolve" || e.op === "quarantine" || e.op === "unquarantine");
}

/** A flag row is keyed by its flag event, so a replay or a second delivery path adds it once (SPEC 7.6.1). */
function insertFlagRow(db: Database.Database, e: EventForMaterialize): void {
  const p = e.payload as { flag_id: string; problem: string; reason: string };
  db.prepare("INSERT OR IGNORE INTO flags (flag_id, entry_id, problem, reason, flagged_by, flagged_hlc, resolved) VALUES (?, ?, ?, ?, ?, ?, NULL)").run(
    p.flag_id,
    e.entryId,
    p.problem,
    p.reason,
    e.clientId,
    e.hlc,
  );
}

/**
 * A conflict winner's whole status part (Spec 7.4 decides per part, not per field; #253): the
 * winner applied as a delta over the state at its own causal parent, never over a provisional
 * winner it never saw. So a review_after-only event that wins carries its parent's status, and an
 * unflag or unquarantine that wins restores the status_before its own history recorded. Falls back
 * to the current-row handler only when this node cannot replay the parent chain.
 */
function applyStatusWinner(db: Database.Database, e: ReplicatedEvent, skipFts: boolean): void {
  const parent = e.parentRevs.length === 1 ? statusStateAt(db, e.entryId, e.parentRevs[0]!) : undefined;
  const state = parent && statusDelta(parent, e);
  if (!state) {
    applyEventCore(db, e, skipFts);
    return;
  }
  db.prepare(
    "UPDATE entries SET status = ?, status_before = ?, review_after = ?, approved_by = ?, approved_hlc = ?, status_rev = ?, updated_hlc = ? WHERE entry_id = ?",
  ).run(state.status, state.status_before, state.review_after, state.approved_by, state.approved_hlc, e.rev, e.hlc, e.entryId);
  if (e.op === "flag") insertFlagRow(db, e);
}

interface Fork {
  /** The local events after the fork, newest first: the losers when the incoming branch wins. */
  displaced: ChainEvent[];
  /** The first event the local branch took after the fork. */
  localSide: { hlc: string; payload: string };
  /** The first event the incoming branch took after the fork. */
  incomingSide: { hlc: string; payload: Record<string, unknown> };
}

/**
 * Fork choice (#253, #322): the two branches of one part are compared at their fork point, by the
 * first event each took after it, so a fork is decided the same way whichever branch's events a
 * node applied first and however many events either branch has since added. When the incoming
 * branch wins, every local event after the fork is displaced and kept as a sibling, so both nodes
 * keep the same losers. Without a common ancestor on record, the incoming event is compared with
 * the head. Undefined when `currentRev` has no recorded event here.
 */
function forkChoice(db: Database.Database, e: ReplicatedEvent, currentRev: string): Fork | undefined {
  const localChain = revChain(db, e.entryId, currentRev);
  const head = localChain[0];
  if (!head) return undefined;
  const incomingChain = e.parentRevs.length === 1 ? revChain(db, e.entryId, e.parentRevs[0]!) : [];
  const incomingRevs = new Set(incomingChain.map((x) => x.rev));
  const forkIdx = localChain.findIndex((x) => incomingRevs.has(x.rev));
  if (forkIdx <= 0) return { displaced: [head], localSide: head, incomingSide: e };
  const forkRev = localChain[forkIdx]!.rev;
  const j = incomingChain.findIndex((x) => x.rev === forkRev);
  const incomingSide = j > 0 ? { hlc: incomingChain[j - 1]!.hlc, payload: JSON.parse(incomingChain[j - 1]!.payload) as Record<string, unknown> } : e;
  return { displaced: localChain.slice(0, forkIdx), localSide: localChain[forkIdx - 1]!, incomingSide };
}

/**
 * Spec 7.4: "Status (all kinds)": a human-client event wins; otherwise the later HLC wins. The loser is kept as a sibling.
 * "Human" is read only from each event's own `author` field (src/store/event-author.ts), never from this node's
 * `clients` table: clients do not replicate, so a local lookup would make each node favor only its own human and
 * the nodes would never converge (#198). An event without the field (written before schema 29) is not human.
 */
function applyStatusConflict(db: Database.Database, e: ReplicatedEvent, currentStatusRev: string, skipFts: boolean): void {
  if (e.op === "flag") {
    // A flag row is additive whether or not the flag wins the status part (#253): losing decides
    // only the entry's status, and an open `unsafe` flag keeps excluding the entry from search.
    insertFlagRow(db, e);
    // A flag written on an entry that was already flagged never moved status_rev on its own node
    // (SPEC 7.6.1), so it has no status change to contend with.
    const parent = e.parentRevs.length === 1 ? statusStateAt(db, e.entryId, e.parentRevs[0]!) : undefined;
    if (parent?.status === "flagged") return;
  }
  const fork = forkChoice(db, e, currentStatusRev);
  if (!fork) return; // defensive: the rev this entry claims to hold has no recorded event; nothing safe to compare against
  const { displaced, localSide, incomingSide } = fork;
  const incomingHuman = isHumanAuthored(incomingSide.payload);
  const localHuman = isHumanAuthored(JSON.parse(localSide.payload));
  const incomingWins = incomingHuman !== localHuman ? incomingHuman : compareHlc(incomingSide.hlc, localSide.hlc) > 0;

  // A losing quarantine keeps its batch-level records (batch_members, the claim suspend event):
  // only the entry's status follows the winner, and the loser is kept as a sibling (#253).
  if (incomingWins) {
    for (const ev of displaced) recordSibling(db, e.entryId, "status", ev.rev, ev.event_id, "lww");
    applyStatusWinner(db, e, skipFts);
  } else {
    recordSibling(db, e.entryId, "status", e.rev, e.eventId, "lww");
  }
}

/**
 * Spec 7.4: "Content of status, brief" is last-writer-wins (reason `lww`, surfaced in
 * `ctxd review` as auto-resolved); every other mutable kind is conflicted (reason `conflict`),
 * with both revisions kept and the head at the higher HLC so reads still work. The branches are
 * compared by fork choice, like the status part (#322): the first content event each took after
 * the common ancestor decides, by HLC, and when the incoming branch wins every displaced local
 * edit is kept as a sibling, so every node records the same losers for an edit chain. The winner
 * is merged over its own parent's content. The `conflicted` status is not written here: it is
 * derived from these siblings after apply (`recomputeConflictedOverlay`), so it does not race
 * status events. A human clears it with `ctxd review --approve` (src/store/review.ts), whose
 * `resolve` records the siblings it saw.
 */
function applyContentConflict(db: Database.Database, e: ReplicatedEvent, currentContentRev: string, skipFts: boolean): void {
  const entry = db.prepare("SELECT kind, title, summary, body, tags FROM entries WHERE entry_id = ?").get(e.entryId) as
    | { kind: Kind; title: string; summary: string; body: string; tags: string }
    | undefined;
  const fork = entry && forkChoice(db, e, currentContentRev);
  if (!entry || !fork) return;
  const reason = LWW_CONTENT_KINDS.has(entry.kind) ? "lww" : "conflict";

  // The winning edit's flag closures (SPEC 7.6.1) are derived after apply, from the winning
  // content chain, by `recomputeFlagClosures`; a losing edit closes nothing.
  if (compareHlc(fork.incomingSide.hlc, fork.localSide.hlc) > 0) {
    for (const ev of fork.displaced) recordSibling(db, e.entryId, "content", ev.rev, ev.event_id, reason);
    const parent = e.parentRevs.length === 1 ? contentStateAt(db, e.entryId, e.parentRevs[0]!) : undefined;
    mergeAndUpdateContent(db, e.entryId, entry, e.payload, e.rev, e.clientId, e.hlc, skipFts, parent ?? entry);
  } else {
    recordSibling(db, e.entryId, "content", e.rev, e.eventId, reason);
  }
}

/** The claim UPSERT (Spec 7.5.3): a fresh claim, a renewal, a take-over, or (via `applyClaimConflict`) the winning side of a concurrent-claim race. Shared so there is exactly one place that writes `leases` for a `claim` op. */
function upsertLease(db: Database.Database, e: EventForMaterialize): void {
  const p = e.payload as {
    holder: string;
    paths: string[] | null;
    ttl_minutes: number;
    session_ref: string | null;
    base_head: string | null;
    taken_over_from: string | null;
    tentative?: boolean;
  };
  const expiresAt = new Date(decodeHlc(e.hlc).physical + p.ttl_minutes * 60_000).toISOString();
  db.prepare(
    `INSERT INTO leases (task_id, scope_id, holder, state, paths, claim_event, claim_hlc, earliest_claim_hlc, session_ref, base_head, expires_at, last_activity_hlc, tentative, taken_over_by)
     VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (task_id) DO UPDATE SET
       scope_id = excluded.scope_id, holder = excluded.holder, state = 'active', paths = excluded.paths,
       claim_event = excluded.claim_event, claim_hlc = excluded.claim_hlc,
       earliest_claim_hlc = MIN(leases.earliest_claim_hlc, excluded.earliest_claim_hlc),
       session_ref = excluded.session_ref,
       base_head = excluded.base_head, expires_at = excluded.expires_at, last_activity_hlc = excluded.last_activity_hlc,
       tentative = excluded.tentative, released_at = NULL, changed_files = NULL, drift = NULL, lost_by = NULL,
       taken_over_by = excluded.taken_over_by`,
  ).run(
    e.entryId,
    e.scopeId,
    p.holder,
    p.paths !== null ? JSON.stringify(p.paths) : null,
    e.eventId,
    e.hlc,
    e.hlc,
    p.session_ref,
    p.base_head,
    expiresAt,
    e.hlc,
    p.tentative ? 1 : 0,
    p.taken_over_from,
  );
  // A renewal of this claim may already be stored (delivery order, a fork decided late, a replay).
  foldRenewals(db, e.entryId, leaseClaim(db, e.entryId), e.hlc);
}

/** Claim fields an automatic renewal repeats unchanged; one that differs is not a renewal of that claim. */
const RENEWAL_FIXED_FIELDS = ["holder", "paths", "ttl_minutes", "session_ref", "base_head"] as const;

/** The current lease's claim event, which decides what renews it. */
interface LeaseClaim {
  expires_at: string;
  hlc: string;
  scope_id: string;
  client_id: string;
  origin_node: string;
  session_ref: string | null;
  payload: string;
}

function leaseClaim(db: Database.Database, taskId: string): LeaseClaim | undefined {
  return db
    .prepare(
      `SELECT l.expires_at, e.hlc, e.scope_id, e.client_id, e.origin_node, e.session_ref, e.payload
       FROM leases l JOIN events e ON e.event_id = l.claim_event WHERE l.task_id = ?`,
    )
    .get(taskId) as LeaseClaim | undefined;
}

const ttlMsOf = (claim: LeaseClaim): number => (JSON.parse(claim.payload) as { ttl_minutes: number }).ttl_minutes * 60_000;

/**
 * Moves the lease on from its current expiry through the automatic renewals stored for its claim
 * (LLD Claims v3 7.5.3) from `fromHlc` on, in HLC order.
 *
 * A renewal counts only when it is later than the claim, comes from the claim's own session, client
 * and origin node, repeats the claim's fixed fields, and was made before the expiry reached so far,
 * so none can revive an expired claim. Renewals are not in the claim lineage: `claim_hlc` and
 * `claim_event` stay, and a release, take-over or re-claim always stands.
 */
function foldRenewals(db: Database.Database, taskId: string, claim: LeaseClaim | undefined, fromHlc: string): void {
  if (!claim || claim.session_ref === null) return;
  const fixedFields = (payload: string): string => {
    const p = JSON.parse(payload) as Record<string, unknown>;
    return canonicalJson(RENEWAL_FIXED_FIELDS.map((field) => p[field] ?? null));
  };
  const expected = fixedFields(claim.payload);
  const ttlMs = ttlMsOf(claim);
  let expiresAt = Date.parse(claim.expires_at);
  const renewals = db
    .prepare(
      `SELECT hlc, payload FROM events
       WHERE entry_id = @taskId AND hlc >= @fromHlc AND hlc > @claimHlc AND part = 'claim' AND op = 'claim'
         AND scope_id = @scope_id AND client_id = @client_id AND origin_node = @origin_node AND session_ref = @session_ref
         AND json_extract(payload, '$.renewal_of') = @claimHlc
       ORDER BY hlc`,
    )
    .iterate({
      taskId,
      fromHlc,
      claimHlc: claim.hlc,
      scope_id: claim.scope_id,
      client_id: claim.client_id,
      origin_node: claim.origin_node,
      session_ref: claim.session_ref,
    }) as IterableIterator<{ hlc: string; payload: string }>;
  let last: string | undefined;
  for (const renewal of renewals) {
    const madeAt = decodeHlc(renewal.hlc).physical;
    if (madeAt > expiresAt) break; // expired here, and every later renewal is later still
    if (fixedFields(renewal.payload) !== expected) continue;
    expiresAt = madeAt + ttlMs;
    last = renewal.hlc;
  }
  if (last === undefined) return;
  // A released lease keeps its release as the last activity, whichever event arrived first.
  db.prepare(
    "UPDATE leases SET expires_at = ?, last_activity_hlc = CASE WHEN state = 'active' THEN MAX(last_activity_hlc, ?) ELSE last_activity_hlc END WHERE task_id = ?",
  ).run(new Date(expiresAt).toISOString(), last, taskId);
}

/**
 * Applies one stored renewal without ever reading the renewals before it: a hook cannot interrupt
 * this, and the history of a long claim is long. The lease expires one TTL after its last extension
 * (the claim, or the last renewal that counted), which leaves two cases:
 *
 * - This renewal is older than that extension. It changes nothing: every valid renewal up to the
 *   extension already counted, and the expiry depends only on the last one.
 * - Otherwise the current expiry is the one reached before this renewal, so the fold goes on from
 *   it, through any stored later renewal that this one makes count.
 */
function applyRenewal(db: Database.Database, e: EventForMaterialize): void {
  const claim = leaseClaim(db, e.entryId);
  if (!claim || claim.hlc !== e.payload.renewal_of || compareHlc(e.hlc, claim.hlc) <= 0) return;
  const extendedAt = Date.parse(claim.expires_at) - ttlMsOf(claim);
  if (decodeHlc(e.hlc).physical < extendedAt) return;
  foldRenewals(db, e.entryId, claim, e.hlc);
}

/** Whether this claim event is an automatic renewal (LLD Claims v3 7.5.3) rather than a step in the claim lineage. */
function isRenewal(e: EventForMaterialize): boolean {
  return typeof e.payload.renewal_of === "string";
}

/**
 * Spec 7.4: "Concurrent claims on one task: the earliest claim_hlc wins." Only reached via
 * `applyReplicatedEvent` once its parentRevs-vs-current-head check has already confirmed a
 * mismatch: claim.ts's own CLAIM_HELD/CLAIM_STALE checks never let a local claim write a parent
 * that mismatches the live lease, so this is always a genuinely concurrent claim made offline,
 * unaware of the other. Earliest wins on every node regardless of which claim it applies first
 * here (the convergence property, 7.3); whichever claim is not earliest never becomes active,
 * and is recorded as a lost sibling (entry_siblings, reason "lost") instead, so it can be
 * surfaced to its own holder later without the single leases row needing to represent both
 * outcomes.
 */
function applyClaimConflict(db: Database.Database, e: ReplicatedEvent, earliestClaimHlc: string): void {
  const local = db.prepare("SELECT claim_event, claim_hlc FROM leases WHERE task_id = ?").get(e.entryId) as
    | { claim_event: string; claim_hlc: string }
    | undefined;
  if (!local) return; // defensive: `currentClaimHeadFor` just reported this HLC, so its row should exist
  // A claim made in ignorance of this task's history (no parent) is decided against
  // `earliestClaimHlc` (the smallest claim_hlc this task has ever contended, Spec 7.4), not the
  // current epoch's own `claim_hlc`: a straggler from a closed-and-reclaimed epoch must still lose
  // to the task's true earliest claimant, not to whatever the current epoch happens to be. A claim
  // that names a parent continues that claim, so it competes only with the other continuation of
  // the same parent on the current lineage (LLD Claims v2 7.5.7). The *recorded* loser, when the
  // incoming side wins, is still the current epoch's own claim (`local.claim_hlc`/`claim_event`):
  // that is the actual row being evicted.
  const parent = e.parentRevs.length === 1 ? e.parentRevs[0] : undefined;
  const incomingWins =
    parent === undefined ? compareHlc(e.hlc, earliestClaimHlc) <= 0 : winsLineageFork(db, e.entryId, local.claim_event, parent, e.hlc);
  resolveConflict(db, "claim", e.entryId, "lost", incomingWins, local.claim_hlc, { event_id: local.claim_event }, { eventId: e.eventId, rev: e.hlc }, () => {
    upsertLease(db, e);
    recordClaimOverlaps(db, e);
  });
}

/**
 * LLD Claims v2 7.5.7: an incoming claim naming `parentHlc` forks the claim lineage at that
 * parent when the current lineage already continues it with a different claim (a renewal on one
 * node and, on another, a human override release followed by a reclaim, both naming the same
 * parent before either synced). Walks the current lineage back from its head claim event through
 * each claim's own recorded parent, and returns true when the lineage's child of `parentHlc`
 * exists and is later than the incoming claim, so the incoming claim wins the fork. Earliest
 * claim_hlc wins at each fork (Spec 7.4), and a decided fork is never reopened by a later arrival,
 * so every node reaches the same lineage whatever order it applies the two continuations in. A
 * parent that is not on the current lineage belongs to a branch that has already lost a fork, so
 * the incoming claim loses too.
 */
function winsLineageFork(db: Database.Database, taskId: string, headClaimEvent: string, parentHlc: string, incomingHlc: string): boolean {
  const claimByEvent = db.prepare("SELECT hlc, parent_revs FROM events WHERE event_id = ?");
  // No `materialized` filter: every claim on the lineage was applied to become part of it, and
  // `ctxd rebuild` replays rows still marked deferred before it clears that flag.
  const claimByHlc = db.prepare("SELECT event_id FROM events WHERE entry_id = ? AND part = 'claim' AND op = 'claim' AND hlc = ?");
  const seen = new Set<string>();
  let eventId: string | undefined = headClaimEvent;
  while (eventId !== undefined && !seen.has(eventId)) {
    seen.add(eventId);
    const row = claimByEvent.get(eventId) as { hlc: string; parent_revs: string } | undefined;
    if (!row) return false;
    const parents = JSON.parse(row.parent_revs) as string[];
    if (parents.length !== 1) return false; // reached the lineage root without meeting `parentHlc`
    if (parents[0] === parentHlc) return compareHlc(incomingHlc, row.hlc) < 0;
    eventId = (claimByHlc.get(taskId, parents[0]) as { event_id: string } | undefined)?.event_id;
  }
  return false;
}

/**
 * Spec 7.4's other concurrent-claim case: write intent overlapping an already-active claim on a
 * DIFFERENT task. Only reached from `applyReplicatedEvent` (sync, or `ctxd rebuild` replaying a
 * historical sync-originated claim): a local claim already ran this same check synchronously
 * (claim.ts, via the same `scanOverlappingLeases`) and returned it straight to the caller, so a
 * local claim's own overlaps are never persisted here.
 */
function recordClaimOverlaps(db: Database.Database, e: EventForMaterialize): void {
  const p = e.payload as { paths: string[] | null };
  const { overlaps } = scanOverlappingLeases(db, e.scopeId, e.entryId, p.paths ?? undefined, e.hlc);
  if (overlaps.length === 0) return;
  persistOverlaps(db, e.entryId, e.hlc, (hlc) => intentPolicyAt(db, e.scopeId, hlc), overlaps, "sync");
}

interface CreatePayload {
  kind: string;
  slug: string;
  title: string;
  summary: string;
  body: string;
  tags: string[];
  status: string;
  significance?: string | null;
  skill_name?: string | null;
  confirmed_by_user?: boolean;
  review_after?: string | null;
  supersedes?: string | null;
  approved?: boolean; // true only for an auto-accept review rule match (W5.1); never for a kind's unreviewed default status
  origin?: EntryOrigin | null; // W7's entries.origin: set by a trusted internal caller, never by an agent
}

export interface ApplyEventOptions {
  /** Skip the incremental per-event FTS sync. `ctxd rebuild` sets this and does one bulk FTS5 rebuild instead. */
  skipFts?: boolean;
  /**
   * Skip the per-event `signals` refresh (Spec 11.4). `ctxd rebuild` sets this and recomputes
   * every touched scope once at the end; the `ctxd show --as-of` scratch replay sets it because
   * its throwaway database has no signals to keep.
   */
  skipSignals?: boolean;
  /**
   * Collect the scope instead of refreshing it now (#270): `syncSignalsForScope` recomputes a whole
   * scope from current state, so refreshing once after a batch gives the same rows as refreshing
   * after every event in it. The caller owns the set, uses it for one database only, and must
   * refresh every collected scope before the transaction that applied the events commits.
   * Ignored when `skipSignals` is set.
   */
  signalScopes?: Set<string>;
  /**
   * Every event of the replay is already stored (`ctxd rebuild`). A claim then takes all its
   * automatic renewals into account when it becomes the lease, so replaying each one is skipped
   * instead of reading the history again.
   */
  historyStored?: boolean;
}

/** Event parts that can change a scope's signals: entries' status/significance, relations, flags and purge. Claim, embedding and acl events cannot. */
function affectsSignals(e: EventForMaterialize): boolean {
  return e.part === "content" || e.part === "status" || e.part === "relations" || (e.part === "meta" && e.op === "purge");
}

/** Spec 11.4: "the `signals` table is materialized during apply, so every node derives the same rows from the same events." */
function refreshSignals(db: Database.Database, e: EventForMaterialize, opts: ApplyEventOptions): void {
  if (opts.skipSignals || !affectsSignals(e)) return;
  if (opts.signalScopes) opts.signalScopes.add(e.scopeId);
  else syncSignalsForScope(db, e.scopeId);
}

/**
 * Apply a trusted event: the caller already read the current head and is building the next
 * revision from it (the live write path, store/write.ts; `ctxd review`'s resolve), so this is
 * fast-forward by construction and never runs a conflict check. A caller that cannot make that
 * guarantee (`ctxd rebuild`, sync's puller) calls `applyReplicatedEvent` instead: the choice of
 * entry point, not an optional field on a shared type, is what decides whether a conflict check
 * runs, so a future caller cannot silently skip it by forgetting to pass something.
 */
export function applyEvent(db: Database.Database, e: EventForMaterialize, opts: ApplyEventOptions = {}): void {
  if (isPurgedNoOp(e)) return;
  applyEventCore(db, e, opts.skipFts ?? false);
  deriveFromHistory(db, e);
  refreshSignals(db, e, opts);
}

/**
 * After any content or status event: flags open and close as the winning history says (SPEC
 * 7.6.1, #253), and the `conflicted` overlay follows the content siblings and the winning status
 * history (Spec 7.4, #322). Purge deletes its flag rows itself.
 */
function deriveFromHistory(db: Database.Database, e: EventForMaterialize): void {
  if (e.part !== "content" && e.part !== "status") return;
  recomputeFlagClosures(db, e.entryId);
  recomputeConflictedOverlay(db, e.entryId);
}

/** Apply a possibly-concurrent event (Spec 7.3, 7.4): checks `parentRevs` against the current head for content/status/claim parts and resolves a genuine conflict before falling through to the same core every other event goes through. */
export function applyReplicatedEvent(db: Database.Database, e: ReplicatedEvent, opts: ApplyEventOptions = {}): void {
  if (isPurgedNoOp(e)) return;
  if (opts.historyStored && e.part === "claim" && e.op === "claim" && isRenewal(e)) return;
  applyReplicatedEventInner(db, e, opts.skipFts ?? false);
  deriveFromHistory(db, e);
  refreshSignals(db, e, opts);
}

function applyReplicatedEventInner(db: Database.Database, e: ReplicatedEvent, skipFts: boolean): void {

  if (e.part === "content" && e.op === "update") {
    const current = currentRevFor(db, e.entryId, "content");
    if (current !== undefined && !(e.parentRevs.length === 1 && e.parentRevs[0] === current)) {
      applyContentConflict(db, e, current, skipFts);
      return;
    }
  } else if (movesStatusRev(e)) {
    // Every op that moves status_rev gets the same check (#253). Only a status/status event with no
    // stated parent is treated as concurrent, as before; the other ops gained the check here, and
    // one of theirs without a parent predates recorded parents, so it applies as it always did.
    const current = currentRevFor(db, e.entryId, "status");
    const checked = e.op === "status" || e.parentRevs.length > 0;
    if (checked && current !== undefined && !(e.parentRevs.length === 1 && e.parentRevs[0] === current)) {
      applyStatusConflict(db, e, current, skipFts);
      return;
    }
  } else if (e.part === "claim" && e.op === "claim" && !isRenewal(e)) {
    const current = currentClaimHeadFor(db, e.entryId);
    if (current !== undefined && !(e.parentRevs.length === 1 && e.parentRevs[0] === current.claimHlc)) {
      applyClaimConflict(db, e, current.earliestClaimHlc);
      return;
    }
    // A legitimate continuation (renewal, take-over, or a brand-new claim with no prior lease),
    // not a race: materialize normally, then check it against OTHER active tasks' write intent.
    // That overlap check only runs here (sync, or a rebuild replaying a historical sync-originated
    // claim), never for a local claim, which already ran the identical check synchronously in
    // claim.ts and returned it straight to the caller.
    applyEventCore(db, e, skipFts);
    recordClaimOverlaps(db, e);
    return;
  } else if (e.part === "claim" && e.op === "release") {
    const current = currentClaimHeadFor(db, e.entryId);
    if (current === undefined || !(e.parentRevs.length === 1 && e.parentRevs[0] === current.claimHlc)) {
      // Stale: this release targets a claim already superseded by a later claim or take-over
      // (or none is active at all). `decide` only routes a release here once it has already
      // confirmed the mismatch, so there is nothing left to do but leave the current lease alone.
      return;
    }
    if (current.state !== "active" && isStaleByHlc(e.hlc, current.lastActivityHlc)) {
      // A second, racing release of the same still-active epoch (Spec 7.4): two different holders
      // can each release the same claim while partitioned (its own holder, and a human override
      // elsewhere), both naming the same claim_hlc as their parent and so both passing the match
      // above regardless of delivery order. Only the later-hlc release's own payload
      // (released_at/changed_files/drift) may win, deterministically on every node -- the same rule
      // the purge handler's own-HLC guard already applies below. Found via the N-node partition
      // property suite: without this, whichever release a node happened to apply LAST simply
      // overwrote the fields, so two nodes that received the same pair of releases in different
      // orders disagreed about which one's details survived.
      return;
    }
  }

  applyEventCore(db, e, skipFts);
}

// Purge rewrites every stored non-purge event for the entry to {"purged": true} (SPEC 7.6.6 step 2);
// replaying one of those neutered events (e.g. a rebuild after a purge) must not try to
// materialize a create/update/etc with no real payload. No purge event's payload is ever
// rewritten, so this never short-circuits the purge handler in applyEventCore below.
// Fixed in SPEC-v7 (was an M1 gap): a rebuild after a purge used to leave the entry absent from
// `entries`, since the create event that would normally insert the row is one of the neutered
// ones. The purge handler now UPSERTs using scope_id/kind/slug carried in its own event payload,
// so it reconstructs the stub row whether or not the create event ran first.
function isPurgedNoOp(e: EventForMaterialize): boolean {
  return (e.payload as { purged?: boolean }).purged === true;
}

function applyEventCore(db: Database.Database, e: EventForMaterialize, skipFts: boolean): void {
  if (e.part === "content" && e.op === "create") {
    const p = e.payload as unknown as CreatePayload;
    // Slugs and skill names become path segments in the ctxd:// view and the Markdown mirror, so
    // a replicated create carrying "../" is rejected, not stored (issue 68). Throwing rolls back
    // the whole apply transaction, so the event is never recorded.
    if (!isValidSlug(p.slug)) throw new CtxdError("VALIDATION", `materialize: invalid slug on create for entry ${e.entryId}`);
    if ((p.kind === "skill" || p.skill_name != null) && !isValidSkillName(p.skill_name)) {
      throw new CtxdError("VALIDATION", `materialize: invalid skill name on create for entry ${e.entryId}`);
    }
    db.prepare(
      `INSERT INTO entries (
         entry_id, scope_id, kind, slug, significance, skill_name, title, summary, body, tags,
         content_rev, content_version, status, status_rev, relations_rev, review_after,
         confirmed_by_user, supersedes, approved_by, approved_hlc, created_by, updated_by, created_hlc, updated_hlc, origin
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      e.entryId,
      e.scopeId,
      p.kind,
      p.slug,
      p.significance ?? null,
      p.skill_name ?? null,
      p.title,
      p.summary,
      p.body,
      JSON.stringify(p.tags),
      e.rev,
      p.status,
      e.rev,
      e.rev,
      p.review_after ?? null,
      p.confirmed_by_user ? 1 : 0,
      p.supersedes ?? null,
      p.approved ? e.clientId : null,
      p.approved ? e.hlc : null,
      e.clientId,
      e.clientId,
      e.hlc,
      e.hlc,
      // Carried in the create payload, so replication and `ctxd rebuild` preserve provenance for
      // free: both replay create events through this same function (W7's entries.origin).
      // Canonical, not plain JSON.stringify: the stored event payload is itself canonical, so a
      // live write and a rebuild from the log must serialize this column identically or the two
      // differ byte-for-byte (which `dumpHash`-style state comparisons would report as drift).
      p.origin ? canonicalJson(p.origin) : null,
    );
    if (!skipFts) syncFtsRow(db, e.entryId, null);
    return;
  }

  if (e.part === "content" && e.op === "update") {
    const current = db.prepare("SELECT title, summary, body, tags FROM entries WHERE entry_id = ?").get(e.entryId) as
      | { title: string; summary: string; body: string; tags: string }
      | undefined;
    if (!current) throw new Error(`materialize: update for missing entry ${e.entryId}`);
    mergeAndUpdateContent(db, e.entryId, current, e.payload, e.rev, e.clientId, e.hlc, skipFts);
    // "Edit... also close[s] open flags with that action as the resolution" (SPEC 7.6.1): derived
    // after apply by `recomputeFlagClosures`, from the flags this edit observed.
    return;
  }

  if (e.part === "status" && e.op === "status") {
    applyStatusEvent(db, e);
    return;
  }

  if (e.part === "relations" && e.op === "relate") {
    const p = e.payload as { type: string; ref: string; note?: string | null; link_id: string };
    db.prepare("INSERT INTO relations (link_id, entry_id, type, target, note, added_event) VALUES (?, ?, ?, ?, ?, ?)").run(
      p.link_id,
      e.entryId,
      p.type,
      p.ref,
      p.note ?? null,
      e.eventId,
    );
    db.prepare("UPDATE entries SET relations_rev = ? WHERE entry_id = ?").run(e.rev, e.entryId);
    return;
  }

  if (e.part === "status" && e.op === "flag") {
    insertFlagRow(db, e);
    // "An entry already flagged gets an additional flag row; its status is unchanged" (SPEC 7.6.1):
    // only the first open flag moves status to 'flagged', preserving the original status_before.
    // Decided on the status part, not on the derived `conflicted` overlay (#322): a node that shows
    // the overlay and one that does not yet must agree on whether this flag moves status_rev.
    const row = db.prepare("SELECT status, status_rev FROM entries WHERE entry_id = ?").get(e.entryId) as { status: string; status_rev: string };
    const status = row.status === "conflicted" ? (statusStateAt(db, e.entryId, row.status_rev)?.status ?? row.status) : row.status;
    if (status !== "flagged") {
      db.prepare("UPDATE entries SET status = 'flagged', status_before = ?, status_rev = ?, updated_hlc = ? WHERE entry_id = ?").run(
        status,
        e.rev,
        e.hlc,
        e.entryId,
      );
    }
    return;
  }

  if (e.part === "claim" && e.op === "claim") {
    if (isRenewal(e)) applyRenewal(db, e);
    else upsertLease(db, e);
    return;
  }

  if (e.part === "claim" && e.op === "release") {
    const p = e.payload as { changed_files: string[] | null; drift: string[] | null };
    db.prepare(
      "UPDATE leases SET state = 'released', released_at = ?, changed_files = ?, drift = ?, last_activity_hlc = ? WHERE task_id = ?",
    ).run(
      new Date(decodeHlc(e.hlc).physical).toISOString(),
      p.changed_files !== null ? JSON.stringify(p.changed_files) : null,
      p.drift !== null ? JSON.stringify(p.drift) : null,
      e.hlc,
      e.entryId,
    );
    return;
  }

  if (e.part === "status" && e.op === "unflag") {
    const current = db.prepare("SELECT status_before FROM entries WHERE entry_id = ?").get(e.entryId) as { status_before: string | null };
    // status_before should always be set once an entry is flagged; the fallback only guards
    // against replaying a malformed or hand-crafted event, never a real unflag of a live entry.
    const restored = current.status_before ?? "active";
    db.prepare("UPDATE entries SET status = ?, status_before = NULL, status_rev = ?, updated_hlc = ? WHERE entry_id = ?").run(
      restored,
      e.rev,
      e.hlc,
      e.entryId,
    );
    // Closes the flags this unflag observed: derived after apply by `recomputeFlagClosures`.
    return;
  }

  if (e.part === "status" && e.op === "resolve") {
    // `ctxd review --approve` (SPEC 7.4's "a resolve event... clears it", for both a proposed
    // entry awaiting review and, once M3's sync lands, a conflicted one): always lands on
    // 'active'. Unlike unflag, there is no status_before to restore from. This is the human
    // approving the entry (review.ts's resolveEntry checks vendor === 'human'), so it also
    // records approved_by/approved_hlc (W5.1).
    db.prepare(
      "UPDATE entries SET status = 'active', status_before = NULL, status_rev = ?, updated_hlc = ?, approved_by = ?, approved_hlc = ? WHERE entry_id = ?",
    ).run(e.rev, e.hlc, e.clientId, e.hlc, e.entryId);
    return;
  }

  if (e.part === "status" && e.op === "quarantine") {
    // Mirrors the flag branch's status_before/restore pattern (SPEC 7.6.2 step 3): record the
    // status being left behind so release (unquarantine) or revert can put it back.
    const current = db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(e.entryId) as { status: string };
    db.prepare("UPDATE entries SET status = 'quarantined', status_before = ?, status_rev = ?, updated_hlc = ? WHERE entry_id = ?").run(
      current.status,
      e.rev,
      e.hlc,
      e.entryId,
    );
    return;
  }

  if (e.part === "status" && e.op === "unquarantine") {
    // SPEC 7.6.4: "unquarantine events restore each member's status_before."
    const current = db.prepare("SELECT status_before FROM entries WHERE entry_id = ?").get(e.entryId) as { status_before: string | null };
    const restored = current.status_before ?? "active";
    db.prepare("UPDATE entries SET status = ?, status_before = NULL, status_rev = ?, updated_hlc = ? WHERE entry_id = ?").run(
      restored,
      e.rev,
      e.hlc,
      e.entryId,
    );
    return;
  }

  if (e.part === "content" && e.op === "delete") {
    // SPEC 7.6.3's revert-tombstone for an entry created inside a quarantine window. There is no
    // separate "content erased" representation distinct from purge's purged_at (7.6.6), and the
    // status enum already has a 'deleted' value for this, so a delete event is materialized the
    // same way as quarantine/unquarantine: record status_before, flip the status column.
    const current = db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(e.entryId) as { status: string };
    db.prepare("UPDATE entries SET status = 'deleted', status_before = ?, status_rev = ?, updated_hlc = ? WHERE entry_id = ?").run(
      current.status,
      e.rev,
      e.hlc,
      e.entryId,
    );
    return;
  }

  if (e.part === "relations" && e.op === "unrelate") {
    // Soft delete, matching the schema's own convention (relations_entry's index is already
    // `WHERE removed_event IS NULL`): set removed_event rather than deleting the row, so history
    // (and a future sync peer) can still see the link existed.
    const p = e.payload as { link_id: string };
    db.prepare("UPDATE relations SET removed_event = ? WHERE link_id = ? AND removed_event IS NULL").run(e.eventId, p.link_id);
    db.prepare("UPDATE entries SET relations_rev = ? WHERE entry_id = ?").run(e.rev, e.entryId);
    return;
  }

  if (e.part === "claim" && e.op === "suspend") {
    // SPEC 7.6.2 step 4: suspended claims no longer block other agents, and overlaps ignore them
    // (see claim.ts's otherActive query). Modeled as its own claim-part event, not a direct table
    // write, so a rebuild reconstructs suspension the same way it reconstructs the lease itself.
    db.prepare("UPDATE leases SET suspended_at = ? WHERE task_id = ?").run(new Date(decodeHlc(e.hlc).physical).toISOString(), e.entryId);
    return;
  }

  if (e.part === "claim" && e.op === "resume") {
    db.prepare("UPDATE leases SET suspended_at = NULL WHERE task_id = ?").run(e.entryId);
    return;
  }

  if (e.part === "meta" && e.op === "purge") {
    // `payload.slug` is ignored on purpose: the stub's slug is always the id-derived placeholder, so
    // purge events from older nodes, and those already in a log, that still carry the title-derived
    // slug materialize the same neutral stub as new ones (LLD context hygiene v2 7.6.6, Spec 7.3).
    const payload = e.payload as { fingerprint: string | null; scope_id: string; kind: string };
    const before = db.prepare("SELECT rowid, title, body, tags, purged_at, updated_hlc FROM entries WHERE entry_id = ?").get(e.entryId) as
      | { rowid: number; title: string; body: string; tags: string; purged_at: string | null; updated_hlc: string }
      | undefined;
    // A session's recovery intent holds a copy of the task title (HK-13). It is local to this node,
    // not part of the convergent row, so every purge erases it, a stale one included.
    db.prepare("UPDATE sessions SET recovery = NULL WHERE CASE WHEN json_valid(recovery) THEN json_extract(recovery, '$.task_id') END = ?").run(e.entryId);
    // Two nodes can each independently purge the same entry while partitioned (their own,
    // possibly differently-fingerprinted, unsynced content). Sync's apply.ts lets every purge
    // event through rather than treating the second one as a stripped late arrival, so that
    // whichever purge carries the later HLC always wins here, on every node, regardless of which
    // one that node happens to receive first (the convergence property, 7.3): an already-purged
    // entry's row is only touched by a purge event whose HLC is at least as new as the one that
    // set it. An older-HLC purge event is a no-op for the row; its own stored event payload still
    // keeps its fingerprint (untouched by the rewrite below), but it does not become the entry's
    // `purge_fingerprint`, so reinsertion-blocking only covers whichever fingerprint's HLC won.
    const alreadyPurged = before?.purged_at != null;
    // An equal HLC is this same purge, first applied without its payload, now with it (Spec 7.2, PA-8).
    if (alreadyPurged && compareHlc(e.hlc, before.updated_hlc) < 0) return;
    // Flag rows, status lww siblings and content conflict siblings all derive from events this
    // purge strips; a rebuild clears them and cannot re-derive them (Spec 7.4.2, 7.4.3), so the
    // winning purge drops them on every path alike (#322, #340). Revert conflict siblings survive a
    // rebuild and are left alone here too; claim siblings are dropped with the lease below (#354).
    db.prepare(
      "DELETE FROM entry_siblings WHERE entry_id = ? AND ((part = 'status' AND reason = 'lww') OR (part = 'content' AND reason IN ('lww', 'conflict')))",
    ).run(e.entryId);
    db.prepare("DELETE FROM flags WHERE entry_id = ?").run(e.entryId);
    // A purged task's lease, its claim race losers and its overlap pairs derive from claim events
    // this purge strips too, so a rebuild or a node that first syncs after the purge never has them
    // (Spec 7.3, 7.6.6, #354). Drop them here, live and in replay alike, so every node converges.
    db.prepare("DELETE FROM leases WHERE task_id = ?").run(e.entryId);
    db.prepare("DELETE FROM entry_siblings WHERE entry_id = ? AND part = 'claim'").run(e.entryId);
    db.prepare("DELETE FROM claim_overlaps WHERE task_id = ? OR other_task_id = ?").run(e.entryId, e.entryId);
    // UPSERT, not a plain UPDATE (SPEC v7 7.6.6): a rebuild replays the create event neutered to
    // {"purged": true} (the guard at the top of this function), so the row may not exist yet when
    // this purge event itself is replayed. scope_id/kind come from the purge event's own payload
    // (recorded at purge time in store/purge.ts) and the slug from the entry id; the other NOT NULL columns get inert
    // placeholders derived from the purge event (content_rev/status_rev/relations_rev from its
    // rev, created/updated by/hlc from its client and hlc, status 'archived'), since a purged
    // entry's status and revisions are never meaningfully read again (get.ts and fts.ts both key
    // off purged_at, never status, to detect a purged entry).
    // The ON CONFLICT branch sets every one of those placeholder columns too, not just the
    // content fields: convergence (SPEC 7.3) requires a purged entry to materialize identically
    // whether this event finds the row already live (the normal write path) or reconstructs it
    // from nothing (a rebuild), so a purge must fully normalize the row either way rather than
    // leave live-only fields (status, content_rev, created_hlc, ...) at their pre-purge values.
    db.prepare(
      `INSERT INTO entries (
         entry_id, scope_id, kind, slug, title, summary, body, tags,
         content_rev, content_version, status, status_rev, relations_rev,
         purged_at, purge_fingerprint, created_by, updated_by, created_hlc, updated_hlc
       ) VALUES (?, ?, ?, ?, '[purged]', '', '', '[]', ?, 1, 'archived', ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (entry_id) DO UPDATE SET
         kind = excluded.kind, slug = excluded.slug, title = '[purged]', summary = '', body = '', tags = '[]', origin = NULL,
         significance = NULL, skill_name = NULL, status_before = NULL, review_after = NULL,
         approved_by = NULL, approved_hlc = NULL, supersedes = NULL, confirmed_by_user = 0,
         content_rev = excluded.content_rev, content_version = excluded.content_version,
         status = excluded.status, status_rev = excluded.status_rev, relations_rev = excluded.relations_rev,
         purged_at = excluded.purged_at, purge_fingerprint = excluded.purge_fingerprint,
         created_by = excluded.created_by, updated_by = excluded.updated_by,
         created_hlc = excluded.created_hlc, updated_hlc = excluded.updated_hlc`,
    ).run(
      e.entryId,
      payload.scope_id,
      payload.kind,
      purgedSlug(e.entryId),
      e.rev,
      e.rev,
      e.rev,
      e.hlc,
      payload.fingerprint,
      e.clientId,
      e.clientId,
      e.hlc,
      e.hlc,
    );
    // The one-time erasure (FTS row, relations, every stored non-purge event) already
    // ran when the entry was first purged; a later-HLC purge event that wins here (above) only
    // updates the row's own columns. Re-running the FTS 'delete' command against content that is
    // no longer indexed (this entry's real title/body were removed by that first purge) corrupts
    // the index rather than no-op-ing, so this whole block is step 1 only, done exactly once.
    if (!alreadyPurged) {
      // entries_fts is an external-content table: a plain DELETE does nothing (and can corrupt
      // the index); it needs the 'delete' command with the row's prior values, same as syncFtsRow.
      if (!skipFts && before) {
        db.prepare("INSERT INTO entries_fts(entries_fts, rowid, title, body, tags) VALUES ('delete', ?, ?, ?, ?)").run(
          before.rowid,
          before.title,
          before.body,
          ftsTags(before.tags),
        );
      }
      db.prepare("DELETE FROM relations WHERE entry_id = ?").run(e.entryId);
      db.prepare("UPDATE relations SET target = '[purged]' WHERE target LIKE ?").run(`%/${e.entryId}`);
      // "Erase history": every stored event for this entry is rewritten in place (the only
      // operation that rewrites events, ADR-0002's own carve-out), but no purge event, neither
      // this one nor a concurrent one: each purge payload records its own fingerprint, which
      // blocks reinsertion. A replay (rebuild, migration) already has the later of two concurrent
      // purges in the log, so stripping it would make the next rebuild fall back to the earlier
      // purge's fingerprint and HLC (#356).
      db.prepare("UPDATE events SET payload = '{\"purged\":true}', prev = NULL, payload_stripped = 1 WHERE entry_id = ? AND op != 'purge'").run(e.entryId);
      // Embeddings (SPEC 11.2.1): deleted on every node, same as the entry's other content. A
      // plain DELETE on an already-empty set is a harmless no-op, unlike the FTS 'delete' command
      // above, but grouped here anyway as part of the same one-time erasure.
      const embeddingRows = db.prepare("SELECT rowid FROM embeddings WHERE entry_id = ?").all(e.entryId) as { rowid: number }[];
      for (const er of embeddingRows) removeFromVecIndex(db, er.rowid);
      db.prepare("DELETE FROM embeddings WHERE entry_id = ?").run(e.entryId);
      // A refused replicated event kept for retry (#74) holds this entry's content as received.
      db.prepare("DELETE FROM sync_rejections WHERE entry_id = ?").run(e.entryId);
    }
    return;
  }

  if (e.part === "meta" && e.op === "acl") {
    applyAclEvent(db, e);
    refreshOverlapPolicies(db, e.hlc);
    return;
  }

  // Embeddings (SPEC 11.2.1): current content only, like FTS -- a vector for the entry's current
  // content_rev replaces whatever (entry, model) held before; a different model_id is kept
  // alongside, never overwritten, so a model change is additive rather than a silent mix of vector
  // spaces. A vector for a superseded revision (replicated out of order) or an absent or purged
  // entry writes nothing, and two computations of the same revision keep the greater HLC, so
  // every node converges on the same row whatever order the events arrive in.
  if (e.part === "embedding" && e.op === "update") {
    const p = e.payload as unknown as { model_id: string; dim: number; vector: number[] };
    // A malformed vector, or one claiming the local model without its shape, is stored as an event only.
    if (!isWellFormedVector(p) || (p.model_id === FULL_MODEL_ID && p.dim !== EMBEDDING_DIM)) return;
    const entry = db.prepare("SELECT content_rev, purged_at FROM entries WHERE entry_id = ?").get(e.entryId) as
      | { content_rev: string; purged_at: string | null }
      | undefined;
    if (!entry || entry.purged_at !== null || entry.content_rev !== e.rev) return;
    const current = db.prepare("SELECT rev, updated_hlc FROM embeddings WHERE entry_id = ? AND model_id = ?").get(e.entryId, p.model_id) as
      | { rev: string; updated_hlc: string }
      | undefined;
    if (current && current.rev === e.rev && isStaleByHlc(e.hlc, current.updated_hlc)) return;
    db.prepare(
      `INSERT INTO embeddings (entry_id, model_id, dim, vector, rev, updated_hlc) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (entry_id, model_id) DO UPDATE SET dim = excluded.dim, vector = excluded.vector, rev = excluded.rev, updated_hlc = excluded.updated_hlc`,
    ).run(e.entryId, p.model_id, p.dim, JSON.stringify(p.vector), e.rev, e.hlc);
    // Only the local model's vectors are indexed: hybrid search embeds the query with that model,
    // and another model's vectors in the same k-nearest search would crowd out comparable ones.
    if (p.model_id === FULL_MODEL_ID) upsertVecIndex(db, e.entryId, p.model_id, p.dim, p.vector);
    return;
  }

  throw new Error(`materialize: no handler yet for op=${e.op} part=${e.part} (lands with its own M1 slice)`);
}

/**
 * Spec v8 4: "Access metadata... changes only through acl events... in the reserved _system
 * scope." `e.entryId` is the deterministic id of the thing being changed (a scope or pool's own
 * id for most actions, a client's id for `client_grant`), not a knowledge entry; these events
 * never touch `entries`. Scope and pool creation are plain, order-independent upserts: their ids
 * are already collision-free across nodes (`core/ids.ts`'s `deterministicId`), so whichever
 * node's create a given node sees first just wins, nothing to guard. Every other action mutates
 * an existing row (a grant, a membership, a review policy), where two nodes making genuinely
 * *conflicting* changes while partitioned (one grants a level the other revokes, for the same
 * pool and scope) need the same HLC-guarded-upsert treatment purge and claims already get,
 * applied here via `aclGuardPasses`/`acl_cursors` (found missing during `/simplify`, M3 slice 6).
 */
type AclPayload =
  | { action: "scope_create"; name: string; kind: string; replication: string; vendor_policy: string; owner?: string | null }
  | { action: "scope_review_policy_set"; review_policy: unknown[] }
  | { action: "scope_intent_policy_set"; intent_policy: string }
  | { action: "pool_create"; name: string; description: string }
  | { action: "pool_defaults_set"; defaults: Record<string, unknown> }
  | { action: "pool_grant"; scope_id: string; level: string }
  | { action: "pool_revoke"; scope_id: string }
  | { action: "pool_add_member"; principal: string }
  | { action: "pool_remove_member"; principal: string }
  | { action: "pool_seal"; sealed_file: string }
  | { action: "pool_enroll"; node_id: string }
  | { action: "pool_unenroll"; node_id: string }
  | { action: "client_grant"; scope_id: string; level: string; expires_at: string; granted_by: string }
  | { action: "access_request_decide"; request_id: string; state: string };

/**
 * HLC guard for a mutable acl target (Spec v8 4, found during `/simplify`): `decide` fast-forwards
 * every acl event unconditionally (Spec 7.3's generic apply table has no notion of "the pool_grants
 * row for this pool+scope"), so without this, a grant and a revoke of the same target applied out
 * of causal order would converge on whichever one a given node happens to apply last, not on
 * whichever is actually later -- silently un-revoking access a later revoke already took away.
 * `target` names the specific row being touched (never just the coarser pool/client id `e.entryId`
 * carries, which is shared by every grant and every membership change for that pool), so unrelated
 * writes never spuriously contend. Returns false (skip) when a prior acl event already touched
 * this exact target with an equal-or-later HLC.
 */
function aclGuardPasses(db: Database.Database, target: string, hlc: string): boolean {
  const row = db.prepare("SELECT updated_hlc FROM acl_cursors WHERE target = ?").get(target) as { updated_hlc: string } | undefined;
  // Strictly earlier loses; a tie accepts (found during /code-review). An encoded HLC tie can
  // only happen between two events from the *same* origin node (the node id is part of the
  // string, so two different nodes never produce an identical one) -- either a genuine replay of
  // the same event (idempotent either way: every action here is itself an idempotent upsert or
  // delete) or two rapid, separate CLI invocations on this node whose HlcClock each started fresh
  // at the same millisecond. In both cases this node's own transaction order is the real causal
  // order regardless of what the tied clock values say, so rejecting a tie would silently drop a
  // second, distinct local action instead of applying it.
  if (row && compareHlc(hlc, row.updated_hlc) < 0) return false;
  db.prepare("INSERT INTO acl_cursors (target, updated_hlc) VALUES (?, ?) ON CONFLICT (target) DO UPDATE SET updated_hlc = excluded.updated_hlc").run(
    target,
    hlc,
  );
  return true;
}

/** Sets a scope's intent policy (CL-4), latest HLC wins, as for its review policy. */
function setIntentPolicy(db: Database.Database, scopeId: string, policy: string, hlc: string): void {
  if (!aclGuardPasses(db, `scope_intent_policy:${scopeId}`, hlc)) return;
  db.prepare("UPDATE scopes SET intent_policy = ? WHERE scope_id = ?").run(policy, scopeId);
}

/**
 * An acl event that arrives after claims later than itself can change the policy those claims
 * were made under, so their recorded overlaps are brought to it (`intentPolicyAt`), as if the
 * event had arrived in order.
 */
function refreshOverlapPolicies(db: Database.Database, hlc: string): void {
  const rows = db
    .prepare(
      `SELECT o.task_id, o.other_task_id, o.detected_hlc, o.policy, l.scope_id FROM claim_overlaps o
       JOIN leases l ON l.task_id = o.task_id WHERE o.detected_hlc > ?`,
    )
    .all(hlc) as { task_id: string; other_task_id: string; detected_hlc: string; policy: string; scope_id: string }[];
  const update = db.prepare("UPDATE claim_overlaps SET policy = ? WHERE task_id = ? AND other_task_id = ?");
  for (const row of rows) {
    const policy = intentPolicyAt(db, row.scope_id, row.detected_hlc);
    if (policy !== row.policy) update.run(policy, row.task_id, row.other_task_id);
  }
}

/**
 * Merges a `pool_defaults_set` change into `pools.defaults` (PA-8). Each key has its own guard, so
 * concurrent changes to different defaults both apply and the latest change to one default wins.
 * `null` clears a default. A key or value this version does not know is ignored.
 */
function setPoolDefaults(db: Database.Database, poolId: string, change: unknown, hlc: string): void {
  if (typeof change !== "object" || change === null) return;
  const row = db.prepare("SELECT defaults FROM pools WHERE pool_id = ?").get(poolId) as { defaults: string } | undefined;
  if (!row) return; // no pool yet: leave the guards unset, so its create can apply this change
  const defaults: Record<string, unknown> = { ...parsePoolDefaults(row.defaults) };
  for (const key of POOL_DEFAULT_KEYS) {
    const value = (change as Record<string, unknown>)[key];
    if (value !== null && !isPoolDefault(key, value)) continue;
    if (!aclGuardPasses(db, `pool_default:${poolId}:${key}`, hlc)) continue;
    if (value === null) delete defaults[key];
    else defaults[key] = value;
  }
  db.prepare("UPDATE pools SET defaults = ? WHERE pool_id = ?").run(canonicalJson(defaults), poolId);
}

/** The closed states of `access_requests.state` (schema.ts): every decision but `open`. */
const ACCESS_REQUEST_STATES: ReadonlySet<string> = new Set(["allowed_entry", "granted", "added_to_pool", "denied"]);

function applyAclEvent(db: Database.Database, e: EventForMaterialize): void {
  const p = e.payload as unknown as AclPayload;
  const createdAt = new Date(decodeHlc(e.hlc).physical).toISOString();
  switch (p.action) {
    case "scope_create":
      // A scope name is a path segment in the Markdown mirror and part of every ref, so reject
      // one outside SCOPE_RE (issue 68) before the HLC guard records anything.
      if (!isValidScopeName(p.name)) throw new CtxdError("VALIDATION", `materialize: invalid scope name in scope_create for ${e.entryId}`);
      // A holding scope created before LLD security and access v2 (10.5.1) has a random id and
      // never replicated, so this node may already hold the name under another id. That local
      // scope stays as it is and this create is a no-op here (scopes.name is UNIQUE): the peer's
      // held entries for the new id then wait unapplied, as every held entry did before 10.5.1.
      if (p.kind === "hold" && db.prepare("SELECT 1 FROM scopes WHERE name = ? AND scope_id != ?").get(p.name, e.entryId)) return;
      // Deterministic, name-derived scope_id (core/ids.ts) means two nodes creating the same
      // name while partitioned already agree on the id, so there is nothing to guard about
      // *which* create wins; the declared fields (replication, vendor_policy) still need one,
      // found during /code-review: two nodes creating "the same" scope with different flags
      // would otherwise each keep its own values forever (the first local apply always wins
      // locally, via ON CONFLICT DO NOTHING, before the other side's event ever arrives).
      if (!aclGuardPasses(db, `scope:${e.entryId}`, e.hlc)) return;
      db.prepare(
        `INSERT INTO scopes (scope_id, name, kind, owner, replication, vendor_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (scope_id) DO UPDATE SET name = excluded.name, kind = excluded.kind, owner = excluded.owner, replication = excluded.replication, vendor_policy = excluded.vendor_policy`,
      ).run(e.entryId, p.name, p.kind, p.owner ?? null, p.replication, p.vendor_policy, createdAt);
      // Sync does not order origins against each other, so a policy change can arrive before the
      // create of its scope, when there was no row to update. Apply the latest stored one now,
      // skipping what direct application skips (`isPurgedNoOp`) or refuses (an invalid value).
      const policy = db
        .prepare(
          `SELECT json_extract(payload, '$.intent_policy') AS intent_policy, hlc FROM events
           WHERE entry_id = ? AND op = 'acl' AND json_extract(payload, '$.action') = 'scope_intent_policy_set'
             AND json_type(payload, '$.purged') IS NOT 'true'
             AND json_extract(payload, '$.intent_policy') IN (${INTENT_POLICIES.map(() => "?").join(", ")})
           ORDER BY hlc DESC, event_id DESC LIMIT 1`,
        )
        .get(e.entryId, ...INTENT_POLICIES) as { intent_policy: string; hlc: string } | undefined;
      if (policy) setIntentPolicy(db, e.entryId, policy.intent_policy, policy.hlc);
      return;
    case "scope_review_policy_set":
      if (!aclGuardPasses(db, `scope_review_policy:${e.entryId}`, e.hlc)) return;
      db.prepare("UPDATE scopes SET review_policy = ? WHERE scope_id = ?").run(JSON.stringify(p.review_policy), e.entryId);
      return;
    case "scope_intent_policy_set":
      if (!INTENT_POLICIES.includes(p.intent_policy as IntentPolicy)) {
        throw new CtxdError("VALIDATION", `materialize: invalid intent policy ${JSON.stringify(p.intent_policy)} for ${e.entryId}`);
      }
      // No scope row yet: leave the guard unset, so the create above can apply this change.
      if (!db.prepare("SELECT 1 FROM scopes WHERE scope_id = ?").get(e.entryId)) return;
      setIntentPolicy(db, e.entryId, p.intent_policy, e.hlc);
      return;
    case "pool_create":
      if (!aclGuardPasses(db, `pool:${e.entryId}`, e.hlc)) return;
      db.prepare(
        `INSERT INTO pools (pool_id, name, description, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (pool_id) DO UPDATE SET name = excluded.name, description = excluded.description`,
      ).run(e.entryId, p.name, p.description, createdAt);
      // As for a scope's intent policy above: a change of defaults can arrive before its pool.
      for (const change of db
        .prepare(
          `SELECT payload, hlc FROM events
           WHERE entry_id = ? AND op = 'acl' AND json_extract(payload, '$.action') = 'pool_defaults_set'
             AND json_type(payload, '$.purged') IS NOT 'true'
           ORDER BY hlc, event_id`,
        )
        .all(e.entryId) as { payload: string; hlc: string }[]) {
        setPoolDefaults(db, e.entryId, (JSON.parse(change.payload) as { defaults?: unknown }).defaults, change.hlc);
      }
      return;
    case "pool_defaults_set":
      setPoolDefaults(db, e.entryId, p.defaults, e.hlc);
      return;
    case "pool_grant":
      if (!aclGuardPasses(db, `pool_grant:${e.entryId}:${p.scope_id}`, e.hlc)) return;
      db.prepare(
        "INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, ?) ON CONFLICT (pool_id, scope_id) DO UPDATE SET level = excluded.level",
      ).run(e.entryId, p.scope_id, p.level);
      return;
    case "pool_revoke":
      if (!aclGuardPasses(db, `pool_grant:${e.entryId}:${p.scope_id}`, e.hlc)) return;
      db.prepare("DELETE FROM pool_grants WHERE pool_id = ? AND scope_id = ?").run(e.entryId, p.scope_id);
      return;
    case "pool_add_member":
      if (!aclGuardPasses(db, `pool_member:${e.entryId}:${p.principal}`, e.hlc)) return;
      db.prepare("INSERT OR IGNORE INTO pool_members (pool_id, principal) VALUES (?, ?)").run(e.entryId, p.principal);
      return;
    case "pool_remove_member":
      if (!aclGuardPasses(db, `pool_member:${e.entryId}:${p.principal}`, e.hlc)) return;
      db.prepare("DELETE FROM pool_members WHERE pool_id = ? AND principal = ?").run(e.entryId, p.principal);
      return;
    case "pool_seal":
      if (!aclGuardPasses(db, `pool_storage:${e.entryId}`, e.hlc)) return;
      db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(p.sealed_file, e.entryId);
      return;
    case "pool_enroll":
      if (!aclGuardPasses(db, `pool_enrollment:${e.entryId}:${p.node_id}`, e.hlc)) return;
      db.prepare("INSERT OR REPLACE INTO pool_enrollments (pool_id, node_id, enrolled_at) VALUES (?, ?, ?)").run(e.entryId, p.node_id, createdAt);
      return;
    // `ctxd pool rekey` (W7's approved follow-up): the node's copy of the old key is no longer the
    // pool's key, so its enrollment goes away and it has to re-enroll through W2's authenticated
    // transfer. Shares `pool_enroll`'s own guard target, so an enroll and an unenroll for the same
    // node converge on whichever carries the later HLC rather than on arrival order.
    case "pool_unenroll":
      if (!aclGuardPasses(db, `pool_enrollment:${e.entryId}:${p.node_id}`, e.hlc)) return;
      db.prepare("DELETE FROM pool_enrollments WHERE pool_id = ? AND node_id = ?").run(e.entryId, p.node_id);
      return;
    case "client_grant":
      if (!aclGuardPasses(db, `client_grant:${e.entryId}:${p.scope_id}`, e.hlc)) return;
      db.prepare(
        `INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (client_id, scope_id) DO UPDATE SET level = excluded.level, expires_at = excluded.expires_at, granted_by = excluded.granted_by`,
      ).run(e.entryId, p.scope_id, p.level, p.expires_at, p.granted_by);
      return;
    // A human decision on an access request (LLD security and access v2, 10.5.1). The request
    // row itself is local metadata opened by the write path, so on a node that never saw the
    // request this is a no-op; replaying it (rebuild) is a no-op too, since only an open row
    // changes. UNIQUE (client_id, scope_id, state) allows one closed row per outcome, so an older
    // request already closed the same way is folded into this one (its held entries, attempts and
    // first attempt kept, so `ctxd hold show` still knows where those entries were headed).
    case "access_request_decide": {
      if (!ACCESS_REQUEST_STATES.has(p.state)) throw new CtxdError("VALIDATION", `materialize: invalid access request state ${JSON.stringify(p.state)}`);
      if (!aclGuardPasses(db, `access_request:${p.request_id}`, e.hlc)) return;
      type RequestRow = { request_id: string; client_id: string; scope_id: string; held_entries: string; attempts: number; first_at: string };
      const columns = "request_id, client_id, scope_id, held_entries, attempts, first_at";
      const row = db.prepare(`SELECT ${columns} FROM access_requests WHERE request_id = ? AND state = 'open'`).get(p.request_id) as RequestRow | undefined;
      if (!row) return;
      const older = db
        .prepare(`SELECT ${columns} FROM access_requests WHERE client_id = ? AND scope_id = ? AND state = ? AND request_id != ?`)
        .get(row.client_id, row.scope_id, p.state, p.request_id) as RequestRow | undefined;
      let { held_entries: held, attempts, first_at: firstAt } = row;
      if (older) {
        held = JSON.stringify([...new Set([...(JSON.parse(older.held_entries) as string[]), ...(JSON.parse(row.held_entries) as string[])])]);
        attempts += older.attempts;
        if (older.first_at < firstAt) firstAt = older.first_at;
        db.prepare("DELETE FROM access_requests WHERE request_id = ?").run(older.request_id);
      }
      db.prepare("UPDATE access_requests SET state = ?, decided_at = ?, held_entries = ?, attempts = ?, first_at = ? WHERE request_id = ?").run(
        p.state,
        createdAt,
        held,
        attempts,
        firstAt,
        p.request_id,
      );
      return;
    }
    default:
      throw new Error(`materialize: unknown acl action ${JSON.stringify((e.payload as { action?: unknown }).action)}`);
  }
}

/** Sync the FTS5 external-content row for an entry after it changes (SPEC v6 section 4). */
export function syncFtsRow(
  db: Database.Database,
  entryId: string,
  before: { title: string; body: string; tags: string } | null,
): void {
  const row = db.prepare("SELECT rowid, title, body, tags FROM entries WHERE entry_id = ?").get(entryId) as
    | { rowid: number; title: string; body: string; tags: string }
    | undefined;
  if (!row) return;
  if (before) {
    db.prepare("INSERT INTO entries_fts(entries_fts, rowid, title, body, tags) VALUES ('delete', ?, ?, ?, ?)").run(
      row.rowid,
      before.title,
      before.body,
      ftsTags(before.tags),
    );
  }
  db.prepare("INSERT INTO entries_fts(rowid, title, body, tags) VALUES (?, ?, ?, ?)").run(
    row.rowid,
    row.title,
    row.body,
    ftsTags(row.tags),
  );
}

/** Tags are stored as a JSON array; FTS indexes them as plain space-joined words. */
export function ftsTags(tagsJson: string): string {
  return (JSON.parse(tagsJson) as string[]).join(" ");
}
