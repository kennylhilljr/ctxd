import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boundedTimeoutMs, HOOK_EXIT_RESERVE_MS, remainingHookMs, setHookDeadline } from "../../src/hooks/deadline.js";
import { gitChangedFiles, gitHead } from "../../src/hooks/gitFacts.js";

// HK-6, HK-AC-3: git calls in a hook are synchronous, so they bound themselves by the time left
// before the hook's deadline instead of their fixed 2 s timeout.

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const ORIGINAL_PATH = process.env.PATH;

/**
 * A directory holding an executable `git` that ignores SIGTERM and sleeps 5 s, so only the
 * SIGKILL gitFacts sends on timeout stops it. `exec` makes `sleep` the process itself (the ignored
 * TERM carries over), so no grandchild keeps the stdout pipe open.
 */
function slowGitDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-slow-git-"));
  const git = join(dir, "git");
  writeFileSync(git, "#!/bin/sh\ntrap '' TERM\nexec sleep 5\n");
  chmodSync(git, 0o755);
  return dir;
}

afterEach(() => {
  setHookDeadline(undefined);
  process.env.PATH = ORIGINAL_PATH;
});

describe("hook deadline (HK-6)", () => {
  it("with no deadline set, nothing is bounded", () => {
    expect(remainingHookMs()).toBe(Infinity);
    expect(boundedTimeoutMs(2000)).toBe(2000);
  });

  it("bounds a timeout by the time left, less the exit reserve", () => {
    setHookDeadline(Date.now() + 1000);
    const bounded = boundedTimeoutMs(2000);
    expect(bounded).toBeLessThanOrEqual(1000 - HOOK_EXIT_RESERVE_MS);
    expect(bounded).toBeGreaterThan(0);
    expect(boundedTimeoutMs(100)).toBe(100);
  });

  it("is <= 0 once the deadline has passed", () => {
    setHookDeadline(Date.now() - 1);
    expect(boundedTimeoutMs(2000)).toBeLessThanOrEqual(0);
  });

  it("HK-AC-3: a git that hangs is cut off at the deadline, not after 2 s", () => {
    process.env.PATH = `${slowGitDir()}:${ORIGINAL_PATH}`;
    setHookDeadline(Date.now() + 500);
    const started = Date.now();
    expect(gitHead(tmpdir())).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("starts no git process at all once the deadline has passed", () => {
    process.env.PATH = `${slowGitDir()}:${ORIGINAL_PATH}`;
    setHookDeadline(Date.now() - 1);
    const started = Date.now();
    expect(gitHead(tmpdir())).toBeNull();
    expect(gitChangedFiles(tmpdir())).toBeNull();
    expect(Date.now() - started).toBeLessThan(100);
  });

  it("with no deadline set, git still runs normally", () => {
    expect(gitHead(REPO_ROOT)).toMatch(/^[0-9a-f]{40}$/);
  });
});
