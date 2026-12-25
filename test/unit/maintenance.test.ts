import { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli/server.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { sessionEndTicketPath } from "../../src/hooks/writeMoments.js";
import { upsertSession } from "../../src/hooks/sessions.js";
import { startServer } from "../../src/server/mcp.js";
import { handleClaim } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import { DELETE_BATCH_SIZE, isPid, runMaintenance } from "../../src/store/maintenance.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";

/** Daily cleanup of local data past its retention limit (BS-20 metering and rejections, HK-12 hook session files). */

vi.mock("../../src/server/mcp.js", () => ({ startServer: vi.fn(async () => ({ close: async () => {} })) }));

const DAY = 86_400_000;
const NOW = Date.now();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Fixture {
  db: Database.Database;
  root: string;
  dataDir: string;
  sessionsDir: string;
  nodeId: string;
  clientId: string;
  scopeId: string;
  ctx: WriteContext;
}

function setup(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "ctxd-maintenance-"));
  const dataDir = join(root, "data");
  const sessionsDir = join(dataDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  const at = new Date(NOW).toISOString();
  const [nodeId, clientId, scopeId] = [newId(), newId(), newId()];
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'claude-code', 'anthropic', ?, ?, ?)").run(clientId, nodeId, newId(), at);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(scopeId, at);
  db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(clientId, scopeId, new Date(NOW + DAY).toISOString());
  return { db, root, dataDir, sessionsDir, nodeId, clientId, scopeId, ctx: { db, clock: new HlcClock(nodeId), nodeId, clientId } };
}

function addRejection(f: Fixture, id: string, atMs: number): void {
  f.db.prepare("INSERT INTO rejections (rejection_id, client_id, tool, code, at) VALUES (?, ?, 'context_get', 'SCOPE_FORBIDDEN', ?)").run(id, f.clientId, new Date(atMs).toISOString());
}

function addMetric(f: Fixture, tool: string, atMs: number): void {
  f.db.prepare("INSERT INTO tool_metrics (at, client_id, tool, chars, est_tokens) VALUES (?, ?, ?, 4, 1)").run(new Date(atMs).toISOString(), f.clientId, tool);
}

function addFile(path: string, ageMs: number): string {
  writeFileSync(path, "{}");
  utimesSync(path, new Date(NOW - ageMs), new Date(NOW - ageMs));
  return path;
}

function setSession(f: Fixture, id: string, event: "session-start" | "stop" | "session-end"): void {
  upsertSession(f.db, { sessionRef: `claude-code:${id}`, clientId: f.clientId, scopeId: f.scopeId, event, nodeId: f.nodeId });
}

describe("local row retention (BS-20)", () => {
  it("BS-20: removes rejections and tool_metrics rows older than 90 days and keeps rows at or inside the limit", async () => {
    const f = setup();
    const add = [["old", 90 * DAY + 1], ["at-limit", 90 * DAY], ["recent", DAY]] as const;
    for (const [name, age] of add) {
      addRejection(f, name, NOW - age);
      addMetric(f, name, NOW - age);
    }
    expect(await runMaintenance(f.db, f.dataDir, NOW)).toEqual({ rejections: 1, toolMetrics: 1, sessionFiles: 0, failures: [] });
    expect(f.db.prepare("SELECT rejection_id FROM rejections ORDER BY at").pluck().all()).toEqual(["at-limit", "recent"]);
    expect(f.db.prepare("SELECT tool FROM tool_metrics ORDER BY at").pluck().all()).toEqual(["at-limit", "recent"]);
  });

  it("BS-20: deletes in batches and lets another connection write between them", async () => {
    const f = setup();
    const total = DELETE_BATCH_SIZE * 2 + 1;
    f.db.transaction(() => {
      for (let i = 0; i < total; i++) addMetric(f, "old", NOW - 91 * DAY);
    })();
    const other = openDatabase(join(f.dataDir, "ctxd.db"), { busyTimeoutMs: 0 });
    const running = runMaintenance(f.db, f.dataDir, NOW);
    await new Promise((resolve) => setImmediate(resolve));
    const left = other.prepare("SELECT COUNT(*) FROM tool_metrics").pluck().get() as number;
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(total);
    addMetric({ ...f, db: other }, "written-between", NOW);
    expect((await running).toolMetrics).toBe(total);
    expect(f.db.prepare("SELECT tool FROM tool_metrics").pluck().all()).toEqual(["written-between"]);
    other.close();
  });

  it("BS-20: leaves old events, entries, leases and sync rejections unchanged", async () => {
    const f = setup();
    const task = writeEntry(f.ctx, { scope: "notes", kind: "task", title: "Old task", summary: "s", body: "b", request_id: "r1" }) as { id: string };
    handleClaim(f.ctx, { action: "claim", scope: "notes", task_id: task.id, ttl_minutes: 60, request_id: "r2" });
    f.db.prepare("INSERT INTO sync_rejections (peer_node, event_id, reason, first_rejected_at, last_rejected_at) VALUES ('p', 'e', 'x', ?, ?)").run("2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z");
    const snapshot = (): unknown[] => ["events", "entries", "leases", "sync_rejections"].map((t) => f.db.prepare(`SELECT * FROM ${t}`).all());
    const before = snapshot();
    expect((before[0] as unknown[]).length).toBeGreaterThan(0);
    await runMaintenance(f.db, f.dataDir, NOW + 1000 * DAY);
    expect(snapshot()).toEqual(before);
  });
});

describe("hook session file retention (HK-12)", () => {
  it("HK-12: removes every kind of old state file and keeps files at or inside 14 days", async () => {
    const f = setup();
    setSession(f, "done", "session-end");
    const old = ["done.json", "done.checkpoint.json", "done.persona.json", "done.sources.json", "done.json.lock", "gone.json.123.tmp", "gone.1700000000000.ticket.json.lock"];
    const oldPaths = old.map((name) => addFile(join(f.sessionsDir, `claude-code-${name}`), 14 * DAY + 1000));
    oldPaths.push(addFile(join(f.sessionsDir, "skill-sync.1700000000000.ticket.json.99.tmp"), 15 * DAY));
    const kept = [addFile(join(f.sessionsDir, "claude-code-limit.json"), 14 * DAY), addFile(join(f.sessionsDir, "claude-code-new.json"), DAY)];
    const result = await runMaintenance(f.db, f.dataDir, NOW);
    expect(result.failures).toEqual([]);
    expect(oldPaths.filter((p) => existsSync(p))).toEqual([]);
    expect(kept.every((p) => existsSync(p))).toBe(true);
  });

  it("HK-12: keeps unknown files, directories, files elsewhere and unprocessed tickets", async () => {
    const f = setup();
    mkdirSync(join(f.sessionsDir, "claude-code-dir.json"));
    const nested = addFile(join(f.sessionsDir, "claude-code-dir.json", "claude-code-x.json"), 100 * DAY);
    const kept = [
      ...["notes.txt", "other.json", "claude-code-.json", "claude-code-x.json.bak", "claude-code-x.ticket.json.lock", "unknown-client-x.checkpoint.json"].map((n) => join(f.sessionsDir, n)),
      join(f.dataDir, "claude-code-x.json"),
      sessionEndTicketPath(f.dataDir, "claude-code:x", 1_700_000_000_000),
    ].map((p) => addFile(p, 100 * DAY));
    expect((await runMaintenance(f.db, f.dataDir, NOW)).sessionFiles).toBe(0);
    expect([nested, ...kept].filter((p) => !existsSync(p))).toEqual([]);
  });

  it("HK-12: never follows or removes a symbolic link, to a file or as the sessions directory", async () => {
    const f = setup();
    const target = addFile(join(f.root, "target.json"), 100 * DAY);
    const link = join(f.sessionsDir, "claude-code-link.json");
    symlinkSync(target, link);
    lutimesSync(link, new Date(NOW - 100 * DAY), new Date(NOW - 100 * DAY));
    expect((await runMaintenance(f.db, f.dataDir, NOW)).sessionFiles).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(true);

    const elsewhere = join(f.root, "elsewhere");
    renameSync(f.sessionsDir, elsewhere);
    symlinkSync(elsewhere, f.sessionsDir);
    const file = addFile(join(elsewhere, "claude-code-old.json"), 100 * DAY);
    expect((await runMaintenance(f.db, f.dataDir, NOW)).sessionFiles).toBe(0);
    expect(existsSync(file)).toBe(true);
  });

  it("HK-12: keeps old files of a session that has not ended or that holds a claim", async () => {
    const f = setup();
    setSession(f, "active", "session-start");
    setSession(f, "idle", "stop");
    setSession(f, "dotted.checkpoint", "session-start"); // its nudge file reads like another session's checkpoint
    const task = writeEntry(f.ctx, { scope: "notes", kind: "task", title: "Held", summary: "s", body: "b", request_id: "r1" }) as { id: string };
    setSession(f, "holder", "session-start");
    handleClaim(f.ctx, { action: "claim", scope: "notes", task_id: task.id, ttl_minutes: 60, session: "claude-code:holder", request_id: "r2" });
    setSession(f, "holder", "session-end");
    const kept = ["active.json", "active.checkpoint.json", "idle.persona.json", "dotted.checkpoint.json", "holder.checkpoint.json"].map((n) => addFile(join(f.sessionsDir, `claude-code-${n}`), 100 * DAY));
    expect((await runMaintenance(f.db, f.dataDir, NOW)).sessionFiles).toBe(0);
    expect(kept.filter((p) => !existsSync(p))).toEqual([]);

    f.db.prepare("UPDATE leases SET state = 'released'").run();
    expect((await runMaintenance(f.db, f.dataDir, NOW)).sessionFiles).toBe(1);
    expect(existsSync(kept[4]!)).toBe(false);
  });

  // Each case swaps the directory at a later in-use check: before the lock is taken, then while it is held.
  it.each([1, 2])("HK-12: a sessions directory replaced by a link during cleanup redirects nothing (in-use check %i)", async (swapAt) => {
    const f = setup();
    const name = "claude-code-old.json";
    addFile(join(f.sessionsDir, name), 100 * DAY);
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    const outsideFiles = [addFile(join(outside, name), 100 * DAY), addFile(join(outside, `${name}.lock`), 100 * DAY)];
    const moved = join(f.root, "moved");
    let checks = 0;
    const prepare = f.db.prepare.bind(f.db);
    vi.spyOn(f.db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("FROM sessions") && ++checks === swapAt) {
        renameSync(f.sessionsDir, moved);
        symlinkSync(outside, f.sessionsDir);
      }
      return prepare(sql);
    }) as never);
    const result = await runMaintenance(f.db, f.dataDir, NOW);
    expect(checks).toBe(swapAt);
    expect(outsideFiles.filter((p) => !existsSync(p))).toEqual([]);
    expect(readdirSync(moved)).toEqual([name]); // the file is kept, and the lock was released where it was taken
    expect(result).toMatchObject({ sessionFiles: 0, failures: ["session files: SESSIONS_DIR_REPLACED"] });
  });

  it("HK-12: leaves the old lock files of active and claim-holding sessions untouched", async () => {
    const f = setup();
    setSession(f, "active", "session-start");
    setSession(f, "holder", "session-start");
    const task = writeEntry(f.ctx, { scope: "notes", kind: "task", title: "Held", summary: "s", body: "b", request_id: "r1" }) as { id: string };
    handleClaim(f.ctx, { action: "claim", scope: "notes", task_id: task.id, ttl_minutes: 60, session: "claude-code:holder", request_id: "r2" });
    setSession(f, "holder", "session-end");
    const names = ["active", "holder"].flatMap((id) => [`claude-code-${id}.json`, `claude-code-${id}.json.lock`, `claude-code-${id}.checkpoint.json.lock`]);
    const paths = names.map((name) => addFile(join(f.sessionsDir, name), 20 * DAY));
    const identity = (): unknown[] => paths.map((p) => (existsSync(p) ? [lstatSync(p).ino, lstatSync(p).mtimeMs] : "removed"));
    const before = identity();
    expect((await runMaintenance(f.db, f.dataDir, NOW)).sessionFiles).toBe(0);
    expect(identity()).toEqual(before);
  });

  it("HK-12: does not replace a lock that is a symbolic link", async () => {
    const f = setup();
    const path = addFile(join(f.sessionsDir, "claude-code-old.json"), 100 * DAY);
    symlinkSync(addFile(join(f.root, "target"), 100 * DAY), `${path}.lock`);
    expect((await runMaintenance(f.db, f.dataDir, NOW)).sessionFiles).toBe(0);
    expect(lstatSync(`${path}.lock`).isSymbolicLink()).toBe(true);
  });

  it("HK-12: keeps files whose process id or creation time ctxd could not have written", async () => {
    const f = setup();
    const names = [
      ...["999999999999999999999999999999", "4194305", "4194304", "0", "0123"].map((pid) => `claude-code-notes.json.${pid}.tmp`),
      "claude-code-notes.1.ticket.json.lock",
      "skill-sync.99999999999999999999.ticket.json.lock",
    ];
    const paths = names.map((name) => addFile(join(f.sessionsDir, name), 100 * DAY));
    expect((await runMaintenance(f.db, f.dataDir, NOW)).sessionFiles).toBe(0);
    expect(paths.filter((p) => !existsSync(p))).toEqual([]);
  });

  it("HK-12: a temporary file's process id must be below the platform's exclusive limit", () => {
    expect(["1", "4194303", "4194304"].map((pid) => isPid(pid, "linux"))).toEqual([true, true, false]);
    expect(["1", "99998", "99999"].map((pid) => isPid(pid, "darwin"))).toEqual([true, true, false]);
  });

  it("HK-12: leaves a file whose lock a hook holds", async () => {
    const f = setup();
    const path = addFile(join(f.sessionsDir, "claude-code-busy.json"), 100 * DAY);
    writeFileSync(`${path}.lock`, "");
    expect((await runMaintenance(f.db, f.dataDir, NOW)).sessionFiles).toBe(0);
    expect(existsSync(path)).toBe(true);
  });
});

describe("maintenance failures and scheduling (BS-20, HK-12)", () => {
  it("BS-20, HK-12: a failure in one part is reported without details and the others still run", async () => {
    const f = setup();
    f.db.exec("DROP TABLE rejections");
    addMetric(f, "old", NOW - 91 * DAY);
    addFile(join(f.sessionsDir, "claude-code-old.json"), 15 * DAY);
    expect(await runMaintenance(f.db, f.dataDir, NOW)).toEqual({ rejections: 0, toolMetrics: 1, sessionFiles: 1, failures: ["rejections: SQLITE_ERROR"] });
  });

  it("BS-20, HK-12: ctxd server cleans up shortly after start and then daily, logs counts only and survives a failure", async () => {
    const f = setup();
    const configPath = join(f.root, "ctxd.toml");
    writeFileSync(configPath, `[node]\nname = "test"\nrole = "home"\ndata_dir = "${f.dataDir}"\n\n[features]\nsync = false\ndigest = false\n`);
    addRejection(f, "secret-row", NOW - 91 * DAY);
    const logs: string[] = [];
    const record = (...args: unknown[]): void => void logs.push(args.join(" "));
    vi.spyOn(console, "log").mockImplementation(record);
    vi.spyOn(console, "error").mockImplementation(record);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const handlers: (() => void)[] = [];
    const realOn = process.on.bind(process);
    vi.spyOn(process, "on").mockImplementation(((event: string, handler: () => void) => {
      if (event === "SIGINT" || event === "SIGTERM") handlers.push(handler);
      else realOn(event as "exit", handler);
      return process;
    }) as never);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const count = (): unknown => f.db.prepare("SELECT COUNT(*) FROM rejections").pluck().get();
    const cleanups = (): number => logs.filter((l) => l.includes("maintenance removed")).length;
    const settle = async (done: () => boolean): Promise<void> => {
      for (let i = 0; i < 1000 && !done(); i++) await new Promise((resolve) => setImmediate(resolve));
      expect(done()).toBe(true);
    };

    void run(["--config", configPath, "--data-dir", f.dataDir]);
    await settle(() => handlers.length === 2);
    expect(startServer).toHaveBeenCalled();
    expect(count()).toBe(1); // not during startup itself
    vi.advanceTimersByTime(60_000);
    await settle(() => cleanups() === 1);
    expect(count()).toBe(0);
    expect(logs).toContain("ctxd server: maintenance removed 1 rejection rows, 0 metering rows, 0 session files");
    expect(logs.join("\n")).not.toContain("secret-row");

    f.db.exec("DROP TABLE tool_metrics");
    addRejection(f, "later", NOW - 91 * DAY);
    vi.advanceTimersByTime(DAY);
    await settle(() => cleanups() === 2);
    expect(count()).toBe(0);
    expect(logs).toContain("ctxd server: maintenance incomplete: tool_metrics: SQLITE_ERROR");
    expect(exit).not.toHaveBeenCalled();

    handlers[0]!();
    await settle(() => exit.mock.calls.length === 1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
