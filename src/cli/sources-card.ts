/**
 * `ctxd sources-card --session <id> [--client claude-code] [--since <ms>]` (HK-20, LLD: Hooks v6
 * section 9.11): one line naming the ctxd entries injected or read in a session since a time, for
 * example `ctxd · 6 entries · 2 decisions · 1 handoff`. The `ctxd-sources` Claude Code mod runs it
 * from `turn.complete` with the turn's start time and prints the line under the answer. Reads only
 * the session's sources state file (never the database or the server) and always exits 0; prints
 * nothing when `hooks.sources_card` (or `hooks`) is off or nothing was recorded.
 */
import { parseArgs } from "node:util";
import { resolveConfigPath, resolveDataDir } from "./common.js";
import { loadConfig } from "../config/config.js";
import { isFlagOn, resolveFlags } from "../config/flags.js";
import { readStateFile } from "../hooks/stateFile.js";
import { formatSourcesCard, refsSince, sourcesFilePath, type SourcesState } from "../hooks/sourcesCard.js";

export async function runSourcesCardCommand(argv: string[]): Promise<number> {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        session: { type: "string" },
        client: { type: "string", default: "claude-code" },
        since: { type: "string", default: "0" },
        "data-dir": { type: "string" },
        config: { type: "string" },
      },
      strict: true,
    });
    if (!values.session || !values.client) return 0;
    const since = Number(values.since);
    if (!Number.isFinite(since)) return 0;
    const configPath = resolveConfigPath({ configPath: values.config });
    if (!isFlagOn(resolveFlags(loadConfig(configPath)), "hooks.sources_card")) return 0;
    const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
    const path = sourcesFilePath(dataDir, `${values.client}:${values.session}`);
    if (!path) return 0;
    const state = readStateFile<SourcesState>(path);
    const line = formatSourcesCard(refsSince(state, since));
    if (line) console.log(line);
  } catch {
    // the card is decoration: never fail the mod that asked for it
  }
  return 0;
}
