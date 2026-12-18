import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInit } from "../../src/cli/init.js";
import { run } from "../../src/cli/inbox.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";

/**
 * MI-AC-12: ctxd keeps the mobile inbox hub token only in the macOS Keychain, never in config.toml
 * or any file under the data directory, and never prints it. `ctxd inbox set-token` stores it;
 * `ctxd inbox status` and `ctxd inbox pull` read it back from the Keychain and send it only as the
 * Cloudflare transport's bearer credential. The inbox has no encryption keys of its own (sealed
 * scopes never reach it), so the hub token is the only inbox secret.
 */

const TOKEN = "inbox-hub-token-0123456789abcdef-0123456789abcdef-xyz";
const ENDPOINT = "https://inbox.example.test";
const TEST_EXEC = Symbol.for("ctxd.testKeychainExec");

/**
 * The same seam test/fixtures/test-keychain.mjs installs for subprocess tests, held in memory here
 * because these tests call the CLI in-process: it stands in for every security(1) call, so the real
 * Keychain is never touched.
 */
function installKeychain(failWrites = false): Map<string, string> {
  const store = new Map<string, string>();
  (globalThis as Record<symbol, unknown>)[TEST_EXEC] = (args: readonly string[], secret?: string): string => {
    const key = `${args[args.indexOf("-s") + 1]}/${args[args.indexOf("-a") + 1]}`;
    if (args[0] === "add-generic-password") {
      if (failWrites) throw new Error("keychain locked");
      if (args.includes("-w") || secret === undefined) throw new Error("the secret must arrive outside args");
      store.set(key, secret);
      return "";
    }
    if (args[0] === "find-generic-password") {
      const value = store.get(key);
      if (value === undefined) throw new Error("not found");
      return `${value}\n`;
    }
    throw new Error(`unexpected security call: ${args[0]}`);
  };
  return store;
}

const scratch: string[] = [];
let output: string[];

beforeEach(() => {
  output = [];
  const capture = (...args: unknown[]) => void output.push(args.map(String).join(" "));
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => (capture(chunk), true));
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (capture(chunk), true));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (globalThis as Record<symbol, unknown>)[TEST_EXEC];
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** An initialized node whose inbox uses the Cloudflare transport with mobile_inbox on, plus a mobile-inbox client. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ctxd-inbox-token-"));
  scratch.push(root);
  const configPath = join(root, "config.toml");
  const dataDir = join(root, "data");
  expect(runInit({ configPath, dataDir, name: "node-a" })).toBe(0);
  const config = parse(readFileSync(configPath, "utf8")) as Record<string, Record<string, unknown>>;
  config.features = { ...config.features, mobile_inbox: true };
  config.inbox = { ...config.inbox, transport: "cloudflare", endpoint: ENDPOINT };
  writeFileSync(configPath, stringify(config));

  const db = openDatabase(join(dataDir, "ctxd.db"));
  const node = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string };
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'mobile-inbox', 'other', ?, ?, ?)").run(
    newId(),
    node.node_id,
    newId(),
    new Date().toISOString(),
  );
  db.close();
  return { root, configPath, dataDir, args: ["--config", configPath, "--data-dir", dataDir] };
}

/** Every file under `dir`, recursively, as raw bytes (the database and its WAL included). */
function filesUnder(dir: string): { path: string; bytes: string }[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const path = join(e.parentPath, e.name);
      return { path, bytes: readFileSync(path).toString("latin1") };
    });
}

/** A fake Worker that records the bearer credential of every request it gets. */
function stubWorker(): string[] {
  const bearers: string[] = [];
  vi.stubGlobal("fetch", async (url: URL | string, init?: RequestInit) => {
    bearers.push(String((init?.headers as Record<string, string>).authorization));
    const path = new URL(String(url)).pathname;
    const body = path === "/v1/inbox/status" ? { pending: 3 } : { entries: [], more: false };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  return bearers;
}

describe("ctxd inbox set-token keeps the hub token only in the Keychain (MI-AC-12)", () => {
  it("stores the token in the Keychain and in no file under the config or data directory, without printing it (MI-AC-12)", async () => {
    const f = fixture();
    const keychain = installKeychain();

    expect(await run(["set-token", TOKEN, ...f.args])).toBe(0);

    expect([...keychain.entries()]).toEqual([["ctxd/mobile-inbox/hub-token", TOKEN]]);
    const files = filesUnder(f.root);
    expect(files.map((x) => x.path)).toContain(f.configPath);
    expect(files.some((x) => x.path.startsWith(f.dataDir))).toBe(true);
    for (const file of files) expect(file.bytes, `${file.path} contains the hub token`).not.toContain(TOKEN);
    expect(output.join("\n")).toContain("hub token stored in the Keychain");
    expect(output.join("\n")).not.toContain(TOKEN);
  });

  it("status and pull read the token back from the Keychain and send it only as the bearer credential (MI-AC-12)", async () => {
    const f = fixture();
    installKeychain();
    const bearers = stubWorker();
    expect(await run(["set-token", TOKEN, ...f.args])).toBe(0);

    expect(await run(["status", ...f.args])).toBe(0);
    expect(output.join("\n")).toContain("transport=cloudflare, pending=3");
    expect(await run(["pull", ...f.args])).toBe(0);
    expect(output.join("\n")).toContain("ctxd inbox pull: 0 fetched");

    expect(bearers.length).toBeGreaterThanOrEqual(2);
    for (const bearer of bearers) expect(bearer).toBe(`Bearer ${TOKEN}`);
    expect(output.join("\n")).not.toContain(TOKEN);
    for (const file of filesUnder(f.root)) expect(file.bytes, `${file.path} contains the hub token`).not.toContain(TOKEN);
  });

  it("status and pull have no token to send until set-token has put one in the Keychain (MI-AC-12)", async () => {
    const f = fixture();
    installKeychain();
    const bearers = stubWorker();

    expect(await run(["status", ...f.args])).toBe(1);
    expect(await run(["pull", ...f.args])).toBe(1);
    expect(output.join("\n")).toContain("no hub token stored; run `ctxd inbox set-token <token>` first");
    expect(bearers).toEqual([]);
  });

  it("a Keychain write that fails stores the token nowhere and never prints it (MI-AC-12)", async () => {
    const f = fixture();
    const keychain = installKeychain(true);

    await expect(run(["set-token", TOKEN, ...f.args])).rejects.toThrow();

    expect(keychain.size).toBe(0);
    for (const file of filesUnder(f.root)) expect(file.bytes, `${file.path} contains the hub token`).not.toContain(TOKEN);
    expect(output.join("\n")).not.toContain(TOKEN);
  });
});
