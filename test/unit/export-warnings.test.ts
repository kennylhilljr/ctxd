import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { exportMarkdown, exportPreflight, parseMarkdown, planExport } from "../../src/mirror/markdown.js";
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

  it("TS-9: checks what a <private> block holds before the export removes it, since it is stored", () => {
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

/** Every file under `dir`, read as text, in path order. */
function exported(dir: string): string[] {
  return (readdirSync(dir, { recursive: true, withFileTypes: true }) as import("node:fs").Dirent[])
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((path) => readFileSync(path, "utf8"));
}

/** A synthetic token the 6.1 detectors match (built at runtime, so no fixture holds one). */
const TOKEN = `ghp_${"b".repeat(36)}`;

describe("export redacts in place through the 6.1 pipeline (TS-9)", () => {
  /** Stores text that agent writes would refuse, as an older node or a sync could have (TS-9). */
  function legacy(f: ReturnType<typeof fixture>, id: string, fields: { title?: string; body?: string; tags?: string[] }) {
    if (fields.title !== undefined) f.db.prepare("UPDATE entries SET title = ? WHERE entry_id = ?").run(fields.title, id);
    if (fields.body !== undefined) f.db.prepare("UPDATE entries SET body = ? WHERE entry_id = ?").run(fields.body, id);
    if (fields.tags !== undefined) f.db.prepare("UPDATE entries SET tags = ? WHERE entry_id = ?").run(JSON.stringify(fields.tags), id);
  }

  function snapshot(f: ReturnType<typeof fixture>) {
    return JSON.stringify([
      f.db.prepare("SELECT * FROM entries ORDER BY entry_id").all(),
      f.db.prepare("SELECT * FROM events ORDER BY event_id").all(),
    ]);
  }

  it("TS-9: redacts secrets in the body, title and tags, removes <private> blocks and invisible characters, and normalizes", () => {
    const f = fixture();
    const id = f.note("Placeholder", "placeholder");
    const split = `${TOKEN.slice(0, 10)}\u200b${TOKEN.slice(10)}`;
    legacy(f, id, {
      title: `Title ${TOKEN}`,
      body: `Body ${split} end.\n<private>keep this out</private>\nCafe\u0301 notes.`,
      tags: [`tag-${TOKEN}`, "plain"],
    });
    const before = snapshot(f);
    expect(exportMarkdown(f.db, f.out)).toEqual({ written: 1 });
    const [text] = exported(f.out);
    expect(text).not.toContain(TOKEN.slice(10));
    expect(exportWarningCategories(text!, "/nonexistent-home")).toEqual([]);
    expect(text).toContain('title: "Title [REDACTED]"');
    expect(text).toContain("# Title [REDACTED]");
    expect(text).toContain('tags: ["tag-[REDACTED]","plain"]');
    expect(text).toContain("Body [REDACTED] end.");
    expect(text).toContain("[private content removed]");
    expect(text).not.toContain("keep this out");
    expect(text).not.toContain("\u200b");
    expect(text).toContain("Caf\u00e9 notes.");
    expect(snapshot(f)).toBe(before);
    f.db.close();
  });

  it("TS-9: does not truncate long content that holds no secret", () => {
    const f = fixture();
    const body = "safe ".repeat(20_000).trim();
    f.note("Long note", body);
    exportMarkdown(f.db, f.out);
    expect(exported(f.out)[0]).toContain(body);
    f.db.close();
  });

  it("TS-9: the confirmed write redacts too, and an entry changed after the check is still skipped", () => {
    const f = fixture();
    const kept = f.note("Kept", "placeholder");
    const changed = f.note("Changed", "placeholder");
    legacy(f, kept, { body: `token ${TOKEN}` });
    legacy(f, changed, { body: `other ${TOKEN}` });
    const plan = planExport(f.db, undefined, "/nonexistent-home");
    expect(plan.warnings.map((w) => w.category)).toEqual(["possible secret"]);
    // Changed to text that redacts to the same output: still unchecked, so not written.
    legacy(f, changed, { body: `other ghp_${"c".repeat(36)}` });
    expect(plan.write(f.out)).toEqual({ written: 1 });
    const files = exported(f.out);
    expect(files).toHaveLength(1);
    expect(files[0]).toContain("token [REDACTED]");
    expect(files[0]).toContain(`ctxd:sample-app/${kept}`);
    f.db.close();
  });

  it("TS-9: ctxd export --yes prints the category, never the secret, and writes the redacted file", async () => {
    const f = fixture();
    const id = f.note("Token note", "placeholder");
    legacy(f, id, { body: `token ${TOKEN}` });
    const refused = await exportCli(f, prompt(false));
    expect(refused.code).toBe(1);
    expect(existsSync(f.out)).toBe(false);
    const yes = await exportCli({ ...f, db: openDatabase(join(f.root, "ctxd.db")) }, prompt(false), "--yes");
    expect(yes.code).toBe(0);
    expect(yes.output).toContain("possible secret: 1 entry");
    expect(yes.output).not.toContain(TOKEN);
    const [text] = exported(f.out);
    expect(text).toContain("token [REDACTED]");
    expect(text).not.toContain(TOKEN);
  });
  it("TS-9: a <private> block opened in the title and closed in the body is removed, never written", () => {
    const f = fixture();
    const id = f.note("Placeholder", "placeholder");
    legacy(f, id, { title: "token=<private>hidden title", body: "kept local</private> after", tags: ["a</private>b</PRIVATE>c"] });
    exportMarkdown(f.db, f.out);
    const [text] = exported(f.out);
    expect(text).not.toMatch(/hidden title|kept local|<\/?private>/i);
    // The frontmatter envelope survives: every field is still there, one per line.
    const parsed = parseMarkdown(text!, "fallback");
    expect(parsed.meta.ref).toBe(`ctxd:sample-app/${id}`);
    // The whole-file pass may still redact a detector match into the marker, but never past it.
    expect(parsed.title).not.toMatch(/hidden|title/);
    expect(parsed.meta.tags).toEqual(["[private content removed]c"]);
    expect(parsed.body).toBe("[private content removed] after");
    f.db.close();
  });

  it("TS-9: a home path split by a control character in a tag or author name warns before the export joins it", () => {
    const f = fixture();
    const id = f.note("Placeholder", "placeholder");
    legacy(f, id, { tags: ["/Us\u0000ers/sample-user"] });
    expect(exportPreflight(f.db, undefined, "/nonexistent-home")).toEqual([{ category: "private path", refs: [`ctxd:sample-app/${id}`] }]);
    legacy(f, id, { tags: [] });
    expect(exportPreflight(f.db, undefined, "/nonexistent-home")).toEqual([]);
    f.db.prepare("UPDATE clients SET name = ?").run("/ho\u0001me/sample-user");
    expect(exportPreflight(f.db, undefined, "/nonexistent-home")).toEqual([{ category: "private path", refs: [`ctxd:sample-app/${id}`] }]);
    f.db.close();
  });

  it("TS-9: the author name is redacted in the exported file", () => {
    const f = fixture();
    f.note("Author note", "placeholder");
    f.db.prepare("UPDATE clients SET name = ?").run(`agent-${TOKEN}`);
    exportMarkdown(f.db, f.out);
    const [text] = exported(f.out);
    expect(text).toContain('by: "agent-[REDACTED]"');
    expect(text).not.toContain(TOKEN);
    f.db.close();
  });
});
