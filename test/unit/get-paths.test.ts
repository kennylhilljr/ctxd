import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CtxdError } from "../../src/core/errors.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import type { RequestContext } from "../../src/server/context.js";
import { TestKeyProvider } from "../../src/sealed/key-provider.js";
import { SealedPoolStore, TestDatabaseProvider } from "../../src/sealed/store.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import { contextGet } from "../../src/tools/get.js";
import { assembleBrief } from "../../src/brief/assemble.js";
import { printLs } from "../../src/cli/ls.js";
import { printRead } from "../../src/cli/read.js";
import { printTree } from "../../src/cli/tree.js";

/** #366: context_get serves journal, skill and brief paths, and hides unreadable scopes (FS-1, FS-2, KM-17). */

const dirs: string[] = [];
const dbs: Database.Database[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const now = () => new Date().toISOString();
/** Noon local time, so the local calendar date is the same in every time zone. */
const noon = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12);

function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(noon(2026, 9, 30));
  const dir = mkdtempSync(join(tmpdir(), "ctxd-get-paths-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  dbs.push(db);
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, now());
  const client = (name: string, vendor: string): string => {
    const id = newId();
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, vendor, nodeId, newId(), now());
    return id;
  };
  const humanId = client("human", "human");
  const codexId = client("codex", "openai");
  const cursorId = client("cursor", "other");
  const scope = (name: string): string => {
    const id = newId();
    db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(id, name, now());
    return id;
  };
  const notesId = scope("notes");
  const privateId = scope("private-a");
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  for (const id of [codexId, cursorId]) db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${id}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(notesId);
  const clock = new HlcClock(nodeId);
  const ctx = (clientId: string, vendor: RequestContext["vendor"]): RequestContext => ({
    db, clock, nodeId, clientId, clientName: vendor, vendor, assumedPools: vendor === "human" ? [] : ["pool-dev"],
  });
  const write = (input: Record<string, unknown>, clientId = humanId): { id: string; status: string } =>
    writeEntry({ db, clock, nodeId, clientId, assumedPools: clientId === humanId ? undefined : ["pool-dev"] }, { scope: "notes", request_id: newId(), body: "b", ...input } as never) as { id: string; status: string };
  return { dir, nodeId, db, human: ctx(humanId, "human"), codex: ctx(codexId, "openai"), cursor: ctx(cursorId, "other"), codexId, privateId, write };
}

interface Result {
  entries: { id: string; title: string; path: string }[];
  folders?: { path: string; abstract: string; overview: string; children: { path: string; ref?: string; summary: string; status?: string }[] }[];
}
const get = (ctx: RequestContext, ...ids: string[]): Result => contextGet(ctx, { ids, related: false, max_tokens: 8000 }) as Result;

function failure(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    if (err instanceof CtxdError) return err.toJSON();
    throw err;
  }
  throw new Error("expected an error");
}

const skillBody = (name: string) => `---\nname: ${name}\ndescription: How to ${name}.\n---\nSteps.`;
const denials = (db: Database.Database) => db.prepare("SELECT scope_id, tool, code FROM rejections").all();

describe("unreadable scopes are invisible (FS-1, KM-17, LLD data model 4.2, #366)", () => {
  const forms = ["", ".abstract", "brief.md", "decisions/", "decisions/x.md", "skills/", "skills/a-skill", "skills/a-skill/SKILL.md", "journal/", "journal/2026/", "journal/2026/10/", "journal/2026/10/18.md", "journal/2026/10/18.md#x"];

  it("answers an unreadable scope exactly like a nonexistent one, and records only the denial (FS-1, KM-17)", () => {
    const f = setup();
    f.write({ scope: "private-a", kind: "brief", title: "Hidden brief" });
    for (const form of forms) {
      f.db.exec("DELETE FROM rejections");
      const unreadable = failure(() => get(f.codex, `ctxd://private-a/${form}`));
      expect(denials(f.db), form).toEqual([{ scope_id: f.privateId, tool: "context_get", code: "SCOPE_FORBIDDEN" }]);
      f.db.exec("DELETE FROM rejections");
      const nonexistent = failure(() => get(f.codex, `ctxd://no-such-scope/${form}`));
      expect(denials(f.db), form).toEqual([]);
      expect(unreadable, form).toEqual(nonexistent);
      expect(unreadable, form).toMatchObject({ error: { code: "NOT_FOUND" } });
    }
  });

  it("applies the vendor policy the same way (FS-1)", () => {
    const f = setup();
    f.db.prepare("UPDATE scopes SET vendor_policy = 'local-only' WHERE name = 'notes'").run();
    expect(failure(() => get(f.codex, "ctxd://notes/journal/"))).toEqual(failure(() => get(f.codex, "ctxd://no-such-scope/journal/")));
  });

  it("answers a path into an unreadable sealed pool the same way, without its key or file (FS-1)", () => {
    const f = setup();
    f.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-private', 'pool-private', ?)").run(now());
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-private', ?, 'write')").run(f.privateId);
    f.write({ scope: "private-a", kind: "brief", title: "Hidden brief" });
    const keys = new TestKeyProvider();
    const databases = new TestDatabaseProvider();
    const store = new SealedPoolStore(f.db, f.dir, keys, databases, 60);
    const file = store.seal("pool-private", f.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = 'pool-private'").run(file);
    const keyReads = vi.spyOn(keys, "get");
    const opens = vi.spyOn(databases, "open");
    const ctx: RequestContext = { ...f.codex, sealedStore: store };
    for (const form of forms) {
      f.db.exec("DELETE FROM rejections");
      const unreadable = failure(() => get(ctx, `ctxd://private-a/${form}`));
      expect(denials(f.db), form).toEqual([{ scope_id: f.privateId, tool: "context_get", code: "SCOPE_FORBIDDEN" }]);
      expect(unreadable, form).toEqual(failure(() => get(ctx, `ctxd://no-such-scope/${form}`)));
    }
    expect(keyReads).not.toHaveBeenCalled();
    expect(opens).not.toHaveBeenCalled();
    store.close();
  });

  it("still returns the readable items of a mixed batch (FS-1)", () => {
    const f = setup();
    const open = f.write({ kind: "note", title: "Open note" });
    for (const scope of ["private-a", "no-such-scope"]) {
      expect(get(f.codex, open.id, `ctxd://${scope}/brief.md`).entries.map((e) => e.id)).toEqual([open.id]);
    }
  });
});

describe("brief and skill paths (FS-1, FS-2, KM-17, #366)", () => {
  it("resolves brief.md to the scope's brief entry, the same entry as its reference (FS-1, KM-17)", () => {
    const f = setup();
    expect(get(f.codex, "ctxd://notes/brief.md").entries).toEqual([]);
    const brief = f.write({ kind: "brief", title: "Project brief" });
    const byPath = get(f.codex, "ctxd://notes/brief.md").entries;
    expect(byPath).toEqual(get(f.codex, brief.id).entries);
    expect(byPath[0]!.path).toBe("ctxd://notes/brief.md");
  });

  it("serves the assembled brief when the scope has no brief entry (FS-1)", () => {
    const f = setup();
    f.write({ kind: "convention", title: "Use tabs", body: "Indent with tabs." });
    f.write({ kind: "handoff", title: "Parser half done", body: "Next: finish the parser." });
    for (const [max_tokens, size] of [[8000, "normal"], [1000, "micro"]] as const) {
      const assembled = assembleBrief(f.codex, { scope: "notes", size }) as { brief: string };
      expect(assembled.brief).toContain("finish the parser");
      const result = contextGet(f.codex, { ids: ["ctxd://notes/brief.md"], related: false, max_tokens }) as Result;
      expect(result.entries).toEqual([]);
      expect(result.folders).toEqual([{ path: "ctxd://notes/brief.md", abstract: "Assembled brief for notes", overview: assembled.brief, children: [] }]);
    }
  });

  it("serves the assembled brief alongside a stored brief entry, and ctxd read prints both (FS-1, KM-17)", () => {
    const f = setup();
    const stored = f.write({ kind: "brief", title: "Project brief", body: "An old description." });
    f.write({ kind: "handoff", title: "Parser half done", body: "Next: finish the parser." });
    const path = "ctxd://notes/brief.md";
    for (const [max_tokens, size] of [[8000, "normal"], [3000, "micro"]] as const) {
      const assembled = assembleBrief(f.codex, { scope: "notes", size }) as { brief: string };
      expect(assembled.brief).toContain("finish the parser");
      const result = contextGet(f.codex, { ids: [path], related: false, max_tokens }) as Result;
      expect(result.entries).toEqual(get(f.codex, stored.id).entries);
      expect(result.folders).toHaveLength(1);
      expect(result.folders![0]).toMatchObject({ path, abstract: "Assembled brief for notes", overview: assembled.brief });
      expect(result.folders![0]!.children.map((c) => c.ref)).toEqual([`ctxd:notes/${stored.id}`]);
    }
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    printRead(f.db, path);
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain("Title: Project brief");
    expect(out).toContain("finish the parser");
  });

  it("fits the whole brief.md response in max_tokens, leaving out the stored entry before the assembled brief (FS-1, KM-17)", () => {
    const f = setup();
    const path = "ctxd://notes/brief.md";
    const stored = f.write({ kind: "brief", title: "Project brief", body: "word ".repeat(680) });
    f.write({ kind: "handoff", title: "Parser half done", body: `Next: finish the parser. ${"detail ".repeat(150)}` });
    const note = f.write({ kind: "note", title: "Large note", body: "word ".repeat(680) });
    type Sized = Result & { truncated: boolean; hint?: string };
    const sized = (max_tokens: number, ...ids: string[]) => contextGet(f.codex, { ids, related: false, max_tokens }) as Sized;
    const tokens = (r: Sized) => Math.ceil(JSON.stringify(r).length / 4);
    const { brief } = assembleBrief(f.codex, { scope: "notes", size: "micro" }) as { brief: string };

    // Each part fits on its own; together they do not.
    expect(tokens(sized(1000, stored.id))).toBeLessThanOrEqual(1000);
    const reads = () => (f.db.prepare("SELECT reads FROM read_stats WHERE entry_id = ?").get(stored.id) as { reads: number }).reads;
    const before = reads();
    const result = sized(1000, path);
    expect(tokens(result)).toBeLessThanOrEqual(1000);
    expect(result.entries).toEqual([]);
    expect(result.folders![0]!.overview).toBe(brief);
    expect(result.folders![0]!.children.map((c) => c.ref)).toEqual([`ctxd:notes/${stored.id}`]);
    expect(result).toMatchObject({ truncated: true, hint: expect.stringContaining("ref in children") });
    expect(reads()).toBe(before); // a stored entry that was left out was not read

    const whole = sized(3000, path);
    expect(whole.truncated).toBe(false);
    expect(whole.entries.map((e) => e.id)).toEqual([stored.id]);

    // The smallest budget cuts the assembled brief itself, and a batch counts every id.
    const smallest = sized(500, path);
    expect(tokens(smallest)).toBeLessThanOrEqual(500);
    expect(smallest.folders![0]!.overview).toContain("finish the parser");
    for (const ids of [[note.id, path], [path, note.id], [path, path, path]]) {
      const batch = sized(1000, ...ids);
      expect(tokens(batch)).toBeLessThanOrEqual(1000);
      expect(batch.folders![0]!.overview).toContain("finish the parser");
    }
  });

  it("fits a brief batched with large folders, shortening the folders before the brief (FS-1, FS-2)", () => {
    const f = setup();
    f.write({ kind: "brief", title: "Project brief" });
    f.write({ kind: "handoff", title: "Parser half done", body: "Next: finish the parser." });
    for (let i = 10; i < 40; i++) f.write({ kind: "skill", title: `skill-${i}`, body: skillBody(`skill-${i}`) });
    const [brief, skills] = ["ctxd://notes/brief.md", "ctxd://notes/skills/"];
    const sized = (max_tokens: number, ...ids: string[]) => contextGet(f.codex, { ids, related: false, max_tokens }) as Result & { truncated: boolean; hint?: string };
    const full = sized(8000, brief, skills);
    expect(full.truncated).toBe(false);
    expect(full.folders![1]!.children).toHaveLength(30);
    const { brief: micro } = assembleBrief(f.codex, { scope: "notes", size: "micro" }) as { brief: string };
    expect(micro).toContain("finish the parser");
    for (const ids of [[brief, skills], [skills, brief], [skills, brief, skills, "ctxd://notes/", "ctxd://"], [skills]]) {
      const result = sized(500, ...ids);
      expect(JSON.stringify(result).length, ids.join()).toBeLessThanOrEqual(2000);
      expect(result).toMatchObject({ truncated: true, hint: expect.stringContaining("one at a time") });
      if (ids.includes(brief)) expect(result.folders!.find((x) => x.path === brief)!.overview).toBe(micro);
    }
    // What is left of the budget still goes to the listing.
    const listed = sized(500, brief, skills).folders!.find((x) => x.path === skills)!;
    expect(listed.abstract).toBe("30 skills");
    expect(listed.children.length).toBeGreaterThan(0);
  });

  it("leaves out whole briefs when the metadata of many brief paths is over the budget (FS-1)", () => {
    const f = setup();
    const paths = Array.from({ length: 10 }, (_, i) => `sample-app-${i}-${"long-name-".repeat(4)}x`).map((name) => {
      const id = newId();
      f.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(id, name, now());
      f.write({ scope: name, kind: "brief", title: "Project brief", body: "word ".repeat(60) });
      f.write({ scope: name, kind: "handoff", title: "Parser half done", body: "Next: finish the parser." });
      return `ctxd://${name}/brief.md`;
    });
    const result = contextGet(f.human, { ids: paths, related: false, max_tokens: 500 }) as Result;
    const bare = result.folders!.map((x) => x.path);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(2000);
    expect(bare).toEqual(paths.slice(0, bare.length)); // the first ones asked for stay
    expect(bare.length).toBeGreaterThan(0);
    expect(bare.length).toBeLessThan(10);
    expect(result.folders![0]!.overview).toContain("finish the parser");
    expect(result).toMatchObject({ truncated: true, hint: expect.stringContaining("left out") });
  });

  it("lists every stored brief entry when there are several, with the assembled brief (FS-1, KM-17)", () => {
    const f = setup();
    const first = f.write({ kind: "brief", title: "First brief" });
    const second = f.write({ kind: "brief", title: "Second brief" });
    const result = get(f.codex, "ctxd://notes/brief.md");
    expect(result.entries).toEqual([]);
    expect(result.folders).toHaveLength(1);
    expect(result.folders![0]!.children.map((c) => c.ref)).toEqual([first, second].map((b) => `ctxd:notes/${b.id}`));
  });

  it("lists skills and hides another agent's proposed skill (FS-1, FS-2)", () => {
    const f = setup();
    f.write({ kind: "skill", title: "live-skill", body: skillBody("live-skill") });
    const draft = f.write({ kind: "skill", title: "draft-skill", body: skillBody("draft-skill") }, f.codexId);
    expect(draft.status).toBe("proposed");
    const listed = (ctx: RequestContext) => get(ctx, "ctxd://notes/skills/").folders![0]!;
    expect(listed(f.cursor).children.map((c) => c.path)).toEqual(["ctxd://notes/skills/live-skill/SKILL.md"]);
    expect(JSON.stringify(listed(f.cursor))).not.toContain("draft-skill");
    for (const ctx of [f.codex, f.human]) {
      expect(listed(ctx).abstract).toBe("2 skills");
      for (const child of listed(ctx).children) expect(get(ctx, child.path).entries).toHaveLength(1);
    }
    expect(get(f.cursor, "ctxd://notes/skills/draft-skill/SKILL.md").entries).toEqual([]);
  });
});

describe("journal paths (FS-1, FS-2, KM-17, #366)", () => {
  function journal() {
    const f = setup();
    const at = (date: Date, title: string, significance: string) => {
      vi.setSystemTime(date);
      return f.write({ kind: "journal", title, significance });
    };
    const first = at(noon(2026, 10, 17), "Started", "routine");
    const second = at(noon(2026, 10, 18), "Shipped", "milestone");
    const third = at(new Date(2026, 9, 18, 13), "Tidied", "routine");
    at(noon(2027, 1, 2), "New year", "routine");
    return { ...f, first, second, third };
  }

  it("lists the journal folder by year, month and day with counts (FS-2)", () => {
    const f = journal();
    const folder = (path: string) => get(f.codex, path).folders![0]!;
    expect(folder("ctxd://notes/journal/").children.map((c) => c.path)).toEqual(["ctxd://notes/journal/2026/", "ctxd://notes/journal/2027/"]);
    const year = folder("ctxd://notes/journal/2026/");
    expect(year.abstract).toBe("3 entries; milestone: 1, routine: 2");
    expect(year.children.map((c) => c.path)).toEqual(["ctxd://notes/journal/2026/10/"]);
    const [newest, oldest] = year.overview.split("\n");
    expect(newest).toBe("2026-10-18: 2 entries; milestone: 1, routine: 1; top: b");
    expect(oldest).toBe("2026-10-17: 1 entries; routine: 1; top: b");
    expect(folder("ctxd://notes/journal/2026/10/").children.map((c) => c.path)).toEqual(["ctxd://notes/journal/2026/10/17.md", "ctxd://notes/journal/2026/10/18.md"]);
    expect(folder("ctxd://notes/journal/2025/").abstract).toBe("0 entries");
  });

  it("returns a day file's entries in time order, and one entry by #slug (FS-1, KM-17)", () => {
    const f = journal();
    const day = get(f.codex, "ctxd://notes/journal/2026/10/18.md").entries;
    expect(day.map((e) => e.id)).toEqual([f.second.id, f.third.id]);
    expect(get(f.codex, day[0]!.path).entries.map((e) => e.id)).toEqual([f.second.id]);
    expect(get(f.codex, "ctxd://notes/journal/2026/10/19.md").entries).toEqual([]);
  });

  it("ctxd read prints every entry of a day file (FS-1)", () => {
    const f = journal();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    printRead(f.db, "ctxd://notes/journal/2026/10/18.md");
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain("Title: Shipped");
    expect(out).toContain("Title: Tidied");
  });
});

describe("a journal day larger than the tool's token limit (#366)", () => {
  it("ctxd read, ls and tree show every entry of the day (FS-1)", () => {
    const f = setup();
    vi.setSystemTime(noon(2026, 10, 18));
    const titles = Array.from({ length: 60 }, (_, i) => `Event number ${i}.`);
    for (const title of titles) f.write({ kind: "journal", title, significance: "routine", body: `${title} ${"detail ".repeat(130)}` });
    const path = "ctxd://notes/journal/2026/10/18.md";
    const limited = contextGet(f.human, { ids: [path], related: false, max_tokens: 8000 }) as Result & { truncated: boolean };
    expect(limited.truncated).toBe(true);
    expect(limited.entries.length).toBeLessThan(60);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const print of [() => printRead(f.db, path), () => printLs(f.db, path), () => printTree(f.db, path, 2)]) {
      log.mockClear();
      print();
      const headers = log.mock.calls.flat().filter((l) => String(l).startsWith(`${path}#`));
      expect(headers).toHaveLength(60);
    }
    expect(get(f.human, "ctxd://notes/journal/").folders![0]!.children).toEqual([{ path: "ctxd://notes/journal/2026/", summary: "60 entries; routine: 60" }]);
  });
});

describe("lookups read only what they need (#366)", () => {
  /** Runs `fn` and returns every entry row any query handed back. */
  function rowsRead(db: Database.Database, fn: () => unknown): { entry_id: string; body?: string }[] {
    const rows: { entry_id: string; body?: string }[] = [];
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      const stmt = prepare(sql);
      const all = stmt.all.bind(stmt);
      stmt.all = ((...args: unknown[]) => {
        const out = all(...args) as { entry_id?: string }[];
        rows.push(...(out.filter((r) => r.entry_id) as { entry_id: string }[]));
        return out;
      }) as typeof stmt.all;
      return stmt;
    }) as typeof db.prepare);
    fn();
    spy.mockRestore();
    return rows;
  }

  it("an entry, skill or journal day path loads no unrelated entry, and a folder loads no body (FS-1, FS-2)", () => {
    const f = setup();
    const note = f.write({ kind: "note", title: "Wanted" });
    f.write({ kind: "note", title: "Other" });
    const skill = f.write({ kind: "skill", title: "wanted-skill", body: skillBody("wanted-skill") });
    f.write({ kind: "skill", title: "other-skill", body: skillBody("other-skill") });
    vi.setSystemTime(noon(2026, 10, 10));
    f.write({ kind: "journal", title: "Older", significance: "routine" });
    vi.setSystemTime(noon(2026, 10, 18));
    const day = f.write({ kind: "journal", title: "Wanted day", significance: "routine" });
    for (const { id } of [note, skill, day]) {
      const { path } = get(f.codex, id).entries[0]!;
      const file = path.split("#")[0]!;
      expect(rowsRead(f.db, () => get(f.codex, file)).map((r) => r.entry_id), path).toEqual([id]);
    }
    for (const folder of ["skills/", "journal/", "journal/2026/10/"]) {
      const rows = rowsRead(f.db, () => get(f.codex, `ctxd://notes/${folder}`));
      expect(rows, folder).toHaveLength(2);
      expect(rows.map((r) => r.body ?? ""), folder).toEqual(["", ""]);
    }
  });
});

describe("shared slugs (FS-1, KM-17, #366)", () => {
  it("lists every entry that shares a path instead of picking one (FS-1, KM-17)", () => {
    const f = setup();
    const a = f.write({ kind: "note", title: "First" });
    const b = f.write({ kind: "note", title: "Second" });
    f.db.prepare("UPDATE entries SET slug = 'same-abc123' WHERE entry_id IN (?, ?)").run(a.id, b.id);
    const result = get(f.codex, "ctxd://notes/notes/same-abc123.md");
    expect(result.entries).toEqual([]);
    expect(result.folders![0]!.children.map((c) => c.ref)).toEqual([`ctxd:notes/${a.id}`, `ctxd:notes/${b.id}`]);
  });

  it("lists matches of every status, for entries and journal fragments (FS-1, KM-17)", () => {
    const f = setup();
    for (const kind of ["note", "journal"]) {
      const extra = kind === "journal" ? { significance: "routine" } : {};
      const active = f.write({ kind, title: "Active", ...extra });
      const retired = f.write({ kind, title: "Retired", ...extra });
      f.db.prepare("UPDATE entries SET slug = 'same-abc123' WHERE entry_id IN (?, ?)").run(active.id, retired.id);
      f.db.prepare("UPDATE entries SET status = 'superseded' WHERE entry_id = ?").run(retired.id);
      const { path } = get(f.codex, active.id).entries[0]!;
      const { children } = get(f.codex, path).folders![0]!;
      expect(children.map((c) => [c.ref, c.status]), kind).toEqual([[`ctxd:notes/${active.id}`, "active"], [`ctxd:notes/${retired.id}`, "superseded"]]);
    }
  });
});
