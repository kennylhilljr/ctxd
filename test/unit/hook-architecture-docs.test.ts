import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOOK_BUSY_TIMEOUT_MS } from "../../src/cli/hook.js";

/**
 * Issue 219: the docs said `ctxd hook` called the server's internal API, but it opens the store
 * directly. The current Spec, Hooks LLD, MCP server LLD and test plan must describe what the code
 * does, and keep the change marked as awaiting the owner's Gate 2 decision.
 */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const map = read("docs/README.md");

function latest(pattern: RegExp): string {
  const m = pattern.exec(map);
  expect(m, String(pattern)).not.toBeNull();
  return read(`docs/${m![1]}`);
}

const spec = latest(/\[Spec v\d+\]\((spec\/SPEC-v\d+\.md)\)/);
const hooks = latest(/\[Hooks v\d+\]\((lld\/LLD-hooks-v\d+\.md)\)/);
const server = latest(/\[MCP server v\d+\]\((lld\/LLD-mcp-server-v\d+\.md)\)/);
const plan = latest(/\[Test plan v\d+\]\((test\/test-plan-v\d+\.md)\)/);

/** Text of one `### n` section, up to the next heading of that level or higher. */
function section(doc: string, heading: string): string {
  const start = doc.indexOf(heading);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(start + heading.length);
  const next = rest.search(/^#{2,3} /m);
  return next < 0 ? rest : rest.slice(0, next);
}

describe("hook architecture docs match the code (issue 219, HK-AC-3)", () => {
  it("the Spec and Hooks LLD say hooks open the store directly, pending the owner's Gate 2 decision", () => {
    expect(section(spec, "## 1. Architecture")).toContain("never contacts `ctxd server`");
    expect(spec).not.toContain("It calls the local server's internal API");
    expect(spec).not.toMatch(/hooks and the admin CLI use an internal API/);
    expect(spec).not.toMatch(/tokens used by hooks/);
    expect(spec).not.toMatch(/bypass makes zero server calls|exit codes and server calls/);
    const hooksRow = spec.split("\n").find((l) => l.startsWith("| [Hooks and agent lifecycle]"));
    expect(hooksRow).toBeDefined();
    expect(hooksRow).not.toMatch(/\b8\.3\b/);
    for (const doc of [spec, hooks, server]) expect(doc).toMatch(/pending the owner's approval at Gate 2/);
  });

  it("Hooks LLD 9.1 names the busy timeout the code uses and drops the hook token file", () => {
    const contract = section(hooks, "### 9.1 Hook CLI contract");
    expect(contract).toContain(`at most ${HOOK_BUSY_TIMEOUT_MS} ms`);
    expect(contract).toContain("HOOK_BUSY_TIMEOUT_MS");
    expect(contract).toContain("never contacts `ctxd server`");
    expect(contract).not.toContain("tokens/<client>.token");
    expect(contract).not.toMatch(/If the server is unreachable/);
    expect(section(spec, "## 1. Architecture")).toContain(`at most ${HOOK_BUSY_TIMEOUT_MS} ms`);
  });

  it("no current Hooks LLD section relies on server calls, and the MCP server LLD no longer serves hooks", () => {
    expect(hooks).not.toMatch(/no server call|contacting the server|resulting server calls|in-process fake/);
    expect(server).not.toMatch(/\(internal API\) \|/);
    expect(section(server, "### 8.3 Internal API")).toContain("The hook CLI does not use them");
    expect(server).not.toContain("The hook CLI runs steps 1 to 4");
  });

  it("the test plan maps HK-AC-3 to the store-lock regression and no longer calls it drift", () => {
    const row = plan.split("\n").find((l) => l.startsWith("| HK-AC-3 |"));
    expect(row).toBeDefined();
    expect(row).toContain("another process holds the store's write lock");
    expect(row).toContain("waits busyTimeoutMs");
    expect(row).not.toMatch(/drift/i);
  });
});
