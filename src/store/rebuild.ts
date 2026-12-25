import type Database from "better-sqlite3";
import { applyReplicatedEvent } from "./materialize.js";
import { syncSignalsForScope } from "../journal/sync.js";
import { VEC0_TABLE_SQL } from "../embed/vec.js";
import { fieldsFromRow, verifyEventSignature } from "../security/event-signatures.js";

/** Ops whose recorded parent_revs the replay passes on, because materialize.ts checks them for a concurrent arrival (Spec 7.4). */
const PARENT_REV_OPS: ReadonlySet<string> = new Set(["update", "status", "flag", "unflag", "resolve", "quarantine", "unquarantine", "delete", "claim", "release"]);

/**
 * Rebuilds materialized state (entries, relations, signals, FTS) from the event log, the
 * source of truth (ADR 0002). Used by `ctxd rebuild` and to recover from a corrupted replica.
 */
export function rebuild(db: Database.Database): void {
  verifyEventLog(db);
  db.transaction(() => replayEventLog(db))();
}

/** Checks every stored event's signature and pinned key, throwing on the first failure. */
function verifyEventLog(db: Database.Database): void {
  const verificationRows = db.prepare("SELECT * FROM events ORDER BY hlc, event_id").all() as Record<string, unknown>[];
  for (const row of verificationRows) {
    const fields = fieldsFromRow(row);
    verifyEventSignature(db, {
      ...fields,
      payloadHash: row.payload_hash as string | null,
      prevHash: row.prev_hash as string | null,
      signature: row.signature as string | null,
      publicKey: row.public_key as string | null,
    }, Number(row.payload_stripped) !== 1);
  }
}

export interface ReplayOptions {
  /**
   * Replay only events already materialized, and leave `materialized = 0` rows (sync's
   * "missing-parent" queue) pending, so they are still retried when their parent arrives. The
   * schema 29 migration sets this: it must reproduce the state sync had reached, not apply events
   * sync deliberately deferred.
   */
  keepPending?: boolean;
}

/**
 * Wipes derived state and replays the event log into it. The caller owns the transaction:
 * `rebuild` wraps it in its own, and the schema 29 migration (src/store/db.ts) runs it inside the
 * same transaction that sets `user_version`, so a failed replay leaves the database untouched.
 */
export function replayEventLog(db: Database.Database, { keepPending = false }: ReplayOptions = {}): void {
  // `scopes` is not wiped: `_me`/`_system` are genesis rows with no backing event (SPEC 4's
  // one deliberate exception to "every change is an event"), and a lazily-created `_hold.*`
  // scope (src/store/write.ts) is the same way, so a blanket wipe would permanently lose them.
  // `pools`/`pool_grants`/`pool_members`/`client_grants`/`acl_cursors` have no such exception
  // (every row traces back to an `acl` event, M3 slice 6) and are wiped like everything else,
  // so `ctxd rebuild` actually reconstructs them instead of leaving a corrupted row untouched
  // (found during `/code-review`: without this, aclGuardPasses's own guard against the
  // pre-rebuild cursor made every replayed acl event a no-op).
  // Children before parents (pool_grants/pool_members both reference pools(pool_id), enforced
  // with PRAGMA foreign_keys = ON): deleting pools first would fail while a still-populated
  // child row points at the one being removed.
  db.exec(
    "DELETE FROM relations; DELETE FROM entries; DELETE FROM signals; DELETE FROM flags; DELETE FROM leases; DELETE FROM pool_grants; DELETE FROM pool_members; DELETE FROM pools; DELETE FROM client_grants; DELETE FROM acl_cursors;",
  );
  // Status `lww` siblings and content `lww`/`conflict` siblings are written only by the status and
  // content conflict policies during apply, so the replay below re-derives every one of them.
  // Clearing them first drops losers recorded under an older policy (#198: before schema 29 each
  // node favored its own human client; #322: before fork choice a node compared a content event
  // with the tip, not the fork). Other siblings (claim races, hygiene's `revert-conflict`) are
  // left alone. A purged entry's flags and siblings, and a purged task's lease and overlap pairs,
  // are not re-derived, because the winning purge deletes them live and in replay alike (#340, #354).
  db.exec("DELETE FROM entry_siblings WHERE (part = 'status' AND reason = 'lww') OR (part = 'content' AND reason IN ('lww', 'conflict'))");
  // Embeddings are re-derived from their events too (Spec 11.2.1), so a vector this node lost or
  // never applied comes back, and one for superseded content does not. The index is created first
  // if missing: no migration adds it, and the schema 29 replay must not fail an open over it.
  db.exec(`${VEC0_TABLE_SQL} DELETE FROM embeddings_vec0; DELETE FROM embeddings;`);

  const events = db.prepare(`SELECT * FROM events${keepPending ? " WHERE materialized = 1" : ""} ORDER BY hlc, event_id`).all() as ({
    event_id: string;
    scope_id: string;
    entry_id: string;
    op: string;
    part: string;
    parent_revs: string;
    rev: string;
    client_id: string;
    hlc: string;
    payload: string;
    prev: string | null;
    payload_hash: string | null;
    prev_hash: string | null;
    signature: string | null;
    public_key: string | null;
    payload_stripped: number;
  } & Record<string, unknown>)[];

  const touchedScopes = new Set<string>();
  for (const e of events) {
    const fields = fieldsFromRow(e);
    if (e.part !== "content" && e.part !== "status" && e.part !== "relations" && e.part !== "claim" && e.part !== "meta" && e.part !== "embedding") continue;
    applyReplicatedEvent(db, {
      eventId: e.event_id,
      scopeId: e.scope_id,
      entryId: e.entry_id,
      op: e.op,
      part: e.part,
      // Only content updates, status_rev-moving ops (#253) and claim/release events ever consult
      // parentRevs (Spec 7.4's conflict check); parsing it for every other op/part would be pure
      // waste on a full rebuild. Passed through at all so a rebuild re-derives the same conflict/
      // lww/claim-race resolution live sync apply already made, whatever order these events replay
      // in (SPEC v8 7.4's convergence property, store/materialize.ts's own docstring).
      parentRevs: PARENT_REV_OPS.has(e.op) ? (JSON.parse(e.parent_revs) as string[]) : [],
      rev: e.rev,
      clientId: e.client_id,
      hlc: e.hlc,
      payload: JSON.parse(e.payload) as Record<string, unknown>,
      prev: e.prev ? (JSON.parse(e.prev) as Record<string, unknown>) : null,
    }, { skipFts: true, skipSignals: true, historyStored: true });
    touchedScopes.add(e.scope_id);
  }

  db.exec("INSERT INTO entries_fts(entries_fts) VALUES ('rebuild')");
  for (const scopeId of touchedScopes) syncSignalsForScope(db, scopeId);

  // A full, HLC-ordered replay never hits sync/apply.ts's "missing-parent" case (every event's
  // own prior rev always has a smaller hlc, so it has already replayed by the time this one
  // does): whatever `materialized` said before this rebuild, every event is now reflected in
  // materialized state. Left stale, a `materialized = 0` row surviving from before the rebuild
  // would make a later live sync event for the same entry retry (and so double-apply) an event
  // this rebuild already handled (sync/apply.ts's `retryPendingFor`).
  // The one exception is an embedding whose content revision is not in the log yet: replay found
  // nothing to apply it to, so it stays pending for sync/apply.ts to retry once that content arrives.
  if (!keepPending) {
    db.exec(
      `UPDATE events SET materialized = 1 WHERE materialized = 0
       AND NOT (part = 'embedding' AND NOT EXISTS (SELECT 1 FROM events c WHERE c.entry_id = events.entry_id AND c.rev = events.rev AND c.part != 'embedding'))`,
    );
  }
}
