/** `ctxd stats [--since <time>]` (SPEC v6 section 8.5, 13; BS-20): response sizes per tool and client.
 * With `--since`, also the largest responses and the brief sizes against their budgets, reading only
 * `tool_metrics`, so clients appear by id. Neither form reads entry content. */
import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { resolveConfigPath, resolveDataDir } from "./common.js";
import { BASE_CHARS } from "../brief/assemble.js";
import { loadConfig } from "../config/config.js";
import { CtxdError } from "../core/errors.js";
import { CLAUDE_CODE_ADAPTER } from "../hooks/adapters.js";
import { parseWhen } from "../journal/time.js";
import { openDatabase } from "../store/db.js";

interface StatsRow {
  tool: string;
  client: string;
  calls: number;
  avg_tokens: number;
  max_tokens: number;
  truncated: number;
}

const LARGEST_LIMIT = 5;

export interface SinceOptions {
  /** Count rows recorded at or after this instant, in epoch milliseconds. */
  from: number;
  /** The `--since` value as typed, for messages. */
  label: string;
  /** The SessionStart brief's character budget on this machine. */
  sessionStartMaxChars: number;
}

/** Every brief that is metered, with its character budget (SPEC 11.1). */
function briefBudgets(sessionStartMaxChars: number): [tool: string, budget: number][] {
  return [
    ["hook:session-start", sessionStartMaxChars],
    ["hook:subagent-start", BASE_CHARS.micro],
    // The requested size is not metered, so only the largest budget can be checked.
    ["context_brief", BASE_CHARS.full],
  ];
}

function printLargestAndBriefs(db: Database.Database, from: string, sessionStartMaxChars: number): void {
  const largest = db
    .prepare(
      `SELECT at, tool, client_id AS client, chars, est_tokens, truncated
       FROM tool_metrics WHERE at >= ? ORDER BY chars DESC, at DESC LIMIT ?`,
    )
    .all(from, LARGEST_LIMIT) as { at: string; tool: string; client: string; chars: number; est_tokens: number; truncated: number }[];
  console.log("\nLargest responses:");
  console.log("at                        tool                 client_id                    chars  est_tokens  truncated");
  for (const r of largest) {
    console.log(
      `${r.at.padEnd(25)} ${r.tool.padEnd(20)} ${r.client.padEnd(26)} ${String(r.chars).padStart(7)}  ${String(r.est_tokens).padStart(10)}  ${(r.truncated ? "yes" : "no").padStart(9)}`,
    );
  }

  const sizes = db.prepare("SELECT COUNT(*) AS calls, MAX(chars) AS largest, SUM(chars > ?) AS over FROM tool_metrics WHERE tool = ? AND at >= ?");
  console.log("\nBrief sizes against budgets (chars):");
  console.log("brief                 calls  largest   budget  over");
  for (const [tool, budget] of briefBudgets(sessionStartMaxChars)) {
    const r = sizes.get(budget, tool, from) as { calls: number; largest: number | null; over: number | null };
    console.log(`${tool.padEnd(20)} ${String(r.calls).padStart(6)}  ${String(r.largest ?? "-").padStart(7)}  ${String(budget).padStart(7)}  ${String(r.over ?? 0).padStart(4)}`);
  }
  console.log("context_brief sizes include the whole response, and are checked against the full budget.");
}

export function printStats(db: Database.Database, since?: SinceOptions): number {
  const from = since ? new Date(since.from).toISOString() : "";
  // The default report names clients; the --since report reads tool_metrics alone.
  const [client, source] = since
    ? ["m.client_id", "tool_metrics m"]
    : ["c.name", "tool_metrics m JOIN clients c ON c.client_id = m.client_id"];
  const rows = db
    .prepare(
      `SELECT m.tool AS tool, ${client} AS client, COUNT(*) AS calls,
              CAST(ROUND(AVG(m.est_tokens)) AS INTEGER) AS avg_tokens, MAX(m.est_tokens) AS max_tokens,
              SUM(m.truncated) AS truncated
       FROM ${source} WHERE m.at >= ?
       GROUP BY m.tool, ${client} ORDER BY m.tool, ${client}`,
    )
    .all(from) as StatsRow[];

  if (rows.length === 0) {
    console.log(since ? `No tool calls recorded since ${since.label}.` : "No tool calls recorded yet.");
    return 0;
  }
  const width = since ? 26 : 20; // a client id is 26 characters
  console.log(`tool                 ${(since ? "client_id" : "client").padEnd(width)} calls  avg_tokens  max_tokens  truncated`);
  for (const r of rows) {
    console.log(
      `${r.tool.padEnd(20)} ${r.client.padEnd(width)} ${String(r.calls).padStart(5)}  ${String(r.avg_tokens).padStart(10)}  ${String(r.max_tokens).padStart(10)}  ${String(r.truncated).padStart(9)}`,
    );
  }
  if (since) printLargestAndBriefs(db, from, since.sessionStartMaxChars);
  return 0;
}

/** Parsed `--since`, with the SessionStart budget the hooks would use here (readMoments.ts). */
function sinceOptions(value: string, configPath: string | undefined): SinceOptions {
  const from = parseWhen(value, Date.now(), { field: "--since" });
  const path = resolveConfigPath({ configPath });
  const configured = existsSync(path) ? loadConfig(path).hooks.session_start_max_chars : undefined;
  return { from, label: value, sessionStartMaxChars: configured ?? CLAUDE_CODE_ADAPTER.limits.sessionStartMaxChars! };
}

export function run(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: { since: { type: "string" }, "data-dir": { type: "string" }, config: { type: "string" } },
    strict: true,
  });
  let since: SinceOptions | undefined;
  try {
    if (values.since !== undefined) since = sinceOptions(values.since, values.config);
  } catch (err) {
    console.error(`ctxd stats: ${err instanceof CtxdError ? [err.message, err.hint].filter(Boolean).join(". ") : String(err)}`);
    return 1;
  }
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    return printStats(db, since);
  } finally {
    db.close();
  }
}
