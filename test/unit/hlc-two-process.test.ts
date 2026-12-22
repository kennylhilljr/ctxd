import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { compareHlc, decodeHlc, encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { flagEntry } from "../../src/store/flag.js";
import { MAX_MERGED_HLC_AHEAD_MS, nextEventHlc } from "../../src/store/hlc.js";
import { registerOriginSequenceCoordinator } from "../../src/store/origin-seq.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";

/**
 * Issue 251 (RP-AC-1, Spec 5, 7.3): every process on a node (`ctxd server`, a CLI command, a hook)
 * builds its own HlcClock. Two of them allocating in the same millisecond must still stamp distinct
 * hlcs, so rebuild and the conflict rules never see a tie between two events from one node. Each
 * process is modeled here as its own connection to the same file with its own clock.
 */

const MS = 1_700_000_000_000;

interface Fixture {
  path: string;
  db: Database.Database;
  nodeId: string;
  humanId: string;
}

function setup(): Fixture {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-hlc2-")), "ctxd.db");
  const db = openDatabase(path, { create: true });
  const nodeId = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(newId(), now);
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now);
  return { path, db, nodeId, humanId };
}

function frozenCtx(f: Fixture, db: Database.Database): WriteContext {
  return { db, clock: new HlcClock(f.nodeId, () => MS), nodeId: f.nodeId, clientId: f.humanId };
}

function storedHlcs(db: Database.Database, nodeId: string): string[] {
  return (db.prepare("SELECT hlc FROM events WHERE origin_node = ? ORDER BY origin_seq").all(nodeId) as { hlc: string }[]).map((r) => r.hlc);
}

describe("two processes on one node never stamp the same hlc (#251, RP-AC-1, Spec 5)", () => {
  it("allocations from two connections with two clocks in the same millisecond are distinct and increasing, before anything is stored", () => {
    const f = setup();
    const second = openDatabase(f.path);
    const clocks = [new HlcClock(f.nodeId, () => MS), new HlcClock(f.nodeId, () => MS)];
    const dbs = [f.db, second];
    // Before #251 both clocks returned `<ms>-0000-<node>` on their first allocation.
    const got = Array.from({ length: 10 }, (_, i) => nextEventHlc(dbs[i % 2]!, clocks[i % 2]!));
    expect(new Set(got).size).toBe(got.length);
    for (let i = 1; i < got.length; i++) expect(compareHlc(got[i - 1]!, got[i]!)).toBeLessThan(0);
    expect(got[0]).toBe(encodeHlc({ physical: MS, counter: 0, node: f.nodeId }));
    expect(got[1]).toBe(encodeHlc({ physical: MS, counter: 1, node: f.nodeId }));
    second.close();
    f.db.close();
  });

  it("two real OS processes allocating concurrently with frozen clocks never return the same hlc", async () => {
    const f = setup();
    f.db.close();
    const startFile = join(mkdtempSync(join(tmpdir(), "ctxd-hlc2-start-")), "go");
    const tsx = join("node_modules", ".bin", "tsx");
    const children: ReturnType<typeof spawn>[] = [];
    const ready: Promise<void>[] = [];
    const run = (): Promise<string[]> => {
      const child = spawn(tsx, ["test/fixtures/hlc-allocate.ts", f.path, f.nodeId, startFile, "200"], { stdio: ["ignore", "pipe", "pipe"] });
      children.push(child);
      let out = "";
      let err = "";
      child.stdout!.on("data", (d) => (out += d));
      ready.push(
        new Promise((resolve) =>
          child.stderr!.on("data", (d) => {
            err += d;
            if (/^ready$/m.test(err)) resolve();
          }),
        ),
      );
      return new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out) as string[]) : reject(new Error(`exit ${code}: ${err}`))));
      });
    };
    const results = Promise.all([run(), run()]);
    let all: string[];
    try {
      // Release both together, once each has opened the database.
      await Promise.race([Promise.all(ready), results]);
      writeFileSync(startFile, "");
      all = (await results).flat();
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
    }
    expect(all).toHaveLength(400);
    // Before #251 both processes returned the same 200 hlcs.
    expect(new Set(all).size).toBe(400);
  }, 120_000);

  it("writes and flags through two connections stamp distinct hlcs end to end", () => {
    const f = setup();
    const second = openDatabase(f.path);
    const a = frozenCtx(f, f.db);
    const b = frozenCtx(f, second);
    const first = writeEntry(a, { scope: "notes", kind: "note", title: "from a", body: "a", request_id: newId() } as never);
    writeEntry(b, { scope: "notes", kind: "note", title: "from b", body: "b", request_id: newId() } as never);
    if ("held" in first) throw new Error("unexpected hold");
    let hlcs = storedHlcs(f.db, f.nodeId);
    expect(hlcs.length).toBeGreaterThanOrEqual(2);
    expect(new Set(hlcs).size).toBe(hlcs.length);

    flagEntry(a, { ref: first.ref, problem: "stale", reason: "check a", request_id: newId() });
    flagEntry(b, { ref: first.ref, problem: "stale", reason: "check b", request_id: newId() });
    hlcs = storedHlcs(f.db, f.nodeId);
    expect(hlcs.length).toBeGreaterThanOrEqual(4);
    expect(new Set(hlcs).size).toBe(hlcs.length);
    second.close();
    f.db.close();
  });

  it("steps the physical part when the reserved counter is at its top", () => {
    const f = setup();
    f.db.prepare("INSERT INTO node_hlc_clocks (node_id, physical, counter) VALUES (?, ?, ?)").run(f.nodeId, 5000, 0xffff);
    const got = decodeHlc(nextEventHlc(f.db, new HlcClock(f.nodeId, () => 4000)));
    expect([got.physical, got.counter]).toEqual([5001, 0]);
    f.db.close();
  });

  it("takes the clock's candidate when it is ahead of the reserved row", () => {
    const f = setup();
    f.db.prepare("INSERT INTO node_hlc_clocks (node_id, physical, counter) VALUES (?, ?, ?)").run(f.nodeId, 5000, 7);
    expect(nextEventHlc(f.db, new HlcClock(f.nodeId, () => 9000))).toBe(encodeHlc({ physical: 9000, counter: 0, node: f.nodeId }));
    f.db.close();
  });

  it("replaces a reserved row more than MAX_MERGED_HLC_AHEAD_MS ahead of the wall clock, and stays unique after", () => {
    const f = setup();
    const far = MS + MAX_MERGED_HLC_AHEAD_MS + 60_000;
    f.db.prepare("INSERT INTO node_hlc_clocks (node_id, physical, counter) VALUES (?, ?, ?)").run(f.nodeId, far, 3);
    const clock = new HlcClock(f.nodeId, () => MS);
    const first = nextEventHlc(f.db, clock);
    const other = openDatabase(f.path);
    const second = nextEventHlc(other, new HlcClock(f.nodeId, () => MS));
    other.close();
    expect(first).toBe(encodeHlc({ physical: MS, counter: 0, node: f.nodeId }));
    expect(second).toBe(encodeHlc({ physical: MS, counter: 1, node: f.nodeId }));
    f.db.close();
  });

  it("a sealed pool connection reserves through its coordinator, sharing the main database's row", () => {
    const f = setup();
    const pool = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-hlc2-pool-")), "pool.db"), { create: true });
    registerOriginSequenceCoordinator(pool, f.db);
    const viaPool = nextEventHlc(pool, new HlcClock(f.nodeId, () => MS));
    const viaMain = nextEventHlc(f.db, new HlcClock(f.nodeId, () => MS));
    expect(compareHlc(viaPool, viaMain)).toBeLessThan(0);
    expect(f.db.prepare("SELECT physical, counter FROM node_hlc_clocks WHERE node_id = ?").get(f.nodeId)).toEqual({ physical: MS, counter: 1 });
    expect(pool.prepare("SELECT COUNT(*) AS n FROM node_hlc_clocks").get()).toEqual({ n: 0 });
    pool.close();
    f.db.close();
  });

  it("no source file stamps an event with a raw clock.tick() outside the allocator", () => {
    const allowed = new Set(["src/core/hlc.ts", "src/store/hlc.ts"]);
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(path);
        else if (path.endsWith(".ts") && !allowed.has(path) && /clock\.tick\(\)/.test(readFileSync(path, "utf8"))) offenders.push(path);
      }
    };
    walk("src");
    expect(offenders).toEqual([]);
  });
});
