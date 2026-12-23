import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type Database from "better-sqlite3";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { assertLoopback } from "../security/policy.js";
import { expandHome, loadConfig } from "../config/config.js";
import { isFlagOn, resolveFlags } from "../config/flags.js";
import { applyServerTimeouts, extractBearerToken, HttpBodyError, logInternalError, parseListen, readJsonBody } from "./http.js";
import { toolDefinitions } from "../tools/list.js";
import { TOOLS } from "../tools/schemas.js";
import { coerceInput } from "../tools/coerce.js";
import { TOOL_HANDLERS } from "../tools/handlers.js";
import { SERVER_INSTRUCTIONS } from "../tools/instructions.js";
import { CtxdError, type ErrorEnvelope } from "../core/errors.js";
import { estimateTokens } from "../core/tokens.js";
import { HlcClock } from "../core/hlc.js";
import { nowIso } from "../core/time.js";
import { resolveBearerAuth } from "./auth.js";
import type { RequestContext } from "./context.js";
import type { SealedPoolStore } from "../sealed/store.js";
import type { AccessLevel } from "../core/kinds.js";
import { accessLevel, atLeast } from "../access/level.js";
import { loadAccessSnapshot, loadClient, loadScopeByName } from "../store/snapshot.js";
import { parseRef } from "../model/refs.js";
import { recordAccessDenied } from "../store/rejections.js";

/**
 * MCP Streamable HTTP server on 127.0.0.1 (SPEC v6 sections 1 and 8): authenticates every
 * request, coerces and validates its input, dispatches to tools/handlers.ts, and wraps the
 * result (or a CtxdError) in the SPEC v6 8.5 error envelope. One tool_metrics row per response.
 */

export interface StartServerOptions {
  db: Database.Database;
  nodeId: string;
  /** "host:port"; refused unless loopback (ADR 0003). */
  listen: string;
  /** Reloaded fresh per request for live flag reload (PRD-feature-flags-v1 section 2); omitted means every flag uses its registry default. */
  configPath?: string;
  sealedStore?: SealedPoolStore;
}

export interface RunningServer {
  /** The port actually bound; differs from `listen` when that asked for port 0. */
  port: number;
  close(): Promise<void>;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export async function startServer(opts: StartServerOptions): Promise<RunningServer> {
  assertLoopback(opts.listen);
  const { host, port } = parseListen(opts.listen);
  const clock = new HlcClock(opts.nodeId);

  const httpServer = createHttpServer((req, res) => {
    handleHttpRequest(req, res, opts.db, opts.nodeId, clock, opts.configPath, opts.sealedStore).catch((err) => {
      // Unexpected failure (#72): the detail is logged locally under a request id; the caller gets only the id.
      const requestId = logInternalError(err);
      if (res.headersSent) {
        res.end();
        return;
      }
      // The code stays VALIDATION, as before, since the error code set is part of the tool contract (8.5).
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "VALIDATION", message: `Internal error (request ${requestId})`, requestId } }));
    });
  });
  applyServerTimeouts(httpServer);

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, resolve);
  });

  return { port: (httpServer.address() as AddressInfo).port, close: () => new Promise((resolve) => httpServer.close(() => resolve())) };
}

/**
 * Live reload without a restart (PRD-feature-flags-v1 section 2), at the cost of one `stat` per
 * request rather than a full config parse and schema validation: re-reads and re-validates
 * config.toml only when its mtime has actually changed since the last request, so a flag flip
 * still takes effect on the very next call.
 */
let flagsCache: { configPath: string; mtimeMs: number; flags: Map<string, boolean> } | undefined;

function currentFlags(configPath: string | undefined): Map<string, boolean> {
  if (!configPath) return resolveFlags(undefined);
  let mtimeMs: number;
  try {
    mtimeMs = statSync(configPath).mtimeMs;
  } catch {
    return resolveFlags(undefined); // no config file yet: every flag at its registry default
  }
  if (flagsCache?.configPath === configPath && flagsCache.mtimeMs === mtimeMs) return flagsCache.flags;

  let config;
  try {
    config = loadConfig(configPath);
  } catch {
    config = undefined;
  }
  const flags = resolveFlags(config);
  flagsCache = { configPath, mtimeMs, flags };
  return flags;
}

/** The node's data directory, for loading the local embedding model at query time (SPEC v8 11.2). */
function currentDataDir(configPath: string | undefined): string | undefined {
  try {
    return expandHome(loadConfig(configPath).node.data_dir);
  } catch {
    return undefined;
  }
}

async function handleHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  db: Database.Database,
  nodeId: string,
  clock: HlcClock,
  configPath?: string,
  sealedStore?: SealedPoolStore,
): Promise<void> {
  if (req.method === "GET" && req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "VALIDATION", message: "POST only" } }));
    return;
  }

  const token = extractBearerToken(req);
  const auth = token ? resolveBearerAuth(db, token) : null;
  if (!auth) {
    const envelope: ErrorEnvelope = {
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token", hint: "Your ctxd token is missing or revoked; tell the user.", retryable: false, details: {} },
    };
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify(envelope));
    return;
  }
  const ctx: RequestContext = {
    db,
    clock,
    nodeId,
    clientId: auth.clientId,
    clientName: auth.clientName,
    vendor: auth.vendor,
    assumedPools: auth.assumedPools,
    flags: currentFlags(configPath),
    dataDir: currentDataDir(configPath),
    configPath,
    sealedStore,
  };

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if (!(err instanceof HttpBodyError)) throw err;
    res.writeHead(err.status, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "VALIDATION", message: err.message } }));
    return;
  }

  const server = new Server({ name: "ctxd", version: "0.0.1" }, { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolDefinitions() }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      return await handleToolCall(ctx, request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
    } catch (err) {
      // The SDK turns a thrown error into a JSON-RPC error carrying its message, so an unexpected failure
      // is replaced here by a generic one; the detail is logged locally under the request id (#72).
      const requestId = logInternalError(err);
      throw new Error(`Internal error (request ${requestId})`);
    }
  });

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  // Stateless mode builds one server and transport per request (the SDK's stateless pattern); close both
  // when the response closes, whatever the outcome, so neither outlives its request (#72).
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

async function handleToolCall(ctx: RequestContext, toolName: string, rawArgs: Record<string, unknown>): Promise<ToolResult> {
  const contract = TOOLS_BY_NAME.get(toolName);
  if (!contract) return errorResult(new CtxdError("VALIDATION", `Unknown tool: ${toolName}`), ctx, toolName, null);

  const { input: coerced, coerced: coercions } = coerceInput(toolName, rawArgs);

  let validated: Record<string, unknown>;
  try {
    validated = contract.input.parse(coerced) as Record<string, unknown>;
  } catch (err) {
    const issue = (err as { issues?: { path: (string | number)[]; message: string }[] }).issues?.[0];
    const field = issue?.path?.length ? issue.path.join(".") : undefined;
    return errorResult(new CtxdError("VALIDATION", issue?.message ?? "Invalid input", {}, field), ctx, toolName, null, coercions);
  }

  const scopeId = typeof validated.scope === "string" ? scopeIdFor(ctx.db, validated.scope) : null;

  const handler = TOOL_HANDLERS[toolName];
  if (!handler) throw new Error(`no handler registered for tool "${toolName}"`); // a real bug, not a user-facing error

  let result: unknown;
  try {
    const routedScope = scopeNameForCall(validated);
    if (routedScope && ctx.sealedStore) {
      const scope = loadScopeByName(ctx.db, routedScope);
      if (scope) {
        const client = loadClient(ctx.db, ctx.clientId);
        const required = requiredLevelFor(toolName, validated);
        if (!client || !atLeast(accessLevel(client, scope, loadAccessSnapshot(ctx.db), Date.now(), ctx.assumedPools), required)) {
          // Denied before dispatch, so the handler (which records its own denials) never runs: record it here (PA-AC-1).
          if (AUDITED_DENIALS.has(toolName)) recordAccessDenied(ctx.db, ctx.clientId, scope.id, toolName);
          throw new CtxdError("SCOPE_FORBIDDEN", `No ${required} access to scope ${routedScope}`);
        }
        result = await ctx.sealedStore.forScope(scope.id, (routedDb) => handler({ ...ctx, db: routedDb }, validated));
      } else result = await handler(ctx, validated);
    } else result = await handler(ctx, validated);
  } catch (err) {
    if (err instanceof CtxdError) return errorResult(err, ctx, toolName, scopeId, coercions);
    throw err;
  }

  const body: Record<string, unknown> = { ...(result as Record<string, unknown>) };
  if (coercions.length) body.coerced = coercions;
  const text = JSON.stringify(body);
  const truncated = Boolean((result as { truncated?: boolean } | undefined)?.truncated);
  recordMetrics(ctx, toolName, scopeId, text, truncated);
  return { content: [{ type: "text", text }] };
}

/**
 * The level the sealed-store pre-dispatch check requires: the same threshold the tool's handler
 * applies (context_claim: list at read, claim and release at propose; src/store/claim.ts). Every
 * other tool needs write.
 */
function requiredLevelFor(toolName: string, input: Record<string, unknown>): AccessLevel {
  switch (toolName) {
    case "context_brief":
    case "context_search":
    case "context_get":
    case "context_flag":
      return "read";
    case "context_claim":
      return input.action === "list" ? "read" : "propose";
    default:
      return "write";
  }
}

/** Tools whose access denials are recorded as rejections (PA-AC-1); context_write records its own. */
const AUDITED_DENIALS: ReadonlySet<string> = new Set(["context_get", "context_search", "context_brief", "context_claim"]);

function scopeNameForCall(input: Record<string, unknown>): string | null {
  if (typeof input.scope === "string" && input.scope !== "*") return input.scope;
  if (!Array.isArray(input.ids)) return null;
  const names = new Set<string>();
  for (const value of input.ids) {
    if (typeof value !== "string") continue;
    if (value.startsWith("ctxd://")) names.add(value.slice("ctxd://".length).split("/", 1)[0]!);
    else {
      const ref = parseRef(value);
      if (ref?.scope) names.add(ref.scope);
    }
  }
  return names.size === 1 ? [...names][0]! : null;
}

function errorResult(
  err: CtxdError,
  ctx: RequestContext,
  toolName: string,
  scopeId: string | null,
  coercions: { field: string; from: string; to: string }[] = [],
): ToolResult {
  const envelope: Record<string, unknown> = { ...err.toJSON() };
  if (coercions.length) envelope.coerced = coercions;
  const text = JSON.stringify(envelope);
  recordMetrics(ctx, toolName, scopeId, text, false);
  return { content: [{ type: "text", text }], isError: true };
}

function scopeIdFor(db: Database.Database, scopeName: string): string | null {
  const row = db.prepare("SELECT scope_id FROM scopes WHERE name = ?").get(scopeName) as { scope_id: string } | undefined;
  return row?.scope_id ?? null;
}

function recordMetrics(ctx: RequestContext, tool: string, scopeId: string | null, text: string, truncated: boolean): void {
  if (!isFlagOn(ctx.flags, "metering")) return; // metering off (PRD-feature-flags-v1 section 4): response sizes are not recorded
  ctx.db
    .prepare("INSERT INTO tool_metrics (at, client_id, tool, scope_id, chars, est_tokens, truncated) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(nowIso(), ctx.clientId, tool, scopeId, text.length, estimateTokens(text), truncated ? 1 : 0);
}
