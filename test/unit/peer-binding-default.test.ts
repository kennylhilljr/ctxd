import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "smol-toml";
import { addPeer, printIdentity } from "../../src/cli/node.js";
import { checkPeerBinding } from "../../src/cli/doctor.js";
import { runInit } from "../../src/cli/init.js";
import { formatStatusDetail, gatherStatus } from "../../src/cli/status.js";
import { runSync } from "../../src/cli/sync.js";
import { loadConfig } from "../../src/config/config.js";
import { FLAG_REGISTRY, isFlagOn, resolveFlags } from "../../src/config/flags.js";
import { encodeHlc } from "../../src/core/hlc.js";
import { deterministicId, makeRev, newId } from "../../src/core/ids.js";
import { SYSTEM_SCOPE_ID } from "../../src/core/kinds.js";
import type { KeychainOptions } from "../../src/access/keychain.js";
import { openDatabase } from "../../src/store/db.js";
import { ownIdentity, unboundPeers } from "../../src/sync/peer-binding.js";
import { applyEvent, toWireEvent, type EventRow, type WireEvent } from "../../src/sync/apply.js";
import { HlcClock } from "../../src/core/hlc.js";
import { writeEntry } from "../../src/store/write.js";
import { rebuild } from "../../src/store/rebuild.js";
import { pullFromPeer, type PullResponse } from "../../src/sync/pull.js";

/**
 * Key pairing is the default for a new peer (#69, LLD replication 7.7): `ctxd node add-peer`
 * requires `--node-id` and `--public-key` unless `--insecure-unbound` is given, a new node signs
 * its events, and unbound peers are reported wherever peers are used.
 */

const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function initNode(name: string) {
  const root = mkdtempSync(join(tmpdir(), "ctxd-peer-binding-")); scratch.push(root);
  const configPath = join(root, "config.toml");
  const dataDir = join(root, "data");
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(runInit({ configPath, dataDir, name })).toBe(0);
  const db = openDatabase(join(dataDir, "ctxd.db"));
  return { configPath, dataDir, db, ...ownIdentity(db) };
}

function fakeKeychain(): KeychainOptions {
  const store = new Map<string, string>();
  return {
    exec: (args, secret) => {
      const key = args[args.indexOf("-a") + 1]!;
      if (args[0] === "add-generic-password") { store.set(key, secret!); return ""; }
      if (args[0] === "find-generic-password") { const v = store.get(key); if (v === undefined) throw new Error("not found"); return `${v}\n`; }
      store.delete(key);
      return "";
    },
  };
}

function captureStderr(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((msg: string) => { lines.push(msg); });
  return lines;
}

function peerRow(db: ReturnType<typeof openDatabase>, name: string) {
  return db.prepare("SELECT peer_id, remote_node_id, remote_public_key FROM peers WHERE name = ?").get(name) as
    | { peer_id: string; remote_node_id: string | null; remote_public_key: string | null }
    | undefined;
}

describe("ctxd node add-peer binds a new peer by default (#69)", () => {
  it("refuses a new peer without --node-id/--public-key and stores nothing (regression, RP-AC-17)", () => {
    const a = initNode("node-a");
    const errors = captureStderr();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", keychain: fakeKeychain() }, a.configPath)).toBe(1);
    expect(peerRow(a.db, "node-b")).toBeUndefined();
    expect(errors.join("\n")).toMatch(/must be key-bound.*ctxd node identity.*--insecure-unbound/s);
  });

  it("adds a bound peer, pins its key with cutoff 0, and prints this node's own id and key for the other side (RP-AC-18)", () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => { out.push(msg); });
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: b.nodeId, publicKey: b.publicKey, signing: true, keychain: fakeKeychain() }, a.configPath)).toBe(0);
    expect(peerRow(a.db, "node-b")).toMatchObject({ remote_node_id: b.nodeId, remote_public_key: b.publicKey });
    expect(a.db.prepare("SELECT public_key, first_signed_seq FROM node_keys WHERE node_id = ?").get(b.nodeId)).toEqual({ public_key: b.publicKey, first_signed_seq: 0 });
    expect(out.join("\n")).toContain(`--node-id ${a.nodeId} --public-key ${a.publicKey}`);
    expect(unboundPeers(a.db)).toEqual([]);
  });

  it("refuses this node's own id as --node-id, so no other key is pinned to it (regression, RP-AC-17)", () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    const errors = captureStderr();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: a.nodeId, publicKey: b.publicKey, keychain: fakeKeychain() }, a.configPath)).toBe(1);
    expect(errors.join("\n")).toContain("this node's own id");
    expect(peerRow(a.db, "node-b")).toBeUndefined();
    expect(a.db.prepare("SELECT 1 FROM node_keys WHERE node_id = ?").get(a.nodeId)).toBeUndefined();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain() }, a.configPath)).toBe(0);
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: a.nodeId, publicKey: b.publicKey, keychain: fakeKeychain() }, a.configPath)).toBe(1);
    expect(peerRow(a.db, "node-b")).toMatchObject({ remote_node_id: null, remote_public_key: null });
  });

  it("offers the signing-off unpaired flow only to a node that has never signed (regression)", () => {
    const fresh = initNode("node-a");
    const freshErrors = captureStderr();
    expect(addPeer(fresh.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain() }, fresh.configPath)).toBe(0);
    expect(freshErrors.join("\n")).toContain("signed_events off");
    vi.restoreAllMocks();

    const signer = initNode("node-c");
    signer.db.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES (?, ?, ?, ?)").run(signer.nodeId, signer.publicKey, new Date().toISOString(), 1);
    const signerErrors = captureStderr();
    expect(addPeer(signer.db, "node-d", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain() }, signer.configPath)).toBe(0);
    const text = signerErrors.join("\n");
    expect(text).toContain("must keep signing");
    expect(text).not.toContain("signed_events off");
  });

  it("--insecure-unbound keeps the old unpaired flow and warns (RP-AC-19)", () => {
    const a = initNode("node-a");
    const errors = captureStderr();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain() }, a.configPath)).toBe(0);
    expect(peerRow(a.db, "node-b")).toMatchObject({ remote_node_id: null, remote_public_key: null });
    expect(errors.join("\n")).toContain("not key-bound");
    expect(unboundPeers(a.db)).toEqual(["node-b"]);
  });

  it("refuses a --public-key that is not an Ed25519 key in the printed form (RP-AC-17)", () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    const errors = captureStderr();
    for (const publicKey of ["not-a-key", Buffer.from("x".repeat(44)).toString("base64"), ` ${b.publicKey}`]) {
      expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: b.nodeId, publicKey, keychain: fakeKeychain() }, a.configPath)).toBe(1);
    }
    expect(peerRow(a.db, "node-b")).toBeUndefined();
    expect(errors.join("\n")).toContain("not an Ed25519 public key");
  });

  it("binding a peer whose unsigned events are already stored keeps them valid for rebuild, and refuses later unsigned ones", () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    captureStderr();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain() }, a.configPath)).toBe(0);
    // B writes two unsigned notes; A received the first while B was unbound.
    const human = b.db.prepare("SELECT client_id FROM clients WHERE name = 'human'").get() as { client_id: string };
    const ctx = { db: b.db, clock: new HlcClock(b.nodeId), nodeId: b.nodeId, clientId: human.client_id, flags: new Map([["signed_events", false]]) };
    const wire = () => toWireEvent(b.db.prepare("SELECT * FROM events ORDER BY origin_seq DESC LIMIT 1").get() as EventRow);
    writeEntry(ctx, { scope: "_me", kind: "note", title: "Early", body: "Written before pairing", request_id: newId() });
    const early = wire();
    writeEntry(ctx, { scope: "_me", kind: "note", title: "Late", body: "Unsigned after pairing", request_id: newId() });
    const late = wire();
    applyEvent(a.db, early);

    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: b.nodeId, publicKey: b.publicKey, keychain: fakeKeychain() }, a.configPath)).toBe(0);
    expect(a.db.prepare("SELECT first_signed_seq FROM node_keys WHERE node_id = ?").get(b.nodeId)).toEqual({ first_signed_seq: early.originSeq + 1 });
    expect(() => rebuild(a.db)).not.toThrow();
    expect(() => applyEvent(a.db, late)).toThrow(/after signature cutoff/);
  });

  it("--insecure-unbound offers the unbound form back, quoted for the shell where needed", () => {
    const a = initNode("node a's mac");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => { out.push(msg); });
    captureStderr();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain() }, a.configPath)).toBe(0);
    const command = out.find((l) => l.includes("ctxd node add-peer"))!;
    expect(command).toContain("ctxd node add-peer 'node a'\\''s mac' <this node's url> --role home --insecure-unbound --token");
    expect(command).not.toContain("--public-key");
  });

  it("refuses --insecure-unbound together with --node-id and --public-key (RP-AC-19)", () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    captureStderr();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, nodeId: b.nodeId, publicKey: b.publicKey }, a.configPath)).toBe(1);
    expect(peerRow(a.db, "node-b")).toBeUndefined();
  });

  it("an existing unbound peer keeps working, is warned about on a token update, and can be bound later without a token (RP-AC-21)", () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    const keychain = fakeKeychain();
    const errors = captureStderr();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain }, a.configPath)).toBe(0);
    errors.length = 0;
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", token: "token-value", keychain }, a.configPath)).toBe(0);
    expect(errors.join("\n")).toContain("not key-bound");

    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: b.nodeId, publicKey: b.publicKey, signing: true, keychain }, a.configPath)).toBe(0);
    expect(peerRow(a.db, "node-b")).toMatchObject({ remote_node_id: b.nodeId, remote_public_key: b.publicKey });
    // The outgoing token supplied earlier is kept.
    expect((a.db.prepare("SELECT outgoing_token FROM peers WHERE name = 'node-b'").get() as { outgoing_token: string }).outgoing_token).toMatch(/^keychain:/);
    // A bound peer with nothing to change is refused, as before.
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: b.nodeId, publicKey: b.publicKey, keychain }, a.configPath)).toBe(1);
  });

  it("warns when this node does not sign, since a peer that binds it refuses its unsigned events", () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    const errors = captureStderr();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: b.nodeId, publicKey: b.publicKey, signing: false, keychain: fakeKeychain() }, a.configPath)).toBe(0);
    expect(errors.join("\n")).toContain("signed_events is off");
  });

  // RP-AC-7 (refusal whatever the origin) and RP-AC-8 (recorded, and the pull continues).
  it("RP-AC-7/RP-AC-8: a peer added the default way refuses a forged unsigned acl event it relays (the #69 attack)", async () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    captureStderr();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: b.nodeId, publicKey: b.publicKey, signing: true, keychain: fakeKeychain() }, a.configPath)).toBe(0);
    const human = a.db.prepare("SELECT client_id FROM clients WHERE name = 'human'").get() as { client_id: string };
    const origin = newId();
    const eventId = newId();
    const forged: WireEvent = {
      eventId, originNode: origin, originSeq: 1, hlc: encodeHlc({ physical: Date.now(), counter: 0, node: origin }),
      scopeId: SYSTEM_SCOPE_ID, entryId: deterministicId("pool", "pool-dev"), op: "acl", part: "meta", parentRevs: [], rev: makeRev(1, eventId),
      clientId: human.client_id, sessionRef: null, requestId: null, requestHash: null,
      payload: { action: "pool_create", name: "pool-dev", description: "forged" }, prev: null,
    };
    const body: PullResponse = { events: [forged], through: { [origin]: 1 }, more: false };
    const peerFetch = (async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const peerId = peerRow(a.db, "node-b")!.peer_id;
    await expect(pullFromPeer(a.db, a.nodeId, { peerId, name: "node-b", url: "http://127.0.0.1:9", outgoingToken: "token" }, peerFetch)).resolves.toMatchObject({ rejected: 1 });
    expect(a.db.prepare("SELECT 1 FROM pools WHERE name = 'pool-dev'").get()).toBeUndefined();
  });
});

describe("a new node signs its events (#69)", () => {
  it("ctxd init turns signed_events on in the new config; the registry default stays off for existing nodes (RP-AC-20)", () => {
    const a = initNode("node-a");
    const config = parse(readFileSync(a.configPath, "utf8")) as { features?: Record<string, boolean> };
    expect(config.features?.signed_events).toBe(true);
    expect(isFlagOn(resolveFlags(loadConfig(a.configPath), {}), "signed_events")).toBe(true);
    expect(FLAG_REGISTRY.find((f) => f.name === "signed_events")?.default).toBe(false);
  });

  it("ctxd node identity prints the id and key another node binds, and warns when signing is off (RP-AC-18)", () => {
    const a = initNode("node-a");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => { out.push(msg); });
    const errors = captureStderr();
    expect(printIdentity(a.db, true)).toBe(0);
    expect(out.join("\n")).toContain(`node id:    ${a.nodeId}`);
    expect(out.join("\n")).toContain(`public key: ${a.publicKey}`);
    expect(errors).toEqual([]);
    expect(printIdentity(a.db, false)).toBe(0);
    expect(errors.join("\n")).toContain("signed_events is off");
  });

  it("does not warn about signing off once this node's key is pinned, since it keeps signing (#130)", () => {
    const a = initNode("node-a");
    const human = a.db.prepare("SELECT client_id FROM clients WHERE name = 'human'").get() as { client_id: string };
    a.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(newId(), new Date().toISOString());
    writeEntry({ db: a.db, clock: new HlcClock(a.nodeId), nodeId: a.nodeId, clientId: human.client_id, flags: new Map([["signed_events", true]]) },
      { scope: "sample-app", kind: "note", title: "First", body: "Signed", request_id: newId() });
    const errors = captureStderr();
    expect(printIdentity(a.db, false)).toBe(0);
    expect(errors.join("\n")).not.toContain("signed_events is off");
  });
});

describe("unbound peers are reported (#69)", () => {
  it("ctxd doctor flags active unbound peers and ignores revoked ones (RP-AC-21)", () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    captureStderr();
    expect(checkPeerBinding(a.db)).toMatchObject({ ok: true });
    addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: b.nodeId, publicKey: b.publicKey, keychain: fakeKeychain() }, a.configPath);
    expect(checkPeerBinding(a.db)).toMatchObject({ ok: true });
    addPeer(a.db, "node-c", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain() }, a.configPath);
    expect(checkPeerBinding(a.db)).toMatchObject({ ok: false, warning: true, detail: expect.stringContaining("node-c") });
    a.db.prepare("UPDATE peers SET revoked_at = '2026-01-01T00:00:00Z' WHERE name = 'node-c'").run();
    expect(checkPeerBinding(a.db)).toMatchObject({ ok: true });
  });

  it("ctxd sync warns about an unbound peer it syncs (RP-AC-21)", async () => {
    const a = initNode("node-a");
    const errors = captureStderr();
    addPeer(a.db, "node-c", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain() }, a.configPath);
    errors.length = 0;
    await runSync(a.db, a.nodeId, undefined);
    expect(errors.join("\n")).toMatch(/warning: .*node-c.*not key-bound/);
  });

  it("ctxd status warns about an active unbound peer and not about bound or revoked ones (#136, RP-AC-21)", async () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    captureStderr();
    const offline = (async () => new Response(null, { status: 503 })) as typeof fetch;
    addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", nodeId: b.nodeId, publicKey: b.publicKey, keychain: fakeKeychain() }, a.configPath);
    const bound = await gatherStatus(a.db, loadConfig(a.configPath), { cwd: a.dataDir, fetchImpl: offline });
    expect(bound.unboundPeers).toEqual([]);
    expect(formatStatusDetail(bound)).not.toContain("not key-bound");

    addPeer(a.db, "node-c", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain() }, a.configPath);
    const unbound = await gatherStatus(a.db, loadConfig(a.configPath), { cwd: a.dataDir, fetchImpl: offline });
    expect(unbound.unboundPeers).toEqual(["node-c"]);
    expect(formatStatusDetail(unbound)).toMatch(/^warning: peer\(s\) node-c are not key-bound.*\(see ctxd doctor\)$/m);

    a.db.prepare("UPDATE peers SET revoked_at = '2026-01-01T00:00:00Z' WHERE name = 'node-c'").run();
    expect((await gatherStatus(a.db, loadConfig(a.configPath), { cwd: a.dataDir, fetchImpl: offline })).unboundPeers).toEqual([]);
  });
});

describe("--insecure-unbound with only one binding option", () => {
  it("refuses --insecure-unbound with only --node-id or only --public-key, storing nothing (RP-AC-19)", () => {
    const a = initNode("node-a");
    const b = initNode("node-b");
    const errors = captureStderr();
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, nodeId: b.nodeId }, a.configPath)).toBe(1);
    expect(addPeer(a.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, publicKey: b.publicKey }, a.configPath)).toBe(1);
    expect(peerRow(a.db, "node-b")).toBeUndefined();
    expect(errors.join("\n")).toContain("must be supplied together");
  });
});
