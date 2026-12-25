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

/** Folder .abstract and .overview paths and complete listings (FS-4, FS-2; LLD data model 4.2). */

const dirs: string[] = [];
const dbs: Database.Database[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const now = () => new Date().toISOString();
/** Noon local time, so the local calendar date is the same in every time zone. */
const noon = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12);

function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(noon(2026, 9, 30));
  const dir = mkdtempSync(join(tmpdir(), "ctxd-get-summaries-"));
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
  const scope = (name: string, description = ""): void => {
    db.prepare("INSERT INTO scopes (scope_id, name, description, created_at) VALUES (?, ?, ?, ?)").run(newId(), name, description, now());
  };
  scope("notes");
  scope("sample-app", "An invented sample application");
  scope("private-a", "Secret description");
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  for (const id of [codexId, cursorId]) db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${id}`);
  for (const name of ["notes", "sample-app"]) {
    db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) SELECT 'pool-dev', scope_id, 'write' FROM scopes WHERE name = ?").run(name);
  }
  const clock = new HlcClock(nodeId);
  const ctx = (clientId: string, vendor: RequestContext["vendor"]): RequestContext => ({
    db, clock, nodeId, clientId, clientName: vendor, vendor, assumedPools: vendor === "human" ? [] : ["pool-dev"],
  });
  const write = (input: Record<string, unknown>, clientId = humanId): string => {
    vi.advanceTimersByTime(1000);
    return (writeEntry({ db, clock, nodeId, clientId, assumedPools: clientId === humanId ? undefined : ["pool-dev"] }, { scope: "notes", request_id: newId(), body: "b", ...input } as never) as { id: string }).id;
  };
  const setStatus = (id: string, status: string): void => {
    db.prepare("UPDATE entries SET status = ? WHERE entry_id = ?").run(status, id);
  };
  return { db, human: ctx(humanId, "human"), codex: ctx(codexId, "openai"), cursor: ctx(cursorId, "other"), codexId, write, setStatus };
}

interface Folder {
  path: string;
  abstract: string;
  overview: string;
  children: { path: string; summary: string; status?: string }[];
}
const get = (ctx: RequestContext, path: string, maxTokens = 8000): Folder =>
  (contextGet(ctx, { ids: [path], related: false, max_tokens: maxTokens }) as { folders: Folder[] }).folders[0]!;

const skillBody = (name: string) => `---\nname: ${name}\ndescription: How to ${name}.\n---\nSecret steps.`;

/** `.abstract` and `.overview` of a folder path, checked against the folder's own listing. */
function summaries(ctx: RequestContext, folder: string): { abstract: string; overview: string } {
  const abstract = get(ctx, `${folder}.abstract`);
  const overview = get(ctx, `${folder}.overview`);
  expect(abstract).toEqual({ path: `${folder}.abstract`, abstract: abstract.abstract, overview: "", children: [] });
  expect(overview).toEqual({ path: `${folder}.overview`, abstract: abstract.abstract, overview: overview.overview, children: [] });
  return { abstract: abstract.abstract, overview: overview.overview };
}

describe("folder .abstract and .overview paths (FS-4, FS-2)", () => {
  it("serves a kind folder's summaries, with the newest entry in the abstract (FS-4)", () => {
    const f = setup();
    f.write({ kind: "decision", title: "Older", summary: "older choice" });
    f.write({ kind: "decision", title: "Newer", summary: "newer choice" });
    const result = summaries(f.human, "ctxd://notes/decisions/");
    expect(result.abstract).toBe("2 entries; newest: newer choice");
    expect(result.overview.split("\n").sort()).toEqual(["newer choice", "older choice"]);
    expect(get(f.human, "ctxd://notes/decisions/").abstract).toBe(result.abstract);
    expect(summaries(f.human, "ctxd://notes/tasks/")).toEqual({ abstract: "0 entries", overview: "" });
  });

  it("describes a scope by its description or brief, and puts the brief body in the overview (FS-4)", () => {
    const f = setup();
    f.write({ kind: "brief", title: "Brief", summary: "what notes holds", body: "The pinned overview." });
    f.write({ kind: "decision", title: "D" });
    const notes = summaries(f.human, "ctxd://notes/");
    expect(notes.abstract).toBe("what notes holds");
    expect(notes.overview).toBe("The pinned overview.\n\nbrief: 1\ndecision: 1");
    expect(get(f.human, "ctxd://notes/").overview).toBe(notes.overview);
    expect(summaries(f.human, "ctxd://sample-app/").abstract).toBe("An invented sample application");
    f.write({ scope: "private-a", kind: "note", title: "N" });
    f.db.prepare("UPDATE scopes SET description = '' WHERE name = 'private-a'").run();
    expect(summaries(f.human, "ctxd://private-a/").abstract).toBe("private-a: 1 entries; note: 1");
  });

  it("says an empty scope is empty, even when it holds only a hidden proposed skill (FS-4)", () => {
    const f = setup();
    expect(summaries(f.cursor, "ctxd://notes/").abstract).toBe("notes: 0 entries");
    f.write({ kind: "skill", title: "hidden-draft", body: skillBody("hidden-draft") }, f.codexId);
    expect(summaries(f.cursor, "ctxd://notes/").abstract).toBe("notes: 0 entries");
  });

  it("serves the skills folder's summaries, matching its listing (FS-4)", () => {
    const f = setup();
    expect(summaries(f.human, "ctxd://notes/skills/")).toEqual({ abstract: "0 skills", overview: "" });
    f.write({ kind: "skill", title: "live-skill", summary: "does live things", body: skillBody("live-skill") });
    f.write({ kind: "skill", title: "hidden-draft", summary: "drafted", body: skillBody("hidden-draft") }, f.codexId);
    expect(summaries(f.cursor, "ctxd://notes/skills/")).toEqual({ abstract: "1 skills", overview: "live-skill: does live things" });
    expect(summaries(f.codex, "ctxd://notes/skills/")).toEqual({
      abstract: "2 skills",
      overview: "hidden-draft: drafted (proposed)\nlive-skill: does live things",
    });
    expect(get(f.codex, "ctxd://notes/skills/").abstract).toBe("2 skills");
  });

  it("keeps the counts when a long brief body is clipped (FS-4)", () => {
    const f = setup();
    f.write({ kind: "brief", title: "Brief", summary: "s".repeat(150), body: "word ".repeat(1500) });
    const { overview } = summaries(f.human, "ctxd://notes/");
    expect(overview.length).toBeLessThanOrEqual(4000);
    expect(overview.endsWith("…\n\nbrief: 1")).toBe(true);
  });

  it("serves the root's summaries with one line per readable scope (FS-4)", () => {
    const f = setup();
    const result = summaries(f.codex, "ctxd://");
    expect(result.abstract).toBe("2 readable scopes");
    expect(result.overview.split("\n").sort()).toEqual(["notes: 0 entries", "sample-app: An invented sample application"]);
  });

  it("serves a skill folder's description and frontmatter (FS-4)", () => {
    const f = setup();
    f.write({ kind: "skill", title: "live-skill", body: skillBody("live-skill") });
    expect(summaries(f.human, "ctxd://notes/skills/live-skill/")).toEqual({
      abstract: "How to live-skill.",
      overview: "name: live-skill\ndescription: How to live-skill.",
    });
    expect(() => get(f.human, "ctxd://notes/skills/no-such-skill/.abstract")).toThrow();
  });

  it("serves journal folder summaries at every level (FS-4)", () => {
    const f = setup();
    f.write({ kind: "journal", significance: "milestone", title: "Shipped", summary: "shipped it" });
    for (const folder of ["journal/", "journal/2026/", "journal/2026/09/"]) {
      const result = summaries(f.human, `ctxd://notes/${folder}`);
      expect(result.abstract).toBe("1 entries; milestone: 1");
      expect(result.overview).toBe("2026-09-30: 1 entries; milestone: 1; top: shipped it");
    }
  });
});

describe("complete listings (FS-4)", () => {
  it("lists flagged and proposed entries with a status label, and leaves retired ones out (FS-4)", () => {
    const f = setup();
    f.write({ kind: "decision", title: "Live", summary: "live" });
    f.setStatus(f.write({ kind: "decision", title: "Gone", summary: "gone" }), "superseded");
    f.setStatus(f.write({ kind: "decision", title: "Draft", summary: "draft" }), "proposed");
    f.setStatus(f.write({ kind: "decision", title: "Doubt", summary: "doubtful" }), "flagged");
    const folder = get(f.human, "ctxd://notes/decisions/");
    expect(folder.children.map((c) => c.summary).sort()).toEqual(["doubtful (flagged)", "draft (proposed)", "live"]);
    expect(folder.children.find((c) => c.summary.startsWith("doubtful"))!.status).toBe("flagged");
    expect(folder.abstract).toBe("3 entries; newest: doubtful (flagged)");
    expect(folder.overview).toContain("doubtful (flagged)");
    expect(get(f.human, "ctxd://notes/").overview).toBe("decision: 3");
  });

  it("lists every entry of a kind folder, while the overview keeps 15 lines (FS-4)", () => {
    const f = setup();
    for (let i = 0; i < 18; i++) f.write({ kind: "note", title: `Note ${i}` });
    const folder = get(f.human, "ctxd://notes/notes/");
    expect(folder.children).toHaveLength(18);
    expect(folder.overview.split("\n")).toHaveLength(15);
  });
});

describe("summaries never count or name what the caller cannot read (FS-4)", () => {
  it("leaves another agent's proposed skill out of every summary (FS-4)", () => {
    const f = setup();
    f.write({ kind: "skill", title: "live-skill", body: skillBody("live-skill") });
    f.write({ kind: "skill", title: "hidden-draft", body: skillBody("hidden-draft") }, f.codexId);
    const all = (ctx: RequestContext) => JSON.stringify(["ctxd://notes/", "ctxd://"].map((p) => [get(ctx, p), summaries(ctx, p)]));
    expect(all(f.cursor)).not.toContain("hidden-draft");
    expect(summaries(f.cursor, "ctxd://notes/").overview).toBe("skill: 1");
    expect(summaries(f.cursor, "ctxd://notes/").abstract).toBe("notes: 1 entries; skill: 1");
    expect(summaries(f.codex, "ctxd://notes/").overview).toBe("skill: 2");
    expect(() => get(f.cursor, "ctxd://notes/skills/hidden-draft/.overview")).toThrow(CtxdError);
    expect(summaries(f.codex, "ctxd://notes/skills/hidden-draft/").abstract).toBe("How to hidden-draft. (proposed)");
  });

  it("answers an unreadable scope's summaries like a nonexistent one, and omits it from the root (FS-4)", () => {
    const f = setup();
    f.write({ scope: "private-a", kind: "brief", title: "Hidden brief", summary: "hidden summary", body: "hidden body" });
    f.write({ scope: "private-a", kind: "decision", title: "Hidden decision" });
    const root = JSON.stringify([get(f.codex, "ctxd://"), summaries(f.codex, "ctxd://")]);
    for (const secret of ["private-a", "hidden", "Secret"]) expect(root).not.toContain(secret);
    for (const form of [".abstract", ".overview", "decisions/.abstract", "journal/.overview", "skills/.abstract", "skills/.overview", "skills/x/.abstract"]) {
      const answer = (scope: string) => {
        try {
          return get(f.codex, `ctxd://${scope}/${form}`);
        } catch (err) {
          return (err as CtxdError).toJSON();
        }
      };
      expect(answer("private-a"), form).toEqual(answer("no-such-scope"));
    }
  });
});
