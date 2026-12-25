/**
 * `ctxd tidy` (SPEC v8 7.6.7, PRD-context-hygiene-v1 section 7): one finding per candidate,
 * applied only once I confirm, as ordinary events. Never changes anything on its own.
 *
 * Five kinds of findings, mapped onto the four actions SPEC 7.6.7 names:
 * - superseded entries older than 90 days -> archive
 * - low-importance, old, long-unread entries (SPEC 11.3's own archive threshold: importance
 *   below 0.15, older than 180 days, unread for 90) -> archive
 * - entries past their review_after date -> review (applying snoozes it another default period)
 * - likely duplicates by title similarity -> merge (never auto-applied: deciding which entry's
 *   content wins is an editorial call this never makes for me)
 * - flags open longer than a week -> close a flag (applying unflags, reusing flag.ts's own
 *   unflagEntry rather than duplicating its restore-status logic)
 */
import type Database from "better-sqlite3";
import { allocateOriginSeq } from "./origin-seq.js";
import { newId, makeRev, revVersion } from "../core/ids.js";
import { nowIso } from "../core/time.js";
import { CtxdError } from "../core/errors.js";
import { canonicalJson } from "./idempotency.js";
import { authoredPayloadJson } from "./event-author.js";
import { formatRef, parseRef } from "../model/refs.js";
import { applyEvent } from "./materialize.js";
import { openFlagIds } from "./status-history.js";
import { loadClient } from "./snapshot.js";
import { unflagEntry } from "./flag.js";
import { entryColumns, entryImportance, hlcToMs, type EntryRow } from "../tools/support.js";
import type { WriteContext } from "./write.js";
import { signStoredEvent } from "../security/event-signatures.js";
import { nextEventHlc } from "./hlc.js";

const DAY_MS = 86_400_000;
const SUPERSEDED_ARCHIVE_DAYS = 90;
const STALE_ARCHIVE_AGE_DAYS = 180;
const STALE_ARCHIVE_UNREAD_DAYS = 90;
const STALE_ARCHIVE_IMPORTANCE = 0.15;
const DUPLICATE_TITLE_SIMILARITY = 0.8;
const STALE_FLAG_DAYS = 7;

export type TidyKind = "archive-superseded" | "archive-stale" | "review-due" | "duplicate" | "stale-flag";

export interface TidyFinding {
  kind: TidyKind;
  ref: string;
  /** The other half of a duplicate pair. */
  other?: string;
  reason: string;
}

type Row = EntryRow & { scope_name: string };

/** Which entries a finder looks at: every one, one scope's, or just those of a finding being rechecked. */
interface Filter {
  scopeId?: string;
  entryIds?: readonly string[];
}

function filterSql({ scopeId, entryIds }: Filter): { sql: string; args: string[] } {
  const scope = scopeId ? " AND e.scope_id = ?" : "";
  const ids = entryIds ? ` AND e.entry_id IN (${entryIds.map(() => "?").join(", ")})` : "";
  return { sql: scope + ids, args: [...(scopeId ? [scopeId] : []), ...(entryIds ?? [])] };
}

/** `extraArgs` bind to `?` placeholders in `where`, in order, before the filter's own. */
function loadRows(db: Database.Database, where: string, filter: Filter, extraArgs: readonly unknown[] = []): Row[] {
  const { sql, args } = filterSql(filter);
  return db
    .prepare(`SELECT ${entryColumns("e")}, s.name AS scope_name FROM entries e JOIN scopes s ON s.scope_id = e.scope_id WHERE ${where}${sql}`)
    .all(...extraArgs, ...args) as Row[];
}

/** Jaccard similarity over lowercase word sets; a simple, explainable heuristic, not a model. */
function titleSimilarity(a: string, b: string): number {
  const wordsOf = (s: string): Set<string> => new Set(s.toLowerCase().split(/\W+/).filter(Boolean));
  const wordsA = wordsOf(a);
  const wordsB = wordsOf(b);
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  let intersection = 0;
  for (const w of wordsA) if (wordsB.has(w)) intersection++;
  const union = new Set([...wordsA, ...wordsB]).size;
  return intersection / union;
}

function findSupersededToArchive(db: Database.Database, filter: Filter, now: number): TidyFinding[] {
  return loadRows(db, "e.status = 'superseded'", filter)
    .map((row) => ({ row, ageDays: (now - hlcToMs(row.updated_hlc)) / DAY_MS }))
    .filter(({ ageDays }) => ageDays > SUPERSEDED_ARCHIVE_DAYS)
    .map(({ row, ageDays }) => ({
      kind: "archive-superseded" as const,
      ref: formatRef(row.scope_name, row.entry_id),
      reason: `superseded ${Math.round(ageDays)} days ago`,
    }));
}

function findStaleToArchive(db: Database.Database, filter: Filter, now: number): TidyFinding[] {
  const findings: TidyFinding[] = [];
  for (const row of loadRows(db, "e.status = 'active'", filter)) {
    const ageDays = (now - hlcToMs(row.updated_hlc)) / DAY_MS;
    if (ageDays <= STALE_ARCHIVE_AGE_DAYS) continue;
    const stats = db.prepare("SELECT last_read_at FROM read_stats WHERE entry_id = ?").get(row.entry_id) as { last_read_at: string } | undefined;
    const unreadDays = stats ? (now - Date.parse(stats.last_read_at)) / DAY_MS : Infinity;
    if (unreadDays <= STALE_ARCHIVE_UNREAD_DAYS) continue;
    const importance = entryImportance(db, row, now);
    if (importance >= STALE_ARCHIVE_IMPORTANCE) continue;
    const unreadText = unreadDays === Infinity ? "never read" : `unread ${Math.round(unreadDays)} days`;
    findings.push({
      kind: "archive-stale",
      ref: formatRef(row.scope_name, row.entry_id),
      reason: `importance ${importance.toFixed(2)}, ${Math.round(ageDays)} days old, ${unreadText}`,
    });
  }
  return findings;
}

function findReviewDue(db: Database.Database, filter: Filter): TidyFinding[] {
  const today = nowIso().slice(0, 10);
  return loadRows(
    db,
    "e.review_after IS NOT NULL AND e.review_after <= ? AND e.status NOT IN ('archived','deleted','superseded','quarantined')",
    filter,
    [today],
  ).map((row) => ({ kind: "review-due" as const, ref: formatRef(row.scope_name, row.entry_id), reason: `review-by date ${row.review_after} has passed` }));
}

function findDuplicates(db: Database.Database, filter: Filter): TidyFinding[] {
  const groups = new Map<string, Row[]>();
  for (const row of loadRows(db, "e.status = 'active'", filter)) {
    const key = `${row.scope_id}:${row.kind}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const findings: TidyFinding[] = [];
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const similarity = titleSimilarity(group[i]!.title, group[j]!.title);
        if (similarity < DUPLICATE_TITLE_SIMILARITY) continue;
        findings.push({
          kind: "duplicate",
          ref: formatRef(group[i]!.scope_name, group[i]!.entry_id),
          other: formatRef(group[j]!.scope_name, group[j]!.entry_id),
          reason: `title similarity ${similarity.toFixed(2)}`,
        });
      }
    }
  }
  return findings;
}

function findStaleFlags(db: Database.Database, filter: Filter, now: number): TidyFinding[] {
  const { sql, args } = filterSql(filter);
  const rows = db
    .prepare(
      `SELECT f.flagged_hlc, e.entry_id, s.name AS scope_name FROM flags f
       JOIN entries e ON e.entry_id = f.entry_id JOIN scopes s ON s.scope_id = e.scope_id
       WHERE f.resolved IS NULL${sql}`,
    )
    .all(...args) as { flagged_hlc: string; entry_id: string; scope_name: string }[];
  return rows
    .map((row) => ({ row, ageDays: (now - hlcToMs(row.flagged_hlc)) / DAY_MS }))
    .filter(({ ageDays }) => ageDays > STALE_FLAG_DAYS)
    .map(({ row, ageDays }) => ({
      kind: "stale-flag" as const,
      ref: formatRef(row.scope_name, row.entry_id),
      reason: `flagged ${Math.round(ageDays)} days ago, still open`,
    }));
}

const FINDERS: Readonly<Record<TidyKind, (db: Database.Database, filter: Filter, now: number) => TidyFinding[]>> = {
  "archive-superseded": findSupersededToArchive,
  "archive-stale": findStaleToArchive,
  "review-due": findReviewDue,
  duplicate: findDuplicates,
  "stale-flag": findStaleFlags,
};

/** Read-only: every current finding, across every scope the caller has already read (filter by scopeId if given). Never changes anything. */
export function findTidyCandidates(db: Database.Database, scopeId?: string): TidyFinding[] {
  const now = Date.now();
  return Object.values(FINDERS).flatMap((find) => find(db, { scopeId }, now));
}

/**
 * Whether one finding still holds, looking only at its own entry or pair. `state` identifies what
 * those entries held: any content or status change, or a new flag, gives a different value. One
 * transaction, so the finding and `state` describe the same snapshot.
 */
export function recheckTidyFinding(db: Database.Database, finding: TidyFinding): { finding: TidyFinding; state: string } | undefined {
  const refs = finding.other === undefined ? [finding.ref] : [finding.ref, finding.other];
  const entryIds = refs.map((ref) => parseRef(ref)?.id ?? ref);
  return db.transaction(() => {
    const current = FINDERS[finding.kind](db, { entryIds }, Date.now())[0];
    if (!current) return undefined;
    const revs = db.prepare("SELECT content_rev, status_rev, purged_at FROM entries WHERE entry_id = ?");
    return { finding: current, state: JSON.stringify(entryIds.map((id) => [revs.get(id), openFlagIds(db, id)])) };
  })();
}

interface ResolvedEntry {
  entry_id: string;
  scope_id: string;
  status: string;
  status_rev: string;
  kind: string;
  review_after: string | null;
  purged_at: string | null;
}

/** A purged entry is not found here, as for an update (SPEC 7.6.6): peers strip a late status event for it, so accepting one would diverge this node (#355). */
function resolveEntryRow(db: Database.Database, ref: string): ResolvedEntry {
  const parsed = parseRef(ref);
  const id = parsed ? parsed.id : ref;
  const row = db.prepare("SELECT entry_id, scope_id, status, status_rev, kind, review_after, purged_at FROM entries WHERE entry_id = ?").get(id) as ResolvedEntry | undefined;
  if (!row || row.purged_at !== null) throw new CtxdError("NOT_FOUND", `Entry not found: ${ref}`, {}, "ref");
  return row;
}

/** A standalone status-change event, outside writeEntry's own transaction (SPEC 7.6.7 applies tidy actions "as ordinary events"). */
export function setEntryStatus(ctx: WriteContext, ref: string, newStatus: string): void {
  const { db } = ctx;
  const row = resolveEntryRow(db, ref);
  const eventId = newId();
  const hlc = nextEventHlc(ctx.db, ctx.clock);
  const rev = makeRev(revVersion(row.status_rev) + 1, eventId);
  // Archive and supersede close the flags they saw open (SPEC 7.6.1, #253).
  const closes = newStatus === "archived" || newStatus === "superseded";
  const payload = closes ? { status: newStatus, closes_flags: openFlagIds(db, row.entry_id) } : { status: newStatus };
  const prev = { status: row.status };
  const nextSeq = allocateOriginSeq(db, ctx.nodeId);
  db.transaction(() => {
    db.prepare(
      `INSERT INTO events (event_id, origin_node, origin_seq, hlc, scope_id, entry_id, op, part, parent_revs, rev, client_id, session_ref, request_id, request_hash, payload, prev, received_at)
       VALUES (?, ?, ?, ?, ?, ?, 'status', 'status', ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
    ).run(eventId, ctx.nodeId, nextSeq, hlc, row.scope_id, row.entry_id, canonicalJson([row.status_rev]), rev, ctx.clientId, authoredPayloadJson(db, ctx.clientId, "status", "status", payload), canonicalJson(prev), nowIso());
    signStoredEvent(db, eventId, ctx.flags);
    applyEvent(db, { eventId, scopeId: row.scope_id, entryId: row.entry_id, op: "status", part: "status", rev, clientId: ctx.clientId, hlc, payload, prev });
  })();
}

/**
 * Changes only the review date, as a status event whose payload is `review_after` (SPEC 7.6.7), so
 * it survives a rebuild and replicates. Shared by tidy's snooze and the Markdown mirror.
 */
export function setReviewAfter(ctx: WriteContext, entryId: string, value: string | null): void {
  const { db } = ctx;
  // Immediate: the write lock is held from the read on, so no purge or status change can land in between.
  db.transaction(() => {
    const row = resolveEntryRow(db, entryId);
    const eventId = newId();
    const hlc = nextEventHlc(db, ctx.clock);
    const rev = makeRev(revVersion(row.status_rev) + 1, eventId);
    const payload = { review_after: value };
    const prev = { review_after: row.review_after };
    const nextSeq = allocateOriginSeq(db, ctx.nodeId);
    db.prepare(
      `INSERT INTO events (event_id, origin_node, origin_seq, hlc, scope_id, entry_id, op, part, parent_revs, rev, client_id, session_ref, request_id, request_hash, payload, prev, received_at)
       VALUES (?, ?, ?, ?, ?, ?, 'status', 'status', ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
    ).run(eventId, ctx.nodeId, nextSeq, hlc, row.scope_id, row.entry_id, canonicalJson([row.status_rev]), rev, ctx.clientId, authoredPayloadJson(db, ctx.clientId, "status", "status", payload), canonicalJson(prev), nowIso());
    signStoredEvent(db, eventId, ctx.flags);
    applyEvent(db, { eventId, scopeId: row.scope_id, entryId: row.entry_id, op: "status", part: "status", rev, clientId: ctx.clientId, hlc, payload, prev });
  }).immediate();
}

/** Pushes review_after forward by this entry's own default period again, i.e. "I reviewed it, remind me later." A kind with no default cannot reach a review-due finding in the first place. */
function snoozeReview(ctx: WriteContext, ref: string, days: number): void {
  setReviewAfter(ctx, resolveEntryRow(ctx.db, ref).entry_id, new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10));
}

const REVIEW_SNOOZE_DAYS_BY_KIND: Readonly<Record<string, number>> = {
  status: 14,
  handoff: 30,
  fact: 180,
  lesson: 180,
  preference: 365,
};

export interface TidyApplyResult {
  ref: string;
  action: string;
}

/** Applies exactly one finding, human only (SPEC's access table: review-adjacent actions are human only). Never applies a duplicate finding: deciding which side wins is an editorial call this makes for me, not without me. */
export function applyTidyFinding(ctx: WriteContext, finding: TidyFinding): TidyApplyResult {
  const client = loadClient(ctx.db, ctx.clientId);
  if (!client || client.vendor !== "human") throw new CtxdError("NOT_ALLOWED", "ctxd tidy --apply is human only");

  switch (finding.kind) {
    case "archive-superseded":
    case "archive-stale":
      setEntryStatus(ctx, finding.ref, "archived");
      return { ref: finding.ref, action: "archived" };
    case "review-due": {
      const row = resolveEntryRow(ctx.db, finding.ref);
      const days = REVIEW_SNOOZE_DAYS_BY_KIND[row.kind] ?? 90;
      snoozeReview(ctx, finding.ref, days);
      return { ref: finding.ref, action: `review snoozed ${days} more days` };
    }
    case "stale-flag": {
      const result = unflagEntry(ctx, finding.ref);
      return { ref: finding.ref, action: `unflagged (${result.flags_closed} closed)` };
    }
    case "duplicate":
      throw new CtxdError(
        "VALIDATION",
        `Duplicate suggestions are never auto-applied: decide by hand which of ${finding.ref} and ${finding.other} to keep, then supersede or archive the other`,
        {},
        "ref",
      );
  }
}

/**
 * Applies a finding the user accepted, only if it still holds and nothing about its entries changed
 * since `state` was read. The check and the write share one transaction. Undefined: nothing applied.
 */
export function applyTidyFindingIfUnchanged(ctx: WriteContext, finding: TidyFinding, state: string): TidyApplyResult | undefined {
  return ctx.db.transaction(() => (recheckTidyFinding(ctx.db, finding)?.state === state ? applyTidyFinding(ctx, finding) : undefined)).immediate();
}
