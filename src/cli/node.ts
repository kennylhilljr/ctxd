/** `ctxd node add-peer|revoke`: manage sync peers (Spec v8 7.1, 13). */
import { parseArgs } from "node:util";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";
import { resolveConfigPath, resolveDataDir, tokensDir } from "./common.js";
import { openDatabase } from "../store/db.js";
import { newId } from "../core/ids.js";
import { nowIso } from "../core/time.js";
import { newToken } from "../core/hash.js";
import { configSchema, loadConfig } from "../config/config.js";
import { parse, stringify } from "smol-toml";
import { probeServer } from "./mcp.js";
import { pinPublicKey } from "../security/event-signatures.js";
import { isFlagOn, resolveFlags } from "../config/flags.js";
import { bindingCutoff, hasSigned, isEd25519PublicKey, ownIdentity, shellArg, unboundPeerWarning } from "../sync/peer-binding.js";
import type { KeychainOptions } from "../access/keychain.js";
import { commitPeerOutgoingToken, deletePeerOutgoingToken, KeychainWriteError, migratePeerOutgoingTokensQuietly } from "../sync/peer-token.js";

export interface AddPeerOptions {
  role: "home" | "roaming";
  token?: string;
  nodeId?: string;
  publicKey?: string;
  /**
   * Adds a new peer without `--node-id`/`--public-key` (#69): its unsigned events are then accepted
   * whatever origin they claim. Without it, a new peer must be key-bound.
   */
  insecureUnbound?: boolean;
  /** Whether this node signs its own events; a peer that binds this node refuses them otherwise. */
  signing?: boolean;
  /** Injected in tests so they never touch the real keychain. */
  keychain?: KeychainOptions;
}

/**
 * Registers a machine to sync with: generates the token this peer must present to pull from us
 * (hash stored, raw token written to a local file to copy onto the peer's machine), and stores
 * `token` (the token we present when pulling from the peer) if already known: the raw token goes
 * to the keychain and the row keeps only a reference (src/sync/peer-token.ts). A peer added
 * without `token` has `outgoing_token` NULL until a later call supplies it (SPEC v8 7.1):
 * pulling from it fails until then, but it can already pull from us.
 *
 * A new peer is key-bound by default (#69, LLD replication 7.7): `--node-id` and `--public-key`
 * (printed by `ctxd node identity` on the peer) are required, and every event the peer delivers
 * must then be signed. `--insecure-unbound` is the explicit opt-in to the older unpaired mode.
 *
 * Establishing a peer relationship is three calls, since each side's token can only exist once
 * the other side has generated it: A adds B (no token yet); B adds A, supplying the token A just
 * printed; A re-runs add-peer for B, supplying the token B just printed. That third call is this
 * function's update path: an existing peer with `--token` given updates its `outgoing_token` (the
 * already-issued `incoming_token_hash` is never regenerated, so it never invalidates a token
 * already handed to that peer). An existing unbound peer given `--node-id` and `--public-key` is
 * bound, with or without `--token`. On an existing peer a `url` that differs from the stored one
 * replaces it (#195), in the same transaction as any token or binding change, and that alone counts
 * as something to change; an existing peer with nothing to change is refused. A revoked peer's name
 * is refused outright: revoke is final, and the name stays taken by the revoked row.
 */
export function addPeer(db: Database.Database, name: string, url: string, opts: AddPeerOptions, configPath: string): number {
  if ((opts.nodeId === undefined) !== (opts.publicKey === undefined)) {
    console.error("ctxd node: --node-id and --public-key must be supplied together.");
    return 1;
  }
  const binding = opts.nodeId !== undefined && opts.publicKey !== undefined;
  if (binding && !isEd25519PublicKey(opts.publicKey!)) {
    console.error("ctxd node: --public-key is not an Ed25519 public key in the form ctxd node identity prints (base64 SPKI DER).");
    return 1;
  }
  if (binding) {
    const self = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string } | undefined;
    // Pinning another key to this node's own id would make every later signed local write fail.
    if (self && self.node_id === opts.nodeId) {
      console.error("ctxd node: --node-id is this node's own id; pass the id ctxd node identity prints on the peer machine.");
      return 1;
    }
  }
  if (binding && opts.insecureUnbound) {
    console.error("ctxd node: --insecure-unbound cannot be combined with --node-id and --public-key.");
    return 1;
  }
  const existing = db.prepare("SELECT peer_id, url, role, remote_node_id, remote_public_key, revoked_at FROM peers WHERE name = ?").get(name) as { peer_id: string; url: string; role: string; remote_node_id: string | null; remote_public_key: string | null; revoked_at: string | null } | undefined;
  if (existing?.revoked_at) {
    // Checked before anything else so a revoked row, the keychain and the token files stay untouched (#195).
    console.error(`ctxd node: peer "${name}" was revoked at ${existing.revoked_at}; a revoked peer name cannot be reused. Add the machine under a different name.`);
    return 1;
  }
  if (existing) {
    const wasUnbound = existing.remote_node_id === null && existing.remote_public_key === null;
    const urlChanged = existing.url !== url;
    if (!opts.token && !(binding && wasUnbound) && !urlChanged) {
      console.error(`ctxd node: peer "${name}" already exists at ${existing.url}. Pass a different <url> to change its address, or --token to update its outgoing token${wasUnbound ? ", or --node-id and --public-key to bind it" : ""}.`);
      return 1;
    }
    if (existing.role !== opts.role) {
      console.error(`ctxd node: peer "${name}" is registered as "${existing.role}", not "${opts.role}". Role is not mutable through add-peer.`);
      return 1;
    }
    if (existing.remote_node_id && opts.nodeId && existing.remote_node_id !== opts.nodeId) {
      console.error(`ctxd node: peer "${name}" is already bound to a different node id.`);
      return 1;
    }
    if (existing.remote_public_key && opts.publicKey && existing.remote_public_key !== opts.publicKey) {
      console.error(`ctxd node: peer "${name}" is already bound to a different public key.`);
      return 1;
    }
    // The previous reference is read inside the same immediate transaction as the update, so the
    // secret deleted afterwards is the one this call actually replaced, even when another
    // add-peer --token for the same peer committed in between (#315). Matches only a still-active
    // row: a revoke that lands after the check above leaves the row alone, and
    // commitPeerOutgoingToken then deletes the keychain secret this call just wrote.
    let replaced: string | null = null;
    const update = (ref: string | null): boolean =>
      db.transaction(() => {
        const current = db.prepare("SELECT outgoing_token FROM peers WHERE peer_id = ? AND revoked_at IS NULL").get(existing.peer_id) as { outgoing_token: string | null } | undefined;
        if (!current) return false;
        const changed = db.prepare("UPDATE peers SET url = ?, outgoing_token = COALESCE(?, outgoing_token), remote_node_id = COALESCE(remote_node_id, ?), remote_public_key = COALESCE(remote_public_key, ?) WHERE peer_id = ? AND revoked_at IS NULL")
          .run(url, ref, opts.nodeId ?? null, opts.publicKey ?? null, existing.peer_id).changes;
        if (changed === 0) return false;
        if (opts.nodeId && opts.publicKey) pinPublicKey(db, opts.nodeId, opts.publicKey, bindingCutoff(db, opts.nodeId));
        // With no new reference, COALESCE keeps the old one, so nothing was replaced.
        if (ref !== null) replaced = current.outgoing_token;
        return true;
      }).immediate();
    let updated = false;
    if (opts.token) {
      if (!storeInKeychain(name, () => {
        updated = commitPeerOutgoingToken(existing.peer_id, opts.token!, null, update, opts.keychain);
        if (updated) deletePeerOutgoingToken(replaced, opts.keychain);
      })) return 1;
    } else {
      updated = update(null);
    }
    if (!updated) {
      console.error(`ctxd node: peer "${name}" was revoked while this call ran; nothing was changed.`);
      return 1;
    }
    if (opts.token) console.log(`ctxd node: peer ${name}: outgoing token updated.`);
    if (urlChanged) console.log(`ctxd node: peer ${name}: url changed from ${existing.url} to ${url}.`);
    if (binding && wasUnbound) {
      console.log(`ctxd node: peer ${name}: bound to node ${opts.nodeId}; every event it delivers must now be signed.`);
      if (opts.signing === false && !localNodeHasSigned(db)) console.error(signingOffWarning());
    } else if (wasUnbound) {
      console.error(`ctxd node: warning: ${unboundPeerWarning([name])}`);
    }
    return 0;
  }
  if (!binding && !opts.insecureUnbound) {
    console.error(
      `ctxd node: a new peer must be key-bound: pass --node-id and --public-key (run ctxd node identity on ${name} to get them). ` +
        "To add it unpaired anyway, so that its unsigned events are accepted whatever node they claim to come from, pass --insecure-unbound.",
    );
    return 1;
  }
  const { raw, hash } = newToken();
  const peerId = newId();
  const insert = (ref: string | null): boolean => {
    db.transaction(() => {
      db.prepare(
        "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, remote_node_id, remote_public_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(peerId, name, url, opts.role, hash, ref, nowIso(), opts.nodeId ?? null, opts.publicKey ?? null);
      if (opts.nodeId && opts.publicKey) pinPublicKey(db, opts.nodeId, opts.publicKey, bindingCutoff(db, opts.nodeId));
    })();
    return true;
  };
  if (opts.token) {
    if (!storeInKeychain(name, () => commitPeerOutgoingToken(peerId, opts.token!, null, insert, opts.keychain))) return 1;
  } else insert(null);

  const dir = tokensDir(configPath);
  mkdirSync(dir, { recursive: true });
  const tokenPath = join(dir, `peer-${name}.token`);
  // Created 0600 in one step, never readable under the umask first (#137). A leftover file from an
  // earlier peer of the same name is removed first: "wx" refuses to follow or reuse an existing path.
  rmSync(tokenPath, { force: true });
  writeFileSync(tokenPath, raw, { mode: 0o600, flag: "wx" });

  const self = ownIdentity(db);
  console.log(`ctxd node: peer added: ${name} (${opts.role}) at ${url}${binding ? `, bound to node ${opts.nodeId}` : ""}`);
  console.log(`  token for ${name} to use when it pulls from us: ${tokenPath}`);
  console.log(`  copy that file's contents to the ${name} machine and run there:`);
  // An unbound peer is offered the unbound form back, so following it sets up the old flow on both sides.
  const pairing = binding ? `--node-id ${shellArg(self.nodeId)} --public-key ${shellArg(self.publicKey)}` : "--insecure-unbound";
  console.log(`    ctxd node add-peer ${shellArg(self.name)} <this node's url> --role ${self.role} ${pairing} --token <copied token>`);
  if (!opts.token) {
    console.log(`  no --token given: pulling from ${name} will fail until this node's own add-peer call for ${name} supplies one.`);
  }
  if (!binding) {
    console.error(`ctxd node: warning: ${unboundPeerWarning([name])}`);
    console.error(`ctxd node: note: events ${name} signs are refused while it is unbound (no key is pinned for it). ${oldFlowAdvice(db)}`);
  } else {
    if (opts.signing === false && !localNodeHasSigned(db)) console.error(signingOffWarning());
    console.error(`ctxd node: note: ${name}'s own events from before it signed are accepted from it once it reports its signed cutoff on a pull (both nodes need this version); unsigned events it relays from other nodes are refused, so bind each node with unsigned history directly to receive that history (#113).`);
  }
  return 0;
}

/**
 * How to set up the old unpaired flow (which needs signing off on both sides) from this node. A node
 * that has already signed cannot go back: its later unsigned events would fail verification and
 * `ctxd rebuild` would refuse them, so it is told to bind its peers instead.
 */
function oldFlowAdvice(db: Database.Database): string {
  const self = ownIdentity(db);
  if (hasSigned(db, self.nodeId)) {
    return "This node has already signed events and must keep signing (unsigned events after its first signed one fail verification, and ctxd rebuild refuses them), so it cannot use the old unpaired flow: bind its peers by key instead.";
  }
  return "The old unpaired flow is --insecure-unbound on both sides with signing turned off on both machines (ctxd features set signed_events off), and works only between nodes that have never signed.";
}

/** True when this node's own key is pinned, so it keeps signing whatever signed_events says (#130). */
function localNodeHasSigned(db: Database.Database): boolean {
  const node = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string } | undefined;
  return node !== undefined && hasSigned(db, node.node_id);
}

/** Only for a node that has never signed: once its key is pinned it keeps signing whatever the flag says (#130). */
function signingOffWarning(): string {
  return "ctxd node: warning: signed_events is off on this node, so a peer that binds this node refuses its new events. Turn it on with ctxd features set signed_events on (an unbound peer of this node then refuses its new events until it binds this node too).";
}

/** `ctxd node identity`: what another machine needs to bind this node as a peer (#69). */
export function printIdentity(db: Database.Database, signing: boolean | undefined): number {
  const self = ownIdentity(db);
  console.log(`node:       ${self.name} (${self.role})`);
  console.log(`node id:    ${self.nodeId}`);
  console.log(`public key: ${self.publicKey}`);
  console.log("to pair, run on the other machine:");
  console.log(`  ctxd node add-peer ${shellArg(self.name)} <this node's url> --role ${self.role} --node-id ${shellArg(self.nodeId)} --public-key ${shellArg(self.publicKey)}`);
  if (signing === false && !localNodeHasSigned(db)) console.error(signingOffWarning());
  return 0;
}

/**
 * Runs a keychain-backed token write. Fails closed (#78): if the keychain refuses the token, nothing
 * is written to the database (the raw token is never stored there instead) and the command fails.
 */
function storeInKeychain(name: string, write: () => void): boolean {
  try {
    write();
    return true;
  } catch (err) {
    if (!(err instanceof KeychainWriteError)) throw err;
    console.error(`ctxd node: could not store the outgoing token for peer "${name}" in the keychain (${err.message}); nothing was changed. ctxd never keeps it in the database, so run this again once the keychain is available.`);
    return false;
  }
}

export function revokePeer(db: Database.Database, name: string, keychain: KeychainOptions = {}): number {
  // Read and clear run in one IMMEDIATE transaction, which takes the write lock before the read: a
  // concurrent add-peer --token cannot commit a new reference in between, so the secret deleted
  // below is the one the cleared row pointed to and none is orphaned (#246). Call it outside any open
  // transaction: nested, better-sqlite3 uses a SAVEPOINT and takes no lock up front.
  const outcome = db.transaction((): { status: "missing" } | { status: "revoked" } | { status: "ok"; token: string | null } => {
    const peer = db.prepare("SELECT peer_id, revoked_at, outgoing_token FROM peers WHERE name = ?").get(name) as { peer_id: string; revoked_at: string | null; outgoing_token: string | null } | undefined;
    if (!peer) return { status: "missing" };
    if (peer.revoked_at) return { status: "revoked" };
    db.prepare("UPDATE peers SET revoked_at = ?, outgoing_token = NULL WHERE peer_id = ?").run(nowIso(), peer.peer_id);
    return { status: "ok", token: peer.outgoing_token };
  }).immediate();
  if (outcome.status === "missing") {
    console.error(`ctxd node: peer "${name}" not found.`);
    return 1;
  }
  if (outcome.status === "revoked") {
    console.error(`ctxd node: peer "${name}" is already revoked.`);
    return 1;
  }
  // Revocation commits first; deleting the now-unreferenced secret afterwards is best effort.
  deletePeerOutgoingToken(outcome.token, keychain);
  console.log(`ctxd node: peer revoked: ${name}`);
  return 0;
}

export async function adoptNode(
  db: Database.Database,
  configPath: string,
  newName: string,
  probe: (listen: string) => Promise<boolean> = probeServer,
): Promise<number> {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(newName)) {
    console.error("ctxd node adopt: name must be a lowercase DNS label using letters, digits and interior hyphens.");
    return 1;
  }
  const config = loadConfig(configPath);
  if (await probe(config.mcp.listen)) {
    console.error("ctxd node adopt: the server is running. Stop it before adopting this data directory.");
    return 1;
  }
  const node = db.prepare("SELECT node_id, name FROM nodes").all() as { node_id: string; name: string }[];
  if (node.length !== 1) {
    console.error("ctxd node adopt: expected exactly one local node identity.");
    return 1;
  }
  if (node[0]!.name === newName && config.node.name === newName) {
    console.log(`ctxd node adopt: already named ${newName}; node id ${node[0]!.node_id} is unchanged.`);
    return 0;
  }
  if (db.prepare("SELECT 1 FROM peers WHERE name = ? AND revoked_at IS NULL").get(newName)) {
    console.error(`ctxd node adopt: "${newName}" collides with an active peer name.`);
    return 1;
  }
  const originalConfig = readFileSync(configPath, "utf8");
  const raw = parse(originalConfig) as Record<string, unknown>;
  const validated = configSchema.parse({ ...raw, node: { ...(raw.node as Record<string, unknown>), name: newName } });
  const temp = join(dirname(configPath), `.ctxd-adopt-${process.pid}.toml`);
  writeFileSync(temp, stringify(validated), { mode: 0o600 });
  try {
    db.transaction(() => {
      db.prepare("UPDATE nodes SET name = ? WHERE node_id = ?").run(newName, node[0]!.node_id);
      renameSync(temp, configPath);
    })();
  } catch (err) {
    rmSync(temp, { force: true });
    const rollback = `${temp}.rollback`;
    writeFileSync(rollback, originalConfig, { mode: 0o600 });
    renameSync(rollback, configPath);
    throw err;
  }
  console.log(`ctxd node adopted: ${newName}; node id ${node[0]!.node_id} preserved.`);
  return 0;
}

export async function run(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      role: { type: "string" },
      token: { type: "string" },
      "node-id": { type: "string" },
      "public-key": { type: "string" },
      "insecure-unbound": { type: "boolean" },
      "data-dir": { type: "string" },
      config: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const configPath = resolveConfigPath({ configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  // Only feeds a warning: an unreadable config must not stop peer management, so it skips the warning.
  const signing = (): boolean | undefined => {
    try {
      return isFlagOn(resolveFlags(loadConfig(configPath)), "signed_events");
    } catch {
      return undefined;
    }
  };
  try {
    migratePeerOutgoingTokensQuietly(db, "ctxd node", dataDir);
    if (sub === "add-peer") {
      const [name, url] = positionals;
      if (!name || !url) {
        console.error(
          "Usage: ctxd node add-peer <name> <url> --role <home|roaming> (--node-id <id> --public-key <key> | --insecure-unbound) [--token <token>]\n" +
            "       ctxd node add-peer <existing peer> <url> --role <its role> [--token <token>] [--node-id <id> --public-key <key>]  (a new url, a token or a binding)",
        );
        return 1;
      }
      if (values.role !== "home" && values.role !== "roaming") {
        console.error("ctxd node: --role must be \"home\" or \"roaming\".");
        return 1;
      }
      return addPeer(
        db,
        name,
        url,
        { role: values.role, token: values.token, nodeId: values["node-id"], publicKey: values["public-key"], insecureUnbound: values["insecure-unbound"], signing: signing() },
        configPath,
      );
    }
    if (sub === "identity") {
      return printIdentity(db, signing());
    }
    if (sub === "revoke") {
      const name = positionals[0];
      if (!name) {
        console.error("Usage: ctxd node revoke <name>");
        return 1;
      }
      return revokePeer(db, name);
    }
    if (sub === "adopt") {
      const name = positionals[0];
      if (!name) { console.error("Usage: ctxd node adopt <new-name>"); return 1; }
      return await adoptNode(db, configPath, name);
    }
    console.error(`ctxd node: unknown subcommand "${sub}". Use add-peer, identity, revoke or adopt.`);
    return 2;
  } finally {
    db.close();
  }
}
