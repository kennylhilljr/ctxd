import type Database from "better-sqlite3";
import { accessLevel, atLeast } from "../access/level.js";
import { loadAccessSnapshot } from "../store/snapshot.js";
import { recordAccessDenied } from "../store/rejections.js";
import { isFlagOn } from "../config/flags.js";
import { CtxdError } from "../core/errors.js";
import { nowIso } from "../core/time.js";
import { peerLastSyncs, syncFreshness } from "../sync/freshness.js";
import { parseSkill, catalogLine, buildCatalog } from "../skills/skillmd.js";
import { formatRef, parseRef } from "../model/refs.js";
import { intentOverlaps, type OverlapPair } from "../claims/intent.js";
import {
  entryColumns,
  entryImportance,
  bumpBriefed,
  hlcToMs,
  clientInfoOf,
  clientName,
  loadScopeInfos,
  sessionWorkingSet,
  type EntryRow,
} from "../tools/support.js";
import { resolveSupersededBy } from "../tools/get.js";
import type { RecoveryIntent } from "../hooks/sessions.js";
import { readCheckpoint } from "../hooks/checkpoint.js";
import { commitPointerChangedFiles } from "../store/claim.js";
import { encodeHlc } from "../core/hlc.js";
import type { RequestContext } from "../server/context.js";
import { cutToFit, dropSectionsToFit } from "./budget.js";

/**
 * context_brief (SPEC v6 section 11.1): a deterministic, priority-ordered, token-budgeted brief
 * for a scope. Sections are filled in priority order until their own soft cap is spent; lists use
 * each entry's summary line, never its body (bodies are for the pinned brief and handoffs only).
 *
 * Carried forward from earlier milestones, still open:
 * - The brief's own "session" value depends on a session ref reaching this call; nothing between
 *   the hook dispatcher and the MCP tool layer threads one into `RequestContext` yet, so this
 *   stays `null` (not a sync concern, out of scope for M3 slice 7).
 * - Notices (LLD briefs-search 11.1) come in this order: interrupted work, lost or taken-over claims,
 *   overlaps, drift, superseded decisions, conflicts, the proposed count and stale sync. The LLD
 *   gives no end time for the claim notices, so they stop after NOTICE_WINDOW_MS here.
 * - BASE_CHARS below is SPEC 11.1's character budget for a plain context_brief tool call. Section
 *   soft caps add up to the whole budget before headings, hints and notices, so assembleBrief
 *   enforces the total by dropping whole sections, lowest priority first (BS-AC-1, src/brief/budget.ts).
 *   The SessionStart hook applies its own configured cap instead (session_start_max_chars, BS-AC-5).
 */

export interface BriefInput {
  scope: string;
  size: "micro" | "normal" | "full";
  /** The SessionStart hook's session, for the interrupted-work notice (BS-3); a tool call has none. */
  session?: {
    ref: string;
    /** SessionStart's source: "startup", "resume", "compact" and so on. */
    source: string;
    /** When a resumed session was last seen before this start. */
    previousSeenHlc?: string;
    /** Where the hooks keep session checkpoints; without it only the database is consulted. */
    dataDir?: string;
  };
  /** For a brief that leaves this machine: whether the claim notices may name anything in this scope, even by ref (MI-7). */
  mayName?: (scopeName: string) => boolean;
}

const DAY_MS = 86_400_000;
export const BASE_CHARS: Record<BriefInput["size"], number> = { micro: 3000, normal: 9500, full: 28_500 };

function cap(base: number, pct: number): number {
  return Math.round((base * pct) / 100);
}

function ageDays(atMs: number, nowMs: number): string {
  const d = Math.floor((nowMs - atMs) / DAY_MS);
  return d < 1 ? "<1d" : `${d}d`;
}

/**
 * Cut a list of lines to a character budget; appends a "(more: ...)" hint when any are left out.
 * `shown` is how many of the input lines were kept (always a prefix), so a section can count only
 * the entries behind those lines as briefed (SPEC 11.1).
 */
function fitLines(lines: readonly string[], maxChars: number, moreHint?: string): { lines: string[]; shown: number } {
  const { text, omitted } = buildCatalog(lines, maxChars);
  const kept = text ? text.split("\n") : [];
  if (omitted > 0 && moreHint) kept.push(`(more: ${moreHint})`);
  return { lines: kept, shown: lines.length - omitted };
}

/** Sort entries so ones past review_after sort last, each marked; otherwise by importance desc, or by recency desc when the importance flag is off (SPEC v6 ranking). */
function byImportanceReviewLast(db: Database.Database, rows: EntryRow[], now: number, importanceOn: boolean): { row: EntryRow; reviewDue: boolean }[] {
  const nowDate = nowIso().slice(0, 10);
  return rows
    .map((row) => ({
      row,
      reviewDue: row.review_after !== null && row.review_after <= nowDate,
      rank: importanceOn ? entryImportance(db, row, now) : hlcToMs(row.updated_hlc),
    }))
    .sort((a, b) => (a.reviewDue !== b.reviewDue ? (a.reviewDue ? 1 : -1) : b.rank - a.rank))
    .map(({ row, reviewDue }) => ({ row, reviewDue }));
}

/** One rendered body section with its SPEC 11.1 priority (3 is open signals, 13 journal highlights). */
export interface BriefSection {
  priority: number;
  text: string;
  /** Entries shown in this section; their read_stats.briefed is bumped only if the section is kept. */
  entryIds: string[];
}

/** One notice line, with the entries it names by title; an entry shown only as a ref is not among them. */
export interface BriefNotice {
  text: string;
  entryIds: string[];
}

/** Bump read_stats.briefed once for every entry in the sections and notices actually delivered (SPEC 11.1), even if two of them show it. */
export function recordBriefed(db: Database.Database, delivered: readonly Pick<BriefSection, "entryIds">[]): void {
  for (const id of new Set(delivered.flatMap((s) => s.entryIds))) bumpBriefed(db, id);
}

/**
 * context_brief's output: the SPEC 8.2 shape, with `brief` the body sections joined. Notices plus
 * `brief` stay within the size's character budget (SPEC 11.1, BS-AC-1): whole sections are dropped
 * from the lowest priority upward, and only the sections and notices delivered count as briefed.
 * Notices are bounded on their own (fitNotices) and open signals are never dropped; if they alone
 * are over, `brief` is cut, marker included.
 */
export function assembleBrief(ctx: RequestContext, input: BriefInput): unknown {
  return fitBrief(ctx, input).result;
}

/** assembleBrief plus whether anything in `brief` was cut, for metering hook briefs (BS-20); its separate `notices` do not count. A caller that delivers only `brief` passes `noticesDelivered` false, so entries named in notices alone are not counted as briefed. */
export function fitBrief(ctx: RequestContext, input: BriefInput, noticesDelivered = true): { result: { brief: string } & Record<string, unknown>; truncated: boolean } {
  const { notices, noticeItems, sections, truncated, noticesTruncated: _, ...header } = assembleBriefParts(ctx, input);
  const budget = BASE_CHARS[input.size];
  const kept = dropSectionsToFit(notices, sections, budget);
  recordBriefed(ctx.db, noticesDelivered ? [...noticeItems, ...kept] : kept);
  const noticeText = notices.join(" ");
  const room = budget - (noticeText ? noticeText.length + 2 : 0);
  const body = kept.map((s) => s.text).join("\n\n");
  const brief = cutToFit(body, Math.max(0, room));
  return { result: { ...header, brief, notices }, truncated: truncated || kept.length < sections.length || brief !== body };
}

/**
 * The brief with its body still split into prioritized sections, so a caller with a hard
 * character cap (the SessionStart hook, SPEC 11.1) can drop whole sections instead of cutting text.
 * Records nothing: the caller passes the sections and `noticeItems` it delivers to `recordBriefed`
 * (`notices` is the text of `noticeItems`). `truncated` says
 * whether anything in the sections is already shortened or left out, which their text alone does not
 * tell the caller; `noticesTruncated` says the same of the notices, which not every caller injects.
 */
export function assembleBriefParts(
  ctx: RequestContext,
  input: BriefInput,
): { scope: string; as_of: string; node: string; sync: unknown; session: null; notices: string[]; noticeItems: BriefNotice[]; sections: BriefSection[]; truncated: boolean; noticesTruncated: boolean } {
  const { db } = ctx;
  const now = Date.now();
  const importanceOn = isFlagOn(ctx.flags, "importance");
  const snapshot = loadAccessSnapshot(db);
  const client = clientInfoOf(ctx);
  const scopes = loadScopeInfos(db);
  const named = scopes.find(({ row }) => row.name === input.scope);
  if (!named) throw new CtxdError("VALIDATION", `Unknown scope "${input.scope}"`, {}, "scope");
  if (!atLeast(accessLevel(client, named.info, snapshot, now, ctx.assumedPools), "read")) {
    recordAccessDenied(db, ctx.clientId, named.row.scope_id, "context_brief"); // PA-AC-1
    throw new CtxdError("SCOPE_FORBIDDEN", `No read access to "${input.scope}"`, {}, "scope");
  }

  const workingIds = sessionWorkingSet(db, ctx, named.row.scope_id);
  const meProfileIds = workingIds.filter((id) => id !== named.row.scope_id);
  const scopeNameById = new Map(scopes.map(({ row }) => [row.scope_id, row.name]));
  const inList = (ids: readonly string[]) => ids.map(() => "?").join(",");

  const base = BASE_CHARS[input.size];
  const micro = input.size === "micro";
  const activeStatuses = input.size === "full" ? "('active','proposed')" : "('active')";
  // Entry ids touched since the last section was pushed; each push takes them as its own.
  let briefed: string[] = [];
  const touchBriefed = (id: string): void => {
    briefed.push(id);
  };

  const sections: BriefSection[] = [];
  const push = (priority: number, text: string): void => {
    sections.push({ priority, text, entryIds: briefed });
    briefed = [];
  };

  let truncated = false;
  const fitSection = (lines: readonly string[], maxChars: number, moreHint?: string): ReturnType<typeof fitLines> => {
    const fit = fitLines(lines, maxChars, moreHint);
    if (fit.shown < lines.length) truncated = true;
    return fit;
  };

  // 2. Notices (section 1, the header, is the scope/as_of/node/sync/session fields returned
  // alongside `brief`, per SPEC v6 8.2's context_brief output shape -- not text in the body).
  const inNotices = new Shortener();
  const claimNotices = buildClaimNotices(ctx, input, named.row.scope_id, workingIds, now, inNotices);
  // Active claim overlaps (SPEC 11.1 Notices row, CL-10). persistOverlaps writes both directions
  // and never deletes rows, so keep one row per pair and only pairs whose leases are both live.
  // A row can outlive the claim epoch that wrote it (a reclaim with new paths), and HLC order can't
  // tell under replication, so each candidate pair is re-checked against both leases' current paths.
  const overlapRows = db
    .prepare(
      `SELECT o.policy, o.task_id AS task_a, o.other_task_id AS task_b, la.paths AS paths_a, lb.paths AS paths_b, la.holder AS holder_a, ea.title AS title_a, lb.holder AS holder_b, eb.title AS title_b
       FROM claim_overlaps o
       JOIN leases la ON la.task_id = o.task_id JOIN leases lb ON lb.task_id = o.other_task_id
       JOIN entries ea ON ea.entry_id = o.task_id JOIN entries eb ON eb.entry_id = o.other_task_id
       WHERE o.task_id < o.other_task_id AND la.state = 'active' AND lb.state = 'active'
         AND la.suspended_at IS NULL AND lb.suspended_at IS NULL
         AND la.scope_id IN (${inList(workingIds)}) AND lb.scope_id IN (${inList(workingIds)})
       ORDER BY o.detected_hlc ASC`,
    )
    .all(...workingIds, ...workingIds) as {
    policy: string;
    task_a: string;
    task_b: string;
    paths_a: string | null;
    paths_b: string | null;
    holder_a: string;
    title_a: string;
    holder_b: string;
    title_b: string;
  }[];
  // At most three overlap notices (fitNotices may show fewer), then a count, so many mutually overlapping claims stay bounded.
  // Every candidate is re-checked (a stale row must not hide a live one); rows exist only between
  // active leases, so this is the same work each claim already does in scanOverlappingLeases.
  const liveOverlaps = overlapRows
    .map((o) => ({ ...o, pairs: currentOverlap(o.paths_a, o.paths_b) }))
    .filter((o) => o.pairs.length > 0);
  // A micro brief shows one, with each value clipped harder, as its claim lines do.
  const wide = micro ? 40 : CLIP_CHARS;
  const overlaps: NoticeGroup = {
    items: liveOverlaps.slice(0, micro ? 1 : 3).map((o) => ({
      text: `Overlapping claims: ${inNotices.clip(clientName(db, o.holder_a), wide)}'s "${inNotices.clip(o.title_a, wide)}" and ${inNotices.clip(clientName(db, o.holder_b), wide)}'s "${inNotices.clip(o.title_b, wide)}" both intend to write ${inNotices.overlapPairs(o.pairs, wide)} (policy ${o.policy}).`,
      entryIds: [o.task_a, o.task_b],
    })),
    total: liveOverlaps.length,
    more: (n) => `Overlapping claims: ${n} more overlapping pairs not shown.`,
  };
  const counts: string[] = [];
  const conflictedCount = (
    db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE scope_id IN (${inList(workingIds)}) AND status = 'conflicted'`).get(
      ...workingIds,
    ) as { n: number }
  ).n;
  if (conflictedCount > 0) counts.push(`${conflictedCount} conflicted entr${conflictedCount === 1 ? "y" : "ies"} need resolution.`);
  const proposedCount = (
    db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE scope_id IN (${inList(workingIds)}) AND status = 'proposed'`).get(
      ...workingIds,
    ) as { n: number }
  ).n;
  if (proposedCount > 0) counts.push(`${proposedCount} proposed entr${proposedCount === 1 ? "y" : "ies"} awaiting review.`);
  // Sync freshness (M3 slice 7): same "no successful sync in 10 minutes" rule the tentative-claim
  // check uses (Spec 7.4, src/sync/freshness.ts), surfaced here as SPEC 11.1's "stale sync warning".
  const freshness = syncFreshness(db);
  if (freshness.stale) counts.push("No successful sync in over 10 minutes; this brief may be missing recent changes from other machines.");
  const fixed: NoticeGroup = { items: counts.map((text) => ({ text, entryIds: [] })), total: counts.length };
  const noticeItems = fitNotices(
    [claimNotices.interrupted, claimNotices.lost, overlaps, claimNotices.drift, claimNotices.superseded, fixed],
    cap(base, NOTICES_PCT),
    inNotices,
  );
  // RP-7: one fresh peer must not hide a stale one, so name each peer's own last sync.
  const inPeers = new Shortener();
  const peerLine = isFlagOn(ctx.flags, "sync") ? peerSyncLine(peerLastSyncs(db), inPeers) : null;
  // A protected section, not a notice: it is information, not a warning, and is never dropped.
  if (peerLine) push(2, peerLine);
  if (inPeers.cut) truncated = true;

  // 3. Open signals (SPEC 11.4)
  const openSignals = db
    .prepare(
      `SELECT s.entry_id, s.scope_id, s.source, s.opened_hlc, e.significance, e.summary
       FROM signals s JOIN entries e ON e.entry_id = s.entry_id
       WHERE s.scope_id IN (${inList(workingIds)}) AND s.resolved_hlc IS NULL
       ORDER BY s.opened_hlc ASC`,
    )
    .all(...workingIds) as {
    entry_id: string;
    scope_id: string;
    source: string;
    opened_hlc: string;
    significance: string | null;
    summary: string;
  }[];
  if (openSignals.length) {
    const shownSignals = openSignals.slice(0, 5);
    const shown = shownSignals.map((s) => {
      const label = s.source === "flag" ? "FLAGGED" : (s.significance ?? s.source).toUpperCase();
      const ref = formatRef(scopeNameById.get(s.scope_id) ?? s.scope_id, s.entry_id);
      return `${label} (${ageDays(hlcToMs(s.opened_hlc), now)}): ${s.summary}, ${ref}`;
    });
    const rest = openSignals.length - shown.length;
    if (rest > 0) truncated = true;
    shownSignals.forEach((s) => touchBriefed(s.entry_id));
    push(3, ["Open signals:", ...shown, ...(rest > 0 ? [`(+${rest} more)`] : [])].join("\n"));
  }

  // 4. Latest status entries
  {
    const rows = db
      .prepare(
        `SELECT ${entryColumns("e")} FROM entries e WHERE e.scope_id = ? AND e.kind = 'status' AND e.status IN ${activeStatuses}
         ORDER BY e.updated_hlc DESC LIMIT 3`,
      )
      .all(named.row.scope_id) as EntryRow[];
    if (rows.length) {
      const lines = rows.map((r) => `- ${r.summary}${r.status === "proposed" ? " (proposed)" : ""}`);
      const fit = fitSection(lines, cap(base, micro ? 30 : 15), `ctxd://${input.scope}/status/`);
      rows.slice(0, fit.shown).forEach((r) => touchBriefed(r.entry_id));
      push(4, ["Latest status:", ...fit.lines].join("\n"));
    }
  }

  // 5. Latest handoff, latest per client
  {
    const rows = db
      .prepare(
        `SELECT ${entryColumns("e")} FROM entries e WHERE e.scope_id = ? AND e.kind = 'handoff' AND e.status IN ${activeStatuses}
         ORDER BY e.updated_hlc DESC`,
      )
      .all(named.row.scope_id) as EntryRow[];
    const perClient = new Map<string, EntryRow>();
    for (const r of rows) if (!perClient.has(r.updated_by)) perClient.set(r.updated_by, r);
    const take = micro ? 1 : 2;
    const picked = [...perClient.values()].slice(0, take);
    if (picked.length) {
      const items = picked.map((r) => ({ head: `- ${clientName(db, r.updated_by)}: ${r.summary}`, body: r.body }));
      const { lines, shown, cut } = fitHandoffs(items, cap(base, micro ? 40 : 20), `ctxd://${input.scope}/handoffs/`);
      picked.slice(0, shown).forEach((r) => touchBriefed(r.entry_id));
      if (cut) truncated = true;
      if (shown > 0) push(5, ["Latest handoff:", ...lines].join("\n"));
    }
  }

  // 6. Pinned brief entry (one per scope; overview tier, full body)
  if (!micro) {
    const row = db
      .prepare(`SELECT ${entryColumns("e")} FROM entries e WHERE e.scope_id = ? AND e.kind = 'brief' AND e.status IN ${activeStatuses} LIMIT 1`)
      .get(named.row.scope_id) as EntryRow | undefined;
    if (row) {
      touchBriefed(row.entry_id);
      const text = `Pinned brief: ${row.title}\n${row.body}`;
      const trimmed = trimSection(text, cap(base, 20));
      if (trimmed !== text) truncated = true;
      push(6, trimmed);
    }
  }

  // 7. Open claims and ready tasks
  {
    const claims = db
      .prepare(
        `SELECT l.task_id, l.holder, l.paths, l.claim_hlc, l.suspended_at, e.title FROM leases l JOIN entries e ON e.entry_id = l.task_id
         WHERE l.scope_id IN (${inList(workingIds)}) AND l.state = 'active' ORDER BY l.claim_hlc ASC LIMIT 5`,
      )
      .all(...workingIds) as { task_id: string; holder: string; paths: string | null; claim_hlc: string; suspended_at: string | null; title: string }[];
    const overlapsOf = db.prepare(
      `SELECT eo.title, lo.holder, lo.paths FROM claim_overlaps o
       JOIN leases lo ON lo.task_id = o.other_task_id JOIN entries eo ON eo.entry_id = o.other_task_id
       WHERE o.task_id = ? AND lo.state = 'active' AND lo.suspended_at IS NULL AND lo.scope_id IN (${inList(workingIds)})
       ORDER BY o.detected_hlc ASC`,
    );
    // CL-10: holder, age, write intent (or "unknown") and any live overlaps, each list bounded so
    // one long claim can't use up the section's budget and hide the rest.
    // Half the section budget per line (less fitLines' newline each), so at least two lines always
    // fit; fitLines stops at the first line that doesn't. Micro clips each value harder so age and
    // write intent survive in its smaller budget.
    const claimLineMax = Math.floor((cap(base, 10) - 2) / 2);
    const n = micro ? 20 : CLIP_CHARS;
    const inClaims = new Shortener();
    const claimLine = (c: (typeof claims)[number]): string => {
      // A suspended claim takes no part in overlaps (SPEC 7.6.2).
      const rows = c.suspended_at === null ? (overlapsOf.all(c.task_id, ...workingIds) as { title: string; holder: string; paths: string | null }[]) : [];
      const live = rows.filter((o) => currentOverlap(c.paths, o.paths).length > 0);
      // Micro shows only the count, so the other claims' titles are clipped (and counted as cut) only when shown.
      const overlapList = (): string => inClaims.firstThree(live.map((o) => `"${inClaims.clip(o.title, n / 2)}" (${inClaims.clip(clientName(db, o.holder), n / 2)})`));
      const tail = `${!live.length ? "" : `; overlaps ${micro ? live.length : overlapList()}`})`;
      const head = `- claimed by ${inClaims.clip(clientName(db, c.holder), n)}: ${inClaims.clip(c.title, n)} (${ageDays(hlcToMs(c.claim_hlc), now)}, writes: ${inClaims.writeIntent(c.paths, n)}`;
      // Cut the head, never the overlap tail: CL-10 needs every claim line to show its overlaps.
      const room = claimLineMax - tail.length;
      if (head.length <= room) return `${head}${tail}`;
      inClaims.cut = true;
      return `${head.slice(0, room - 1)}…${tail}`;
    };
    const tasks = db
      .prepare(
        `SELECT ${entryColumns("e")} FROM entries e WHERE e.scope_id = ? AND e.kind = 'task' AND e.status IN ${activeStatuses}
         ORDER BY e.updated_hlc DESC LIMIT 5`,
      )
      .all(named.row.scope_id) as EntryRow[];
    const lines: string[] = [
      ...claims.map(claimLine),
      ...tasks.map((t) => (micro ? `- ${t.title}` : `- ${t.summary}`)),
    ];
    if (inClaims.cut) truncated = true;
    if (lines.length) {
      const fit = fitSection(lines, cap(base, 10), `ctxd://${input.scope}/tasks/`);
      // Claim lines (each showing its task's title) come first, then task lines; only the lines
      // that survived the cut count. A task both claimed and ready is counted once by recordBriefed.
      claims.slice(0, fit.shown).forEach((c) => touchBriefed(c.task_id));
      tasks.slice(0, Math.max(0, fit.shown - claims.length)).forEach((t) => touchBriefed(t.entry_id));
      push(7, ["Open claims / ready tasks:", ...fit.lines].join("\n"));
    }
  }

  // 8. Active conventions (session scope only; profiles' conventions come in section 10)
  if (!micro) {
    const rows = db
      .prepare(`SELECT ${entryColumns("e")} FROM entries e WHERE e.scope_id = ? AND e.kind = 'convention' AND e.status IN ${activeStatuses}`)
      .all(named.row.scope_id) as EntryRow[];
    const ranked = byImportanceReviewLast(db, rows, now, importanceOn);
    if (ranked.length) {
      const lines = ranked.map(({ row, reviewDue }) => `- ${row.summary}${reviewDue ? " (review due)" : ""}`);
      const fit = fitSection(lines, cap(base, 10), `ctxd://${input.scope}/conventions/`);
      ranked.slice(0, fit.shown).forEach(({ row }) => touchBriefed(row.entry_id));
      push(8, ["Active conventions:", ...fit.lines].join("\n"));
    }
  }

  // 9. Recent decisions (last 30 days)
  if (!micro) {
    const since = now - 30 * DAY_MS;
    const rows = (
      db
        .prepare(`SELECT ${entryColumns("e")} FROM entries e WHERE e.scope_id = ? AND e.kind = 'decision' AND e.status IN ${activeStatuses}
         ORDER BY e.updated_hlc DESC`)
        .all(named.row.scope_id) as EntryRow[]
    ).filter((r) => hlcToMs(r.updated_hlc) >= since);
    const picked = rows.slice(0, 5);
    if (picked.length) {
      const lines = picked.map((r) => `- ${r.title}: ${r.summary}`);
      const fit = fitSection(lines, cap(base, 10), `ctxd://${input.scope}/decisions/`);
      picked.slice(0, fit.shown).forEach((r) => touchBriefed(r.entry_id));
      push(9, ["Recent decisions:", ...fit.lines].join("\n"));
    }
  }

  // 10. Preferences and conventions from global _me and matching pool profiles
  {
    const rows = meProfileIds.length
      ? (db
          .prepare(
            `SELECT ${entryColumns("e")} FROM entries e WHERE e.scope_id IN (${inList(meProfileIds)})
             AND e.kind IN ('preference','convention') AND e.status IN ${activeStatuses}`,
          )
          .all(...meProfileIds) as EntryRow[])
      : [];
    const ranked = byImportanceReviewLast(db, rows, now, importanceOn);
    if (ranked.length) {
      const lines = ranked.map(({ row, reviewDue }) => `- ${row.summary}${reviewDue ? " (review due)" : ""}`);
      const fit = fitSection(lines, cap(base, micro ? 10 : 5));
      ranked.slice(0, fit.shown).forEach(({ row }) => touchBriefed(row.entry_id));
      push(10, ["From your preferences:", ...fit.lines].join("\n"));
    }
  }

  // 11. Skill catalog
  if (!micro) {
    const rows = db
      .prepare(
        // SK-3, SK-6, SK-AC-3: the catalog lists active skills only at every size; a proposed skill
        // never appears in it, not even in a full brief or for its author.
        `SELECT ${entryColumns("e")} FROM entries e WHERE e.scope_id IN (${inList(workingIds)}) AND e.kind = 'skill' AND e.status = 'active'`,
      )
      .all(...workingIds) as EntryRow[];
    const listed: string[] = [];
    const lines = rows
      .map((r) => {
        try {
          const parsed = parseSkill(r.title, r.body);
          listed.push(r.entry_id);
          const line = catalogLine(parsed, clientName(db, r.created_by));
          // catalogLine puts the description on one line and shortens a long one.
          if (!line.includes(parsed.description.replace(/\s+/g, " ").trim())) truncated = true;
          return line;
        } catch {
          return null; // not a well-formed SKILL.md body: leave it out of the catalog rather than fail the brief
        }
      })
      .filter((l): l is string => l !== null);
    if (lines.length) {
      const { text, omitted } = buildCatalog(lines, cap(base, 5));
      if (omitted > 0) truncated = true;
      if (text) {
        // `listed` lines up with `lines`; skills cut by the budget are not briefed.
        listed.slice(0, lines.length - omitted).forEach(touchBriefed);
        push(11, ["Skills:", text].join("\n"));
      }
    }
  }

  // 12. Relevant active lessons: ranked by FTS against the latest status/handoff text
  if (!micro) {
    const seedRows = db
      .prepare(
        `SELECT title, summary FROM entries WHERE scope_id = ? AND kind IN ('status','handoff') AND status = 'active'
         ORDER BY updated_hlc DESC LIMIT 2`,
      )
      .all(named.row.scope_id) as { title: string; summary: string }[];
    const terms = [...new Set(seedRows.flatMap((r) => `${r.title} ${r.summary}`.match(/[a-z0-9]{3,}/gi) ?? []))].slice(0, 8);
    if (terms.length) {
      const query = terms.join(" OR ");
      let lessonRows: EntryRow[] = [];
      try {
        lessonRows = db
          .prepare(
            `SELECT ${entryColumns("e")} FROM entries_fts JOIN entries e ON e.rowid = entries_fts.rowid
             WHERE entries_fts MATCH ? AND e.scope_id = ? AND e.kind = 'lesson' AND e.status = 'active'
             ORDER BY bm25(entries_fts) LIMIT 3`,
          )
          .all(query, named.row.scope_id) as EntryRow[];
      } catch {
        lessonRows = []; // a malformed derived FTS query (e.g. a reserved term): skip this section rather than fail the brief
      }
      if (lessonRows.length) {
        lessonRows.forEach((r) => touchBriefed(r.entry_id));
        push(12, ["Relevant lessons:", ...lessonRows.map((r) => `- ${r.title}`)].join("\n"));
      }
    }
  }

  // 13. Journal highlights (last 7 days)
  if (!micro) {
    const since = now - 7 * DAY_MS;
    const rows = (
      db
        .prepare(
          `SELECT ${entryColumns("e")} FROM entries e WHERE e.scope_id = ? AND e.kind = 'journal'
           AND e.significance IN ('milestone','breakthrough','incident') AND e.status = 'active' ORDER BY e.created_hlc DESC`,
        )
        .all(named.row.scope_id) as EntryRow[]
    ).filter((r) => hlcToMs(r.created_hlc) >= since);
    const picked = rows.slice(0, 3);
    if (picked.length) {
      picked.forEach((r) => touchBriefed(r.entry_id));
      push(13, ["Journal highlights:", ...picked.map((r) => `- [${r.significance}] ${r.summary}`)].join("\n"));
    }
  }

  return {
    scope: input.scope,
    as_of: new Date(now).toISOString(),
    node: ctx.nodeId,
    // null when this node has no peers at all (sync not in use); otherwise the last successful
    // pull from any peer and whether it's stale (M3 slice 7, src/sync/freshness.ts).
    sync: freshness.hasPeers ? { last_synced_at: freshness.lastSyncedAt, stale: freshness.stale } : null,
    // The hook-driven session value (SPEC 9.3) has no path into RequestContext yet; see the
    // file-level comment above.
    session: null,
    notices: noticeItems.map((n) => n.text),
    noticeItems,
    sections,
    truncated,
    noticesTruncated: inNotices.cut,
  };
}

/**
 * Fit handoffs to a section budget (BS-AC-1). Each line costs its length plus a newline, as in
 * buildCatalog. A handoff that does not fit whole keeps its summary line and a body cut with the
 * trimSection marker; nothing after it is shown. When anything is cut or left out, the section
 * ends with the folder to browse (SPEC 11.1), and that hint is paid for inside the budget.
 */
function fitHandoffs(items: readonly { head: string; body: string }[], maxChars: number, moreHint: string): { lines: string[]; shown: number; cut: boolean } {
  const whole = items.reduce((used, { head, body }) => used + head.length + body.length + 2, 0);
  if (whole <= maxChars) return { lines: items.map(({ head, body }) => `${head}\n${body}`), shown: items.length, cut: false };
  const hint = `(more: ${moreHint})`;
  const budget = maxChars - hint.length - 1;
  const lines: string[] = [];
  let used = 0;
  for (const { head, body } of items) {
    const remaining = budget - used;
    const full = `${head}\n${body}`;
    if (full.length + 1 <= remaining) {
      lines.push(full);
      used += full.length + 1;
      continue;
    }
    // head, newline, at least one body character, the marker, then the line's own newline
    if (head.length + 4 <= remaining) lines.push(`${head}\n${body.slice(0, remaining - head.length - 3)}…`);
    break;
  }
  const shown = lines.length;
  if (shown > 0) lines.push(hint);
  return { lines, shown, cut: true };
}

const CLIP_CHARS = 80;
const NOTICE_TITLE_CHARS = 60;
/** How long a lost, taken-over, drift or interrupted-work notice lasts when nothing resolves it sooner. */
const NOTICE_WINDOW_MS = 7 * DAY_MS;

/** "2026-01-02T03:04Z" */
function minute(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16)}Z`;
}

/** The notices' share of a brief's budget, so that they can never use all of it (BS-AC-1). */
const NOTICES_PCT = 60;

/** Notices of one kind, already capped: `total` counts those left out too, which `more` sums up. A kind without `more` is never shortened. */
interface NoticeGroup {
  items: BriefNotice[];
  total: number;
  more?: (left: number) => string;
}

/**
 * The groups' notices in order, joined text within `maxChars`, summaries of what is left out
 * included. While they are over, the group showing the most gives up its last one, later groups first.
 */
function fitNotices(groups: readonly NoticeGroup[], maxChars: number, shortener: Shortener): BriefNotice[] {
  const kept = groups.map((g) => ({ ...g, items: [...g.items] }));
  const render = (): BriefNotice[] =>
    kept.flatMap((g) => (g.more && g.total > g.items.length ? [...g.items, { text: g.more(g.total - g.items.length), entryIds: [] }] : g.items));
  let out = render();
  while (out.reduce((n, { text }) => n + text.length + 1, -1) > maxChars) {
    const droppable = kept.filter((g) => g.more && g.items.length > 0);
    if (droppable.length === 0) break;
    droppable.reduce((a, b) => (b.items.length >= a.items.length ? b : a)).items.pop();
    out = render();
  }
  if (kept.some((g) => g.total > g.items.length)) shortener.cut = true;
  return out;
}

interface ClaimNotices {
  interrupted: NoticeGroup;
  lost: NoticeGroup;
  drift: NoticeGroup;
  superseded: NoticeGroup;
}

/**
 * The notices about claims and sessions (BS-3, CL-7, CL-8, CL-9, CL-13, KM-5), one line each. Claims
 * come only from the working set's readable scopes. An entry is named by title in any scope the
 * caller can read, and otherwise, or when a brief may not show its title, by its ref. A purge
 * removes the lease these start from.
 */
function buildClaimNotices(
  ctx: RequestContext,
  input: BriefInput,
  sessionScopeId: string,
  workingIds: readonly string[],
  now: number,
  shortener: Shortener,
): ClaimNotices {
  const { db, clientId } = ctx;
  const client = clientInfoOf(ctx);
  const snapshot = loadAccessSnapshot(db);
  const scopes = loadScopeInfos(db);
  const scopeNames = new Map(scopes.map(({ row }) => [row.scope_id, row.name]));
  const readable = new Set(
    scopes.filter(({ info }) => atLeast(accessLevel(client, info, snapshot, now, ctx.assumedPools), "read")).map(({ row }) => row.scope_id),
  );
  const mayName = (scopeId: string): boolean => !input.mayName || input.mayName(scopeNames.get(scopeId) ?? scopeId);
  const claimScopes = workingIds.filter((id) => readable.has(id) && mayName(id));
  const marks = claimScopes.map(() => "?").join(",");
  const since = now - NOTICE_WINDOW_MS;
  const oneLine = (text: string, max = NOTICE_TITLE_CHARS): string => shortener.clip(text.replace(/\s+/g, " ").trim(), max);
  const holderName = (id: string): string => oneLine(clientName(db, id), 40);

  const entryOf = db.prepare(
    `SELECT e.scope_id, e.title, e.status, e.created_by, e.purged_at,
       EXISTS (SELECT 1 FROM flags f WHERE f.entry_id = e.entry_id AND f.problem = 'unsafe' AND f.resolved IS NULL) AS unsafe
     FROM entries e WHERE e.entry_id = ?`,
  );
  type Named = { scope_id: string; title: string; status: string; created_by: string; purged_at: string | null; unsafe: number };
  /** An entry as a notice names it: its quoted title, noted in `ids`, or its ref when this caller's brief may not show the title. */
  const label = (id: string, ids: string[], withRef = false): string => {
    const e = entryOf.get(id) as Named | undefined;
    if (!e) return id;
    const ref = formatRef(scopeNames.get(e.scope_id) ?? e.scope_id, id);
    const hidden =
      !readable.has(e.scope_id) ||
      e.purged_at !== null ||
      e.unsafe === 1 ||
      ["flagged", "quarantined", "deleted"].includes(e.status) ||
      (e.status === "proposed" && e.created_by !== clientId);
    if (hidden) return ref;
    ids.push(id);
    return withRef ? `"${oneLine(e.title)}" (${ref})` : `"${oneLine(e.title)}"`;
  };

  const max = input.size === "micro" ? 1 : 3;
  /** The first `max` rows as notices; `text` names entries through `label`, passing on the ids it is given. */
  const group = <T>(rows: readonly T[], heading: string, text: (row: T, ids: string[]) => string): NoticeGroup => ({
    items: rows.slice(0, max).map((row) => {
      const entryIds: string[] = [];
      return { text: text(row, entryIds), entryIds };
    }),
    total: rows.length,
    more: (n) => `${heading}: ${n} more not shown.`,
  });

  const work = interruptedWork(db, clientId, sessionScopeId, input.session, since);
  const interrupted = group(work ? [work] : [], "Interrupted work", (w, ids) => {
    const on = w.taskId ? label(w.taskId, ids) : w.phase ? `"${oneLine(w.phase)}"` : `${w.files} uncommitted file${w.files === 1 ? "" : "s"}`;
    return `Interrupted work: your previous session was working on ${on} (last seen ${minute(w.lastSeenMs)}). Check recent commits and the working tree before redoing anything; do not repeat side effects.`;
  });
  delete interrupted.more; // one line at most, and the brief opens with it: never dropped

  // Tasks another client now holds, with a claim event received in the window: one that won or took over is among those.
  const contested = db
    .prepare(
      `SELECT l.task_id, l.claim_event FROM leases l WHERE l.scope_id IN (${marks}) AND l.holder != ?
         AND EXISTS (SELECT 1 FROM events e WHERE e.entry_id = l.task_id AND e.part = 'claim' AND e.op = 'claim' AND e.client_id = ?)
         AND EXISTS (SELECT 1 FROM events e WHERE e.entry_id = l.task_id AND e.part = 'claim' AND e.op = 'claim' AND e.received_at >= ?)`,
    )
    .all(...claimScopes, clientId, clientId, new Date(since).toISOString()) as { task_id: string; claim_event: string }[];
  const gone = contested
    .flatMap((l) => {
      const loss = lostClaim(db, l.task_id, l.claim_event, clientId);
      return loss && loss.atMs >= since ? [{ ...loss, taskId: l.task_id }] : [];
    })
    .sort((a, b) => b.atMs - a.atMs);
  const lost = group(gone, "Lost or taken-over claims", (g, ids) =>
    g.takenOver
      ? `Your claim on ${label(g.taskId, ids)} was taken over by ${holderName(g.by)} at ${minute(g.atMs)}.`
      : `Your claim on ${label(g.taskId, ids)} was lost to an earlier claim by ${holderName(g.by)}.`,
  );

  const drifted = db
    .prepare(
      `SELECT task_id, holder, drift, released_at FROM leases
       WHERE scope_id IN (${marks}) AND state = 'released' AND drift IS NOT NULL AND drift != '[]' AND released_at >= ?
       ORDER BY released_at DESC`,
    )
    .all(...claimScopes, new Date(since).toISOString()) as { task_id: string; holder: string; drift: string; released_at: string }[];
  const drift = group(drifted, "Releases with drift", (r, ids) => {
    const files = JSON.parse(r.drift) as string[];
    const named = shortener.firstThree(files.slice(0, 4).map((p, i) => (i < 3 ? oneLine(p, 40) : p)));
    return `Drift: ${holderName(r.holder)} changed ${files.length} file${files.length === 1 ? "" : "s"} outside the declared paths on ${label(r.task_id, ids)}: ${named} (released ${minute(Date.parse(r.released_at))}).`;
  });

  const links = db
    .prepare(
      `SELECT DISTINCT l.task_id, r.target, l.claim_hlc FROM leases l
       JOIN relations r ON r.entry_id = l.task_id AND r.type = 'implements' AND r.removed_event IS NULL
       WHERE l.scope_id IN (${marks}) AND l.holder = ? AND l.state = 'active' AND l.suspended_at IS NULL
       ORDER BY l.claim_hlc DESC, r.target`,
    )
    .all(...claimScopes, clientId) as { task_id: string; target: string }[];
  const replaced = links.flatMap((link) => {
    const targetId = parseRef(link.target)?.id;
    const target = targetId ? (entryOf.get(targetId) as Named | undefined) : undefined;
    return targetId && target?.status === "superseded" && mayName(target.scope_id) ? [{ taskId: link.task_id, targetId }] : [];
  });
  const superseded = group(replaced, "Superseded decisions", (r, ids) => {
    const next = resolveSupersededBy(ctx, r.targetId);
    const nextId = next === null ? undefined : parseRef(typeof next === "string" ? next : next.ref)?.id;
    const nextEntry = nextId ? (entryOf.get(nextId) as Named | undefined) : undefined;
    const unnamed = next === null || (input.mayName !== undefined && !(nextEntry && mayName(nextEntry.scope_id)));
    const by = unnamed ? "" : ` by ${typeof next === "string" ? label(parseRef(next)!.id, ids, true) : next.ref}`;
    return `Your claimed task ${label(r.taskId, ids)} implements ${label(r.targetId, ids)}, which was superseded${by}.`;
  });
  return { interrupted, lost, drift, superseded };
}

/**
 * How `clientId` last lost its claim on a task whose current claim is `headEvent`, or null when it
 * did not, or has claimed the task successfully since. Follows the claim lineage (LLD claims 7.5.7)
 * rather than the lease row, which a renewal, release or later claim overwrites: the one who won or
 * took over is the client of that very claim, whoever holds the task now. `atMs` is when this node
 * had both claims, so a loss found at sync counts from the sync.
 */
function lostClaim(db: Database.Database, taskId: string, headEvent: string, clientId: string): { by: string; atMs: number; takenOver: boolean } | null {
  const claims = db
    .prepare(
      `SELECT event_id, hlc, client_id, parent_revs, received_at,
         CASE WHEN json_valid(payload) THEN json_extract(payload, '$.taken_over_from') END AS taken_from
       FROM events WHERE entry_id = ? AND part = 'claim' AND op = 'claim'`,
    )
    .all(taskId) as { event_id: string; hlc: string; client_id: string; parent_revs: string; received_at: string; taken_from: string | null }[];
  type Claim = (typeof claims)[number];
  const byHlc = new Map(claims.map((c) => [c.hlc, c]));
  const byEvent = new Map(claims.map((c) => [c.event_id, c]));
  /** A claim and those it continues, newest first. */
  const lineageOf = (eventId: string): Claim[] => {
    const out = new Set<Claim>();
    let claim = byEvent.get(eventId);
    while (claim && !out.has(claim)) {
      out.add(claim);
      const parents = JSON.parse(claim.parent_revs) as string[];
      claim = parents.length === 1 ? byHlc.get(parents[0]!) : undefined;
    }
    return [...out];
  };
  const lineage = lineageOf(headEvent);
  // The client's own latest claim on the lineage settles everything before it.
  const own = lineage.findIndex((c) => c.client_id === clientId);
  const unsettled = own === -1 ? lineage : lineage.slice(0, own);

  const losses: { by: string; atMs: number; takenOver: boolean }[] = [];
  const taker = unsettled.find((c) => c.taken_from === clientId);
  if (taker) losses.push({ by: taker.client_id, atMs: Date.parse(taker.received_at), takenOver: true });
  const siblings = db.prepare("SELECT event_id FROM entry_siblings WHERE entry_id = ? AND part = 'claim' AND reason = 'lost'").all(taskId) as { event_id: string }[];
  for (const { event_id } of siblings) {
    const mine = byEvent.get(event_id);
    if (mine?.client_id !== clientId) continue;
    // The winner continues the claim both branches share, or starts the lineage when they share none.
    const shared = lineageOf(event_id).find((c) => lineage.includes(c));
    const winner = lineage[(shared ? lineage.indexOf(shared) : lineage.length) - 1];
    if (!winner || !unsettled.includes(winner)) continue;
    losses.push({ by: winner.client_id, atMs: Math.max(Date.parse(mine.received_at), Date.parse(winner.received_at)), takenOver: false });
  }
  return losses.sort((a, b) => b.atMs - a.atMs)[0] ?? null;
}

/**
 * The unfinished work of the session a SessionStart continues (LLD briefs-search 11.1): on resume or
 * compact this session, on startup the client's previous session in the scope when it never ended
 * itself. Unfinished means a recorded phase, a claim still held, or a last checkpoint with
 * uncommitted files. A recorded task that is no longer held, or is finished with, is resolved, and
 * so is the phase, which is a copy of its title; a checkpoint is resolved once its files are committed.
 */
function interruptedWork(
  db: Database.Database,
  clientId: string,
  scopeId: string,
  session: BriefInput["session"],
  since: number,
): { taskId?: string; phase?: string; files?: number; lastSeenMs: number } | null {
  if (!session || !["startup", "resume", "compact"].includes(session.source)) return null;
  const startup = session.source === "startup";
  const row = db
    .prepare(
      `SELECT session_ref, state, ended_by, recovery, last_seen_hlc FROM sessions
       WHERE client_id = ? AND scope_id = ? AND session_ref ${startup ? "!=" : "="} ? ORDER BY last_seen_hlc DESC LIMIT 1`,
    )
    .get(clientId, scopeId, session.ref) as
    | { session_ref: string; state: string; ended_by: string | null; recovery: string | null; last_seen_hlc: string }
    | undefined;
  if (!row || (startup && row.state === "ended" && row.ended_by !== "sweep")) return null;
  const lastSeenMs = hlcToMs((!startup && session.previousSeenHlc) || row.last_seen_hlc);
  if (lastSeenMs < since) return null;

  let recovery: Partial<RecoveryIntent> | null = null;
  try {
    recovery = row.recovery ? (JSON.parse(row.recovery) as Partial<RecoveryIntent>) : null;
  } catch {
    // an unreadable value records nothing
  }
  if (recovery?.phase && !recovery.task_id) return { phase: recovery.phase, lastSeenMs };
  // The recorded task while this client still holds it, else the session's newest claim.
  const claim = db
    .prepare(
      `SELECT l.task_id FROM leases l JOIN entries e ON e.entry_id = l.task_id
       WHERE l.holder = ? AND l.scope_id = ? AND l.state = 'active' AND l.suspended_at IS NULL
         AND e.status NOT IN ('superseded','archived','deleted') AND (l.task_id = ? OR l.session_ref = ?)
       ORDER BY l.task_id = ? DESC, l.claim_hlc DESC LIMIT 1`,
    )
    .get(clientId, scopeId, recovery?.task_id ?? null, row.session_ref, recovery?.task_id ?? null) as { task_id: string } | undefined;
  if (claim) return { taskId: claim.task_id, lastSeenMs };

  // Only the number of files is shown: the checkpoint's reply excerpt is transcript content.
  const checkpoint = session.dataDir ? readCheckpoint(session.dataDir, row.session_ref) : undefined;
  if (!checkpoint || checkpoint.head === null || checkpoint.changedFiles.length === 0) return null;
  const checkpointMs = Date.parse(checkpoint.at);
  if (checkpointMs < since) return null;
  if (recovery?.task_id) {
    // The recorded task was let go after the checkpoint, so that settles what the checkpoint saw.
    const lease = db.prepare("SELECT released_at, claim_hlc FROM leases WHERE task_id = ?").get(recovery.task_id) as { released_at: string | null; claim_hlc: string } | undefined;
    if (lease && (lease.released_at ? Date.parse(lease.released_at) : hlcToMs(lease.claim_hlc)) >= checkpointMs) return null;
  }
  const committed = new Set(
    commitPointerChangedFiles(db, { scope_id: scopeId, holder: clientId, claim_hlc: encodeHlc({ physical: checkpointMs, counter: 0, node: "0".repeat(26) }) }),
  );
  const files = checkpoint.changedFiles.filter((f) => !committed.has(f)).length;
  return files > 0 ? { files, lastSeenMs } : null;
}

/** Shortens the values inside a brief's lines and remembers whether it left anything out, for BS-20's truncated flag. */
class Shortener {
  cut = false;

  /** Cut one pattern or title so a single long value can't crowd out the rest of the brief. */
  clip(text: string, max = CLIP_CHARS): string {
    if (text.length <= max) return text;
    this.cut = true;
    return `${text.slice(0, max - 1)}…`;
  }

  /** Up to three items joined, then ", ..." when more are left out. */
  firstThree(items: readonly string[]): string {
    const shown = items.slice(0, 3).join(", ");
    if (items.length <= 3) return shown;
    this.cut = true;
    return `${shown}, ...`;
  }

  /** A lease's write intent for the brief: "unknown" when paths is NULL, "none" when it is '[]'. */
  writeIntent(paths: string | null, max: number): string {
    if (paths === null) return "unknown";
    const list = JSON.parse(paths) as string[];
    return list.length ? this.firstThree(list.map((p) => this.clip(p, max))) : "none";
  }

  /** Overlapping pattern pairs as "mine vs theirs", at most three. */
  overlapPairs(pairs: readonly OverlapPair[], max = CLIP_CHARS): string {
    return this.firstThree(pairs.map((p) => `${this.clip(p.mine, max)} vs ${this.clip(p.theirs, max)}`));
  }
}

/** The overlap between two leases' current write intents (SPEC 7.5.2); empty when either is unknown. */
function currentOverlap(a: string | null, b: string | null): OverlapPair[] {
  if (a === null || b === null) return [];
  return intentOverlaps(JSON.parse(a) as string[], JSON.parse(b) as string[]);
}

const PEERS_SHOWN = 5;

/** A long peer name keeps both ends, since names often share a prefix and differ in the suffix. */
function shortPeerName(name: string): string {
  return name.length > 40 ? `${name.slice(0, 19)}…${name.slice(-20)}` : name;
}

/** "Last successful sync: hub never, laptop 2026-01-02T03:04Z, +2 more." for peers already ordered stalest first; null with none. */
function peerSyncLine(peers: readonly { name: string; lastSyncedAt: string | null }[], shortener: Shortener): string | null {
  if (peers.length === 0) return null;
  // Names that still shorten alike are numbered in name order, counting peers not shown too.
  const names = peers.map((p) => p.name).sort();
  const label = (name: string): string => {
    const short = shortPeerName(name);
    if (short !== name) shortener.cut = true;
    const alike = names.filter((other) => shortPeerName(other) === short);
    return alike.length > 1 ? `${short} #${alike.indexOf(name) + 1}` : short;
  };
  const items = peers
    .slice(0, PEERS_SHOWN)
    .map((p) => `${label(p.name)} ${p.lastSyncedAt === null ? "never" : `${p.lastSyncedAt.slice(0, 16)}Z`}`);
  if (peers.length > PEERS_SHOWN) {
    shortener.cut = true;
    items.push(`+${peers.length - PEERS_SHOWN} more`);
  }
  return `Last successful sync: ${items.join(", ")}.`;
}

function trimSection(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}
