import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * PA-AC-6: a session's persona resolves from the repository's origin and ctxd's own database, so
 * ctxd leaves nothing in the repository. Real `ctxd` processes run against a temporary repository,
 * with a temporary HOME and the file-backed test keychain.
 */

const ROOT = join(import.meta.dirname, "..", "..");
const CLI = join(ROOT, "src", "cli", "index.ts");
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const KEYCHAIN_PRELOAD = pathToFileURL(join(ROOT, "test", "fixtures", "test-keychain.mjs")).href;

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Every path under the repository with a content hash, `.git` included, so an added or edited file shows. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = relative(root, path);
      if (name === join(".git", "index")) continue; // `git status` itself refreshes it
      if (entry.isDirectory()) {
        out[`${name}/`] = "dir";
        walk(path);
      } else out[name] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(root);
  return out;
}

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ctxd-no-repo-files-")));
  scratch.push(base);
  const home = join(base, "home");
  const repo = join(base, "sample-app");
  const dataDir = join(base, "data");
  const configPath = join(base, "config", "config.toml");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    HOME: home,
    CTXD_TEST_KEYCHAIN_DIR: join(base, "keychain"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test Author",
    GIT_AUTHOR_EMAIL: "author@example.invalid",
    GIT_COMMITTER_NAME: "Test Author",
    GIT_COMMITTER_EMAIL: "author@example.invalid",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  const commit = (file: string, message: string) => {
    writeFileSync(join(repo, file), `${message}\n`);
    git("add", file);
    git("commit", "-q", "-m", message);
  };
  git("init", "-q");
  git("remote", "add", "origin", "git@example.com:example/sample-app.git");
  commit("README.md", "Add readme");

  const ctxd = (args: string[], opts: { cwd?: string; input?: object } = {}): string => {
    const result = spawnSync(process.execPath, ["--import", TSX_LOADER, "--import", KEYCHAIN_PRELOAD, CLI, ...args, "--config", configPath], {
      cwd: opts.cwd ?? repo,
      env,
      encoding: "utf8",
      input: opts.input ? JSON.stringify(opts.input) : "",
      timeout: 60_000,
    });
    expect(result.status, `ctxd ${args.join(" ")}: ${result.stderr}`).toBe(0);
    return result.stdout;
  };

  /** Runs `step` and asserts the repository is byte for byte what it was, and clean for git. */
  const leavesNothing = <T>(label: string, step: () => T): T => {
    const before = snapshot(repo);
    const result = step();
    expect(snapshot(repo), label).toEqual(before);
    // --ignored: a file hidden by an ignore rule would still be a ctxd file in the repository.
    expect(git("status", "--porcelain", "--untracked-files=all", "--ignored"), label).toBe("");
    return result;
  };

  return { repo, dataDir, commit, ctxd, leavesNothing };
}

describe("scope detection leaves nothing in the repository (PA-AC-6)", () => {
  it("init, scope binding and every hook of a session create no file and keep git status clean (PA-AC-6)", () => {
    const f = fixture();
    f.leavesNothing("init", () => f.ctxd(["init", "--data-dir", f.dataDir, "--name", "node-a"]));
    f.leavesNothing("scope add", () => f.ctxd(["scope", "add", "sample-app"]));
    f.leavesNothing("scope bind", () => f.ctxd(["scope", "bind", "sample-app", "--repo", "example.com/example/sample-app"]));
    f.leavesNothing("client add", () => f.ctxd(["client", "add", "claude-code", "--vendor", "anthropic"]));
    f.leavesNothing("pool create", () => f.ctxd(["pool", "create", "pool-dev"]));
    f.leavesNothing("pool grant", () => f.ctxd(["pool", "grant", "pool-dev", "sample-app", "--level", "write"]));
    f.leavesNothing("pool add-member", () => f.ctxd(["pool", "add-member", "pool-dev", "claude-code"]));
    f.leavesNothing("persona issue", () => f.ctxd(["persona", "issue", "claude-code", "pool-dev"]));
    f.leavesNothing("log", () => f.ctxd(["log", "Seeded journal line for the brief", "--significance", "blocker", "--scope", "sample-app"]));

    // The session starts in a subdirectory, so detection has to walk up to the repository root.
    const cwd = join(f.repo, "src");
    mkdirSync(cwd, { recursive: true });
    const hook = (event: string, extra: object = {}): string =>
      f.leavesNothing(event, () => f.ctxd(["hook", event, "--client", "claude-code"], { cwd, input: { session_id: "s1", cwd, ...extra } }));

    const brief = hook("session-start", { source: "startup" });
    // The scope's own content in the brief means both the scope and a persona that may read it resolved.
    expect(brief).toContain("Seeded journal line for the brief");
    expect(brief).not.toContain("not bound to a ctxd scope");

    // The persona resolved, and the record of it sits in the data directory, not the repository.
    const personaDir = join(f.dataDir, "sessions");
    const recorded = readdirSync(personaDir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"));
    expect(recorded.map((text) => JSON.parse(text).assumedPools?.length)).toContain(1);

    hook("user-prompt-submit", { prompt: "What do we know about the readme?" });
    hook("pre-tool-use", { tool_name: "Read", tool_input: { file_path: join(f.repo, "README.md") } });
    // The session's own commit, which post-tool-use journals.
    f.commit("notes.txt", "Add notes");
    hook("post-tool-use", { tool_name: "Bash", tool_input: { command: "git commit -m 'Add notes'" }, tool_response: {} });
    hook("subagent-start");
    hook("pre-compact", { trigger: "manual" });
    hook("stop", { stop_hook_active: false });
    hook("session-end", { reason: "exit" });
  }, 120_000);
});
