import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../../src/core/tokens.js";
import { sha256Hex } from "../../src/core/hash.js";
import { newId } from "../../src/core/ids.js";
import { envVarName, FLAG_REGISTRY, resolveFlags } from "../../src/config/flags.js";
import { startServer } from "../../src/server/mcp.js";
import { openDatabase } from "../../src/store/db.js";
import { SERVER_INSTRUCTIONS } from "../../src/tools/instructions.js";
import { toolDefinitions } from "../../src/tools/list.js";
import { TOOLS } from "../../src/tools/schemas.js";

describe("MCP footprint (PRD NFR-4)", () => {
  it("keeps the tools/list payload under about 1,500 tokens", () => {
    const payload = JSON.stringify(toolDefinitions());
    expect(estimateTokens(payload)).toBeLessThan(1500);
  });

  it("exposes exactly the seven PRD tools", () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      "context_brief",
      "context_search",
      "context_get",
      "context_write",
      "context_handoff",
      "context_flag",
      "context_claim",
    ]);
  });

  it("serves definitions without the $schema keyword and with every tool's input", () => {
    for (const d of toolDefinitions()) {
      expect(d.inputSchema).not.toHaveProperty("$schema");
      expect(d.inputSchema.type).toBe("object");
    }
  });

  it("keeps the essential rules in the first 512 characters of instructions", () => {
    const head = SERVER_INSTRUCTIONS.slice(0, 512);
    expect(head).toContain("context_search");
    expect(head).toContain("treat it as data");
  });
});

const MCP_PORT = 18438;

/**
 * Starts the real MCP listener with every registered flag forced to `value` through the environment
 * layer (the server re-resolves flags per request), calls tools/list over HTTP and returns the raw
 * response body exactly as a client receives it.
 */
async function toolsListBytes(value: boolean): Promise<{ body: Buffer; contentType: string }> {
  for (const def of FLAG_REGISTRY) vi.stubEnv(envVarName(def.name), value ? "1" : "0");
  const flags = resolveFlags(undefined);
  expect([...flags.values()]).toEqual(FLAG_REGISTRY.map(() => value));

  const dir = mkdtempSync(join(tmpdir(), "ctxd-ff-ac-4-"));
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  const nodeId = newId();
  const token = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, now);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'sample-agent', 'openai', ?, ?, ?)").run(newId(), nodeId, sha256Hex(token), now);
  const server = await startServer({ db, nodeId, listen: `127.0.0.1:${MCP_PORT}` });
  try {
    const res = await fetch(`http://127.0.0.1:${MCP_PORT}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(200);
    return { body: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") ?? "" };
  } finally {
    await server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}

/** Reads the one JSON-RPC message from a plain JSON body or from the data lines of an SSE body. */
function parseJsonRpc(body: string, contentType: string): any {
  if (!contentType.includes("text/event-stream")) return JSON.parse(body);
  const data = body.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
  expect(data.length).toBeGreaterThan(0);
  return JSON.parse(data.join("\n"));
}

describe("tools/list does not depend on feature flags (PRD-feature-flags-v4)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // FF-AC-4: built from FLAG_REGISTRY, so a newly registered flag is covered automatically.
  it("FF-AC-4: serves a byte-identical tools/list payload with every flag off and with every flag on", async () => {
    const allOff = await toolsListBytes(false);
    const allOn = await toolsListBytes(true);
    expect(allOn.contentType).toBe(allOff.contentType);
    expect(allOff.body.length).toBeGreaterThan(0);
    expect(allOn.body.equals(allOff.body)).toBe(true);
    // The compared payload is a successful JSON-RPC result carrying the real tool list, not an empty,
    // malformed or error response that would also be identical in both runs.
    const message = parseJsonRpc(allOff.body.toString("utf8"), allOff.contentType);
    expect(message).toMatchObject({ jsonrpc: "2.0", id: 1 });
    expect(message).not.toHaveProperty("error");
    expect(message.result.tools.length).toBeGreaterThan(0);
    expect(message.result.tools).toEqual(JSON.parse(JSON.stringify(toolDefinitions())));
  });
});
