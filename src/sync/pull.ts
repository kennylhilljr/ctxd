import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { NodeRole, Replication } from "../core/kinds.js";
import { nowIso } from "../core/time.js";
import { mayReplicate } from "../security/policy.js";
import { effectiveReplication } from "../store/snapshot.js";
import { redactSecrets, sanitize } from "../security/redact.js";
import { applyEvent, retryPendingEmbeddings, toWireEvent, type ApplyResult, type EventRow, type SyncApplyOptions, type WireEvent } from "./apply.js";
import { verifySigningCutoff, type SigningCutoff } from "../security/event-signatures.js";
import type { SealedKeyProvider } from "../sealed/key-provider.js";
import { decryptSealed, encryptSealed, type CiphertextEnvelope } from "../sealed/crypto.js";
import type { SealedPoolStore } from "../sealed/store.js";
import { purgedSlug } from "../fsview/paths.js";
import { requestHash } from "../store/idempotency.js";
import { scrubAfterPurge } from "../store/purge.js";
import { syncSignalsForScope } from "../journal/sync.js";

/** POST /v1/pull's request and response bodies (Spec v8 7.1). */
export interface PullRequest {
  node: string;
  vector: Record<string, number>;
  limit: number;
  /** What this server's earlier responses reported `withheld` and it has not sent since. Absent from a version before #378. */
  withheld?: WithheldFrom[];
  /** The `late` of this server's last response: how far the requester has read its late events. */
  late?: number;
}

/** From `from` on, the requester has not been sent `origin`'s events in `scope`, because a pool's replication default withheld them (PA-8). */
export interface WithheldFrom {
  scope: string;
  origin: string;
  from: number;
}

export interface PullResponse {
  events: (WireEvent | EncryptedWireEvent)[];
  through: Record<string, number>;
  more: boolean;
  /** Scopes a pool default withheld events of in this page. The puller keeps these and sends them back, since `through` moves past those events. */
  withheld?: WithheldFrom[];
  /** Progress on the request's `withheld` for scopes allowed again: `from` moves to the next event still to send, or is null when none is left. */
  resumed?: { scope: string; origin: string; from: number | null }[];
  /** How far this response has read the server's `late_events`; the puller sends it back. */
  late?: number;
  /** On the last page: purges the requester may not have in full, for it to erase its copy and to pass on. */
  purge_notices?: (PurgeNotice | EncryptedWireEvent)[];
  /**
   * The serving node's own signature cutoff, signed with its key (#113, LLD replication 7.7): a
   * puller that binds this node accepts its unsigned events below it. Absent when the node has
   * never signed, and from a version before #113.
   */
  signing?: SigningCutoff;
}

/**
 * A purge event without its payload (the fingerprint and the reason), its entry id replaced by the
 * id's SHA-256. The signature covers the entry id and the payload's hash, so a node that has the
 * entry can verify the notice, and a node that does not can only pass it on. For a sealed pool it
 * travels encrypted, like the pool's events, under an `event_id` made up for that one envelope.
 */
export type PurgeNotice = WireEvent;

export interface EncryptedWireEvent { sealed: true; pool_id: string; event_id: string; envelope: CiphertextEnvelope }

/** `EventRow` plus the one extra column only this query's own replication filter needs. */
type PullRow = EventRow & { scope_replication: Replication; sealed_pool_id: string | null };

/** Keeps the well-formed items of an untrusted `withheld` list; undefined when there is no list. */
function parseWithheld(value: unknown): WithheldFrom[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((w): w is WithheldFrom => typeof w === "object" && w !== null && typeof w.scope === "string" && typeof w.origin === "string" && Number.isSafeInteger(w.from));
}

/** The optional catch-up fields of an untrusted request, without anything malformed. */
export function parseCatchUp(body: Partial<PullRequest>): Pick<PullRequest, "withheld" | "late"> {
  return {
    withheld: parseWithheld(body.withheld),
    late: Number.isSafeInteger(body.late) ? body.late : undefined,
  };
}

const hashId = (entryId: string): string => createHash("sha256").update(entryId).digest("hex");

/** The notice with only its known fields, in a fixed order; every field a purge event always leaves empty is set here, not read. */
function toNotice(e: Pick<WireEvent, "eventId" | "schemaVersion" | "originNode" | "originSeq" | "hlc" | "scopeId" | "entryId" | "rev" | "clientId" | "payloadHash" | "prevHash" | "signature" | "publicKey">): PurgeNotice {
  return {
    eventId: e.eventId, schemaVersion: e.schemaVersion ?? 1, originNode: e.originNode, originSeq: e.originSeq, hlc: e.hlc, scopeId: e.scopeId, entryId: e.entryId,
    op: "purge", part: "meta", parentRevs: [], rev: e.rev, clientId: e.clientId, sessionRef: null, requestId: null, requestHash: null, payload: {}, prev: null,
    payloadHash: e.payloadHash ?? null, prevHash: e.prevHash ?? null, signature: e.signature ?? null, publicKey: e.publicKey ?? null, payloadStripped: true,
  };
}

/** An untrusted notice, or undefined when it is malformed. */
function parseNotice(value: unknown): PurgeNotice | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const text = ["eventId", "originNode", "hlc", "scopeId", "rev", "clientId"].every((key) => typeof v[key] === "string");
  const optional = ["payloadHash", "prevHash", "signature", "publicKey"].every((key) => v[key] == null || typeof v[key] === "string");
  if (!text || !optional || !Number.isSafeInteger(v.originSeq) || !Number.isSafeInteger(v.schemaVersion)) return undefined;
  return typeof v.entryId === "string" && /^[0-9a-f]{64}$/.test(v.entryId) ? toNotice(value as WireEvent) : undefined;
}

/** The sealed pool that grants the scope, if any. `db` is the main database. */
function sealedPoolOf(db: Database.Database, scopeId: string): string | null {
  const row = db.prepare("SELECT p.pool_id FROM pool_grants g JOIN pools p ON p.pool_id = g.pool_id WHERE g.scope_id = ? AND p.storage = 'sealed' LIMIT 1").get(scopeId) as { pool_id: string } | undefined;
  return row?.pool_id ?? null;
}

const withheldKey = (scope: string, origin: string): string => JSON.stringify([scope, origin]);

/**
 * Serve POST /v1/pull (Spec 7.1, 7.2): events the requester hasn't seen, filtered by its role,
 * ordered by (origin_node, origin_seq) exactly as specified (so one origin's backlog can starve
 * another's within a single page; the puller's next call picks up where `more` says to). `through`
 * reports the highest origin_seq *considered* per origin in this page, including events filtered
 * out by the replication policy, so the puller's cursor advances past what it will never receive.
 *
 * A pool's replication default can be lifted again, so what it withholds is not forgotten (PA-8,
 * Spec 7.2): the response names the first such event per scope and origin, the puller sends that
 * back, and once the scope is allowed its events from there on are served before anything new.
 *
 * An event can also reach this node after it has served later ones of the same origin (it was
 * withheld or refused upstream at first). `late_events` lists those, and each requester reads that
 * list with a cursor of its own, so a gap closes along a chain of relays.
 *
 * A purge in a withheld scope must still reach every node that has the entry, but its payload is not
 * for others, and nothing a requester says shows whether it has the entry. So the last page carries
 * the purge without its payload (`PurgeNotice`), to whoever pulls, and this node also passes on
 * every notice it was given itself. The full event follows once the scope is allowed.
 */
export function servePull(
  db: Database.Database,
  requesterRole: NodeRole,
  req: PullRequest,
  sealedKeys?: SealedKeyProvider,
  sealedStore?: SealedPoolStore,
): PullResponse {
  const selectWhere = (source: Database.Database, where: string, args: unknown[]): PullRow[] => {
    return source.prepare(
      `SELECT e.event_id, e.schema_version, e.origin_node, e.origin_seq, e.hlc, e.scope_id, e.entry_id, e.op, e.part, e.parent_revs, e.rev,
              e.client_id, e.session_ref, e.request_id, e.request_hash, e.payload, e.prev, e.payload_hash, e.prev_hash, e.signature, e.public_key, e.payload_stripped,
              s.replication AS scope_replication,
              (SELECT pg.pool_id FROM pool_grants pg JOIN pools p ON p.pool_id = pg.pool_id
               WHERE pg.scope_id = e.scope_id AND p.storage = 'sealed' LIMIT 1) AS sealed_pool_id
       FROM events e JOIN scopes s ON s.scope_id = e.scope_id
       WHERE NOT (e.op = 'purge' AND e.payload_stripped = 1) AND ${where}`, // a purge known only from a notice is passed on as one
    ).all(...args) as PullRow[];
  };
  /** What `select` finds in the main database and in every sealed pool the requester is enrolled in. */
  const fromAll = <T>(select: (source: Database.Database, poolId: string | null) => T[]): T[] => {
    const found = select(db, null);
    if (sealedStore && sealedKeys) {
      const pools = db.prepare(
        `SELECT p.pool_id FROM pools p JOIN pool_enrollments pe ON pe.pool_id = p.pool_id
         WHERE p.storage = 'sealed' AND pe.node_id = ? ORDER BY p.pool_id`,
      ).all(req.node) as { pool_id: string }[];
      for (const pool of pools) for (const item of sealedStore.withPool(pool.pool_id, (source) => select(source, pool.pool_id))) found.push(item);
    }
    return found;
  };
  /** Event rows from all of them, by origin and seq. */
  const collect = (select: (source: Database.Database) => PullRow[]): PullRow[] =>
    fromAll((source, poolId) => select(source).map((row) => (poolId === null ? row : { ...row, sealed_pool_id: poolId }))).sort(
      (a, b) => a.origin_node.localeCompare(b.origin_node) || a.origin_seq - b.origin_seq,
    );

  const events: (WireEvent | EncryptedWireEvent)[] = [];
  const isEnrolled = (poolId: string): boolean => db.prepare("SELECT 1 FROM pool_enrollments WHERE pool_id = ? AND node_id = ?").get(poolId, req.node) !== undefined;
  const send = (row: PullRow): void => {
    if (!row.sealed_pool_id) {
      events.push(toWireEvent(row));
      return;
    }
    if (!sealedKeys || !isEnrolled(row.sealed_pool_id)) return;
    events.push(seal(row.sealed_pool_id, row.event_id, toWireEvent(row), sealedKeys));
  };
  const seal = (poolId: string, id: string, wire: WireEvent, keys: SealedKeyProvider): EncryptedWireEvent => ({
    sealed: true, pool_id: poolId, event_id: id, envelope: encryptSealed(Buffer.from(JSON.stringify(wire)), keys.get(poolId), id),
  });

  // Pool defaults come from the main database, for sealed rows too: it holds every pool and grant.
  const allowedScopes = new Map<string, boolean>();
  const isAllowed = (scopeId: string, own: Replication): boolean => {
    let allowed = allowedScopes.get(scopeId);
    if (allowed === undefined) allowedScopes.set(scopeId, (allowed = mayReplicate(effectiveReplication(db, scopeId, own), requesterRole)));
    return allowed;
  };

  const withheld = new Map<string, WithheldFrom>();
  /** Sends one row past the filter, or marks where a pool default started to withhold its scope. */
  const offer = (row: PullRow): void => {
    if (!mayReplicate(row.scope_replication, requesterRole)) return;
    if (isAllowed(row.scope_id, row.scope_replication)) return send(row);
    const key = withheldKey(row.scope_id, row.origin_node);
    if (row.origin_seq < (withheld.get(key)?.from ?? Infinity)) withheld.set(key, { scope: row.scope_id, origin: row.origin_node, from: row.origin_seq });
  };

  let budget = req.limit;
  let more = false;

  // 1. Earlier events of scopes a pool default no longer withholds, before newer ones that build on them.
  const resumed: NonNullable<PullResponse["resumed"]> = [];
  for (const { scope, origin, from } of req.withheld ?? []) {
    const row = db
      .prepare(
        `SELECT s.replication, EXISTS (SELECT 1 FROM pool_grants g JOIN pools p ON p.pool_id = g.pool_id WHERE g.scope_id = s.scope_id AND p.storage = 'sealed') AS sealed
         FROM scopes s WHERE s.scope_id = ?`,
      )
      .get(scope) as { replication: Replication; sealed: number } | undefined;
    if (!row || !isAllowed(scope, row.replication)) continue;
    if (row.sealed && !(sealedStore && sealedKeys)) continue; // its events cannot be read now: keep the mark
    if (budget <= 0) {
      more = true;
      break;
    }
    const rows = collect((source) =>
      selectWhere(source, "e.scope_id = ? AND e.origin_node = ? AND e.origin_seq BETWEEN ? AND ? ORDER BY e.origin_seq LIMIT ?", [scope, origin, from, req.vector[origin] ?? 0, budget + 1]),
    );
    const page = rows.slice(0, budget);
    page.forEach(send);
    budget -= page.length;
    const next = rows[page.length];
    if (next) more = true;
    resumed.push({ scope, origin, from: next ? next.origin_seq : null });
  }

  // 2. Events that reached this node after it had served later ones. One past the requester's vector is left to step 3.
  // A requester from before #378 sends no cursor and would be sent the same first page of them forever, so it gets none.
  const newestLate = req.late === undefined ? 0 : ((db.prepare("SELECT MAX(id) AS id FROM late_events").get() as { id: number | null }).id ?? 0);
  const lateFrom = req.late !== undefined && req.late <= newestLate ? req.late : 0; // a higher cursor is from before this database was restored
  const lateRows = db.prepare("SELECT id, event_id FROM late_events WHERE id > ? ORDER BY id LIMIT ?").all(lateFrom, newestLate > 0 ? budget : 0) as { id: number; event_id: string }[];
  const late = lateRows.at(-1)?.id ?? lateFrom;
  if (late < newestLate) more = true;
  if (lateRows.length > 0) {
    const passed = collect((source) => lateRows.flatMap((l) => selectWhere(source, "e.event_id = ?", [l.event_id]))).filter((row) => row.origin_seq <= (req.vector[row.origin_node] ?? 0));
    passed.forEach(offer);
    budget = Math.max(0, budget - passed.length);
  }

  // 3. Everything past the requester's vector.
  const candidates = collect((source) => {
    const origins = source.prepare("SELECT origin_node, MAX(origin_seq) AS max_seq FROM events GROUP BY origin_node").all() as { origin_node: string; max_seq: number }[];
    const behind = origins.filter((origin) => origin.max_seq > (req.vector[origin.origin_node] ?? 0));
    if (behind.length === 0) return [];
    return selectWhere(
      source,
      `(${behind.map(() => "(e.origin_node = ? AND e.origin_seq > ?)").join(" OR ")}) ORDER BY e.origin_node, e.origin_seq`,
      behind.flatMap((origin) => [origin.origin_node, req.vector[origin.origin_node] ?? 0]),
    );
  });
  if (candidates.length > budget) more = true;

  const through: Record<string, number> = {};
  for (const row of candidates.slice(0, budget)) {
    through[row.origin_node] = Math.max(through[row.origin_node] ?? 0, row.origin_seq);
    offer(row);
  }

  // 4. Purges the requester may not have in full.
  const notices = more ? [] : purgeNotices();

  return {
    events,
    through,
    more,
    ...(withheld.size > 0 && { withheld: [...withheld.values()] }),
    ...(resumed.length > 0 && { resumed }),
    ...(late !== (req.late ?? 0) && { late }),
    ...(notices.length > 0 && { purge_notices: notices }),
  };

  function purgeNotices(): (PurgeNotice | EncryptedWireEvent)[] {
    // Those of other nodes, whatever this node's own default says now: it has no full event to send instead.
    const found = fromAll((source, poolId) =>
      (source.prepare("SELECT notice, scope_id FROM purge_notices ORDER BY event_id, notice").all() as { notice: string; scope_id: string }[]).map((row) => ({
        notice: JSON.parse(row.notice) as PurgeNotice,
        poolId: poolId ?? sealedPoolOf(db, row.scope_id),
      })),
    );
    const granted = db.prepare("SELECT scope_id, replication FROM scopes WHERE scope_id IN (SELECT scope_id FROM pool_grants)").all() as { scope_id: string; replication: Replication }[];
    if (!granted.every((s) => isAllowed(s.scope_id, s.replication))) {
      for (const row of collect((source) => selectWhere(source, "e.op = 'purge' AND e.entry_id IN (SELECT entry_id FROM entries WHERE purged_at IS NOT NULL)", []))) {
        if (!isAllowed(row.scope_id, row.scope_replication)) found.push({ notice: toNotice({ ...toWireEvent(row), entryId: hashId(row.entry_id) }), poolId: row.sealed_pool_id });
      }
    }
    const own = db.prepare("SELECT replication FROM scopes WHERE scope_id = ?");
    return found.flatMap(({ notice, poolId }): (PurgeNotice | EncryptedWireEvent)[] => {
      const scope = own.get(notice.scopeId) as { replication: Replication } | undefined;
      if (!scope || !mayReplicate(scope.replication, requesterRole)) return [];
      if (poolId === null) return [notice];
      return sealedKeys && isEnrolled(poolId) ? [seal(poolId, randomUUID(), notice, sealedKeys)] : [];
    });
  }
}

export interface PullOutcome {
  pulled: number;
  conflicts: number;
  purged: number;
  deferred: number;
  /** Events refused this pull (new or retried) and kept in `sync_rejections` for a later retry. */
  rejected: number;
  through: Record<string, number>;
}

type IncomingItem = WireEvent | EncryptedWireEvent;
type Tally = Omit<PullOutcome, "through">;

/**
 * A failure of the local database itself (busy, locked, full disk, I/O), as opposed to a refusal
 * of one event. These still abort the pull without advancing the watermark, so a sick database
 * can never make good events get skipped. A constraint violation is about the event, not the disk.
 */
export function isEnvironmentalFailure(err: unknown): boolean {
  // Matched by shape, not `instanceof`: sealed pools run on a different SQLite driver whose
  // SqliteError is a different class.
  if (!(err instanceof Error) || err.name !== "SqliteError") return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code.startsWith("SQLITE_") && !code.startsWith("SQLITE_CONSTRAINT");
}

/**
 * Pull from one peer until `more` is false (Spec 7.1's puller loop), applying each event
 * idempotently and persisting `through` into `sync_state` after every page (not just at the
 * end), so a crash mid-pull resumes from the last completed page rather than from scratch.
 *
 * Each page's main-database work (adopting the signing cutoff, applying its events, refreshing
 * signals, storing `through`) is one transaction, and so is the opening retry pass (#270). Events
 * collect the scopes whose signals they change, and each collected scope is recomputed once before
 * the commit, instead of once per event: a full-scope recompute per event made a large pull cost
 * events times entries. A failure in that refresh rolls the page back, watermark included. No
 * transaction is held across a fetch. Sealed items apply in their pool's own database and keep
 * refreshing per event there.
 *
 * An event that fails to apply (bad signature, a peer-binding refusal, a validation in
 * `applyEvent`, a sealed envelope that won't decrypt) is recorded in `sync_rejections` with its
 * reason and the item as received, and the pull moves on, so one bad event cannot stall
 * replication from this peer (#74). Rejected items are retried at the start of every later pull
 * from the same peer, since some heal on their own (an origin key pinned later, a sealed pool key
 * that arrives later); a row is deleted once its retry applies. Environmental database failures
 * (`isEnvironmentalFailure`) are not rejections: they abort the pull as before.
 */
export async function pullFromPeer(
  db: Database.Database,
  selfNodeId: string,
  peer: { peerId: string; name: string; url: string; outgoingToken: string },
  fetchImpl: typeof fetch = fetch,
  sealedKeys?: SealedKeyProvider,
  sealedStore?: SealedPoolStore,
): Promise<PullOutcome> {
  if (!pendingEmbeddingsRetried.has(db)) {
    try {
      retryPendingEmbeddings(db);
      pendingEmbeddingsRetried.add(db);
    } catch {
      // Best effort: never blocks the pull. Not marked done, so the next pull tries again (a busy database, for example).
    }
  }
  // A row with only one of the two identity columns set still counts as key-bound (fail closed).
  const peerIdentity = db.prepare("SELECT remote_node_id, remote_public_key FROM peers WHERE peer_id = ?").get(peer.peerId) as
    | { remote_node_id: string | null; remote_public_key: string | null }
    | undefined;
  const binding: PeerBinding = { nodeId: peerIdentity?.remote_node_id ?? null, publicKey: peerIdentity?.remote_public_key ?? null, signedCutoff: null };
  const tally: Tally = { pulled: 0, conflicts: 0, purged: 0, deferred: 0, rejected: 0 };
  let purgedMain = false;
  const count = (result: ApplyResult) => {
    if (result.outcome === "fast-forward") tally.pulled++;
    else if (result.outcome === "conflict-resolved") tally.conflicts++;
    else if (result.outcome === "purge-stripped") tally.purged++;
    else if (result.outcome === "deferred") tally.deferred++;
  };
  const noteErased = (sealed: boolean): void => {
    tally.pulled++; // the purge event, now in the log
    if (!sealed) purgedMain = true;
  };
  /** Apply one item; on a refusal, record it and return false. Environmental failures propagate. */
  const attempt = (incoming: IncomingItem, signalScopes: Set<string>): boolean => {
    let event: WireEvent | undefined;
    try {
      event = decodeIncoming(incoming, sealedKeys);
      const { result, erased } = applyDecoded(db, peer.name, binding, incoming, event, signalScopes, sealedStore);
      count(result);
      if (erased) noteErased(isSealedItem(incoming));
      // A sealed pool commits before this database does, so its event may be stored already without having been listed.
      if (result.outcome !== "already-known" || isSealedItem(incoming)) recordIfLate(db, event);
      if (event.op === "purge" && !isSealedItem(incoming)) purgedMain = true;
      // A purge applied inside a sealed pool can't reach this table in the main database itself.
      if (event.op === "purge") db.prepare("DELETE FROM sync_rejections WHERE entry_id = ?").run(event.entryId);
      return true;
    } catch (err) {
      if (isEnvironmentalFailure(err)) throw err;
      recordRejection(db, peer.name, incoming, event, err, sealedStore);
      tally.rejected++;
      // The item just kept for a retry holds content too.
      if (typeof event?.entryId === "string" && eraseRefused(db, incoming, event.entryId, signalScopes, sealedStore)) noteErased(isSealedItem(incoming));
      return false;
    }
  };

  /** Retry these recorded rejections of this peer, deleting each row whose item now applies; returns how many applied. */
  const retry = (rows: { event_id: string; raw: string }[], signalScopes: Set<string>): number => {
    let healed = 0;
    for (const row of rows) {
      if (attempt(JSON.parse(row.raw) as IncomingItem, signalScopes)) {
        db.prepare("DELETE FROM sync_rejections WHERE peer_node = ? AND event_id = ?").run(peer.name, row.event_id);
        healed++;
      }
    }
    return healed;
  };
  /** Run one batch of main-database work in a transaction, refreshing each scope it collected once before the commit (#270). */
  const inBatch = (work: (signalScopes: Set<string>) => void, items: readonly unknown[] = [], poolIds: readonly string[] = []): void => {
    const batch = db.transaction((pools: readonly string[]): boolean => {
      if (!pools.every((poolId) => isMarkedForNotices(db, poolId))) return false;
      const signalScopes = new Set<string>();
      work(signalScopes);
      for (const scopeId of signalScopes) syncSignalsForScope(db, scopeId);
      return true;
    });
    const pools = sealedStore ? [...new Set([...sealedPoolsToMark(db, peer.name, items), ...poolIds])] : [];
    if (pools.length === 0) {
      batch(pools);
      return;
    }
    // A sealed file commits on its own, so its pool is marked in a commit before this batch, which a
    // rollback of the batch cannot undo. Another process may clear a mark in between: mark again then.
    // `immediate` holds the write lock from the check on, so none can be cleared after it.
    do markForNotices(db, pools);
    while (!batch.immediate(pools));
  };

  let lastThrough: Record<string, number> = {};
  try {
    inBatch((signalScopes) => retry(db.prepare(
      "SELECT event_id, raw FROM sync_rejections WHERE peer_node = ? AND raw IS NOT NULL ORDER BY origin_node, origin_seq, event_id",
    ).all(peer.name) as { event_id: string; raw: string }[], signalScopes));

    /**
     * Adopt the bound peer's signed signature cutoff (#113) for this pull: its own unsigned events
     * below it are its history from before it signed, which it may deliver. The first time it
     * verifies, the peer's refused events from that origin below it are retried at once, so history
     * refused by an earlier pull, or by an earlier version, heals now. Each was already counted as
     * rejected this pull by the retry above, so the ones that apply come back out of the tally.
     */
    const adoptSigningCutoff = (signing: unknown, signalScopes: Set<string>): void => {
      if (binding.signedCutoff !== null) return;
      const cutoff = adoptedCutoff(db, binding, signing);
      if (cutoff === null) return;
      binding.signedCutoff = cutoff;
      const rows = db.prepare(
        "SELECT event_id, raw FROM sync_rejections WHERE peer_node = ? AND raw IS NOT NULL AND origin_node = ? AND origin_seq < ? ORDER BY origin_seq, event_id",
      ).all(peer.name, binding.nodeId, cutoff) as { event_id: string; raw: string }[];
      const rejected = tally.rejected;
      tally.rejected = rejected - retry(rows, signalScopes);
    };

    let more = true;
    while (more) {
      const cursor = loadCursor(db, peer.name);
      const res = await fetchImpl(new URL("/v1/pull", peer.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${peer.outgoingToken}` },
        body: JSON.stringify({ node: selfNodeId, limit: 500, ...cursor } satisfies PullRequest),
      });
      if (!res.ok) throw new Error(`pull from ${peer.name} failed: HTTP ${res.status}`);
      const body = (await res.json()) as PullResponse;

      let stale = false;
      let unmarked: PurgeNotice[] = [];
      inBatch((signalScopes) => {
        adoptSigningCutoff(body.signing, signalScopes);
        // Another pull from this peer (a notify, `ctxd sync`) may have moved the cursor since this
        // page was requested. The page is then dropped whole and the loop goes on from the current
        // cursor. Its progress describes a state that is gone, and its events without that progress
        // could show this node's own pullers a later seq before the gap below it is on record. The
        // cursor never returns to an earlier state (seqs and ids only rise), so equal means untouched.
        stale = JSON.stringify(loadCursor(db, peer.name)) !== JSON.stringify(cursor);
        if (stale) return;
        for (const incoming of body.events) attempt(incoming, signalScopes);
        storeCursor(db, peer.name, body);
        if (body.more) return;
        const erased = takePurgeNotices(db, peer.name, binding, body.purge_notices, signalScopes, sealedKeys, sealedStore);
        tally.pulled += erased.applied;
        tally.rejected += erased.refused;
        if (erased.applied > 0) purgedMain = true;
        unmarked = erased.unmarked;
      }, [body.events, body.purge_notices].flatMap((items) => (Array.isArray(items) ? items : [])));
      // Which sealed pool an unencrypted notice belongs to can change with the page's own grants, so
      // it is known only now, and that pool is marked before a batch of its own writes the file.
      if (unmarked.length > 0) {
        const poolIds = unmarked.map((n) => sealedPoolOf(db, n.scopeId)).filter((id): id is string => id !== null);
        inBatch((signalScopes) => {
          const erased = takePurgeNotices(db, peer.name, binding, unmarked, signalScopes, sealedKeys, sealedStore, true);
          tally.pulled += erased.applied;
          tally.rejected += erased.refused;
          if (erased.applied > 0) purgedMain = true;
        }, [], poolIds);
      }
      if (!stale) lastThrough = body.through;
      more = stale || body.more;
    }
  } finally {
    // LLD context hygiene v3 7.6.6 step 6: once per pull that applied a purge to the main database,
    // drop the purged bytes from old FTS segments, freed pages and the WAL. In `finally`, after each
    // page's transaction has committed, because a later page that fails would otherwise skip it, and
    // the next pull no longer sees that purge as new. A failure here must not fail a pull whose events
    // and cursors are already stored, nor mask the pull's own error: the next scrub (any later purge,
    // local or pulled) merges the whole index again. A busy checkpoint is fine for the main file,
    // which gets the zeroed pages at the next checkpoint. Sealed pools are encrypted at rest and not
    // scrubbed.
    if (purgedMain) {
      try {
        scrubAfterPurge(db);
      } catch {
        // See above: best effort here, retried by the next scrub.
      }
    }
  }
  // Spec 7.4's tentative-claim check (src/store/claim.ts) reads this: a completed pull counts as
  // "successful" whether or not it carried any new events, so an idle-but-reachable peer still
  // keeps claims on this node out of tentative state.
  db.prepare("UPDATE peers SET last_synced_at = ? WHERE peer_id = ?").run(nowIso(), peer.peerId);
  return { ...tally, through: lastThrough };
}

function isSealedItem(incoming: IncomingItem): incoming is EncryptedWireEvent {
  return typeof incoming === "object" && incoming !== null && "sealed" in incoming && incoming.sealed === true;
}

/** The wire event inside an item, decrypting a sealed envelope. */
function decodeIncoming(incoming: IncomingItem, sealedKeys?: SealedKeyProvider): WireEvent {
  if (!isSealedItem(incoming)) return incoming;
  const plain = decryptSealed(incoming.envelope, sealedKeys?.get(incoming.pool_id) ?? Buffer.alloc(0), incoming.event_id);
  return JSON.parse(plain.toString("utf8")) as WireEvent;
}

function applyDecoded(
  db: Database.Database,
  peerName: string,
  binding: PeerBinding,
  incoming: IncomingItem,
  event: WireEvent,
  signalScopes: Set<string>,
  sealedStore?: SealedPoolStore,
): { result: ApplyResult; erased: boolean } {
  // The binding is checked against the main database's pinned keys; a sealed pool's database gets a
  // fresh copy of node_keys each time it is opened (SealedPoolStore.withPool), so it verifies alike.
  // One transaction: content that a stored notice purges is erased before it can commit (Spec 7.2, PA-8).
  const store = (target: Database.Database, opts: SyncApplyOptions): { result: ApplyResult; erased: boolean } =>
    target.transaction(() => {
      assertPeerMayDeliver(db, peerName, binding, event, target);
      const result = applyEvent(target, event, opts);
      if (event.op === "purge") {
        // The full event is served from here on, not the notice.
        target.prepare("DELETE FROM purge_notices WHERE event_id = ? AND EXISTS (SELECT 1 FROM events WHERE event_id = ? AND payload_stripped = 0)").run(event.eventId, event.eventId);
      }
      if (event.part === "meta") return { result, erased: false };
      return { result, erased: eraseIfNoticed(db, target, event.entryId, opts).applied };
    })();
  if (!isSealedItem(incoming)) return store(db, { signalScopes });
  if (!sealedStore) throw new Error(`sealed event ${incoming.event_id} has no attached-store router`);
  // A pool's database commits on its own, outside the page's main-database batch, so its events refresh per event.
  return sealedStore.withPool(incoming.pool_id, (target) => store(target, {}));
}

/**
 * The sealed pools whose files a batch may write: those of its items, and of this peer's refused
 * items, which the batch may retry. A pool this node does not know is included, since the batch
 * itself may bring it.
 */
function sealedPoolsToMark(db: Database.Database, peerName: string, items: readonly unknown[]): string[] {
  const refused = db.prepare(
    "SELECT DISTINCT json_extract(raw, '$.pool_id') AS pool_id FROM sync_rejections WHERE peer_node = ? AND json_extract(raw, '$.sealed') = 1",
  ).all(peerName) as { pool_id: unknown }[];
  const ids = [...refused, ...(items as IncomingItem[]).filter(isSealedItem)].map((item): unknown => item.pool_id);
  return [...new Set(ids.filter((id): id is string => typeof id === "string"))];
}

/** Has every pull check these sealed pools' stored notices, until a pass finds none that fails and its page commits. */
function markForNotices(db: Database.Database, poolIds: readonly string[]): void {
  const mark = db.prepare("INSERT OR IGNORE INTO sealed_notice_retries (pool_id) VALUES (?)");
  db.transaction(() => {
    for (const poolId of poolIds) mark.run(poolId);
  })();
}

function isMarkedForNotices(db: Database.Database, poolId: string): boolean {
  return db.prepare("SELECT 1 FROM sealed_notice_retries WHERE pool_id = ?").get(poolId) !== undefined;
}

/** Erases the entry of a refused item, and with it the item, when a stored notice purges it. */
function eraseRefused(db: Database.Database, incoming: IncomingItem, entryId: string, signalScopes: Set<string>, sealedStore?: SealedPoolStore): boolean {
  if (!isSealedItem(incoming)) return eraseIfNoticed(db, db, entryId, { signalScopes }).applied;
  if (!sealedStore) return false;
  try {
    return sealedStore.withPool(incoming.pool_id, (target) => target.transaction(() => eraseIfNoticed(db, target, entryId, {}))()).applied;
  } catch (err) {
    if (isEnvironmentalFailure(err)) throw err;
    return false; // the pool cannot be opened now, and the item kept for a retry is ciphertext
  }
}

/** Main databases whose pre-#227 pending embeddings this process already retried; a sealed pool retries its own on unlock (SealedPoolStore.unlock). */
const pendingEmbeddingsRetried = new WeakSet<Database.Database>();

/**
 * Upsert one refused item into `sync_rejections` (#74). The item is kept exactly as received (a
 * sealed item stays its ciphertext envelope) so every later pull can retry it: failures that heal
 * on their own (an origin key pinned later, a sealed pool key or store that arrives later) must not
 * lose the event once the watermark has moved past it. Not kept when its entry is already purged
 * here, so a stored payload never outlives a purge.
 */
function recordRejection(
  db: Database.Database,
  peerName: string,
  incoming: IncomingItem,
  event: WireEvent | undefined,
  err: unknown,
  sealedStore?: SealedPoolStore,
): void {
  // The item is untrusted and may be malformed anywhere, so every field is type-checked before use.
  const raw = JSON.stringify(incoming) ?? "null";
  const field = (value: unknown, key: string): unknown => (value != null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined);
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  const seq = field(event, "originSeq");
  const entryId = text(field(event, "entryId"));
  const eventId = text(field(event, "eventId")) ?? text(field(incoming, "event_id")) ?? text(field(incoming, "eventId")) ??
    `sha256:${createHash("sha256").update(raw).digest("hex")}`;
  // A sealed entry lives (and is purged) in its pool's own database, not the main one.
  const isPurged = (target: Database.Database) =>
    (target.prepare("SELECT purged_at FROM entries WHERE entry_id = ?").get(entryId) as { purged_at: string | null } | undefined)?.purged_at != null;
  const purgedInPool = (poolId: string): boolean => {
    try {
      return sealedStore!.withPool(poolId, isPurged);
    } catch (poolErr) {
      if (isEnvironmentalFailure(poolErr)) throw poolErr;
      return false; // the pool can't be opened yet (the likely reason this item failed): keep its ciphertext for the retry
    }
  };
  const purged = entryId != null &&
    (isPurged(db) || (isSealedItem(incoming) && sealedStore !== undefined && purgedInPool(incoming.pool_id)));
  // Peer-controlled text ends up in terminal output (ctxd doctor): sanitize it like any stored text, on one line.
  const reason = redactSecrets(sanitize(err instanceof Error ? err.message : String(err))).replace(/[\t\n\u2028\u2029]/g, " ").slice(0, 500);
  const now = nowIso();
  db.prepare(
    `INSERT INTO sync_rejections (peer_node, event_id, origin_node, origin_seq, entry_id, raw, reason, first_rejected_at, last_rejected_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (peer_node, event_id) DO UPDATE SET reason = excluded.reason, attempts = attempts + 1,
       last_rejected_at = excluded.last_rejected_at, raw = excluded.raw,
       origin_node = COALESCE(excluded.origin_node, origin_node), origin_seq = COALESCE(excluded.origin_seq, origin_seq),
       entry_id = COALESCE(excluded.entry_id, entry_id)`,
  ).run(peerName, eventId, text(field(event, "originNode")), Number.isInteger(seq) ? seq : null, entryId, purged ? null : raw, reason, now, now);
}

/** A peer row's identity columns (a row with either one set is key-bound, fail closed), and the signature cutoff it reported, verified, this pull (#113). */
export interface PeerBinding {
  nodeId: string | null;
  publicKey: string | null;
  signedCutoff: number | null;
}

/**
 * Peer binding (LLD replication 7.7): a peer paired with `--node-id` and `--public-key` is an
 * authenticated identity, so what it delivers must be signed; `applyEvent` then verifies the
 * signature against the origin's pinned key, which also authorizes relaying signed events from
 * other pinned origins. An unsigned event from such a peer is refused, since nothing ties it to the
 * origin it claims (a forged `originNode`, an unsigned acl or purge event), with two exceptions:
 *
 * - An event already stored here is let through to `applyEvent`'s dedup, so this node's own older
 *   unsigned events echoed back by the peer never stall the pull.
 * - The peer's own history from before it signed (#113, `isOwnHistory`).
 *
 * A peer with neither a bound node id nor a bound key is the legacy unauthenticated mode and is
 * not checked here. `db` is the main database, which holds the peer's pinned key; `target` is the
 * database the event is stored in (a sealed pool's own, or the main one).
 */
export function assertPeerMayDeliver(db: Database.Database, peerName: string, binding: PeerBinding, event: WireEvent, target: Database.Database = db): void {
  if (mayDeliverUnstored(db, binding, event)) return;
  // Not for a purge known only from a notice: this event would still set its payload.
  if (target.prepare("SELECT 1 FROM events WHERE event_id = ? AND NOT (op = 'purge' AND payload_stripped = 1)").get(event.eventId)) return;
  throw new Error(`pull from ${peerName}: refused unsigned event ${event.eventId} claiming origin ${event.originNode}; a key-bound peer may only deliver signed events, apart from its own events from before it signed`);
}

/** The peer-binding rule without the exception for events already stored: from a bound peer only a signed event, or its own history. */
function mayDeliverUnstored(db: Database.Database, binding: PeerBinding, event: WireEvent): boolean {
  return (binding.nodeId == null && binding.publicKey == null) || event.signature != null || isOwnHistory(db, binding, event);
}

/**
 * True when an unsigned event is the bound peer's own history from before it signed (#113): the
 * peer is bound by both node id and key, the key is the one pinned for that node, the event's
 * origin is that node, and its origin seq is below the signature cutoff the node reported this
 * pull, signed with that key (`adoptedCutoff`). A node created before signing existed keeps its
 * older events unsigned after turning `signed_events` on; this grants the peer nothing new, since
 * it can sign any event under its own key. The pinned cutoff alone is not enough: it may have been
 * set past unsigned events stored from other peers before binding (`bindingCutoff`). Unsigned
 * events the peer relays for any other origin get no exception.
 */
function isOwnHistory(db: Database.Database, binding: PeerBinding, event: WireEvent): boolean {
  if (binding.signedCutoff === null || event.originNode !== binding.nodeId || !Number.isSafeInteger(event.originSeq)) return false;
  return pinnedKeyMatches(db, binding) && event.originSeq < binding.signedCutoff;
}

/** True when the peer is bound by both node id and key and that key is the one pinned for the node. */
function pinnedKeyMatches(db: Database.Database, binding: PeerBinding): boolean {
  if (binding.nodeId == null || binding.publicKey == null) return false;
  const pinned = db.prepare("SELECT public_key FROM node_keys WHERE node_id = ?").get(binding.nodeId) as { public_key: string } | undefined;
  return pinned?.public_key === binding.publicKey;
}

/**
 * The signature cutoff the bound peer reports (`PullResponse.signing`), once its signature verifies
 * against the bound and pinned key, or null. The pin's own cutoff is raised to it when lower, so
 * the history it covers verifies on apply and on `ctxd rebuild`; it is never lowered, since that
 * could invalidate events already stored.
 */
function adoptedCutoff(db: Database.Database, binding: PeerBinding, signing: unknown): number | null {
  if (!pinnedKeyMatches(db, binding) || !verifySigningCutoff(binding.publicKey!, binding.nodeId!, signing)) return null;
  db.prepare("UPDATE node_keys SET first_signed_seq = MAX(first_signed_seq, ?) WHERE node_id = ? AND public_key = ?").run(signing.first_signed_seq, binding.nodeId, binding.publicKey);
  return signing.first_signed_seq;
}

function currentVector(db: Database.Database, peerName: string): Record<string, number> {
  const rows = db.prepare("SELECT origin_node, through_seq FROM sync_state WHERE peer_node = ? ORDER BY origin_node").all(peerName) as {
    origin_node: string;
    through_seq: number;
  }[];
  return Object.fromEntries(rows.map((r) => [r.origin_node, r.through_seq]));
}

function storeThrough(db: Database.Database, peerName: string, through: Record<string, number>): void {
  const stmt = db.prepare(
    `INSERT INTO sync_state (peer_node, origin_node, through_seq) VALUES (?, ?, ?)
     ON CONFLICT (peer_node, origin_node) DO UPDATE SET through_seq = excluded.through_seq`,
  );
  db.transaction(() => {
    for (const [originNode, seq] of Object.entries(through)) stmt.run(peerName, originNode, seq);
  })();
}

/** Where this node stands with a peer: everything a pull request is built from. */
type PullCursor = Required<Pick<PullRequest, "vector" | "withheld" | "late">>;

function loadCursor(db: Database.Database, peerName: string): PullCursor {
  return {
    vector: currentVector(db, peerName),
    withheld: db.prepare('SELECT scope_id AS scope, origin_node AS origin, from_seq AS "from" FROM sync_withheld WHERE peer_node = ? ORDER BY scope_id, origin_node').all(peerName) as WithheldFrom[],
    late: (db.prepare("SELECT through_id FROM sync_late WHERE peer_node = ?").get(peerName) as { through_id: number } | undefined)?.through_id ?? 0,
  };
}

/** Stores a page's progress in the page's own transaction, so a page that is lost or rolled back is asked for again. */
function storeCursor(db: Database.Database, peerName: string, body: PullResponse): void {
  storeThrough(db, peerName, body.through);
  for (const r of Array.isArray(body.resumed) ? body.resumed : []) {
    if (r?.from === null) db.prepare("DELETE FROM sync_withheld WHERE peer_node = ? AND scope_id = ? AND origin_node = ?").run(peerName, r.scope, r.origin);
    else if (Number.isSafeInteger(r?.from)) db.prepare("UPDATE sync_withheld SET from_seq = ? WHERE peer_node = ? AND scope_id = ? AND origin_node = ?").run(r.from, peerName, r.scope, r.origin);
  }
  const mark = db.prepare(
    `INSERT INTO sync_withheld (peer_node, scope_id, origin_node, from_seq) VALUES (?, ?, ?, ?)
     ON CONFLICT (peer_node, scope_id, origin_node) DO UPDATE SET from_seq = MIN(from_seq, excluded.from_seq)`,
  );
  for (const w of parseWithheld(body.withheld) ?? []) mark.run(peerName, w.scope, w.origin, w.from);
  if (Number.isSafeInteger(body.late)) {
    db.prepare("INSERT INTO sync_late (peer_node, through_id) VALUES (?, ?) ON CONFLICT (peer_node) DO UPDATE SET through_id = excluded.through_id").run(peerName, body.late);
  }
}

/**
 * Lists a just-stored event in `late_events` when this node's cursor for its origin had already
 * passed it, so nodes that pull from this one may have passed it too.
 */
function recordIfLate(db: Database.Database, event: WireEvent): void {
  const { passed } = db.prepare("SELECT MAX(through_seq) AS passed FROM sync_state WHERE origin_node = ?").get(event.originNode) as { passed: number | null };
  if (passed !== null && event.originSeq <= passed) db.prepare("INSERT OR IGNORE INTO late_events (event_id) VALUES (?)").run(event.eventId);
}

/**
 * Erases one entry in `target` when a notice stored there purges it. The purge event goes into
 * the log without its payload, so a rebuild erases the entry too. `refused` counts the notices for
 * this entry that failed their check; each is tried again on later pulls, since that can heal (an
 * origin key pinned later).
 */
function eraseIfNoticed(db: Database.Database, target: Database.Database, entryId: string, opts: SyncApplyOptions): { applied: boolean; refused: number } {
  const notices = target.prepare("SELECT notice FROM purge_notices WHERE entry_hash = ? ORDER BY event_id, notice").all(hashId(entryId)) as { notice: string }[];
  let refused = 0;
  if (notices.length === 0) return { applied: false, refused };
  const entry = target.prepare("SELECT kind, title, body, purged_at FROM entries WHERE entry_id = ?").get(entryId) as { kind: string; title: string; body: string; purged_at: string | null } | undefined;
  if (entry?.purged_at != null) return { applied: false, refused };
  const stored = target.prepare("SELECT scope_id FROM events WHERE entry_id = ? AND part != 'meta' LIMIT 1").get(entryId) as { scope_id: string } | undefined;
  for (const row of notices) {
    const notice = JSON.parse(row.notice) as PurgeNotice;
    if (stored && stored.scope_id !== notice.scopeId) continue;
    // Until the full event arrives, this node's own copy gives the fingerprint that blocks writing it again.
    const payload = { fingerprint: entry ? requestHash({ title: entry.title, body: entry.body }) : null, scope_id: notice.scopeId, kind: entry?.kind ?? "note", slug: purgedSlug(entryId) };
    try {
      const { outcome } = applyEvent(target, { ...notice, entryId, payload }, { ...opts, withheldPurge: true });
      if (outcome === "already-known") continue; // a forged notice that reuses the id of an event stored for another entry
    } catch (err) {
      if (isEnvironmentalFailure(err)) throw err;
      refused++;
      continue;
    }
    db.prepare("DELETE FROM sync_rejections WHERE entry_id = ?").run(entryId); // in the main database, for a sealed pool too
    return { applied: true, refused };
  }
  return { applied: false, refused };
}

/**
 * Stores the notices of a pull's last page that this peer could have delivered as events, and
 * erases every entry this node already has, stored or refused and kept for a retry, that a stored
 * notice purges. Content that arrives after its notice is erased as it is applied (`applyDecoded`).
 * A sealed pool's notices are kept in its own file. The file is opened here only when the page has
 * notices for it, or when the pool is marked in `sealed_notice_retries`, whichever peer this pull is
 * from. A pool is marked before a batch may write its file (`inBatch`), and the mark is cleared here,
 * in the page's own transaction, once no stored notice fails its check. Whether a notice is authentic
 * shows only next to its entry, so one for an entry this node lacks is kept and passed on unchecked.
 * A notice gets no exception for an event id that is already stored: it would be a new event in the
 * database it is for.
 *
 * A peer that does not know the pool is sealed sends its notices unencrypted. Those for a pool that
 * is not marked are not stored but returned as `unmarked`: the caller marks the pool and passes
 * them again with `onlyThese`, which leaves every other pool alone.
 */
function takePurgeNotices(
  db: Database.Database,
  peerName: string,
  binding: PeerBinding,
  value: unknown,
  signalScopes: Set<string>,
  sealedKeys?: SealedKeyProvider,
  sealedStore?: SealedPoolStore,
  onlyThese = false,
): { applied: number; refused: number; unmarked: PurgeNotice[] } {
  const tally = { applied: 0, refused: 0, unmarked: [] as PurgeNotice[] };
  const retries = db.prepare("SELECT pool_id FROM sealed_notice_retries ORDER BY pool_id").all() as { pool_id: string }[];
  const byPool = new Map<string | null, PurgeNotice[]>(onlyThese ? [] : [[null, []], ...retries.map((r): [string, PurgeNotice[]] => [r.pool_id, []])]);
  for (const item of (Array.isArray(value) ? value : []) as IncomingItem[]) {
    let notice: PurgeNotice | undefined;
    try {
      notice = parseNotice(decodeIncoming(item, sealedKeys));
      if (notice && !mayDeliverUnstored(db, binding, notice)) throw new Error(`pull from ${peerName}: refused unsigned purge notice ${notice.eventId}`);
    } catch (err) {
      if (isEnvironmentalFailure(err)) throw err;
      if (isSealedItem(item)) tally.refused++;
      continue; // the peer sends it again on every pull, so there is nothing to keep for a retry
    }
    if (!notice) continue;
    const poolId = sealedPoolOf(db, notice.scopeId);
    if (isSealedItem(item) && item.pool_id !== poolId) continue; // not this pool's scope, or its grant has not arrived yet
    if (poolId !== null && sealedStore && !isMarkedForNotices(db, poolId)) {
      tally.unmarked.push(notice);
      continue;
    }
    byPool.set(poolId, [...(byPool.get(poolId) ?? []), notice]);
  }
  const refusedItems = (db.prepare("SELECT DISTINCT entry_id FROM sync_rejections WHERE entry_id IS NOT NULL AND raw IS NOT NULL").all() as { entry_id: string }[]).map((r) => r.entry_id);

  const take = (source: Database.Database, notices: readonly PurgeNotice[], opts: SyncApplyOptions): void => {
    const insert = source.prepare(
      `INSERT OR IGNORE INTO purge_notices (notice, event_id, scope_id, entry_hash)
       SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM events WHERE event_id = ? AND payload_stripped = 0)`,
    );
    for (const n of notices) insert.run(JSON.stringify(n), n.eventId, n.scopeId, n.entryId, n.eventId);
    const hashes = new Set((source.prepare("SELECT DISTINCT entry_hash FROM purge_notices").all() as { entry_hash: string }[]).map((r) => r.entry_hash));
    if (hashes.size === 0) return;
    const ids = source.prepare("SELECT DISTINCT entry_id FROM events WHERE part != 'meta' AND scope_id IN (SELECT scope_id FROM purge_notices)").all() as { entry_id: string }[];
    for (const entryId of new Set([...ids.map((r) => r.entry_id), ...refusedItems])) {
      if (!hashes.has(hashId(entryId))) continue;
      const { applied, refused } = eraseIfNoticed(db, source, entryId, opts);
      if (applied) tally.applied++;
      tally.refused += refused;
    }
  };
  for (const [poolId, notices] of byPool) {
    if (poolId === null) {
      take(db, notices, { signalScopes });
      continue;
    }
    if (!sealedStore) continue;
    const before = tally.refused;
    try {
      // Also a transaction here: a pass that fails must not leave its deletions in this database.
      db.transaction(() => {
        sealedStore.withPool(poolId, (source) => source.transaction(() => take(source, notices, {}))());
        if (tally.refused === before) db.prepare("DELETE FROM sealed_notice_retries WHERE pool_id = ?").run(poolId);
      })();
    } catch (err) {
      // The pool cannot be opened now: its stored notices stay marked, and the peer sends new ones again.
      // With no new ones, not even a damaged file may stop a pull that did not need it.
      if (notices.length > 0 && isEnvironmentalFailure(err)) throw err;
      tally.refused = before + notices.length;
    }
  }
  return tally;
}

/**
 * The served-side mirror of `storeThrough` (W3): POST /v1/pull's handler (`src/server/sync.ts`)
 * calls this after `servePull` so `peer_watermarks` records how far this node has served each
 * peer, per origin -- otherwise serving is stateless and `ctxd doctor`/`ctxd status` have no way
 * to answer "how far behind is this peer." Takes the max against any existing watermark, same as
 * `through_seq` itself only ever advances within one pull.
 */
export function recordServedThrough(db: Database.Database, peerId: string, through: Record<string, number>): void {
  const stmt = db.prepare(
    `INSERT INTO peer_watermarks (peer_id, origin_node, through_seq, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (peer_id, origin_node) DO UPDATE SET through_seq = MAX(through_seq, excluded.through_seq), updated_at = excluded.updated_at`,
  );
  const now = nowIso();
  db.transaction(() => {
    for (const [originNode, seq] of Object.entries(through)) stmt.run(peerId, originNode, seq, now);
  })();
}
