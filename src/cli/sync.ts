/** `ctxd sync [--peer <name>]`: pull now (Spec v8 7.1, 13). */
import { parseArgs } from "node:util";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { resolveConfigPath, resolveDataDir } from "./common.js";
import { openDatabase } from "../store/db.js";
import { pullFromPeer } from "../sync/pull.js";
import { migratePeerOutgoingTokensQuietly, readPeerOutgoingToken } from "../sync/peer-token.js";
import { unboundPeers, unboundPeerWarning } from "../sync/peer-binding.js";
import type { SealedKeyProvider } from "../sealed/key-provider.js";
import { KeyHelperProvider } from "../sealed/key-provider.js";
import { loadConfig } from "../config/config.js";
import { isFlagOn, resolveFlags } from "../config/flags.js";
import { createSealedPurgeReplay, SealedPoolStore, SqlCipherDatabaseProvider } from "../sealed/store.js";

interface PeerRow {
  peer_id: string;
  name: string;
  url: string;
  outgoing_token: string | null;
}

function peersToSync(db: Database.Database, only: string | undefined): PeerRow[] {
  const rows = db.prepare("SELECT peer_id, name, url, outgoing_token FROM peers WHERE revoked_at IS NULL ORDER BY name").all() as PeerRow[];
  if (!only) return rows;
  return rows.filter((r) => r.name === only);
}

export async function runSync(db: Database.Database, selfNodeId: string, only: string | undefined, sealedKeys?: SealedKeyProvider, sealedStore?: SealedPoolStore, signal?: AbortSignal): Promise<number> {
  const peers = peersToSync(db, only);
  if (only && peers.length === 0) {
    console.error(`ctxd sync: peer "${only}" not found (or revoked).`);
    return 1;
  }
  if (peers.length === 0) {
    console.log("ctxd sync: no peers configured.");
    return 0;
  }

  const unbound = new Set(unboundPeers(db));
  const unboundHere = peers.filter((p) => unbound.has(p.name)).map((p) => p.name);
  if (unboundHere.length > 0) console.error(`ctxd sync: warning: ${unboundPeerWarning(unboundHere)}`);

  const fetchImpl: typeof fetch = signal ? (input, init) => fetch(input, { ...init, signal }) : fetch;
  let failed = 0;
  for (const peer of peers) {
    const outgoingToken = readPeerOutgoingToken(peer.outgoing_token);
    if (!outgoingToken) {
      // Fails closed (#78): only a token held in the keychain is ever used.
      const why = peer.outgoing_token ? "outgoing token not found in the keychain" : "no outgoing token in the keychain";
      console.error(`ctxd sync: ${peer.name}: ${why} (run ctxd node add-peer ${peer.name} ... --token <...>).`);
      failed++;
      continue;
    }
    try {
      const outcome = await pullFromPeer(db, selfNodeId, { peerId: peer.peer_id, name: peer.name, url: peer.url, outgoingToken }, fetchImpl, sealedKeys, sealedStore);
      console.log(
        `ctxd sync: ${peer.name}: ${outcome.pulled} applied, ${outcome.conflicts} resolved by conflict policy, ${outcome.purged} purge-stripped, ${outcome.deferred} deferred, ${outcome.rejected} rejected`,
      );
    } catch (err) {
      if (signal?.aborted) return 1; // cancelled by the caller, not a failure to report
      console.error(`ctxd sync: ${peer.name}: ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    }
  }
  return failed > 0 ? 1 : 0;
}

export async function run(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { peer: { type: "string" }, "data-dir": { type: "string" }, config: { type: "string" } },
    strict: true,
  });
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const config = loadConfig(resolveConfigPath({ configPath: values.config }));
  const sealedKeys = isFlagOn(resolveFlags(config), "sealed_pools") ? new KeyHelperProvider(config.sealed.key_helper) : undefined;
  const db = openDatabase(join(dataDir, "ctxd.db"));
  const human = db.prepare("SELECT client_id FROM clients WHERE name = 'human'").get() as { client_id: string } | undefined;
  try {
    const node = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string } | undefined;
    if (!node) {
      console.error("ctxd sync: no node identity found; run ctxd init first.");
      return 1;
    }
    migratePeerOutgoingTokensQuietly(db, "ctxd sync", dataDir);
    const sealedStore = sealedKeys && human
      ? new SealedPoolStore(db, dataDir, sealedKeys, new SqlCipherDatabaseProvider(), config.sealed.unlock_minutes, createSealedPurgeReplay(node.node_id, human.client_id, resolveFlags(config)))
      : undefined;
    try { return await runSync(db, node.node_id, values.peer, sealedKeys, sealedStore); }
    finally { sealedStore?.close(); }
  } finally {
    db.close();
  }
}
