import type Database from "better-sqlite3";
import { accessLevel, atLeast, visibleOrRestricted, type ScopeInfo } from "../access/level.js";
import { recordAccessDenied } from "../store/rejections.js";
import { sealedPoolsForEntry, sealedPoolsForSkill } from "../sealed/lookup.js";
import { loadAccessSnapshot } from "../store/snapshot.js";
import { CtxdError } from "../core/errors.js";
import { parsePath, entryPath, folderFor, type ParsedPath } from "../fsview/paths.js";
import { assembleBrief } from "../brief/assemble.js";
import { cutToFit } from "../brief/budget.js";
import { localDate, zonedTime } from "../core/dates.js";
import type { Kind, ScopeKind } from "../core/kinds.js";
import { formatRef, parseRef } from "../model/refs.js";
import { estimateTokens } from "../core/tokens.js";
import {
  entryColumns,
  entryImportance,
  bumpRead,
  hlcToMs,
  clientInfoOf,
  clientName,
  loadScopeInfos,
  isHiddenProposedSkill,
  type EntryRow,
} from "./support.js";
import type { RequestContext } from "../server/context.js";

/** A scope-folder child's ctxd:// path for one kind present in it, matching fsview/paths.ts's grammar. */
function childFolderPath(scope: string, kind: Kind, scopeKind: ScopeKind): string {
  if (kind === "brief") return `ctxd://${scope}/brief.md`;
  if (kind === "skill") return `ctxd://${scope}/skills/`;
  if (kind === "journal") return `ctxd://${scope}/journal/`;
  return `ctxd://${scope}/${folderFor(kind, scopeKind)}/`;
}

/** FS-AC-1: the _me scope folder always lists these folders, in this order, even when they are empty (#264). */
const ME_FOLDER_KINDS: readonly Kind[] = ["preference", "convention", "lesson", "skill", "journal"];

/**
 * context_get (SPEC v6 sections 4.2, 8.2): ids as ULIDs, ctxd: references, ctxd:// paths, or
 * skill:<name>; folder listings with generated abstracts/overviews; one-hop related entries
 * under the traversal rule; purged entries as stubs; trimmed to max_tokens.
 */

export interface GetInput {
  ids: string[];
  related: boolean;
  max_tokens: number;
}

type EntryOut = Record<string, unknown>;
type FolderOut = { path: string; abstract: string; overview: string; children: { path: string; ref?: string; kind?: string; summary: string; status?: string }[] };
/** What one brief.md path added: the assembled brief, and the stored entry when there is exactly one. */
type BriefOut = { folder: FolderOut; stored?: EntryOut };

export function contextGet(ctx: RequestContext, input: GetInput): unknown {
  const { db } = ctx;
  const snapshot = loadAccessSnapshot(db);
  const client = clientInfoOf(ctx);
  const scopes = loadScopeInfos(db);
  const scopeByName = new Map(scopes.map(({ row, info }) => [row.name, { row, info }]));
  const scopeById = new Map(scopes.map(({ row, info }) => [row.scope_id, { row, info }]));

  const canRead = (scopeId: string): boolean => {
    const s = scopeById.get(scopeId);
    return !!s && atLeast(accessLevel(client, s.info, snapshot, Date.now(), ctx.assumedPools), "read");
  };
  // An explicitly named target in a scope the client cannot read still resolves to nothing, but the
  // attempt is recorded once per scope per call (PA-AC-1). Root discovery and related-entry
  // placeholders filter with canRead and record nothing.
  const denied = new Set<string>();
  const readOrDeny = (scopeId: string): boolean => {
    if (canRead(scopeId)) return true;
    if (!denied.has(scopeId)) {
      denied.add(scopeId);
      recordAccessDenied(db, ctx.clientId, scopeId, "context_get");
    }
    return false;
  };

  // A target missing from this database may sit in a sealed pool (#273). The main database's
  // sealed-entry lookup says which pool, without opening the file; a pool none of whose scopes the
  // client can read is a denied read, recorded once per pool per call as `pool:<id>` (PA-AC-1).
  // The response is the same empty result either way. A pool the client can read stays a silent
  // miss: this adds no new routing.
  const main = ctx.sealedStore?.mainDatabase() ?? db;
  let mainAccess: { snapshot: ReturnType<typeof loadAccessSnapshot>; scopeById: Map<string, ScopeInfo> } | undefined;
  const canReadPool = (poolId: string): boolean => {
    mainAccess ??= { snapshot: loadAccessSnapshot(main), scopeById: new Map(loadScopeInfos(main).map(({ row, info }) => [row.scope_id, info])) };
    const grants = main.prepare("SELECT scope_id FROM pool_grants WHERE pool_id = ?").all(poolId) as { scope_id: string }[];
    return grants.some(({ scope_id }) => {
      const info = mainAccess!.scopeById.get(scope_id);
      return !!info && atLeast(accessLevel(client, info, mainAccess!.snapshot, Date.now(), ctx.assumedPools), "read");
    });
  };
  const denySealed = (poolIds: string[]): void => {
    for (const poolId of poolIds) {
      const key = `pool:${poolId}`;
      if (denied.has(key) || canReadPool(poolId)) continue;
      denied.add(key);
      recordAccessDenied(main, ctx.clientId, key, "context_get");
    }
  };

  const entries: EntryOut[] = [];
  const folders: FolderOut[] = [];
  const briefs: BriefOut[] = [];
  let pathNotFound = false;

  for (const id of input.ids) {
    if (id.startsWith("skill:")) {
      const row = resolveSkillName(db, id.slice("skill:".length), canRead, readOrDeny);
      if (row) {
        const s = scopeById.get(row.scope_id)!;
        entries.push(toEntryOut(db, row, s.row.name, s.info.kind));
      } else denySealed(sealedPoolsForSkill(main, id.slice("skill:".length)));
      continue;
    }
    if (id.startsWith("ctxd://")) {
      let parsed: ParsedPath;
      try {
        parsed = parsePath(id);
      } catch (err) {
        throw err instanceof CtxdError ? err : new CtxdError("VALIDATION", "Invalid ctxd:// path", {}, "ids");
      }
      if (!resolvePath(ctx, parsed, scopeByName, canRead, readOrDeny, entries, folders, briefs, input.max_tokens)) pathNotFound = true;
      continue;
    }
    const ref = parseRef(id);
    if (!ref) throw new CtxdError("VALIDATION", `Not a valid id, reference, path or skill name: ${id}`, {}, "ids");
    const row = db.prepare(`SELECT ${entryColumns("e")} FROM entries e WHERE e.entry_id = ?`).get(ref.id) as EntryRow | undefined;
    // Unreadable, missing or hidden (SK-AC-3) resolves to nothing, not an error.
    if (!row) {
      denySealed(sealedPoolsForEntry(main, ref.id));
      continue;
    }
    if (!readOrDeny(row.scope_id) || isHiddenProposedSkill(ctx, row)) continue;
    const s = scopeById.get(row.scope_id)!;
    entries.push(toEntryOut(db, row, s.row.name, s.info.kind));
  }

  // LLD data model 4.2: a path into an unreadable scope answers exactly like one into a scope that
  // does not exist. The message is constant so the two cannot be told apart. A batch that resolved
  // something else still returns it, as unreadable ids do.
  if (pathNotFound && !entries.length && !folders.length) throw new CtxdError("NOT_FOUND", "Path not found", {}, "ids");

  for (const e of entries) {
    if (e.status !== "superseded" || typeof e.id !== "string") continue;
    const replacement = resolveSupersededBy(ctx, e.id);
    if (replacement) e.superseded_by = replacement;
  }

  if (input.related) {
    for (const e of entries) {
      const entryId = e.id as string | undefined;
      if (!entryId) continue;
      const rels = db.prepare("SELECT type, target FROM relations WHERE entry_id = ? AND removed_event IS NULL").all(entryId) as {
        type: string;
        target: string;
      }[];
      const related: unknown[] = [];
      for (const r of rels) {
        const targetRef = parseRef(r.target);
        if (!targetRef) continue;
        const targetRow = db.prepare(`SELECT ${entryColumns("e")} FROM entries e WHERE e.entry_id = ?`).get(targetRef.id) as
          | EntryRow
          | undefined;
        if (!targetRow || isHiddenProposedSkill(ctx, targetRow)) continue;
        const targetScope = scopeById.get(targetRow.scope_id)!;
        const visible = visibleOrRestricted(
          { ref: formatRef(targetScope.row.name, targetRow.entry_id) },
          targetScope.info,
          client,
          snapshot,
          ctx.assumedPools,
          undefined,
          Date.now(),
        );
        if ("restricted" in visible) {
          related.push(visible);
        } else {
          related.push({
            ref: visible.ref,
            type: r.type,
            direction: "outbound",
            kind: targetRow.kind,
            title: targetRow.title,
            summary: targetRow.summary,
            status: targetRow.status,
          });
        }
      }
      if (related.length) e.related = related;
    }
  }

  let truncated = false;
  let hint = "Fetch fewer ids, or use context_search to find what you need first.";
  const response = () => ({ entries, ...(folders.length ? { folders } : {}), truncated, ...(truncated ? { hint } : {}) });
  /** Characters of the whole serialized response past the budget; zero or less when it fits. */
  const excess = (): number => JSON.stringify(response()).length - input.max_tokens * 4;
  if (excess() > 0) {
    truncated = true;
    // An assembled brief outranks its stored entry, whose reference stays in the folder's children.
    for (const { stored } of briefs) {
      if (!stored || excess() <= 0) continue;
      entries.splice(entries.indexOf(stored), 1);
      hint = "Fetch a stored brief by its ref in children, on its own or with a higher max_tokens.";
    }
    // Without a brief, the first entry is always returned, however large.
    while (entries.length > (briefs.length ? 0 : 1) && excess() > 0) entries.pop();
    // Still over: shorten folders, then leave them out, last one first and briefs after the others.
    // The first brief is never left out, only shortened.
    if (excess() > 0 && folders.length) hint = "Some paths were cut short or left out: fetch them one at a time, or raise max_tokens.";
    const first = briefs[0]?.folder;
    const byBrief = new Set(briefs.map((b) => b.folder));
    for (const folder of [...folders.filter((f) => byBrief.has(f)), ...folders.filter((f) => !byBrief.has(f))].reverse()) {
      if (excess() <= 0) break;
      // A brief's text matters most; elsewhere the children do, and the overview only repeats them.
      if (byBrief.has(folder)) dropChildren(folder, excess(), 1);
      while (folder.overview && excess() > 0) folder.overview = cutToFit(folder.overview, folder.overview.length - excess());
      if (folder === first || !byBrief.has(folder)) dropChildren(folder, excess(), 0);
      if (folder !== first && excess() > 0) folders.splice(folders.indexOf(folder), 1);
    }
  }

  // Bump read_stats only for entries actually returned, not ones truncation dropped.
  for (const e of entries) {
    if (e.id) bumpRead(db, e.id as string);
  }

  return response();
}

/** Drop a folder's last children until `over` characters are gone or `keep` are left. */
function dropChildren(folder: FolderOut, over: number, keep: number): void {
  while (over > 0 && folder.children.length > keep) over -= JSON.stringify(folder.children.pop()).length;
}

/** The most hops resolveSupersededBy follows (LLD Data model 4). */
export const SUPERSESSION_MAX_HOPS = 20;

/**
 * KM-AC-2, LLD Data model 4: the end of a superseded entry's replacement chain, as a ctxd:
 * reference. A replacement is an entry whose persisted `supersedes` names this entry's ULID (the
 * scope spelling in that reference is not trusted, matching parseRef's rule). Follows at most
 * SUPERSESSION_MAX_HOPS edges and never revisits an entry; when several entries claim the same
 * predecessor (possible after sync), the earliest by created_hlc, then entry_id, wins. Every hop is
 * checked against the caller's read access: the first unreadable replacement comes back as
 * `{ ref, restricted: true }` and nothing past it is revealed. Returns null when there is no
 * replacement.
 */
export function resolveSupersededBy(ctx: RequestContext, entryId: string): string | { ref: string; restricted: true } | null {
  const { db } = ctx;
  const snapshot = loadAccessSnapshot(db);
  const client = clientInfoOf(ctx);
  const scopeById = new Map(loadScopeInfos(db).map(({ row, info }) => [row.scope_id, { row, info }]));
  const successor = db.prepare(
    "SELECT entry_id, scope_id, kind, status, created_by FROM entries WHERE supersedes LIKE ? AND entry_id != ? ORDER BY created_hlc, entry_id LIMIT 1",
  );
  const visited = new Set([entryId]);
  let current = entryId;
  let end: string | null = null;
  for (let hop = 0; hop < SUPERSESSION_MAX_HOPS; hop++) {
    // ULIDs use only [0-9A-Z], so the id never contains a LIKE wildcard.
    const next = successor.get(`%/${current}`, current) as
      | (Pick<EntryRow, "entry_id" | "scope_id" | "kind" | "status" | "created_by">)
      | undefined;
    if (!next || visited.has(next.entry_id) || isHiddenProposedSkill(ctx, next)) break;
    const scope = scopeById.get(next.scope_id);
    if (!scope) break;
    const visible = visibleOrRestricted({ ref: formatRef(scope.row.name, next.entry_id) }, scope.info, client, snapshot, ctx.assumedPools, undefined, Date.now());
    if ("restricted" in visible) return visible;
    end = visible.ref;
    visited.add(next.entry_id);
    current = next.entry_id;
  }
  return end;
}

function toEntryOut(db: Database.Database, row: EntryRow, scope: string, scopeKind: ScopeKind): EntryOut {
  if (row.purged_at) {
    return { ref: formatRef(scope, row.entry_id), kind: row.kind, purged: true, purged_at: row.purged_at, reason: "purged" };
  }
  const path = entryPath({
    scope,
    scopeKind,
    kind: row.kind,
    slug: row.slug,
    skillName: row.skill_name ?? undefined,
    createdAt: new Date(hlcToMs(row.created_hlc)),
  });
  return {
    id: row.entry_id,
    ref: formatRef(scope, row.entry_id),
    path,
    scope,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    body: row.body,
    tags: JSON.parse(row.tags),
    status: row.status,
    rev: row.content_rev,
    by: clientName(db, row.updated_by),
    created: new Date(hlcToMs(row.created_hlc)).toISOString(),
    updated: new Date(hlcToMs(row.updated_hlc)).toISOString(),
    ...(row.kind === "journal" && row.significance ? { significance: row.significance } : {}),
  };
}

function resolveSkillName(
  db: Database.Database,
  name: string,
  canRead: (scopeId: string) => boolean,
  readOrDeny: (scopeId: string) => boolean,
): EntryRow | null {
  const candidates = db
    .prepare(`SELECT ${entryColumns("e")} FROM entries e WHERE e.skill_name = ? AND e.status = 'active'`)
    .all(name) as EntryRow[];
  const readable = candidates.filter((c) => canRead(c.scope_id));
  if (!readable.length) {
    for (const c of candidates) readOrDeny(c.scope_id); // the skill exists only where the client cannot read: audit it
    return null;
  }
  readable.sort((a, b) => (a.created_hlc < b.created_hlc ? -1 : 1));
  return readable[0]!;
}

function resolvePath(
  ctx: RequestContext,
  parsed: ParsedPath,
  scopeByName: Map<string, { row: { scope_id: string; name: string }; info: ScopeInfo & { id: string } }>,
  canRead: (scopeId: string) => boolean,
  readOrDeny: (scopeId: string) => boolean,
  entries: EntryOut[],
  folders: FolderOut[],
  briefs: BriefOut[],
  maxTokens: number,
): boolean {
  const { db } = ctx;
  const visible = (r: EntryRow): boolean => !isHiddenProposedSkill(ctx, r);
  if (parsed.type === "root") {
    const readableScopes = [...scopeByName.values()].filter((s) => canRead(s.row.scope_id) && s.info.kind !== "hold");
    folders.push({
      path: "ctxd://",
      abstract: `${readableScopes.length} readable scopes`,
      overview: readableScopes.map((s) => s.row.name).join("\n"),
      children: readableScopes.map((s) => ({ path: `ctxd://${s.row.name}/`, summary: s.row.name })),
    });
    return true;
  }
  // Any path inside a scope the client cannot read is a denied read (PA-AC-1), including path
  // types not resolved below (summary files).
  const target = parsed.type === "summary" ? (parsed.of.at === "root" ? undefined : parsed.of.scope) : parsed.scope;
  if (target === undefined) return true; // the root's own summary files
  const scope = scopeByName.get(target);
  if (!scope || !readOrDeny(scope.row.scope_id)) return false;
  const root = `ctxd://${scope.row.name}/`;
  /** Rows of one kind the caller may see, oldest first, narrowed in SQL by `where`; listings skip the bodies. */
  const rowsOf = (kind: Kind, where = "", params: readonly string[] = [], columns = entryColumns("e")): EntryRow[] =>
    (db.prepare(`SELECT ${columns} FROM entries e WHERE e.scope_id = ? AND e.kind = ? ${where} ORDER BY e.created_hlc, e.entry_id`).all(scope.row.scope_id, kind, ...params) as EntryRow[]).filter(visible);
  const child = (path: string, r: EntryRow): FolderOut["children"][number] => ({
    path,
    ref: formatRef(scope.row.name, r.entry_id),
    kind: r.kind,
    summary: r.summary,
    status: r.status,
  });
  /** A file path: its entry, or, when several match, a listing of all of them (LLD 4.2 "Collisions"). */
  const file = (path: string, rows: EntryRow[]): void => {
    if (rows.length === 1) entries.push(toEntryOut(db, rows[0]!, scope.row.name, scope.info.kind));
    else if (rows.length > 1)
      folders.push({
        path,
        abstract: `${rows.length} entries share this path`,
        overview: clipOverview(rows.map((r) => r.summary)),
        children: rows.map((r) => child(path, r)),
      });
  };
  if (parsed.type === "scope" || parsed.type === "folder") {
    if (parsed.type === "scope") {
      // Another agent's proposed skill does not count toward the listing (SK-AC-3).
      const queried = db
        .prepare(
          `SELECT kind, COUNT(*) AS n FROM entries WHERE scope_id = ? AND status NOT IN ('deleted','purged')
             AND NOT (kind = 'skill' AND status = 'proposed' AND ? = 0 AND created_by != ?)
           GROUP BY kind`,
        )
        .all(scope.row.scope_id, ctx.vendor === "human" ? 1 : 0, ctx.clientId) as { kind: Kind; n: number }[];
      const counts =
        scope.info.kind === "me"
          ? [
              ...ME_FOLDER_KINDS.map((kind) => ({ kind, n: queried.find((c) => c.kind === kind)?.n ?? 0 })),
              ...queried.filter((c) => !ME_FOLDER_KINDS.includes(c.kind)),
            ]
          : queried;
      folders.push({
        path: `ctxd://${parsed.scope}/`,
        abstract: scope.row.name,
        overview: counts.map((c) => `${c.kind}: ${c.n}`).join("\n"),
        children: counts.map((c) => ({ path: childFolderPath(parsed.scope, c.kind, scope.info.kind), summary: `${c.n} ${c.kind} entries` })),
      });
      return true;
    }
    const kindRows = db
      .prepare(`SELECT ${entryColumns("e")} FROM entries e WHERE e.scope_id = ? AND e.kind = ? AND e.status IN ('active','proposed')`)
      .all(scope.row.scope_id, parsed.kind)
      .filter((r) => visible(r as EntryRow)) as EntryRow[];
    const now = Date.now();
    const ranked = kindRows.map((r) => ({ r, imp: entryImportance(db, r, now) })).sort((a, b) => b.imp - a.imp).slice(0, 15);
    folders.push({
      path: `ctxd://${parsed.scope}/${parsed.folder}/`,
      abstract: `${kindRows.length} entries${ranked[0] ? `; top: ${ranked[0].r.summary}` : ""}`,
      overview: ranked.map(({ r }) => r.summary).join("\n"),
      children: ranked.map(({ r }) => ({
        path: `ctxd://${parsed.scope}/${parsed.folder}/${r.slug}.md`,
        ref: formatRef(scope.row.name, r.entry_id),
        kind: r.kind,
        summary: r.summary,
        status: r.status,
      })),
    });
    return true;
  }
  if (parsed.type === "entry") {
    file(`${root}${parsed.folder}/${parsed.slug}.md`, rowsOf(parsed.kind, "AND e.slug = ?", [parsed.slug]));
  } else if (parsed.type === "brief") {
    // The brief entry in force; a proposed one stands in only while there is none (LLD 4.2, KM-17).
    const rows = rowsOf("brief");
    const current = rows.filter((r) => r.status === "active" || r.status === "flagged");
    const stored = current.length ? current : rows.filter((r) => r.status === "proposed");
    const entry = stored.length === 1 ? toEntryOut(db, stored[0]!, scope.row.name, scope.info.kind) : undefined;
    if (entry) entries.push(entry);
    // The assembled brief always comes with it, sized by what is left of the budget; contextGet
    // makes the whole response fit.
    const left = maxTokens - estimateTokens(JSON.stringify({ entries, folders }));
    const { brief, notices } = assembleBrief(ctx, { scope: scope.row.name, size: left >= 3000 ? "normal" : "micro" }) as { brief: string; notices: string[] };
    const overview = [notices.join(" "), brief].filter(Boolean).join("\n\n");
    const path = `${root}brief.md`;
    if (overview || stored.length) {
      const folder = { path, abstract: `Assembled brief for ${scope.row.name}`, overview, children: stored.map((r) => child(path, r)) };
      folders.push(folder);
      briefs.push({ folder, stored: entry });
    }
  } else if (parsed.type === "skill" || parsed.type === "skills") {
    // A name clash is served by the earliest active skill, else the earliest listed one (LLD 4.3).
    const byName = new Map<string, EntryRow>();
    const skillRows = parsed.type === "skill" ? rowsOf("skill", "AND e.skill_name = ?", [parsed.name]) : rowsOf("skill", "", [], LISTING_COLUMNS);
    for (const r of skillRows.filter(isListed)) {
      const held = byName.get(r.skill_name!);
      if (!held || (held.status !== "active" && r.status === "active")) byName.set(r.skill_name!, r);
    }
    if (parsed.type === "skill") {
      const row = byName.get(parsed.name);
      if (row) entries.push(toEntryOut(db, row, scope.row.name, scope.info.kind));
    } else {
      const skills = [...byName.values()].sort((a, b) => (a.skill_name! < b.skill_name! ? -1 : 1));
      folders.push({
        path: `${root}skills/`,
        abstract: `${skills.length} skills`,
        overview: clipOverview(skills.map((r) => `${r.skill_name}: ${r.summary}`)),
        children: skills.map((r) => child(`${root}skills/${r.skill_name}/SKILL.md`, r)),
      });
    }
  } else if (parsed.type === "journalDay") {
    const bySlug = parsed.slug === undefined ? "" : "AND e.slug = ?";
    const range = journalRange(parsed.year, parsed.month, parsed.day);
    const onDay = rowsOf("journal", `${JOURNAL_RANGE} ${bySlug}`, parsed.slug === undefined ? range : [...range, parsed.slug]).filter((r) => {
      const d = localDate(hlcToMs(r.created_hlc));
      return d.year === parsed.year && d.month === parsed.month && d.day === parsed.day;
    });
    const path = `${root}journal/${parsed.year}/${parsed.month}/${parsed.day}.md`;
    if (parsed.slug !== undefined) file(`${path}#${parsed.slug}`, onDay);
    else for (const r of onDay.filter(isListed)) entries.push(toEntryOut(db, r, scope.row.name, scope.info.kind));
  } else if (parsed.type === "journal") {
    const rows = parsed.year === undefined ? rowsOf("journal", "", [], LISTING_COLUMNS) : rowsOf("journal", JOURNAL_RANGE, journalRange(parsed.year, parsed.month), LISTING_COLUMNS);
    folders.push(journalFolder(db, root, rows.filter(isListed), parsed.year, parsed.month));
  }
  return true; // summary files inside a readable scope are not served yet
}

/** entryColumns without the body text, for listings that show only summaries. */
const LISTING_COLUMNS = entryColumns("e").replace("e.body", "'' AS body");

const JOURNAL_RANGE = "AND e.created_hlc >= ? AND e.created_hlc < ?";

/**
 * HLC bounds of a local year, month or day, for JOURNAL_RANGE. An hlc starts with its physical time
 * as 13 hex digits, so string order is time order. Padded by two hours in case a clock change falls
 * at midnight; callers still filter by exact local date.
 */
function journalRange(year: string, month?: string, day?: string): [string, string] {
  const [y, m, d] = [Number(year), Number(month ?? 1), Number(day ?? 1)];
  const pad = 2 * 3_600_000;
  const from = zonedTime(y, m, d) - pad;
  const to = zonedTime(month === undefined ? y + 1 : y, month !== undefined && day === undefined ? m + 1 : m, day === undefined ? d : d + 1) + pad;
  const bound = (ms: number): string => Math.max(0, ms).toString(16).padStart(13, "0");
  return [bound(from), bound(to)];
}

/** Entries a listing shows (LLD data model 4.2). */
function isListed(r: EntryRow): boolean {
  return !r.purged_at && (r.status === "active" || r.status === "proposed" || r.status === "flagged");
}

/** LLD 4.2: an `.overview` is at most about 4,000 characters. */
function clipOverview(lines: readonly string[]): string {
  const text = lines.join("\n");
  return text.length > 4000 ? `${text.slice(0, 3999)}…` : text;
}

/** `journal/`, `journal/<y>/` or `journal/<y>/<m>/`: the next level down, with counts by significance. */
function journalFolder(db: Database.Database, root: string, rows: EntryRow[], year?: string, month?: string): FolderOut {
  const dated = rows
    .map((r) => ({ r, d: localDate(hlcToMs(r.created_hlc)) }))
    .filter(({ d }) => (year === undefined || d.year === year) && (month === undefined || d.month === month));
  const group = (key: (d: (typeof dated)[number]["d"]) => string): [string, EntryRow[]][] => {
    const out = new Map<string, EntryRow[]>();
    for (const { r, d } of dated) {
      const bucket = out.get(key(d));
      if (bucket) bucket.push(r);
      else out.set(key(d), [r]);
    }
    return [...out].sort(([a], [b]) => (a < b ? -1 : 1));
  };
  const counts = (list: readonly EntryRow[]): string => {
    const by = new Map<string, number>();
    for (const r of list) by.set(r.significance ?? "routine", (by.get(r.significance ?? "routine") ?? 0) + 1);
    return [`${list.length} entries`, [...by].sort().map(([s, n]) => `${s}: ${n}`).join(", ")].filter(Boolean).join("; ");
  };
  const path = `${root}journal/${year === undefined ? "" : `${year}/`}${month === undefined ? "" : `${month}/`}`;
  const children = group((d) => (year === undefined ? d.year : month === undefined ? d.month : d.day)).map(([part, list]) => ({
    path: `${path}${part}${month === undefined ? "/" : ".md"}`,
    summary: counts(list),
  }));
  const now = Date.now();
  // Newest day first, so the clip drops the oldest.
  const days = group((d) => `${d.year}-${d.month}-${d.day}`)
    .reverse()
    .map(([day, list]) => {
      const top = list.map((r) => ({ r, imp: entryImportance(db, r, now) })).sort((a, b) => b.imp - a.imp)[0]!.r;
      return `${day}: ${counts(list)}; top: ${top.summary}`;
    });
  return { path, abstract: counts(dated.map(({ r }) => r)).slice(0, 200), overview: clipOverview(days), children };
}
