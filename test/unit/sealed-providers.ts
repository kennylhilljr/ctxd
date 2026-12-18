import { createRequire } from "node:module";
import type Database from "better-sqlite3";
import BetterSqlite3 from "better-sqlite3";
import { SqlCipherDatabaseProvider, TestDatabaseProvider, type SealedDatabaseProvider } from "../../src/sealed/store.js";

/**
 * Both sealed database providers, so a sealed test runs against the production SQLCipher path as
 * well as the unencrypted test one (#144). `rawOpen` opens a sealed file the way its provider
 * does, minus schema setup and migration, for tests that tamper with a file directly.
 */
export interface SealedProviderCase {
  name: "test" | "sqlcipher";
  make(): SealedDatabaseProvider;
  rawOpen(path: string, key: Buffer): Database.Database;
}

const require = createRequire(import.meta.url);

/** The production driver. Loaded eagerly so a missing optional dependency fails the run instead of skipping it. */
export const CipherDriver = require("better-sqlite3-multiple-ciphers") as typeof BetterSqlite3;

/** Open a sealed file with the production driver and the same cipher settings as `SqlCipherDatabaseProvider`. */
export function openCipherFile(path: string, key: Buffer): Database.Database {
  const db = new CipherDriver(path);
  db.pragma("cipher = 'sqlcipher'");
  db.pragma("legacy = 4");
  db.pragma(`key = "x'${key.toString("hex")}'"`);
  return db;
}

export const sealedProviders: SealedProviderCase[] = [
  { name: "test", make: () => new TestDatabaseProvider(), rawOpen: (path) => new BetterSqlite3(path) },
  { name: "sqlcipher", make: () => new SqlCipherDatabaseProvider(), rawOpen: openCipherFile },
];
