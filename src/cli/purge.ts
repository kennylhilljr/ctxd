/**
 * `ctxd purge <ref> --reason <text> [--rewrite-backups] [--yes]` (SPEC v6 section 7.6.6): human
 * only, confirmed. `--rewrite-backups` (step 5, CH-AC-6) then makes a fresh encrypted backup
 * through `ctxd backup`'s own code and deletes every other backup, local and in `copy_to` while
 * `backups.copy` is on, wrapped sealed files and node-key companions included, so the purged
 * content does not survive in a backup until it expires. Every purge, with or without the option,
 * then compacts the search index and checkpoints the WAL (step 6, `scrubAfterPurge`), so neither
 * the live database file nor the fresh backup holds the purged entry's tokens. Its prerequisites (the `backups` flag
 * and `[backup] age_recipient`) are checked before anything is erased. The one `--yes` confirms
 * both the purge and the deletion; without it the command only previews both, so a non-TTY run
 * without `--yes` changes nothing.
 */
import { parseArgs } from "node:util";
import { join } from "node:path";
import { unlinkSync } from "node:fs";
import { resolveConfigPath, resolveDataDir, resolveHumanWriteContext } from "./common.js";
import { backupDirs, backupStamp, listOtherBackups, resolveBackupSettings, runBackup, type BackupSettings } from "./backup.js";
import { loadConfig } from "../config/config.js";
import { openDatabase } from "../store/db.js";
import { previewPurge, purgeEntry, scrubAfterPurge } from "../store/purge.js";
import { CtxdError } from "../core/errors.js";

const USAGE = "Usage: ctxd purge <ref> --reason <text> [--rewrite-backups] [--yes]";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function run(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      reason: { type: "string" },
      yes: { type: "boolean" },
      "rewrite-backups": { type: "boolean" },
      "data-dir": { type: "string" },
      config: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  const ref = positionals[0];
  if (!ref || !values.reason) {
    console.error(USAGE);
    return 1;
  }

  let backup: BackupSettings | undefined;
  if (values["rewrite-backups"]) {
    try {
      backup = resolveBackupSettings(loadConfig(resolveConfigPath({ configPath: values.config })));
    } catch (err) {
      console.error(`ctxd purge: --rewrite-backups cannot run, so nothing was erased: ${message(err)}`);
      return 1;
    }
  }

  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    const preview = previewPurge(db, ref);
    if (!values.yes) {
      console.log(`About to permanently erase this entry's content everywhere:`);
      console.log(`  ${preview.ref} (${preview.kind}) in ${preview.scope}: "${preview.title}"`);
      console.log(`Reason: ${values.reason}`);
      if (backup) {
        const dirs = backupDirs(dataDir, backup.copyTo);
        const older = dirs.flatMap((dir) => listOtherBackups(dir, ""));
        console.log(`Then make a fresh encrypted backup and delete the ${older.length} existing backup file(s) in ${dirs.join(", ")}.`);
      }
      console.log(`This cannot be undone. Re-run with --yes to confirm.`);
      return 1;
    }
    const ctx = resolveHumanWriteContext(db);
    const result = purgeEntry(ctx, ref, values.reason);
    console.log(`ctxd purge: ${result.ref} erased at ${result.purged_at}.`);
    try {
      if (scrubAfterPurge(db).checkpointBusy) {
        console.log("ctxd purge: another process holds the database open, so the erased bytes may stay in the write-ahead log until it is checkpointed and reused, or until the last connection closes.");
      }
    } catch (err) {
      // The entry is already erased; only the scrub of the live file (step 6) failed. The next
      // purge on this node, or the next pull that applies one, merges the whole index again.
      console.error(`ctxd purge: the entry is erased, but scrubbing the database file failed, so the purged bytes may stay in the database file or its WAL until the next purge on this node: ${message(err)}`);
      if (backup) console.error(`ctxd purge: --rewrite-backups made no backup and deleted none, since a fresh backup would copy those bytes.`);
      return 1;
    }
    if (!backup) return 0;

    let fresh: string;
    try {
      fresh = runBackup(db, { dataDir, ...backup }).path;
    } catch (err) {
      console.error(`ctxd purge: the fresh backup failed, so no backup was deleted by --rewrite-backups and older ones still hold the purged content: ${message(err)}`);
      console.error(`ctxd purge: fix the cause, run "ctxd backup", then delete the older ctxd-*.age files in ${backupDirs(dataDir, backup.copyTo).join(", ")}.`);
      return 1;
    }
    console.log(`ctxd purge: wrote fresh backup ${fresh}.`);
    let deleted = 0;
    const failed: string[] = [];
    for (const dir of backupDirs(dataDir, backup.copyTo)) {
      for (const path of listOtherBackups(dir, backupStamp(fresh))) {
        try {
          unlinkSync(path);
          deleted++;
        } catch (err) {
          failed.push(`${path} (${message(err)})`);
        }
      }
    }
    console.log(`ctxd purge: deleted ${deleted} other backup file(s).`);
    if (failed.length === 0) return 0;
    console.error(`ctxd purge: could not delete ${failed.length} other backup file(s), which still hold the purged content; delete them by hand:`);
    for (const line of failed) console.error(`  ${line}`);
    return 1;
  } catch (err) {
    console.error(`ctxd purge: ${err instanceof CtxdError ? err.message : message(err)}`);
    return 1;
  } finally {
    db.close();
  }
}
