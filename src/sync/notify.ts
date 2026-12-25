/**
 * What makes this node sync (RP-2, RP-8, NFR-5; LLD replication 7.1): a pull from every active
 * peer at start and then every interval, sooner after a failed one so a returning peer is picked up
 * quickly, and a `POST /v1/notify` to every active peer after local writes.
 *
 * Local writes are found by polling the database, since hooks and CLI commands write from other
 * processes. The value polled is this node's row in `node_origin_sequences`, which only local
 * writes advance (sealed pools included): applying a peer's events never moves it, so two nodes
 * cannot keep notifying each other.
 */
import type Database from "better-sqlite3";
import { isFlagOn } from "../config/flags.js";
import { readPeerOutgoingToken } from "./peer-token.js";

const POLL_MS = 2_000;
const RETRY_MS = 5_000;
const NOTIFY_MIN_MS = 5_000;
const NOTIFY_TIMEOUT_MS = 3_000;

export interface SyncTriggerOptions {
  db: Database.Database;
  nodeId: string;
  flags: Map<string, boolean>;
  /** The normal time between pulls from one peer. */
  intervalMs: number;
  /** Pulls from one peer; resolves to 0 on success. Must end soon after `signal` aborts, since `stop` waits for it. */
  pull: (peerName: string, signal: AbortSignal) => Promise<number>;
  /** How often to look for local writes and for peers added while running. */
  pollMs?: number;
  /** First delay after a failed pull; doubles with each further failure, up to `intervalMs`. */
  retryMs?: number;
  /** Least time between two notifications to one peer. */
  notifyMinMs?: number;
  notifyTimeoutMs?: number;
}

export interface SyncTriggers {
  /** Ends the schedule, cancels pulls and notifications in flight, and resolves once those pulls have ended. */
  stop(): Promise<void>;
}

interface PeerRow {
  peer_id: string;
  name: string;
  url: string;
  outgoing_token: string | null;
}

interface PeerState {
  /** A pull is running or its timer is set; false once a pull found the peer revoked. */
  scheduled: boolean;
  pullTimer?: NodeJS.Timeout;
  /** Delay used after the last failed pull; 0 after a success. */
  retryDelay: number;
  notifyDue: boolean;
  notifiedAt: number;
}

export function startSyncTriggers(opts: SyncTriggerOptions): SyncTriggers {
  if (!isFlagOn(opts.flags, "sync")) return { stop: async () => {} };
  const { db, nodeId, intervalMs, pull } = opts;
  const retryMs = opts.retryMs ?? RETRY_MS;
  const notifyMinMs = opts.notifyMinMs ?? NOTIFY_MIN_MS;
  const notifyTimeoutMs = opts.notifyTimeoutMs ?? NOTIFY_TIMEOUT_MS;
  const states = new Map<string, PeerState>();
  const pulls = new Set<Promise<void>>();
  const stopped = new AbortController();

  const localSeq = (): number =>
    (db.prepare("SELECT next_seq FROM node_origin_sequences WHERE node_id = ?").get(nodeId) as { next_seq: number } | undefined)?.next_seq ?? 0;
  let seenSeq = localSeq();

  const activePeers = (): PeerRow[] =>
    db.prepare("SELECT peer_id, name, url, outgoing_token FROM peers WHERE revoked_at IS NULL ORDER BY name").all() as PeerRow[];

  /**
   * Pulls from one peer, then sets that peer's own timer for the next pull, so the schedule does
   * not depend on how often local writes are polled. A peer revoked meanwhile leaves the schedule;
   * the poll below starts it again if it returns.
   */
  const pullAndReschedule = async (peerId: string, state: PeerState): Promise<void> => {
    const startedAt = Date.now();
    let ok = false;
    try {
      const peer = activePeers().find((p) => p.peer_id === peerId);
      if (!peer) {
        // Kept, not deleted: notifiedAt must still limit notifications if the peer returns.
        Object.assign(state, { scheduled: false, retryDelay: 0, notifyDue: false });
        return;
      }
      ok = (await pull(peer.name, stopped.signal)) === 0;
    } catch (err) {
      if (!stopped.signal.aborted) console.error(`ctxd server: scheduled pull failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (stopped.signal.aborted) return;
    state.retryDelay = ok ? 0 : Math.min(state.retryDelay * 2 || retryMs, intervalMs);
    // A success keeps the cadence from when the pull started; a failure waits its delay from when it ended.
    const delay = ok ? Math.max(0, startedAt + intervalMs - Date.now()) : state.retryDelay;
    state.pullTimer = setTimeout(() => startPull(peerId, state), delay);
  };

  const startPull = (peerId: string, state: PeerState): void => {
    const running = pullAndReschedule(peerId, state).finally(() => pulls.delete(running));
    pulls.add(running);
  };

  /** Best effort, with no log: an error here could quote the token, and the peer also pulls on its own schedule. */
  const notify = async (peer: PeerRow): Promise<void> => {
    try {
      const token = readPeerOutgoingToken(peer.outgoing_token);
      if (!token) return; // the pull reports a missing token
      const res = await fetch(new URL("/v1/notify", peer.url), {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(notifyTimeoutMs)]),
      });
      await res.body?.cancel();
    } catch {
      // Unreachable or slow peer: see above.
    }
  };

  const tick = (): void => {
    try {
      const seq = localSeq();
      const wrote = seq > seenSeq;
      const peers = activePeers();
      for (const { peer_id: peerId } of peers) {
        let state = states.get(peerId);
        if (!state) {
          state = { scheduled: false, retryDelay: 0, notifyDue: false, notifiedAt: 0 };
          states.set(peerId, state);
        }
        if (!state.scheduled) {
          state.scheduled = true;
          startPull(peerId, state);
        }
        if (wrote) state.notifyDue = true;
      }
      seenSeq = seq; // only once every active peer has the write marked, so a failed read above is tried again
      const now = Date.now();
      for (const peer of peers) {
        const state = states.get(peer.peer_id);
        if (!state?.notifyDue || now - state.notifiedAt < notifyMinMs) continue;
        state.notifyDue = false;
        state.notifiedAt = now;
        void notify(peer);
      }
    } catch (err) {
      console.error(`ctxd server: sync check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  tick();
  const timer = setInterval(tick, opts.pollMs ?? POLL_MS);
  return {
    stop: async () => {
      clearInterval(timer);
      for (const state of states.values()) clearTimeout(state.pullTimer);
      stopped.abort();
      await Promise.all(pulls);
    },
  };
}
