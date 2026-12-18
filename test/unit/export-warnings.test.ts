import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { exportPreflight, planExport } from "../../src/mirror/markdown.js";
import { exportWarningCategories, hasHomePath } from "../../src/security/export-warnings.js";
import { run, type ExportPrompt } from "../../src/cli/export.js";

const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A data directory with one scope, `sample-app`, and its open database. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ctxd-export-")); scratch.push(root);
  const db = openDatabase(join(root, "ctxd.db"), { create: true });
  const nodeId = newId(); const humanId = newId();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, now);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(newId(), now);
  const ctx: WriteContext = { db, clock: new HlcClock(nodeId), nodeId, clientId: humanId, flags: new Map() };
  const note = (title: string, body: string) => {
    const result = writeEntry(ctx, { scope: "sample-app", kind: "note", title, body, request_id: newId() } as never);
    if ("held" in result) throw new Error("unexpected held write");
    return result.id;
  };
  return { root, out: join(root, "export"), db, note };
}

/** A prompt that records what it was asked and answers `answer`. */
function prompt(interactive: boolean, answer = false): ExportPrompt & { asked: string[] } {
  const asked: string[] = [];
  return { interactive, asked, async confirm(question) { asked.push(question); return answer; } };
}

/** Runs `ctxd export` against the fixture and returns its exit code and printed lines. */
async function exportCli(f: ReturnType<typeof fixture>, p: ExportPrompt, ...extra: string[]) {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
  vi.spyOn(console, "error").mockImplementation((line: string) => { lines.push(line); });
  f.db.close();
  const code = await run(["--markdown", "--output", f.out, "--data-dir", f.root, ...extra], p);
  vi.restoreAllMocks();
  return { code, output: lines.join("\n") };
}

describe("export warnings by category (TS-9, TS-AC-7)", () => {
  it("TS-AC-7: a scope with a home-directory path warns by category, and nothing is written until confirmed", async () => {
    const f = fixture();
    const id = f.note("Build notes", "The build cache lives in /Users/sample-user/projects/sample-app/.cache.");
    f.note("Clean note", "Nothing private here.");
    const p = prompt(true, false);

    const declined = await exportCli(f, p);
    expect(declined.code).toBe(1);
    expect(declined.output).toContain("private path: 1 entry");
    expect(declined.output).toContain(`ctxd:sample-app/${id}`);
    expect(declined.output).not.toContain("possible secret");
    expect(declined.output).toContain("nothing was written");
    expect(p.asked).toHaveLength(1);
    expect(existsSync(f.out)).toBe(false);

    const confirmed = await exportCli({ ...f, db: openDatabase(join(f.root, "ctxd.db")) }, prompt(true, true));
    expect(confirmed.code).toBe(0);
    expect(confirmed.output).toContain("2 Markdown file(s) written");
    expect(readdirSync(join(f.out, "sample-app", "notes"))).toHaveLength(2);
  });

  it("TS-AC-7: a run that cannot prompt refuses without --yes and writes nothing; --yes writes after the warnings", async () => {
    const f = fixture();
    f.note("Paths", "See /home/sample-user/notes.txt");
    const p = prompt(false);
    const refused = await exportCli(f, p);
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("private path: 1 entry");
    expect(refused.output).toContain("warnings require --yes after review; nothing was written");
    expect(p.asked).toEqual([]);
    expect(existsSync(f.out)).toBe(false);

    const yes = await exportCli({ ...f, db: openDatabase(join(f.root, "ctxd.db")) }, p, "--yes");
    expect(yes.code).toBe(0);
    expect(yes.output).toContain("private path: 1 entry");
    expect(yes.output).toContain("1 Markdown file(s) written");
    expect(p.asked).toEqual([]);
  });

  it("TS-9: a clean export writes at once, with no warning and no prompt", async () => {
    const f = fixture();
    f.note("Clean note", "Nothing private here; see example.com/home/docs.");
    const p = prompt(false);
    const clean = await exportCli(f, p);
    expect(clean.code).toBe(0);
    expect(clean.output).not.toContain("warning");
    expect(clean.output).toContain("1 Markdown file(s) written");
    expect(p.asked).toEqual([]);
  });

  it("TS-9: a possible secret is its own category, listed with the entry's ref and not its text", () => {
    const f = fixture();
    const id = f.note("Token note", "placeholder");
    // Agent writes reject secrets, so this stands in for one that arrived another way (an older node, a sync).
    f.db.prepare("UPDATE entries SET body = ? WHERE entry_id = ?").run(`token: ghp_${"a".repeat(36)} in /Users/sample-user`, id);
    expect(exportPreflight(f.db, undefined, "/nonexistent-home")).toEqual([
      { category: "possible secret", refs: [`ctxd:sample-app/${id}`] },
      { category: "private path", refs: [`ctxd:sample-app/${id}`] },
    ]);
    expect(exportPreflight(f.db, "project-b", "/nonexistent-home")).toEqual([]);
    f.db.close();
  });
});

describe("export plan (TS-9)", () => {
  it("TS-9: writes only the entries it checked, not one written while the warnings were shown", () => {
    const f = fixture();
    f.note("Paths", "See /home/sample-user/notes.txt");
    const plan = planExport(f.db);
    expect(plan.warnings).toHaveLength(1);
    f.note("Later", "Written after the preflight");
    expect(plan.write(f.out)).toEqual({ written: 1 });
    expect(readdirSync(join(f.out, "sample-app", "notes"))).toHaveLength(1);
    f.db.close();
  });

  it("TS-9: does not write an entry purged or edited after it was checked", () => {
    const f = fixture();
    const kept = f.note("Kept", "See /home/sample-user/kept.txt");
    const gone = f.note("Gone", "See /home/sample-user/gone.txt");
    const edited = f.note("Edited", "See /home/sample-user/edited.txt");
    const plan = planExport(f.db);
    expect(plan.warnings[0]!.refs).toHaveLength(3);
    f.db.prepare("UPDATE entries SET purged_at = ? WHERE entry_id = ?").run(new Date().toISOString(), gone);
    f.db.prepare("UPDATE entries SET body = ? WHERE entry_id = ?").run("Changed after the check", edited);
    expect(plan.write(f.out)).toEqual({ written: 1 });
    const [file] = readdirSync(join(f.out, "sample-app", "notes"));
    expect(readFileSync(join(f.out, "sample-app", "notes", file!), "utf8")).toContain(`ctxd:sample-app/${kept}`);
    f.db.close();
  });

  it("TS-9: checks what a <private> block holds, since the export writes it as it is", () => {
    expect(exportWarningCategories("<private>/Users/sample-user/notes</private>", "/nonexistent-home")).toEqual(["private path"]);
  });
});

describe("home-directory path detection (TS-9)", () => {
  it.each([
    "/Users/sample-user/notes",
    "file:///Users/sample-user/notes",
    "cd /home/sample-user",
    "C:\\Users\\sample-user\\notes",
    "in (/Users/sample-user)",
  ])("flags %s", (text) => {
    expect(hasHomePath(text, "/nonexistent-home")).toBe(true);
  });

  it.each([
    "/Users/Shared/notes",
    "C:\\Users\\Public\\notes",
    "https://example.com/home/docs",
    "~/projects/notes",
    "/usr/local/bin",
  ])("does not flag %s", (text) => {
    expect(hasHomePath(text, "/nonexistent-home")).toBe(false);
  });

  it("flags this machine's own home directory, wherever it is", () => {
    expect(hasHomePath("logs in /srv/people/sample-user/logs", "/srv/people/sample-user")).toBe(true);
    expect(exportWarningCategories("logs in /srv/people/sample-user/logs", "/srv/people/sample-user")).toEqual(["private path"]);
  });
});
