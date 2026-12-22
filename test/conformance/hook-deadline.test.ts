import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/hooks/adapters.js";

/**
 * HK-6, HK-AC-3: a Codex hook finishes within its 1 s cap even when its stdin never ends or `git`
 * hangs, through the real `ctxd hook` CLI. Timed by test/fixtures/hook-timing.mjs from the moment
 * the hook starts reading its input until the process exits, so tsx startup does not count.
 */

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const TSX = join(REPO_ROOT, "node_modules", ".bin", "tsx");
const CLI = join(REPO_ROOT, "src", "cli", "index.ts");
const HOOK_TIMING = pathToFileURL(join(REPO_ROOT, "test", "fixtures", "hook-timing.mjs")).href;
const CAP_MS = ADAPTERS.codex!.limits.hookBudgetMs!;

let configPath: string;
let dataDir: string;

beforeAll(() => {
  const scratch = mkdtempSync(join(tmpdir(), "ctxd-hook-deadline-"));
  configPath = join(scratch, "config", "ctxd.toml");
  dataDir = join(scratch, "data");
  for (const args of [["init"], ["client", "add", "codex", "--vendor", "openai"]]) {
    const r = spawnSync(TSX, [CLI, ...args, "--config", configPath, "--data-dir", dataDir], {
      cwd: REPO_ROOT,
      env: { ...process.env, CTXD_BYPASS: "" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(r.status, r.stderr).toBe(0);
  }
}, 60_000);

/** A directory holding an executable `git` that ignores SIGTERM and sleeps 5 s (`exec`, so `sleep` is the process the timeout's SIGKILL reaches). */
function slowGitDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-slow-git-"));
  const git = join(dir, "git");
  writeFileSync(git, "#!/bin/sh\ntrap '' TERM\nexec sleep 5\n");
  chmodSync(git, 0o755);
  return dir;
}

function spawnHook(event: string, opts: { stdin?: string; stall?: boolean; env?: Record<string, string> }): Promise<{ status: number; stderr: string; workMs: number }> {
  const timingFile = join(mkdtempSync(join(tmpdir(), "ctxd-hook-timing-")), "ms");
  const env = {
    ...process.env,
    CTXD_BYPASS: "",
    CTXD_TEST_HOOK_TIMING: timingFile,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${HOOK_TIMING}`.trim(),
    ...opts.env,
  };
  return new Promise((resolve) => {
    const proc = spawn(TSX, [CLI, "hook", event, "--client", "codex", "--config", configPath, "--data-dir", dataDir], { cwd: REPO_ROOT, env });
    let stderr = "";
    proc.stdout.resume();
    proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => proc.kill("SIGKILL"), 20_000);
    proc.on("close", (code) => {
      clearTimeout(timer);
      const workMs = existsSync(timingFile) ? Number(readFileSync(timingFile, "utf8")) : -1;
      resolve({ status: code ?? -1, stderr, workMs });
    });
    if (!opts.stall) proc.stdin.end(opts.stdin ?? "");
  });
}

function expectWithinCap(r: { status: number; stderr: string; workMs: number }): void {
  expect(r.status, `stderr: ${r.stderr}`).toBe(0);
  expect(r.workMs, "the hook never read its input").toBeGreaterThanOrEqual(0);
  expect(r.workMs, `ran ${r.workMs}ms`).toBeLessThanOrEqual(CAP_MS);
}

describe("HK-6, HK-AC-3: a Codex hook exits 0 within its 1 s cap", () => {
  for (const event of ["session-start", "stop"]) {
    it(`codex ${event} with a stdin that never ends`, async () => {
      expectWithinCap(await spawnHook(event, { stall: true }));
    }, 30_000);
  }

  it("codex stop with a git that hangs", async () => {
    const stdin = JSON.stringify({ session_id: "slow-git", cwd: mkdtempSync(join(tmpdir(), "ctxd-slow-git-cwd-")) });
    expectWithinCap(await spawnHook("stop", { stdin, env: { PATH: `${slowGitDir()}:${process.env.PATH}` } }));
  }, 30_000);

  it("codex session-start with a git that hangs", async () => {
    const stdin = JSON.stringify({ session_id: "slow-git-start", source: "startup", cwd: mkdtempSync(join(tmpdir(), "ctxd-slow-git-cwd-")) });
    expectWithinCap(await spawnHook("session-start", { stdin, env: { PATH: `${slowGitDir()}:${process.env.PATH}` } }));
  }, 30_000);
});
