/** `ctxd read <ctxd://path>` (SPEC v6 section 4.2, 13): print an entry, or a folder's overview. */
import { parseArgs } from "node:util";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { resolveDataDir, resolveHumanRequestContext, NO_TOKEN_LIMIT } from "./common.js";
import { openDatabase } from "../store/db.js";
import { contextGet } from "../tools/get.js";
import { CtxdError } from "../core/errors.js";

interface GetResult {
  entries: { ref: string; path: string; kind: string; title: string; body: string; status: string; superseded_by?: string | { ref: string; restricted: true } }[];
  folders?: { path: string; abstract: string; overview: string }[];
}

/** One line for a superseded entry's replacement (KM-AC-2), shared by `ctxd read` and `ctxd show`. */
export function formatSupersededBy(value: string | { ref: string; restricted: true }): string {
  return typeof value === "string" ? value : `${value.ref} (restricted)`;
}

export function printRead(db: Database.Database, path: string): number {
  const ctx = resolveHumanRequestContext(db);
  const result = contextGet(ctx, { ids: [path], related: false, max_tokens: NO_TOKEN_LIMIT }) as GetResult;

  if (result.entries.length) {
    // A journal day file holds several entries.
    result.entries.forEach((e, i) => {
      if (i > 0) console.log("");
      console.log(`${e.path}  (${e.kind}, ${e.status})`);
      console.log(`Title: ${e.title}`);
      if (e.superseded_by) console.log(`Superseded by: ${formatSupersededBy(e.superseded_by)}`);
      console.log("");
      console.log(e.body);
    });
    return 0;
  }
  if (result.folders?.length) {
    const folder = result.folders[0]!;
    console.log(`${folder.path}  (${folder.abstract})`);
    console.log("");
    console.log(folder.overview);
    return 0;
  }
  throw new CtxdError("NOT_FOUND", `Nothing found at ${path}`);
}

export function run(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { "data-dir": { type: "string" }, config: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const path = positionals[0];
  if (!path) {
    console.error("Usage: ctxd read <ctxd://path>");
    return 1;
  }
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    return printRead(db, path);
  } catch (err) {
    console.error(`ctxd read: ${err instanceof CtxdError ? err.message : String(err)}`);
    return 1;
  } finally {
    db.close();
  }
}
