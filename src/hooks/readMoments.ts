/**
 * Read moments R1 to R5 (PRD-hooks-v5 section 7.2, SPEC v6 9.1's SessionStart and SubagentStart
 * rows): a brief injected at SessionStart (startup, resume, fork, compact, clear) and
 * SubagentStart. Reuses `assembleBrief` (src/brief/assemble.ts), the same engine behind
 * `ctxd brief` and the context_brief MCP tool, so a hook-injected brief and a manually requested
 * one are always built the same way.
 *
 * Deferred, not silently skipped:
 * - R2's "plus anything that changed since the session last read" needs a per-session read
 *   cursor that nothing writes yet. `assembleBrief`'s `micro` size (used here for resume, fork,
 *   compact and clear) is otherwise exactly what R2 to R4 ask for, including the latest handoff
 *   (R3): its own section 5 includes that regardless of size, with no extra wiring needed here.
 * - R7 (prompt-time hints on UserPromptSubmit) now has a handler (`promptSearchHandler`, below),
 *   gated by the `hooks.prompt_search` flag (M3 slice 1, PRD-feature-flags-v1); the flag is the
 *   per-machine enable switch, still off by default since it costs tokens on every turn.
 *
 * assumedPools is resolved from the client's own issued persona token (store/snapshot.ts's
 * resolveAssumedPools), not hardcoded to []: a hook call presents no bearer token to resolve by
 * hash the way the MCP server's auth.ts does, but `ctxd persona issue <client> <pool>` is exactly
 * how a client is meant to be given pool-granted scopes in the first place, hooks included. A
 * client nobody has issued a persona for falls back to [] (SPEC v6 section 3: _me-only), matching
 * a plain token with no persona.
 *
 * An unassigned agent (in no pool) starting a session in a scope it cannot read gets a brief
 * built from global _me, headed by the unassigned notice, instead of the unavailable fallback
 * (PA-AC-9, PRD-pools-access-v4 PA-3).
 */
import { HlcClock } from "../core/hlc.js";
import { assembleBrief, assembleBriefParts, recordBriefed, type BriefInput, type BriefSection } from "../brief/assemble.js";
import { runSearch } from "../search/fts.js";
import { loadAccessSnapshot, resolveAssumedPools } from "../store/snapshot.js";
import { loadScopeInfos } from "../tools/support.js";
import { accessLevel, atLeast, poolsOf, type ClientInfo } from "../access/level.js";
import type { RequestContext } from "../server/context.js";
import type { Vendor } from "../core/kinds.js";
import type { HookContext, HookResult } from "../cli/hook.js";
import { kindsForRefs, recordSources } from "./sourcesCard.js";
import { findRefs } from "../model/refs.js";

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
    assumedPools: resolveAssumedPools(ctx.db, ctx.clientId),
  };
}

/**
 * True when the client is in no pool and cannot read the existing scope `scopeName` (PA-AC-9).
 * An unknown scope returns false, so it keeps the unavailable fallback; a client in no pool that
 * holds a temporary grant on the scope can read it and keeps its normal brief.
 */
function unassignedWithoutAccess(ctx: HookContext, rc: RequestContext, scopeName: string): boolean {
  const found = loadScopeInfos(ctx.db).find(({ row }) => row.name === scopeName);
  if (!found) return false;
  const row = ctx.db.prepare("SELECT tags FROM clients WHERE client_id = ?").get(rc.clientId) as { tags: string } | undefined;
  const tags = row ? (JSON.parse(row.tags) as string[]) : [];
  const client: ClientInfo = { id: rc.clientId, vendor: rc.vendor, tags };
  const snapshot = loadAccessSnapshot(ctx.db);
  return poolsOf(client, snapshot).length === 0 && !atLeast(accessLevel(client, found.info, snapshot, Date.now(), rc.assumedPools), "read");
}

/** The client's own source/trigger field for this SessionStart call, or "startup" when absent. */
function sessionStartVariant(ctx: HookContext): string {
  const source = ctx.adapter.fields.source ? ctx.input[ctx.adapter.fields.source] : undefined;
  const trigger = ctx.adapter.fields.trigger ? ctx.input[ctx.adapter.fields.trigger] : undefined;
  const value = source ?? trigger;
  return typeof value === "string" ? value : "startup";
}

/** SPEC 11.1 priorities 1 to 3 (header, notices, open signals) are never dropped. */
const LAST_PROTECTED_PRIORITY = 3;
const CUT_MARKER = "\n…";

function composeBriefText(notices: readonly string[], sections: readonly BriefSection[]): string {
  return [notices.join(" "), ...sections.map((s) => s.text)].filter((s) => s.length > 0).join("\n\n");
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
  const kept = [...sections];
  let text = composeBriefText(notices, kept);
  while (text.length > maxChars) {
    const droppable = kept.filter((s) => s.priority > LAST_PROTECTED_PRIORITY);
    if (droppable.length === 0) break;
    const lowest = droppable.reduce((a, b) => (b.priority >= a.priority ? b : a));
    kept.splice(kept.indexOf(lowest), 1);
    text = composeBriefText(notices, kept);
  }
  if (text.length > maxChars) {
    text = maxChars > CUT_MARKER.length ? `${text.slice(0, maxChars - CUT_MARKER.length)}${CUT_MARKER}` : text.slice(0, Math.max(0, maxChars));
  }
  return { text, kept };
}

/** R1 to R4: a brief sized by SessionStart variant, fitted to the configured character budget by dropping low-priority sections (BS-AC-5). */
export function sessionStartBrief(ctx: HookContext): HookResult {
  if (!ctx.scope) return ctx.scopeNotice ? { text: ctx.scopeNotice } : undefined;
  const size: BriefInput["size"] = sessionStartVariant(ctx) === "startup" ? "normal" : "micro";
  const maxChars = ctx.config?.hooks.session_start_max_chars ?? ctx.adapter.limits.sessionStartMaxChars ?? 9500;
  try {
    const rc = requestContextOf(ctx);
    let scope = ctx.scope;
    let lead: string[] = [];
    if (unassignedWithoutAccess(ctx, rc, ctx.scope)) {
      lead = [unassignedNotice(ctx.clientName)];
      const meName = loadScopeInfos(ctx.db).find(({ info }) => info.kind === "me")?.row.name;
      if (!meName) return { text: fitSessionStartBrief(lead, [], maxChars).text };
      scope = meName;
    }
    const { notices, sections } = assembleBriefParts(rc, { scope, size });
    const { text, kept } = fitSessionStartBrief([...lead, ...notices], sections, maxChars);
    recordBriefed(ctx.db, kept);
    return { text };
  } catch {
    return { text: UNAVAILABLE_NOTICE };
  }
}

/** R5: a micro brief so a spawned subagent follows the same conventions; skips silently on failure (its own stated fallback, unlike R1's notice). */
export function subagentStartBrief(ctx: HookContext): HookResult {
  if (!ctx.scope) return undefined;
  try {
    const result = assembleBrief(requestContextOf(ctx), { scope: ctx.scope, size: "micro" }) as { brief: string };
    return result.brief ? { text: result.brief } : undefined;
  } catch {
    return undefined;
  }
}

/** A raw prompt turned into a safe FTS5 query: word tokens OR'd together, capped so a long prompt stays cheap. */
function ftsQueryFromPrompt(prompt: string): string | null {
  const words = prompt.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 8) ?? [];
  if (words.length === 0) return null;
  return words.map((w) => `"${w.replace(/"/g, '""')}"`).join(" OR ");
}

/** R7: up to 3 matching entry titles as a search hint on each prompt (PRD-hooks-v5 section 7.2), gated by `hooks.prompt_search`. Skips silently (its own stated fallback) on anything short of a match. */
export async function promptSearchHandler(ctx: HookContext): Promise<HookResult> {
  if (!ctx.scope) return undefined;
  const promptField = ctx.adapter.fields.prompt ? ctx.input[ctx.adapter.fields.prompt] : undefined;
  const query = typeof promptField === "string" ? ftsQueryFromPrompt(promptField) : null;
  if (!query) return undefined;
  try {
    const result = await runSearch(requestContextOf(ctx), { scope: ctx.scope, query, limit: 3, max_tokens: 200, include_proposed: false });
    if (result.results.length === 0) return undefined;
    return { text: result.results.map((r) => `${r.ref} ${r.title}`).join("\n") };
  } catch {
    return undefined;
  }
}

/** R1 to R4 with sources recording (HK-20): a brief sized by SessionStart variant, with any ctxd references in it recorded to the session's sources file. */
export async function sessionStartBriefWithSources(ctx: HookContext): Promise<HookResult> {
  const result = sessionStartBrief(ctx);
  if (result?.text && result.text !== UNAVAILABLE_NOTICE) {
    try {
      const refs = findRefs(result.text);
      if (refs.length > 0) {
        const refStrs = refs.map((r) => `ctxd:${r.scope}/${r.id}`);
        await recordSources(ctx.dataDir, ctx.sessionRef, kindsForRefs(ctx.db, refStrs));
      }
    } catch {
      // never break a hook over sources recording
    }
  }
  return result;
}
