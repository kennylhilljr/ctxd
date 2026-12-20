import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run, runSetToken, type TokenInput } from "../../src/cli/inbox.js";
import { KeychainValueError, securityInvocation, type KeychainOptions } from "../../src/access/keychain.js";

/**
 * MI-AC-12 (#191): `ctxd inbox set-token` takes the hub token on stdin, so it never appears in the
 * process arguments or shell history, and no output ever echoes it.
 */

// Invented, obviously fake; built by concatenation so it is not a literal secret in the source.
const TOKEN = ["fake", "hub", "token", "191"].join("-");

function fakeKeychain(fail?: Error): { opts: KeychainOptions; stored: Map<string, string>; calls: (readonly string[])[] } {
  const stored = new Map<string, string>();
  const calls: (readonly string[])[] = [];
  const opts: KeychainOptions = {
    exec: (args, secret) => {
      calls.push(args);
      const key = `${args[args.indexOf("-s") + 1]}/${args[args.indexOf("-a") + 1]}`;
      if (args[0] === "add-generic-password") {
        if (fail) throw fail;
        stored.set(key, secret ?? "");
        return "";
      }
      return `${stored.get(key) ?? ""}\n`;
    },
  };
  return { opts, stored, calls };
}

function pipe(text: string): TokenInput {
  return { isTTY: false, read: async () => text };
}

function captureOutput(): { text: () => string } {
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  return { text: () => out.join("\n") };
}

afterEach(() => vi.restoreAllMocks());

describe("MI-AC-12 ctxd inbox set-token reads the hub token from stdin (#191)", () => {
  it.each([
    ["no final newline", TOKEN],
    ["a final LF", `${TOKEN}\n`],
    ["a final CRLF", `${TOKEN}\r\n`],
  ])("stores a token piped with %s, under ctxd / mobile-inbox/hub-token", async (_label, piped) => {
    const out = captureOutput();
    const kc = fakeKeychain();
    expect(await runSetToken([], pipe(piped), kc.opts)).toBe(0);
    expect(kc.stored.get("ctxd/mobile-inbox/hub-token")).toBe(TOKEN);
    for (const args of kc.calls) expect(args.join(" ")).not.toContain(TOKEN);
    expect(out.text()).toContain("stored in the Keychain");
    expect(out.text()).not.toContain(TOKEN);
  });

  it.each([["empty", ""], ["a lone newline", "\n"], ["whitespace only", "  \t \n"]])("rejects %s input and stores nothing", async (_label, piped) => {
    captureOutput();
    const kc = fakeKeychain();
    expect(await runSetToken([], pipe(piped), kc.opts)).toBe(1);
    expect(kc.stored.size).toBe(0);
  });

  it("rejects a token with an embedded control character without echoing it", async () => {
    const out = captureOutput();
    const kc = fakeKeychain();
    expect(await runSetToken([], pipe(`${TOKEN}\n\n`), kc.opts)).toBe(1);
    expect(kc.stored.size).toBe(0);
    expect(out.text()).toContain("control characters");
    expect(out.text()).not.toContain(TOKEN);
  });

  it("refuses a terminal on stdin rather than prompting with echo, and never reads it", async () => {
    const out = captureOutput();
    const kc = fakeKeychain();
    const read = vi.fn(async () => TOKEN);
    expect(await runSetToken([], { isTTY: true, read }, kc.opts)).toBe(1);
    expect(read).not.toHaveBeenCalled();
    expect(kc.stored.size).toBe(0);
    expect(out.text()).toContain("set-token < token-file");
  });

  it("reports a stdin read failure without the error's text", async () => {
    const out = captureOutput();
    const kc = fakeKeychain();
    const input: TokenInput = { isTTY: false, read: async () => Promise.reject(new Error(`boom ${TOKEN}`)) };
    expect(await runSetToken([], input, kc.opts)).toBe(1);
    expect(out.text()).toContain("could not read the hub token");
    expect(out.text()).not.toContain(TOKEN);
  });

  it("reports a Keychain failure without the error's text and prints no success", async () => {
    const out = captureOutput();
    const kc = fakeKeychain(new Error(`security failed: -w ${TOKEN}`));
    expect(await runSetToken([], pipe(TOKEN), kc.opts)).toBe(1);
    expect(out.text()).toContain("could not store the hub token");
    expect(out.text()).not.toContain("stored in the Keychain.");
    expect(out.text()).not.toContain(TOKEN);
  });

  it("reports a KeychainValueError without its message either", async () => {
    const out = captureOutput();
    const kc = fakeKeychain(new KeychainValueError(`bad value ${TOKEN}`));
    expect(await runSetToken([], pipe(TOKEN), kc.opts)).toBe(1);
    expect(out.text()).toContain("could not store the hub token");
    expect(out.text()).not.toContain(TOKEN);
  });

  it("refuses a token too long for the Keychain command line without echoing it", async () => {
    const out = captureOutput();
    const long = TOKEN.repeat(400);
    // The real security(1) path, minus the process: securityInvocation applies the length bound.
    const opts: KeychainOptions = { exec: (args, secret) => (secret === undefined ? "" : (securityInvocation(args, secret), "")) };
    expect(await runSetToken([], pipe(long), opts)).toBe(1);
    expect(out.text()).toContain("could not store the hub token");
    expect(out.text()).not.toContain(TOKEN);
  });

  it("still accepts a positional token, warns about argv exposure, and ignores stdin", async () => {
    const out = captureOutput();
    const kc = fakeKeychain();
    const read = vi.fn(async () => "other-token");
    expect(await runSetToken([TOKEN], { isTTY: false, read }, kc.opts)).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(kc.stored.get("ctxd/mobile-inbox/hub-token")).toBe(TOKEN);
    expect(out.text()).toMatch(/warning: .*process list and shell history/);
    expect(out.text()).not.toContain(TOKEN);
  });

  it("does not echo a positional token that looks like an option", async () => {
    const out = captureOutput();
    expect(await run(["set-token", `--${TOKEN}`])).toBe(1);
    expect(out.text()).toContain("Usage: ctxd inbox set-token");
    expect(out.text()).not.toContain(TOKEN);
  });

  it("rejects more than one positional argument", async () => {
    captureOutput();
    const kc = fakeKeychain();
    expect(await runSetToken([TOKEN, "extra"], pipe(""), kc.opts)).toBe(1);
    expect(kc.stored.size).toBe(0);
  });

  it("through the real CLI: the token goes in on stdin, never argv, and reaches the Keychain", () => {
    const repo = resolve(__dirname, "..", "..");
    const dir = mkdtempSync(join(tmpdir(), "ctxd-set-token-"));
    try {
      const keychainDir = join(dir, "keychain");
      writeFileSync(join(dir, "config.toml"), '[node]\nname = "n"\nrole = "home"\n');
      const args = ["tsx", "src/cli/index.ts", "inbox", "set-token", "--config", join(dir, "config.toml"), "--data-dir", join(dir, "data")];
      const result = spawnSync("npx", args, {
        cwd: repo,
        input: `${TOKEN}\n`,
        encoding: "utf8",
        env: {
          ...process.env,
          CTXD_TEST_KEYCHAIN_DIR: keychainDir,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(join(repo, "test", "fixtures", "test-keychain.mjs")).href}`.trim(),
        },
      });
      expect(args.join(" ")).not.toContain(TOKEN);
      expect(result.stderr + result.stdout).not.toContain(TOKEN);
      expect(result.status, result.stderr).toBe(0);
      const file = createHash("sha256").update("ctxd\0mobile-inbox/hub-token").digest("hex");
      expect(readFileSync(join(keychainDir, file), "utf8")).toBe(TOKEN);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
