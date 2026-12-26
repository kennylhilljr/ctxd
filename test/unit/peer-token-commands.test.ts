import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse, stringify } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runInit } from "../../src/cli/init.js";
import { openDatabase } from "../../src/store/db.js";
import { stopProcess } from "../conformance/processes.js";

/**
 * RP-AC-14: each of `ctxd server`, `sync`, `node`, `pool enroll` and `backup` moves a raw outgoing
 * token into the keychain when it starts, or clears it and names the peer, and never prints it.
 * Real `ctxd` processes run with the file-backed test keychain and a temporary HOME.
 */

const ROOT = join(import.meta.dirname, "..", "..");
const CLI = join(ROOT, "src", "cli", "index.ts");
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const KEYCHAIN_PRELOAD = pathToFileURL(join(ROOT, "test", "fixtures", "test-keychain.mjs")).href;
const TOKEN = "made-up-peer-token-0123456789abcdef-0123456789abcdef-xyz";

const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(keychain: "works" | "refuses") {
  const base = mkdtempSync(join(tmpdir(), "ctxd-peer-cmd-"));
  scratch.push(base);
  const configPath = join(base, "config.toml");
  const dataDir = join(base, "data");
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(runInit({ configPath, dataDir, name: "node-a" })).toBe(0);

  const config = parse(readFileSync(configPath, "utf8")) as Record<string, Record<string, unknown>>;
  config.mcp = { listen: "127.0.0.1:0" };
  config.sync = { listen: "127.0.0.1:0" };
  config.backup = { age_recipient: "age1madeuprecipient" };
  config.features = { ...config.features, sealed_pools: true, "sealed_pools.key_transfer": true };
  writeFileSync(configPath, stringify(config));

  const db = openDatabase(join(dataDir, "ctxd.db"));
  db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES ('peer-1', 'node-b', 'http://127.0.0.1:1', 'home', 'h', ?, '2026-01-01T00:00:00Z')").run(TOKEN);
  db.close();

  const keychainDir = join(base, "keychain");
  // A plain file where the keychain's folder belongs makes every write fail.
  if (keychain === "refuses") writeFileSync(keychainDir, "");

  // A stand-in for `age`, so `ctxd backup` needs nothing installed.
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "age"), '#!/bin/sh\ncp "$5" "$4"\n');
  chmodSync(join(bin, "age"), 0o755);

  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    TMPDIR: process.env.TMPDIR,
    HOME: join(base, "home"),
    CTXD_TEST_KEYCHAIN_DIR: keychainDir,
  };
  const nodeArgs = (args: string[]) => ["--import", TSX_LOADER, "--import", KEYCHAIN_PRELOAD, CLI, ...args, "--config", configPath, "--data-dir", dataDir];

  const stored = (): string | null => {
    const check = openDatabase(join(dataDir, "ctxd.db"));
    try {
      return (check.prepare("SELECT outgoing_token FROM peers WHERE name = 'node-b'").get() as { outgoing_token: string | null }).outgoing_token;
    } finally {
      check.close();
    }
  };
  const keychainValues = (): string[] => readdirSync(keychainDir).map((file) => readFileSync(join(keychainDir, file), "utf8"));
  return { env, nodeArgs, stored, keychainValues };
}

type Fixture = ReturnType<typeof fixture>;

/** Starts `ctxd server`, waits until it listens, stops it and returns everything it printed. */
async function runServer(f: Fixture): Promise<string> {
  const proc = spawn(process.execPath, f.nodeArgs(["server"]), { env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`ctxd server did not start: ${output}`)), 60_000);
      const read = (chunk: Buffer): void => {
        output += chunk.toString();
        if (output.includes("ctxd server listening on")) {
          clearTimeout(timer);
          resolve();
        }
      };
      proc.stdout.on("data", read);
      proc.stderr.on("data", read);
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`ctxd server exited with ${code}: ${output}`));
      });
    });
  } finally {
    await stopProcess(proc);
  }
  return output;
}

function runCommand(f: Fixture, args: string[], status: number): string {
  const result = spawnSync(process.execPath, f.nodeArgs(args), { env: f.env, encoding: "utf8", timeout: 60_000 });
  const output = `${result.stdout}${result.stderr}`;
  expect(result.status, output).toBe(status);
  return output;
}

const commands: { command: string; run: (f: Fixture) => string | Promise<string> }[] = [
  { command: "server", run: runServer },
  // Exit 1: nothing listens at the made-up peer, so the pull after the migration fails.
  { command: "sync", run: (f) => runCommand(f, ["sync"], 1) },
  { command: "node", run: (f) => runCommand(f, ["node", "identity"], 0) },
  // Exit 1: with no pool or node named, the command stops at its usage line, after the startup step.
  { command: "pool enroll", run: (f) => runCommand(f, ["pool", "enroll"], 1) },
  { command: "backup", run: (f) => runCommand(f, ["backup"], 0) },
];

describe.each(commands)("ctxd $command startup (RP-AC-14)", ({ run }) => {
  it("moves a raw outgoing token into the keychain and prints no token (RP-AC-14)", async () => {
    const f = fixture("works");
    expect(f.stored()).toBe(TOKEN);
    const output = await run(f);
    expect(f.stored()).toMatch(/^keychain:peer-outgoing\/peer-1\//);
    expect(f.keychainValues()).toEqual([TOKEN]);
    expect(output).not.toContain(TOKEN);
  }, 90_000);

  it("clears the token and names the peer, not the token, when the keychain refuses it (RP-AC-14)", async () => {
    const f = fixture("refuses");
    const output = await run(f);
    expect(f.stored()).toBeNull();
    expect(output).toMatch(/peer\(s\) node-b into the keychain/);
    expect(output).not.toContain(TOKEN);
  }, 90_000);
});
