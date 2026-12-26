/**
 * `ctxd claims [<scope>]` (CLI reference, CL-11, CL-12): current claims with holder, session state,
 * declared paths, expiry, overlaps and drift. Read-only, as the human client.
 */
import { parseArgs } from "node:util";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { resolveDataDir, resolveHumanRequestContext } from "./common.js";
import { openDatabase } from "../store/db.js";
import { handleClaim } from "../store/claim.js";
import { loadScopeInfos } from "../tools/support.js";
import { CtxdError } from "../core/errors.js";
import type { OverlapPair } from "../claims/intent.js";

interface ListedClaim {
  ref: string;
  title: string;
  holder: string;
  holder_session_state: string;
  state: string;
  paths: string[] | null;
  expires_at: string;
  tentative: boolean;
  overlaps: { ref: string; holder: string; patterns: OverlapPair[] }[];
  drift: string[] | null;
  drift_omitted?: number;
}

/**
 * A lease stays `active` in the table past its expiry until someone takes it over. A released one
 * is no longer current, but is still listed when it recorded drift, which only a release does.
 * A taken-over claim is replaced by the new holder's, so it has no row of its own.
 */
function shownState(c: ListedClaim, now: number): string | null {
  if (c.state === "released") return c.drift?.length ? "released" : null;
  return c.state === "active" && Date.parse(c.expires_at) < now ? "expired" : c.state;
}

function claimLines(scope: string, c: ListedClaim, state: string): string[] {
  const paths = c.paths === null ? "unknown" : c.paths.join(", ") || "none";
  const overlaps = c.overlaps.map((o) => `${o.ref} (${o.holder}): ${o.patterns.map((p) => `${p.mine} with ${p.theirs}`).join(", ")}`);
  const omitted = c.drift_omitted ? ` (and ${c.drift_omitted} more)` : "";
  return [
    `${c.ref}  ${c.title}`,
    `  scope: ${scope} · ${state}${c.tentative ? " (tentative)" : ""} · holder: ${c.holder} (session ${c.holder_session_state}) · expires: ${c.expires_at}`,
    `  paths: ${paths}`,
    `  overlaps: ${overlaps.join("; ") || "none"}`,
    `  drift: ${c.drift?.length ? c.drift.join(", ") + omitted : "none"}`,
  ];
}

export function printClaims(db: Database.Database, scopeArg: string | undefined): number {
  const ctx = resolveHumanRequestContext(db);
  const scopes = scopeArg !== undefined ? [scopeArg] : loadScopeInfos(db).map(({ row }) => row.name).sort();
  const now = Date.now();
  const lines = scopes.flatMap((scope) => {
    // `list` writes nothing and ignores the TTL; an unknown scope throws NOT_FOUND.
    const { leases } = handleClaim(ctx, { scope, action: "list", ttl_minutes: 0 }) as { leases: ListedClaim[] };
    return leases.flatMap((c) => {
      const state = shownState(c, now);
      return state === null ? [] : claimLines(scope, c, state);
    });
  });
  if (lines.length === 0) console.log(scopeArg !== undefined ? `No claims in ${scopeArg}.` : "No claims.");
  for (const line of lines) console.log(line);
  return 0;
}

export function run(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { "data-dir": { type: "string" }, config: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    return printClaims(db, positionals[0]);
  } catch (err) {
    console.error(`ctxd claims: ${err instanceof CtxdError ? err.message : String(err)}`);
    return 1;
  } finally {
    db.close();
  }
}
