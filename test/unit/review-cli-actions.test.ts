import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../src/core/ids.js";
import { runInit } from "../../src/cli/init.js";
import { resolveHumanWriteContext } from "../../src/cli/common.js";
import { run } from "../../src/cli/review.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import { flagEntry } from "../../src/store/flag.js";

/** CH-AC-1, CH-3: `ctxd review` runs unflag, edit, supersede and archive on flagged entries (CH-3, #294). */

interface Sandbox {
  root: string;
  configPath: string;
  dataDir: string;
}

let sandbox: Sandbox;
let logs: string[];
let errors: string[];

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "ctxd-review-cli-"));
  sandbox = { root, configPath: join(root, "config.toml"), dataDir: join(root, "data") };
  logs = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errors.push(a.join(" ")));
  expect(runInit({ configPath: sandbox.configPath, dataDir: sandbox.dataDir, name: "air", role: "home" })).toBe(0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function db() {
  return openDatabase(join(sandbox.dataDir, "ctxd.db"));
}

/** Writes a `_me` entry as the human and flags it; returns its ref and id. */
function flaggedEntry(kind: string, title: string): { ref: string; id: string } {
  const d = db();
  try {
    const ctx = resolveHumanWriteContext(d);
    const r = writeEntry(ctx, { scope: "_me", kind, title, body: "Old.", request_id: newId() } as never);
    if ("held" in r) throw new Error("unexpected hold");
    flagEntry(ctx, { ref: r.ref, problem: "wrong", reason: "x", request_id: newId() });
    return { ref: r.ref, id: r.id };
  } finally {
    d.close();
  }
}

function row(id: string): { status: string; body: string } {
  const d = db();
  try {
    return d.prepare("SELECT status, body FROM entries WHERE entry_id = ?").get(id) as { status: string; body: string };
  } finally {
    d.close();
  }
}

function review(...flags: string[]): Promise<number> {
  return run([...flags, "--data-dir", sandbox.dataDir, "--config", sandbox.configPath]);
}

describe("CH-3 ctxd review actions (#294)", () => {
  it("--unflag restores the entry's status", async () => {
    const e = flaggedEntry("note", "Ports");
    expect(await review("--unflag", e.ref)).toBe(0);
    expect(row(e.id).status).toBe("active");
    expect(logs.join("\n")).toContain(`${e.ref} unflagged -> active (1 flag(s) closed)`);
  });

  it("--edit with --body updates the body and unflags it", async () => {
    const e = flaggedEntry("note", "Ports");
    expect(await review("--edit", e.ref, "--body", "New.")).toBe(0);
    expect(row(e.id)).toEqual({ status: "active", body: "New." });
    expect(logs.join("\n")).toContain(`${e.ref} edited and unflagged -> active`);
  });

  it("--edit with --body-file reads the new body from the file", async () => {
    const e = flaggedEntry("note", "Ports");
    const file = join(sandbox.root, "body.md");
    writeFileSync(file, "From file.");
    expect(await review("--edit", e.ref, "--body-file", file)).toBe(0);
    expect(row(e.id)).toEqual({ status: "active", body: "From file." });
  });

  it("--edit with a missing --body-file fails without writing", async () => {
    const e = flaggedEntry("note", "Ports");
    expect(await review("--edit", e.ref, "--body-file", join(sandbox.root, "missing.md"))).toBe(1);
    expect(row(e.id)).toEqual({ status: "flagged", body: "Old." });
  });

  it("--edit of an immutable decision fails and leaves it flagged", async () => {
    const e = flaggedEntry("decision", "Use SQLite");
    expect(await review("--edit", e.ref, "--body", "New.")).toBe(1);
    expect(row(e.id)).toEqual({ status: "flagged", body: "Old." });
    expect(errors.join("\n")).toContain("cannot be updated");
  });

  it("--supersede on a flagged decision writes the replacement and supersedes the target", async () => {
    const e = flaggedEntry("decision", "Use SQLite");
    expect(await review("--supersede", e.ref, "--title", "Use SQLite with WAL", "--body", "WAL mode.")).toBe(0);
    expect(row(e.id).status).toBe("superseded");
    const line = logs.find((l) => l.startsWith("ctxd review: ") && l.endsWith(` supersedes ${e.ref}`));
    expect(line).toBeDefined();
    expect(line).not.toContain(`${e.ref} supersedes`);
  });

  it("--supersede without --title fails", async () => {
    const e = flaggedEntry("decision", "Use SQLite");
    expect(await review("--supersede", e.ref, "--body", "x")).toBe(1);
    expect(row(e.id).status).toBe("flagged");
    expect(errors.join("\n")).toContain("--title and --body or --body-file are required");
  });

  it("--supersede without a body fails before writing", async () => {
    const e = flaggedEntry("decision", "Use SQLite");
    expect(await review("--supersede", e.ref, "--title", "New")).toBe(1);
    expect(row(e.id).status).toBe("flagged");
  });

  it("--archive without --yes only previews", async () => {
    const e = flaggedEntry("note", "Ports");
    expect(await review("--archive", e.ref)).toBe(1);
    expect(row(e.id).status).toBe("flagged");
    expect(logs.join("\n")).toContain(`About to archive ${e.ref}. Re-run with --yes to confirm.`);
  });

  it("--archive with --yes archives the entry", async () => {
    const e = flaggedEntry("note", "Ports");
    expect(await review("--archive", e.ref, "--yes")).toBe(0);
    expect(row(e.id).status).toBe("archived");
  });

  it("refuses two actions at once", async () => {
    const e = flaggedEntry("note", "Ports");
    expect(await review("--unflag", e.ref, "--archive", e.ref, "--yes")).toBe(1);
    expect(row(e.id).status).toBe("flagged");
    expect(errors.join("\n")).toContain("use only one of");
  });

  it("refuses --body together with --body-file", async () => {
    const e = flaggedEntry("note", "Ports");
    expect(await review("--edit", e.ref, "--body", "x", "--body-file", join(sandbox.root, "b.md"))).toBe(1);
    expect(row(e.id).status).toBe("flagged");
  });
});
