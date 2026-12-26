/**
 * `ctxd review` (SPEC v6 section 13's CLI reference, 10.4's review rules, 7.4's conflict
 * policies and 7.6's drift notice): the human-only review queue, approvals and review-rule
 * management.
 *
 * `conflicted` and `auto_resolved` are both artifacts of a *concurrent* event arriving from
 * another node (SPEC 7.4's "Content of status, brief: last writer wins... listed in review as
 * 'auto-resolved'," and "Content of convention, fact, lesson, note, task: the entry moves to
 * conflicted"), populated by src/store/materialize.ts's conflict policies since M3 slice 3; a
 * single node that has never synced still sees both as empty, correctly, since it never receives
 * a concurrent event.
 *
 * Review rules (`--rules`, `--add-rule`, `--remove-rule`) read `scopes.review_policy` and write
 * it through an `acl` event (`saveRules`, M3 slice 6), the same mechanism `src/cli/grant.ts` and
 * `src/cli/pool.ts` now use for `client_grants`/`pool_grants`/`pool_members`/scope creation: SPEC
 * v6 10.4's "Rules travel through scope metadata events" closed the cross-cutting gap that used
 * to apply to all of them (SPEC v8 4; `src/store/materialize.ts`'s `applyAclEvent`).
 */
import type Database from "better-sqlite3";
import { allocateOriginSeq } from "./origin-seq.js";
import { makeRev, newId, revVersion } from "../core/ids.js";
import { nowIso } from "../core/time.js";
import { CtxdError } from "../core/errors.js";
import { KINDS } from "../core/kinds.js";
import { canonicalJson } from "./idempotency.js";
import { authoredPayloadJson } from "./event-author.js";
import { formatRef, parseRef } from "../model/refs.js";
import { appendAclEvent } from "./acl.js";
import { applyEvent } from "./materialize.js";
import { effectiveIntentPolicy, loadClient, loadClientName, loadScopeByName } from "./snapshot.js";
import type { WriteContext } from "./write.js";
import { signStoredEvent } from "../security/event-signatures.js";
import { listAccessRequests, type AccessRequestView } from "./hold.js";
import { nextEventHlc } from "./hlc.js";
import { contentConflictSiblingIds, contentStateAt, revChain, statusStateAt } from "./status-history.js";

export interface ReviewRule {
  kind: string;
  client?: string;
  confirmed_by_user?: boolean;
  action: "auto-accept";
}

export interface ReviewItem {
  ref: string;
  kind: string;
  title: string;
  created_by: string;
  at: string;
}

export interface NameClash {
  scope: string;
  kind: string;
  name: string;
  refs: string[];
}

export interface DriftNotice {
  ref: string;
  holder: string;
  drift: string[];
}

export interface Takeover {
  ref: string;
  holder: string;
  taken_over_from: string;
}

export interface RejectionSummary {
  client: string;
  scope: string | null;
  code: string;
  count: number;
}

export interface OpenFlag {
  problem: string;
  reason: string;
  flagged_by: string;
  at: string;
}

/** An entry with open flags or in `flagged` status (CH-3), with every open flag on it. */
export interface FlaggedEntry {
  ref: string;
  kind: string;
  title: string;
  flags: OpenFlag[];
}

/** The most items `ctxd review` lists in each of these sections (TS-5); the rest are only counted. */
export const REVIEW_LIMITS = { autoResolved: 10, quarantineBatches: 20, holdingScopes: 20, heldPerScope: 10 };

/** One side of an auto-resolved conflict over an entry's content. */
export interface ContentVersion {
  title: string;
  summary: string;
  body: string;
  tags: string[];
}

/**
 * A last-writer-wins outcome (SPEC 7.4): the revision that won the fork, the one that lost, so the
 * owner can recover it, and the entry as it is now, which later changes may have moved on. `won` or
 * `lost` is null when this node cannot rebuild that revision.
 */
export type AutoResolved = { ref: string; at: string } & (
  | { part: "content"; won: ContentVersion | null; lost: ContentVersion | null; current: ContentVersion }
  | { part: "status"; won: string | null; lost: string | null; current: string }
);

/** An open quarantine batch and how many of its entries still wait for a release or revert. */
export interface QuarantineBatch {
  batch_id: string;
  entries: number;
}

/** A holding scope with entries waiting for the owner (10.5.1). */
export interface HeldScope {
  scope: string;
  client: string;
  waiting: { ref: string; kind: string; title: string }[];
  omitted: number;
}

export interface ReviewReport {
  proposed: ReviewItem[];
  conflicted: ReviewItem[];
  auto_resolved: AutoResolved[];
  auto_resolved_omitted: number;
  quarantine_batches: QuarantineBatch[];
  quarantine_batches_omitted: number;
  holding_scopes: HeldScope[];
  holding_scopes_omitted: number;
  name_clashes: NameClash[];
  drift: DriftNotice[];
  takeovers: Takeover[];
  rejections: RejectionSummary[];
  mirror_conflicts: { path: string; ref: string; reason: string; at: string }[];
  archive_requests: { path: string; ref: string; at: string }[];
  /** Open access requests (PA-14), decided with `ctxd hold decide`. */
  access_requests: AccessRequestView[];
  /** Entries with open flags and each flag's problem, reason, author and time (CH-3, CH-AC-1). */
  flagged: FlaggedEntry[];
}

function mirrorConflicts(db: Database.Database): ReviewReport["mirror_conflicts"] {
  const rows = db.prepare("SELECT path, entry_id, reason, created_at FROM mirror_conflicts ORDER BY created_at DESC").all() as { path: string; entry_id: string; reason: string; created_at: string }[];
  return rows.map((row) => {
    const entry = db.prepare("SELECT scope_id FROM entries WHERE entry_id = ?").get(row.entry_id) as { scope_id: string };
    return { path: row.path, ref: entryRef(db, entry.scope_id, row.entry_id), reason: row.reason, at: row.created_at };
  });
}

function archiveRequests(db: Database.Database): ReviewReport["archive_requests"] {
  const rows = db.prepare("SELECT path, entry_id, created_at FROM archive_requests ORDER BY created_at DESC").all() as { path: string; entry_id: string; created_at: string }[];
  return rows.map((row) => {
    const entry = db.prepare("SELECT scope_id FROM entries WHERE entry_id = ?").get(row.entry_id) as { scope_id: string };
    return { path: row.path, ref: entryRef(db, entry.scope_id, row.entry_id), at: row.created_at };
  });
}

function entryRef(db: Database.Database, scopeId: string, entryId: string): string {
  const scope = db.prepare("SELECT name FROM scopes WHERE scope_id = ?").get(scopeId) as { name: string };
  return formatRef(scope.name, entryId);
}

/** Proposed entries in a holding scope are left to the bounded holding scopes section (TS-5). */
function itemsByStatus(db: Database.Database, status: "proposed" | "conflicted"): ReviewItem[] {
  const listedElsewhere = status === "proposed" ? "AND e.scope_id NOT IN (SELECT scope_id FROM scopes WHERE kind = 'hold')" : "";
  const rows = db
    .prepare(
      `SELECT e.entry_id, e.scope_id, e.kind, e.title, e.created_by, e.created_hlc
       FROM entries e WHERE e.status = ? ${listedElsewhere} ORDER BY e.created_hlc DESC`,
    )
    .all(status) as { entry_id: string; scope_id: string; kind: string; title: string; created_by: string; created_hlc: string }[];
  return rows.map((r) => ({
    ref: entryRef(db, r.scope_id, r.entry_id),
    kind: r.kind,
    title: r.title,
    created_by: loadClientName(db, r.created_by),
    at: r.created_hlc,
  }));
}

/**
 * Every entry with an open flag or still in `flagged` status, in entry_id order, open flags oldest
 * first. An edit closes the open flags but keeps the status (#284), so such an entry is listed with
 * no flags until it is unflagged. Read only.
 */
function flaggedEntries(db: Database.Database): FlaggedEntry[] {
  const entries = db
    .prepare(
      `SELECT entry_id, scope_id, kind, title FROM entries
       WHERE status = 'flagged' OR entry_id IN (SELECT entry_id FROM flags WHERE resolved IS NULL)
       ORDER BY entry_id`,
    )
    .all() as { entry_id: string; scope_id: string; kind: string; title: string }[];
  const openFlags = db.prepare(
    "SELECT problem, reason, flagged_by, flagged_hlc FROM flags WHERE entry_id = ? AND resolved IS NULL ORDER BY flagged_hlc, flag_id",
  );
  return entries.map((e) => ({
    ref: entryRef(db, e.scope_id, e.entry_id),
    kind: e.kind,
    title: e.title,
    flags: (openFlags.all(e.entry_id) as { problem: string; reason: string; flagged_by: string; flagged_hlc: string }[]).map((f) => ({
      problem: f.problem,
      reason: f.reason,
      flagged_by: loadClientName(db, f.flagged_by),
      at: f.flagged_hlc,
    })),
  }));
}

/**
 * The revision that beat `lostRev` (SPEC 7.4): the first one the winning history, the chain under
 * `headRev`, took after the point where the two forked. Later changes on that chain are not it.
 */
function winningRev(db: Database.Database, entryId: string, headRev: string, lostRev: string): string | undefined {
  const lost = new Set(revChain(db, entryId, lostRev).map((e) => e.rev));
  const winning = revChain(db, entryId, headRev);
  const fork = winning.findIndex((e) => lost.has(e.rev));
  return fork > 0 && winning[fork]!.rev !== lostRev ? winning[fork - 1]!.rev : undefined;
}

/**
 * Newest first. A purged entry is never listed: purge drops its siblings, and the `purged_at` filter
 * keeps any row that survived from showing erased content (SPEC 7.6.6).
 */
function autoResolved(db: Database.Database): { items: AutoResolved[]; omitted: number } {
  const from = `FROM entry_siblings es
       JOIN entries e ON e.entry_id = es.entry_id
       JOIN events ev ON ev.event_id = es.event_id
       WHERE es.reason = 'lww' AND e.purged_at IS NULL`;
  const total = (db.prepare(`SELECT COUNT(*) AS n ${from}`).get() as { n: number }).n;
  const rows = db
    .prepare(
      `SELECT es.part, es.rev, e.entry_id, e.scope_id, e.title, e.summary, e.body, e.tags, e.status, e.content_rev, e.status_rev, ev.hlc ${from}
       ORDER BY ev.hlc DESC, es.event_id LIMIT ?`,
    )
    .all(REVIEW_LIMITS.autoResolved) as {
    part: "content" | "status";
    rev: string;
    entry_id: string;
    scope_id: string;
    title: string;
    summary: string;
    body: string;
    tags: string;
    status: string;
    content_rev: string;
    status_rev: string;
    hlc: string;
  }[];
  const version = (v: { title: string; summary: string; body: string; tags: string }): ContentVersion => ({
    title: v.title,
    summary: v.summary,
    body: v.body,
    tags: JSON.parse(v.tags) as string[],
  });
  const items = rows.map((r): AutoResolved => {
    const base = { ref: entryRef(db, r.scope_id, r.entry_id), at: r.hlc };
    const won = winningRev(db, r.entry_id, r.part === "status" ? r.status_rev : r.content_rev, r.rev);
    if (r.part === "status") {
      const statusAt = (rev: string) => statusStateAt(db, r.entry_id, rev)?.status ?? null;
      return { ...base, part: "status", won: won ? statusAt(won) : null, lost: statusAt(r.rev), current: r.status };
    }
    const contentAt = (rev: string) => {
      const state = contentStateAt(db, r.entry_id, rev);
      return state ? version(state) : null;
    };
    return { ...base, part: "content", won: won ? contentAt(won) : null, lost: contentAt(r.rev), current: version(r) };
  });
  return { items, omitted: total - items.length };
}

/** Open quarantine batches (SPEC 7.6.2), newest first. Rollback batches are not quarantines. */
function quarantineBatches(db: Database.Database): { items: QuarantineBatch[]; omitted: number } {
  const where = "FROM batches b WHERE b.kind = 'quarantine' AND b.state = 'open'";
  const total = (db.prepare(`SELECT COUNT(*) AS n ${where}`).get() as { n: number }).n;
  const items = db
    .prepare(
      `SELECT b.batch_id, (SELECT COUNT(*) FROM batch_members m WHERE m.batch_id = b.batch_id AND m.outcome IS NULL) AS entries
       ${where} ORDER BY b.created_hlc DESC LIMIT ?`,
    )
    .all(REVIEW_LIMITS.quarantineBatches) as QuarantineBatch[];
  return { items, omitted: total - items.length };
}

/** Holding scopes with entries still `proposed`, oldest entry first. */
function heldScopes(db: Database.Database): { items: HeldScope[]; omitted: number } {
  const waiting = "status = 'proposed' AND purged_at IS NULL";
  const scopes = db
    .prepare(
      `SELECT s.scope_id, s.name, s.owner FROM scopes s
       WHERE s.kind = 'hold' AND EXISTS (SELECT 1 FROM entries WHERE scope_id = s.scope_id AND ${waiting})
       ORDER BY s.name`,
    )
    .all() as { scope_id: string; name: string; owner: string | null }[];
  const items = scopes.slice(0, REVIEW_LIMITS.holdingScopes).map((s) => {
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE scope_id = ? AND ${waiting}`).get(s.scope_id) as { n: number }).n;
    const rows = db
      .prepare(`SELECT entry_id, kind, title FROM entries WHERE scope_id = ? AND ${waiting} ORDER BY created_hlc LIMIT ?`)
      .all(s.scope_id, REVIEW_LIMITS.heldPerScope) as { entry_id: string; kind: string; title: string }[];
    return {
      scope: s.name,
      client: s.owner ? loadClientName(db, s.owner) : "unknown",
      waiting: rows.map((r) => ({ ref: formatRef(s.name, r.entry_id), kind: r.kind, title: r.title })),
      omitted: total - rows.length,
    };
  });
  return { items, omitted: scopes.length - items.length };
}

/**
 * Two entries share a name when a brief, catalog or lookup would show them under the same text:
 * `title` for every kind except `skill`, whose displayed name is `skill_name` (SPEC v6 4.3). Not
 * `entries.slug`: slugify() (src/fsview/paths.ts) appends each entry's own id, so two different
 * entries can never actually share a slug; the schema's "entries created offline... may collide"
 * comment on that index predates that suffix and is itself stale, not a reason to group by it.
 */
function nameClashes(db: Database.Database): NameClash[] {
  const byTitle = db
    .prepare(
      `SELECT scope_id, kind, title AS name FROM entries
       WHERE status != 'deleted' AND kind != 'skill'
       GROUP BY scope_id, kind, title HAVING COUNT(*) > 1`,
    )
    .all() as { scope_id: string; kind: string; name: string }[];
  const bySkillName = db
    .prepare(
      `SELECT scope_id, 'skill' AS kind, skill_name AS name FROM entries
       WHERE status != 'deleted' AND kind = 'skill' AND skill_name IS NOT NULL
       GROUP BY scope_id, skill_name HAVING COUNT(*) > 1`,
    )
    .all() as { scope_id: string; kind: string; name: string }[];

  return [...byTitle, ...bySkillName].map((g) => {
    const members = (
      g.kind === "skill"
        ? db.prepare("SELECT entry_id FROM entries WHERE scope_id = ? AND kind = 'skill' AND skill_name = ? AND status != 'deleted' ORDER BY created_hlc ASC").all(g.scope_id, g.name)
        : db.prepare("SELECT entry_id FROM entries WHERE scope_id = ? AND kind = ? AND title = ? AND status != 'deleted' ORDER BY created_hlc ASC").all(g.scope_id, g.kind, g.name)
    ) as { entry_id: string }[];
    const scope = db.prepare("SELECT name FROM scopes WHERE scope_id = ?").get(g.scope_id) as { name: string };
    return { scope: scope.name, kind: g.kind, name: g.name, refs: members.map((m) => formatRef(scope.name, m.entry_id)) };
  });
}

/** Releases under a scope whose effective intent policy is strict (PA-8) and whose drift is non-empty (SPEC 7.5.4). */
function driftNotices(db: Database.Database): DriftNotice[] {
  const rows = db
    .prepare(
      `SELECT l.task_id, l.scope_id, l.holder, l.drift FROM leases l
       JOIN scopes s ON s.scope_id = l.scope_id
       WHERE l.state = 'released' AND l.drift IS NOT NULL AND l.drift != '[]'`,
    )
    .all() as { task_id: string; scope_id: string; holder: string; drift: string }[];
  const strict = new Set([...new Set(rows.map((r) => r.scope_id))].filter((id) => effectiveIntentPolicy(db, id) === "strict"));
  return rows.filter((r) => strict.has(r.scope_id)).map((r) => ({ ref: entryRef(db, r.scope_id, r.task_id), holder: loadClientName(db, r.holder), drift: JSON.parse(r.drift) as string[] }));
}

function takeovers(db: Database.Database): Takeover[] {
  const rows = db
    .prepare(
      `SELECT task_id, scope_id, holder, taken_over_by FROM leases WHERE taken_over_by IS NOT NULL`,
    )
    .all() as { task_id: string; scope_id: string; holder: string; taken_over_by: string }[];
  return rows.map((r) => ({ ref: entryRef(db, r.scope_id, r.task_id), holder: loadClientName(db, r.holder), taken_over_from: loadClientName(db, r.taken_over_by) }));
}

/** Rejections in the last `days` days, grouped by client, scope and error code (SPEC v6 6.1). */
function rejectionSummary(db: Database.Database, days: number): RejectionSummary[] {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT client_id, scope_id, code, COUNT(*) AS n FROM rejections
       WHERE at >= ? GROUP BY client_id, scope_id, code ORDER BY n DESC`,
    )
    .all(since) as { client_id: string; scope_id: string | null; code: string; n: number }[];
  return rows.map((r) => ({
    client: loadClientName(db, r.client_id),
    scope: r.scope_id ? (db.prepare("SELECT name FROM scopes WHERE scope_id = ?").get(r.scope_id) as { name: string } | undefined)?.name ?? null : null,
    code: r.code,
    count: r.n,
  }));
}

export function buildReviewReport(db: Database.Database, rejectionWindowDays = 7): ReviewReport {
  const resolved = autoResolved(db);
  const batches = quarantineBatches(db);
  const held = heldScopes(db);
  return {
    proposed: itemsByStatus(db, "proposed"),
    conflicted: itemsByStatus(db, "conflicted"),
    auto_resolved: resolved.items,
    auto_resolved_omitted: resolved.omitted,
    quarantine_batches: batches.items,
    quarantine_batches_omitted: batches.omitted,
    holding_scopes: held.items,
    holding_scopes_omitted: held.omitted,
    name_clashes: nameClashes(db),
    drift: driftNotices(db),
    takeovers: takeovers(db),
    rejections: rejectionSummary(db, rejectionWindowDays),
    mirror_conflicts: mirrorConflicts(db),
    archive_requests: archiveRequests(db),
    access_requests: listAccessRequests(db),
    flagged: flaggedEntries(db),
  };
}

function nextOriginSeq(db: Database.Database, nodeId: string): number {
  return allocateOriginSeq(db, nodeId);
}

/** `ctxd review --approve <ref>` (human only): moves a proposed or conflicted entry to active. */
export function resolveEntry(ctx: WriteContext, ref: string): { ref: string; status: string; kind: string } {
  const { db } = ctx;
  const client = loadClient(db, ctx.clientId);
  if (!client) throw new CtxdError("UNAUTHORIZED", "Unknown or revoked client");
  if (client.vendor !== "human") throw new CtxdError("NOT_ALLOWED", "Review actions are human only");

  const parsed = parseRef(ref);
  const id = parsed ? parsed.id : ref;
  const row = db.prepare("SELECT entry_id, scope_id, kind, status, status_rev FROM entries WHERE entry_id = ?").get(id) as
    | { entry_id: string; scope_id: string; kind: string; status: string; status_rev: string }
    | undefined;
  if (!row) throw new CtxdError("NOT_FOUND", `Entry not found: ${ref}`, {}, "ref");
  if (row.status !== "proposed" && row.status !== "conflicted") {
    throw new CtxdError("VALIDATION", "Entry is not proposed or conflicted", {}, "ref");
  }

  const eventId = newId();
  const hlc = nextEventHlc(ctx.db, ctx.clock);
  const rev = makeRev(revVersion(row.status_rev) + 1, eventId);
  // The content conflict losers this approval saw, the only ones it settles: a conflict that
  // arrives later, or concurrently, keeps the entry conflicted (Spec 7.4, #322).
  // Always written, empty when the entry was only proposed: a resolve without the field is read
  // as one written before #322 and settles every older loser, including ones this approver never saw.
  const payload: Record<string, unknown> = { resolves_siblings: row.status === "conflicted" ? contentConflictSiblingIds(db, row.entry_id) : [] };

  db.transaction(() => {
    db.prepare(
      `INSERT INTO events (event_id, origin_node, origin_seq, hlc, scope_id, entry_id, op, part, parent_revs, rev, client_id, session_ref, request_id, request_hash, payload, prev, received_at)
       VALUES (?, ?, ?, ?, ?, ?, 'resolve', 'status', ?, ?, ?, NULL, NULL, NULL, ?, NULL, ?)`,
    ).run(eventId, ctx.nodeId, nextOriginSeq(db, ctx.nodeId), hlc, row.scope_id, row.entry_id, canonicalJson([row.status_rev]), rev, ctx.clientId, authoredPayloadJson(db, ctx.clientId, "resolve", "status", payload), nowIso());
    signStoredEvent(db, eventId, ctx.flags);
    applyEvent(db, { eventId, scopeId: row.scope_id, entryId: row.entry_id, op: "resolve", part: "status", rev, clientId: ctx.clientId, hlc, payload, prev: null });
  })();

  const updated = db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(row.entry_id) as { status: string };
  return { ref, status: updated.status, kind: row.kind };
}

function loadRules(db: Database.Database, scopeId: string): ReviewRule[] {
  const row = db.prepare("SELECT review_policy FROM scopes WHERE scope_id = ?").get(scopeId) as { review_policy: string };
  const parsed = JSON.parse(row.review_policy) as unknown;
  return Array.isArray(parsed) ? (parsed as ReviewRule[]) : [];
}

/** Replaces a scope's whole review policy via an `acl` event (SPEC v8 4, 10.4: "Rules travel through scope metadata events, and only the human client can create or change them"). */
function saveRules(ctx: WriteContext, scopeId: string, rules: ReviewRule[]): void {
  appendAclEvent(ctx, scopeId, { action: "scope_review_policy_set", review_policy: rules });
}

export function listRules(db: Database.Database, scopeName: string): ReviewRule[] {
  const scope = loadScopeByName(db, scopeName);
  if (!scope) throw new CtxdError("NOT_FOUND", `Scope not found: ${scopeName}`);
  return loadRules(db, scope.id);
}

/** `ctxd review --add-rule` (human only). Narrow by construction (SPEC v6 10.4). */
export function addRule(ctx: WriteContext, scopeName: string, rule: ReviewRule): ReviewRule[] {
  const { db } = ctx;
  const client = loadClient(db, ctx.clientId);
  if (!client || client.vendor !== "human") throw new CtxdError("NOT_ALLOWED", "Review rules are human only");
  const scope = loadScopeByName(db, scopeName);
  if (!scope) throw new CtxdError("NOT_FOUND", `Scope not found: ${scopeName}`);

  if (!KINDS.includes(rule.kind as (typeof KINDS)[number])) throw new CtxdError("VALIDATION", `kind must be one of: ${KINDS.join(", ")}`, {}, "kind");
  if (rule.kind === "skill" || rule.kind === "preference") {
    throw new CtxdError("VALIDATION", "A rule may not auto-accept kind skill or preference", {}, "kind");
  }
  if (rule.client === undefined && rule.confirmed_by_user !== true) {
    throw new CtxdError("VALIDATION", "A rule must name a client or require confirmed_by_user: true", {}, "client");
  }

  const rules = [...loadRules(db, scope.id), { ...rule, action: "auto-accept" as const }];
  saveRules(ctx, scope.id, rules);
  return rules;
}

/** `ctxd review --remove-rule` (human only), by the rule's position in `--rules`'s listing. */
export function removeRule(ctx: WriteContext, scopeName: string, index: number): ReviewRule[] {
  const { db } = ctx;
  const client = loadClient(db, ctx.clientId);
  if (!client || client.vendor !== "human") throw new CtxdError("NOT_ALLOWED", "Review rules are human only");
  const scope = loadScopeByName(db, scopeName);
  if (!scope) throw new CtxdError("NOT_FOUND", `Scope not found: ${scopeName}`);

  const rules = loadRules(db, scope.id);
  if (index < 0 || index >= rules.length) throw new CtxdError("VALIDATION", `index must be between 0 and ${rules.length - 1}`, {}, "index");
  rules.splice(index, 1);
  saveRules(ctx, scope.id, rules);
  return rules;
}
