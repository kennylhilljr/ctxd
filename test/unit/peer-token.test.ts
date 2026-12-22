import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addPeer, revokePeer } from "../../src/cli/node.js";
import { runInit } from "../../src/cli/init.js";
import { runSync } from "../../src/cli/sync.js";
import { openDatabase } from "../../src/store/db.js";
import type { KeychainOptions } from "../../src/access/keychain.js";
import { migratePeerOutgoingTokens, migratePeerOutgoingTokensQuietly, readPeerOutgoingToken, redactRawPeerOutgoingTokens, scrubPendingTransferTokens } from "../../src/sync/peer-token.js";
import { checkPeerTokensAtRest } from "../../src/cli/doctor.js";

/** Outgoing peer sync tokens live in the keychain; the database keeps only a reference. */

const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TOKEN = "peer-token-value-0123456789abcdef-0123456789abcdef-0123456789abcdef-xyz";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ctxd-peer-token-")); scratch.push(root);
  const configPath = join(root, "config.toml");
  const dataDir = join(root, "data");
  expect(runInit({ configPath, dataDir, name: "node-a" })).toBe(0);
  const dbPath = join(dataDir, "ctxd.db");
  return { configPath, dbPath, db: openDatabase(dbPath) };
}

/** A fake keychain keyed by service and account, so tests never touch the real one. */
function fakeKeychain(failWrites: boolean | (() => boolean) = false): { opts: KeychainOptions; store: Map<string, string> } {
  const store = new Map<string, string>();
  const exec = (args: readonly string[], secret?: string): string => {
    const key = `${args[args.indexOf("-s") + 1]}/${args[args.indexOf("-a") + 1]}`;
    if (args[0] === "add-generic-password") {
      if (typeof failWrites === "function" ? failWrites() : failWrites) throw new Error("keychain locked");
      if (args.includes("-w") || secret === undefined) throw new Error("secret must arrive outside args");
      store.set(key, secret);
      return "";
    }
    if (args[0] === "find-generic-password") {
      const value = store.get(key);
      if (value === undefined) throw new Error("not found");
      return `${value}\n`;
    }
    if (args[0] === "delete-generic-password") {
      if (!store.delete(key)) throw new Error("not found");
      return "";
    }
    throw new Error(`unexpected security args: ${args.join(" ")}`);
  };
  return { opts: { exec }, store };
}

function storedToken(db: ReturnType<typeof openDatabase>, name: string): string | null {
  return (db.prepare("SELECT outgoing_token FROM peers WHERE name = ?").get(name) as { outgoing_token: string | null }).outgoing_token;
}

/** Every byte of the database on disk, including the WAL, as a backup or copy would see it. */
function databaseBytes(dbPath: string): string {
  return [dbPath, `${dbPath}-wal`].filter((p) => existsSync(p)).map((p) => readFileSync(p).toString("latin1")).join("");
}

describe("outgoing peer tokens are kept out of the database", () => {
  it("add-peer with --token stores the token in the keychain and only a reference in the row (regression, RP-AC-13)", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, token: TOKEN, keychain: keychain.opts }, f.configPath)).toBe(0);

    const stored = storedToken(f.db, "node-b");
    expect(stored).toMatch(/^keychain:peer-outgoing\//);
    expect(stored).not.toContain(TOKEN);
    expect([...keychain.store.values()]).toEqual([TOKEN]);
    expect(readPeerOutgoingToken(stored, keychain.opts)).toBe(TOKEN);

    f.db.close();
    expect(databaseBytes(f.dbPath)).not.toContain(TOKEN);
  });

  it("the add-peer update path (token supplied later) also stores only a reference (RP-AC-13)", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: keychain.opts }, f.configPath)).toBe(0);
    expect(storedToken(f.db, "node-b")).toBeNull();
    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, token: TOKEN, keychain: keychain.opts }, f.configPath)).toBe(0);

    const stored = storedToken(f.db, "node-b");
    expect(stored).toMatch(/^keychain:/);
    expect(readPeerOutgoingToken(stored, keychain.opts)).toBe(TOKEN);
    f.db.close();
    expect(databaseBytes(f.dbPath)).not.toContain(TOKEN);
  });

  it("rotating the token replaces the secret, and a rejected update leaves the old one intact (RP-AC-15)", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    vi.spyOn(console, "log").mockImplementation(() => {});
    addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, token: TOKEN, keychain: keychain.opts }, f.configPath);
    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, token: "rotated-token-value", keychain: keychain.opts }, f.configPath)).toBe(0);
    expect(readPeerOutgoingToken(storedToken(f.db, "node-b"), keychain.opts)).toBe("rotated-token-value");
    expect([...keychain.store.values()]).toEqual(["rotated-token-value"]);

    // A pinned key that conflicts with --public-key makes the database transaction throw.
    const ed25519 = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    f.db.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES ('node-x', ?, '2026-01-01T00:00:00Z', 0)").run(ed25519());
    expect(() => addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", token: "third-token-value", nodeId: "node-x", publicKey: ed25519(), keychain: keychain.opts }, f.configPath)).toThrow();
    expect(readPeerOutgoingToken(storedToken(f.db, "node-b"), keychain.opts)).toBe("rotated-token-value");
    expect([...keychain.store.values()]).toEqual(["rotated-token-value"]);
  });

  it("revoking a peer deletes its keychain secret and clears the reference", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    vi.spyOn(console, "log").mockImplementation(() => {});
    addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, token: TOKEN, keychain: keychain.opts }, f.configPath);
    expect(revokePeer(f.db, "node-b", keychain.opts)).toBe(0);
    expect(storedToken(f.db, "node-b")).toBeNull();
    expect(keychain.store.size).toBe(0);
  });

  it("a reference whose keychain secret is gone resolves to null, not to the reference itself (RP-AC-16)", () => {
    expect(readPeerOutgoingToken("keychain:peer-outgoing/missing", fakeKeychain().opts)).toBeNull();
    expect(readPeerOutgoingToken(null, fakeKeychain().opts)).toBeNull();
  });

  it("never resolves a raw value to a usable token, so a peer is synced only from the keychain (#78, RP-AC-16)", () => {
    expect(readPeerOutgoingToken(TOKEN, fakeKeychain().opts)).toBeNull();
  });

  it("add-peer fails closed when the keychain write fails: nothing is stored and the token is never printed (#78, RP-AC-15)", () => {
    const f = fixture();
    const keychain = fakeKeychain(true);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: string) => { errors.push(msg); });

    // New peer: no row, no token file for the other side.
    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, token: TOKEN, keychain: keychain.opts }, f.configPath)).toBe(1);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM peers").get()).toEqual({ n: 0 });

    // Existing peer: its outgoing token stays as it was.
    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain().opts }, f.configPath)).toBe(0);
    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, token: TOKEN, keychain: keychain.opts }, f.configPath)).toBe(1);
    expect(storedToken(f.db, "node-b")).toBeNull();

    expect(errors.join("\n")).toContain("could not store the outgoing token");
    expect(errors.join("\n")).not.toContain(TOKEN);
    f.db.close();
    expect(databaseBytes(f.dbPath)).not.toContain(TOKEN);
  });
});

describe("migrating raw outgoing tokens stored by earlier versions", () => {
  function insertLegacyPeer(db: ReturnType<typeof openDatabase>, peerId: string, name: string, token: string | null): void {
    db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES (?, ?, 'http://127.0.0.1:9', 'home', 'h', ?, ?)")
      .run(peerId, name, token, new Date().toISOString());
  }

  it("moves each raw token into the keychain, leaves NULL rows alone, and is idempotent (RP-AC-14)", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    insertLegacyPeer(f.db, "peer-1", "node-b", TOKEN);
    insertLegacyPeer(f.db, "peer-2", "node-c", "second-token-value");
    insertLegacyPeer(f.db, "peer-3", "node-d", null);

    expect(migratePeerOutgoingTokens(f.db, keychain.opts)).toEqual({ migrated: 2, cleared: [] });
    expect(storedToken(f.db, "node-b")).toMatch(/^keychain:peer-outgoing\/peer-1\//);
    expect(storedToken(f.db, "node-c")).toMatch(/^keychain:peer-outgoing\/peer-2\//);
    expect(storedToken(f.db, "node-d")).toBeNull();
    expect(readPeerOutgoingToken(storedToken(f.db, "node-b"), keychain.opts)).toBe(TOKEN);
    expect(readPeerOutgoingToken(storedToken(f.db, "node-c"), keychain.opts)).toBe("second-token-value");

    expect(migratePeerOutgoingTokens(f.db, keychain.opts)).toEqual({ migrated: 0, cleared: [] });
    f.db.close();
    expect(databaseBytes(f.dbPath)).not.toContain(TOKEN);
  });

  it("does not overwrite a token rotated while the migration ran (RP-AC-14)", () => {
    const f = fixture();
    insertLegacyPeer(f.db, "peer-1", "node-b", TOKEN);
    const inner = fakeKeychain();
    const opts: KeychainOptions = {
      exec: (args, secret) => {
        const out = inner.opts.exec!(args, secret);
        // Simulates another process rotating the row between the keychain write and the update.
        if (args[0] === "add-generic-password") f.db.prepare("UPDATE peers SET outgoing_token = 'keychain:peer-outgoing/peer-1/rotated' WHERE peer_id = 'peer-1'").run();
        return out;
      },
    };
    expect(migratePeerOutgoingTokens(f.db, opts)).toEqual({ migrated: 0, cleared: [] });
    expect(storedToken(f.db, "node-b")).toBe("keychain:peer-outgoing/peer-1/rotated");
    expect(inner.store.size).toBe(0);
  });

  it("fails closed when the keychain write fails: clears the raw token, zeroes its bytes and reports the peer (#78, regression, RP-AC-14)", () => {
    const f = fixture();
    const keychain = fakeKeychain(true);
    insertLegacyPeer(f.db, "peer-1", "node-b", TOKEN);
    insertLegacyPeer(f.db, "peer-2", "node-c", null);

    expect(migratePeerOutgoingTokens(f.db, keychain.opts)).toEqual({ migrated: 0, cleared: ["node-b"] });
    expect(storedToken(f.db, "node-b")).toBeNull();
    expect(storedToken(f.db, "node-c")).toBeNull();
    expect(keychain.store.size).toBe(0);
    // Nothing left to retry: the next run has no raw value to move.
    expect(migratePeerOutgoingTokens(f.db, keychain.opts)).toEqual({ migrated: 0, cleared: [] });

    f.db.close();
    expect(databaseBytes(f.dbPath)).not.toContain(TOKEN);
  });

  it("keeps and does not report a token rotated into the keychain while the failed move ran (#78, RP-AC-14)", () => {
    const f = fixture();
    insertLegacyPeer(f.db, "peer-1", "node-b", TOKEN);
    const opts: KeychainOptions = {
      exec: (args) => {
        // Another process stores a new token for the peer, then this run's own keychain write fails.
        if (args[0] === "add-generic-password") {
          f.db.prepare("UPDATE peers SET outgoing_token = 'keychain:peer-outgoing/peer-1/rotated' WHERE peer_id = 'peer-1'").run();
          throw new Error("keychain locked");
        }
        return "";
      },
    };
    expect(migratePeerOutgoingTokens(f.db, opts)).toEqual({ migrated: 0, cleared: [] });
    expect(storedToken(f.db, "node-b")).toBe("keychain:peer-outgoing/peer-1/rotated");
  });

  it("the startup step reports a cleared peer on stderr without the token and tells how to restore it (#78, RP-AC-14)", () => {
    const f = fixture();
    insertLegacyPeer(f.db, "peer-1", "node-b", TOKEN);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: string) => { errors.push(msg); });
    migratePeerOutgoingTokensQuietly(f.db, "ctxd sync", undefined, fakeKeychain(true).opts);
    expect(storedToken(f.db, "node-b")).toBeNull();
    expect(errors.join("\n")).toMatch(/node-b.*removed from the database.*ctxd node add-peer/s);
    expect(errors.join("\n")).not.toContain(TOKEN);
    // A stale merge once restored the pre-#78 wording, which claimed the token was kept (#139).
    expect(errors.join("\n")).not.toMatch(/stays in the database/);
  });
  /** Makes every UPDATE of peer-1's row fail the way SQLITE_BUSY after the busy timeout does. */
  function lockPeerRow(db: ReturnType<typeof openDatabase>, peerId: string): void {
    db.exec(`CREATE TRIGGER busy_peer BEFORE UPDATE ON peers WHEN OLD.peer_id = '${peerId}' BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
  }

  it("a database error clearing one raw token does not stop the others (#137, regression)", () => {
    const f = fixture();
    insertLegacyPeer(f.db, "peer-1", "node-b", TOKEN);
    insertLegacyPeer(f.db, "peer-2", "node-c", `${TOKEN}-2`);
    lockPeerRow(f.db, "peer-1");

    expect(migratePeerOutgoingTokens(f.db, fakeKeychain(true).opts)).toEqual({ migrated: 0, cleared: ["node-c"], failed: ["node-b"] });
    expect(storedToken(f.db, "node-b")).toBe(TOKEN);
    expect(storedToken(f.db, "node-c")).toBeNull();
  });

  it("a database error on one row still moves the others into the keychain and leaves no orphan secret (#137)", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    insertLegacyPeer(f.db, "peer-1", "node-b", TOKEN);
    insertLegacyPeer(f.db, "peer-2", "node-c", `${TOKEN}-2`);
    lockPeerRow(f.db, "peer-1");

    expect(migratePeerOutgoingTokens(f.db, keychain.opts)).toEqual({ migrated: 1, cleared: [], failed: ["node-b"] });
    expect(readPeerOutgoingToken(storedToken(f.db, "node-c"), keychain.opts)).toBe(`${TOKEN}-2`);
    expect([...keychain.store.values()]).toEqual([`${TOKEN}-2`]);

    // The next startup retries the row that failed.
    f.db.exec("DROP TRIGGER busy_peer");
    expect(migratePeerOutgoingTokens(f.db, keychain.opts)).toEqual({ migrated: 1, cleared: [] });
    expect(readPeerOutgoingToken(storedToken(f.db, "node-b"), keychain.opts)).toBe(TOKEN);
  });

  it("the startup step names a peer whose raw token could be neither moved nor cleared, without the token (#137)", () => {
    const f = fixture();
    insertLegacyPeer(f.db, "peer-1", "node-b", TOKEN);
    lockPeerRow(f.db, "peer-1");
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: string) => { errors.push(msg); });
    migratePeerOutgoingTokensQuietly(f.db, "ctxd sync", undefined, fakeKeychain(true).opts);
    expect(errors.join("\n")).toMatch(/node-b \(database error\).*ctxd doctor reports it/s);
    expect(errors.join("\n")).not.toContain(TOKEN);
  });
});

describe("the incoming token file add-peer writes (#137)", () => {
  it("is created with mode 0600 whatever the umask", () => {
    const f = fixture();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const umask = process.umask(0);
    try {
      expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain().opts }, f.configPath)).toBe(0);
    } finally {
      process.umask(umask);
    }
    const tokenPath = join(f.configPath, "..", "tokens", "peer-node-b.token");
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(tokenPath, "utf8")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("replaces a leftover path instead of writing through it (regression)", () => {
    const f = fixture();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = join(f.configPath, "..", "tokens");
    mkdirSync(dir, { recursive: true });
    const elsewhere = join(f.configPath, "..", "elsewhere.txt");
    writeFileSync(elsewhere, "untouched");
    chmodSync(elsewhere, 0o644);
    const tokenPath = join(dir, "peer-node-b.token");
    symlinkSync(elsewhere, tokenPath);

    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, keychain: fakeKeychain().opts }, f.configPath)).toBe(0);
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched");
    expect(statSync(elsewhere).mode & 0o777).toBe(0o644);
    expect(lstatSync(tokenPath).isFile()).toBe(true);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
  });
});

describe("a SQLite failure during the migration is surfaced, not only logged (#111)", () => {
  it("keeps reporting the raw token in ctxd doctor until a later run moves it", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    f.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES ('peer-1', 'node-b', 'http://127.0.0.1:9', 'home', 'h', ?, '2026-01-01T00:00:00Z')").run(TOKEN);
    expect(checkPeerTokensAtRest(f.db)).toMatchObject({ ok: false, name: "peer tokens at rest" });

    // A full disk while preparing the rewrite: the migration throws and startup only logs it.
    const prepare = f.db.prepare.bind(f.db);
    const stub = vi.spyOn(f.db, "prepare").mockImplementation(((sql: string) => {
      if (sql.startsWith("UPDATE peers")) throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      return prepare(sql);
    }) as typeof f.db.prepare);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => migratePeerOutgoingTokensQuietly(f.db, "ctxd server", undefined, keychain.opts)).not.toThrow();
    stub.mockRestore();
    const logged = stderr.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("database or disk is full");
    expect(logged).toContain("ctxd doctor");
    // #78: a raw value is never used as a token, so the message says so alongside the #111 pointer.
    expect(logged).toContain("a raw token left in the database is never used");
    expect(logged).not.toContain(TOKEN);
    expect(storedToken(f.db, "node-b")).toBe(TOKEN);

    const check = checkPeerTokensAtRest(f.db);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("node-b");
    expect(check.detail).not.toContain(TOKEN);

    migratePeerOutgoingTokensQuietly(f.db, "ctxd server", undefined, keychain.opts);
    expect(storedToken(f.db, "node-b")).toMatch(/^keychain:/);
    expect(checkPeerTokensAtRest(f.db)).toMatchObject({ ok: true, detail: "no raw outgoing peer token in the database" });
    f.db.close();
  });

  it("counts a revoked peer's raw token too, and ignores NULL and keychain references", () => {
    const f = fixture();
    const insert = f.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, revoked_at) VALUES (?, ?, 'http://127.0.0.1:9', 'home', 'h', ?, '2026-01-01T00:00:00Z', ?)");
    insert.run("peer-1", "node-b", null, null);
    insert.run("peer-2", "node-c", "keychain:peer-outgoing/peer-2/x", null);
    expect(checkPeerTokensAtRest(f.db).ok).toBe(true);
    insert.run("peer-3", "node-d", "raw-token-value", "2026-02-01T00:00:00Z");
    const check = checkPeerTokensAtRest(f.db);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("node-d");
    expect(check.detail).not.toContain("node-b");
    expect(check.detail).not.toContain("node-c");
    f.db.close();
  });
});

describe("migration property: any mix of legacy rows and keychain failures converges", () => {
  it("one run leaves no raw token: each peer is a reference to its own token or cleared, with no orphan secret (#78, RP-AC-14)", async () => {
    const f = fixture();
    const insert = f.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES (?, ?, 'http://127.0.0.1:9', 'home', 'h', ?, '2026-01-01T00:00:00Z')");
    await fc.assert(
      fc.property(
        fc.array(fc.option(fc.stringMatching(/^[A-Za-z0-9_-]{8,64}$/), { nil: null }), { maxLength: 8 }),
        fc.array(fc.boolean(), { maxLength: 8 }),
        (tokens, failures) => {
          f.db.exec("DELETE FROM peers");
          tokens.forEach((token, i) => insert.run(`peer-${i}`, `node-${i}`, token));
          let attempt = 0;
          const keychain = fakeKeychain(() => failures[attempt++] ?? false);
          const { migrated, cleared } = migratePeerOutgoingTokens(f.db, keychain.opts);
          expect(migrated + cleared.length).toBe(tokens.filter((t) => t !== null).length);
          tokens.forEach((token, i) => {
            const stored = storedToken(f.db, `node-${i}`);
            if (token === null || cleared.includes(`node-${i}`)) {
              expect(stored).toBeNull();
            } else {
              expect(stored).toMatch(new RegExp(`^keychain:peer-outgoing/peer-${i}/`));
              expect(readPeerOutgoingToken(stored, keychain.opts)).toBe(token);
            }
          });
          // Failed attempts leave no orphan secret behind: exactly one per migrated peer.
          expect(keychain.store.size).toBe(migrated);
          expect(migratePeerOutgoingTokens(f.db, keychain.opts)).toEqual({ migrated: 0, cleared: [] });
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("backup images never carry a raw outgoing token", () => {
  it("redacts a raw token the keychain migration could not move, and zeroes its bytes (RP-AC-13)", () => {
    const f = fixture();
    f.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES ('peer-1', 'node-b', 'http://127.0.0.1:9', 'home', 'h', ?, '2026-01-01T00:00:00Z')").run(TOKEN);
    f.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES ('peer-2', 'node-c', 'http://127.0.0.1:9', 'home', 'h', 'keychain:peer-outgoing/peer-2', '2026-01-01T00:00:00Z')").run();
    const copyPath = join(f.dbPath, "..", "copy.db");
    f.db.prepare("VACUUM INTO ?").run(copyPath);
    expect(databaseBytes(copyPath)).toContain(TOKEN);

    const copy = openDatabase(copyPath);
    expect(redactRawPeerOutgoingTokens(copy)).toBe(1);
    expect(storedToken(copy, "node-b")).toBeNull();
    expect(storedToken(copy, "node-c")).toBe("keychain:peer-outgoing/peer-2");
    copy.close();
    expect(databaseBytes(copyPath)).not.toContain(TOKEN);
  });
});

describe("pending enrollment state files written by earlier versions", () => {
  it("drops the raw outgoing token and keeps the rest of the state", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-peer-token-transfers-")); scratch.push(dataDir);
    const dir = join(dataDir, "key-transfers");
    mkdirSync(dir);
    const legacy = join(dir, "transfer-a.json");
    const current = join(dir, "transfer-b.json");
    writeFileSync(legacy, JSON.stringify({ poolId: "pool-dev", peerUrl: "http://127.0.0.1:1", outgoingToken: TOKEN, sourcePrekey: { publicKey: "k" } }));
    writeFileSync(current, JSON.stringify({ poolId: "pool-dev", peerUrl: "http://127.0.0.1:1", sourcePrekey: { publicKey: "k" } }));
    writeFileSync(join(dir, "broken.json"), "{not json");

    writeFileSync(join(dir, "broken-legacy.json"), `{"outgoingToken": "${TOKEN}"`);

    expect(scrubPendingTransferTokens(dataDir)).toEqual({ scrubbed: 1, failed: ["broken-legacy.json"] });
    expect(readFileSync(legacy, "utf8")).not.toContain(TOKEN);
    expect(JSON.parse(readFileSync(legacy, "utf8"))).toEqual({ poolId: "pool-dev", peerUrl: "http://127.0.0.1:1", sourcePrekey: { publicKey: "k" } });
    expect(scrubPendingTransferTokens(dataDir).scrubbed).toBe(0);
  });

  it("is a no-op when there is no key-transfers directory", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-peer-token-transfers-")); scratch.push(dataDir);
    expect(scrubPendingTransferTokens(dataDir)).toEqual({ scrubbed: 0, failed: [] });
  });
});

describe("ctxd sync pulls only with a token from the keychain", () => {
  it("skips a peer whose token is missing or raw, never sends a request and exits nonzero (#78, RP-AC-16)", async () => {
    const f = fixture();
    const now = new Date().toISOString();
    const insert = f.db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES (?, ?, 'http://127.0.0.1:9', 'home', 'h', ?, ?)");
    insert.run("peer-1", "node-b", null, now);
    insert.run("peer-2", "node-c", TOKEN, now);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no request expected"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: string) => { errors.push(msg); });
    const node = f.db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string };

    expect(await runSync(f.db, node.node_id, undefined)).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain("node-b: no outgoing token in the keychain");
    expect(errors.join("\n")).toContain("node-c: outgoing token not found in the keychain");
    expect(errors.join("\n")).not.toContain(TOKEN);
    f.db.close();
  });
});

describe("a token update the keychain refuses", () => {
  it("keeps the peer's existing token reference and its secret, and exits nonzero (#78, RP-AC-15)", () => {
    const f = fixture();
    let failing = false;
    const keychain = fakeKeychain(() => failing);
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => { out.push(msg); });
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: string) => { errors.push(msg); });

    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, token: TOKEN, keychain: keychain.opts }, f.configPath)).toBe(0);
    const before = storedToken(f.db, "node-b");
    expect(before).toMatch(/^keychain:/);

    failing = true;
    const rotated = `${TOKEN}-rotated`;
    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", token: rotated, keychain: keychain.opts }, f.configPath)).toBe(1);
    // The same refusal when the update also binds the peer: the binding is not stored either.
    const publicKey = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", token: rotated, nodeId: "node-b-id", publicKey, keychain: keychain.opts }, f.configPath)).toBe(1);
    expect(f.db.prepare("SELECT remote_node_id, remote_public_key FROM peers WHERE name = 'node-b'").get()).toEqual({ remote_node_id: null, remote_public_key: null });
    expect(storedToken(f.db, "node-b")).toBe(before);
    expect(readPeerOutgoingToken(before, keychain.opts)).toBe(TOKEN);
    expect(out.join("\n")).not.toContain(rotated);
    expect(errors.join("\n")).not.toContain(rotated);
    f.db.close();
    expect(databaseBytes(f.dbPath)).not.toContain(rotated);
  });
});

describe("revoke racing a concurrent add-peer --token (#246)", () => {
  it("revoke deletes the secret of a token add-peer --token committed concurrently, leaving no orphan in the keychain (#246, regression)", () => {
    const f = fixture();
    const keychain = fakeKeychain();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(addPeer(f.db, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, token: TOKEN, keychain: keychain.opts }, f.configPath)).toBe(0);

    const other = openDatabase(f.dbPath);
    try {
      // A locked write fails at once instead of waiting out the busy timeout.
      other.pragma("busy_timeout = 0");
      let fired = false;
      let concurrent: number | "busy" | "threw" | undefined;
      // Fires once, right after revokePeer has read the peer row: another process runs add-peer --token then.
      const realPrepare = f.db.prepare.bind(f.db);
      f.db.prepare = ((sql: string) => {
        const stmt = realPrepare(sql);
        if (!fired && /^\s*SELECT\b/i.test(sql) && sql.includes("outgoing_token")) {
          const realGet = stmt.get.bind(stmt);
          stmt.get = ((...params: unknown[]) => {
            const row = realGet(...params);
            if (!fired) {
              fired = true;
              try {
                concurrent = addPeer(other, "node-b", "http://127.0.0.1:9", { role: "home", insecureUnbound: true, token: "concurrent-token-value", keychain: keychain.opts }, f.configPath);
              } catch (err) {
                concurrent = (err as { code?: string }).code === "SQLITE_BUSY" ? "busy" : "threw";
              }
            }
            return row;
          }) as typeof stmt.get;
        }
        return stmt;
      }) as typeof f.db.prepare;

      expect(revokePeer(f.db, "node-b", keychain.opts)).toBe(0);
      expect(fired).toBe(true);
      expect(concurrent).toBe("busy");
    } finally {
      other.close();
    }
    expect(storedToken(f.db, "node-b")).toBeNull();
    expect((f.db.prepare("SELECT revoked_at FROM peers WHERE name = ?").get("node-b") as { revoked_at: string | null }).revoked_at).not.toBeNull();
    expect(keychain.store.size).toBe(0);
  });
});
