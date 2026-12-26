import { parseArgs } from "node:util";
import { join } from "node:path";
import { HlcClock } from "../core/hlc.js";
import { loadConfig } from "../config/config.js";
import { resolveFlags } from "../config/flags.js";
import { appendAclEvent } from "../store/acl.js";
import { openDatabase } from "../store/db.js";
import { loadScopeByName } from "../store/snapshot.js";
import { ensureImportClient } from "../skills/importSkills.js";
import { importMarkdown, importPreflightWarnings } from "../mirror/markdown.js";
import { resolveConfigPath, resolveDataDir, resolveHumanWriteContext } from "./common.js";

// The import client's propose grant is a temporary client_grant (Spec 10.5) that only needs to outlive this command.
// Each import starts with at least this much grant left, so it cannot run out partway through.
const IMPORT_GRANT_MS = 3_600_000;
// A human-granted write grant is kept (never downgraded) while at least this much of it is left.
const WRITE_GRANT_MARGIN_MS = 60_000;

export function run(argv: string[]): number {
  const { values, positionals } = parseArgs({ args: argv, options: { scope: { type: "string" }, "dry-run": { type: "boolean" }, yes: { type: "boolean" }, "data-dir": { type: "string" }, config: { type: "string" } }, allowPositionals: true, strict: true });
  const dir = positionals[0];
  if (!dir || !values.scope) { console.error("Usage: ctxd import <dir> --scope <name> [--dry-run]"); return 1; }
  const configPath = resolveConfigPath({ configPath: values.config });
  const flags = resolveFlags(loadConfig(configPath));
  const db = openDatabase(join(resolveDataDir({ dataDir: values["data-dir"], configPath }), "ctxd.db"));
  try {
    const node = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string };
    const scope = loadScopeByName(db, values.scope);
    if (!scope) throw new Error(`Scope not found: ${values.scope}`);
    const sealed = db.prepare(
      `SELECT 1 FROM pool_grants pg JOIN pools p ON p.pool_id = pg.pool_id
       WHERE pg.scope_id = ? AND p.storage = 'sealed' LIMIT 1`,
    ).get(scope.id);
    if (sealed) throw new Error(`Import into sealed scope ${values.scope} is refused; use an unlocked sealed-aware write path.`);
    // Sanitizer confirmation comes before any write, the import client and its grant included.
    if (!values["dry-run"] && !values.yes) {
      const warnings = importPreflightWarnings(dir);
      if (warnings.length) {
        for (const warning of warnings) console.log(`  warning ${warning}`);
        console.error("ctxd import: sanitizer warnings require --yes after review; no database writes were made.");
        return 1;
      }
    }
    const importId = values["dry-run"] ? resolveHumanWriteContext(db).clientId : ensureImportClient(db, node.node_id);
    const grant = db.prepare("SELECT level, expires_at FROM client_grants WHERE client_id = ? AND scope_id = ?").get(importId, scope.id) as { level: string; expires_at: string } | undefined;
    const left = grant ? Date.parse(grant.expires_at) - Date.now() : Number.NaN;
    const grantUsable = grant !== undefined && (grant.level === "write" ? left > WRITE_GRANT_MARGIN_MS : grant.level === "propose" && left >= IMPORT_GRANT_MS);
    if (!values["dry-run"] && !grantUsable) {
      const human = resolveHumanWriteContext(db); human.flags = flags;
      appendAclEvent(human, importId, { action: "client_grant", scope_id: scope.id, level: "propose", expires_at: new Date(Date.now() + IMPORT_GRANT_MS).toISOString(), granted_by: human.clientId });
    }
    const result = importMarkdown({ db, clock: new HlcClock(node.node_id), nodeId: node.node_id, clientId: importId, flags, forceProposed: true }, dir, values.scope, values["dry-run"] ?? false, values.yes ?? false);
    for (const warning of result.warnings) console.log(`  warning ${warning}`);
    if (result.confirmationRequired) {
      // Only reachable when files changed after the preflight above; the grant may already be written.
      console.error("ctxd import: files changed during import and now need --yes after review; no entries were imported.");
      return 1;
    }
    console.log(`ctxd import: ${result.imported} ${values["dry-run"] ? "would be imported" : "imported"}, ${result.skipped.length} skipped.`);
    for (const skipped of result.skipped) console.log(`  skipped ${skipped}`);
    return 0;
  } catch (err) { console.error(`ctxd import: ${err instanceof Error ? err.message : String(err)}`); return 1; }
  finally { db.close(); }
}
