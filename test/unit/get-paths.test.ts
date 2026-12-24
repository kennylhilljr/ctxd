import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CtxdError } from "../../src/core/errors.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import type { RequestContext } from "../../src/server/context.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import { contextGet } from "../../src/tools/get.js";
import { printRead } from "../../src/cli/read.js";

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
  return { db, human: ctx(humanId, "human"), codex: ctx(codexId, "openai"), cursor: ctx(cursorId, "other"), codexId, privateId, write };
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
});
