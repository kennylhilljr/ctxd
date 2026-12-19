import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Compiles native/ctxd-keyhelper/main.swift and runs only the paths that fail before any Keychain
 * call (issue 143; PA-AC-13). No test here passes a valid pool id together with a valid key, so the
 * real Keychain is never touched. Skipped where swiftc is not installed; CI runs on macOS, which has it.
 */

const source = join(import.meta.dirname, "..", "..", "native", "ctxd-keyhelper", "main.swift");
const hasSwiftc = process.platform === "darwin" && spawnSync("swiftc", ["--version"], { stdio: "ignore" }).status === 0;
let dir = "";
let binary = "";

const run = (args: string[], input = "") => spawnSync(binary, args, { input, encoding: "utf8", timeout: 10_000 });

describe.skipIf(!hasSwiftc)("ctxd-keyhelper compiles and rejects bad input before the Keychain (issue 143)", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ctxd-keyhelper-"));
    binary = join(dir, "ctxd-keyhelper");
    const build = spawnSync("swiftc", ["-o", binary, source], { encoding: "utf8", timeout: 170_000 });
    if (build.status !== 0) throw new Error(`swiftc failed:\n${build.stderr}`);
  }, 180_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("prints usage, naming store, for the wrong argument count", () => {
    const result = run(["store"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("create|get|remove|store");
  });

  // PA-AC-13: the pool id check runs before any Keychain call; the key input is empty on purpose.
  it("rejects an invalid pool id before reading the key (PA-AC-13)", () => {
    for (const id of ["pool-dev.other", "../pool-dev", "pool/dev"]) {
      const result = run(["store", id]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("invalid pool id");
    }
  });

  // PA-AC-13: a malformed key is refused before any Keychain call.
  it("store rejects a missing, non-base64 or wrong-length key on stdin (PA-AC-13)", () => {
    for (const input of ["", "not base64!", Buffer.alloc(16).toString("base64")]) {
      const result = run(["store", "pool-scratch-test"], input);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("store expects a base64 32-byte key on stdin");
    }
  });

  it("rejects an unknown action", () => {
    const result = run(["rotate", "pool-scratch-test"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown action");
  });
});
