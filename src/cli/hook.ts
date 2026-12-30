/**
 * `ctxd hook <event> --client <claude-code|codex> [--scope <name>]` (SPEC v6 section 9.1): the
 * single entry point every client's hook configuration calls. Reads the hook JSON from stdin,
 * checks bypass first, resolves scope, upserts the session row, and dispatches to a per-event
 * handler within a time budget. Exits 0 in every case except an intentional Stop block (9.1):
 * an unknown event, a misconfigured client, a missing database, or a handler that times out or
 * throws all fall through to "do nothing, exit 0" rather than breaking the calling session.
 *
 * M2 scope note: this slice is the plumbing only. HOOK_HANDLERS starts empty; later M2 slices
 * (path guard, crash sweep, read moments, write moments) register real handlers per event. Until
 * then every event upserts `sessions` and otherwise produces no output, which is itself correct
 * behavior (SPEC 9.1's "never breaks a session" applies even with no feature behind an event yet).
 */
import { parseArgs } from "node:util";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { resolveConfigPath, resolveDataDir } from "./common.js";
import { loadConfig, type CtxdConfig } from "../config/config.js";
import { isFlagOn, resolveFlags } from "../config/flags.js";
import { openDatabase } from "../store/db.js";
import { isSafeSessionRef } from "../hooks/checkpoint.js";
import { ADAPTERS, CTXD_HOOK_EVENTS, type CtxdHookEvent, type HookAdapter } from "../hooks/adapters.js";
import { isBypassed, resolveScope } from "../hooks/scope.js";
import { eventTouchesSessionState, lastSeenHlc, recordRecovery, upsertSession } from "../hooks/sessions.js";
import { gitHeadAndBranch, type GitHeadAndBranch } from "../hooks/gitFacts.js";
import { HOOK_EXIT_RESERVE_MS, remainingHookMs, setHookDeadline } from "../hooks/deadline.js";
import { personaScope, resolveSessionPersona, sessionDir } from "../access/persona.js";
import { recordSessionPersona } from "../hooks/sessionPersona.js";
import { renewClaimActivity } from "../hooks/writeMoments.js";

export interface HookContext {
  db: Database.Database;
  nodeId: string;
  clientId: string;
  clientName: string;
  adapter: HookAdapter;
  event: CtxdHookEvent;
  sessionRef: string;
  scope: string | null;
  scopeNotice: string | null;
  input: Record<string, unknown>;
  dataDir: string;
  config: CtxdConfig | undefined;
  /** Optional so pre-M3 test fixtures that build a HookContext literal without one keep working: isFlagOn treats a missing map as "every flag on". */
  flags?: Map<string, boolean>;
  /** The resolved --config path, passed through to a detached `ctxd worker` (SPEC 9.7) so it reads the same config as this hook. Optional for the same reason flags is: older HookContext literals in tests still work, and a spawned worker with no path falls back to its own default. */
  configPath?: string;
  /**
   * The pools this session runs under, resolved exactly as the `ctxd mcp` launcher resolves them
   * (src/access/persona.ts, HK-23, issue 286). Optional for the same reason flags is; hookAssumedPools
   * resolves it from the scope alone when a test literal leaves it out.
   */
  assumedPools?: readonly string[];
  /** SessionStart resume and fork only (read moment R2): when the resumed or parent session was last seen. */
  lastReadHlc?: string;
  /** HEAD and branch of the hook's cwd when dispatch already read them, so a handler does not start git again (HK-6). */
  git?: GitHeadAndBranch;
}

export type HookResult = { text?: string; block?: { reason: string } } | undefined;
export type HookHandlerFn = (ctx: HookContext) => Promise<HookResult> | HookResult;

/** Registry the hook CLI dispatches through. Later M2 slices replace these stubs with real behavior. */
export const HOOK_HANDLERS: Partial<Record<CtxdHookEvent, HookHandlerFn>> = {};

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
    process.stdin.resume();
  });
}

/** Race `fn` against a deadline; on timeout, resolve to `undefined` rather than reject, so a slow handler never breaks the session. */
export function withDeadline<T>(ms: number, fn: () => Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(undefined);
      }
    }, ms);
    fn().then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(undefined);
        }
      },
    );
  });
}

interface HookArgs {
  client?: string;
  scope?: string;
  "data-dir"?: string;
  config?: string;
}

/**
 * The dispatch logic against an already-open database: session upsert plus handler invocation.
 * Split out from `dispatch` so tests can exercise it directly against a scratch database,
 * without going through file-path resolution or opening a real `ctxd.db`.
 */
export async function dispatchWithDb(
  db: Database.Database,
  event: CtxdHookEvent,
  adapter: HookAdapter,
  clientName: string,
  scopeArg: string | undefined,
  processCwd: string,
  input: Record<string, unknown>,
  scopeMap: Record<string, string>,
  dataDir = "",
  config: CtxdConfig | undefined = undefined,
  flags: Map<string, boolean> = resolveFlags(config),
  configPath = "",
  env: NodeJS.ProcessEnv = process.env,
): Promise<HookResult> {
  const client = db.prepare("SELECT client_id FROM clients WHERE name = ?").get(clientName) as { client_id: string } | undefined;
  const node = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string } | undefined;
  if (!client || !node) return undefined;

  const sessionId = String(input[adapter.fields.sessionId] ?? "");
  if (!sessionId) return undefined;
  // The session id comes from hook stdin and ends up in file names under <dataDir>/sessions, so an
  // id that could leave that directory is dropped here, before the session upsert and any handler.
  if (!isSafeSessionRef(sessionId)) return undefined;
  const sessionRef = `${clientName}:${sessionId}`;
  const cwd = String(input[adapter.fields.cwd] ?? processCwd);

  const scopeResult = scopeArg ? { scope: scopeArg } : resolveScope(db, cwd, scopeMap);
  const scopeRow = scopeResult.scope
    ? (db.prepare("SELECT scope_id FROM scopes WHERE name = ?").get(scopeResult.scope) as { scope_id: string } | undefined)
    : undefined;

  const sourceField = adapter.fields.source ? input[adapter.fields.source] : undefined;
  const triggerField = adapter.fields.trigger ? input[adapter.fields.trigger] : undefined;
  const clearRecovery = event === "session-start" && (sourceField === "startup" || triggerField === "startup" || (sourceField === undefined && triggerField === undefined));

  // Only shell out for HEAD on events that actually update the sessions row (SPEC 9.2); PreToolUse
  // and PostToolUse fire once per tool call and must stay cheap.
  const git = eventTouchesSessionState(event) ? gitHeadAndBranch(cwd) : undefined;

  const upserted = upsertSession(db, {
    sessionRef,
    clientId: client.client_id,
    scopeId: scopeRow?.scope_id ?? null,
    event,
    nodeId: node.node_id,
    clearRecovery,
    head: git?.head,
    cwd,
  });

  // R2: a resume reads from this session's own last visit. A fork has a new session id, so it reads
  // from the parent's, and only when the hook input names the parent.
  const variant = event === "session-start" ? (sourceField ?? triggerField) : undefined;
  let lastReadHlc = variant === "resume" ? upserted?.previousSeen : undefined;
  const parentId = input.parent_session_id;
  if (variant === "fork" && typeof parentId === "string" && isSafeSessionRef(parentId)) {
    lastReadHlc = lastSeenHlc(db, `${clientName}:${parentId}`, client.client_id);
  }

  // HK-13, after the handler so its result never depends on this write, and only with time left for
  // the longest lock wait: the wait is synchronous, so the deadline timer cannot cut it short.
  const hasTimeForWrite = (): boolean => remainingHookMs() > HOOK_BUSY_TIMEOUT_MS + HOOK_EXIT_RESERVE_MS;
  const recordRecoveryInTime = (): void => {
    if (hasTimeForWrite()) recordRecovery(db, event, sessionRef, client.client_id, upserted?.update);
  };

  const handler = HOOK_HANDLERS[event];
  // PostToolUse still needs the persona below, to renew the session's claims (CL-8).
  if (!handler && event !== "post-tool-use") {
    recordRecoveryInTime();
    return undefined;
  }

  // The persona, as the launcher chooses it (LLD MCP server 8.4 steps 1, 3 and 4): an explicit
  // --scope, else the scope of the session's directory (CLAUDE_PROJECT_DIR when the client sets
  // it, as the launcher reads it, else the hook's cwd), then CTXD_POOL or the pools granting it.
  // PreToolUse fires on every tool call and its path guard never uses pools, so it skips this.
  let assumedPools: string[] | undefined;
  if (event !== "pre-tool-use") {
    const scope = personaScope(db, {
      scopeArg,
      cwd,
      scopeMap,
      bypassPatterns: config?.hooks.bypass_patterns ?? [],
      env,
      resolvedForCwd: scopeResult.scope,
    });
    assumedPools = resolveSessionPersona(db, client.client_id, { ctxdPool: env.CTXD_POOL, scope }).assumedPools;
    // Kept for the crash sweep, which sees neither CTXD_POOL nor the session directory (src/hooks/sessionPersona.ts).
    if (event === "session-start" && dataDir) recordSessionPersona(dataDir, sessionRef, assumedPools);
  }
  const ctx: HookContext = {
    db,
    nodeId: node.node_id,
    clientId: client.client_id,
    clientName,
    adapter,
    event,
    sessionRef,
    scope: scopeResult.scope,
    scopeNotice: "notice" in scopeResult ? scopeResult.notice : null,
    input,
    dataDir,
    config,
    flags,
    configPath,
    assumedPools,
    lastReadHlc,
    git,
  };
  try {
    return await handler?.(ctx);
  } finally {
    recordRecoveryInTime();
    // After the handler, so renewal only uses time the commit journal left over.
    if (event === "post-tool-use") renewClaimActivity(ctx, hasTimeForWrite);
  }
}

/**
 * The internal deadline for one hook call (LLD Hooks 9.1): the adapter's own hookBudgetMs when it
 * declares one (Codex 1 s, HK-6), else 80% of the timeout ctxd installs for the event (Claude Code,
 * #277), else 80% of the client's default timeout, and never more than 1 second of synchronous
 * work for SessionStart and Stop.
 */
export function hookBudgetMs(event: CtxdHookEvent, adapter: HookAdapter): number {
  if (adapter.limits.hookBudgetMs !== undefined) return adapter.limits.hookBudgetMs;
  const installed = adapter.limits.installedTimeoutMs?.[event];
  return capSyncWork(event, Math.round((installed ?? adapter.limits.defaultTimeoutMs) * 0.8));
}

function capSyncWork(event: CtxdHookEvent, budgetMs: number): number {
  return event === "session-start" || event === "stop" ? Math.min(1000, budgetMs) : budgetMs;
}

/**
 * What dispatch may still spend after `elapsedMs` already spent in this call (config, stdin). An
 * adapter's hookBudgetMs, or the timeout ctxd installs for the event, bounds the whole call, so
 * the elapsed time comes out of it; otherwise the budget is for dispatch alone, as before.
 */
export function dispatchBudgetMs(event: CtxdHookEvent, adapter: HookAdapter, elapsedMs: number): number {
  if (adapter.limits.hookBudgetMs !== undefined) return Math.max(0, adapter.limits.hookBudgetMs - elapsedMs);
  const installed = adapter.limits.installedTimeoutMs?.[event];
  if (installed === undefined) return hookBudgetMs(event, adapter);
  return Math.max(0, capSyncWork(event, Math.round(installed * 0.8) - elapsedMs));
}

/**
 * How long a hook statement waits for another process's write lock (LLD Hooks 9.1). Hooks write
 * the store alongside the server and other hooks (SQLite WAL, one writer at a time), and a
 * better-sqlite3 wait is synchronous, so the deadline race cannot cut it short: without this bound
 * the 5 s default would outlast every hook budget. Well below the shortest budget (1 s).
 */
export const HOOK_BUSY_TIMEOUT_MS = 100;

/** The busy timeout for one call: HOOK_BUSY_TIMEOUT_MS, or less when less dispatch budget is left. */
export function hookBusyTimeoutMs(budgetMs: number): number {
  return Math.max(1, Math.min(HOOK_BUSY_TIMEOUT_MS, Math.floor(budgetMs)));
}

async function dispatch(
  event: CtxdHookEvent,
  adapter: HookAdapter,
  clientName: string,
  args: HookArgs,
  processCwd: string,
  input: Record<string, unknown>,
  config: CtxdConfig | undefined,
  deadline: number,
): Promise<HookResult> {
  const dataDir = resolveDataDir({ dataDir: args["data-dir"], configPath: args.config });
  const configPath = resolveConfigPath({ configPath: args.config });
  let db: Database.Database;
  try {
    db = openDatabase(join(dataDir, "ctxd.db"), { busyTimeoutMs: hookBusyTimeoutMs(deadline - Date.now()) });
  } catch {
    return undefined; // no ctxd data yet (e.g. before `ctxd init`), or a corrupt or locked store: nothing to do, never breaks the session
  }
  try {
    // Opening may have used some of the budget; re-cap the lock wait to what is left now.
    db.pragma(`busy_timeout = ${hookBusyTimeoutMs(deadline - Date.now())}`);
    // dispatchWithDb derives flags from config itself (its own default parameter); config is
    // already the single source dispatch needs to pass down, so flags is not threaded separately.
    return await dispatchWithDb(db, event, adapter, clientName, args.scope, processCwd, input, config?.scope_map ?? {}, dataDir, config, undefined, configPath);
  } finally {
    db.close();
  }
}

export async function run(argv: string[]): Promise<number> {
  const startedAt = Date.now();
  const [eventArg, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: { client: { type: "string" }, scope: { type: "string" }, "data-dir": { type: "string" }, config: { type: "string" } },
    strict: true,
  });

  // Bypass is checked first, before reading stdin fully or opening the database (SPEC 9.9): a
  // bypassed session never touches the store. It checks the session directory of LLD MCP server
  // 8.4 step 1 (CLAUDE_PROJECT_DIR when the client sets it), the directory the `ctxd mcp` launcher
  // reads, so a bypassed project bypasses its hooks wherever they run (issue 345), and still the
  // working directory, so a session that moves into a bypassed directory leaves no trace there
  // (HK-AC-7, TS 3.1).
  const cwd = process.cwd();
  let config: CtxdConfig | undefined;
  try {
    config = loadConfig(resolveConfigPath({ configPath: values.config }));
  } catch {
    config = undefined; // no config yet (e.g. before `ctxd init`): bypass still works with no patterns configured
  }
  const bypassPatterns = config?.hooks.bypass_patterns ?? [];
  if (isBypassed(cwd, bypassPatterns) || isBypassed(sessionDir(process.env, cwd), bypassPatterns)) return 0;

  // The master flag (FF-4's top of the `hooks.*` tree): off means every hook exits 0 at once,
  // before the database even opens, same as bypass above (PRD-feature-flags-v1 section 4).
  const flags = resolveFlags(config);
  if (!isFlagOn(flags, "hooks")) return 0;

  if (!eventArg || !(CTXD_HOOK_EVENTS as readonly string[]).includes(eventArg)) return 0; // unknown event: never break the client
  const event = eventArg as CtxdHookEvent;
  const clientName = values.client;
  const adapter = clientName ? ADAPTERS[clientName] : undefined;
  if (!clientName || !adapter) return 0; // misconfigured client: still exit 0

  // HK-6: an adapter's hookBudgetMs caps the whole call, so the stdin read gets only what is left
  // of it, less the exit reserve so a stalled stdin still exits inside the cap.
  // readStdin still runs at 0 ms (withDeadline then resolves undefined at once), so its setEncoding
  // call, which test/fixtures/hook-timing.mjs times from, always happens.
  const cap = adapter.limits.hookBudgetMs;
  if (cap !== undefined) {
    // Backstop at the cap: unref'd, so it never keeps the process alive; it fires only when some
    // leftover handle would otherwise hold the process open past the deadline. Pending hook output
    // gets up to the exit reserve to flush; a reader that never drains does not hold the exit.
    const backstop = setTimeout(() => {
      if (process.stdout.writableLength === 0) process.exit(0);
      process.stdout.once("drain", () => process.exit(0));
      setTimeout(() => process.exit(0), HOOK_EXIT_RESERVE_MS).unref();
    }, Math.max(0, cap - (Date.now() - startedAt)));
    backstop.unref();
  }
  const stdinMs = cap === undefined ? 1000 : Math.max(0, cap - (Date.now() - startedAt) - HOOK_EXIT_RESERVE_MS);
  const stdinRead = await withDeadline(stdinMs, readStdin);
  const stdinTimedOut = stdinRead === undefined; // readStdin never rejects; undefined means the deadline won
  const rawInput = stdinRead ?? "";
  // A stdin that never ends would keep its listener live and hold the process open past the
  // deadline (HK-6); destroying an already-ended stdin is harmless.
  process.stdin.destroy();
  let input: Record<string, unknown> = {};
  try {
    input = rawInput ? (JSON.parse(rawInput) as Record<string, unknown>) : {};
  } catch {
    input = {};
  }

  const budgetMs = dispatchBudgetMs(event, adapter, Date.now() - startedAt);

  // Bounds the synchronous git calls in dispatch, which withDeadline's timer cannot interrupt
  // (HK-6, src/hooks/deadline.ts). SQLite lock waits are bounded by the busy timeout in dispatch.
  if (budgetMs > 0) setHookDeadline(Date.now() + budgetMs);

  // No input (the stdin read timed out, so there is no session id to act on) or no budget left
  // beyond the exit reserve: skip dispatch rather than start database and Git work that would run
  // past the deadline.
  const result = stdinTimedOut || budgetMs <= HOOK_EXIT_RESERVE_MS ? undefined : await withDeadline(budgetMs - HOOK_EXIT_RESERVE_MS, () => Promise.resolve(dispatch(event, adapter, clientName, values, cwd, input, config, Date.now() + budgetMs)));

  if (result?.block && adapter.events[event]?.canBlock) {
    process.stdout.write(JSON.stringify({ decision: "block", reason: result.block.reason }));
    return 0;
  }
  if (result?.text && !(adapter.limits.outputIgnoredOn ?? []).includes(event)) {
    const format = adapter.events[event]?.output;
    if (format === "additional-context") {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: result.text } }));
    } else if (format === "stdout-text") {
      process.stdout.write(result.text);
    }
  }
  return 0;
}
