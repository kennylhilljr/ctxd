import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { run } from "../../src/cli/tree.js";
import { run as runLs } from "../../src/cli/ls.js";

const FOLDERS = [
  "ctxd://_me/preferences/  1 preference entries",
  "ctxd://_me/conventions/  1 convention entries",
  "ctxd://_me/lessons/  1 lesson entries",
  "ctxd://_me/skills/  1 skill entries",
  "ctxd://_me/journal/  1 journal entries",
];

let dataDir = "";
let out: string[] = [];
let err: string[] = [];

/** A data directory holding a ctxd.db with a node, the human client and one entry of each _me kind. */
function seed(): string {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-tree-"));
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  try {
    const at = new Date().toISOString();
    const nodeId = newId();
    const humanId = newId();
    db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), at);
    db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES ('_me', '_me', 'me', 'all', 'any', ?)").run(at);
    const ctx: WriteContext = { db, clock: new HlcClock(nodeId), nodeId, clientId: humanId };
    writeEntry(ctx, { scope: "_me", kind: "preference", title: "Prefer short answers", body: "x", request_id: newId() } as never);
    writeEntry(ctx, { scope: "_me", kind: "convention", title: "Dates are ISO 8601", body: "x", request_id: newId() } as never);
    writeEntry(ctx, { scope: "_me", kind: "lesson", title: "Run the tests first", body: "x", request_id: newId() } as never);
    writeEntry(ctx, { scope: "_me", kind: "skill", title: "sample-skill", body: "---\nname: sample-skill\ndescription: A sample skill\n---\nSteps", request_id: newId() } as never);
    writeEntry(ctx, { scope: "_me", kind: "journal", significance: "routine", title: "Shipped", body: "x", request_id: newId() } as never);
  } finally {
    db.close();
  }
  return dir;
}

beforeEach(() => {
  dataDir = seed();
  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void err.push(args.join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("ctxd tree (CLI run)", () => {
  it("ctxd tree ctxd://_me -L 2 shows the preference, convention, lesson, skill and journal folders with their one-line summaries (FS-AC-1)", () => {
    expect(run(["ctxd://_me", "-L", "2", "--data-dir", dataDir])).toBe(0);
    expect(out[0]).toBe("ctxd://_me/");
    for (const line of FOLDERS) expect(out).toContain(`  ${line}`);
    expect(err).toEqual([]);
  });

  it("-L is an alias of --depth, and the default depth is 2 (FS-AC-1)", () => {
    run(["ctxd://_me", "-L", "2", "--data-dir", dataDir]);
    const short = [...out];
    out.length = 0;
    run(["ctxd://_me", "--depth", "2", "--data-dir", dataDir]);
    const long = [...out];
    out.length = 0;
    run(["ctxd://_me", "--data-dir", dataDir]);
    expect(long).toEqual(short);
    expect(out).toEqual(short);
  });

  it("-L 0 prints only the root and an item count", () => {
    expect(run(["ctxd://_me", "-L", "0", "--data-dir", dataDir])).toBe(0);
    expect(out).toEqual(["ctxd://_me/", "  ... (5 items, increase --depth)"]);
  });

  const spell: Record<string, (v: string) => string[]> = { "-L": (v) => [`-L${v}`], "--depth": (v) => [`--depth=${v}`] };
  it.each([["-L"], ["--depth"]])("%s rejects negative, fractional, empty and nonnumeric depths", (flag) => {
    for (const bad of ["-1", "1.5", "", "two", "0x2"]) {
      err.length = 0;
      const args = bad === "" && flag === "-L" ? ["-L", ""] : spell[flag]!(bad);
      expect(run(["ctxd://_me", ...args, "--data-dir", dataDir])).toBe(1);
      expect(err.join("\n")).toContain("must be a non-negative integer");
    }
    expect(out).toEqual([]);
  });
});

/** A data directory holding a ctxd.db with a node, the human client and an empty _me scope. */
function seedEmptyMe(): { dir: string; preference: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-tree-empty-"));
  const at = new Date().toISOString();
  const nodeId = newId();
  const humanId = newId();
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  try {
    db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), at);
    db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES ('_me', '_me', 'me', 'all', 'any', ?)").run(at);
  } finally {
    db.close();
  }
  const preference = () => {
    const w = openDatabase(join(dir, "ctxd.db"));
    try {
      const ctx: WriteContext = { db: w, clock: new HlcClock(nodeId), nodeId, clientId: humanId };
      writeEntry(ctx, { scope: "_me", kind: "preference", title: "Prefer short answers", body: "x", request_id: newId() } as never);
    } finally {
      w.close();
    }
  };
  return { dir, preference };
}

describe("ctxd tree and ls on an empty _me (#264)", () => {
  let empty: ReturnType<typeof seedEmptyMe>;
  beforeEach(() => {
    empty = seedEmptyMe();
  });
  afterEach(() => {
    rmSync(empty.dir, { recursive: true, force: true });
  });

  it("ctxd tree ctxd://_me -L 2 on an empty _me lists the five canonical folders with 0 entries (FS-AC-1)", () => {
    expect(run(["ctxd://_me", "-L", "2", "--data-dir", empty.dir])).toBe(0);
    expect(out).toEqual([
      "ctxd://_me/",
      "  ctxd://_me/preferences/  0 preference entries",
      "  ctxd://_me/conventions/  0 convention entries",
      "  ctxd://_me/lessons/  0 lesson entries",
      "  ctxd://_me/skills/  0 skill entries",
      "  ctxd://_me/journal/  0 journal entries",
    ]);
    expect(err).toEqual([]);
  });

  it("ctxd ls ctxd://_me on an empty _me lists the five canonical folders (FS-AC-1)", () => {
    expect(runLs(["ctxd://_me", "--data-dir", empty.dir])).toBe(0);
    expect(out).toEqual([
      "ctxd://_me/  (_me: 0 entries)",
      "  ctxd://_me/preferences/  0 preference entries",
      "  ctxd://_me/conventions/  0 convention entries",
      "  ctxd://_me/lessons/  0 lesson entries",
      "  ctxd://_me/skills/  0 skill entries",
      "  ctxd://_me/journal/  0 journal entries",
    ]);
    expect(err).toEqual([]);
  });

  it("a partly filled _me lists all five folders and the counts it has (FS-AC-1)", () => {
    empty.preference();
    expect(run(["ctxd://_me", "-L", "2", "--data-dir", empty.dir])).toBe(0);
    expect(out).toContain("  ctxd://_me/preferences/  1 preference entries");
    expect(out).toContain("  ctxd://_me/journal/  0 journal entries");
    expect(out.filter((l) => /^  ctxd:\/\/_me\/[a-z]+\/  /.test(l))).toHaveLength(5);
  });
});
