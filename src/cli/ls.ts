/** `ctxd ls <ctxd://path> [--all]` (SPEC v6 section 4.2, 13): list a ctxd:// folder with summary lines.
 * `--all` adds the entries under the path that a normal listing leaves out (LLD data model 4.2). */
import { parseArgs } from "node:util";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { resolveDataDir, resolveHumanRequestContext, NO_TOKEN_LIMIT } from "./common.js";
import { openDatabase } from "../store/db.js";
import { contextGet } from "../tools/get.js";
import { CtxdError } from "../core/errors.js";
import { localDate } from "../core/dates.js";
import type { Kind, ScopeKind, Status } from "../core/kinds.js";
import { entryPath, parsePath, type ParsedPath } from "../fsview/paths.js";
import { formatRef } from "../model/refs.js";
import { hlcToMs } from "../tools/support.js";

interface GetResult {
  entries: { ref: string; path: string; kind: string; summary: string; purged?: boolean }[];
  folders?: { path: string; abstract: string; children: { path: string; summary: string }[] }[];
}

interface LeftOutRow {
  entry_id: string;
  scope: string;
  scope_kind: ScopeKind;
  kind: Kind;
  status: Status;
  slug: string;
  skill_name: string | null;
  summary: string;
  created_hlc: string;
  purged_at: string | null;
}

/** Whether a normal listing of `parsed` would hold this entry if its status allowed it. */
function isUnder(parsed: ParsedPath, r: LeftOutRow): boolean {
  switch (parsed.type) {
    case "root":
    case "scope":
      return true;
    case "folder":
      return r.kind === parsed.kind;
    case "brief":
      return r.kind === "brief";
    case "skills":
      return r.kind === "skill";
    case "skill":
      return r.kind === "skill" && r.skill_name === parsed.name;
    case "journal":
    case "journalDay": {
      // A day file with a #slug names one entry, which it shows whatever its status.
      if (r.kind !== "journal" || (parsed.type === "journalDay" && parsed.slug !== undefined)) return false;
      const d = localDate(hlcToMs(r.created_hlc));
      return (
        (parsed.year === undefined || d.year === parsed.year) &&
        (parsed.month === undefined || d.month === parsed.month) &&
        (parsed.type !== "journalDay" || d.day === parsed.day)
      );
    }
    default:
      return false; // a single entry file or a folder summary lists nothing
  }
}

/** One line per entry under `path` that a normal listing leaves out, oldest first. A purged entry shows its reference only. */
function leftOutLines(db: Database.Database, path: string, scopes: readonly string[]): string[] {
  const parsed = parsePath(path);
  const query = db.prepare(
    `SELECT e.entry_id, s.name AS scope, s.kind AS scope_kind, e.kind, e.status, e.slug, e.skill_name, e.summary, e.created_hlc, e.purged_at
     FROM entries e JOIN scopes s ON s.scope_id = e.scope_id
     WHERE s.name = ? AND (e.purged_at IS NOT NULL OR e.status NOT IN ('active','proposed','flagged'))
     ORDER BY e.created_hlc, e.entry_id`,
  );
  return scopes
    .flatMap((scope) => query.all(scope) as LeftOutRow[])
    .filter((r) => isUnder(parsed, r))
    .map((r) => {
      if (r.purged_at) return `${formatRef(r.scope, r.entry_id)}  (purged)`;
      const file = entryPath({
        scope: r.scope,
        scopeKind: r.scope_kind,
        kind: r.kind,
        slug: r.slug,
        skillName: r.skill_name ?? undefined,
        createdAt: new Date(hlcToMs(r.created_hlc)),
      });
      return `${file}  ${r.summary} (${r.status})`;
    });
}

export function printLs(db: Database.Database, path: string, all = false): number {
  const ctx = resolveHumanRequestContext(db);
  // contextGet goes first: it validates the path and answers an unknown or unreadable scope.
  const result = contextGet(ctx, { ids: [path], related: false, max_tokens: NO_TOKEN_LIMIT }) as GetResult;
  const folder = result.folders?.[0];
  let leftOut: string[] = [];
  if (all) {
    const parsed = parsePath(path);
    // The root covers the scopes it lists.
    const scopes = parsed.type === "root" ? (folder?.children ?? []).map((c) => c.path.slice("ctxd://".length, -1)) : "scope" in parsed ? [parsed.scope] : [];
    leftOut = leftOutLines(db, path, scopes);
  }

  if (folder) {
    console.log(`${folder.path}  (${folder.abstract})`);
    for (const c of folder.children) console.log(`  ${c.path}  ${c.summary}`);
  } else if (result.entries.length) {
    for (const e of result.entries) console.log(all && e.purged ? `${e.ref}  (purged)` : `${e.path}  (${e.kind})  ${e.summary}`);
  } else if (!leftOut.length) {
    throw new CtxdError("NOT_FOUND", `Nothing found at ${path}`);
  }
  for (const line of leftOut) console.log(`  ${line}`);
  return 0;
}

export function run(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { all: { type: "boolean" }, "data-dir": { type: "string" }, config: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const path = positionals[0] ?? "ctxd://";
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    return printLs(db, path, values.all);
  } catch (err) {
    console.error(`ctxd ls: ${err instanceof CtxdError ? err.message : String(err)}`);
    return 1;
  } finally {
    db.close();
  }
}
