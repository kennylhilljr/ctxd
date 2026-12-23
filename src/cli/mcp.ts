/**
 * `ctxd mcp --client <id>` (also reachable as `ctxd stdio --client <id>`, M5 slice 2: SPEC v8
 * calls the same command by both names across different sections, e.g. 8.4's "`ctxd mcp` is a
 * stdio MCP server..." versus 9.6's Claude Desktop config using `["stdio", "--client", ...]`;
 * both real deploy files, `deploy/clients/claude-code-mcp.md`/`codex-config.toml` and
 * `deploy/clients/claude-desktop-config.json`, already shipped with one name each, so both stay
 * live rather than picking one and breaking the other). The stdio MCP launcher every client
 * starts from its single, user-level MCP entry (SPEC v8 section 8.4). Resolves the session's
 * persona, reads its token from the Keychain (held only in memory here, never on disk/env/logs),
 * and proxies MCP messages between stdio and the local HTTP server over loopback.
 *
 * M5 resolves SPEC open issue 3 ("decide whether `ctxd stdio` should embed the database directly
 * when the server is not running, or always proxy; current choice: always proxy, and start the
 * server if it is absent"): `ensureServerRunning` probes `/healthz` once at startup and spawns
 * `ctxd server` detached if it is unreachable, the same technique `src/hooks/writeMoments.ts`'s
 * `spawnWorker` uses for its own detached process. This matters most for Claude Desktop, which
 * has no launchd-adjacent setup step of its own and no hook to have started the server earlier.
 */
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { resolveConfigPath, resolveDataDir, tokensDir } from "./common.js";
import { loadConfig } from "../config/config.js";
import { openDatabase } from "../store/db.js";
import { readSecret } from "../access/keychain.js";
import { parseListen } from "../server/http.js";
import type Database from "better-sqlite3";
import { personaScope, resolveSessionPersona, type PersonaInputs, type SessionPersona } from "../access/persona.js";
import { isBypassed } from "../hooks/scope.js";
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";

const SERVICE = "ctxd";

/**
 * Step 4: the persona's token from the Keychain, or the `_me`-only token file with a notice when
 * the persona has no issued token in the store or no Keychain secret. `assumedPools` is what the
 * session runs under, the same value the hook CLI computes (resolveSessionPersona).
 */
function resolveToken(configPath: string, clientName: string, persona: SessionPersona): { token: string; notice?: string } {
  const poolIds = persona.assumedPools;
  if (poolIds.length > 0) {
    const secret = readSecret(SERVICE, `${clientName}/${poolIds.join(",")}`);
    if (secret) return { token: secret };
  }
  const tokenPath = join(tokensDir(configPath), `${clientName}.token`);
  try {
    return {
      token: readFileSync(tokenPath, "utf8").trim(),
      notice: poolIds.length > 0 ? `No Keychain secret for persona [${poolIds.join(", ")}]; using the _me-only token instead.` : undefined,
    };
  } catch {
    throw new Error(`no token found for client "${clientName}" (looked in the Keychain and ${tokenPath})`);
  }
}

/**
 * Steps 3 and 4 for one client: the persona (shared with the hook CLI, src/access/persona.ts) and
 * the token to present for it, with any notices for stderr. Split out of `run` so tests can check
 * the launcher and the hooks choose the same pools (HK-23, issue 286).
 */
export function launcherToken(
  db: Database.Database,
  configPath: string,
  client: { id: string; name: string },
  inputs: PersonaInputs,
): { token: string; assumedPools: string[]; notices: string[] } {
  const persona = resolveSessionPersona(db, client.id, inputs);
  const resolved = resolveToken(configPath, client.name, persona);
  const notices = [persona.notice, resolved.notice].filter((n): n is string => n !== undefined);
  return { token: resolved.token, assumedPools: resolved.notice ? [] : persona.assumedPools, notices };
}

/** The scope that picks the persona in step 3: an explicit `--scope`, else the scope of the session's directory (section 3). */
export function launcherScope(
  db: Database.Database,
  scopeArg: string | undefined,
  scopeMap: Record<string, string>,
  bypassPatterns: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | null {
  return personaScope(db, { scopeArg, cwd, scopeMap, bypassPatterns, env });
}

type JsonRpcId = string | number | null;

/**
 * What a stdin line asks for: `parse-error` if it is not JSON, otherwise the ids that each need one
 * response, in order. A request contributes its id. A notification (a method, no id) and a response
 * the client is sending back (no method, a result or error) contribute none. Anything else is an
 * invalid request, answered with id null as JSON-RPC 2.0 requires. An empty batch is one invalid
 * request, answered with a single object rather than an array.
 */
/** A request awaiting its response, or an invalid message the launcher answers itself with -32600. */
type Pending = JsonRpcId | typeof INVALID;
const INVALID = Symbol("invalid request");

type ParsedLine = { kind: "parse-error" } | { kind: "message"; ids: Pending[]; batch: boolean };

function pendingIdOf(message: unknown): Pending | undefined {
  if (typeof message !== "object" || message === null || Array.isArray(message)) return INVALID;
  const m = message as Record<string, unknown>;
  if (m.jsonrpc !== "2.0") return INVALID;
  if (typeof m.method === "string") {
    if (!("id" in m)) return undefined; // a notification
    return typeof m.id === "string" || typeof m.id === "number" || m.id === null ? m.id : INVALID;
  }
  if ("id" in m && ("result" in m) !== ("error" in m)) return undefined; // the client answering a server request
  return INVALID;
}

function parseLine(line: string): ParsedLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: "parse-error" };
  }
  if (Array.isArray(parsed) && parsed.length === 0) return { kind: "message", ids: [INVALID], batch: false };
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const ids = messages.map(pendingIdOf).filter((id): id is Pending => id !== undefined);
  return { kind: "message", ids, batch: Array.isArray(parsed) };
}

function invalidRequest(): Record<string, unknown> {
  return jsonRpcError(null, -32600, "Invalid Request");
}

function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

/** One error per request in the line, as a single object or, for a batch, an array; null when the line holds only notifications. */
function errorsFor(parsed: Extract<ParsedLine, { kind: "message" }>, code: number, message: string, data?: unknown): string | null {
  if (parsed.ids.length === 0) return null;
  const errors = parsed.ids.map((id) => (id === INVALID ? invalidRequest() : jsonRpcError(id, code, message, data)));
  return JSON.stringify(parsed.batch ? errors : errors[0]);
}

type JsonRpcResponse = { jsonrpc: "2.0"; id: JsonRpcId; result?: unknown; error?: unknown };

/** True for a single JSON-RPC 2.0 response object. */
function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return v.jsonrpc === "2.0" && "id" in v && ("result" in v || "error" in v);
}

/** Extract each event's `data:` payload from a text/event-stream body (one JSON-RPC message each). */
function parseSseMessages(raw: string): string[] {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n\n")
    .map((block) =>
      block
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice("data:".length).trim())
        .join("\n"),
    )
    .filter((msg) => msg.length > 0);
}

function parseJson(text: string): unknown {
  try {
    return text.trim() ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

export interface HttpReply {
  status: number;
  contentType: string;
  body: string;
}

/**
 * The stdout line for one stdin line, given the server's HTTP reply, or null when nothing should be
 * written (#81). Every request in the line gets exactly one JSON-RPC response carrying its id, and a
 * notification gets none. JSON-RPC responses from the server (a JSON body, or every event of an SSE
 * body) are kept; a JSON-RPC error the transport sent with id null is given the pending ids. Anything
 * else (the listener's plain `{ error }` envelope for an auth failure, bad JSON, an oversized body or
 * an internal error, or an empty or non-JSON body) becomes a -32603 error for each pending id, with
 * the HTTP status and the envelope in `data`.
 */
export function responseFor(line: string, reply: HttpReply): string | null {
  const parsed = parseLine(line);
  if (parsed.kind === "parse-error") return JSON.stringify(jsonRpcError(null, -32700, "Parse error"));
  if (parsed.ids.length === 0) return null;

  const bodies = reply.contentType.includes("text/event-stream") ? parseSseMessages(reply.body).map(parseJson) : [parseJson(reply.body)];
  const received = bodies.flatMap((b) => (Array.isArray(b) ? b : [b])).filter(isJsonRpcResponse);

  // The error every request without its own response gets: an id-null error if the server sent one, else one built from the reply.
  const uncorrelated = received.find((r) => r.id === null && "error" in r);
  let fallback: (id: JsonRpcId) => Record<string, unknown>;
  if (uncorrelated) fallback = (id) => ({ ...uncorrelated, id });
  else {
    const body = bodies.length === 1 ? bodies[0] : undefined;
    const envelope = (body as { error?: { message?: unknown } } | undefined)?.error;
    if (!isJsonRpcResponse(body) && typeof envelope === "object" && envelope !== null) {
      const message = typeof envelope.message === "string" ? envelope.message : `ctxd server error (HTTP ${reply.status})`;
      fallback = (id) => jsonRpcError(id, -32603, message, { httpStatus: reply.status, ...(body as Record<string, unknown>) });
    } else {
      fallback = (id) => jsonRpcError(id, -32603, `ctxd server returned no JSON-RPC response (HTTP ${reply.status})`, { httpStatus: reply.status });
    }
  }

  const byId = new Map<JsonRpcId, JsonRpcResponse>();
  for (const r of received) if (!byId.has(r.id)) byId.set(r.id, r);
  const responses = parsed.ids.map((id) => (id === INVALID ? invalidRequest() : (byId.get(id) ?? fallback(id))));
  return JSON.stringify(parsed.batch ? responses : responses[0]);
}

/** Forward one line (a JSON-RPC message) to the server over loopback; resolves with the raw HTTP reply. */
function postLine(listen: string, token: string, line: string): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const { host, port } = parseListen(listen);
    const req = httpRequest(
      {
        host,
        port,
        path: "/",
        method: "POST",
        // The Streamable HTTP transport requires both media types to be accepted, even for a
        // plain request/response call with no streaming (SPEC's "direct HTTP responses" mode).
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (data += chunk));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode ?? 0, contentType: res.headers["content-type"] ?? "", body: data }));
      },
    );
    req.on("error", reject);
    req.end(line);
  });
}

/**
 * Proxy one stdin line: the stdout line to write, or null. SPEC v6 NFR-9 ("fail open for reads"):
 * a request that gets no response at all would hang the calling client forever waiting for it, so
 * every request is answered, even when the server is unreachable, letting the agent proceed without
 * ctxd instead of stalling.
 */
export async function proxyLine(listen: string, token: string, line: string): Promise<string | null> {
  const parsed = parseLine(line);
  if (parsed.kind === "parse-error") return responseFor(line, { status: 0, contentType: "", body: "" });
  try {
    return responseFor(line, await postLine(listen, token, line));
  } catch (err) {
    console.error(`ctxd mcp: ${(err as Error).message}. Is "ctxd server" running?`);
    return errorsFor(parsed, -32000, `ctxd server unreachable: ${(err as Error).message}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A bare GET /healthz; resolves false on any error rather than rejecting, since "unreachable" is the expected case this exists to detect. */
export function probeServer(listen: string): Promise<boolean> {
  return new Promise((resolve) => {
    const { host, port } = parseListen(listen);
    const req = httpRequest({ host, port, path: "/healthz", method: "GET" }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}

const SERVER_START_TIMEOUT_MS = 3000;
const SERVER_START_POLL_MS = 100;

export type ServerSpawner = (dataDir: string, configPath: string) => void;

/** The real spawn: a detached `ctxd server` against the exact binary and node runtime already running this process (same technique `src/hooks/writeMoments.ts`'s `spawnWorker` uses). */
export function spawnServer(dataDir: string, configPath: string): void {
  spawn(process.execPath, [process.argv[1]!, "server", "--data-dir", dataDir, "--config", configPath], {
    detached: true,
    stdio: "ignore",
  }).unref();
}

/**
 * SPEC open issue 3's resolved design: always proxy, starting the server first if it is not
 * already up. Spawning a server when one is already running (a benign race between two stdio
 * launchers starting at once) just fails to bind the port and exits; it never disturbs the
 * server that got there first, so this never needs to coordinate with another launcher.
 * `spawnFn` is overridable only for tests; production dispatch always uses the real `spawnServer`.
 */
export async function ensureServerRunning(listen: string, dataDir: string, configPath: string, spawnFn: ServerSpawner = spawnServer): Promise<void> {
  if (await probeServer(listen)) return;
  spawnFn(dataDir, configPath);
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(SERVER_START_POLL_MS);
    if (await probeServer(listen)) return;
  }
  // Not up after the timeout: proceed anyway. proxyLine's own per-line error handling already
  // answers the calling client instead of hanging if the server truly never comes up.
}

/** Step 1: the session's working directory, `CLAUDE_PROJECT_DIR` if set, otherwise the process working directory. */
export function launcherDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  return env.CLAUDE_PROJECT_DIR || cwd;
}

/**
 * Step 2 (#342): the reply to one stdin line from a launcher started in a bypassed directory, or
 * null when nothing should be written. It serves no tools and never reaches the server: `initialize`
 * gets an answer with no capabilities, `tools/list` an empty list, `ping` an empty result, and any
 * other request -32601. Answering rather than exiting at once keeps clients from reporting the
 * server as failed; the launcher exits 0 when the client closes stdin.
 */
export function bypassedResponseFor(line: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return JSON.stringify(jsonRpcError(null, -32700, "Parse error"));
  }
  if (Array.isArray(parsed) && parsed.length === 0) return JSON.stringify(invalidRequest());
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const responses: Record<string, unknown>[] = [];
  for (const message of messages) {
    const id = pendingIdOf(message);
    if (id === undefined) continue;
    if (id === INVALID) {
      responses.push(invalidRequest());
      continue;
    }
    const { method, params } = message as { method: string; params?: { protocolVersion?: unknown } };
    if (method === "initialize") {
      // Negotiate as the SDK server does: echo a version it supports, else offer the latest.
      const requested = params?.protocolVersion;
      const protocolVersion = typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
      responses.push({ jsonrpc: "2.0", id, result: { protocolVersion, capabilities: {}, serverInfo: { name: "ctxd", version: "0.0.1" } } });
    } else if (method === "tools/list") responses.push({ jsonrpc: "2.0", id, result: { tools: [] } });
    else if (method === "ping") responses.push({ jsonrpc: "2.0", id, result: {} });
    else responses.push(jsonRpcError(id, -32601, "Method not found: ctxd is bypassed in this directory"));
  }
  if (responses.length === 0) return null;
  return JSON.stringify(Array.isArray(parsed) ? responses : responses[0]);
}

/** The launcher's stdio streams and environment; overridable only for tests. */
export interface LauncherIo {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** Read stdin line by line, writing `handle`'s reply for each; resolves 0 when stdin ends. */
function serveLines(io: LauncherIo, handle: (line: string) => Promise<string | null> | string | null): Promise<number> {
  return new Promise<number>((resolve) => {
    let buffer = "";
    io.stdin.setEncoding("utf8");
    io.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        void Promise.resolve(handle(line)).then((responseLine) => {
          if (responseLine !== null) io.stdout.write(responseLine.trimEnd() + "\n");
        });
      }
    });
    io.stdin.on("end", () => resolve(0));
  });
}

export async function run(
  argv: string[],
  io: LauncherIo = { stdin: process.stdin, stdout: process.stdout, env: process.env, cwd: process.cwd() },
): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { client: { type: "string" }, scope: { type: "string" }, "data-dir": { type: "string" }, config: { type: "string" } },
    strict: true,
  });
  const clientName = values.client;
  if (!clientName) {
    console.error("Usage: ctxd mcp --client <name> [--scope <scope>]");
    return 1;
  }

  // SPEC 8.4 step 2: a bypassed directory gets no tools, no persona, no token and no server.
  // CTXD_BYPASS is checked before the config is read, so it works with no config, as in the hooks.
  const sessionDir = launcherDir(io.env, io.cwd);
  const serveNoTools = (): Promise<number> => {
    console.error("ctxd mcp: this directory is bypassed; serving no tools.");
    return serveLines(io, bypassedResponseFor);
  };
  if (isBypassed(sessionDir, [], io.env)) return serveNoTools();

  const configPath = resolveConfigPath({ configPath: values.config });
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const config = loadConfig(configPath);
  if (isBypassed(sessionDir, config.hooks.bypass_patterns ?? [], io.env)) return serveNoTools();

  let token: string;
  let listen: string;
  try {
    const db = openDatabase(join(dataDir, "ctxd.db"));
    try {
      const client = db.prepare("SELECT client_id FROM clients WHERE name = ?").get(clientName) as { client_id: string } | undefined;
      if (!client) {
        console.error(`ctxd mcp: client "${clientName}" not found.`);
        return 1;
      }
      const scope = launcherScope(db, values.scope, config.scope_map ?? {}, config.hooks.bypass_patterns ?? []);
      const resolved = launcherToken(db, configPath, { id: client.client_id, name: clientName }, { ctxdPool: process.env.CTXD_POOL, scope });
      for (const notice of resolved.notices) console.error(`ctxd mcp: ${notice}`);
      token = resolved.token;
      listen = config.mcp.listen;
    } finally {
      db.close();
    }
  } catch (err) {
    console.error(`ctxd mcp: ${(err as Error).message}`);
    return 1;
  }

  await ensureServerRunning(listen, dataDir, configPath);

  return serveLines(io, (line) => proxyLine(listen, token, line));
}
