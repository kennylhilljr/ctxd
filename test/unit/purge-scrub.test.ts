import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { runInit } from "../../src/cli/init.js";
import { resolveHumanWriteContext } from "../../src/cli/common.js";
import { run as runPurge } from "../../src/cli/purge.js";
import { openDatabase } from "../../src/store/db.js";
import { purgeEntry, scrubAfterPurge } from "../../src/store/purge.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";

/**
 * LLD context hygiene v3 7.6.6 step 6 (#252), CH-AC-4: after a plain purge, the purged text is gone
 * from the raw bytes of the live database file and its WAL, not only from search results.
 *
 * FTS5 prefix-compresses terms inside a segment leaf, so the marker starts with "zz" and no other
 * word in the test data starts with "z": the term is then stored whole, and a raw byte search can
 * find it (the sanity test proves it does before the purge).
 */

const MARKER = "zzqxpurgescrubmarker";

/** True if the database file or its WAL holds MARKER as raw bytes. */
function rawContains(dbPath: string): boolean {
  const needle = Buffer.from(MARKER);
  for (const path of [dbPath, `${dbPath}-wal`]) {
    if (existsSync(path) && readFileSync(path).includes(needle)) return true;
  }
  return false;
}

function ftsBlocksWithMarker(db: Database.Database): number {
  return (db.prepare("SELECT count(*) AS n FROM entries_fts_data WHERE instr(block, ?) > 0").get(Buffer.from(MARKER)) as { n: number }).n;
}

function now(): string {
  return new Date().toISOString();
}

function setup(): { db: Database.Database; dbPath: string; ctx: WriteContext; ref: string } {
  const dbPath = join(mkdtempSync(join(tmpdir(), "ctxd-purge-scrub-")), "ctxd.db");
  const db = openDatabase(dbPath, { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(newId(), now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const ctx: WriteContext = { db, clock: new HlcClock(nodeId), nodeId, clientId: humanId };
  const created = writeEntry(ctx, { scope: "notes", kind: "note", title: `Alpha ${MARKER}`, body: `beta gamma ${MARKER} delta`, request_id: newId() } as never) as { ref: string };
  return { db, dbPath, ctx, ref: created.ref };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("purge scrubs the live database file (LLD context hygiene v3 7.6.6 step 6, CH-AC-4, #252)", () => {
  it("openDatabase turns secure_delete on for every connection", () => {
    const { db } = setup();
    expect(db.pragma("secure_delete", { simple: true })).toBe(1);
    db.close();
  });

  it("sanity: before the purge, the marker is visible in the FTS segments and the raw file", () => {
    const { db, dbPath } = setup();
    db.pragma("wal_checkpoint(TRUNCATE)");
    expect(ftsBlocksWithMarker(db)).toBeGreaterThan(0);
    expect(rawContains(dbPath)).toBe(true);
    db.close();
  });

  it("after purgeEntry and scrubAfterPurge, no FTS segment, page or WAL frame holds the purged text", () => {
    const { db, dbPath, ctx, ref } = setup();
    db.pragma("wal_checkpoint(TRUNCATE)");
    purgeEntry(ctx, ref, "test");
    expect(scrubAfterPurge(db)).toEqual({ checkpointBusy: false });
    expect(ftsBlocksWithMarker(db)).toBe(0);
    expect(rawContains(dbPath)).toBe(false);
    db.close();
    expect(rawContains(dbPath)).toBe(false);
  });

  it("a plain ctxd purge without --rewrite-backups leaves no purged bytes in ctxd.db", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const root = mkdtempSync(join(tmpdir(), "ctxd-purge-scrub-cli-"));
    const configPath = join(root, "config.toml");
    const dataDir = join(root, "data");
    expect(runInit({ configPath, dataDir, name: "air", role: "home" })).toBe(0);
    const db = openDatabase(join(dataDir, "ctxd.db"));
    const created = writeEntry(resolveHumanWriteContext(db), {
      scope: "_me",
      kind: "note",
      title: `Alpha ${MARKER}`,
      body: `beta gamma ${MARKER} delta`,
      request_id: newId(),
    } as never) as { ref: string };
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();
    expect(rawContains(join(dataDir, "ctxd.db"))).toBe(true);

    expect(runPurge([created.ref, "--reason", "test", "--yes", "--config", configPath, "--data-dir", dataDir])).toBe(0);
    expect(rawContains(join(dataDir, "ctxd.db"))).toBe(false);
  });
});
