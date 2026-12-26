/**
 * `ctxd grep <pattern> [<ctxd://path>]` (CLI reference 13, FS-5, FR-44): full-text search within a
 * folder, through the same search as context_search, so ranking and access rules match. Read-only,
 * as the human client. No match exits 0.
 */
import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { resolveConfigPath, resolveDataDir, resolveHumanRequestContext, NO_TOKEN_LIMIT } from "./common.js";
import { loadConfig } from "../config/config.js";
import { resolveFlags } from "../config/flags.js";
import { openDatabase } from "../store/db.js";
import { contextSearch } from "../tools/search.js";
import type { SearchResponse } from "../search/fts.js";
import { loadScopeInfos } from "../tools/support.js";
import { parsePath } from "../fsview/paths.js";
import { CtxdError } from "../core/errors.js";

const ROOT = "ctxd://";

/** The `scope` or `path` input for context_search. Throws on a bad path, a file or an unknown scope. */
function searchTarget(db: Database.Database, path: string): { scope: string } | { path: string } {
  const parsed = parsePath(path);
  if (parsed.type === "root") return { scope: "*" };
  const folder = ["scope", "folder", "skills", "journal"].includes(parsed.type) || (parsed.type === "skill" && !parsed.file);
  // A summary file has no `scope` of its own and is refused here too.
  if (!folder || !("scope" in parsed)) throw new CtxdError("VALIDATION", `Not a folder: ${path}`);
  if (!loadScopeInfos(db).some(({ row }) => row.name === parsed.scope)) throw new CtxdError("NOT_FOUND", `Unknown scope: ${parsed.scope}`);
  return { path };
}

export async function printGrep(db: Database.Database, pattern: string, path: string, flags?: Map<string, boolean>): Promise<number> {
  // No dataDir, so the search stays full-text even with semantic_search on: the vector half would
  // return near neighbours that do not contain the pattern.
  const ctx = { ...resolveHumanRequestContext(db), flags };
  const { results } = (await contextSearch(ctx, {
    ...searchTarget(db, path),
    query: pattern,
    limit: Number.MAX_SAFE_INTEGER,
    max_tokens: NO_TOKEN_LIMIT,
    include_proposed: true,
  })) as SearchResponse;

  if (!results.length) console.log(`No matches in ${path}`);
  for (const r of results) {
    console.log(`${r.path}  ${r.title}${r.status === "active" ? "" : ` (${r.status})`}`);
    console.log(`  ${r.snippet.replace(/\s+/g, " ").trim()}`);
  }
  return 0;
}

export async function run(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { "data-dir": { type: "string" }, config: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const [pattern, path = ROOT] = positionals;
  if (!pattern?.trim() || positionals.length > 2) {
    console.error("Usage: ctxd grep <pattern> [<ctxd://path>]");
    return 1;
  }
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const configPath = resolveConfigPath({ configPath: values.config });
  const flags = existsSync(configPath) ? resolveFlags(loadConfig(configPath)) : undefined;
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    return await printGrep(db, pattern, path, flags);
  } catch (err) {
    console.error(`ctxd grep: ${err instanceof CtxdError ? err.message : String(err)}`);
    return 1;
  } finally {
    db.close();
  }
}
