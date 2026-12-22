import { closeSync, mkdtempSync, openSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { checkDatabaseIntegrity, openDatabase } from "../../src/store/db.js";
import { SCHEMA_VERSION } from "../../src/store/schema.js";
import { purgedSlug } from "../../src/fsview/paths.js";
import { writeEntry } from "../../src/store/write.js";
import { purgeEntry } from "../../src/store/purge.js";
import { HlcClock } from "../../src/core/hlc.js";

function tmpDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-db-"));
  return join(dir, "ctxd.db");
}

describe("openDatabase (SPEC v6 section 4)", () => {
  it("refuses to create a fresh database unless create is set", () => {
    const path = tmpDbPath();
    expect(() => openDatabase(path)).toThrow(/not found/);
  });

  it("initializes a fresh file in WAL mode with the schema applied", () => {
    const path = tmpDbPath();
    const db = openDatabase(path, { create: true });
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => (r as { name: string }).name);
    expect(tables).toContain("entries");
    expect(tables).toContain("events");
    db.close();
  });

  it("reopens an existing database without re-applying the schema", () => {
    const path = tmpDbPath();
    const first = openDatabase(path, { create: true });
    first.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES ('n1','air','home','t')").run();
    first.close();

    const second = openDatabase(path);
    const row = second.prepare("SELECT name FROM nodes WHERE node_id = 'n1'").get() as { name: string } | undefined;
    expect(row?.name).toBe("air");
    second.close();
  });

  it("waits busyTimeoutMs for another connection's write lock, and 5 s when it is omitted (LLD Hooks 9.1, HK-AC-3)", () => {
    const path = tmpDbPath();
    openDatabase(path, { create: true }).close();

    const fast = openDatabase(path, { busyTimeoutMs: 100 });
    expect(fast.pragma("busy_timeout", { simple: true })).toBe(100);
    const holder = new Database(path);
    holder.exec("BEGIN IMMEDIATE");
    try {
      const started = Date.now();
      expect(() => fast.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES ('n2','b','home','t')").run()).toThrow(/locked|busy/i);
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
      fast.close();
    }

    const plain = openDatabase(path);
    expect(plain.pragma("busy_timeout", { simple: true })).toBe(5000);
    plain.close();
  });

  it("closes the handle when a corrupt file fails initialization", () => {
    const path = tmpDbPath();
    writeFileSync(path, "not a database, and long enough to have a header to reject.".repeat(4));

    const opened: Database.Database[] = [];
    const proto = Database.prototype as unknown as { pragma: (...args: unknown[]) => unknown };
    const original = proto.pragma;
    proto.pragma = function (this: Database.Database, ...args: unknown[]) {
      if (!opened.includes(this)) opened.push(this);
      return original.apply(this, args);
    };
    try {
      expect(() => openDatabase(path)).toThrow(/not a database/);
    } finally {
      proto.pragma = original;
    }
    expect(opened).toHaveLength(1);
    expect(opened[0]!.open).toBe(false);
  });

  it("refuses to open a database at a newer or unknown schema version", () => {
    const path = tmpDbPath();
    const db = openDatabase(path, { create: true });
    db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    db.close();

    expect(() => openDatabase(path)).toThrow(/schema version/);
  });

  it("migrates a version-19 database by adding sessions.cwd (W5.2)", () => {
    const path = tmpDbPath();
    const fresh = openDatabase(path, { create: true });
    fresh.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES ('n1','air','home','t')").run();
    fresh.prepare(
      "INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES ('c1','human','human','n1','h','t')",
    ).run();
    fresh.prepare(
      "INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, head, cwd, recovery) VALUES ('c1:s1','c1',NULL,'active','t','h',NULL,'/old/cwd',NULL)",
    ).run();
    // Simulate a pre-W5.2 database: drop the column this slice adds, and roll user_version back.
    // Also drop tables later migrations (W2) add, so the migration chain that follows the
    // rollback does not collide with tables the fresh schema already created.
    fresh.exec("ALTER TABLE sessions DROP COLUMN cwd");
    fresh.exec("DROP TABLE node_encryption_keys");
    fresh.exec("DROP TABLE sealed_key_transfers");
    fresh.exec("DROP TABLE peer_watermarks");
    fresh.exec("ALTER TABLE entries DROP COLUMN origin");
    fresh.pragma("user_version = 19");
    fresh.close();

    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    const row = migrated.prepare("SELECT cwd FROM sessions WHERE session_ref = 'c1:s1'").get() as { cwd: string | null };
    expect(row.cwd).toBeNull();
    migrated.close();
  });

  it("migrates a version-20 database by adding node_encryption_keys and sealed_key_transfers (W2)", () => {
    const path = tmpDbPath();
    const fresh = openDatabase(path, { create: true });
    fresh.exec("DROP TABLE node_encryption_keys");
    fresh.exec("DROP TABLE sealed_key_transfers");
    fresh.exec("DROP TABLE peer_watermarks");
    fresh.exec("ALTER TABLE entries DROP COLUMN origin");
    fresh.pragma("user_version = 20");
    fresh.close();

    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    migrated.prepare("INSERT INTO node_encryption_keys (node_id, public_key, signature, created_at) VALUES ('n1', 'pub', 'sig', 't')").run();
    migrated.prepare(
      "INSERT INTO sealed_key_transfers (transfer_id, pool_id, requester_node_id, source_node_id, status, created_at, expires_at) VALUES ('t1', 'p1', 'n1', 'n2', 'pending', 't', 't')",
    ).run();
    expect((migrated.prepare("SELECT public_key FROM node_encryption_keys WHERE node_id = 'n1'").get() as { public_key: string }).public_key).toBe("pub");
    migrated.close();
  });

  it("migrates a version-21 database by adding peer_watermarks (W3)", () => {
    const path = tmpDbPath();
    const fresh = openDatabase(path, { create: true });
    fresh.exec("DROP TABLE peer_watermarks");
    fresh.exec("ALTER TABLE entries DROP COLUMN origin");
    fresh.pragma("user_version = 21");
    fresh.close();

    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    migrated.prepare("INSERT INTO peer_watermarks (peer_id, origin_node, through_seq, updated_at) VALUES ('p1', 'o1', 5, 't')").run();
    const row = migrated.prepare("SELECT through_seq FROM peer_watermarks WHERE peer_id = 'p1'").get() as { through_seq: number };
    expect(row.through_seq).toBe(5);
    migrated.close();
  });

  it("migrates a version-22 database by adding entries.origin (W7), leaving existing entries NULL", () => {
    const path = tmpDbPath();
    const fresh = openDatabase(path, { create: true });
    fresh.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES ('n1','air','home','t')").run();
    fresh.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES ('c1','human','human','n1','h','t')").run();
    fresh.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES ('s1','notes','t')").run();
    // A real write, so the entry has the create event the schema 29 replay (#198) rebuilds it from.
    const written = writeEntry({ db: fresh, clock: new HlcClock("n1"), nodeId: "n1", clientId: "c1" }, { scope: "notes", kind: "note", title: "Old note", body: "body", request_id: "r1" } as never) as { id: string };
    fresh.exec("ALTER TABLE entries DROP COLUMN origin");
    fresh.pragma("user_version = 22");
    fresh.close();

    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    // An entry written before the column existed has no provenance to claim, and the column says
    // so rather than guessing: created_by already explains an ordinary write.
    const row = migrated.prepare("SELECT origin FROM entries WHERE entry_id = ?").get(written.id) as { origin: string | null };
    expect(row.origin).toBeNull();
    migrated.close();
  });

  it("migrates a version-23 database by adding sync_rejections (#74)", () => {
    const path = tmpDbPath();
    const fresh = openDatabase(path, { create: true });
    fresh.exec("DROP TABLE sync_rejections");
    fresh.pragma("user_version = 23");
    fresh.close();

    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    migrated.prepare("INSERT INTO sync_rejections (peer_node, event_id, reason, first_rejected_at, last_rejected_at) VALUES ('p', 'e', 'r', 't', 't')").run();
    const row = migrated.prepare("SELECT attempts FROM sync_rejections WHERE peer_node = 'p'").get() as { attempts: number };
    expect(row.attempts).toBe(1);
    migrated.close();
  });

  it("migrates a version-24 database by adding mirror_skips (#72)", () => {
    const path = tmpDbPath();
    const fresh = openDatabase(path, { create: true });
    fresh.exec("DROP TABLE mirror_skips");
    fresh.pragma("user_version = 24");
    fresh.close();

    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    migrated.prepare("INSERT INTO mirror_skips (path_key, path, code, reason, first_skipped_at, last_skipped_at) VALUES ('k', 'p', 'c', 'r', 't', 't')").run();
    expect(migrated.prepare("SELECT attempts FROM mirror_skips").get()).toEqual({ attempts: 1 });
    migrated.close();
  });

  it("migrates a version-25 database by adding mirror_skips.pending_request_id (#83)", () => {
    const path = tmpDbPath();
    const fresh = openDatabase(path, { create: true });
    fresh.exec("ALTER TABLE mirror_skips DROP COLUMN pending_request_id");
    fresh.pragma("user_version = 25");
    fresh.close();

    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    migrated.prepare("INSERT INTO mirror_skips (path_key, path, code, reason, first_skipped_at, last_skipped_at, pending_request_id) VALUES ('k', 'p', 'c', 'r', 't', 't', 'q')").run();
    expect(migrated.prepare("SELECT pending_request_id FROM mirror_skips").get()).toEqual({ pending_request_id: "q" });
    migrated.close();
  });

  it("migrates a version-26 database by rewriting purged entries' slugs to the placeholder (#204)", () => {
    const path = tmpDbPath();
    const fresh = openDatabase(path, { create: true });
    fresh.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES ('n1','air','home','t')").run();
    fresh.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES ('c1','human','human','n1','h','t')").run();
    fresh.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES ('s1', 'notes', 't')").run();
    // Real writes, so both entries have the events the schema 29 replay (#198) rebuilds them from.
    const ctx = { db: fresh, clock: new HlcClock("n1"), nodeId: "n1", clientId: "c1" };
    const purged = writeEntry(ctx, { scope: "notes", kind: "fact", title: "zebratoken is a fact", body: "b", request_id: "r1" } as never) as { id: string; ref: string };
    const live = writeEntry(ctx, { scope: "notes", kind: "fact", title: "Live note", body: "b", request_id: "r2" } as never) as { id: string };
    purgeEntry(ctx, purged.ref, "test");
    const liveSlug = (fresh.prepare("SELECT slug FROM entries WHERE entry_id = ?").get(live.id) as { slug: string }).slug;
    // The stub as a version 26 node left it: the title-derived slug.
    fresh.prepare("UPDATE entries SET slug = 'zebratoken-is-a-fact-ab12cd' WHERE entry_id = ?").run(purged.id);
    fresh.pragma("user_version = 26");
    fresh.close();

    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    const slug = (id: string) => (migrated.prepare("SELECT slug FROM entries WHERE entry_id = ?").get(id) as { slug: string }).slug;
    expect(slug(purged.id)).toBe(purgedSlug(purged.id));
    expect(slug(live.id)).toBe(liveSlug);
    migrated.close();
  });

  it("migrates a version-27 database by adding the events_hlc index (#206, Spec 7.3, RP-AC-1)", () => {
    const path = tmpDbPath();
    const fresh = openDatabase(path, { create: true });
    fresh.exec("DROP INDEX events_hlc");
    fresh.pragma("user_version = 27");
    fresh.close();

    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'events_hlc'").get()).toEqual({ name: "events_hlc" });
    const plan = migrated.prepare("EXPLAIN QUERY PLAN SELECT MAX(hlc) FROM events").all() as { detail: string }[];
    expect(plan.map((row) => row.detail).join(" ")).toContain("events_hlc");
    migrated.close();
    // Opening again is a no-op at the current version.
    const reopened = openDatabase(path);
    expect(reopened.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    reopened.close();
  });

  it("migrates a version-29 database by adding node_hlc_clocks (#251, Spec 5, RP-AC-1)", () => {
    const path = tmpDbPath();
    const fresh = openDatabase(path, { create: true });
    expect(fresh.prepare("SELECT COUNT(*) AS n FROM node_hlc_clocks").get()).toEqual({ n: 0 });
    fresh.exec("DROP TABLE node_hlc_clocks");
    fresh.pragma("user_version = 29");
    fresh.close();

    const migrated = openDatabase(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    const columns = (migrated.prepare("PRAGMA table_info(node_hlc_clocks)").all() as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(["node_id", "physical", "counter"]);
    migrated.close();
  });

  it("enforces foreign keys", () => {
    const path = tmpDbPath();
    const db = openDatabase(path, { create: true });
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(() =>
      db
        .prepare(
          "INSERT INTO entries (entry_id, scope_id, kind, slug, title, summary, body, content_rev, content_version, status, status_rev, relations_rev, created_by, updated_by, created_hlc, updated_hlc) VALUES ('e1','missing-scope','note','n-abcdef','t','s','b','1-a',1,'active','1-a','1-a','c','c','h','h')",
        )
        .run(),
    ).toThrow();
    db.close();
  });

  it("matches better-sqlite3's own Database type", () => {
    const path = tmpDbPath();
    const db = openDatabase(path, { create: true });
    expect(db).toBeInstanceOf(Database);
    db.close();
  });
});

describe("checkDatabaseIntegrity (SPEC v8 section 12's startup integrity)", () => {
  it("reports ok for a freshly initialized database", () => {
    const db = openDatabase(tmpDbPath(), { create: true });
    expect(checkDatabaseIntegrity(db)).toEqual({ ok: true });
    db.close();
  });

  it("reports ok after real data has been written", () => {
    const db = openDatabase(tmpDbPath(), { create: true });
    db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES ('n1','air','home','t')").run();
    expect(checkDatabaseIntegrity(db).ok).toBe(true);
    db.close();
  });

  it("fails and points to ctxd doctor and ctxd restore when the file is corrupted", () => {
    const path = tmpDbPath();
    openDatabase(path, { create: true }).close();
    // Corrupt the file on disk directly, bypassing SQLite entirely, same as real disk damage would.
    const fd = openSync(path, "r+");
    const garbage = Buffer.from("not a valid sqlite page");
    writeSync(fd, garbage, 0, garbage.length, 100);
    closeSync(fd);

    const db = new Database(path);
    const result = checkDatabaseIntegrity(db);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("ctxd doctor");
    expect(result.reason).toContain("ctxd restore");
    db.close();
  });
});
