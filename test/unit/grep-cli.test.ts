import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { purgeEntry } from "../../src/store/purge.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { run } from "../../src/cli/grep.js";

let dataDir = "";
let purgeRef = "";
let ctx: () => WriteContext;
let close: () => void;
let out: string[] = [];
let err: string[] = [];

/** `ctxd grep` against the seeded data directory, with a config path that does not exist unless a test writes it. */
function grep(...args: string[]): Promise<number> {
  return run([...args, "--data-dir", dataDir, "--config", join(dataDir, "config.toml")]);
}

/** The printed match lines, without their snippet lines. */
const matches = (): string[] => out.filter((l) => l.startsWith("ctxd://"));

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "ctxd-grep-"));
  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  const at = new Date().toISOString();
  const nodeId = newId();
  const humanId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), at);
  for (const name of ["notes", "project-b"]) db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(newId(), name, at);
  const writer: WriteContext = { db, clock: new HlcClock(nodeId), nodeId, clientId: humanId };
  ctx = () => writer;
  close = () => db.close();
  const add = (scope: string, kind: string, title: string, body: string): string => {
    const r = writeEntry(writer, { scope, kind, title, body, request_id: newId() } as never);
    if ("held" in r) throw new Error("unexpected hold");
    return r.ref;
  };
  add("notes", "lesson", "Rollback plan", "Use a blue-green rollback for the gateway.");
  add("notes", "note", "Gateway notes", "The gateway rollback\ntakes a minute.");
  add("project-b", "lesson", "Other rollback", "A rollback in another scope.");
  purgeRef = add("notes", "note", "Erased rollback", "A rollback to purge.");

  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void err.push(args.join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
  close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("ctxd grep (FS-5, FR-44)", () => {
  it("searches a scope folder and prints each match with its path, title and snippet (FS-5, FR-44)", async () => {
    expect(await grep("rollback", "ctxd://notes/")).toBe(0);
    expect(matches()).toHaveLength(3);
    expect(matches().every((l) => l.startsWith("ctxd://notes/"))).toBe(true);
    const at = out.findIndex((l) => /^ctxd:\/\/notes\/notes\/gateway-notes-\w+\.md  Gateway notes$/.test(l));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(out[at + 1]).toBe("  The gateway rollback takes a minute.");
    expect(err).toEqual([]);
  });

  it("searches a kind folder only (FS-5, FR-44)", async () => {
    expect(await grep("rollback", "ctxd://notes/lessons/")).toBe(0);
    expect(matches()).toEqual([expect.stringMatching(/^ctxd:\/\/notes\/lessons\/rollback-plan-\w+\.md  Rollback plan$/)]);
  });

  it("searches every scope without a path or with the root (FS-5, FR-44)", async () => {
    expect(await grep("rollback")).toBe(0);
    expect(matches()).toHaveLength(4);
    out.length = 0;
    expect(await grep("rollback", "ctxd://")).toBe(0);
    expect(matches()).toHaveLength(4);
  });

  it("never matches a purged entry (FS-5, FR-44)", async () => {
    purgeEntry(ctx(), purgeRef, "test");
    expect(await grep("rollback", "ctxd://notes/")).toBe(0);
    expect(matches()).toHaveLength(2);
    expect(out.join("\n")).not.toContain("Erased");
  });

  it("prints a clear line and exits 0 when nothing matches (FS-5, FR-44)", async () => {
    expect(await grep("zeppelin", "ctxd://notes/")).toBe(0);
    expect(out).toEqual(["No matches in ctxd://notes/"]);
    expect(err).toEqual([]);
  });

  it.each([
    ["notes/lessons", "Invalid ctxd path"],
    ["ctxd://notes/nope/", "Invalid ctxd path"],
    ["ctxd://notes/../project-b/", "Invalid ctxd path"],
    ["ctxd://notes/brief.md", "Not a folder"],
    ["ctxd://missing/", "Unknown scope: missing"],
  ])("exits 1 with a short message for %s (FS-5, FR-44)", async (path, message) => {
    expect(await grep("rollback", path)).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain(message);
    expect(out).toEqual([]);
  });

  it.each(['"', 'say "hi', "blue-green", "(rollback", "rollback:", "a OR", "NOT *", "'", "^x+y"])(
    "takes the query %s literally, without an FTS syntax error (FS-5, FR-44)",
    async (query) => {
      expect(await grep(query, "ctxd://notes/")).toBe(0);
      expect(err).toEqual([]);
      expect(out.length).toBeGreaterThan(0);
    },
  );

  it("exits 1 with usage for a missing or blank pattern, or extra arguments (FS-5)", async () => {
    for (const args of [[], ["   "], ["a", "ctxd://notes/", "extra"]]) {
      err.length = 0;
      expect(await grep(...args)).toBe(1);
      expect(err.join("\n")).toContain("Usage: ctxd grep");
    }
  });

  it("still runs when the config file is present (FS-5)", async () => {
    writeFileSync(join(dataDir, "config.toml"), '[node]\nname = "air"\nrole = "home"\n[features]\nimportance = false\n');
    expect(await grep("rollback", "ctxd://notes/")).toBe(0);
    expect(matches()).toHaveLength(3);
  });
});
