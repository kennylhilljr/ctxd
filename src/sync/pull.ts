import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { NodeRole, Replication } from "../core/kinds.js";
import { nowIso } from "../core/time.js";
import { mayReplicate } from "../security/policy.js";
import { effectiveReplication } from "../store/snapshot.js";
import { redactSecrets, sanitize } from "../security/redact.js";
import { applyEvent, retryPendingEmbeddings, toWireEvent, type ApplyResult, type EventRow, type WireEvent } from "./apply.js";
import { verifySigningCutoff, type SigningCutoff } from "../security/event-signatures.js";
import type { SealedKeyProvider } from "../sealed/key-provider.js";
import { decryptSealed, encryptSealed, type CiphertextEnvelope } from "../sealed/crypto.js";
import type { SealedPoolStore } from "../sealed/store.js";
import { scrubAfterPurge } from "../store/purge.js";
import { syncSignalsForScope } from "../journal/sync.js";

/** POST /v1/pull's request and response bodies (Spec v8 7.1). */
export interface PullRequest {
  node: string;
  vector: Record<string, number>;
  limit: number;
  /** What this server's earlier responses reported `withheld` and it has not sent since. Absent from a version before #378. */
  withheld?: WithheldFrom[];
  /** The node id the requester claims, when `node` is empty because its token pins none. Used only to recognize the requester's own events, never to authorize. */
  claimedNode?: string;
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
  /**
   * The serving node's own signature cutoff, signed with its key (#113, LLD replication 7.7): a
   * puller that binds this node accepts its unsigned events below it. Absent when the node has
   * never signed, and from a version before #113.
   */
  signing?: SigningCutoff;
}

export interface EncryptedWireEvent { sealed: true; pool_id: string; event_id: string; envelope: CiphertextEnvelope }

/** `EventRow` plus the one extra column only this query's own replication filter needs. */
type PullRow = EventRow & { scope_replication: Replication; sealed_pool_id: string | null; peer_has_entry: boolean };

/** Keeps the well-formed items of an untrusted `withheld` list; undefined when there is no list. */
export function parseWithheld(value: unknown): WithheldFrom[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((w): w is WithheldFrom => typeof w === "object" && w !== null && typeof w.scope === "string" && typeof w.origin === "string" && Number.isSafeInteger(w.from));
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
 * back, and once the scope is allowed its events from there on are served before anything new. A
 * purge is not withheld from a requester that was sent any of the entry, so tightening a default
 * never strands purged content; one that was not learns nothing of the entry.
 */
export function servePull(
  db: Database.Database,
  requesterRole: NodeRole,
  req: PullRequest,
  sealedKeys?: SealedKeyProvider,
  sealedStore?: SealedPoolStore,
): PullResponse {
  const requester = req.node || req.claimedNode;
  const withheldFrom = new Map((req.withheld ?? []).map((w) => [withheldKey(w.scope, w.origin), w.from]));
  /** Whether the requester has been sent this event, or wrote it. */
  const received = (e: { scope_id: string; origin_node: string; origin_seq: number }): boolean =>
    e.origin_node === requester || (e.origin_seq <= (req.vector[e.origin_node] ?? 0) && e.origin_seq < (withheldFrom.get(withheldKey(e.scope_id, e.origin_node)) ?? Infinity));

  const selectWhere = (source: Database.Database, where: string, args: unknown[]): PullRow[] => {
    const rows = source.prepare(
      `SELECT e.event_id, e.schema_version, e.origin_node, e.origin_seq, e.hlc, e.scope_id, e.entry_id, e.op, e.part, e.parent_revs, e.rev,
              e.client_id, e.session_ref, e.request_id, e.request_hash, e.payload, e.prev, e.payload_hash, e.prev_hash, e.signature, e.public_key, e.payload_stripped,
              s.replication AS scope_replication,
              (SELECT pg.pool_id FROM pool_grants pg JOIN pools p ON p.pool_id = pg.pool_id
               WHERE pg.scope_id = e.scope_id AND p.storage = 'sealed' LIMIT 1) AS sealed_pool_id
       FROM events e JOIN scopes s ON s.scope_id = e.scope_id
       WHERE ${where}`,
    ).all(...args) as PullRow[];
    const others = source.prepare("SELECT scope_id, origin_node, origin_seq FROM events WHERE entry_id = ? AND op != 'purge'");
    for (const row of rows) row.peer_has_entry = row.op === "purge" && (others.all(row.entry_id) as { scope_id: string; origin_node: string; origin_seq: number }[]).some(received);
    return rows;
  };
  /** Rows from the main database and from every sealed pool the requester is enrolled in, by origin and seq. */
  const collect = (select: (source: Database.Database) => PullRow[]): PullRow[] => {
    const rows = select(db);
    if (sealedStore && sealedKeys) {
      const pools = db.prepare(
        `SELECT p.pool_id FROM pools p JOIN pool_enrollments pe ON pe.pool_id = p.pool_id
         WHERE p.storage = 'sealed' AND pe.node_id = ? ORDER BY p.pool_id`,
      ).all(req.node) as { pool_id: string }[];
      for (const pool of pools) {
        for (const row of sealedStore.withPool(pool.pool_id, select)) rows.push({ ...row, sealed_pool_id: pool.pool_id });
      }
    }
    return rows.sort((a, b) => a.origin_node.localeCompare(b.origin_node) || a.origin_seq - b.origin_seq);
  };

  const events: (WireEvent | EncryptedWireEvent)[] = [];
  const send = (row: PullRow): void => {
    if (!row.sealed_pool_id) {
      events.push(toWireEvent(row));
      return;
    }
    const enrolled = db.prepare("SELECT 1 FROM pool_enrollments WHERE pool_id = ? AND node_id = ?").get(row.sealed_pool_id, req.node);
    if (!enrolled || !sealedKeys) return;
    const wire = toWireEvent(row);
    events.push({ sealed: true, pool_id: row.sealed_pool_id, event_id: row.event_id, envelope: encryptSealed(Buffer.from(JSON.stringify(wire)), sealedKeys.get(row.sealed_pool_id), row.event_id) });
  };

  // Pool defaults come from the main database, for sealed rows too: it holds every pool and grant.
  const allowedScopes = new Map<string, boolean>();
  const isAllowed = (scopeId: string, own: Replication): boolean => {
    let allowed = allowedScopes.get(scopeId);
    if (allowed === undefined) allowedScopes.set(scopeId, (allowed = mayReplicate(effectiveReplication(db, scopeId, own), requesterRole)));
    return allowed;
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

  // 2. Everything past the requester's vector.
  const candidates = collect((source) => {
    const origins = source.prepare("SELECT origin_node, MAX(origin_seq) AS max_seq FROM events GROUP BY origin_node").all() as { origin_node: string; max_seq: number }[];
    const behind = origins.filter((origin) => origin.max_seq > (req.vector[origin.origin_node] ?? 0));
    if (behind.length === 0) return [];
    return selectWhere(
      source,
      `${behind.map(() => "(e.origin_node = ? AND e.origin_seq > ?)").join(" OR ")} ORDER BY e.origin_node, e.origin_seq`,
      behind.flatMap((origin) => [origin.origin_node, req.vector[origin.origin_node] ?? 0]),
    );
  });
  if (candidates.length > budget) more = true;

  const through: Record<string, number> = {};
  const withheld = new Map<string, WithheldFrom>();
  for (const row of candidates.slice(0, budget)) {
    through[row.origin_node] = Math.max(through[row.origin_node] ?? 0, row.origin_seq);
    if (!mayReplicate(row.scope_replication, requesterRole)) continue;
    if (!isAllowed(row.scope_id, row.scope_replication)) {
      const key = withheldKey(row.scope_id, row.origin_node);
      if (!withheld.has(key)) withheld.set(key, { scope: row.scope_id, origin: row.origin_node, from: row.origin_seq });
      if (!row.peer_has_entry) continue;
    }
    send(row);
  }
  return { events, through, more, ...(withheld.size > 0 && { withheld: [...withheld.values()] }), ...(resumed.length > 0 && { resumed }) };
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
  const vector = currentVector(db, peer.name);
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
  /** Apply one item; on a refusal, record it and return false. Environmental failures propagate. */
  const attempt = (incoming: IncomingItem, signalScopes: Set<string>): boolean => {
    let event: WireEvent | undefined;
    try {
      event = decodeIncoming(incoming, sealedKeys);
      count(applyDecoded(db, peer.name, binding, incoming, event, signalScopes, sealedStore));
      if (event.op === "purge" && !isSealedItem(incoming)) purgedMain = true;
      // A purge applied inside a sealed pool can't reach this table in the main database itself.
      if (event.op === "purge") db.prepare("DELETE FROM sync_rejections WHERE entry_id = ?").run(event.entryId);
      return true;
    } catch (err) {
      if (isEnvironmentalFailure(err)) throw err;
      recordRejection(db, peer.name, incoming, event, err, sealedStore);
      tally.rejected++;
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
  const inBatch = (work: (signalScopes: Set<string>) => void): void => {
    db.transaction(() => {
      const signalScopes = new Set<string>();
      work(signalScopes);
      for (const scopeId of signalScopes) syncSignalsForScope(db, scopeId);
    })();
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
      const withheld = loadWithheld(db, peer.name);
      const res = await fetchImpl(new URL("/v1/pull", peer.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${peer.outgoingToken}` },
        body: JSON.stringify({ node: selfNodeId, vector, limit: 500, withheld } satisfies PullRequest),
      });
      if (!res.ok) throw new Error(`pull from ${peer.name} failed: HTTP ${res.status}`);
      const body = (await res.json()) as PullResponse;

      inBatch((signalScopes) => {
        adoptSigningCutoff(body.signing, signalScopes);
        for (const incoming of body.events) attempt(incoming, signalScopes);
        storeThrough(db, peer.name, body.through);
        storeWithheld(db, peer.name, withheld, body);
      });
      Object.assign(vector, body.through);
      lastThrough = body.through;
      more = body.more;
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
): ApplyResult {
  // The binding is checked against the main database's pinned keys; a sealed pool's database gets a
  // fresh copy of node_keys each time it is opened (SealedPoolStore.withPool), so it verifies alike.
  const check = (target: Database.Database) => assertPeerMayDeliver(db, peerName, binding, event, target);
  if (!isSealedItem(incoming)) {
    check(db);
    return applyEvent(db, event, { signalScopes });
  }
  if (!sealedStore) throw new Error(`sealed event ${incoming.event_id} has no attached-store router`);
  // A pool's database commits on its own, outside the page's main-database batch, so its events refresh per event.
  return sealedStore.withPool(incoming.pool_id, (target) => {
    check(target);
    return applyEvent(target, event);
  });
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
  if ((binding.nodeId == null && binding.publicKey == null) || event.signature != null) return;
  if (target.prepare("SELECT 1 FROM events WHERE event_id = ?").get(event.eventId)) return;
  if (isOwnHistory(db, binding, event)) return;
  throw new Error(`pull from ${peerName}: refused unsigned event ${event.eventId} claiming origin ${event.originNode}; a key-bound peer may only deliver signed events, apart from its own events from before it signed`);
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
  const rows = db.prepare("SELECT origin_node, through_seq FROM sync_state WHERE peer_node = ?").all(peerName) as {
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

function loadWithheld(db: Database.Database, peerName: string): WithheldFrom[] {
  return db.prepare('SELECT scope_id AS scope, origin_node AS origin, from_seq AS "from" FROM sync_withheld WHERE peer_node = ? ORDER BY scope_id, origin_node').all(peerName) as WithheldFrom[];
}

/**
 * Records what this page's sender withheld and what it caught up on (PA-8), in the page's own
 * transaction, so a page that is lost or rolled back is simply asked for again. Progress applies
 * only to a mark no lower than the one sent, so it never overtakes a mark another pull just set.
 */
function storeWithheld(db: Database.Database, peerName: string, sent: readonly WithheldFrom[], body: PullResponse): void {
  const sentFrom = new Map(sent.map((w) => [withheldKey(w.scope, w.origin), w.from]));
  for (const r of Array.isArray(body.resumed) ? body.resumed : []) {
    const from = sentFrom.get(withheldKey(r?.scope, r?.origin));
    if (from === undefined) continue;
    if (r.from === null) db.prepare("DELETE FROM sync_withheld WHERE peer_node = ? AND scope_id = ? AND origin_node = ? AND from_seq >= ?").run(peerName, r.scope, r.origin, from);
    else if (Number.isSafeInteger(r.from))
      db.prepare("UPDATE sync_withheld SET from_seq = ? WHERE peer_node = ? AND scope_id = ? AND origin_node = ? AND from_seq >= ?").run(r.from, peerName, r.scope, r.origin, from);
  }
  const insert = db.prepare(
    `INSERT INTO sync_withheld (peer_node, scope_id, origin_node, from_seq) VALUES (?, ?, ?, ?)
     ON CONFLICT (peer_node, scope_id, origin_node) DO UPDATE SET from_seq = MIN(from_seq, excluded.from_seq)`,
  );
  for (const w of parseWithheld(body.withheld) ?? []) insert.run(peerName, w.scope, w.origin, w.from);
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
