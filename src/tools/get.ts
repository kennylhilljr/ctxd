import type Database from "better-sqlite3";
import { accessLevel, atLeast, visibleOrRestricted, type ScopeInfo } from "../access/level.js";
import { recordAccessDenied } from "../store/rejections.js";
import { sealedPoolsForEntry, sealedPoolsForSkill } from "../sealed/lookup.js";
import { loadAccessSnapshot } from "../store/snapshot.js";
import { CtxdError } from "../core/errors.js";
import { parsePath, entryPath, folderFor, type FolderRef, type ParsedPath } from "../fsview/paths.js";
import { parseSkill } from "../skills/skillmd.js";
import { assembleBrief } from "../brief/assemble.js";
import { cutToFit } from "../brief/budget.js";
import { localDate, zonedTime } from "../core/dates.js";
import type { Kind, RelationType, ScopeKind, Status } from "../core/kinds.js";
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
  provenanceLine,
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
 * under the traversal rule; purged entries as stubs; cut to fit max_tokens (BS-5).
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

  const entryById = db.prepare(`SELECT ${entryColumns("e")} FROM entries e WHERE e.entry_id = ?`);
  /** One hop to another entry, access checked again. Null when it is missing or hidden (SK-AC-3). */
  const hop = (entryId: string) => {
    const row = entryById.get(entryId) as EntryRow | undefined;
    if (!row || isHiddenProposedSkill(ctx, row)) return null;
    const scope = scopeById.get(row.scope_id)!;
    const target = { ref: formatRef(scope.row.name, row.entry_id), row };
    return visibleOrRestricted(target, scope.info, client, snapshot, ctx.assumedPools, undefined, Date.now());
  };

  for (const e of entries) {
    const entryId = e.id as string | undefined;
    if (!entryId) continue;
    const outbound = db.prepare("SELECT type, target, note FROM relations WHERE entry_id = ? AND removed_event IS NULL ORDER BY rowid").all(entryId) as {
      type: RelationType;
      target: string;
      note: string | null;
    }[];
    e.links = oncePerRestrictedRef(
      outbound.flatMap((r): Link[] => {
        const link = { type: r.type, ref: r.target, ...(r.note ? { note: r.note } : {}) };
        const targetRef = parseRef(r.target);
        if (!targetRef) return [link]; // file:, commit: and url: targets name no entry
        const target = hop(targetRef.id);
        // A missing entry cannot be checked, so nothing about the link shows. A hidden skill answers
        // the same way, so the two cannot be told apart (SK-AC-3).
        if (!target) return [{ ref: r.target, restricted: true }];
        return ["restricted" in target ? target : { ...link, ref: target.ref }];
      }),
    );
    const siblings = db.prepare("SELECT part, rev, reason FROM entry_siblings WHERE entry_id = ? ORDER BY part, rev").all(entryId);
    if (siblings.length) e.siblings = siblings;

    // A fetched skill lists its lessons whether or not related entries were asked for (SK-8).
    const lessonsOnly = !input.related;
    if (lessonsOnly && e.kind !== "skill") continue;
    // ULIDs use only [0-9A-Z], so the id never contains a LIKE wildcard. parseRef drops url: and
    // other targets that merely end in it.
    const inbound = (
      db.prepare("SELECT entry_id, type, target FROM relations WHERE target LIKE ? AND removed_event IS NULL ORDER BY rowid").all(`%${entryId}`) as {
        entry_id: string;
        type: RelationType;
        target: string;
      }[]
    ).filter((r) => parseRef(r.target)?.id === entryId);
    const hops = [
      ...outbound.map((r) => ({ type: r.type, direction: "outbound", id: parseRef(r.target)?.id })),
      ...inbound.map((r) => ({ type: r.type, direction: "inbound", id: r.entry_id })),
    ];
    const related = oncePerRestrictedRef(
      hops.flatMap(({ type, direction, id }): Related[] => {
        const other = id ? hop(id) : null;
        if (!other) return [];
        // A restricted entry's kind is unknown to the caller, so it cannot be listed as a lesson.
        if ("restricted" in other) return lessonsOnly ? [] : [other];
        const { kind, title, summary, status } = other.row;
        if (lessonsOnly ? kind !== "lesson" || !isListed(other.row) : direction === "inbound" && WITHDRAWN.has(status)) return [];
        return [{ ref: other.ref, type, direction, kind, title, summary, status }];
      }),
    );
    if (related.length) e.related = related;
  }

  const response = fitToBudget(entries, folders, briefs, input.max_tokens);

  // Bump read_stats only for entries actually returned, not ones truncation dropped.
  for (const e of entries) {
    if (e.id) bumpRead(db, e.id as string);
  }

  return response;
}

type Restricted = { ref: string; restricted: true };
type Link = { type: RelationType; ref: string; note?: string } | Restricted;
type Related = { ref: string; type: RelationType; direction: string; kind: Kind; title: string; summary: string; status: Status } | Restricted;

/** Inbound sources that are not offered as related: anyone able to link could push them into a read. */
const WITHDRAWN: ReadonlySet<Status> = new Set(["quarantined", "deleted"]);

/** Several relations with one unreadable entry show as one placeholder, not as a count of them. */
function oncePerRestrictedRef<T extends Link | Related>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (!("restricted" in item)) return true;
    if (seen.has(item.ref)) return false;
    seen.add(item.ref);
    return true;
  });
}

/** The body text a cut entry keeps at least, in serialized characters, before later entries are left out instead. */
const MIN_BODY_CHARS = 400;
/** Ends a body that was cut to fit max_tokens. */
const BODY_CUT_MARKER = "\n… [cut]";

/**
 * BS-5, contract 8.2: the response, with its estimated size never over `maxTokens`. `truncated` is
 * set exactly when something was left out, and `hint` names as many left-out refs as it has room for.
 * What goes first: a brief's stored entry, later entries that would not keep a useful part of their
 * body, related entries, folder listings, body text down to a reserved excerpt, what surrounds an
 * entry, the assembled brief, then the excerpt. A returned entry always keeps its ref and provenance line.
 */
function fitToBudget(entries: EntryOut[], folders: FolderOut[], briefs: BriefOut[], maxTokens: number) {
  const limit = maxTokens * 4;
  let truncated = false;
  let hint = "Fetch fewer ids, or use context_search to find what you need first.";
  // What was left out, appended as it goes: lists lose their tail first, so each reads in order from
  // its end. What the call asked for is kept apart, so it is named before what merely came with it.
  const asked: string[] = [];
  const incidental: string[] = [];
  const names = new Set<string>();
  let namesRoom = Math.min(1000, Math.floor(limit / 5));
  const leftOut = (): string => {
    const kept = new Set(entries.map((e) => e.ref as string));
    let total = names.size;
    for (const ref of kept) if (names.has(ref)) total--;
    const shown = new Set<string>();
    let length = 0;
    fill: for (const list of [asked, incidental]) {
      for (let i = list.length - 1; i >= 0; i--) {
        const name = list[i]!;
        if (kept.has(name) || shown.has(name)) continue;
        if (length + name.length + 2 > namesRoom) break fill;
        length += name.length + 2;
        shown.add(name);
      }
    }
    if (!shown.size) return "";
    return ` Left out: ${[...shown].join(", ")}${shown.size < total ? ` and ${total - shown.size} more` : ""}.`;
  };
  const response = () => ({ entries, ...(folders.length ? { folders } : {}), truncated, ...(truncated ? { hint: hint + leftOut() } : {}) });
  /** Characters of the whole serialized response past the budget; zero or less when it fits. */
  const excess = (): number => JSON.stringify(response()).length - limit;
  if (estimateTokens(JSON.stringify(response())) <= maxTokens) return response();
  truncated = true;

  const omit = (item: unknown, list = incidental): void => {
    const { ref, path, restricted } = item as { ref?: string; path?: string; restricted?: boolean };
    const name = ref ?? path;
    // Only ctxd references and paths can be fetched: a file: or url: link target cannot.
    if (!name?.startsWith("ctxd:") || restricted) return;
    list.push(name);
    names.add(name);
  };
  /** Drop the last items until the response fits or `keep` items are left. */
  const trim = (items: unknown[], keep = 0): void => {
    // Naming what was dropped lengthens the hint, so measure again after each round.
    for (let over = excess(); over > 0 && items.length > keep; over = excess()) dropLast(items, over, keep, omit);
  };
  const shorten = (folder: FolderOut): void => {
    while (folder.overview && excess() > 0) folder.overview = cutToFit(folder.overview, folder.overview.length - excess());
  };
  const byBrief = new Set(briefs.map((b) => b.folder));
  const listings = folders.filter((f) => !byBrief.has(f)).reverse();
  /** The body characters an entry has beyond what it keeps at least. */
  const spare = (e: EntryOut): number => (typeof e.body === "string" ? Math.max(0, serializedLength(e.body) - MIN_BODY_CHARS) : 0);

  // An assembled brief outranks its stored entry, whose reference stays in the folder's children.
  for (const { stored } of briefs) {
    if (!stored || excess() <= 0) continue;
    omit(entries.splice(entries.indexOf(stored), 1)[0], asked);
    hint = "Fetch a stored brief by its ref in children, on its own or with a higher max_tokens.";
  }

  // Later entries go when the rest could not fit even with bodies cut and lists emptied.
  const floor = (): number =>
    JSON.stringify({
      ...response(),
      entries: entries.map((e) => (e.related ? { ...e, related: [] } : e)),
      ...(folders.length ? { folders: folders.map((f) => (byBrief.has(f) ? f : { ...f, overview: "", children: [] })) } : {}),
    }).length - entries.reduce((sum, e) => sum + spare(e), 0);
  while (entries.length > (briefs.length ? 0 : 1) && floor() > limit) omit(entries.pop(), asked);

  // Any number of entries can link to one, so related lists are cut too.
  for (const e of [...entries].reverse()) {
    if (e.related) trim(e.related as Related[]);
  }

  // Listings next: their children say what there is to fetch, and the overview only repeats them.
  if (listings.length && excess() > 0) hint = "Some paths were cut short or left out: fetch them one at a time, or raise max_tokens.";
  for (const folder of listings) {
    shorten(folder);
    trim(folder.children);
  }

  // The later stages each measure the whole response, so stop here when it already fits.
  if (excess() <= 0) return response();

  // Cut the longest bodies to one shared length, so short entries stay whole.
  const bodies = new Map(entries.flatMap((e) => (typeof e.body === "string" ? [[e, e.body] as const] : [])));
  /** Cuts from the original text, down to no less than `least` serialized characters each. */
  const cutBodies = (least: number): void => {
    let cap = Infinity;
    for (let over = excess(); over > 0 && cap > least; over = excess()) {
      cap = Math.max(least, Math.min(cap - 1, sharedCap([...bodies.keys()].map((e) => serializedLength(e.body as string)), over)));
      for (const [e, body] of bodies) {
        if (serializedLength(e.body as string) <= cap) continue;
        const cut = cutBody(body, cap);
        if (serializedLength(cut) >= serializedLength(e.body as string)) continue;
        e.body = cut;
        if (!names.size) hint = "Bodies marked [cut] are incomplete: fetch one ref on its own, or raise max_tokens.";
      }
    }
  };
  // Room held for body text while anything optional remains: half the budget between the entries,
  // or only the minimum beside an assembled brief.
  cutBodies(briefs.length ? MIN_BODY_CHARS : Math.max(MIN_BODY_CHARS, Math.floor(limit / 2 / Math.max(1, entries.length))));

  // What surrounds each entry, down to its ref, provenance line and body: links first, on every entry.
  for (const e of [...entries].reverse()) {
    if (e.links) trim(e.links as Link[]);
  }
  for (const e of [...entries].reverse()) {
    for (const field of ["siblings", "tags", "summary", "title", "path"]) {
      if (excess() > 0) delete e[field];
    }
  }

  // The briefs, last one first. The first brief is never left out here, only shortened.
  const first = briefs[0]?.folder;
  if (excess() > 0 && briefs.length) hint = "Some paths were cut short or left out: fetch them one at a time, or raise max_tokens.";
  for (const folder of [...listings, ...folders.filter((f) => byBrief.has(f)).reverse()]) {
    if (excess() <= 0) break;
    // A brief's text matters most.
    if (byBrief.has(folder)) trim(folder.children, 1);
    shorten(folder);
    if (folder === first) trim(folder.children);
    if (folder !== first && excess() > 0) omit(folders.splice(folders.indexOf(folder), 1)[0], asked);
  }

  // Nothing optional is left, so the bodies give up their reserved room.
  cutBodies(0);

  // Only a budget below the tool's minimum, or very many ids, gets this far.
  while (entries.length && excess() > 0) {
    namesRoom = Math.max(0, namesRoom - excess());
    if (excess() > 0) omit(entries.pop(), asked);
  }
  while (folders.length && excess() > 0) omit(folders.pop(), asked);
  if (excess() > 0) namesRoom = 0;

  return response();
}

/** Characters a string takes in the serialized response, quotes aside. */
function serializedLength(text: string): number {
  return JSON.stringify(text).length - 2;
}

/** The longest common length that removes at least `over` characters from `lengths` when the longer ones are cut to it. */
function sharedCap(lengths: number[], over: number): number {
  const sorted = [...lengths].sort((a, b) => b - a);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) {
    sum += sorted[i]!;
    const cap = Math.floor((sum - over) / (i + 1));
    if (cap >= (sorted[i + 1] ?? 0)) return cap;
  }
  return 0;
}

/**
 * The start of a body and the cut marker, within `max` serialized characters (the marker alone when
 * there is no room). Ends at a paragraph, line, sentence or word break when one is in the second half.
 */
function cutBody(body: string, max: number): string {
  const room = max - serializedLength(BODY_CUT_MARKER);
  let low = 0;
  let high = Math.min(body.length, Math.max(0, room));
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (serializedLength(body.slice(0, mid)) <= room) low = mid;
    else high = mid - 1;
  }
  let head = body.slice(0, low);
  const end = ["\n\n", "\n", ". ", " "]
    .map((mark) => ({ mark, at: head.lastIndexOf(mark) }))
    .find(({ at }) => at > 0 && at >= low / 2);
  if (end) head = head.slice(0, end.at + (end.mark === ". " ? 1 : 0));
  // Never end on half of a surrogate pair.
  else if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return `${head.trimEnd()}${BODY_CUT_MARKER}`;
}

/** Drop the last items until `over` serialized characters, separators included, are gone or `keep` items are left. */
function dropLast(items: unknown[], over: number, keep: number, dropped: (item: unknown) => void): void {
  while (over > 0 && items.length > keep) {
    const item = items.pop();
    dropped(item);
    over -= JSON.stringify(item).length + 1;
  }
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
    provenance: provenanceLine(db, formatRef(scope, row.entry_id), row),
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
  if (parsed.type === "root") {
    folders.push(rootFolder(ctx, scopeByName, canRead));
    return true;
  }
  if (parsed.type === "summary" && parsed.of.at === "root") {
    folders.push(summaryFile(rootFolder(ctx, scopeByName, canRead), parsed.file));
    return true;
  }
  // Any path inside a scope the client cannot read is a denied read (PA-AC-1), summary files included.
  const target = parsed.type === "summary" ? (parsed.of as Exclude<FolderRef, { at: "root" }>).scope : parsed.scope;
  const scope = scopeByName.get(target);
  if (!scope || !readOrDeny(scope.row.scope_id)) return false;
  const root = `ctxd://${scope.row.name}/`;
  const rowsOf = scopeRows(ctx, scope.row.scope_id);
  const child = (path: string, r: EntryRow): FolderOut["children"][number] => ({
    path,
    ref: formatRef(scope.row.name, r.entry_id),
    kind: r.kind,
    summary: labeled(r),
    status: r.status,
  });
  /** A file path: its entry, or, when several match, a listing of all of them (LLD 4.2 "Collisions"). */
  const file = (path: string, rows: EntryRow[]): void => {
    if (rows.length === 1) entries.push(toEntryOut(db, rows[0]!, scope.row.name, scope.info.kind));
    else if (rows.length > 1)
      folders.push({
        path,
        abstract: `${rows.length} entries share this path`,
        overview: clipOverview(rows.map(labeled)),
        children: rows.map((r) => child(path, r)),
      });
  };
  if (parsed.type === "scope") {
    folders.push(scopeFolder(ctx, scope));
  } else if (parsed.type === "folder") {
    folders.push(kindFolder(ctx, scope, parsed.folder, parsed.kind));
  } else if (parsed.type === "summary") {
    const folder = summarized(ctx, scope, parsed.of as Exclude<FolderRef, { at: "root" }>);
    // A skill the caller cannot see answers like one that does not exist (SK-AC-3).
    if (!folder) return false;
    folders.push(summaryFile(folder, parsed.file));
  } else if (parsed.type === "entry") {
    file(`${root}${parsed.folder}/${parsed.slug}.md`, rowsOf(parsed.kind, "AND e.slug = ?", [parsed.slug]));
  } else if (parsed.type === "brief") {
    const stored = briefsInForce(rowsOf("brief"));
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
  } else if (parsed.type === "skill") {
    const row = servedSkills(rowsOf("skill", "AND e.skill_name = ?", [parsed.name]))[0];
    if (row) entries.push(toEntryOut(db, row, scope.row.name, scope.info.kind));
  } else if (parsed.type === "skills") {
    folders.push(skillsFolder(ctx, scope));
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
    folders.push(journalListing(ctx, scope, parsed.year, parsed.month));
  }
  return true;
}

type ReadableScope = { row: { scope_id: string; name: string }; info: ScopeInfo };

/**
 * Rows of one kind in one scope that the caller may see, oldest first, narrowed in SQL by `where`.
 * Callers check the scope's access first.
 */
function scopeRows(ctx: RequestContext, scopeId: string) {
  return (kind: Kind, where = "", params: readonly string[] = [], columns = entryColumns("e")): EntryRow[] =>
    (ctx.db.prepare(`SELECT ${columns} FROM entries e WHERE e.scope_id = ? AND e.kind = ? ${where} ORDER BY e.created_hlc, e.entry_id`).all(scopeId, kind, ...params) as EntryRow[]).filter(
      (r) => !isHiddenProposedSkill(ctx, r),
    );
}

/** An entry's summary line, saying so when it is not plainly active (LLD data model 4.2). */
function labeled(r: EntryRow): string {
  return r.status === "active" ? r.summary : `${r.summary} (${r.status})`;
}

/** The listed skills by name. A name clash is served by the earliest active skill, else the earliest listed one (LLD 4.3). */
function servedSkills(rows: EntryRow[]): EntryRow[] {
  const byName = new Map<string, EntryRow>();
  for (const r of rows.filter(isListed)) {
    const held = byName.get(r.skill_name!);
    if (!held || (held.status !== "active" && r.status === "active")) byName.set(r.skill_name!, r);
  }
  return [...byName.values()].sort((a, b) => (a.skill_name! < b.skill_name! ? -1 : 1));
}

/** The brief entries in force; proposed ones stand in only while there is none (LLD 4.2, KM-17). */
function briefsInForce(rows: EntryRow[]): EntryRow[] {
  const current = rows.filter((r) => r.status === "active" || r.status === "flagged");
  return current.length ? current : rows.filter((r) => r.status === "proposed");
}

/** The counts per kind that a scope's listing and summaries show: listed entries the caller can see. */
function kindCounts(ctx: RequestContext, scope: ReadableScope): { kind: Kind; n: number }[] {
  // Another agent's proposed skill does not count (SK-AC-3); the rest matches isListed.
  const queried = ctx.db
    .prepare(
      `SELECT kind, COUNT(*) AS n FROM entries WHERE scope_id = ? AND status IN ('active','proposed','flagged') AND purged_at IS NULL
         AND NOT (kind = 'skill' AND status = 'proposed' AND ? = 0 AND created_by != ?)
       GROUP BY kind`,
    )
    .all(scope.row.scope_id, ctx.vendor === "human" ? 1 : 0, ctx.clientId) as { kind: Kind; n: number }[];
  if (scope.info.kind !== "me") return queried;
  return [
    ...ME_FOLDER_KINDS.map((kind) => ({ kind, n: queried.find((c) => c.kind === kind)?.n ?? 0 })),
    ...queried.filter((c) => !ME_FOLDER_KINDS.includes(c.kind)),
  ];
}

/**
 * A scope's one line: its description, else its brief's summary, else what it holds.
 * The caller has checked access.
 */
function scopeAbstract(ctx: RequestContext, scope: ReadableScope, counts: readonly { kind: Kind; n: number }[], brief: EntryRow | undefined): string {
  const { description } = ctx.db.prepare("SELECT description FROM scopes WHERE scope_id = ?").get(scope.row.scope_id) as { description: string };
  const held = counts.filter((c) => c.n > 0);
  const total = held.reduce((sum, c) => sum + c.n, 0);
  const holds = [`${scope.row.name}: ${total} entries`, held.map((c) => `${c.kind}: ${c.n}`).join(", ")].filter(Boolean).join("; ");
  return clipAbstract(description || (brief ? labeled(brief) : holds));
}

function scopeFolder(ctx: RequestContext, scope: ReadableScope): FolderOut {
  const counts = kindCounts(ctx, scope);
  const briefs = briefsInForce(scopeRows(ctx, scope.row.scope_id)("brief"));
  const countLines = counts.map((c) => `${c.kind}: ${c.n}`).join("\n");
  // The brief body comes first but is the part clipped, so the counts always survive.
  const body = clip(briefs.map((r) => r.body).join("\n\n"), OVERVIEW_MAX - countLines.length - 2);
  return {
    path: `ctxd://${scope.row.name}/`,
    abstract: scopeAbstract(ctx, scope, counts, briefs[0]),
    overview: [body, countLines].filter(Boolean).join("\n\n"),
    children: counts.map((c) => ({ path: childFolderPath(scope.row.name, c.kind, scope.info.kind), summary: `${c.n} ${c.kind} entries` })),
  };
}

function rootFolder(ctx: RequestContext, scopeByName: Map<string, ReadableScope>, canRead: (scopeId: string) => boolean): FolderOut {
  const lines = [...scopeByName.values()]
    .filter((s) => canRead(s.row.scope_id) && s.info.kind !== "hold")
    .map((s) => ({ name: s.row.name, abstract: scopeAbstract(ctx, s, kindCounts(ctx, s), briefsInForce(scopeRows(ctx, s.row.scope_id)("brief"))[0]) }));
  return {
    path: "ctxd://",
    abstract: `${lines.length} readable scopes`,
    // A counting abstract already starts with the scope's name.
    overview: clipOverview(lines.map((l) => (l.abstract.startsWith(`${l.name}: `) ? l.abstract : `${l.name}: ${l.abstract}`))),
    children: lines.map((l) => ({ path: `ctxd://${l.name}/`, summary: l.abstract })),
  };
}

/** Every listed entry of a kind, most important first; the overview keeps the top 15. */
function kindFolder(ctx: RequestContext, scope: ReadableScope, folder: string, kind: Kind): FolderOut {
  const rows = scopeRows(ctx, scope.row.scope_id)(kind, "", [], LISTING_COLUMNS).filter(isListed);
  const now = Date.now();
  const ranked = rows.map((r) => ({ r, imp: entryImportance(ctx.db, r, now) })).sort((a, b) => b.imp - a.imp).map(({ r }) => r);
  const newest = rows[rows.length - 1]; // scopeRows returns oldest first
  const path = `ctxd://${scope.row.name}/${folder}/`;
  return {
    path,
    abstract: clipAbstract(`${rows.length} entries${newest ? `; newest: ${labeled(newest)}` : ""}`),
    overview: clipOverview(ranked.slice(0, 15).map(labeled)),
    children: ranked.map((r) => ({ path: `${path}${r.slug}.md`, ref: formatRef(scope.row.name, r.entry_id), kind: r.kind, summary: labeled(r), status: r.status })),
  };
}

function journalListing(ctx: RequestContext, scope: ReadableScope, year?: string, month?: string): FolderOut {
  const rowsOf = scopeRows(ctx, scope.row.scope_id);
  const rows = year === undefined ? rowsOf("journal", "", [], LISTING_COLUMNS) : rowsOf("journal", JOURNAL_RANGE, journalRange(year, month), LISTING_COLUMNS);
  return journalFolder(ctx.db, `ctxd://${scope.row.name}/`, rows.filter(isListed), year, month);
}

/** The `skills/` folder: every listed skill the caller may see, by name. */
function skillsFolder(ctx: RequestContext, scope: ReadableScope): FolderOut {
  const path = `ctxd://${scope.row.name}/skills/`;
  const skills = servedSkills(scopeRows(ctx, scope.row.scope_id)("skill", "", [], LISTING_COLUMNS));
  return {
    path,
    abstract: `${skills.length} skills`,
    overview: clipOverview(skills.map((r) => `${r.skill_name}: ${labeled(r)}`)),
    children: skills.map((r) => ({ path: `${path}${r.skill_name}/SKILL.md`, ref: formatRef(scope.row.name, r.entry_id), kind: r.kind, summary: labeled(r), status: r.status })),
  };
}

/** A `skills/<name>/` folder: the skill's description and SKILL.md frontmatter, or null when there is none to see. */
function skillFolder(ctx: RequestContext, scope: ReadableScope, name: string): FolderOut | null {
  const row = servedSkills(scopeRows(ctx, scope.row.scope_id)("skill", "AND e.skill_name = ?", [name]))[0];
  if (!row) return null;
  let description = row.summary;
  let frontmatter = "";
  try {
    ({ description, frontmatter } = parseSkill(name, row.body));
  } catch {
    // A stored body that is not a valid SKILL.md still has its summary line.
  }
  const status = row.status === "active" ? "" : ` (${row.status})`;
  return {
    path: `ctxd://${scope.row.name}/skills/${name}/`,
    abstract: `${clip(description, ABSTRACT_MAX - status.length)}${status}`,
    overview: clip(frontmatter, OVERVIEW_MAX),
    children: [],
  };
}

/** The folder a summary file inside a scope belongs to. */
function summarized(ctx: RequestContext, scope: ReadableScope, of: Exclude<FolderRef, { at: "root" }>): FolderOut | null {
  switch (of.at) {
    case "scope":
      return scopeFolder(ctx, scope);
    case "kind":
      return kindFolder(ctx, scope, of.folder, of.kind);
    case "skills":
      return skillsFolder(ctx, scope);
    case "skill":
      return skillFolder(ctx, scope, of.name);
    case "journal":
      return journalListing(ctx, scope, of.year, of.month);
  }
}

/** `.abstract` carries the one line; `.overview` adds the longer text. Neither lists children. */
function summaryFile(folder: FolderOut, file: ".abstract" | ".overview"): FolderOut {
  return { path: `${folder.path}${file}`, abstract: folder.abstract, overview: file === ".overview" ? folder.overview : "", children: [] };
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

/** LLD 4.2: an `.abstract` is at most 200 characters, an `.overview` at most about 4,000. */
const ABSTRACT_MAX = 200;
const OVERVIEW_MAX = 4000;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** One line, whatever the source text holds. */
function clipAbstract(text: string): string {
  return clip(text.replace(/\s+/g, " "), ABSTRACT_MAX);
}

function clipOverview(lines: readonly string[]): string {
  return clip(lines.join("\n"), OVERVIEW_MAX);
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
      return `${day}: ${counts(list)}; top: ${labeled(top)}`;
    });
  return { path, abstract: clipAbstract(counts(dated.map(({ r }) => r))), overview: clipOverview(days), children };
}
