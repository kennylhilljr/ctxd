import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bypassedResponseFor, launcherDir, run } from "../../src/cli/mcp.js";

/**
 * #342: SPEC 8.4 step 2. A `ctxd mcp` launcher started in a bypassed directory (`hooks.bypass_patterns`
 * or `CTXD_BYPASS`) serves no tools and exits cleanly. It answers `initialize` and `tools/list` with
 * nothing to offer, never opens the store, reads a token or calls the server, and exits 0 when the
 * client closes stdin.
 */

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A loopback stand-in for `ctxd server` that counts every request it gets. */
async function countingServer(): Promise<{ listen: string; requests: () => number }> {
  let requests = 0;
  const server: Server = createHttpServer((req, res) => {
    requests++;
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { listen: `127.0.0.1:${(server.address() as AddressInfo).port}`, requests: () => requests };
}

/** A config whose bypass pattern matches `<root>/bypassed/**`, and an empty data directory. */
function fixture(listen: string): { root: string; configPath: string; dataDir: string } {
  const root = mkdtempSync(join(tmpdir(), "ctxd-launcher-bypass-"));
  dirs.push(root);
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  mkdirSync(join(root, "bypassed"));
  mkdirSync(join(root, "normal"));
  const configPath = join(root, "config.toml");
  writeFileSync(
    configPath,
    [
      "[node]",
      'name = "node-a"',
      'role = "home"',
      `data_dir = ${JSON.stringify(dataDir)}`,
      "[mcp]",
      `listen = ${JSON.stringify(listen)}`,
      "[hooks]",
      `bypass_patterns = [${JSON.stringify(`${join(root, "bypassed")}/**`)}]`,
      "",
    ].join("\n"),
  );
  return { root, configPath, dataDir };
}

/** Run the launcher with `lines` on stdin, then close it; the exit code and every stdout line. */
async function launch(argv: string[], env: NodeJS.ProcessEnv, cwd: string, lines: string[]): Promise<{ code: number; out: unknown[] }> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let written = "";
  stdout.on("data", (chunk: Buffer) => (written += chunk.toString("utf8")));
  const done = run(argv, { stdin, stdout, env, cwd });
  for (const line of lines) stdin.write(`${line}\n`);
  stdin.end();
  const code = await done;
  await new Promise((resolve) => setImmediate(resolve));
  return { code, out: written.split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown) };
}

const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
const initialized = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
const toolsList = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });

describe("ctxd mcp launcher in a bypassed directory (SPEC 8.4 step 2, #342)", () => {
  it("a directory matching hooks.bypass_patterns serves no tools, calls nothing and exits 0", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await countingServer();
    const f = fixture(server.listen);
    const { code, out } = await launch(["--client", "claude-code", "--config", f.configPath], {}, join(f.root, "bypassed", "sub"), [initialize, initialized, toolsList]);
    expect(code).toBe(0);
    expect(out).toEqual([
      { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "ctxd", version: "0.0.1" } } },
      { jsonrpc: "2.0", id: 2, result: { tools: [] } },
    ]);
    expect(server.requests()).toBe(0);
    expect(existsSync(join(f.dataDir, "ctxd.db"))).toBe(false);
  });

  it("CTXD_BYPASS=1 bypasses any directory", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await countingServer();
    const f = fixture(server.listen);
    const { code, out } = await launch(["--client", "claude-code", "--config", f.configPath], { CTXD_BYPASS: "1" }, join(f.root, "normal"), [toolsList]);
    expect(code).toBe(0);
    expect(out).toEqual([{ jsonrpc: "2.0", id: 2, result: { tools: [] } }]);
    expect(server.requests()).toBe(0);
  });

  it("CTXD_BYPASS=1 works with no config file at all", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const root = mkdtempSync(join(tmpdir(), "ctxd-launcher-bypass-"));
    dirs.push(root);
    const { code, out } = await launch(["--client", "claude-code", "--config", join(root, "missing.toml")], { CTXD_BYPASS: "true" }, root, [toolsList]);
    expect(code).toBe(0);
    expect(out).toEqual([{ jsonrpc: "2.0", id: 2, result: { tools: [] } }]);
  });

  it("CLAUDE_PROJECT_DIR is the session directory when set (step 1)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await countingServer();
    const f = fixture(server.listen);
    const { code, out } = await launch(
      ["--client", "claude-code", "--config", f.configPath],
      { CLAUDE_PROJECT_DIR: join(f.root, "bypassed") },
      join(f.root, "normal"),
      [toolsList],
    );
    expect(code).toBe(0);
    expect(out).toEqual([{ jsonrpc: "2.0", id: 2, result: { tools: [] } }]);
    expect(server.requests()).toBe(0);
  });

  it("control: outside a bypassed directory the launcher goes on to open the store", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await countingServer();
    const f = fixture(server.listen);
    const { code } = await launch(["--client", "claude-code", "--config", f.configPath], {}, join(f.root, "normal"), []);
    expect(code).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toContain("Database not found");
  });

  it("launcherDir prefers CLAUDE_PROJECT_DIR and falls back to the working directory", () => {
    expect(launcherDir({ CLAUDE_PROJECT_DIR: "/work/sample-app" }, "/elsewhere")).toBe("/work/sample-app");
    expect(launcherDir({}, "/elsewhere")).toBe("/elsewhere");
    expect(launcherDir({ CLAUDE_PROJECT_DIR: "" }, "/elsewhere")).toBe("/elsewhere");
  });

  it("answers every request in a line, ignores notifications and rejects other methods", () => {
    expect(bypassedResponseFor(initialized)).toBeNull();
    const unsupported = JSON.stringify({ jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    expect(JSON.parse(bypassedResponseFor(unsupported)!)).toMatchObject({ id: 4, result: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {} } });
    expect(JSON.parse(bypassedResponseFor(JSON.stringify({ jsonrpc: "2.0", id: "p", method: "ping" }))!)).toEqual({ jsonrpc: "2.0", id: "p", result: {} });
    expect(JSON.parse(bypassedResponseFor(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read" } }))!)).toMatchObject({
      id: 3,
      error: { code: -32601 },
    });
    expect(JSON.parse(bypassedResponseFor("not json")!)).toMatchObject({ id: null, error: { code: -32700 } });
    expect(JSON.parse(bypassedResponseFor("[]")!)).toMatchObject({ id: null, error: { code: -32600 } });
    expect(JSON.parse(bypassedResponseFor(`[${toolsList},${initialized},{"id":9}]`)!)).toEqual([
      { jsonrpc: "2.0", id: 2, result: { tools: [] } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
    ]);
  });
});
