import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse, stringify } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInit } from "../../src/cli/init.js";
import { run, runSetToken, type TokenInput } from "../../src/cli/inbox.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";

/**
 * MI-AC-12 (#171): ctxd keeps the mobile inbox hub token only in the macOS Keychain, never in
 * config.toml or any file under the data directory, and never prints it. `ctxd inbox set-token`
 * stores it (from stdin since #191, covered in inbox-set-token-stdin.test.ts);
 * `ctxd inbox status` and `ctxd inbox pull` read it back from the Keychain and send it only as the
 * Cloudflare transport's bearer credential. The inbox has no encryption keys of its own (sealed
 * scopes never reach it), so the hub token is the only inbox secret.
 */

// Invented, obviously fake; built by concatenation so it is not a literal secret in the source.
const TOKEN = ["fake", "inbox", "hub", "token", "171", "0123456789abcdef"].join("-");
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

/** A token redirected on stdin, as `ctxd inbox set-token < token-file` gives it. */
function piped(text: string): TokenInput {
  return { isTTY: false, read: async () => `${text}\n` };
}

/** An initialized node whose inbox uses the Cloudflare transport with mobile_inbox on, plus a mobile-inbox client. */
function fixture(endpoint = ENDPOINT) {
  const root = mkdtempSync(join(tmpdir(), "ctxd-inbox-token-"));
  scratch.push(root);
  const configPath = join(root, "config.toml");
  const dataDir = join(root, "data");
  expect(runInit({ configPath, dataDir, name: "node-a" })).toBe(0);
  const config = parse(readFileSync(configPath, "utf8")) as Record<string, Record<string, unknown>>;
  config.features = { ...config.features, mobile_inbox: true };
  config.inbox = { ...config.inbox, transport: "cloudflare", endpoint };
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

describe("MI-AC-12 ctxd inbox keeps the hub token only in the Keychain (#171)", () => {
  it("stores the token in the Keychain and in no file under the config or data directory, without printing it (MI-AC-12)", async () => {
    const f = fixture();
    const keychain = installKeychain();

    expect(await runSetToken([], piped(TOKEN))).toBe(0);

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
    expect(await runSetToken([], piped(TOKEN))).toBe(0);

    expect(await run(["status", ...f.args])).toBe(0);
    expect(output.join("\n")).toContain("transport=cloudflare, pending=3");
    expect(await run(["pull", ...f.args])).toBe(0);
    expect(output.join("\n")).toContain("ctxd inbox pull: 0 fetched");

    expect(bearers).toHaveLength(2);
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
    expect(output.join("\n")).toContain("no hub token stored; run `ctxd inbox set-token < token-file` first");
    expect(bearers).toEqual([]);
  });

  it("with the Keychain entry removed, status and pull fail without a request: there is no disk fallback (MI-AC-12)", async () => {
    const f = fixture();
    const keychain = installKeychain();
    const bearers = stubWorker();
    expect(await runSetToken([], piped(TOKEN))).toBe(0);

    keychain.delete("ctxd/mobile-inbox/hub-token");
    expect(await run(["status", ...f.args])).toBe(1);
    expect(await run(["pull", ...f.args])).toBe(1);

    expect(output.join("\n")).toContain("no hub token stored");
    expect(bearers).toEqual([]);
  });

  it("a Keychain write that fails stores the token nowhere and never prints it (MI-AC-12)", async () => {
    const f = fixture();
    const keychain = installKeychain(true);

    expect(await runSetToken([], piped(TOKEN))).toBe(1);
    expect(output.join("\n")).toContain("could not store the hub token in the Keychain");

    expect(keychain.size).toBe(0);
    for (const file of filesUnder(f.root)) expect(file.bytes, `${file.path} contains the hub token`).not.toContain(TOKEN);
    expect(output.join("\n")).not.toContain(TOKEN);
  });

  it("through the real CLI: set-token, then status and pull as separate processes, keep the token in the Keychain only (MI-AC-12)", async () => {
    const repo = resolve(__dirname, "..", "..");
    const bearers: string[] = [];
    const server = createServer((req, res) => {
      bearers.push(`${new URL(req.url ?? "/", "http://x").pathname} ${req.headers.authorization ?? ""}`);
      const body = req.url === "/v1/inbox/status" ? { pending: 0 } : { entries: [], more: false };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const keychainDir = mkdtempSync(join(tmpdir(), "ctxd-inbox-keychain-"));
    scratch.push(keychainDir);
    const keychainFile = join(keychainDir, createHash("sha256").update("ctxd\0mobile-inbox/hub-token").digest("hex"));
    try {
      const f = fixture(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const env = {
        ...process.env,
        CTXD_TEST_KEYCHAIN_DIR: keychainDir,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(join(repo, "test", "fixtures", "test-keychain.mjs")).href}`.trim(),
      };
      const ctxd = (args: string[], input = "") =>
        new Promise<{ status: number | null; text: string }>((done, fail) => {
          const child = spawn("npx", ["tsx", "src/cli/index.ts", "inbox", ...args, ...f.args], { cwd: repo, env });
          let text = "";
          child.stdout.on("data", (d) => (text += d));
          child.stderr.on("data", (d) => (text += d));
          child.on("error", fail);
          child.on("close", (status) => done({ status, text }));
          child.stdin.end(input);
        });
      const noTokenOnDisk = () => {
        for (const file of filesUnder(f.root)) expect(file.bytes, `${file.path} contains the hub token`).not.toContain(TOKEN);
      };

      const set = await ctxd(["set-token"], `${TOKEN}\n`);
      expect(set.status, set.text).toBe(0);
      expect(set.text).not.toContain(TOKEN);
      expect(readFileSync(keychainFile, "utf8")).toBe(TOKEN);
      noTokenOnDisk();

      for (const sub of ["status", "pull"]) {
        const result = await ctxd([sub]);
        expect(result.status, result.text).toBe(0);
        expect(result.text).not.toContain(TOKEN);
        noTokenOnDisk();
      }
      expect(bearers).toEqual([`/v1/inbox/status Bearer ${TOKEN}`, `/v1/inbox/pull Bearer ${TOKEN}`]);

      rmSync(keychainFile);
      for (const sub of ["status", "pull"]) {
        const result = await ctxd([sub]);
        expect(result.status).toBe(1);
        expect(result.text).toContain("no hub token stored");
      }
      expect(bearers).toHaveLength(2);
    } finally {
      await new Promise((ok) => server.close(ok));
    }
  }, 120_000);
});
