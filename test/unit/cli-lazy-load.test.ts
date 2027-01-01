import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { CLI, REPO_ROOT } from "../conformance/processes.js";

/**
 * NFR-3: the CLI loads a command's module only when that command runs, so hooks and the status line
 * do not pay for the server. Runs the real CLI and records every module the process loads.
 */

const RECORD = pathToFileURL(join(REPO_ROOT, "test", "fixtures", "record-modules.mjs")).href;

/** The ctxd source files and packages one `ctxd` run loaded. */
function loaded(args: string[]): string[] {
  const scratch = mkdtempSync(join(tmpdir(), "ctxd-lazy-load-"));
  const log = join(scratch, "modules");
  // `node --import tsx`, not the tsx launcher: one process, so the preload records only the CLI.
  const r = spawnSync(process.execPath, ["--import", RECORD, "--import", "tsx", CLI, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: scratch, CTXD_BYPASS: "", CTXD_TEST_MODULE_LOG: log },
    input: "{}",
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(r.status, r.stderr).toBe(0);
  const urls = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
  expect(urls.some((u) => u.endsWith("/src/cli/index.ts")), "the CLI's own load was not recorded").toBe(true);
  return urls;
}

const matching = (urls: string[], pattern: RegExp): string[] => urls.filter((u) => pattern.test(u));
const SERVER = /\/src\/(server\/|cli\/server\.ts)|\/node_modules\/@modelcontextprotocol\//;

describe("NFR-3: the CLI loads commands only when used", () => {
  it("NFR-3: version loads no command module", () => {
    expect(matching(loaded(["version"]), /\/src\/(?!cli\/index\.ts)/)).toEqual([]);
  }, 30_000);

  it("NFR-3: statusline loads neither the server nor the hook handlers", () => {
    const urls = loaded(["statusline", "--config", join(tmpdir(), "ctxd-no-such-config.toml"), "--data-dir", join(tmpdir(), "ctxd-no-such-data")]);
    expect(matching(urls, /\/src\/cli\/status\.ts$/)).toHaveLength(1);
    expect(matching(urls, SERVER)).toEqual([]);
    expect(matching(urls, /\/src\/hooks\/handlers\.ts$/)).toEqual([]);
  }, 30_000);

  it("NFR-3: a hook loads its handlers and not the server", () => {
    const urls = loaded(["hook", "session-start", "--client", "claude-code", "--config", join(tmpdir(), "ctxd-no-such-config.toml")]);
    expect(matching(urls, /\/src\/hooks\/handlers\.ts$/)).toHaveLength(1);
    expect(matching(urls, SERVER)).toEqual([]);
  }, 30_000);

  it("NFR-3: a run keeps a compile cache under the user's home", () => {
    const home = mkdtempSync(join(tmpdir(), "ctxd-compile-cache-"));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CTXD_BYPASS: "" };
    // Some shells and CI images switch the cache off or point it elsewhere.
    delete env.NODE_DISABLE_COMPILE_CACHE;
    delete env.NODE_COMPILE_CACHE;
    const args = ["statusline", "--config", join(home, "none.toml"), "--data-dir", join(home, "none")];
    const r = spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], { cwd: REPO_ROOT, env, input: "{}", encoding: "utf8", timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    const cache = join(home, ".cache", "ctxd", "compile-cache");
    expect(existsSync(cache), "no compile cache folder").toBe(true);
    expect(readdirSync(cache, { recursive: true }).length).toBeGreaterThan(0);
  }, 30_000);
});
