/**
 * `ctxd backup` / `ctxd restore <file>` (SPEC v8 section 12, PRD-trust-safety-v4 section 8, TS-10
 * and TS-11, PRD-v7 M4): `VACUUM INTO` a temporary file, `age`-encrypt it into `backups/`, prune
 * to the newest 14, then an optional plain-file copy to `[backup] copy_to` (a local path, such as
 * a Google Drive desktop-sync folder, so a plain copy is already ciphertext by the time it
 * leaves the machine). `age`'s own encryption is never reimplemented here: ctxd only ever shells
 * out to the `age` binary with the configured recipient (encrypt) or a caller-supplied identity
 * file (decrypt) and never holds the private key itself (SPEC: "Recipient key per user").
 *
 * `ctxd restore` refuses to overwrite a database that still passes its own integrity check
 * (checkDatabaseIntegrity, M4 slice 1) unless `--force` is given, and even then backs up the file
 * it replaces, matching `install-hooks`' own "back up the original first" rule.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { resolveConfigPath, resolveDataDir } from "./common.js";
import { loadConfig, type CtxdConfig } from "../config/config.js";
import { resolveFlags, requireFlag, isFlagOn } from "../config/flags.js";
import { checkDatabaseIntegrity, openDatabase } from "../store/db.js";
import { run as runBackupSchedule } from "./backup-schedule.js";
import { migratePeerOutgoingTokensQuietly, redactRawPeerOutgoingTokens } from "../sync/peer-token.js";

const KEEP = 14;
const BACKUP_SUFFIX = ".db.age";

export function backupsDir(dataDir: string): string {
  return join(dataDir, "backups");
}

/** `ctxd-2026-10-19T14-30-00-000Z.db.age`: colons and dots replaced so the name is filesystem-safe everywhere, and still sorts chronologically. */
export function backupFilename(date: Date): string {
  return `ctxd-${date.toISOString().replace(/[:.]/g, "-")}${BACKUP_SUFFIX}`;
}

export interface BackupOptions {
  dataDir: string;
  ageRecipient: string;
  copyTo?: string;
  keep?: number;
  now?: Date;
}

export interface BackupResult {
  path: string;
  sealedPaths: string[];
  nodeKeyPath?: string;
  copiedTo?: string;
  pruned: string[];
}

/** Deletes a backup's `.sealed-*.age` and `.node-key.age` companions; returns their file names. */
function removeCompanions(dir: string, stamp: string, names: string[]): string[] {
  const removed = names.filter(
    (name) => (name.startsWith(`${stamp}.sealed-`) && name.endsWith(".age")) || name === `${stamp}.node-key.age`,
  );
  for (const name of removed) unlinkSync(join(dir, name));
  return removed;
}

/** Deletes everything but the `keep` most recent `*.db.age` files in `dir`; returns what it removed. */
function pruneBackups(dir: string, keep: number): string[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(BACKUP_SUFFIX))
    .sort();
  const excess = files.length - keep;
  if (excess <= 0) return [];
  const removed = files.slice(0, excess);
  const all = readdirSync(dir);
  for (const f of removed) {
    unlinkSync(join(dir, f));
    removeCompanions(dir, f.slice(0, -BACKUP_SUFFIX.length), all);
  }
  return removed;
}

/** A backup file ctxd wrote: the main `.db.age`, a wrapped sealed pool file, or the node key. Group 1 is its stamp. */
const BACKUP_FILE = /^(ctxd-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.(?:db|sealed-.+|node-key)\.age$/;

/** `runBackup`'s plaintext `VACUUM INTO` file, left behind only if a run was killed before cleanup. */
const STALE_TEMP = /^\.tmp-[0-9a-f]+\.db$/;
/** A temp file younger than this may belong to a backup running right now (the scheduled one), so it is kept. */
const STALE_TEMP_MS = 60 * 60 * 1000;

/**
 * Every backup file in `dir` except the set stamped `keepStamp` (a `backupFilename` without its
 * suffix): main files and companions of any other stamp, older or (after a clock change, or from
 * another node sharing `copy_to`) newer, plus plaintext temp files over an hour old. Only names ctxd itself
 * writes match, so a shared `copy_to` folder's other files are never listed. A missing `dir`
 * lists nothing.
 */
export function listOtherBackups(dir: string, keepStamp: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => {
      const m = BACKUP_FILE.exec(name);
      if (m) return m[1] !== keepStamp;
      return STALE_TEMP.test(name) && Date.now() - statSync(join(dir, name)).mtimeMs > STALE_TEMP_MS;
    })
    .sort()
    .map((name) => join(dir, name));
}

/** The stamp of a path `runBackup` returned: its file name without `.db.age`. */
export function backupStamp(path: string): string {
  return basename(path, BACKUP_SUFFIX);
}

/** Where backups go for this config: the local directory, plus `copy_to` while `backups.copy` is on. */
export function backupDirs(dataDir: string, copyTo: string | undefined): string[] {
  return copyTo ? [backupsDir(dataDir), copyTo] : [backupsDir(dataDir)];
}

export interface BackupSettings {
  ageRecipient: string;
  copyTo?: string;
}

/**
 * The settings `ctxd backup` runs with, or an error naming what is missing: the `backups` flag
 * must be on and `[backup] age_recipient` set. `copyTo` is set only while `backups.copy` is on.
 */
export function resolveBackupSettings(config: CtxdConfig, copyToOverride?: string): BackupSettings {
  const flags = resolveFlags(config);
  requireFlag(flags, "backups");
  if (!config.backup.age_recipient) {
    throw new Error('No backup recipient configured. Set [backup] age_recipient in config.toml (your "age" public key) before running "ctxd backup".');
  }
  const copyTo = isFlagOn(flags, "backups.copy") ? copyToOverride ?? (config.backup.copy_to || undefined) : undefined;
  return { ageRecipient: config.backup.age_recipient, copyTo };
}

export function runBackup(db: Database.Database, opts: BackupOptions): BackupResult {
  if (!opts.ageRecipient) {
    throw new Error(
      'No backup recipient configured. Set [backup] age_recipient in config.toml (your "age" public key) before running "ctxd backup".',
    );
  }
  const dir = backupsDir(opts.dataDir);
  mkdirSync(dir, { recursive: true });

  const tmpPath = join(dir, `.tmp-${randomBytes(6).toString("hex")}.db`);
  const destPath = join(dir, backupFilename(opts.now ?? new Date()));
  db.prepare("VACUUM INTO ?").run(tmpPath);
  try {
    // A raw outgoing peer token the keychain migration could not move never enters a backup.
    const copy = new Database(tmpPath);
    try { redactRawPeerOutgoingTokens(copy); } finally { copy.close(); }
    execFileSync("age", ["-r", opts.ageRecipient, "-o", destPath, tmpPath]);
  } finally {
    rmSync(tmpPath, { force: true });
  }

  const stamp = basename(destPath, BACKUP_SUFFIX);
  const sealedDir = join(opts.dataDir, "sealed");
  const sealedPaths: string[] = [];
  if (existsSync(sealedDir)) {
    for (const file of readdirSync(sealedDir).filter((name) => name.endsWith(".db")).sort()) {
      const source = join(sealedDir, file);
      const destination = join(dir, `${stamp}.sealed-${file}.age`);
      // The source file is already SQLCipher ciphertext. Age wraps those bytes directly, so no
      // plaintext sealed rows or pool keys enter the main VACUUM image or a temporary file.
      execFileSync("age", ["-r", opts.ageRecipient, "-o", destination, source]);
      sealedPaths.push(destination);
    }
  }

  const nodeKey = join(opts.dataDir, "node.ed25519.pem");
  let nodeKeyPath: string | undefined;
  if (existsSync(nodeKey)) {
    nodeKeyPath = join(dir, `${stamp}.node-key.age`);
    execFileSync("age", ["-r", opts.ageRecipient, "-o", nodeKeyPath, nodeKey]);
  }

  const pruned = pruneBackups(dir, opts.keep ?? KEEP);

  let copiedTo: string | undefined;
  if (opts.copyTo) {
    mkdirSync(opts.copyTo, { recursive: true });
    copiedTo = join(opts.copyTo, basename(destPath));
    copyFileSync(destPath, copiedTo);
    for (const path of sealedPaths) copyFileSync(path, join(opts.copyTo, basename(path)));
    if (nodeKeyPath) copyFileSync(nodeKeyPath, join(opts.copyTo, basename(nodeKeyPath)));
  }
  return { path: destPath, sealedPaths, nodeKeyPath, copiedTo, pruned };
}

export interface RestoreOptions {
  file: string;
  identity: string;
  dataDir: string;
  force?: boolean;
}

export interface RestoreResult {
  restoredTo: string;
  sealedRestored: string[];
  nodeKeyRestored?: string;
  replacedBackupPath?: string;
}

function existingDatabaseIsHealthy(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  try {
    const db = openDatabase(dbPath);
    const integrity = checkDatabaseIntegrity(db);
    db.close();
    return integrity.ok;
  } catch {
    return false;
  }
}

export function runRestore(opts: RestoreOptions): RestoreResult {
  const dbPath = join(opts.dataDir, "ctxd.db");
  if (!opts.force && existingDatabaseIsHealthy(dbPath)) {
    throw new Error(`${dbPath} already exists and passes its integrity check; refusing to overwrite it. Pass --force to restore anyway (the existing file is backed up first).`);
  }

  mkdirSync(opts.dataDir, { recursive: true });
  const backupDir = dirname(opts.file);
  const stamp = basename(opts.file, BACKUP_SUFFIX);
  const companionPrefix = `${stamp}.sealed-`;
  const companions = readdirSync(backupDir)
    .filter((name) => name.startsWith(companionPrefix) && name.endsWith(".db.age"))
    .map((name) => ({ name, database: name.slice(companionPrefix.length, -".age".length) }));
  const nodeKeyCompanion = join(backupDir, `${stamp}.node-key.age`);
  const nodeKeyTarget = join(opts.dataDir, "node.ed25519.pem");
  if (existsSync(nodeKeyCompanion) && !opts.force && existsSync(nodeKeyTarget)) {
    throw new Error(`${nodeKeyTarget} already exists; refusing to overwrite it without --force.`);
  }
  const sealedDir = join(opts.dataDir, "sealed");
  for (const companion of companions) {
    const target = join(sealedDir, companion.database);
    if (!opts.force && existsSync(target)) throw new Error(`${target} already exists; refusing to overwrite it without --force.`);
  }
  const tmpPath = join(opts.dataDir, `.restore-${randomBytes(6).toString("hex")}.db`);
  execFileSync("age", ["--decrypt", "-i", opts.identity, "-o", tmpPath, opts.file]);

  // Severe corruption can make openDatabase itself throw (SQLite's own "file is not a database")
  // before checkDatabaseIntegrity's quick_check ever runs; either layer means the same thing here.
  let integrityReason: string;
  try {
    const restored = openDatabase(tmpPath);
    const integrity = checkDatabaseIntegrity(restored);
    restored.close();
    integrityReason = integrity.ok ? "" : integrity.reason!;
  } catch (err) {
    integrityReason = err instanceof Error ? err.message : String(err);
  }
  if (integrityReason) {
    rmSync(tmpPath, { force: true });
    throw new Error(`Restored database failed its integrity check (${integrityReason}); not installed.`);
  }

  let replacedBackupPath: string | undefined;
  if (existsSync(dbPath)) {
    replacedBackupPath = `${dbPath}.bak-${Date.now()}`;
    renameSync(dbPath, replacedBackupPath);
  }
  renameSync(tmpPath, dbPath);
  const sealedRestored: string[] = [];
  if (companions.length > 0) mkdirSync(sealedDir, { recursive: true });
  for (const companion of companions) {
    const target = join(sealedDir, companion.database);
    const temporary = `${target}.restore-${randomBytes(6).toString("hex")}`;
    execFileSync("age", ["--decrypt", "-i", opts.identity, "-o", temporary, join(backupDir, companion.name)]);
    renameSync(temporary, target);
    sealedRestored.push(target);
  }
  let nodeKeyRestored: string | undefined;
  if (existsSync(nodeKeyCompanion)) {
    const temporary = `${nodeKeyTarget}.restore-${randomBytes(6).toString("hex")}`;
    execFileSync("age", ["--decrypt", "-i", opts.identity, "-o", temporary, nodeKeyCompanion]);
    chmodSync(temporary, 0o600);
    renameSync(temporary, nodeKeyTarget);
    nodeKeyRestored = nodeKeyTarget;
  }
  return { restoredTo: dbPath, sealedRestored, nodeKeyRestored, replacedBackupPath };
}

function usage(): string {
  return [
    "Usage: ctxd backup [--copy-to <path>]",
    "       ctxd backup schedule <install|uninstall|status>",
    "       ctxd restore <file> --identity <path> [--force]",
  ].join("\n");
}

export function runBackupCommand(argv: string[]): number {
  if (argv[0] === "schedule") {
    const { values, positionals } = parseArgs({
      args: argv.slice(1),
      options: { "data-dir": { type: "string" }, config: { type: "string" } },
      allowPositionals: true,
      strict: true,
    });
    const configPath = resolveConfigPath({ configPath: values.config });
    const config = loadConfig(configPath);
    const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
    return runBackupSchedule(positionals, config.backup.schedule, configPath, dataDir);
  }

  const { values } = parseArgs({
    args: argv,
    options: { "copy-to": { type: "string" }, "data-dir": { type: "string" }, config: { type: "string" } },
    strict: true,
  });
  const configPath = resolveConfigPath({ configPath: values.config });
  const config = loadConfig(configPath);
  let settings: BackupSettings;
  try {
    settings = resolveBackupSettings(config, values["copy-to"]);
  } catch (err) {
    console.error(`ctxd backup: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    migratePeerOutgoingTokensQuietly(db, "ctxd backup", dataDir);
    const result = runBackup(db, { dataDir, ...settings });
    console.log(`ctxd backup: wrote ${result.path}${result.copiedTo ? `, copied to ${result.copiedTo}` : ""}.`);
    if (result.pruned.length > 0) console.log(`ctxd backup: pruned ${result.pruned.length} older backup(s).`);
    return 0;
  } catch (err) {
    console.error(`ctxd backup: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    db.close();
  }
}

export function runRestoreCommand(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { identity: { type: "string" }, force: { type: "boolean" }, "data-dir": { type: "string" }, config: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const file = positionals[0];
  if (!file || !values.identity) {
    console.error(usage());
    return 1;
  }
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  try {
    const result = runRestore({ file, identity: values.identity, dataDir, force: values.force });
    console.log(`ctxd restore: restored to ${result.restoredTo}.`);
    if (result.replacedBackupPath) console.log(`ctxd restore: the file it replaced is at ${result.replacedBackupPath}.`);
    return 0;
  } catch (err) {
    console.error(`ctxd restore: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
