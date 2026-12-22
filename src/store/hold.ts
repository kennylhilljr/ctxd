/**
 * Holding scopes and access requests, the human side (LLD security and access v2, 10.5.1;
 * PA-13, PA-14). The agent side is src/store/write.ts's `performHeldWrite`: a write to a scope
 * the agent may not write lands `proposed` in its holding scope `_hold.<client>`, and opens or
 * bumps an `access_requests` row.
 *
 * Every change here is an event (ADR 0002), so it replicates:
 * - promote: a `create` event for a copy of the held entry in the target scope (normal
 *   replication), then a `status` event archiving the held entry (holding scopes replicate to
 *   `home` nodes only). A copy rather than a scope change, since an entry's scope is fixed at
 *   create and decides which nodes ever receive it.
 * - discard: a `status` event setting the held entry to `deleted`.
 * - adopt: a `pool_add_member` acl event plus one promote per approved (`active`) held entry, in
 *   one transaction (PA-AC-11).
 * - an access request decision: the decision's own effect (promote, `client_grant`,
 *   `pool_add_member`, discard) plus an `access_request_decide` acl event that closes the row.
 *
 * Human only: agents never get these operations (10.5).
 */
import type Database from "better-sqlite3";
import { makeRev, newId, revVersion } from "../core/ids.js";
import { CtxdError } from "../core/errors.js";
import { GRANT_LEVELS, type AccessLevel, type Kind } from "../core/kinds.js";
import { slugify } from "../fsview/paths.js";
import { formatRef, parseRef } from "../model/refs.js";
import { syncSignalsForScope } from "../journal/sync.js";
import { appendAclEvent } from "./acl.js";
import { requireHuman } from "./hygiene.js";
import { requestHash } from "./idempotency.js";
import { loadClientName, loadScopeById, loadScopeByName } from "./snapshot.js";
import { applyEvent } from "./materialize.js";
import { openFlagIds } from "./status-history.js";
import { appendSideEvent, defaultReviewAfter, seqAllocator, type EventSpec, type WriteContext } from "./write.js";
import { nextEventHlc } from "./hlc.js";

export type AccessDecision = "allow" | "grant" | "pool" | "deny";

export interface HoldingScopeSummary {
  scope: string;
  client: string;
  proposed: number;
  approved: number;
  open_requests: number;
}

export interface HeldItem {
  ref: string;
  kind: string;
  status: string;
  title: string;
  /** The scope the agent named when the write was held, from its access request; null if unknown. */
  requested_scope: string | null;
}

export interface AccessRequestView {
  request_id: string;
  client: string;
  scope: string;
  pools: string[];
  held: string[];
  attempts: number;
  first_at: string;
  last_at: string;
  state: string;
}

export interface Moved {
  from: string;
  to: string;
  status: string;
}

interface HeldRow {
  entry_id: string;
  scope_id: string;
  kind: Kind;
  title: string;
  summary: string;
  body: string;
  tags: string;
  significance: string | null;
  skill_name: string | null;
  confirmed_by_user: number;
  status: string;
  status_rev: string;
  purged_at: string | null;
}

interface RequestRow {
  request_id: string;
  client_id: string;
  scope_id: string;
  pool_ids: string;
  held_entries: string;
  attempts: number;
  first_at: string;
  last_at: string;
  state: string;
}

/** Statuses a held entry can still be acted on in: waiting (`proposed`) or approved in place (`active`). */
const LIVE_HELD = new Set(["proposed", "active"]);

function scopeName(db: Database.Database, scopeId: string): string {
  return loadScopeById(db, scopeId)?.name ?? scopeId;
}

function poolName(db: Database.Database, poolId: string): string {
  return (db.prepare("SELECT name FROM pools WHERE pool_id = ?").get(poolId) as { name: string } | undefined)?.name ?? poolId;
}

function toView(db: Database.Database, r: RequestRow): AccessRequestView {
  return {
    request_id: r.request_id,
    client: loadClientName(db, r.client_id),
    scope: scopeName(db, r.scope_id),
    pools: (JSON.parse(r.pool_ids) as string[]).map((id) => poolName(db, id)),
    held: JSON.parse(r.held_entries) as string[],
    attempts: r.attempts,
    first_at: r.first_at,
    last_at: r.last_at,
    state: r.state,
  };
}

/** Open access requests, newest attempt first: the "Access requests" section of `ctxd review`. */
export function listAccessRequests(db: Database.Database, clientId?: string): AccessRequestView[] {
  const rows = (
    clientId
      ? db.prepare("SELECT * FROM access_requests WHERE state = 'open' AND client_id = ? ORDER BY last_at DESC").all(clientId)
      : db.prepare("SELECT * FROM access_requests WHERE state = 'open' ORDER BY last_at DESC").all()
  ) as RequestRow[];
  return rows.map((r) => toView(db, r));
}

/** `ctxd hold list`: every holding scope, with its waiting and approved entries and open requests. */
export function listHoldingScopes(db: Database.Database): HoldingScopeSummary[] {
  const scopes = db.prepare("SELECT scope_id, name, owner FROM scopes WHERE kind = 'hold' ORDER BY name").all() as {
    scope_id: string;
    name: string;
    owner: string | null;
  }[];
  return scopes.map((s) => {
    const count = (status: string): number =>
      (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE scope_id = ? AND status = ?").get(s.scope_id, status) as { n: number }).n;
    const open = s.owner
      ? (db.prepare("SELECT COUNT(*) AS n FROM access_requests WHERE client_id = ? AND state = 'open'").get(s.owner) as { n: number }).n
      : 0;
    return { scope: s.name, client: s.owner ? loadClientName(db, s.owner) : "", proposed: count("proposed"), approved: count("active"), open_requests: open };
  });
}

function findClient(db: Database.Database, name: string): { client_id: string; name: string } {
  const client = db.prepare("SELECT client_id, name FROM clients WHERE name = ?").get(name) as { client_id: string; name: string } | undefined;
  if (!client) throw new CtxdError("NOT_FOUND", `Client not found: ${name}`, {}, "client");
  return client;
}

/** The client's holding scope, or null if it never had a write held. */
function holdingScopeOf(db: Database.Database, clientId: string): { id: string; name: string } | null {
  const row = db.prepare("SELECT scope_id, name FROM scopes WHERE kind = 'hold' AND owner = ?").get(clientId) as { scope_id: string; name: string } | undefined;
  return row ? { id: row.scope_id, name: row.name } : null;
}

/** The scope each held ref was requested for, from every access request (open or decided) that lists it. */
function requestedScopes(db: Database.Database, clientId: string): Map<string, string> {
  const map = new Map<string, string>();
  const rows = db.prepare("SELECT scope_id, held_entries FROM access_requests WHERE client_id = ? ORDER BY first_at").all(clientId) as {
    scope_id: string;
    held_entries: string;
  }[];
  for (const r of rows) for (const ref of JSON.parse(r.held_entries) as string[]) map.set(ref, r.scope_id);
  return map;
}

/** `ctxd hold show <client>`: the holding scope's live entries and the client's open requests. */
export function showHold(db: Database.Database, client: string): { scope: string | null; items: HeldItem[]; requests: AccessRequestView[] } {
  const c = findClient(db, client.startsWith("_hold.") ? client.slice("_hold.".length) : client);
  const holding = holdingScopeOf(db, c.client_id);
  const requests = listAccessRequests(db, c.client_id);
  if (!holding) return { scope: null, items: [], requests };
  const requested = requestedScopes(db, c.client_id);
  const rows = db
    .prepare("SELECT entry_id, kind, status, title FROM entries WHERE scope_id = ? AND status IN ('proposed','active') ORDER BY created_hlc")
    .all(holding.id) as { entry_id: string; kind: string; status: string; title: string }[];
  const items = rows.map((r) => {
    const ref = formatRef(holding.name, r.entry_id);
    const target = requested.get(ref);
    return { ref, kind: r.kind, status: r.status, title: r.title, requested_scope: target ? scopeName(db, target) : null };
  });
  return { scope: holding.name, items, requests };
}

function loadHeld(db: Database.Database, ref: string): HeldRow & { holdingName: string } {
  const parsed = parseRef(ref);
  const id = parsed ? parsed.id : ref;
  const row = db
    .prepare(
      `SELECT entry_id, scope_id, kind, title, summary, body, tags, significance, skill_name, confirmed_by_user, status, status_rev, purged_at
       FROM entries WHERE entry_id = ?`,
    )
    .get(id) as HeldRow | undefined;
  const scope = row ? loadScopeById(db, row.scope_id) : null;
  if (!row || !scope || row.purged_at != null) throw new CtxdError("NOT_FOUND", `Entry not found: ${ref}`, {}, "ref");
  if (scope.kind !== "hold") throw new CtxdError("VALIDATION", `${ref} is not in a holding scope`, {}, "ref");
  if (!LIVE_HELD.has(row.status)) throw new CtxdError("VALIDATION", `${ref} was already promoted or discarded (status ${row.status})`, {}, "ref");
  return { ...row, holdingName: scope.name };
}

function targetScope(db: Database.Database, name: string): { id: string; name: string } {
  const scope = loadScopeByName(db, name);
  if (!scope) throw new CtxdError("NOT_FOUND", `Scope not found: ${name}`, {}, "to");
  if (scope.kind === "hold" || scope.kind === "system") throw new CtxdError("VALIDATION", `Cannot move held entries into ${name} (kind ${scope.kind})`, {}, "to");
  return scope;
}

/** Appends one event and materializes it, as the write path does for its own side events. */
function appendAndApply(ctx: WriteContext, allocSeq: () => number, spec: EventSpec): void {
  appendSideEvent(ctx.db, ctx, allocSeq, spec);
  const { scopeId, entryId, op, rev, payload, eventId, hlc } = spec;
  applyEvent(ctx.db, { eventId, scopeId, entryId, op, part: spec.part as "content" | "status", rev, clientId: ctx.clientId, hlc, payload, prev: spec.prev ?? null });
}

/** One status event on a held entry: `archived` once promoted, `deleted` once discarded. */
function setHeldStatus(ctx: WriteContext, allocSeq: () => number, held: HeldRow, status: "archived" | "deleted"): void {
  const eventId = newId();
  const rev = makeRev(revVersion(held.status_rev) + 1, eventId);
  appendAndApply(ctx, allocSeq, {
    scopeId: held.scope_id,
    entryId: held.entry_id,
    op: "status",
    part: "status",
    rev,
    parentRevs: [held.status_rev],
    // Archive closes the flags it saw open (SPEC 7.6.1, #253).
    payload: status === "archived" ? { status, closes_flags: openFlagIds(ctx.db, held.entry_id) } : { status },
    prev: { status: held.status },
    eventId,
    hlc: nextEventHlc(ctx.db, ctx.clock),
  });
}

/**
 * Copies one held entry into `target` and archives the original. Runs inside the caller's
 * transaction. The copy is `active` when approved now or already approved in the holding scope
 * (`ctxd review --approve`), `proposed` otherwise; its origin names the held entry.
 */
function moveHeld(ctx: WriteContext, allocSeq: () => number, held: HeldRow & { holdingName: string }, target: { id: string; name: string }, approve: boolean): Moved {
  const { db } = ctx;
  if (db.prepare("SELECT 1 FROM entries WHERE purge_fingerprint = ?").get(requestHash({ title: held.title, body: held.body }))) {
    throw new CtxdError("VALIDATION", "This content was purged", {}, "ref");
  }
  const heldRef = formatRef(held.holdingName, held.entry_id);
  const entryId = newId();
  const eventId = newId();
  const approved = approve || held.status === "active";
  const status = approved ? "active" : "proposed";
  appendAndApply(ctx, allocSeq, {
    scopeId: target.id,
    entryId,
    op: "create",
    part: "content",
    rev: makeRev(1, eventId),
    parentRevs: [],
    payload: {
      kind: held.kind,
      slug: slugify(held.title, entryId, held.kind),
      title: held.title,
      body: held.body,
      summary: held.summary,
      tags: JSON.parse(held.tags) as string[],
      status,
      approved,
      significance: held.significance,
      confirmed_by_user: held.confirmed_by_user === 1,
      supersedes: null,
      skill_name: held.skill_name,
      review_after: defaultReviewAfter(held.kind, Date.now()),
      origin: { source: "hold", client_ref: heldRef },
    },
    prev: null,
    eventId,
    hlc: nextEventHlc(ctx.db, ctx.clock),
  });
  setHeldStatus(ctx, allocSeq, held, "archived");
  syncSignalsForScope(db, target.id);
  syncSignalsForScope(db, held.scope_id);
  return { from: heldRef, to: formatRef(target.name, entryId), status };
}

/** `ctxd hold promote <ref> --to <scope> [--approve]` (PA-13). */
export function promoteHeld(ctx: WriteContext, ref: string, to: string, approve = false): Moved {
  requireHuman(ctx.db, ctx.clientId, "Hold actions");
  const target = targetScope(ctx.db, to);
  return ctx.db.transaction(() => moveHeld(ctx, seqAllocator(ctx.db, ctx.nodeId), loadHeld(ctx.db, ref), target, approve))();
}

/** `ctxd hold discard <ref>` (PA-13). */
export function discardHeld(ctx: WriteContext, ref: string): { ref: string } {
  requireHuman(ctx.db, ctx.clientId, "Hold actions");
  return ctx.db.transaction(() => {
    const held = loadHeld(ctx.db, ref);
    setHeldStatus(ctx, seqAllocator(ctx.db, ctx.nodeId), held, "deleted");
    syncSignalsForScope(ctx.db, held.scope_id);
    return { ref: formatRef(held.holdingName, held.entry_id) };
  })();
}

function findPool(db: Database.Database, name: string): string {
  const row = db.prepare("SELECT pool_id FROM pools WHERE name = ?").get(name) as { pool_id: string } | undefined;
  if (!row) throw new CtxdError("NOT_FOUND", `Pool not found: ${name}`, {}, "pool");
  return row.pool_id;
}

function addToPool(ctx: WriteContext, poolId: string, clientId: string): void {
  const principal = `client:${clientId}`;
  if (ctx.db.prepare("SELECT 1 FROM pool_members WHERE pool_id = ? AND principal = ?").get(poolId, principal)) return;
  appendAclEvent(ctx, poolId, { action: "pool_add_member", principal });
}

function closeRequest(ctx: WriteContext, requestId: string, state: "allowed_entry" | "granted" | "added_to_pool" | "denied"): void {
  appendAclEvent(ctx, requestId, { action: "access_request_decide", request_id: requestId, state });
}

/**
 * `ctxd hold adopt <client> --pool <pool> [--to <scope>]` (PA-AC-11): in one transaction, adds the
 * client to the pool, moves every approved (`active`) entry in its holding scope into `--to` (or,
 * without it, the scope the entry was requested for), and closes the client's open requests for
 * scopes the pool grants. Entries still `proposed` stay held for review.
 */
export function adoptClient(ctx: WriteContext, client: string, pool: string, to?: string): { pool: string; moved: Moved[]; skipped: string[]; closed: string[] } {
  const { db } = ctx;
  requireHuman(db, ctx.clientId, "Hold actions");
  const c = findClient(db, client);
  const poolId = findPool(db, pool);
  const fixedTarget = to ? targetScope(db, to) : null;
  const holding = holdingScopeOf(db, c.client_id);
  const requested = requestedScopes(db, c.client_id);

  return db.transaction(() => {
    addToPool(ctx, poolId, c.client_id);
    const allocSeq = seqAllocator(db, ctx.nodeId);
    const moved: Moved[] = [];
    const skipped: string[] = [];
    if (holding) {
      const approved = db.prepare("SELECT entry_id FROM entries WHERE scope_id = ? AND status = 'active' ORDER BY created_hlc").all(holding.id) as { entry_id: string }[];
      for (const { entry_id } of approved) {
        const ref = formatRef(holding.name, entry_id);
        const requestedId = requested.get(ref);
        const target = fixedTarget ?? (requestedId ? loadScopeById(db, requestedId) : null);
        if (!target) {
          skipped.push(ref);
          continue;
        }
        moved.push(moveHeld(ctx, allocSeq, loadHeld(db, ref), target, true));
      }
    }
    const granted = new Set((db.prepare("SELECT scope_id FROM pool_grants WHERE pool_id = ?").all(poolId) as { scope_id: string }[]).map((g) => g.scope_id));
    const closed: string[] = [];
    for (const r of db.prepare("SELECT request_id, scope_id FROM access_requests WHERE client_id = ? AND state = 'open'").all(c.client_id) as { request_id: string; scope_id: string }[]) {
      if (!granted.has(r.scope_id)) continue;
      closeRequest(ctx, r.request_id, "added_to_pool");
      closed.push(r.request_id);
    }
    return { pool, moved, skipped, closed };
  })();
}

export interface DecisionOptions {
  /** allow: land the promoted entries `active` instead of `proposed`. */
  approve?: boolean;
  /** grant: the temporary grant's level (default `propose`). */
  level?: Exclude<AccessLevel, "none">;
  /** grant: the temporary grant's expiry, ISO-8601 (required). */
  expiresAt?: string;
  /** pool: the pool to add the client to (default: the request's only pool). */
  pool?: string;
  /** deny: also discard the held entries. */
  discard?: boolean;
}

/**
 * Decides one open access request (PA-14): allow the held entries into the requested scope, grant
 * temporarily through the existing `client_grant` path, add the client to a pool, or deny. Every
 * decision closes the row with an `access_request_decide` event, in the same transaction as its effect.
 */
export function decideAccessRequest(ctx: WriteContext, requestId: string, decision: AccessDecision, opts: DecisionOptions = {}): { request: AccessRequestView; moved: Moved[]; discarded: string[] } {
  const { db } = ctx;
  requireHuman(db, ctx.clientId, "Access request decisions");
  const row = db.prepare("SELECT * FROM access_requests WHERE request_id = ?").get(requestId) as RequestRow | undefined;
  if (!row) throw new CtxdError("NOT_FOUND", `Access request not found: ${requestId}`, {}, "request");
  if (row.state !== "open") throw new CtxdError("VALIDATION", `Access request ${requestId} is already decided (${row.state})`, {}, "request");
  const scope = loadScopeById(db, row.scope_id);
  if (!scope) throw new CtxdError("NOT_FOUND", `The requested scope no longer exists`, {}, "request");
  const liveHeld = (JSON.parse(row.held_entries) as string[]).filter((ref) => {
    const id = parseRef(ref)?.id ?? ref;
    const r = db.prepare("SELECT status FROM entries WHERE entry_id = ? AND purged_at IS NULL").get(id) as { status: string } | undefined;
    return r !== undefined && LIVE_HELD.has(r.status);
  });

  let poolId: string | null = null;
  if (decision === "pool") {
    const pools = JSON.parse(row.pool_ids) as string[];
    if (opts.pool) poolId = findPool(db, opts.pool);
    else if (pools.length === 1) poolId = pools[0] as string;
    else throw new CtxdError("VALIDATION", pools.length ? "The scope is in several pools; name one with --pool" : "The scope is in no pool; name one with --pool", {}, "pool");
  }
  if (decision === "grant") {
    if (!opts.expiresAt) throw new CtxdError("VALIDATION", "A temporary grant needs an expiry", {}, "for");
    if (opts.level && !GRANT_LEVELS.includes(opts.level)) throw new CtxdError("VALIDATION", `level must be one of: ${GRANT_LEVELS.join(", ")}`, {}, "level");
  }

  const result = db.transaction(() => {
    const allocSeq = seqAllocator(db, ctx.nodeId);
    const moved: Moved[] = [];
    const discarded: string[] = [];
    switch (decision) {
      case "allow":
        for (const ref of liveHeld) moved.push(moveHeld(ctx, allocSeq, loadHeld(db, ref), scope, opts.approve === true));
        closeRequest(ctx, requestId, "allowed_entry");
        break;
      case "grant":
        appendAclEvent(ctx, row.client_id, { action: "client_grant", scope_id: row.scope_id, level: opts.level ?? "propose", expires_at: opts.expiresAt, granted_by: ctx.clientId });
        closeRequest(ctx, requestId, "granted");
        break;
      case "pool":
        addToPool(ctx, poolId as string, row.client_id);
        closeRequest(ctx, requestId, "added_to_pool");
        break;
      case "deny":
        if (opts.discard) {
          for (const ref of liveHeld) {
            const held = loadHeld(db, ref);
            setHeldStatus(ctx, allocSeq, held, "deleted");
            discarded.push(ref);
          }
          const holding = holdingScopeOf(db, row.client_id);
          if (holding) syncSignalsForScope(db, holding.id);
        }
        closeRequest(ctx, requestId, "denied");
        break;
    }
    return { moved, discarded };
  })();

  const after = db.prepare("SELECT * FROM access_requests WHERE request_id = ?").get(requestId) as RequestRow;
  return { request: toView(db, after), ...result };
}
