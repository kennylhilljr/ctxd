import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addPeer, revokePeer } from "../../src/cli/node.js";
import { runInit } from "../../src/cli/init.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import type { KeychainOptions } from "../../src/access/keychain.js";

/**
 * The add-peer update path (#195): a revoked peer name is refused outright, and on an active peer a
 * differing `<url>` replaces the stored one, alone or together with a token or a binding.
 */

const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TOKEN = "peer-token-value-0123456789abcdef-0123456789abcdef-0123456789abcdef-xyz";
const OLD = "http://old.example:7412";
const NEW = "http://new.example:7412";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ctxd-add-peer-update-")); scratch.push(root);
  const configPath = join(root, "config.toml");
  const dataDir = join(root, "data");
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(runInit({ configPath, dataDir, name: "node-a" })).toBe(0);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  return { root, configPath, db: openDatabase(join(dataDir, "ctxd.db")), log, error };
}

function fakeKeychain(failWrites = false): { opts: KeychainOptions; store: Map<string, string> } {
  const store = new Map<string, string>();
  const exec = (args: readonly string[], secret?: string): string => {
    const key = `${args[args.indexOf("-s") + 1]}/${args[args.indexOf("-a") + 1]}`;
    if (args[0] === "add-generic-password") {
      if (failWrites) throw new Error("keychain locked");
      store.set(key, secret ?? "");
      return "";
    }
    if (args[0] === "find-generic-password") {
      const value = store.get(key);
      if (value === undefined) throw new Error("not found");
      return `${value}\n`;
    }
    if (args[0] === "delete-generic-password") {
      if (!store.delete(key)) throw new Error("not found");
      return "";
    }
    throw new Error(`unexpected security args: ${args.join(" ")}`);
  };
  return { opts: { exec }, store };
}

function peerKey(): { nodeId: string; publicKey: string } {
  const { publicKey } = generateKeyPairSync("ed25519");
  return { nodeId: newId(), publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
}

type Row = { url: string; role: string; incoming_token_hash: string; outgoing_token: string | null; remote_node_id: string | null; remote_public_key: string | null; revoked_at: string | null };
function row(db: ReturnType<typeof openDatabase>, name: string): Row {
  return db.prepare("SELECT url, role, incoming_token_hash, outgoing_token, remote_node_id, remote_public_key, revoked_at FROM peers WHERE name = ?").get(name) as Row;
}

function printed(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((c) => c.join(" ")).join("\n");
}

describe("add-peer refuses a revoked peer name (#195)", () => {
  it("does not write a token onto a revoked row (regression)", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    expect(addPeer(f.db, "node-b", OLD, { role: "home", insecureUnbound: true, keychain: keychain.opts }, f.configPath)).toBe(0);
    expect(revokePeer(f.db, "node-b", keychain.opts)).toBe(0);
    const revoked = row(f.db, "node-b");
    f.log.mockClear();

    expect(addPeer(f.db, "node-b", OLD, { role: "home", token: TOKEN, keychain: keychain.opts }, f.configPath)).toBe(1);
    expect(printed(f.error)).toContain("revoked");
    expect(printed(f.log)).not.toContain("outgoing token updated");
    expect(row(f.db, "node-b")).toEqual(revoked);
    expect(revoked.outgoing_token).toBeNull();
    expect(keychain.store.size).toBe(0);
  });

  it("does not bind or move a revoked row", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    expect(addPeer(f.db, "node-b", OLD, { role: "home", insecureUnbound: true, keychain: keychain.opts }, f.configPath)).toBe(0);
    expect(revokePeer(f.db, "node-b", keychain.opts)).toBe(0);
    const revoked = row(f.db, "node-b");

    expect(addPeer(f.db, "node-b", NEW, { role: "home", ...peerKey(), keychain: keychain.opts }, f.configPath)).toBe(1);
    expect(row(f.db, "node-b")).toEqual(revoked);
    expect(revoked.remote_node_id).toBeNull();
    expect(revoked.remote_public_key).toBeNull();
    expect(revoked.url).toBe(OLD);
  });
});

describe("add-peer changes an existing peer's url (#195)", () => {
  it("a differing url alone updates only the url", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    expect(addPeer(f.db, "node-b", OLD, { role: "home", insecureUnbound: true, keychain: keychain.opts }, f.configPath)).toBe(0);
    const before = row(f.db, "node-b");
    const tokenFile = join(f.root, "tokens", "peer-node-b.token");
    const tokenBefore = readFileSync(tokenFile, "utf8");

    expect(addPeer(f.db, "node-b", NEW, { role: "home", keychain: keychain.opts }, f.configPath)).toBe(0);
    expect(row(f.db, "node-b")).toEqual({ ...before, url: NEW });
    expect(printed(f.log)).toContain(`url changed from ${OLD} to ${NEW}`);
    expect(readFileSync(tokenFile, "utf8")).toBe(tokenBefore);
  });

  it("a key-bound peer keeps its binding when only its url changes", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    expect(addPeer(f.db, "node-b", OLD, { role: "home", ...peerKey(), keychain: keychain.opts }, f.configPath)).toBe(0);
    const before = row(f.db, "node-b");
    expect(addPeer(f.db, "node-b", NEW, { role: "home", keychain: keychain.opts }, f.configPath)).toBe(0);
    expect(row(f.db, "node-b")).toEqual({ ...before, url: NEW });
  });

  it("a new url with a token updates both", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    expect(addPeer(f.db, "node-b", OLD, { role: "home", insecureUnbound: true, keychain: keychain.opts }, f.configPath)).toBe(0);
    expect(addPeer(f.db, "node-b", NEW, { role: "home", token: TOKEN, keychain: keychain.opts }, f.configPath)).toBe(0);
    const after = row(f.db, "node-b");
    expect(after.url).toBe(NEW);
    expect(after.outgoing_token).toMatch(/^keychain:/);
    expect([...keychain.store.values()]).toEqual([TOKEN]);
  });

  it("the same url with nothing else to change is still refused", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    expect(addPeer(f.db, "node-b", OLD, { role: "home", ...peerKey(), keychain: keychain.opts }, f.configPath)).toBe(0);
    const before = row(f.db, "node-b");
    expect(addPeer(f.db, "node-b", OLD, { role: "home", keychain: keychain.opts }, f.configPath)).toBe(1);
    expect(printed(f.error)).toContain("already exists");
    expect(row(f.db, "node-b")).toEqual(before);
  });

  it("a role mismatch leaves the url unchanged", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    expect(addPeer(f.db, "node-b", OLD, { role: "home", insecureUnbound: true, keychain: keychain.opts }, f.configPath)).toBe(0);
    expect(addPeer(f.db, "node-b", NEW, { role: "roaming", keychain: keychain.opts }, f.configPath)).toBe(1);
    expect(row(f.db, "node-b").url).toBe(OLD);
  });

  it("a keychain write failure leaves the url unchanged", () => {
    const f = fixture();
    expect(addPeer(f.db, "node-b", OLD, { role: "home", insecureUnbound: true, keychain: fakeKeychain().opts }, f.configPath)).toBe(0);
    const before = row(f.db, "node-b");
    expect(addPeer(f.db, "node-b", NEW, { role: "home", token: TOKEN, keychain: fakeKeychain(true).opts }, f.configPath)).toBe(1);
    expect(row(f.db, "node-b")).toEqual(before);
  });

  it("a revoke that lands mid-call leaves the row and the keychain untouched", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    expect(addPeer(f.db, "node-b", OLD, { role: "home", insecureUnbound: true, keychain: keychain.opts }, f.configPath)).toBe(0);
    // Revoke the row from inside the keychain write, after add-peer has checked revoked_at.
    const racing = { exec: (args: readonly string[], secret?: string): string => {
      if (args[0] === "add-generic-password") f.db.prepare("UPDATE peers SET revoked_at = '2026-01-01T00:00:00Z' WHERE name = 'node-b'").run();
      return keychain.opts.exec!(args, secret);
    } };
    const before = row(f.db, "node-b");
    expect(addPeer(f.db, "node-b", NEW, { role: "home", token: TOKEN, keychain: racing }, f.configPath)).toBe(1);
    expect(row(f.db, "node-b")).toEqual({ ...before, revoked_at: "2026-01-01T00:00:00Z" });
    expect(keychain.store.size).toBe(0);
    expect(printed(f.error)).toContain("revoked while this call ran");
  });

  it("the hub migration runbook uses the url update", () => {
    const runbook = readFileSync(join(process.cwd(), "deploy", "tailscale.md"), "utf8");
    expect(runbook).toContain("ctxd node add-peer <recorded-hub-name> <new-hub-url> --role <hub-role>");
    expect(runbook).not.toContain("add-peer <name> <url>` again");
  });
});

describe("add-peer --token races (#315)", () => {
  const TOKEN_B = "peer-token-value-0123456789abcdef-0123456789abcdef-0123456789abcdef-bbb";
  const TOKEN_C = "peer-token-value-0123456789abcdef-0123456789abcdef-0123456789abcdef-ccc";

  it("a second add-peer --token that commits mid-call leaves exactly one secret", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    expect(addPeer(f.db, "node-b", OLD, { role: "home", insecureUnbound: true, token: TOKEN, keychain: keychain.opts }, f.configPath)).toBe(0);
    expect(keychain.store.size).toBe(1);
    // A second add-peer --token for the same peer runs and commits from inside this call's keychain
    // write, after this call has read the peer row but before it commits.
    let raced = false;
    const racing = { exec: (args: readonly string[], secret?: string): string => {
      if (args[0] === "add-generic-password" && !raced) {
        raced = true;
        expect(addPeer(f.db, "node-b", OLD, { role: "home", token: TOKEN_B, keychain: keychain.opts }, f.configPath)).toBe(0);
      }
      return keychain.opts.exec!(args, secret);
    } };
    expect(addPeer(f.db, "node-b", OLD, { role: "home", token: TOKEN_C, keychain: racing }, f.configPath)).toBe(0);
    expect([...keychain.store.values()]).toEqual([TOKEN_C]);
    const ref = row(f.db, "node-b").outgoing_token!;
    expect(ref.startsWith("keychain:")).toBe(true);
    expect(keychain.store.get("ctxd/" + ref.slice("keychain:".length))).toBe(TOKEN_C);
  });
});
