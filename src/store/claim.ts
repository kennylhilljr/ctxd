import type Database from "better-sqlite3";
import { accessLevel, atLeast, type AccessSnapshot, type ClientInfo } from "../access/level.js";
import { makeRev, newId } from "../core/ids.js";
import { nowIso } from "../core/time.js";
import { decodeHlc } from "../core/hlc.js";
import { readCheckpoint } from "../hooks/checkpoint.js";
import { CtxdError } from "../core/errors.js";
import { formatRef, parseRef } from "../model/refs.js";
import { IntentError, computeDrift, normalizeChangedPath, normalizeIntent, type OverlapPair } from "../claims/intent.js";
import { persistOverlaps, scanOverlappingLeases, type LeaseOverlap, type OverlapScan } from "../claims/overlap.js";
import { syncFreshness } from "../sync/freshness.js";
import { canonicalJson, requestHash } from "./idempotency.js";
import { applyEvent } from "./materialize.js";
import { effectiveIntentPolicy, loadAccessSnapshot, loadClient, loadClientName, loadScopeByName } from "./snapshot.js";
import { writeEntry, type WriteContext } from "./write.js";
import { signStoredEvent } from "../security/event-signatures.js";
import { allocateOriginSeq } from "./origin-seq.js";
import { nextEventHlc } from "./hlc.js";
import { recordAccessDenied, recordRejection } from "./rejections.js";
import { filterCapture, sanitizeAgentText } from "../security/redact.js";

/**
 * context_claim (SPEC v6 section 7.5): claims are events in the task entry's history; `leases`
 * is materialized from them, one row per task_id (overwritten on each claim/release, not a full
 * history; the event log keeps that).
 *
 * M2 slice 9 ("claims, complete") resolved the M1 gaps this file used to flag at the top:
 * `session_ref` and `base_head` are now recorded at claim time (from the caller's `session` and
 * the matching `sessions.head`, itself now written by the hook dispatcher); `holder_session_state`
 * and `commits_since_claim` read real data; and release derives `changed_files` from recorded
 * commit pointers when the caller omits them.
 *
 * Release's derivation (SPEC 7.5.4) is the union of commit pointers recorded by PostToolUse and
 * the working-tree changes in the holder session's latest checkpoint file, read through
 * `WriteContext.dataDir` (src/hooks/checkpoint.ts).
 *
 * Still open, by design:
 * - Mechanical release for a *crashed* session (the sweep, src/hooks/crashSweep.ts) still can't
 *   verify "working tree clean," since a crashed session has no live `cwd` to check; SessionEnd's
 *   own mechanical release (src/hooks/writeMoments.ts) can, because it runs in the real session.
 * - Quarantine-driven claim suspension (7.6.2) isn't implemented; quarantine itself was out of
 *   scope for M1 and is a separate M2 slice (hygiene).
 */

export interface ClaimInput {
  scope: string;
  action: "claim" | "release" | "list";
  task_id?: string;
  title?: string;
  paths?: string[];
  take_over?: boolean;
  changed_files?: string[];
  ttl_minutes: number;
  request_id?: string;
  /** The calling hook session's reference ("<client>:<session id>"), for session_ref/base_head and the drift audit. */
  session?: string;
}

interface LeaseRow {
  task_id: string;
  scope_id: string;
  holder: string;
  state: string;
  paths: string | null;
  claim_hlc: string;
  session_ref: string | null;
  base_head: string | null;
  expires_at: string;
  changed_files: string | null;
  drift: string | null;
  tentative: number;
  claim_event: string;
  suspended_at: string | null;
}

interface LeaseOut {
  task_id: string;
  ref: string;
  title: string;
  holder: string;
  state: string;
  paths: string[] | null;
  expires_at: string;
  tentative: boolean;
}

/** A claim as `list` returns it: the lease plus facts computed at read time. */
interface ListedLeaseOut extends LeaseOut {
  holder_session_state: string;
  overlaps: OverlapOut[];
  drift: string[] | null;
  drift_omitted?: number;
}

/** Changed and drifted file lists are returned up to this many, with a count of the rest (LLD claims 7.5.4). */
const MAX_LISTED_FILES = 200;

/** A session still `active` or `compacting` but unseen this long is shown as `unknown` (LLD hooks 9.2). */
const SESSION_SILENT_MS = 6 * 60 * 60_000;

interface OverlapOut {
  task_id: string;
  ref: string;
  holder: string;
  patterns: OverlapPair[];
}

export function handleClaim(ctx: WriteContext, input: ClaimInput): unknown {
  const { db } = ctx;
  const scope = loadScopeByName(db, input.scope);
  if (!scope) throw new CtxdError("NOT_FOUND", `Scope not found: ${input.scope}`);
  const client = loadClient(db, ctx.clientId);
  if (!client) throw new CtxdError("UNAUTHORIZED", "Unknown or revoked client");
  const snapshot = loadAccessSnapshot(db);
  const level = accessLevel(client, scope, snapshot, Date.now(), ctx.assumedPools);

  if (!atLeast(level, input.action === "list" ? "read" : "propose")) {
    recordAccessDenied(db, ctx.clientId, scope.id, "context_claim"); // PA-AC-1, before any task, event or lease change
    throw new CtxdError("SCOPE_FORBIDDEN", `No access to scope: ${scope.name}`);
  }
  if (input.action === "list") return listClaims(db, ctx.nodeId, scope);
  return input.action === "claim" ? claimTask(ctx, input, scope, client) : releaseTask(ctx, input, scope, client);
}

function toLeaseOut(db: Database.Database, scope: { name: string }, row: LeaseRow): LeaseOut {
  const entry = db.prepare("SELECT title FROM entries WHERE entry_id = ?").get(row.task_id) as { title: string } | undefined;
  return {
    task_id: row.task_id,
    ref: formatRef(scope.name, row.task_id),
    title: entry?.title ?? "",
    holder: loadClientName(db, row.holder),
    state: row.state,
    paths: row.paths !== null ? (JSON.parse(row.paths) as string[]) : null,
    expires_at: row.expires_at,
    tentative: row.tentative === 1,
  };
}

function overlapOut(db: Database.Database, scope: { name: string }, o: LeaseOverlap): OverlapOut {
  return { task_id: o.taskId, ref: formatRef(scope.name, o.taskId), holder: loadClientName(db, o.holder), patterns: o.pairs };
}

/** TS-1, TS-2: claim paths are stored text, so they are sanitized and refused if they hold a secret. */
function cleanPaths(db: Database.Database, clientId: string, scopeId: string, field: "paths" | "changed_files", paths: string[]): string[] {
  const detectors = new Set<string>();
  const clean = paths.map((path) => {
    const r = sanitizeAgentText(path);
    // A control character stays, so that the path normalizer still refuses the pattern (CL-2).
    if (r.ok) return /[\u0000-\u001F\u007F]/.test(path) ? path : r.text;
    r.detectors.forEach((d) => detectors.add(d));
    return path;
  });
  if (detectors.size > 0) {
    recordRejection(db, { clientId, scopeId, tool: "context_claim", code: "REDACTED_SECRET", detail: `detectors: ${[...detectors].join(",")}` });
    throw new CtxdError("REDACTED_SECRET", "Content matched a secret detector", { detectors: [...detectors] }, field);
  }
  return clean;
}

/**
 * TS-1, TS-2: changed files derived from commit pointers and checkpoints are mechanical captures, so
 * a secret is redacted in place and an invalid path is dropped: neither may fail a release, which
 * SessionEnd also makes on its own.
 */
function cleanDerivedPaths(paths: readonly string[]): string[] {
  const clean = new Set<string>();
  for (const path of paths) {
    try {
      normalizeChangedPath(path); // before cleaning too, which would strip a control character
      clean.add(normalizeChangedPath(filterCapture(path, [])));
    } catch {
      // not a repository-relative path; skip it
    }
  }
  return [...clean];
}

function normalizePathsOrThrow(paths: string[] | undefined): string[] | undefined {
  try {
    return normalizeIntent(paths);
  } catch (err) {
    throw new CtxdError("VALIDATION", (err as IntentError).message, {}, "paths");
  }
}

function resolveOrCreateTask(ctx: WriteContext, input: ClaimInput, scope: { id: string; name: string }): { id: string } {
  const { db } = ctx;
  if (input.task_id) {
    const parsed = parseRef(input.task_id);
    const id = parsed ? parsed.id : input.task_id;
    const row = db.prepare("SELECT entry_id, scope_id, kind, purged_at FROM entries WHERE entry_id = ?").get(id) as
      | { entry_id: string; scope_id: string; kind: string; purged_at: string | null }
      | undefined;
    // A purged task is erased (Spec 7.6.6): a claim on it would bring its lease back on this node
    // only, since every peer strips the claim event (sync/apply.ts), so it is not found (#354).
    if (!row || row.scope_id !== scope.id || row.purged_at != null) throw new CtxdError("NOT_FOUND", `Task not found: ${input.task_id}`, {}, "task_id");
    if (row.kind !== "task") throw new CtxdError("VALIDATION", "task_id must reference a task entry", {}, "task_id");
    return { id: row.entry_id };
  }
  if (input.title) {
    const result = writeEntry(
      { db, clock: ctx.clock, nodeId: ctx.nodeId, clientId: ctx.clientId, assumedPools: ctx.assumedPools },
      { scope: scope.name, kind: "task", title: input.title, body: input.title, request_id: newId() } as never,
    );
    if ("held" in result) throw new Error("unreachable: claim already checked for at-least-propose access on this scope");
    return { id: result.id };
  }
  throw new CtxdError("VALIDATION", "task_id or title is required", {}, "task_id");
}

function nextOriginSeq(db: Database.Database, nodeId: string): number {
  return allocateOriginSeq(db, nodeId);
}

/** The session's last-observed git HEAD (src/cli/hook.ts writes this on every hook call), or null if unknown. */
function sessionHead(db: Database.Database, sessionRef: string): string | null {
  const row = db.prepare("SELECT head FROM sessions WHERE session_ref = ?").get(sessionRef) as { head: string | null } | undefined;
  return row?.head ?? null;
}

/** Spec 7.4: "Claims made while a node has had no successful sync for 10 minutes are flagged tentative." Same check the brief header's stale-sync notice uses (M3 slice 7, src/sync/freshness.ts). */
function isTentative(db: Database.Database): boolean {
  return syncFreshness(db).stale;
}

function claimTask(ctx: WriteContext, input: ClaimInput, scope: { id: string; name: string }, client: ClientInfo): unknown {
  const { db } = ctx;
  const claimHash = (): string =>
    requestHash({ scope: input.scope, action: "claim", task_id: input.task_id, title: input.title, paths: input.paths, ttl_minutes: input.ttl_minutes });

  // CL-AC-2: a refused claim writes nothing. A `title` claim creates its task entry (Spec 7.5.3
  // step 1) before the overlap check, so the whole claim runs in one transaction and a refusal rolls
  // that entry back. IMMEDIATE takes the write lock up front, so no other connection can add an
  // overlapping lease between the check and the claim. Rejection rows the write path records while
  // refusing the task entry are kept: they are re-inserted after the rollback. Writes outside this
  // database (a sealed scope's origin sequence counter and key pin in the main database) survive a
  // rollback by design: neither is an event nor content (src/security/event-signatures.ts).
  let recorded: Record<string, unknown>[] = [];
  try {
    return db
      .transaction(() => {
        // Read inside the transaction, under the write lock, so only this claim's rows count.
        const rejectionsBefore = (db.prepare("SELECT COALESCE(MAX(rowid), 0) AS n FROM rejections").get() as { n: number }).n;
        try {
          return claimTaskInTransaction(ctx, input, scope, client, claimHash);
        } catch (err) {
          recorded = db.prepare("SELECT * FROM rejections WHERE rowid > ? ORDER BY rowid").all(rejectionsBefore) as Record<string, unknown>[];
          throw err;
        }
      })
      .immediate();
  } catch (err) {
    for (const row of recorded) {
      const cols = Object.keys(row);
      db.prepare(`INSERT INTO rejections (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
    }
    throw err;
  }
}

function claimTaskInTransaction(
  ctx: WriteContext,
  input: ClaimInput,
  scope: { id: string; name: string },
  client: ClientInfo,
  claimHash: () => string,
): unknown {
  const { db } = ctx;
  // The request_id replay check runs under the write lock too, so a concurrent identical request replays instead of colliding.
  if (input.request_id) {
    const existing = db
      .prepare("SELECT entry_id, request_hash FROM events WHERE client_id = ? AND request_id = ?")
      .get(ctx.clientId, input.request_id) as { entry_id: string; request_hash: string } | undefined;
    if (existing) {
      if (existing.request_hash !== claimHash()) throw new CtxdError("IDEMPOTENCY_MISMATCH", "request_id was already used with different input");
      const lease = db.prepare("SELECT * FROM leases WHERE task_id = ?").get(existing.entry_id) as LeaseRow | undefined;
      // A purge since the original claim deleted the lease (#354); the task is gone, not claimed.
      if (!lease) throw new CtxdError("NOT_FOUND", `Task not found: ${existing.entry_id}`, {}, "task_id");
      // The caller may never have seen the first response, so a replay reports overlaps as they are now.
      // Nothing is reported for a lease that is no longer the caller's live claim.
      const live = lease.holder === ctx.clientId && lease.state === "active" && lease.suspended_at === null;
      const paths = lease.paths !== null ? (JSON.parse(lease.paths) as string[]) : undefined;
      return claimResult(db, scope, lease, live ? scanOverlappingLeases(db, scope.id, lease.task_id, paths) : { overlaps: [], intentUnknown: [] });
    }
  }

  const task = resolveOrCreateTask(ctx, input, scope);
  const now = Date.now();
  const existing = db.prepare("SELECT * FROM leases WHERE task_id = ?").get(task.id) as LeaseRow | undefined;

  let takenOverFrom: string | null = null;
  if (existing && existing.state === "active") {
    const isExpired = now > Date.parse(existing.expires_at);
    if (!isExpired && existing.holder !== ctx.clientId) {
      throw new CtxdError("CLAIM_HELD", "Task is already claimed", { holder: loadClientName(db, existing.holder), expires_at: existing.expires_at });
    }
    if (isExpired && !input.take_over) {
      throw buildClaimStale(db, ctx.nodeId, scope, existing);
    }
    if (isExpired && existing.holder !== ctx.clientId) {
      takenOverFrom = existing.holder;
    }
  }

  const myPaths = input.paths !== undefined ? normalizePathsOrThrow(cleanPaths(db, ctx.clientId, scope.id, "paths", input.paths)) : existing?.paths ? (JSON.parse(existing.paths) as string[]) : undefined;

  // Suspended leases (SPEC 7.6.2 step 4) no longer block other agents: overlap detection ignores them.
  const scan = scanOverlappingLeases(db, scope.id, task.id, myPaths);
  const policy = effectiveIntentPolicy(db, scope.id);
  if (policy === "strict" && scan.overlaps.length > 0 && !(client.vendor === "human" && input.take_over)) {
    throw new CtxdError("CLAIM_OVERLAP", "This claim overlaps an existing one", { overlaps: scan.overlaps.map((o) => overlapOut(db, scope, o)) });
  }

  const eventId = newId();
  const hlc = nextEventHlc(ctx.db, ctx.clock);
  const sessionRef = input.session ?? null;
  const baseHead = sessionRef ? sessionHead(db, sessionRef) : null;
  // Spec 7.3's parent-vs-head check (src/sync/apply.ts's `decide`) needs a real parent to tell a
  // genuinely concurrent claim (made offline, unaware of this one) from a renewal, take-over or
  // reclaim of this exact lease: the prior claim_hlc whenever this node has ANY local row for the
  // task, active or closed, nothing only when it has never seen one at all. Referencing the row
  // even when closed is what lets a receiving node tell a proven, locally-observed reclaim (this
  // node's own parentRevs names the exact claim_hlc it saw) from a claim made in total ignorance
  // of this task's history (parentRevs=[] while a row already exists locally): only the latter
  // must be compared against the task's all-time earliest claim (Spec 7.4), not whichever HLC it
  // happens to carry relative to a clock it never synced with.
  const parentRevs = existing ? [existing.claim_hlc] : [];
  const payload = {
    holder: ctx.clientId,
    paths: myPaths ?? null,
    ttl_minutes: input.ttl_minutes,
    session_ref: sessionRef,
    base_head: baseHead,
    taken_over_from: takenOverFrom,
    tentative: isTentative(db),
  };
  const rev = makeRev(1, eventId);

  db.prepare(
    `INSERT INTO events (event_id, origin_node, origin_seq, hlc, scope_id, entry_id, op, part, parent_revs, rev, client_id, session_ref, request_id, request_hash, payload, prev, received_at)
     VALUES (?, ?, ?, ?, ?, ?, 'claim', 'claim', ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(
    eventId,
    ctx.nodeId,
    nextOriginSeq(db, ctx.nodeId),
    hlc,
    scope.id,
    task.id,
    canonicalJson(parentRevs),
    rev,
    ctx.clientId,
    sessionRef,
    input.request_id ?? null,
    input.request_id ? claimHash() : null,
    canonicalJson(payload),
    nowIso(),
  );
  signStoredEvent(db, eventId, ctx.flags);
  applyEvent(db, { eventId, scopeId: scope.id, entryId: task.id, op: "claim", part: "claim", rev, clientId: ctx.clientId, hlc, payload, prev: null });
  // Persisted here too, not just when a replicated claim finds the same thing (Spec 7.4,
  // src/store/materialize.ts's recordClaimOverlaps): so `ctxd rebuild`, which replays every
  // event through the replicated path regardless of where it first originated, reproduces
  // these same rows instead of creating ones this live claim never wrote.
  persistOverlaps(db, task.id, hlc, () => policy, scan.overlaps, "claim");

  const lease = db.prepare("SELECT * FROM leases WHERE task_id = ?").get(task.id) as LeaseRow;
  return claimResult(db, scope, lease, scan);
}

interface RenewableLease {
  task_id: string;
  scope_id: string;
  scope: string;
  claim_hlc: string;
  expires_at: string;
  payload: string;
}

/** Claims one hook call renews at most; the rest wait for the next tool call. */
export const MAX_RENEWALS_PER_CALL = 20;

/** What makes a claim due (LLD Claims v3 7.5.3). An expired, released, lost, taken-over or suspended
 * claim never is, nor another session's, nor one made on another node (sessions are local to a node). */
const DUE_FOR_RENEWAL = `FROM leases l
  JOIN events e ON e.event_id = l.claim_event JOIN scopes s ON s.scope_id = l.scope_id
  WHERE l.session_ref = @sessionRef AND l.holder = @holder AND l.state = 'active' AND l.suspended_at IS NULL
    AND e.origin_node = @node AND e.session_ref = l.session_ref AND l.expires_at >= @nowIso
    AND ROUND(unixepoch(l.expires_at, 'subsec') * 1000) - @now < json_extract(e.payload, '$.ttl_minutes') * 30000`;

function dueParams(ctx: WriteContext, sessionRef: string) {
  const now = Date.now();
  return { sessionRef, holder: ctx.clientId, node: ctx.nodeId, now, nowIso: new Date(now).toISOString() };
}

/** What an access check reads besides the scope. */
interface RenewalAccess {
  client: ClientInfo | null;
  snapshot: AccessSnapshot;
}

function loadRenewalAccess(ctx: WriteContext): RenewalAccess {
  return { client: loadClient(ctx.db, ctx.clientId), snapshot: loadAccessSnapshot(ctx.db) };
}

/** Whether the client may still claim in `scopeName` (Spec 10.5: default deny). */
function mayRenewIn(ctx: WriteContext, scopeName: string, { client, snapshot }: RenewalAccess): boolean {
  const scope = loadScopeByName(ctx.db, scopeName);
  return !!client && !!scope && atLeast(accessLevel(client, scope, snapshot, Date.now(), ctx.assumedPools), "propose");
}

/** One page of due claims in `scopes`, soonest expiry first, after the claim `after` in that order. */
function dueClaimsPage(ctx: WriteContext, sessionRef: string, scopes: string[], after: { expires_at: string; task_id: string }) {
  return ctx.db
    .prepare(
      `SELECT l.task_id, l.expires_at ${DUE_FOR_RENEWAL}
         AND s.name IN (SELECT value FROM json_each(@scopes)) AND (l.expires_at, l.task_id) > (@afterExpiry, @afterTask)
       ORDER BY l.expires_at, l.task_id LIMIT @limit`,
    )
    .all({
      ...dueParams(ctx, sessionRef),
      scopes: JSON.stringify(scopes),
      afterExpiry: after.expires_at,
      afterTask: after.task_id,
      limit: MAX_RENEWALS_PER_CALL,
    }) as { task_id: string; expires_at: string }[];
}

/**
 * Renewal by activity (LLD Claims v3 7.5.3): for each due claim of this session, append a `claim`
 * event marked `renewal_of` the claim it extends. Paths, base_head, TTL and claim_hlc (the baseline
 * of every "since claim" fact) stay. The half-TTL rule is the rate limit: at most one event per half
 * TTL per claim. Returns how many claims were renewed.
 *
 * `hasTime` is asked before the first read, each scope's access check, each page and each claim, and
 * false stops the work: all of it is synchronous, so a hook's deadline timer cannot. Each claim has
 * its own transaction, so stopping keeps what was renewed and the write lock is never held for the
 * whole batch.
 *
 * Only renewed claims count toward the limit. Claims in a scope the client lost access to are left
 * out before it, and any other claim that cannot be renewed is passed over, so neither keeps the
 * claims after it from being renewed.
 */
export function renewClaimsByActivity(ctx: WriteContext, sessionRef: string, hasTime: () => boolean = () => true): number {
  if (!hasTime()) return 0;
  // Read without the write lock: almost every tool call has nothing due.
  const dueScopes = ctx.db.prepare(`SELECT DISTINCT s.name ${DUE_FOR_RENEWAL}`).pluck().all(dueParams(ctx, sessionRef)) as string[];
  if (dueScopes.length === 0) return 0;
  // One snapshot for this filter only; renewClaim checks access again under the lock.
  const access = loadRenewalAccess(ctx);
  const scopes: string[] = [];
  for (const name of dueScopes) {
    if (!hasTime()) return 0;
    if (mayRenewIn(ctx, name, access)) scopes.push(name);
  }
  if (scopes.length === 0) return 0;
  let renewed = 0;
  let after = { expires_at: "", task_id: "" };
  while (renewed < MAX_RENEWALS_PER_CALL && hasTime()) {
    const page = dueClaimsPage(ctx, sessionRef, scopes, after);
    if (page.length === 0) break;
    for (const claim of page) {
      if (renewed === MAX_RENEWALS_PER_CALL || !hasTime()) return renewed;
      if (ctx.db.transaction(() => renewClaim(ctx, sessionRef, claim.task_id)).immediate()) renewed += 1;
      after = claim;
    }
  }
  return renewed;
}

/** Renews one claim, under the write lock; false when it is no longer due, live or allowed. */
function renewClaim(ctx: WriteContext, sessionRef: string, taskId: string): boolean {
  const { db } = ctx;
  // Read again under the lock: another hook process may have renewed it, or it may have expired.
  const lease = db
    .prepare(`SELECT l.task_id, l.scope_id, s.name AS scope, l.claim_hlc, l.expires_at, e.payload ${DUE_FOR_RENEWAL} AND l.task_id = @taskId`)
    .get({ ...dueParams(ctx, sessionRef), taskId }) as RenewableLease | undefined;
  if (!lease || !mayRenewIn(ctx, lease.scope, loadRenewalAccess(ctx))) return false;
  const hlc = nextEventHlc(db, ctx.clock);
  // The event's own time decides, here and on every node that applies it (materialize.ts's foldRenewals).
  if (decodeHlc(hlc).physical > Date.parse(lease.expires_at)) return false;
  const eventId = newId();
  const payload = { ...(JSON.parse(lease.payload) as Record<string, unknown>), taken_over_from: null, renewal_of: lease.claim_hlc };
  const rev = makeRev(1, eventId);
  // No parent revs: the renewal is not a step in the claim lineage (LLD Claims v3 7.5.7).
  db.prepare(
    `INSERT INTO events (event_id, origin_node, origin_seq, hlc, scope_id, entry_id, op, part, parent_revs, rev, client_id, session_ref, request_id, request_hash, payload, prev, received_at)
     VALUES (?, ?, ?, ?, ?, ?, 'claim', 'claim', '[]', ?, ?, ?, NULL, NULL, ?, NULL, ?)`,
  ).run(eventId, ctx.nodeId, nextOriginSeq(db, ctx.nodeId), hlc, lease.scope_id, lease.task_id, rev, ctx.clientId, sessionRef, canonicalJson(payload), nowIso());
  signStoredEvent(db, eventId, ctx.flags);
  applyEvent(db, { eventId, scopeId: lease.scope_id, entryId: lease.task_id, op: "claim", part: "claim", rev, clientId: ctx.clientId, hlc, payload, prev: null });
  return true;
}

/** What a claim returns. Under an effective policy of `warn` (PA-8), an overlap tells the agent to tell the user first (SPEC 7.5.3). */
function claimResult(db: Database.Database, scope: { id: string; name: string }, lease: LeaseRow, scan: OverlapScan): unknown {
  const overlaps = scan.overlaps.map((o) => overlapOut(db, scope, o));
  const warn = overlaps.length > 0 && effectiveIntentPolicy(db, scope.id) === "warn";
  return { lease: toLeaseOut(db, scope, lease), overlaps, intent_unknown: scan.intentUnknown, ...(warn ? { instruction: "Tell the user before proceeding" } : {}) };
}

/**
 * The holder's session state (SPEC 7.5.5). Sessions are local to a node, so a claim made on another
 * node is "unknown", as is one with no session row of the holder's, or a silent running session.
 */
function holderSessionState(db: Database.Database, nodeId: string, lease: LeaseRow): string {
  if (!lease.session_ref) return "unknown";
  const row = db
    .prepare(
      `SELECT s.state, s.last_seen_hlc FROM sessions s JOIN events e ON e.event_id = ?
       WHERE s.session_ref = ? AND s.client_id = ? AND e.origin_node = ?`,
    )
    .get(lease.claim_event, lease.session_ref, lease.holder, nodeId) as { state: string; last_seen_hlc: string } | undefined;
  if (!row) return "unknown";
  const running = row.state === "active" || row.state === "compacting";
  return running && Date.now() - decodeHlc(row.last_seen_hlc).physical >= SESSION_SILENT_MS ? "unknown" : row.state;
}

/** The holder's latest event in the lease's scope (SPEC 7.5.5): when, and what kind. */
function lastActivity(db: Database.Database, lease: LeaseRow): { at: string; kind: string } | null {
  const row = db.prepare("SELECT hlc, op FROM events WHERE scope_id = ? AND client_id = ? ORDER BY hlc DESC LIMIT 1").get(lease.scope_id, lease.holder) as
    | { hlc: string; op: string }
    | undefined;
  return row ? { at: new Date(decodeHlc(row.hlc).physical).toISOString(), kind: row.op } : null;
}

/** Up to 10 commit pointers (SPEC 7.5.5) journaled by the holder in this scope since the claim, newest first. */
function commitsSinceClaim(db: Database.Database, lease: LeaseRow): { sha: string; subject: string }[] {
  const rows = db
    .prepare(
      `SELECT e.title AS subject, r.target AS target FROM relations r JOIN entries e ON e.entry_id = r.entry_id
       WHERE r.type = 'points_to' AND r.target LIKE 'commit:%' AND r.removed_event IS NULL
         AND e.scope_id = ? AND e.created_by = ? AND e.created_hlc > ?
       ORDER BY e.created_hlc DESC LIMIT 10`,
    )
    .all(lease.scope_id, lease.holder, lease.claim_hlc) as { subject: string; target: string }[];
  return rows.map((r) => ({ sha: r.target.slice("commit:".length), subject: r.subject }));
}

function buildClaimStale(db: Database.Database, nodeId: string, scope: { name: string }, lease: LeaseRow): CtxdError {
  const handoffs = db
    .prepare(
      "SELECT entry_id, title, updated_hlc FROM entries WHERE scope_id = ? AND kind = 'handoff' AND created_by = ? AND updated_hlc > ? ORDER BY updated_hlc DESC LIMIT 3",
    )
    .all(lease.scope_id, lease.holder, lease.claim_hlc) as { entry_id: string; title: string; updated_hlc: string }[];
  return new CtxdError(
    "CLAIM_STALE",
    "This task's claim expired",
    {
      holder: loadClientName(db, lease.holder),
      claimed_at: lease.claim_hlc,
      expired_at: lease.expires_at,
      last_activity: lastActivity(db, lease),
      holder_session_state: holderSessionState(db, nodeId, lease),
      commits_since_claim: commitsSinceClaim(db, lease),
      handoffs_since_claim: handoffs.map((h) => ({ id: h.entry_id, title: h.title, at: h.updated_hlc })),
      paths: lease.paths !== null ? (JSON.parse(lease.paths) as string[]) : null,
    },
    undefined,
    "Check whether this work is already done before taking over. Retry with take_over: true to proceed.",
  );
}

/** Files from journaled commit pointers (W4) by the holder in this scope since the claim, deduped. */
export function commitPointerChangedFiles(db: Database.Database, lease: Pick<LeaseRow, "scope_id" | "holder" | "claim_hlc">): string[] {
  const rows = db
    .prepare(
      `SELECT e.body AS body FROM relations r JOIN entries e ON e.entry_id = r.entry_id
       WHERE r.type = 'points_to' AND r.target LIKE 'commit:%' AND r.removed_event IS NULL
         AND e.scope_id = ? AND e.created_by = ? AND e.created_hlc > ?`,
    )
    .all(lease.scope_id, lease.holder, lease.claim_hlc) as { body: string }[];
  const files = new Set<string>();
  for (const row of rows) {
    if (row.body === "(no file list)") continue;
    for (const line of row.body.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) files.add(trimmed);
    }
  }
  return [...files];
}

/**
 * Working-tree files from the latest checkpoint (PreCompact or Stop, src/hooks/checkpoint.ts)
 * written since the claim by one of the holder's sessions: the lease's recorded `session_ref`,
 * and the releasing call's `session` when `sessions` records it for the holder in this scope.
 * Either must name a session of the holder's client. Undefined when no such checkpoint exists,
 * or when it holds no git facts (written outside git or when git failed: `head` is null); []
 * when one exists with a clean tree. Paths that fail 7.5.1 normalization are dropped rather than
 * failing the release.
 *
 * Together with the commit pointers since the claim, this is the change set relative to
 * `base_head`, with two known limits: a file already dirty when the claim was taken is still
 * listed (no working-tree baseline is recorded at claim time), and the checkpoint is as of the
 * last PreCompact or Stop, so edits made after it are missed until the next one. Callers that
 * know better pass `changed_files` explicitly.
 */
function checkpointChangedFiles(db: Database.Database, dataDir: string, lease: LeaseRow, session: string | undefined): string[] | undefined {
  const holderPrefix = `${loadClientName(db, lease.holder)}:`;
  const claimedAtMs = decodeHlc(lease.claim_hlc).physical;
  let latest: ReturnType<typeof readCheckpoint>;
  const refs = [lease.session_ref];
  if (session && session !== lease.session_ref) {
    const known = db.prepare("SELECT 1 FROM sessions WHERE session_ref = ? AND client_id = ? AND scope_id = ?").get(session, lease.holder, lease.scope_id);
    if (known) refs.push(session);
  }
  for (const ref of refs) {
    if (!ref || !ref.startsWith(holderPrefix)) continue;
    const checkpoint = readCheckpoint(dataDir, ref);
    if (!checkpoint || checkpoint.head === null || Date.parse(checkpoint.at) < claimedAtMs) continue;
    if (!latest || Date.parse(checkpoint.at) > Date.parse(latest.at)) latest = checkpoint;
  }
  return latest && cleanDerivedPaths(latest.changedFiles);
}

function releaseTask(ctx: WriteContext, input: ClaimInput, scope: { id: string; name: string }, client: ClientInfo): unknown {
  const { db } = ctx;
  if (!input.task_id) throw new CtxdError("VALIDATION", "task_id is required to release a claim", {}, "task_id");
  const parsed = parseRef(input.task_id);
  const taskId = parsed ? parsed.id : input.task_id;

  const lease = db.prepare("SELECT * FROM leases WHERE task_id = ? AND scope_id = ?").get(taskId, scope.id) as LeaseRow | undefined;
  if (!lease || lease.state !== "active") throw new CtxdError("NOT_FOUND", "No active claim on this task", {}, "task_id");
  if (lease.holder !== ctx.clientId && client.vendor !== "human") {
    throw new CtxdError("NOT_ALLOWED", "Only the holder or the human client can release this claim");
  }

  let changedFiles: string[] | null = null;
  if (input.changed_files !== undefined) {
    const cleaned = cleanPaths(db, ctx.clientId, scope.id, "changed_files", input.changed_files);
    try {
      changedFiles = [...new Set(cleaned.map(normalizeChangedPath))];
    } catch (err) {
      throw new CtxdError("VALIDATION", (err as IntentError).message, {}, "changed_files");
    }
  } else {
    // "Derived from git" (SPEC 7.5.4): the union of files in commit pointers the PostToolUse hook
    // recorded for the holder in this scope since the claim (src/hooks/writeMoments.ts's W4), plus
    // the working-tree changes in the holder session's latest checkpoint since the claim.
    const commitFiles = cleanDerivedPaths(commitPointerChangedFiles(db, lease));
    const treeFiles = ctx.dataDir !== undefined ? checkpointChangedFiles(db, ctx.dataDir, lease, input.session) : undefined;
    changedFiles = commitFiles.length > 0 || treeFiles !== undefined ? [...new Set([...commitFiles, ...(treeFiles ?? [])])] : null;
  }

  const leasePaths = lease.paths !== null ? (JSON.parse(lease.paths) as string[]) : undefined;
  const drift = changedFiles !== null ? (computeDrift(leasePaths, changedFiles) ?? null) : null;

  const eventId = newId();
  const hlc = nextEventHlc(ctx.db, ctx.clock);
  const sessionRef = input.session ?? null;
  const payload = { changed_files: changedFiles, drift };
  const rev = makeRev(1, eventId);

  db.transaction(() => {
    db.prepare(
      `INSERT INTO events (event_id, origin_node, origin_seq, hlc, scope_id, entry_id, op, part, parent_revs, rev, client_id, session_ref, request_id, request_hash, payload, prev, received_at)
       VALUES (?, ?, ?, ?, ?, ?, 'release', 'claim', ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
    ).run(eventId, ctx.nodeId, nextOriginSeq(db, ctx.nodeId), hlc, scope.id, taskId, canonicalJson([lease.claim_hlc]), rev, ctx.clientId, sessionRef, input.request_id ?? null, canonicalJson(payload), nowIso());
    signStoredEvent(db, eventId, ctx.flags);
    applyEvent(db, { eventId, scopeId: scope.id, entryId: taskId, op: "release", part: "claim", rev, clientId: ctx.clientId, hlc, payload, prev: null });
  })();

  const released = db.prepare("SELECT * FROM leases WHERE task_id = ?").get(taskId) as LeaseRow;
  return { lease: toLeaseOut(db, scope, released), ...boundedFiles("changed_files", changedFiles), ...boundedFiles("drift", drift) };
}

/** `{key: first 200 files}`, plus `<key>_omitted` when there are more. null (unknown) stays null. */
function boundedFiles<K extends string>(key: K, files: string[] | null) {
  const omitted = (files?.length ?? 0) - MAX_LISTED_FILES;
  return {
    [key]: files?.slice(0, MAX_LISTED_FILES) ?? null,
    ...(omitted > 0 ? { [`${key}_omitted`]: omitted } : {}),
  } as Record<K, string[] | null>;
}

/** What `lease` overlaps now, among the other active claims in its scope. An inactive or suspended claim overlaps nothing. */
function currentOverlaps(db: Database.Database, scope: { id: string; name: string }, lease: LeaseRow): OverlapOut[] {
  if (lease.state !== "active" || lease.suspended_at !== null || lease.paths === null) return [];
  const paths = JSON.parse(lease.paths) as string[];
  return scanOverlappingLeases(db, scope.id, lease.task_id, paths).overlaps.map((o) => overlapOut(db, scope, o));
}

function listClaims(db: Database.Database, nodeId: string, scope: { id: string; name: string }): unknown {
  const rows = db.prepare("SELECT * FROM leases WHERE scope_id = ? ORDER BY claim_hlc DESC").all(scope.id) as LeaseRow[];
  const leases = rows.map(
    (r): ListedLeaseOut => ({
      ...toLeaseOut(db, scope, r),
      holder_session_state: holderSessionState(db, nodeId, r),
      overlaps: currentOverlaps(db, scope, r),
      ...boundedFiles("drift", r.drift !== null ? (JSON.parse(r.drift) as string[]) : null),
    }),
  );
  return { leases };
}
