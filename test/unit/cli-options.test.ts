/** CLI reference options: `show --at` (KM-8), `ls --all` (LLD data model 4.2) and `stats --since` (BS-20). */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { setEntryStatus } from "../../src/store/tidy.js";
import { purgeEntry } from "../../src/store/purge.js";
import { run as runShow } from "../../src/cli/show.js";
import { run as runLs } from "../../src/cli/ls.js";
import { printStats, run as runStats } from "../../src/cli/stats.js";

let dataDir = "";
let out: string[] = [];
let err: string[] = [];
let humanId = "";
let nodeId = "";

function withDb<T>(fn: (db: Database.Database, ctx: WriteContext) => T): T {
  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  try {
    return fn(db, { db, clock: new HlcClock(nodeId), nodeId, clientId: humanId });
  } finally {
    db.close();
  }
}

function write(ctx: WriteContext, kind: string, title: string, extra: Record<string, unknown> = {}): { id: string; ref: string } {
  const r = writeEntry(ctx, { scope: "notes", kind, title, body: `${title} body`, request_id: newId(), ...extra } as never);
  if ("held" in r) throw new Error("unexpected hold");
  return r;
}

/** Runs a command against the seeded data directory, with a config path that does not exist, so the machine's own config never leaks in. */
function cli(run: (argv: string[]) => number, ...argv: string[]): { code: number; text: string; errors: string } {
  out = [];
  err = [];
  const code = run([...argv, "--data-dir", dataDir, "--config", join(dataDir, "config.toml")]);
  return { code, text: out.join("\n"), errors: err.join("\n") };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "ctxd-options-"));
  nodeId = newId();
  humanId = newId();
  withDb((db) => {
    const at = new Date().toISOString();
    db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), at);
    db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(newId(), at);
  });
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void err.push(args.join(" ")));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("ctxd show --at (KM-8)", () => {
  it("--at and --as-of give the same past view", () => {
    const { ref } = withDb((db, ctx) => write(ctx, "note", "Original"));
    const between = new Date(Date.now() + 1).toISOString();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
    withDb((db) => setEntryStatus({ db, clock: new HlcClock(nodeId), nodeId, clientId: humanId }, ref.split("/").pop()!, "archived", "old"));

    const at = cli(runShow, ref, "--at", between);
    const asOf = cli(runShow, ref, "--as-of", between);
    expect(at.code).toBe(0);
    expect(at).toEqual(asOf);
    expect(at.text).toContain("status: active");
    expect(cli(runShow, ref).text).toContain("status: archived");
  });

  it("an invalid time exits 1 with a message naming the option (KM-8)", () => {
    const { ref } = withDb((_db, ctx) => write(ctx, "note", "N"));
    for (const flag of ["--at", "--as-of"]) {
      const r = cli(runShow, ref, flag, "yesterdayish");
      expect(r.code).toBe(1);
      expect(r.errors).toContain(`Invalid ${flag}`);
      expect(r.errors).toContain("ISO date");
      expect(r.text).toBe("");
    }
  });

  it("an empty time is invalid, not absent (KM-8)", () => {
    const { ref } = withDb((_db, ctx) => write(ctx, "note", "N"));
    for (const flag of ["--at", "--as-of"]) {
      const r = cli(runShow, ref, `${flag}=`);
      expect(r.code).toBe(1);
      expect(r.errors).toContain(`Invalid ${flag}`);
      expect(r.text).toBe("");
    }
  });

  it("refuses --at together with --as-of (KM-8)", () => {
    const { ref } = withDb((_db, ctx) => write(ctx, "note", "N"));
    const r = cli(runShow, ref, "--at", "1h", "--as-of", "2h");
    expect(r.code).toBe(1);
    expect(r.errors).toContain("not both");
  });
});

describe("ctxd ls --all", () => {
  function seed() {
    return withDb((_db, ctx) => {
      const live = write(ctx, "note", "Kept entry");
      const archived = write(ctx, "note", "Shelved entry");
      const purged = write(ctx, "note", "Sensitive words");
      setEntryStatus(ctx, archived.id, "archived", "old");
      purgeEntry(ctx, purged.id, "mistake");
      return { live, archived, purged };
    });
  }

  it("lists archived and purged entries only with --all, never showing purged content", () => {
    const { purged } = seed();
    for (const path of ["ctxd://notes/notes/", "ctxd://notes/"]) {
      const plain = cli(runLs, path);
      expect(plain.text).not.toContain("Shelved entry");
      expect(plain.text).not.toContain("purged");

      const all = cli(runLs, path, "--all");
      expect(all.code).toBe(0);
      expect(all.text.startsWith(plain.text)).toBe(true);
      expect(all.text).toContain("Shelved entry");
      expect(all.text).toContain("(archived)");
      expect(all.text).toContain(`${purged.ref}  (purged)`);
      expect(all.text).not.toContain("Sensitive");
      expect(all.text).not.toContain("sensitive");
    }
    expect(cli(runLs, "ctxd://", "--all").text).toContain(`${purged.ref}  (purged)`);
  });

  it("lists an archived journal entry on its day file, month and root", () => {
    const entry = withDb((_db, ctx) => {
      const e = write(ctx, "journal", "Shipped thing", { significance: "routine" });
      setEntryStatus(ctx, e.id, "archived", "old");
      return e;
    });
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const month = `ctxd://notes/journal/${now.getFullYear()}/${pad(now.getMonth() + 1)}`;
    const day = `${month}/${pad(now.getDate())}.md`;
    expect(cli(runLs, day).code).toBe(1);
    for (const path of [day, `${month}/`, "ctxd://"]) {
      const all = cli(runLs, path, "--all");
      expect(all.code).toBe(0);
      expect(all.text).toContain("Shipped thing");
    }
    expect(entry.id).toBeTruthy();
    const other = cli(runLs, "ctxd://notes/journal/1999/", "--all");
    expect(other.text).not.toContain("Shipped thing");
  });

  it("an unknown scope is still not found", () => {
    seed();
    const r = cli(runLs, "ctxd://nowhere/", "--all");
    expect(r.code).toBe(1);
    expect(r.errors).toContain("Path not found");
  });
});

describe("ctxd stats --since (BS-20)", () => {
  function metric(at: string, tool: string, chars: number): void {
    withDb((db) =>
      db
        .prepare("INSERT INTO tool_metrics (at, client_id, tool, scope_id, chars, est_tokens, truncated) VALUES (?, ?, ?, NULL, ?, ?, 0)")
        .run(at, humanId, tool, chars, Math.ceil(chars / 4)),
    );
  }

  it("counts rows at or after the time and leaves out earlier ones (BS-20)", () => {
    metric("2026-05-01T11:59:59.999Z", "too_old", 100);
    metric("2026-05-01T12:00:00.000Z", "on_boundary", 200);
    metric("2026-05-01T12:00:00.001Z", "after", 300);
    const r = cli(runStats, "--since", "2026-05-01T12:00:00.000Z");
    expect(r.code).toBe(0);
    expect(r.text).toContain("on_boundary");
    expect(r.text).toContain("after");
    expect(r.text).not.toContain("too_old");
  });

  it("accepts an age such as 7d (BS-20)", () => {
    metric(new Date(Date.now() - 30 * 86_400_000).toISOString(), "too_old", 100);
    metric(new Date().toISOString(), "recent", 100);
    const r = cli(runStats, "--since", "7d");
    expect(r.text).toContain("recent");
    expect(r.text).not.toContain("too_old");
  });

  it("lists the largest responses and compares brief sizes with their budgets (BS-20)", () => {
    const at = new Date().toISOString();
    for (let i = 1; i <= 7; i++) metric(at, "context_get", i * 1000);
    metric(at, "hook:session-start", 9000);
    metric(at, "hook:session-start", 9600);
    metric(at, "hook:subagent-start", 2900);
    metric(at, "context_brief", 1200);
    const lines = cli(runStats, "--since", "1h").text.split("\n");
    const largest = lines.slice(lines.indexOf("Largest responses:") + 2, lines.indexOf("Brief sizes against budgets (chars):") - 1);
    expect(largest.map((l) => l.trim().split(/\s+/)[3])).toEqual(["9600", "9000", "7000", "6000", "5000"]);
    const brief = (tool: string) => lines.slice(lines.indexOf("Brief sizes against budgets (chars):")).find((l) => l.startsWith(tool))!.split(/\s+/);
    // tool, calls, largest, budget, over
    expect(brief("hook:session-start")).toEqual(["hook:session-start", "2", "9600", "9500", "1"]);
    expect(brief("hook:subagent-start")).toEqual(["hook:subagent-start", "1", "2900", "3000", "0"]);
    expect(brief("context_brief")).toEqual(["context_brief", "1", "1200", "28500", "0"]);
  });

  it("needs only the tool_metrics table, naming clients by id (BS-20)", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE tool_metrics (at TEXT, client_id TEXT, tool TEXT, scope_id TEXT, chars INTEGER, est_tokens INTEGER, truncated INTEGER)");
    db.prepare("INSERT INTO tool_metrics VALUES (?, ?, 'context_get', NULL, 400, 100, 0)").run(new Date().toISOString(), humanId);
    out = [];
    expect(printStats(db, { from: 0, label: "7d", sessionStartMaxChars: 9500 })).toBe(0);
    db.close();
    expect(out.filter((l) => l.includes("context_get") && l.includes(humanId))).toHaveLength(2);
  });

  it("leaves the default output without the extra sections (BS-20)", () => {
    metric(new Date().toISOString(), "context_get", 100);
    const r = cli(runStats);
    expect(r.text).not.toContain("Largest responses");
    expect(r.text).not.toContain("budgets");
  });

  it("handles an empty metrics table (BS-20)", () => {
    expect(cli(runStats)).toEqual({ code: 0, text: "No tool calls recorded yet.", errors: "" });
    expect(cli(runStats, "--since", "7d")).toEqual({ code: 0, text: "No tool calls recorded since 7d.", errors: "" });
  });

  it("an invalid time exits 1 with a clear message (BS-20)", () => {
    const r = cli(runStats, "--since", "2026-02-31");
    expect(r.code).toBe(1);
    expect(r.errors).toContain("Invalid --since");
    expect(r.errors).toContain("ISO date");
  });
});
