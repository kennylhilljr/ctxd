import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";
import { canonicalJson } from "../store/idempotency.js";

export interface SignedEventFields {
  eventId: string;
  schemaVersion: number;
  originNode: string;
  originSeq: number;
  hlc: string;
  scopeId: string;
  entryId: string;
  op: string;
  part: string;
  parentRevs: readonly string[];
  rev: string;
  clientId: string;
  sessionRef: string | null;
  requestId: string | null;
  requestHash: string | null;
  payload: Record<string, unknown>;
  prev: Record<string, unknown> | null;
}

export interface EventKeyProvider {
  keyPair(nodeId: string): { privateKey: KeyObject; publicKey: KeyObject };
}

/** The node's private key file, beside the main database. */
export const KEY_FILE = "node.ed25519.pem";

const memoryKeys = new Map<string, { privateKey: KeyObject; publicKey: KeyObject }>();

export class FileEventKeyProvider implements EventKeyProvider {
  constructor(private readonly databasePath: string) {}

  keyPair(nodeId: string): { privateKey: KeyObject; publicKey: KeyObject } {
    if (this.databasePath === "" || this.databasePath === ":memory:") {
      const existing = memoryKeys.get(nodeId);
      if (existing) return existing;
      const created = generateKeyPairSync("ed25519");
      memoryKeys.set(nodeId, created);
      return created;
    }
    const path = join(dirname(this.databasePath), KEY_FILE);
    if (existsSync(path)) {
      const privateKey = readFileSync(path);
      const privateObject = createPrivateKey(privateKey);
      return { privateKey: privateObject, publicKey: createPublicKey(privateObject) };
    }
    const created = generateKeyPairSync("ed25519");
    writeFileSync(path, created.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    return created;
  }
}

export function eventPayloadHash(event: SignedEventFields): string {
  return createHash("sha256").update(canonicalJson(event.payload)).digest("hex");
}

export function eventPrevHash(event: SignedEventFields): string {
  return createHash("sha256").update(canonicalJson(event.prev)).digest("hex");
}

function signatureBytes(event: SignedEventFields, payloadHash: string, prevHash: string): Buffer {
  return Buffer.from(canonicalJson({
    eventId: event.eventId, schemaVersion: event.schemaVersion, originNode: event.originNode, originSeq: event.originSeq, hlc: event.hlc,
    scopeId: event.scopeId, entryId: event.entryId, op: event.op, part: event.part,
    parentRevs: event.parentRevs, rev: event.rev, clientId: event.clientId,
    sessionRef: event.sessionRef, requestId: event.requestId, requestHash: event.requestHash,
    payloadHash, prevHash,
  }));
}

export function databasePath(db: Database.Database): string {
  const row = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get() as { file: string };
  return row.file;
}

/**
 * A sealed pool's database signs on behalf of the main database (#134): this node's own pin lives in
 * the main database, which `ctxd features` and unsealed writes read, and the key file is the one
 * beside the main database. Registered by SealedPoolStore for every sealed handle it opens.
 */
const signingAuthorities = new WeakMap<Database.Database, Database.Database>();

export function registerSigningAuthority(db: Database.Database, main: Database.Database): void {
  signingAuthorities.set(db, main);
}

/** The database that holds this node's own signing pin for writes made through `db`. */
export function signingAuthority(db: Database.Database): Database.Database {
  return signingAuthorities.get(db) ?? db;
}

export function signStoredEvent(
  db: Database.Database,
  eventId: string,
  flags?: Map<string, boolean>,
  provider: EventKeyProvider = new FileEventKeyProvider(databasePath(signingAuthority(db))),
): void {
  const authority = signingAuthority(db);
  const flagOn = flags?.get("signed_events") === true;
  const row = db.prepare("SELECT * FROM events WHERE event_id = ?").get(eventId) as Record<string, unknown> | undefined;
  if (!row) {
    if (!flagOn) return;
    throw new Error(`Cannot sign missing event ${eventId}`);
  }
  // Once this node's key is pinned (its first signed event set first_signed_seq), an unsigned event
  // from it fails verification everywhere, so it keeps signing whatever the flag says. This closes
  // the race between `ctxd features set signed_events off` and a server's first signed write, and
  // the CTXD_FEATURE_SIGNED_EVENTS=0 override (#130, LLD Replication v5 7.7).
  // A sealed write also checks the main database, where a pin from an unsealed write lives (#134).
  if (!flagOn && !isPinned(db, String(row.origin_node)) && !isPinned(authority, String(row.origin_node))) return;
  const fields = fieldsFromRow(row);
  const hash = eventPayloadHash(fields);
  const prevHash = eventPrevHash(fields);
  const keys = provider.keyPair(fields.originNode);
  const signature = sign(null, signatureBytes(fields, hash, prevHash), keys.privateKey).toString("base64");
  const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  // Pin in the main database first, so a key mismatch refuses the write before the event changes and
  // a failure aborts it rather than leaving an unsigned or main-unpinned event. If the sealed write
  // later rolls back, the main pin stays: conservative, later writes keep signing.
  if (authority !== db) pinPublicKey(authority, fields.originNode, publicKey, fields.originSeq);
  db.prepare("UPDATE events SET payload_hash = ?, prev_hash = ?, signature = ?, public_key = ? WHERE event_id = ?").run(hash, prevHash, signature, publicKey, eventId);
  pinPublicKey(db, fields.originNode, publicKey, fields.originSeq);
}

export function verifyEventSignature(
  db: Database.Database,
  event: SignedEventFields & { payloadHash?: string | null; prevHash?: string | null; signature?: string | null; publicKey?: string | null },
  verifyPayload = true,
): void {
  const pinned = db.prepare("SELECT public_key, first_signed_seq FROM node_keys WHERE node_id = ?").get(event.originNode) as { public_key: string; first_signed_seq: number } | undefined;
  if (event.signature == null && event.payloadHash == null && event.prevHash == null && event.publicKey == null) {
    if (pinned && event.originSeq >= pinned.first_signed_seq) throw new Error(`Unsigned event after signature cutoff for node ${event.originNode}`);
    return;
  }
  if (!event.signature || !event.payloadHash || !event.prevHash || !event.publicKey) throw new Error(`Incomplete signature on event ${event.eventId}`);
  if (!pinned) throw new Error(`No authenticated public key for node ${event.originNode}`);
  if (pinned.public_key !== event.publicKey) throw new Error(`Public key changed for node ${event.originNode}`);
  if (verifyPayload) {
    const computed = eventPayloadHash(event);
    if (computed !== event.payloadHash) throw new Error(`Payload hash mismatch on event ${event.eventId}`);
    const computedPrev = eventPrevHash(event);
    if (computedPrev !== event.prevHash) throw new Error(`Prior-value hash mismatch on event ${event.eventId}`);
  }
  const key = createPublicKey({ key: Buffer.from(event.publicKey, "base64"), type: "spki", format: "der" });
  if (!verify(null, signatureBytes(event, event.payloadHash, event.prevHash), key, Buffer.from(event.signature, "base64"))) {
    throw new Error(`Invalid signature on event ${event.eventId}`);
  }
}

function isPinned(db: Database.Database, nodeId: string): boolean {
  return db.prepare("SELECT 1 FROM node_keys WHERE node_id = ?").get(nodeId) !== undefined;
}

/**
 * A node's own signature cutoff (the origin seq of its first signed event), signed with its key, as
 * `POST /v1/pull` serves it (#113, LLD replication 7.7). A puller that binds the node verifies it
 * against the pinned key and accepts the node's own unsigned events below it.
 */
export interface SigningCutoff {
  node: string;
  first_signed_seq: number;
  signature: string;
}

function signingCutoffBytes(nodeId: string, firstSignedSeq: number): Buffer {
  return Buffer.from(canonicalJson({ purpose: "ctxd signing cutoff v1", node: nodeId, firstSignedSeq }));
}

/** This node's signed signature cutoff, or undefined when it has never signed (no key pinned for it here). */
export function signingCutoffAttestation(
  db: Database.Database,
  nodeId: string,
  provider: EventKeyProvider = new FileEventKeyProvider(databasePath(db)),
): SigningCutoff | undefined {
  const pinned = db.prepare("SELECT public_key, first_signed_seq FROM node_keys WHERE node_id = ?").get(nodeId) as { public_key: string; first_signed_seq: number } | undefined;
  if (!pinned) return undefined;
  const keys = provider.keyPair(nodeId);
  if (keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") !== pinned.public_key) return undefined;
  const signature = sign(null, signingCutoffBytes(nodeId, pinned.first_signed_seq), keys.privateKey).toString("base64");
  return { node: nodeId, first_signed_seq: pinned.first_signed_seq, signature };
}

/** True when `value` is a well-formed signing cutoff for `nodeId` whose signature verifies against `publicKey` (base64 SPKI DER). */
export function verifySigningCutoff(publicKey: string, nodeId: string, value: unknown): value is SigningCutoff {
  if (value === null || typeof value !== "object") return false;
  const { node, first_signed_seq: seq, signature } = value as Record<string, unknown>;
  if (node !== nodeId || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0 || typeof signature !== "string") return false;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), type: "spki", format: "der" });
    return verify(null, signingCutoffBytes(nodeId, seq), key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

export function pinPublicKey(db: Database.Database, nodeId: string, publicKey: string, firstSignedSeq: number): void {
  const existing = db.prepare("SELECT public_key FROM node_keys WHERE node_id = ?").get(nodeId) as { public_key: string } | undefined;
  if (existing && existing.public_key !== publicKey) throw new Error(`Public key changed for node ${nodeId}`);
  if (!existing) db.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, ?)").run(nodeId, publicKey, new Date().toISOString(), firstSignedSeq);
}

export function fieldsFromRow(row: Record<string, unknown>): SignedEventFields {
  return {
    eventId: String(row.event_id), schemaVersion: Number(row.schema_version), originNode: String(row.origin_node), originSeq: Number(row.origin_seq), hlc: String(row.hlc),
    scopeId: String(row.scope_id), entryId: String(row.entry_id), op: String(row.op), part: String(row.part),
    parentRevs: JSON.parse(String(row.parent_revs)) as string[], rev: String(row.rev), clientId: String(row.client_id),
    sessionRef: row.session_ref === null ? null : String(row.session_ref), requestId: row.request_id === null ? null : String(row.request_id),
    requestHash: row.request_hash === null ? null : String(row.request_hash), payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
    prev: row.prev === null ? null : JSON.parse(String(row.prev)) as Record<string, unknown>,
  };
}
