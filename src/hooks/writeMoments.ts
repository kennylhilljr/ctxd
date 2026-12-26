/**
 * Write moments W1 to W4 (PRD-hooks-v5 section 7.3, SPEC v6 9.2's PreCompact, Stop, SessionEnd
 * and PostToolUse rows): the mechanical, no-model-call hook writes. W5 to W8 are agent-instruction
 * moments (the agent itself calls context_write or context_claim) and have no hook handler at
 * all; they are not a gap in this slice, just not hook-driven.
 *
 * SessionEnd's own work (SPEC 9.7's named example of work that does not fit the adapter's time
 * budget: 1.5s on Claude Code, 3s on Codex) is a mechanical journal entry plus the mechanical
 * claim release (SPEC 7.5.4/9.2, "when its work is committed": any active lease this session
 * holds, by session_ref, is released if HEAD has moved past the lease's base_head and the
 * working tree is clean). `sessionEndHandler` itself only writes a work ticket and spawns a
 * detached `ctxd worker` for it (SPEC 9.7); the actual work lives in `performSessionEnd`, called
 * by that worker (`src/cli/worker.ts`) and, for a ticket left behind by a crash, by the next
 * crash sweep (`src/hooks/crashSweep.ts`). This closes the M2 handoff's own note that this work
 * ran synchronously in the hook instead, for lack of `ctxd worker` or ticket files at the time.
 *
 * Still deferred, not silently skipped:
 * - PreCompact's `recovery` update ("phase and last request summary from the hook input") has no
 *   reliable source: Claude Code and Codex's documented PreCompact payloads carry no such field,
 *   only `session_id`/`cwd`/`trigger`. This only writes the checkpoint file and keeps the recovery
 *   value Stop recorded (HK-13, src/hooks/sessions.ts).
 * - The crash sweep's own mechanical release, for a session that never reaches SessionEnd at all
 *   (no ticket is ever written), still can't do this: a crashed session has no live `cwd` to
 *   check "working tree clean" against, which is exactly what a real SessionEnd's ticket carries
 *   and a crashed session never produces.
 *
 * Every write here goes through the session persona's assumedPools, the one the `ctxd mcp`
 * launcher also chooses (src/access/persona.ts, HK-23, issue 286), so a mechanical write respects
 * exactly the pools the session's MCP tools run under, not every pool the client is a member of.
 * A SessionEnd ticket carries the pools the hook resolved, since the detached worker and the crash
 * sweep see neither the session's CTXD_POOL nor its directory.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { decodeHlc, HlcClock } from "../core/hlc.js";
import { newId } from "../core/ids.js";
import { isFlagOn } from "../config/flags.js";
import { loadConfig } from "../config/config.js";
import { filterCapture, truncateCapture, type CaptureFilter } from "../security/redact.js";
import { handleClaim, renewClaimsByActivity } from "../store/claim.js";
import { hookAssumedPools, isPersonaIssued } from "../access/persona.js";
import { writeEntry, type WriteContext } from "../store/write.js";
import type { HookContext, HookResult } from "../cli/hook.js";
import { runInterruptible } from "./deadline.js";
import { readStateFile, writeStateFileLocked } from "./stateFile.js";
import { isSafeSessionRef, sessionStatePath, type Checkpoint } from "./checkpoint.js";
import { evaluateStop, initialSessionState, resolveNudgeConfig, stateForScope, type SessionState, type StopObservation } from "./nudge.js";
import { recordRecovery } from "./sessions.js";
import { gitChangedFiles, gitHeadAndBranch, headFingerprint, latestCommit, latestCommitFiles } from "./gitFacts.js";

function sessionFilePath(ctx: HookContext, suffix: string): string {
  return sessionStatePath(ctx.dataDir, ctx.sessionRef, suffix);
}

function writeCtxOf(ctx: HookContext): WriteContext {
  return {
    db: ctx.db,
    clock: new HlcClock(ctx.nodeId),
    nodeId: ctx.nodeId,
    clientId: ctx.clientId,
    assumedPools: hookAssumedPools(ctx),
    flags: ctx.flags,
  };
}

function cwdOf(ctx: HookContext): string {
  return String(ctx.input[ctx.adapter.fields.cwd] ?? "");
}

function lastAssistantMessageOf(ctx: HookContext): string | null {
  const field = ctx.adapter.fields.lastAssistantMessage ? ctx.input[ctx.adapter.fields.lastAssistantMessage] : undefined;
  return typeof field === "string" ? field : null;
}

/** The owner's capture filters, or null when the config is invalid: then no captured text is stored (TS-15). */
export type CaptureFilters = readonly CaptureFilter[] | null;

/** Filters from the config file at `configPath`. Only a file that is not there means no filters; one that cannot be read or parsed gives null. */
export function loadCaptureFilters(configPath: string | undefined): CaptureFilters {
  if (!configPath) return [];
  try {
    return loadConfig(configPath).capture_filters ?? [];
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

export function captureFiltersOf(ctx: HookContext): CaptureFilters {
  // No parsed config is either no config file or an invalid one; reading it again tells which.
  return ctx.config ? (ctx.config.capture_filters ?? []) : loadCaptureFilters(ctx.configPath);
}

/** Filtering time left for one hook call, worker run or sweep, shared so many captures cannot add up. */
export interface CaptureBudget {
  ms: number;
  /** Epoch ms after which nothing more is filtered, for a caller with a deadline of its own. */
  until: number;
}

const CAPTURE_BUDGET_MS = 200;

export function newCaptureBudget(until = Infinity): CaptureBudget {
  return { ms: CAPTURE_BUDGET_MS, until };
}

/**
 * Captured texts as they may be stored: redacted and filtered. Null when they must not be stored,
 * because the config is invalid or an owner pattern failed or ran out of time.
 */
function capturedAll(texts: readonly string[], filters: CaptureFilters, budget: CaptureBudget): string[] | null {
  if (filters === null) return null;
  const startedAt = performance.now();
  const out = runInterruptible(Math.min(budget.ms, budget.until - Date.now()), () => texts.map((text) => filterCapture(text, filters)));
  budget.ms -= performance.now() - startedAt;
  return out ?? null;
}

function captured(text: string | null, filters: CaptureFilters, budget: CaptureBudget): string | null {
  return text === null ? null : (capturedAll([text], filters, budget)?.[0] ?? null);
}

/** Writes the checkpoint and returns the HEAD it read. */
async function writeCheckpoint(ctx: HookContext, cwd: string): Promise<string | null> {
  const filters = captureFiltersOf(ctx);
  const budget = newCaptureBudget();
  const git = ctx.git ?? gitHeadAndBranch(cwd);
  const branch = captured(git.branch, filters, budget);
  const changedFiles = gitChangedFiles(cwd);
  const storedFiles = changedFiles && capturedAll(changedFiles, filters, budget);
  // Last: the longest text, so a slow pattern costs the excerpt and not the facts above.
  const excerpt = captured(lastAssistantMessageOf(ctx), filters, budget);
  const checkpoint: Checkpoint = {
    at: new Date().toISOString(),
    branch,
    head: git.head,
    changedFiles: storedFiles,
    lastAssistantMessageExcerpt: excerpt === null ? null : truncateCapture(excerpt, 500),
  };
  await writeStateFileLocked(sessionFilePath(ctx, ".checkpoint.json"), checkpoint);
  return git.head;
}

/** W2: a mechanical checkpoint before compaction. Never blocks (SPEC 9.2). */
export async function preCompactHandler(ctx: HookContext): Promise<HookResult> {
  if (isFlagOn(ctx.flags, "hooks.checkpoint")) await writeCheckpoint(ctx, cwdOf(ctx));
  return undefined;
}

function latestHandoffAtMs(ctx: HookContext, scopeId: string): number | null {
  const row = ctx.db
    .prepare("SELECT MAX(updated_hlc) AS hlc FROM entries WHERE scope_id = ? AND kind = 'handoff' AND created_by = ?")
    .get(scopeId, ctx.clientId) as { hlc: string | null };
  return row.hlc ? decodeHlc(row.hlc).physical : null;
}

function latestHandoffSummary(ctx: HookContext, scopeId: string): string | null {
  const row = ctx.db
    .prepare("SELECT summary FROM entries WHERE scope_id = ? AND kind = 'handoff' AND created_by = ? ORDER BY updated_hlc DESC LIMIT 1")
    .get(scopeId, ctx.clientId) as { summary: string } | undefined;
  return row?.summary ?? null;
}

function scopeIdOf(ctx: HookContext): string | null {
  if (!ctx.scope) return null;
  const row = ctx.db.prepare("SELECT scope_id FROM scopes WHERE name = ?").get(ctx.scope) as { scope_id: string } | undefined;
  return row?.scope_id ?? null;
}

/** W1: the Stop-hook nudge check (SPEC 9.3), plus a working-tree checkpoint for the drift audit. */
export async function stopHandler(ctx: HookContext): Promise<HookResult> {
  const cwd = cwdOf(ctx);
  const head = await writeCheckpoint(ctx, cwd);
  if (!ctx.scope) return undefined; // nothing to nudge about without a scope
  if (!isFlagOn(ctx.flags, "hooks.nudge")) return undefined; // never blocks; the checkpoint above still ran

  const config = resolveNudgeConfig(ctx.config?.nudge, ctx.scope);
  const path = sessionFilePath(ctx, ".json");
  const prev = stateForScope(readStateFile<SessionState>(path) ?? initialSessionState(ctx.scope, null), ctx.scope);
  const scopeId = scopeIdOf(ctx);
  const stopHookActiveField = ctx.adapter.fields.stopHookActive ? ctx.input[ctx.adapter.fields.stopHookActive] : undefined;

  const obs: StopObservation = {
    now: Date.now(),
    head: headFingerprint(cwd, head),
    latestHandoffAt: scopeId ? latestHandoffAtMs(ctx, scopeId) : null,
    lastAssistantMessage: lastAssistantMessageOf(ctx),
    stopHookActive: stopHookActiveField === true,
  };
  const decision = evaluateStop(prev, obs, config);
  await writeStateFileLocked(path, decision.state);
  return decision.block ? { block: { reason: decision.reason! } } : undefined;
}

/** Reused by `ctxd worker` and the crash sweep, which have a `db` and a `sessionRef` but no `HookContext`. */
export function sessionStartedAtMsFor(db: Database.Database, sessionRef: string): number | null {
  const row = db.prepare("SELECT started_at FROM sessions WHERE session_ref = ?").get(sessionRef) as { started_at: string } | undefined;
  return row ? Date.parse(row.started_at) : null;
}

/**
 * Everything `performSessionEnd` needs, carried either by a fresh `HookContext` (same session,
 * still running) or by a `SessionEndTicket` a detached worker or the crash sweep resolved back
 * into these fields (a different process, no `HookContext` to read from).
 */
export interface SessionEndParams {
  db: Database.Database;
  nodeId: string;
  clientId: string;
  clientName: string;
  sessionRef: string;
  scope: string;
  scopeId: string;
  cwd: string;
  startedAtMs: number | null;
  flags?: Map<string, boolean>;
  /** The session's pools when known (a ticket written by the hook); otherwise resolved from `scope` alone. */
  assumedPools?: readonly string[];
  /** Omitted means none configured; null means the config is invalid. */
  captureFilters?: CaptureFilters;
  /** Shared by a sweep across its sessions; omitted means a fresh one. */
  captureBudget?: CaptureBudget;
}

function buildWriteContext(params: SessionEndParams): WriteContext {
  return {
    db: params.db,
    clock: new HlcClock(params.nodeId),
    nodeId: params.nodeId,
    clientId: params.clientId,
    assumedPools: hookAssumedPools(params),
    flags: params.flags,
  };
}

function latestHandoffSummaryFor(db: Database.Database, scopeId: string, clientId: string): string | null {
  const row = db
    .prepare("SELECT summary FROM entries WHERE scope_id = ? AND kind = 'handoff' AND created_by = ? ORDER BY updated_hlc DESC LIMIT 1")
    .get(scopeId, clientId) as { summary: string } | undefined;
  return row?.summary ?? null;
}

/**
 * W3/SPEC 9.7: the mechanical journal entry plus mechanical claim release, the work a SessionEnd
 * ticket defers onto `ctxd worker` (or, for a ticket a crash left behind, the next crash sweep)
 * rather than running inline in the hook. Never blocks; errors are swallowed (SPEC 9.1, 9.2).
 */
export function performSessionEnd(params: SessionEndParams): void {
  const filters = params.captureFilters === undefined ? [] : params.captureFilters;
  const budget = params.captureBudget ?? newCaptureBudget();
  const git = gitHeadAndBranch(params.cwd);
  const branch = captured(git.branch, filters, budget);
  const head = git.head;
  const changedFiles = gitChangedFiles(params.cwd);
  const durationMinutes = params.startedAtMs !== null ? Math.round((Date.now() - params.startedAtMs) / 60_000) : null;
  // The handoff itself is the agent's and stays as written; this mechanical copy of its summary is filtered.
  const handoffSummary = captured(latestHandoffSummaryFor(params.db, params.scopeId, params.clientId), filters, budget);

  const bodyLines = [
    `Client: ${params.clientName}`,
    durationMinutes !== null ? `Duration: ${durationMinutes} min` : null,
    branch ? `Branch: ${branch}` : null,
    head ? `HEAD: ${head}` : null,
    `Changed files: ${changedFiles?.length ?? "unknown"}`,
    handoffSummary ? `Latest handoff: ${handoffSummary}` : null,
  ].filter((l): l is string => l !== null);

  try {
    writeEntry(buildWriteContext(params), {
      scope: params.scope,
      kind: "journal",
      title: `Session ended: ${params.clientName}`,
      // MJ-AC-2: the day view prints the summary, so name the session rather than deriving it from the body's first line.
      summary: sessionSummary(params.clientName, durationMinutes, changedFiles),
      body: bodyLines.join("\n"),
      significance: "routine",
      tags: ["auto"],
      request_id: newId(),
    } as never);
  } catch {
    // A failed mechanical record is not worth breaking SessionEnd over.
  }

  if (isFlagOn(params.flags, "claims.mechanical_release")) {
    releaseCommittedLeases(params, head, changedFiles !== null && changedFiles.length === 0);
  }
}

/** One-line SessionEnd summary for the journal day view (MJ-AC-2), e.g. `Session ended: claude-code, 42 min, 3 changed files`. */
export function sessionSummary(clientName: string, durationMinutes: number | null, changedFiles: string[] | null): string {
  const duration = durationMinutes !== null ? `${durationMinutes} min` : "duration unknown";
  const files = changedFiles !== null ? `${changedFiles.length} changed ${changedFiles.length === 1 ? "file" : "files"}` : "changed files unknown";
  return `Session ended: ${clientName}, ${duration}, ${files}`;
}

/** Mechanical release (SPEC 7.5.4/9.2): this session's active leases whose work is committed and clean. */
function releaseCommittedLeases(params: SessionEndParams, head: string | null, treeClean: boolean): void {
  if (head === null || !treeClean) return; // unknown HEAD, or uncommitted work: leave the lease active
  const leases = params.db
    .prepare("SELECT task_id, base_head FROM leases WHERE scope_id = ? AND state = 'active' AND session_ref = ?")
    .all(params.scopeId, params.sessionRef) as { task_id: string; base_head: string | null }[];
  for (const lease of leases) {
    if (lease.base_head === null || lease.base_head === head) continue; // no baseline, or no commits since claim
    try {
      handleClaim(buildWriteContext(params), { scope: params.scope, action: "release", task_id: lease.task_id, ttl_minutes: 120, session: params.sessionRef });
    } catch {
      // A failed mechanical release is not worth breaking SessionEnd over; the claim just stays active.
    }
  }
}

export interface SessionEndTicket {
  kind: "session-end";
  sessionRef: string;
  clientName: string;
  scope: string;
  cwd: string;
  createdAt: string;
  /** The session's pools as the hook resolved them; absent in tickets written before issue 286. */
  assumedPools?: string[];
  /** The config was invalid when the hook ran: captured text stays out, whatever the config says later (TS-15). */
  suppressCapture?: true;
}

/**
 * A ticket's pools, honored only while they are still an issued persona of the client (a revoked
 * persona, or a hand-edited ticket, gets `_me`-only); undefined for a ticket that carries none.
 */
export function ticketPools(db: Database.Database, clientId: string, pools: unknown): string[] | undefined {
  if (pools === undefined) return undefined;
  if (!Array.isArray(pools) || !pools.every((p): p is string => typeof p === "string")) return [];
  const sorted = [...new Set(pools)].sort();
  return isPersonaIssued(db, clientId, sorted) ? sorted : [];
}

/**
 * Resolves a ticket's client/scope names back to ids and calls `performSessionEnd`. Shared by
 * `ctxd worker` (src/cli/worker.ts) and the crash sweep's own leftover-ticket pass
 * (src/hooks/crashSweep.ts), neither of which has a `HookContext` to read ids from directly.
 */
export function applySessionEndTicket(
  db: Database.Database,
  nodeId: string,
  ticket: SessionEndTicket,
  flags?: Map<string, boolean>,
  captureFilters?: CaptureFilters,
  captureBudget?: CaptureBudget,
): void {
  const client = db.prepare("SELECT client_id FROM clients WHERE name = ?").get(ticket.clientName) as { client_id: string } | undefined;
  if (!client) return; // the client was revoked or removed since the ticket was written: no one to attribute the work to
  const scopeRow = db.prepare("SELECT scope_id FROM scopes WHERE name = ?").get(ticket.scope) as { scope_id: string } | undefined;
  if (!scopeRow) return; // the scope no longer exists: nothing to write into
  performSessionEnd({
    db,
    nodeId,
    clientId: client.client_id,
    clientName: ticket.clientName,
    sessionRef: ticket.sessionRef,
    scope: ticket.scope,
    scopeId: scopeRow.scope_id,
    cwd: ticket.cwd,
    startedAtMs: sessionStartedAtMsFor(db, ticket.sessionRef),
    flags,
    assumedPools: ticketPools(db, client.client_id, ticket.assumedPools),
    captureFilters: ticket.suppressCapture ? null : captureFilters,
    captureBudget,
  });
  recordRecovery(db, "session-end", ticket.sessionRef, client.client_id); // the release above may have left no claim (HK-13)
}

/** `sessions/<sessionRef>.<createdAtMs>.ticket.json`: creation time in the file name (SPEC 9.10 bullet 3). */
export function sessionEndTicketPath(dataDir: string, sessionRef: string, createdAtMs: number): string {
  if (!isSafeSessionRef(sessionRef)) throw new Error("unsafe session ref");
  return join(dataDir, "sessions", `${sessionRef.replace(":", "-")}.${createdAtMs}.ticket.json`);
}

/**
 * Spawns `ctxd worker <ticket>` detached (new session, stdio closed, unref'd so this process can
 * exit without waiting for it) against the exact binary and node runtime already running this
 * hook (`process.argv[1]`/`process.execPath`, the same technique `src/cli/service.ts` uses for
 * launchd, rather than a `PATH` lookup).
 */
export function spawnWorker(ticketPath: string, dataDir: string, configPath: string): void {
  const args = ["worker", ticketPath, "--data-dir", dataDir, ...(configPath ? ["--config", configPath] : [])];
  spawn(process.execPath, [process.argv[1]!, ...args], { detached: true, stdio: "ignore" }).unref();
}

/**
 * W3/SPEC 9.7: writes the SessionEnd work ticket and spawns a detached `ctxd worker` for it,
 * instead of doing the work inline, since it does not reliably fit the adapter's own time budget.
 * `spawnFn` is overridable only for tests; production dispatch always uses the real `spawnWorker`.
 */
export async function sessionEndHandler(ctx: HookContext, spawnFn: typeof spawnWorker = spawnWorker): Promise<HookResult> {
  if (!ctx.scope) return undefined;
  const createdAtMs = Date.now();
  const ticket: SessionEndTicket = {
    kind: "session-end",
    sessionRef: ctx.sessionRef,
    clientName: ctx.clientName,
    scope: ctx.scope,
    cwd: cwdOf(ctx),
    createdAt: new Date(createdAtMs).toISOString(),
    assumedPools: hookAssumedPools(ctx),
    ...(captureFiltersOf(ctx) === null ? { suppressCapture: true as const } : {}),
  };
  const path = sessionEndTicketPath(ctx.dataDir, ctx.sessionRef, createdAtMs);
  await writeStateFileLocked(path, ticket);
  spawnFn(path, ctx.dataDir, ctx.configPath ?? "");
  return undefined;
}

/**
 * CL-8, LLD Claims v3 7.5.3: a tool call in the session that holds a live claim keeps it alive.
 * Stops when `hasTime` says the hook's budget is used up. Never throws: a failed renewal leaves the
 * claim as it was.
 */
export function renewClaimActivity(ctx: HookContext, hasTime: () => boolean): void {
  if (!isFlagOn(ctx.flags, "claims.activity_renewal")) return;
  try {
    renewClaimsByActivity(writeCtxOf(ctx), ctx.sessionRef, hasTime);
  } catch {
    // Best effort (SPEC 9.1): the next tool call tries again.
  }
}

const GIT_COMMIT_COMMAND = /^\s*git\s+(?:-C\s+\S+\s+)?commit\b/;

function alreadyJournaled(ctx: HookContext, sha: string): boolean {
  const row = ctx.db.prepare("SELECT 1 FROM relations WHERE type = 'points_to' AND target = ? AND removed_event IS NULL LIMIT 1").get(`commit:${sha}`);
  return row !== undefined;
}

/**
 * W4: if the Bash command was a `git commit` invocation and HEAD now carries a commit this scope
 * hasn't journaled yet, record it. There is no tool-result field in the hook input to check the
 * command's exit status directly (SPEC 9.2 says "successful"), so "a new, not-yet-journaled
 * commit exists at HEAD" is used as the success signal instead: it only ever journals a commit
 * that actually landed, which is the property that matters here.
 */
export function postToolUseHandler(ctx: HookContext): HookResult {
  if (!ctx.scope) return undefined;
  const toolName = ctx.adapter.fields.toolName ? ctx.input[ctx.adapter.fields.toolName] : undefined;
  if (toolName !== "Bash" && toolName !== "bash") return undefined;
  const toolInput = ctx.adapter.fields.toolInput ? (ctx.input[ctx.adapter.fields.toolInput] as Record<string, unknown> | undefined) : undefined;
  const command = toolInput?.command;
  if (typeof command !== "string" || !GIT_COMMIT_COMMAND.test(command)) return undefined;

  const cwd = cwdOf(ctx);
  const commit = latestCommit(cwd);
  if (!commit || alreadyJournaled(ctx, commit.sha)) return undefined;
  const filters = captureFiltersOf(ctx);
  const budget = newCaptureBudget();
  const subject = captured(commit.subject, filters, budget);
  if (subject === null) return undefined; // it could not be filtered, and the entry is nothing without it
  const files = captured(latestCommitFiles(cwd).join("\n"), filters, budget);
  try {
    writeEntry(writeCtxOf(ctx), {
      scope: ctx.scope,
      kind: "journal",
      title: subject,
      // MJ-AC-2: the day view shows the commit subject, not its first changed file. An empty subject
      // (--allow-empty-message) falls back to the derived summary; summaries are at most 200 characters.
      summary: subject ? truncateCapture(subject, 200, "…") : undefined,
      body: files === null ? "(file list not captured)" : files || "(no file list)",
      significance: "routine",
      tags: ["auto"],
      links: [{ type: "points_to", ref: `commit:${commit.sha}` }],
      request_id: newId(),
    } as never);
  } catch {
    // A failed mechanical record is not worth breaking PostToolUse over.
  }
  return undefined;
}
