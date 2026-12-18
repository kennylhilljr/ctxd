import { createPublicKey } from "node:crypto";
import type Database from "better-sqlite3";
import { databasePath, FileEventKeyProvider } from "../security/event-signatures.js";

/**
 * Peer binding (LLD replication 7.7, #69). A peer added with `--node-id` and `--public-key` is
 * key-bound: every event it delivers must be signed and verify against a pinned key. A peer added
 * with `--insecure-unbound` (or by a version before key pairing was the default) is unbound: its
 * unsigned events are accepted whatever origin they claim, so nothing ties them to the peer.
 */

/** Names of active peers with neither a bound node id nor a bound key (a row with one of them counts as bound). */
export function unboundPeers(db: Database.Database): string[] {
  const rows = db
    .prepare("SELECT name FROM peers WHERE revoked_at IS NULL AND remote_node_id IS NULL AND remote_public_key IS NULL ORDER BY name")
    .all() as { name: string }[];
  return rows.map((r) => r.name);
}

/** The one warning every command prints for unbound peers. */
export function unboundPeerWarning(names: readonly string[]): string {
  return (
    `peer(s) ${names.join(", ")} are not key-bound: their unsigned events are accepted whatever node they claim to come from. ` +
    `Bind each with ctxd node add-peer <name> <url> --role <role> --node-id <id> --public-key <key> (run ctxd node identity on that machine to get them).`
  );
}

/**
 * The signature cutoff to pin a newly bound node's key with: the first origin seq after the last
 * unsigned event already stored from it, or 0 when there is none. Stored history then still
 * verifies (`ctxd rebuild`), while any unsigned event from that node above it is refused.
 */
export function bindingCutoff(db: Database.Database, nodeId: string): number {
  const row = db.prepare("SELECT MAX(origin_seq) AS seq FROM events WHERE origin_node = ? AND signature IS NULL").get(nodeId) as { seq: number | null };
  return row.seq === null ? 0 : row.seq + 1;
}

/**
 * True once `nodeId` has signed an event stored here (its key is pinned with a signature cutoff).
 * Such a node cannot go back to unsigned events: an unsigned event above the cutoff fails
 * verification, so `ctxd rebuild` would refuse it.
 */
export function hasSigned(db: Database.Database, nodeId: string): boolean {
  return db.prepare("SELECT 1 FROM node_keys WHERE node_id = ?").get(nodeId) !== undefined;
}

/** True when `key` is the base64 SPKI DER form of an Ed25519 public key, exactly as `ctxd node identity` prints it. */
export function isEd25519PublicKey(key: string): boolean {
  try {
    const der = Buffer.from(key, "base64");
    const parsed = createPublicKey({ key: der, format: "der", type: "spki" });
    return parsed.asymmetricKeyType === "ed25519" && parsed.export({ type: "spki", format: "der" }).toString("base64") === key;
  } catch {
    return false;
  }
}

/** Quotes a value for a printed shell command when it holds anything beyond a safe set of characters. */
export function shellArg(value: string): string {
  return /^[A-Za-z0-9._@%+=:,/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/** This node's id, name, role and Ed25519 public key (base64 SPKI DER, the form `--public-key` takes); creates the key file if missing. */
export function ownIdentity(db: Database.Database): { nodeId: string; name: string; role: string; publicKey: string } {
  const node = db.prepare("SELECT node_id, name, role FROM nodes LIMIT 1").get() as { node_id: string; name: string; role: string } | undefined;
  if (!node) throw new Error("no node identity found; run ctxd init first");
  const { publicKey } = new FileEventKeyProvider(databasePath(db)).keyPair(node.node_id);
  return { nodeId: node.node_id, name: node.name, role: node.role, publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
}
