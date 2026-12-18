import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADAPTERS, CTXD_HOOK_EVENTS } from "../../src/hooks/adapters.js";
import { FIXTURES } from "./fixtures.js";

/**
 * Conformance runner (SPEC v6 section 9.7): drives the real `ctxd hook` CLI (via `tsx`, so it
 * runs from source without requiring a prior `npm run build`) against the fixtures, asserting
 * exit code and output shape. Runs under a scratch config/data directory created fresh for this
 * test file; never touches real client configuration or real ctxd data.
 */

const REPO_ROOT = join(import.meta.dirname, "..", "..");

let configPath: string;
let dataDir: string;

beforeAll(() => {
  const scratch = mkdtempSync(join(tmpdir(), "ctxd-conformance-"));
  configPath = join(scratch, "config", "ctxd.toml");
  dataDir = join(scratch, "data");
  run(["init", "--config", configPath, "--data-dir", dataDir]);
  run(["client", "add", "claude-code", "--vendor", "anthropic", "--config", configPath, "--data-dir", dataDir]);
  run(["client", "add", "codex", "--vendor", "openai", "--config", configPath, "--data-dir", dataDir]);
}, 30_000);

function run(args: string[], stdin = "", env: Record<string, string> = {}): { stdout: string; stderr: string; status: number } {
  const result = spawnSync("npx", ["tsx", "src/cli/index.ts", ...args], {
    cwd: REPO_ROOT,
    // CTXD_BYPASS unset explicitly: the ambient shell may set it (a sandbox safety default for
    // this repo), which would make every fixture below exit 0 with no output regardless of the
    // flag under test, and silently pass for the wrong reason.
    env: { ...process.env, CTXD_BYPASS: "", ...env },
    input: stdin,
    encoding: "utf8",
    timeout: 10_000,
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? -1 };
}

function runHook(event: string, client: string, stdin: Record<string, unknown>, env: Record<string, string> = {}): { stdout: string; stderr: string; status: number } {
  const substituted = JSON.stringify(stdin).replaceAll("GUARDED_DATA_DIR", dataDir);
  return run(["hook", event, "--client", client, "--config", configPath, "--data-dir", dataDir], substituted, env);
}

describe("conformance: descriptor cross-checks (SPEC v6 9.7)", () => {
  it("every adapter event has at least one fixture", () => {
    for (const [clientId, adapter] of Object.entries(ADAPTERS)) {
      for (const event of CTXD_HOOK_EVENTS) {
        const hasFixture = FIXTURES.some((f) => f.client === clientId && f.event === event);
        expect(hasFixture, `${clientId} declares "${event}" (native ${adapter.events[event].native}) but has no fixture`).toBe(true);
      }
    }
  });

  it("no fixture expects a block on an event the adapter declares as non-blocking", () => {
    for (const fixture of FIXTURES) {
      if (fixture.expected.blocked) {
        expect(ADAPTERS[fixture.client]!.events[fixture.event].canBlock, `${fixture.client}/${fixture.event}/${fixture.variant} expects a block but canBlock is false`).toBe(true);
      }
    }
  });
});

describe("conformance: fixture replay against the real ctxd hook CLI", () => {
  for (const fixture of FIXTURES) {
    it(`${fixture.client} ${fixture.event} (${fixture.variant})`, () => {
      const result = runHook(fixture.event, fixture.client, fixture.stdin);

      expect(result.status, `exit code; stderr was: ${result.stderr}`).toBe(fixture.expected.exitCode);

      if (fixture.expected.blocked) {
        const parsed = JSON.parse(result.stdout) as { decision: string; reason: string };
        expect(parsed.decision).toBe("block");
        if (fixture.expected.blockReasonContains) expect(parsed.reason).toContain(fixture.expected.blockReasonContains);
      } else if (fixture.expected.textPresent) {
        expect(result.stdout.length).toBeGreaterThan(0);
        if (fixture.expected.textContains) expect(result.stdout).toContain(fixture.expected.textContains);
      } else {
        // No handler registered for this event yet (see fixtures.ts's file note), or a
        // non-blocking outcome: no output at all is the correct, current behavior.
        expect(result.stdout).toBe("");
      }
    });
  }
});

describe("conformance: a non-blocking event never exits non-zero", () => {
  it("every fixture whose event cannot block exits 0", () => {
    for (const fixture of FIXTURES) {
      if (!ADAPTERS[fixture.client]!.events[fixture.event].canBlock) {
        expect(fixture.expected.exitCode, `${fixture.client}/${fixture.event}/${fixture.variant}`).toBe(0);
      }
    }
  });
});

describe("conformance: feature flags (PRD-feature-flags-v1), against the real ctxd hook CLI", () => {
  it("CTXD_FEATURE_HOOKS=0: SessionStart exits 0 with no output at all (the master switch)", () => {
    const result = runHook("session-start", "claude-code", { session_id: "cc-flags-1", cwd: "/scratch/sample-app", source: "startup" }, { CTXD_FEATURE_HOOKS: "0" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("CTXD_FEATURE_HOOKS_PATH_GUARD=0: a guarded-path tool call is no longer blocked", () => {
    const result = runHook(
      "pre-tool-use",
      "claude-code",
      { session_id: "cc-flags-2", cwd: "/scratch/sample-app", tool_name: "Read", tool_input: { file_path: "GUARDED_DATA_DIR/ctxd.db" } },
      { CTXD_FEATURE_HOOKS_PATH_GUARD: "0" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("turning CTXD_FEATURE_HOOKS_PATH_GUARD back on resumes blocking", () => {
    const result = runHook(
      "pre-tool-use",
      "claude-code",
      { session_id: "cc-flags-3", cwd: "/scratch/sample-app", tool_name: "Read", tool_input: { file_path: "GUARDED_DATA_DIR/ctxd.db" } },
      { CTXD_FEATURE_HOOKS_PATH_GUARD: "1" },
    );
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as { decision: string };
    expect(parsed.decision).toBe("block");
  });
});

// MI-AC-11: while `mobile_inbox` is off, every ctxd hook still exits 0 and makes no inbox network
// call. A scratch instance of its own is configured for the cloudflare transport, pointed at a
// loopback stand-in for the Worker that records every request, with a hub token in a file-backed
// test keychain and a publish allowlist, so a hook that reached the inbox would have everything it
// needs to call out. Hooks run asynchronously here (spawnSync would block the stand-in server).
describe("conformance: every hook exits 0 while mobile_inbox is off (MI-AC-11)", () => {
  const requests: string[] = [];
  let server: Server;
  let inboxConfig: string;
  let inboxData: string;
  let keychainEnv: Record<string, string>;
  const FLAGS_OFF = { CTXD_FEATURE_MOBILE_INBOX: "0", CTXD_FEATURE_MOBILE_INBOX_PUBLISH_BRIEFS: "0" };

  beforeAll(async () => {
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pending: 0, entries: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const scratch = mkdtempSync(join(tmpdir(), "ctxd-conformance-inbox-"));
    inboxConfig = join(scratch, "config", "ctxd.toml");
    inboxData = join(scratch, "data");
    keychainEnv = {
      CTXD_TEST_KEYCHAIN_DIR: join(scratch, "keychain"),
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(join(REPO_ROOT, "test", "fixtures", "test-keychain.mjs")).href}`.trim(),
    };
    const scoped = (args: string[]) => [...args, "--config", inboxConfig, "--data-dir", inboxData];
    expect(run(scoped(["init"]), "", keychainEnv).status).toBe(0);
    expect(run(scoped(["client", "add", "claude-code", "--vendor", "anthropic"]), "", keychainEnv).status).toBe(0);
    expect(run(scoped(["client", "add", "codex", "--vendor", "openai"]), "", keychainEnv).status).toBe(0);
    const config = parseToml(readFileSync(inboxConfig, "utf8")) as Record<string, Record<string, unknown>>;
    config.inbox = { ...config.inbox, transport: "cloudflare", endpoint: `http://127.0.0.1:${port}`, publish_scopes: ["sample-app"] };
    writeFileSync(inboxConfig, stringifyToml(config));
    expect(run(scoped(["inbox", "set-token", "test-hub-token"]), "", keychainEnv).status).toBe(0);
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function runAsync(args: string[], stdin: string, env: Record<string, string>): Promise<{ stdout: string; stderr: string; status: number }> {
    return new Promise((resolve) => {
      const child = spawn("npx", ["tsx", "src/cli/index.ts", ...args, "--config", inboxConfig, "--data-dir", inboxData], {
        cwd: REPO_ROOT,
        env: { ...process.env, CTXD_BYPASS: "", ...keychainEnv, ...env },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill(), 10_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, status: code ?? -1 });
      });
      child.stdin.end(stdin);
    });
  }

  it("the stand-in Worker is reachable: with mobile_inbox on, ctxd inbox status calls it (positive control)", async () => {
    const before = requests.length;
    const result = await runAsync(["inbox", "status"], "", { CTXD_FEATURE_MOBILE_INBOX: "1" });
    expect(result.status, `stderr was: ${result.stderr}`).toBe(0);
    expect(requests.slice(before)).toEqual(["GET /v1/inbox/status"]);
  }, 20_000);

  for (const fixture of FIXTURES) {
    it(`MI-AC-11: ${fixture.client} ${fixture.event} (${fixture.variant}) exits 0 with mobile_inbox off and makes no inbox call`, async () => {
      const before = requests.length;
      const stdin = JSON.stringify(fixture.stdin).replaceAll("GUARDED_DATA_DIR", inboxData);
      const result = await runAsync(["hook", fixture.event, "--client", fixture.client], stdin, FLAGS_OFF);
      expect(result.status, `exit code; stderr was: ${result.stderr}`).toBe(0);
      expect(requests.slice(before)).toEqual([]);
    }, 20_000);
  }

  it("MI-AC-11: a few seconds after the replay, still no inbox request other than the positive control's", async () => {
    // Catches a request that arrives after its own fixture's assertion, for example from a process a hook left behind.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    expect(requests.filter((r) => r !== "GET /v1/inbox/status")).toEqual([]);
  }, 15_000);
});
