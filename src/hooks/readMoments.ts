/**
 * Read moments R1 to R5 (PRD-hooks-v5 section 7.2, SPEC v6 9.1's SessionStart and SubagentStart
 * rows): a brief injected at SessionStart (startup, resume, fork, compact, clear) and
 * SubagentStart. Reuses `assembleBrief` (src/brief/assemble.ts), the same engine behind
 * `ctxd brief` and the context_brief MCP tool, so a hook-injected brief and a manually requested
 * one are always built the same way.
 *
 * `assembleBrief`'s `micro` size (used here for resume, fork, compact and clear) is what R2 to R4
 * ask for, including the latest handoff (R3). R2 adds the entries changed since the session's last
 * read (`changesSection`). Every brief injected here adds one tool_metrics row (BS-20).
 *
 * Deferred, not silently skipped:
 * - R7 (prompt-time hints on UserPromptSubmit) now has a handler (`promptSearchHandler`, below),
 *   gated by the `hooks.prompt_search` flag (M3 slice 1, PRD-feature-flags-v1); the flag is the
 *   per-machine enable switch, still off by default since it costs tokens on every turn.
 *
 * assumedPools is the session persona the `ctxd mcp` launcher also chooses (src/access/persona.ts,
 * HK-23): CTXD_POOL, else the pools granting the scope, used only when that persona has an issued
 * token. A hook call presents no bearer token to resolve by hash the way the MCP server's auth.ts
 * does, so it reads the same choice from the store. A persona with no issued token falls back to
 * [] (SPEC v6 section 3: _me-only), as the launcher falls back to the plain token.
 *
 * An unassigned agent (in no pool) starting a session in a scope it cannot read gets a brief
 * built from global _me, headed by the unassigned notice, instead of the unavailable fallback
 * (PA-AC-9, PRD-pools-access-v4 PA-3).
 */
import { HlcClock } from "../core/hlc.js";
import { assembleBriefParts, fitBrief, recordBriefed, type BriefInput, type BriefSection } from "../brief/assemble.js";
import { composeBriefText, cutToFit, dropSectionsToFit } from "../brief/budget.js";
import { runSearch } from "../search/fts.js";
import { loadAccessSnapshot } from "../store/snapshot.js";
import { clientInfoOf, isHiddenProposedSkill, loadScopeInfos, sessionWorkingSet, type EntryRow } from "../tools/support.js";
import { estimateTokens } from "../core/tokens.js";
import { nowIso } from "../core/time.js";
import { formatRef } from "../model/refs.js";
import { accessLevel, atLeast, poolsOf } from "../access/level.js";
import { recordAccessDenied } from "../store/rejections.js";
import type { RequestContext } from "../server/context.js";
import type { Vendor } from "../core/kinds.js";
import type { HookContext, HookResult } from "../cli/hook.js";
import { hookAssumedPools } from "../access/persona.js";
import { isFlagOn } from "../config/flags.js";
import { kindsForRefs, recordSources, refsForEntryIds } from "./sourcesCard.js";

/** SPEC v6 9.1's stated SessionStart fallback text, used for any failure building the brief. */
const UNAVAILABLE_NOTICE = "ctxd unavailable; proceeding without shared context.";

/** PA-AC-9's unassigned notice, put first in an unassigned agent's SessionStart brief, with the one line on how to assign it (PRD-pools-access-v4 section 5). */
export function unassignedNotice(clientName: string): string {
  return `This agent is unassigned (in no pool), so only global _me is shared with it; its writes are held for the owner's review. To assign it: ctxd pool add-member <pool> ${clientName}`;
}

function requestContextOf(ctx: HookContext): RequestContext {
  const row = ctx.db.prepare("SELECT vendor FROM clients WHERE client_id = ?").get(ctx.clientId) as { vendor: Vendor } | undefined;
  return {
    db: ctx.db,
    clock: new HlcClock(ctx.nodeId),
    nodeId: ctx.nodeId,
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    vendor: row?.vendor ?? "other",
    assumedPools: hookAssumedPools(ctx),
    flags: ctx.flags,
  };
}

/** HK-21: the notice for an agent that is in pools, none of which makes this project readable to the session (PRD-pools-access-v4 section 6). */
const OUT_OF_POOL_NOTICE = "This project's context is not available to this agent.";

/**
 * The notice to lead with when the client cannot read the existing scope `scopeName`: unassigned
 * for a client in no pool (PA-AC-9), otherwise out of pool (HK-21, recorded as a denied brief for
 * PA-AC-1). Null when it can read it, a temporary grant included, or the scope is unknown, which
 * keeps the unavailable fallback.
 */
function noAccessNotice(ctx: HookContext, rc: RequestContext, scopeName: string): string | null {
  const found = loadScopeInfos(ctx.db).find(({ row }) => row.name === scopeName);
  if (!found) return null;
  const client = clientInfoOf(rc);
  const snapshot = loadAccessSnapshot(ctx.db);
  if (atLeast(accessLevel(client, found.info, snapshot, Date.now(), rc.assumedPools), "read")) return null;
  if (poolsOf(client, snapshot).length === 0) return unassignedNotice(ctx.clientName);
  recordAccessDenied(ctx.db, ctx.clientId, found.row.scope_id, "context_brief");
  return OUT_OF_POOL_NOTICE;
}

/** The changes section's own cap, so a long absence cannot crowd out the rest of the micro brief. */
const CHANGES_MAX_CHARS = 1000;
const CHANGES_TITLE_CHARS = 80;
/** The handoff's priority, and placed after it, so under a tight budget the changes are dropped first. */
const CHANGES_PRIORITY = 5;

/**
 * R2: the working set's entries changed after `since`, newest first, as ref, kind, status and
 * title. Lists only what this client may read, and no purged, retired, quarantined or hidden
 * proposed skill entry. A flagged entry stays out until a human unflags it, even after an edit
 * (#284); its open signal is what names it. `section` is absent when nothing changed or no line
 * fits; `cut` is true when a line was left out or a title shortened.
 */
function changesSection(rc: RequestContext, scopeName: string, since: string, maxChars: number): { section?: BriefSection; cut: boolean } {
  const scopes = loadScopeInfos(rc.db);
  const named = scopes.find(({ row }) => row.name === scopeName);
  if (!named) return { cut: false };
  const client = clientInfoOf(rc);
  const snapshot = loadAccessSnapshot(rc.db);
  const names = new Map(
    scopes
      .filter(({ info }) => atLeast(accessLevel(client, info, snapshot, Date.now(), rc.assumedPools), "read"))
      .map(({ row }) => [row.scope_id, row.name]),
  );
  const ids = sessionWorkingSet(rc.db, rc, named.row.scope_id).filter((id) => names.has(id));
  if (ids.length === 0) return { cut: false };
  // Candidates come newest first from the entries_scope_kind index alone, and each one's title is
  // read only when it is reached, so a large import costs neither its bodies nor its every title.
  const candidates = rc.db
    .prepare(
      `SELECT e.rowid AS row_id, e.scope_id, e.kind, e.status FROM entries e WHERE e.scope_id IN (${ids.map(() => "?").join(",")})
       AND e.updated_hlc > ? AND e.status NOT IN ('flagged','superseded','archived','deleted','quarantined')
       ORDER BY e.updated_hlc DESC`,
    )
    .iterate(...ids, since) as IterableIterator<Pick<EntryRow, "scope_id" | "kind" | "status"> & { row_id: number }>;
  const detail = rc.db.prepare(
    `SELECT e.entry_id, e.title, e.created_by, e.purged_at,
       EXISTS (SELECT 1 FROM flags f WHERE f.entry_id = e.entry_id AND f.problem = 'unsafe' AND f.resolved IS NULL) AS unsafe
     FROM entries e WHERE e.rowid = ?`,
  );

  const heading = "Changed since your last read:";
  const more = "(more: older changes not shown; use context_search)";
  const shown: { id: string; line: string }[] = [];
  let used = heading.length;
  let cut = false;
  for (const candidate of candidates) {
    const row = detail.get(candidate.row_id) as Pick<EntryRow, "entry_id" | "title" | "created_by" | "purged_at"> & { unsafe: number };
    if (row.purged_at !== null || row.unsafe || isHiddenProposedSkill(rc, { ...candidate, created_by: row.created_by })) continue;
    let title = row.title.replace(/\s+/g, " ");
    if (title.length > CHANGES_TITLE_CHARS) {
      title = `${title.slice(0, CHANGES_TITLE_CHARS - 1)}…`;
      cut = true;
    }
    const line = `- ${formatRef(names.get(candidate.scope_id)!, row.entry_id)} | ${candidate.kind} | ${candidate.status} | ${title}`;
    shown.push({ id: row.entry_id, line });
    used += line.length + 1;
    if (used > maxChars) break; // one line too many: enough to know the list is cut
  }
  const over = used > maxChars;
  while (over && shown.length > 0 && used + more.length + 1 > maxChars) used -= shown.pop()!.line.length + 1;
  if (shown.length === 0) return { cut: cut || over };
  const text = [heading, ...shown.map(({ line }) => line), ...(over ? [more] : [])].join("\n");
  return { section: { priority: CHANGES_PRIORITY, text, entryIds: shown.map(({ id }) => id) }, cut: cut || over };
}

/**
 * BS-20: one tool_metrics row for an injected brief (contract 8.5), gated by the `metering` flag.
 * It never waits for a write lock and never throws, so metering cannot cost the session its brief.
 */
function recordBriefMetric(ctx: HookContext, scopeName: string, text: string, truncated: boolean): void {
  if (!text || !isFlagOn(ctx.flags, "metering")) return;
  try {
    const busyTimeout = ctx.db.pragma("busy_timeout", { simple: true }) as number;
    ctx.db.pragma("busy_timeout = 0");
    try {
      ctx.db
        .prepare(
          `INSERT INTO tool_metrics (at, client_id, tool, scope_id, chars, est_tokens, truncated)
           VALUES (?, ?, ?, (SELECT scope_id FROM scopes WHERE name = ?), ?, ?, ?)`,
        )
        .run(nowIso(), ctx.clientId, `hook:${ctx.event}`, scopeName, text.length, estimateTokens(text), truncated ? 1 : 0);
    } finally {
      ctx.db.pragma(`busy_timeout = ${busyTimeout}`);
    }
  } catch {
    // a lost metrics row is the only cost
  }
}

/** The client's own source/trigger field for this SessionStart call, or "startup" when absent. */
function sessionStartVariant(ctx: HookContext): string {
  const source = ctx.adapter.fields.source ? ctx.input[ctx.adapter.fields.source] : undefined;
  const trigger = ctx.adapter.fields.trigger ? ctx.input[ctx.adapter.fields.trigger] : undefined;
  const value = source ?? trigger;
  return typeof value === "string" ? value : "startup";
}

/**
 * BS-AC-5, SPEC 11.1's hard cap for hook injection: drop whole sections from the lowest priority
 * upward until the text fits `maxChars`; notices and open signals are never dropped. The header
 * is the brief's metadata, not body text, so it never counts against the cap. Only when the
 * protected part alone is over the cap is it cut, marker included, so the result never exceeds it.
 */
export function fitSessionStartBrief(
  notices: readonly string[],
  sections: readonly BriefSection[],
  maxChars: number,
): { text: string; kept: BriefSection[] } {
  const kept = dropSectionsToFit(notices, sections, maxChars);
  return { text: cutToFit(composeBriefText(notices, kept), maxChars), kept };
}

/**
 * R1 to R4: a brief sized by SessionStart variant, fitted to the configured character budget by dropping low-priority sections (BS-AC-5).
 * `briefedOut` receives the ids of the entries in the sections and notices actually delivered, for the sources-used card (HK-20).
 */
export function sessionStartBrief(ctx: HookContext, briefedOut?: string[]): HookResult {
  if (!ctx.scope) return ctx.scopeNotice ? { text: ctx.scopeNotice } : undefined;
  const size: BriefInput["size"] = sessionStartVariant(ctx) === "startup" ? "normal" : "micro";
  const maxChars = ctx.config?.hooks.session_start_max_chars ?? ctx.adapter.limits.sessionStartMaxChars ?? 9500;
  try {
    const rc = requestContextOf(ctx);
    let scope = ctx.scope;
    let lead: string[] = [];
    let briefContext = rc;
    const noAccess = noAccessNotice(ctx, rc, ctx.scope);
    if (noAccess !== null) {
      lead = [noAccess];
      briefContext = { ...rc, assumedPools: [] }; // global _me only: no pool profile
      const meName = loadScopeInfos(ctx.db).find(({ info }) => info.kind === "me")?.row.name;
      if (!meName) {
        const { text } = fitSessionStartBrief(lead, [], maxChars);
        recordBriefMetric(ctx, ctx.scope, text, text !== composeBriefText(lead, []));
        return { text };
      }
      scope = meName;
    }
    const session = { ref: ctx.sessionRef, source: sessionStartVariant(ctx), previousSeenHlc: ctx.lastReadHlc, dataDir: ctx.dataDir };
    const { notices, noticeItems, sections, truncated, noticesTruncated } = assembleBriefParts(briefContext, { scope, size, session });
    let changes: ReturnType<typeof changesSection> = { cut: false };
    try {
      if (ctx.lastReadHlc) changes = changesSection(briefContext, scope, ctx.lastReadHlc, Math.min(CHANGES_MAX_CHARS, maxChars));
    } catch {
      // the normal brief is still worth injecting
    }
    const all = changes.section ? [...sections, changes.section].sort((a, b) => a.priority - b.priority) : sections;
    const { text, kept } = fitSessionStartBrief([...lead, ...notices], all, maxChars);
    recordBriefMetric(ctx, scope, text, truncated || noticesTruncated || changes.cut || text !== composeBriefText([...lead, ...notices], all));
    // A very small cap can cut the notices too; one that is not there whole was not delivered.
    const delivered = [...noticeItems.filter((n) => text.includes(n.text)), ...kept];
    recordBriefed(ctx.db, delivered);
    for (const { entryIds } of delivered) briefedOut?.push(...entryIds);
    return { text };
  } catch {
    return { text: UNAVAILABLE_NOTICE };
  }
}

/** SessionStart with the sources-used card (HK-20): the brief, then its entries recorded toward the first answer's card when `hooks.sources_card` is on. */
export async function sessionStartBriefWithSources(ctx: HookContext): Promise<HookResult> {
  if (!isFlagOn(ctx.flags, "hooks.sources_card")) return sessionStartBrief(ctx);
  const briefed: string[] = [];
  const result = sessionStartBrief(ctx, briefed);
  try {
    // lockWaitMs 0: on contention the card loses these refs, but the brief never waits on it.
    await recordSources(ctx.dataDir, ctx.sessionRef, refsForEntryIds(ctx.db, briefed), Date.now(), 0);
  } catch {
    // a failed kind lookup only costs the card; the brief is unaffected
  }
  return result;
}

/** R5: a micro brief so a spawned subagent follows the same conventions; skips silently on failure (its own stated fallback, unlike R1's notice). */
export function subagentStartBrief(ctx: HookContext): HookResult {
  if (!ctx.scope) return undefined;
  try {
    const { result, truncated } = fitBrief(requestContextOf(ctx), { scope: ctx.scope, size: "micro" }, false);
    recordBriefMetric(ctx, ctx.scope, result.brief, truncated);
    return result.brief ? { text: result.brief } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A fixed English stop-word list used only for R7 prompt hints. Technical words such as "file"
 * and "test" are kept off it on purpose, since they are often what a prompt is about.
 */
const PROMPT_STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "the",
  "i", "me", "my", "we", "us", "our", "you", "your", "he", "him", "his", "she", "her", "it", "its", "they", "them", "their", "this", "that", "these", "those", "who", "whom", "whose", "which", "what",
  "about", "after", "at", "before", "between", "by", "for", "from", "in", "into", "of", "off", "on", "onto", "out", "over", "through", "to", "under", "until", "up", "via", "with", "within", "without",
  "am", "is", "are", "was", "were", "be", "been", "being", "do", "does", "did", "have", "has", "had", "can", "could", "will", "would", "shall", "should", "may", "might", "must",
  "please", "pls", "help",
  "s", "t", "d", "m", "ll", "re", "ve", "don", "doesn", "didn", "isn", "aren", "wasn", "couldn", "wouldn", "shouldn",
]);

/**
 * A raw prompt's word tokens, space-separated and capped so a long prompt stays cheap. runSearch
 * quotes each word itself; R7 passes `anyWord` so they are OR'd. Pre-quoting and joining with
 * " OR " here was re-quoted by runSearch into an AND of every word plus a literal "OR" (#316).
 * Stop words are dropped before the cap so they cannot use it up or match unrelated entries; a
 * prompt made only of stop words gives null, so no search runs (#331).
 */
function promptWords(prompt: string): string | null {
  const words = prompt.match(/[\p{L}\p{N}_]+/gu)?.filter((word) => !PROMPT_STOP_WORDS.has(word.toLowerCase())).slice(0, 8) ?? [];
  return words.length === 0 ? null : words.join(" ");
}

/** R7: up to 3 matching entry titles as a search hint on each prompt (PRD-hooks-v5 section 7.2), gated by `hooks.prompt_search`. Skips silently (its own stated fallback) on anything short of a match. */
export async function promptSearchHandler(ctx: HookContext): Promise<HookResult> {
  if (!ctx.scope) return undefined;
  const promptField = ctx.adapter.fields.prompt ? ctx.input[ctx.adapter.fields.prompt] : undefined;
  const query = typeof promptField === "string" ? promptWords(promptField) : null;
  if (!query) return undefined;
  try {
    // The hint prints only refs and titles, so max_tokens is the schema maximum: a smaller budget, measured on full results, would drop titles.
    const result = await runSearch(requestContextOf(ctx), { scope: ctx.scope, query, limit: 3, max_tokens: 4000, include_proposed: false, anyWord: true });
    if (result.results.length === 0) return undefined;
    // lockWaitMs 0, as at SessionStart: the hint is on the prompt's critical path, the card is not.
    if (isFlagOn(ctx.flags, "hooks.sources_card")) await recordSources(ctx.dataDir, ctx.sessionRef, kindsForRefs(ctx.db, result.results.map((r) => r.ref)), Date.now(), 0);
    return { text: result.results.map((r) => `${r.ref} ${r.title}`).join("\n") };
  } catch {
    return undefined;
  }
}
