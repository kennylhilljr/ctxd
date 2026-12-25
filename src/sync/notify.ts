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
  /** Pulls from one peer; resolves to 0 on success. */
  pull: (peerName: string) => Promise<number>;
  pollMs?: number;
  /** First delay after a failed pull; doubles with each further failure, up to `intervalMs`. */
  retryMs?: number;
  /** Least time between two notifications to one peer. */
  notifyMinMs?: number;
  notifyTimeoutMs?: number;
}

export interface SyncTriggers {
  stop(): void;
}

interface PeerRow {
  peer_id: string;
  name: string;
  url: string;
  outgoing_token: string | null;
}

interface PeerState {
  nextPullAt: number;
  /** Delay used after the last failed pull; 0 after a success. */
  retryDelay: number;
  pulling: boolean;
  notifyDue: boolean;
  notifiedAt: number;
}

export function startSyncTriggers(opts: SyncTriggerOptions): SyncTriggers {
  if (!isFlagOn(opts.flags, "sync")) return { stop: () => {} };
  const { db, nodeId, intervalMs, pull } = opts;
  const retryMs = opts.retryMs ?? RETRY_MS;
  const notifyMinMs = opts.notifyMinMs ?? NOTIFY_MIN_MS;
  const notifyTimeoutMs = opts.notifyTimeoutMs ?? NOTIFY_TIMEOUT_MS;
  const states = new Map<string, PeerState>();
  const stopped = new AbortController();

  const localSeq = (): number =>
    (db.prepare("SELECT next_seq FROM node_origin_sequences WHERE node_id = ?").get(nodeId) as { next_seq: number } | undefined)?.next_seq ?? 0;
  let seenSeq = localSeq();

  const startPull = (peer: PeerRow, state: PeerState): void => {
    state.pulling = true;
    void pull(peer.name)
      .then((code) => code === 0)
      .catch((err: unknown) => {
        console.error(`ctxd server: pull from ${peer.name} failed: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      })
      .then((ok) => {
        state.retryDelay = ok ? 0 : Math.min(state.retryDelay * 2 || retryMs, intervalMs);
        state.nextPullAt = Date.now() + (ok ? intervalMs : state.retryDelay);
        state.pulling = false;
      });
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
      seenSeq = seq;
      const peers = db.prepare("SELECT peer_id, name, url, outgoing_token FROM peers WHERE revoked_at IS NULL ORDER BY name").all() as PeerRow[];
      const now = Date.now();
      for (const peer of peers) {
        let state = states.get(peer.peer_id);
        if (!state) {
          state = { nextPullAt: 0, retryDelay: 0, pulling: false, notifyDue: false, notifiedAt: 0 };
          states.set(peer.peer_id, state);
        }
        if (wrote) state.notifyDue = true;
        if (state.notifyDue && now - state.notifiedAt >= notifyMinMs) {
          state.notifyDue = false;
          state.notifiedAt = now;
          void notify(peer);
        }
        if (!state.pulling && now >= state.nextPullAt) startPull(peer, state);
      }
    } catch (err) {
      console.error(`ctxd server: sync check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  tick();
  const timer = setInterval(tick, opts.pollMs ?? POLL_MS);
  return {
    stop: () => {
      clearInterval(timer);
      stopped.abort();
    },
  };
}
