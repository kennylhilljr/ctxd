import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CtxdError } from "../../src/core/errors.js";
import { KeyHelperProvider } from "../../src/sealed/key-provider.js";
import { SealedPoolStore } from "../../src/sealed/store.js";

/**
 * KeyHelperProvider against a fake helper script (issue 143; PA-AC-7, PA-AC-13). The key for
 * `store` travels on stdin, never argv, and every helper failure fails closed with NOT_ALLOWED.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeHelper(behaviour: string): { dir: string; helper: string } {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-keyhelper-"));
  dirs.push(dir);
  const helper = join(dir, "helper.sh");
  writeFileSync(helper, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > "${dir}/stdin"\n${behaviour}\n`);
  chmodSync(helper, 0o755);
  return { dir, helper };
}

const argv = (dir: string) => readFileSync(join(dir, "argv"), "utf8").split("\n").filter(Boolean);

function codeOf(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CtxdError);
    return { code: (err as CtxdError).code, message: (err as CtxdError).message };
  }
  throw new Error("expected the call to throw");
}

describe("KeyHelperProvider (issue 143)", () => {
  it("store sends the key on stdin and never in argv", () => {
    const { dir, helper } = fakeHelper("exit 0");
    const key = randomBytes(32);
    new KeyHelperProvider(helper).store("pool-dev", key);
    expect(argv(dir)).toEqual(["store", "pool-dev"]);
    expect(readFileSync(join(dir, "argv"), "utf8")).not.toContain(key.toString("base64"));
    expect(readFileSync(join(dir, "stdin"), "utf8").trim()).toBe(key.toString("base64"));
  });

  it("store passes the W9 rekey staging id through unchanged", () => {
    const { dir, helper } = fakeHelper("exit 0");
    new KeyHelperProvider(helper).store(SealedPoolStore.stagingKeyId("pool-dev"), randomBytes(32));
    expect(argv(dir)).toEqual(["store", "pool-dev.rekey-pending"]);
  });

  it("store fails closed with the helper's stderr on a non-zero exit", () => {
    const { helper } = fakeHelper("echo 'denied by user' >&2\nexit 1");
    const err = codeOf(() => new KeyHelperProvider(helper).store("pool-dev", randomBytes(32)));
    expect(err.code).toBe("NOT_ALLOWED");
    expect(err.message).toContain("denied by user");
  });

  it("store fails closed on a non-zero exit with empty stderr", () => {
    const { helper } = fakeHelper("exit 1");
    const err = codeOf(() => new KeyHelperProvider(helper).store("pool-dev", randomBytes(32)));
    expect(err.code).toBe("NOT_ALLOWED");
    expect(err.message).toContain("Key helper failed");
  });

  it("store rejects a key that is not 32 bytes without running the helper", () => {
    const { dir, helper } = fakeHelper("exit 0");
    const err = codeOf(() => new KeyHelperProvider(helper).store("pool-dev", randomBytes(31)));
    expect(err.code).toBe("VALIDATION");
    expect(existsSync(join(dir, "argv"))).toBe(false);
  });

  it("store fails closed when the helper does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxd-keyhelper-"));
    dirs.push(dir);
    const err = codeOf(() => new KeyHelperProvider(join(dir, "missing")).store("pool-dev", randomBytes(32)));
    expect(err.code).toBe("NOT_ALLOWED");
  });

  it("get reads the key from stdout and does not pipe stdin", () => {
    const key = randomBytes(32);
    const { dir, helper } = fakeHelper(`echo '${key.toString("base64")}'`);
    expect(new KeyHelperProvider(helper).get("pool-dev").equals(key)).toBe(true);
    expect(argv(dir)).toEqual(["get", "pool-dev"]);
    expect(readFileSync(join(dir, "stdin"), "utf8")).toBe("");
  });

  it("remove runs the helper with only the action and pool id", () => {
    const { dir, helper } = fakeHelper("exit 0");
    new KeyHelperProvider(helper).remove("pool-dev");
    expect(argv(dir)).toEqual(["remove", "pool-dev"]);
  });
});
