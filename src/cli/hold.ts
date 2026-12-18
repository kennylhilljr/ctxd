/**
 * `ctxd hold` (LLD security and access v2, 10.5.1; CLI reference v3): holding scopes and access
 * requests, human only. The CLI always acts as the human client; src/store/hold.ts refuses any
 * other client, so the same operations can never be reached by an agent.
 *
 *   ctxd hold list                                          holding scopes and open requests
 *   ctxd hold show <client>                                 a holding scope's entries and requests
 *   ctxd hold promote <ref> --to <scope> [--approve]        copy one held entry into a scope
 *   ctxd hold discard <ref>                                 drop one held entry
 *   ctxd hold adopt <client> --pool <pool> [--to <scope>]   add to a pool, move approved entries
 *   ctxd hold decide <request> allow [--approve]
 *                              | grant [--level <l>] --for <duration>
 *                              | pool [--pool <pool>]
 *                              | deny [--discard]
 */
import { parseArgs } from "node:util";
import { join } from "node:path";
import { resolveDataDir, resolveHumanWriteContext } from "./common.js";
import { parseDuration } from "./grant.js";
import { openDatabase } from "../store/db.js";
import { CtxdError } from "../core/errors.js";
import { GRANT_LEVELS, type AccessLevel } from "../core/kinds.js";
import {
  adoptClient,
  decideAccessRequest,
  discardHeld,
  listAccessRequests,
  listHoldingScopes,
  promoteHeld,
  showHold,
  type AccessDecision,
  type AccessRequestView,
} from "../store/hold.js";

export const HOLD_USAGE = [
  "Usage: ctxd hold <subcommand>",
  "  list                                          Holding scopes and open access requests",
  "  show <client>                                 A holding scope's entries and requests",
  "  promote <ref> --to <scope> [--approve]        Copy one held entry into a scope",
  "  discard <ref>                                 Drop one held entry",
  "  adopt <client> --pool <pool> [--to <scope>]   Add the agent to a pool and move its approved entries",
  "  decide <request> allow [--approve] | grant [--level propose|write] --for <duration> | pool [--pool <pool>] | deny [--discard]",
].join("\n");

const DECISIONS: readonly AccessDecision[] = ["allow", "grant", "pool", "deny"];

export function formatRequest(r: AccessRequestView): string {
  const pools = r.pools.length ? r.pools.join(", ") : "no pool";
  return `  ${r.request_id}  ${r.client} -> ${r.scope} (${pools}): ${r.attempts} attempt(s), last ${r.last_at}, ${r.held.length} held`;
}

export function run(argv: string[]): number {
  const [sub, ...rest] = argv;
  if (!sub || sub === "help" || sub === "--help") {
    console.log(HOLD_USAGE);
    return sub ? 0 : 1;
  }
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(rest);
  } catch (err) {
    console.error(`ctxd hold: ${(err as Error).message}\n${HOLD_USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;

  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    switch (sub) {
      case "list": {
        const scopes = listHoldingScopes(db);
        if (!scopes.length) console.log("ctxd hold: no holding scopes.");
        for (const s of scopes) console.log(`  ${s.scope}  ${s.proposed} waiting, ${s.approved} approved, ${s.open_requests} open request(s)`);
        const requests = listAccessRequests(db);
        if (requests.length) {
          console.log("\nAccess requests:");
          for (const r of requests) console.log(formatRequest(r));
        }
        return 0;
      }
      case "show": {
        const [client] = positionals;
        if (!client) return usageError("show needs <client>");
        const view = showHold(db, client);
        if (!view.scope) console.log(`ctxd hold: ${client} has no holding scope.`);
        else {
          console.log(`${view.scope}: ${view.items.length} entr${view.items.length === 1 ? "y" : "ies"}`);
          for (const i of view.items) console.log(`  ${i.ref}  [${i.kind}] ${i.status}  ${i.title}${i.requested_scope ? `  (for ${i.requested_scope})` : ""}`);
        }
        if (view.requests.length) {
          console.log("\nAccess requests:");
          for (const r of view.requests) console.log(formatRequest(r));
        }
        return 0;
      }
      case "promote": {
        const [ref] = positionals;
        if (!ref || !values.to) return usageError("promote needs <ref> and --to <scope>");
        const moved = promoteHeld(resolveHumanWriteContext(db), ref, values.to, values.approve === true);
        console.log(`ctxd hold: ${moved.from} -> ${moved.to} (${moved.status})`);
        return 0;
      }
      case "discard": {
        const [ref] = positionals;
        if (!ref) return usageError("discard needs <ref>");
        console.log(`ctxd hold: discarded ${discardHeld(resolveHumanWriteContext(db), ref).ref}`);
        return 0;
      }
      case "adopt": {
        const [client] = positionals;
        if (!client || !values.pool) return usageError("adopt needs <client> and --pool <pool>");
        const result = adoptClient(resolveHumanWriteContext(db), client, values.pool, values.to);
        console.log(`ctxd hold: ${client} is in ${result.pool}; moved ${result.moved.length} approved entr${result.moved.length === 1 ? "y" : "ies"}.`);
        for (const m of result.moved) console.log(`  ${m.from} -> ${m.to}`);
        for (const s of result.skipped) console.log(`  ${s}: no requested scope; pass --to to move it`);
        if (result.closed.length) console.log(`  closed ${result.closed.length} access request(s)`);
        return 0;
      }
      case "decide": {
        const [requestId, decision] = positionals;
        if (!requestId || !decision || !DECISIONS.includes(decision as AccessDecision)) {
          return usageError(`decide needs <request> and one of: ${DECISIONS.join(", ")}`);
        }
        const level = values.level as Exclude<AccessLevel, "none"> | undefined;
        if (level && !GRANT_LEVELS.includes(level)) return usageError(`--level must be one of: ${GRANT_LEVELS.join(", ")}`);
        let expiresAt: string | undefined;
        if (decision === "grant") {
          if (!values.for) return usageError("grant needs --for <duration>, for example 2h");
          expiresAt = new Date(Date.now() + parseDuration(values.for)).toISOString();
        }
        const result = decideAccessRequest(resolveHumanWriteContext(db), requestId, decision as AccessDecision, {
          approve: values.approve === true,
          level,
          expiresAt,
          pool: values.pool,
          discard: values.discard === true,
        });
        console.log(`ctxd hold: request ${requestId} -> ${result.request.state}`);
        for (const m of result.moved) console.log(`  ${m.from} -> ${m.to} (${m.status})`);
        for (const d of result.discarded) console.log(`  discarded ${d}`);
        if (expiresAt) console.log(`  ${result.request.client} -> ${result.request.scope} (${level ?? "propose"}) until ${expiresAt}`);
        return 0;
      }
      default:
        return usageError(`unknown subcommand "${sub}"`);
    }
  } catch (err) {
    console.error(`ctxd hold: ${err instanceof CtxdError ? err.message : String((err as Error).message ?? err)}`);
    return 1;
  } finally {
    db.close();
  }
}

function parse(args: string[]) {
  return parseArgs({
    args,
    options: {
      to: { type: "string" },
      pool: { type: "string" },
      approve: { type: "boolean" },
      level: { type: "string" },
      for: { type: "string" },
      discard: { type: "boolean" },
      "data-dir": { type: "string" },
      config: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
}

function usageError(message: string): number {
  console.error(`ctxd hold: ${message}\n${HOLD_USAGE}`);
  return 1;
}
