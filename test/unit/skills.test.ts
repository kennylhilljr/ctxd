import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "smol-toml";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { buildCatalog, catalogLine, parseSkill, renderSyncedSkill, skillSummary } from "../../src/skills/skillmd.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { ME_SCOPE_ID } from "../../src/core/kinds.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { clientSkillsDir, runSkillSyncTicket, scheduleSkillSync, syncSkillsForClient } from "../../src/skills/sync.js";
import { ensureImportClient, importSkillsFrom } from "../../src/skills/importSkills.js";
import { configSchema } from "../../src/config/config.js";
import type { RequestContext } from "../../src/server/context.js";
import { contextGet } from "../../src/tools/get.js";
import { contextSearch } from "../../src/tools/search.js";
import { assembleBrief } from "../../src/brief/assemble.js";

const BODY = `---
name: release-checklist
description: >
  How to cut a release of sample-app: version bump, changelog,
  tag and verification. Use when asked to release.
when_to_use: "Before tagging"
allowed-tools:
  - Bash(git tag:*)
  - Bash(npm publish:*)
---
# Release checklist

1. Run the tests.
`;

describe("SKILL.md validation (SPEC v6 4.3)", () => {
  it("parses name, a folded description and keeps other keys", () => {
    const s = parseSkill("release-checklist", BODY);
    expect(s.name).toBe("release-checklist");
    expect(s.description).toBe(
      "How to cut a release of sample-app: version bump, changelog, tag and verification. Use when asked to release.",
    );
    expect(s.keys).toEqual(["name", "description", "when_to_use", "allowed-tools"]);
    expect(s.instructions).toContain("# Release checklist");
    expect(skillSummary(s).length).toBeLessThanOrEqual(200);
  });

  it.each([
    ["Release", BODY, /title must be the skill name/],
    ["release--checklist", BODY, /title must be the skill name/],
    ["other-name", BODY, /must equal the title/],
    ["release-checklist", "# no frontmatter", /must start with/],
    ["release-checklist", "---\nname: release-checklist\n", /not closed/],
    ["release-checklist", "---\nname: release-checklist\n---\nbody", /needs a description/],
    ["release-checklist", `---\nname: release-checklist\ndescription: ${"d".repeat(1025)}\n---\n`, /1 to 1024/],
  ])("rejects title %s", (title, body, err) => {
    expect(() => parseSkill(title, body)).toThrow(err);
  });

  it("accepts quoted values and CRLF line endings", () => {
    const s = parseSkill("a-b", "---\r\nname: 'a-b'\r\ndescription: \"Does a thing\"\r\n---\r\nText\r\n");
    expect(s.description).toBe("Does a thing");
  });
});

describe("catalog and sync (SPEC v6 11.1, 12.2)", () => {
  it("formats catalog lines and respects the budget", () => {
    const line = catalogLine({ name: "x", description: "word ".repeat(60) }, "claude-code@laptop");
    expect(line.startsWith("- x: ")).toBe(true);
    expect(line.endsWith("(claude-code@laptop)")).toBe(true);
    const { text, omitted } = buildCatalog([line, line, line, line, line, line], 600);
    expect(text.length).toBeLessThanOrEqual(600);
    expect(omitted).toBeGreaterThan(0);
  });

  it("strips allowed-tools by default and marks the file as managed", () => {
    const out = renderSyncedSkill(BODY, "ctxd:_me/01JAB");
    expect(out).not.toContain("allowed-tools");
    expect(out).not.toContain("npm publish");
    expect(out).toContain("when_to_use");
    expect(out).toContain("<!-- ctxd:_me/01JAB: managed by ctxd");
    expect(parseSkill("release-checklist", out).name).toBe("release-checklist");
    expect(renderSyncedSkill(BODY, "r", true)).toContain("allowed-tools");
  });
});

describe("SKILL.md edge cases (review findings)", () => {
  it("closes frontmatter only on an exact --- line", () => {
    expect(() => parseSkill("a", "---\nname: a\ndescription: d\n---more\n")).toThrow(/not closed/);
  });

  it("handles block scalar modifiers, plain continuations and comments", () => {
    expect(parseSkill("a", "---\nname: a\ndescription: >+\n  folded\n  text\n---\n").description).toBe("folded text");
    expect(parseSkill("a", "---\nname: a\ndescription: starts here\n  and continues\n---\n").description).toBe(
      "starts here and continues",
    );
    expect(parseSkill("a", "---\nname: a # the name\ndescription: d\n---\n").name).toBe("a");
    expect(parseSkill("a", '---\nname: a\ndescription: "keeps # inside quotes"\n---\n').description).toBe(
      "keeps # inside quotes",
    );
  });

  it.each([
    '---\nname: a\ndescription: d\n"allowed-tools": Bash(rm:*)\n---\nx',
    "---\nname: a\ndescription: d\nallowed-tools : Bash\n---\nx",
    "---\nname: a\nallowed-tools:\n  - Bash\n\n  - Read\ndescription: d\n---\nx",
  ])("strips every form of allowed-tools: %#", (body) => {
    const out = renderSyncedSkill(body, "r");
    expect(out.toLowerCase()).not.toContain("allowed-tools");
    expect(out).not.toMatch(/Bash|Read/);
    expect(parseSkill("a", out).description).toBe("d");
  });
});

/** Native skill sync (SPEC v8 12.2). */

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-skills-")), "ctxd.db");
  return openDatabase(path, { create: true });
}

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
  home: string;
}

function setup(): Fixture {
  const db = freshDb();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, '_me', 'me', 'all', 'any', ?)").run(
    ME_SCOPE_ID,
    now(),
  );
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(
    humanId,
    nodeId,
    newId(),
    now(),
  );
  const home = mkdtempSync(join(tmpdir(), "ctxd-skills-home-"));
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, home };
}

function ctxFor(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId };
}

const SKILL_BODY = (name: string, desc = "How to do it."): string => `---\nname: ${name}\ndescription: ${desc}\n---\nSteps here.`;

function writeSkill(f: Fixture, name: string, body: string = SKILL_BODY(name)): { id: string; ref: string } {
  const result = writeEntry(ctxFor(f, f.humanId), { scope: "_me", kind: "skill", title: name, body, request_id: newId() } as never);
  if ("held" in result) throw new Error("unexpected hold");
  return result;
}

describe("clientSkillsDir", () => {
  it("knows both claude-code's and codex's personal skills folder (W5.5: confirmed from openai/codex source at rust-v0.145.0)", () => {
    expect(clientSkillsDir("claude-code", "/home/x")).toBe("/home/x/.claude/skills");
    expect(clientSkillsDir("codex", "/home/x")).toBe("/home/x/.agents/skills");
  });
});

describe("syncSkillsForClient", () => {
  it("writes a new skill into the client's folder and records it in skill_syncs", () => {
    const f = setup();
    const skill = writeSkill(f, "deploy-runbook");

    const report = syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    expect(report.written).toEqual(["deploy-runbook"]);
    const target = join(f.home, ".claude", "skills", "deploy-runbook", "SKILL.md");
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toContain(skill.ref);

    const row = f.db.prepare("SELECT path FROM skill_syncs WHERE client = 'claude-code' AND skill_entry = ?").get(skill.id) as { path: string };
    expect(row.path).toBe(target);
  });

  it("writes into codex's folder too (W5.5: ~/.agents/skills, confirmed from source)", () => {
    const f = setup();
    const skill = writeSkill(f, "deploy-runbook");

    const report = syncSkillsForClient(f.db, "codex", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    expect(report.written).toEqual(["deploy-runbook"]);
    const target = join(f.home, ".agents", "skills", "deploy-runbook", "SKILL.md");
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toContain(skill.ref);
  });

  it("strips allowed-tools unless keep_allowed_tools is set", () => {
    const f = setup();
    writeSkill(f, "with-tools", "---\nname: with-tools\ndescription: d.\nallowed-tools: Bash\n---\nBody.");
    syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    const target = join(f.home, ".claude", "skills", "with-tools", "SKILL.md");
    expect(readFileSync(target, "utf8")).not.toContain("allowed-tools");
  });

  it("is a no-op on a second run with nothing changed", () => {
    const f = setup();
    writeSkill(f, "deploy-runbook");
    syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    const report = syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    expect(report.written).toEqual([]);
    expect(report.skipped).toEqual([]);
  });

  it("never overwrites a folder it did not write (a stranger)", () => {
    const f = setup();
    writeSkill(f, "deploy-runbook");
    const target = join(f.home, ".claude", "skills", "deploy-runbook", "SKILL.md");
    mkdirSync(join(f.home, ".claude", "skills", "deploy-runbook"), { recursive: true });
    writeFileSync(target, "not ctxd's file");

    const report = syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    expect(report.written).toEqual([]);
    expect(report.skipped[0]?.reason).toContain("was not written by ctxd");
    expect(readFileSync(target, "utf8")).toBe("not ctxd's file");
  });

  it("skips a file that was edited locally since the last sync", () => {
    const f = setup();
    writeSkill(f, "deploy-runbook");
    syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    const target = join(f.home, ".claude", "skills", "deploy-runbook", "SKILL.md");
    writeFileSync(target, "locally edited content");

    const report = syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    expect(report.written).toEqual([]);
    expect(report.skipped[0]?.reason).toContain("edited locally");
    expect(readFileSync(target, "utf8")).toBe("locally edited content");
  });

  it("removes a synced file for a skill that is no longer active, and its folder if now empty", () => {
    const f = setup();
    const skill = writeSkill(f, "deploy-runbook");
    syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    const target = join(f.home, ".claude", "skills", "deploy-runbook", "SKILL.md");
    expect(existsSync(target)).toBe(true);

    f.db.prepare("UPDATE entries SET status = 'archived' WHERE entry_id = ?").run(skill.id);
    const report = syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    expect(report.removed).toEqual([target]);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(f.home, ".claude", "skills", "deploy-runbook"))).toBe(false);
    expect(f.db.prepare("SELECT 1 FROM skill_syncs WHERE skill_entry = ?").get(skill.id)).toBeUndefined();
  });

  it("syncs only the earliest of two same-named skills in the same scope (SPEC 4.3 name clash)", () => {
    const f = setup();
    const first = writeSkill(f, "deploy-runbook", SKILL_BODY("deploy-runbook", "First version."));
    writeSkill(f, "deploy-runbook", SKILL_BODY("deploy-runbook", "Second, clashing version."));

    const report = syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    expect(report.written).toEqual(["deploy-runbook"]);
    const row = f.db.prepare("SELECT skill_entry FROM skill_syncs WHERE client = 'claude-code'").get() as { skill_entry: string };
    expect(row.skill_entry).toBe(first.id);
  });

});

/** A config.toml with [skills] and the skills.native_sync flag set, for runSkillSyncTicket. */
function writeConfig(dir: string, nativeSync: boolean, syncClients: string[] = ["claude-code"]): string {
  const path = join(dir, "ctxd.toml");
  const config = configSchema.parse({
    node: { name: "air", role: "home" },
    skills: { sync_clients: syncClients, include_scopes: ["_me"] },
    features: { "skills.native_sync": nativeSync },
  });
  writeFileSync(path, stringify(config));
  return path;
}

describe("scheduleSkillSync and runSkillSyncTicket (W5.4: automatic skill sync)", () => {
  it("scheduleSkillSync writes a skill-sync ticket and spawns the detached worker", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-skill-sync-data-"));
    const spawned: { ticketPath: string; dataDir: string; configPath: string }[] = [];
    await scheduleSkillSync(dataDir, "/some/config.toml", (ticketPath, d, c) => spawned.push({ ticketPath, dataDir: d, configPath: c }));

    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.dataDir).toBe(dataDir);
    expect(spawned[0]!.configPath).toBe("/some/config.toml");
    const files = readdirSync(join(dataDir, "sessions"));
    expect(files.some((f) => f.startsWith("skill-sync.") && f.endsWith(".ticket.json"))).toBe(true);
    expect(JSON.parse(readFileSync(spawned[0]!.ticketPath, "utf8"))).toMatchObject({ kind: "skill-sync" });
  });

  it("runSkillSyncTicket writes the configured client's skill folder when skills.native_sync is on", () => {
    const f = setup();
    const skill = writeSkill(f, "deploy-runbook");
    const configDir = mkdtempSync(join(tmpdir(), "ctxd-skill-sync-config-"));
    const configPath = writeConfig(configDir, true);

    runSkillSyncTicket(f.db, configPath, f.home);

    const target = join(f.home, ".claude", "skills", "deploy-runbook", "SKILL.md");
    expect(existsSync(target)).toBe(true);
    const row = f.db.prepare("SELECT 1 FROM skill_syncs WHERE skill_entry = ?").get(skill.id);
    expect(row).toBeDefined();
  });

  it("runSkillSyncTicket does nothing when skills.native_sync is off", () => {
    const f = setup();
    writeSkill(f, "deploy-runbook");
    const configDir = mkdtempSync(join(tmpdir(), "ctxd-skill-sync-config-"));
    const configPath = writeConfig(configDir, false);

    runSkillSyncTicket(f.db, configPath, f.home);

    expect(existsSync(join(f.home, ".claude", "skills", "deploy-runbook", "SKILL.md"))).toBe(false);
  });
});

describe("ensureImportClient", () => {
  it("is idempotent", () => {
    const f = setup();
    const a = ensureImportClient(f.db, f.nodeId);
    const b = ensureImportClient(f.db, f.nodeId);
    expect(a).toBe(b);
  });
});

describe("importSkillsFrom", () => {
  function writeClientSkillFile(f: Fixture, name: string, body: string = SKILL_BODY(name)): void {
    const dir = join(f.home, ".claude", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), body, "utf8");
  }

  it("creates a proposed skill entry for each file found", () => {
    const f = setup();
    writeClientSkillFile(f, "deploy-runbook");
    const ctx = { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: ensureImportClient(f.db, f.nodeId) };

    const result = importSkillsFrom(ctx, "claude-code", "_me", false, f.home);
    expect(result.imported).toHaveLength(1);
    expect(result.imported[0]?.name).toBe("deploy-runbook");
    const row = f.db.prepare("SELECT status FROM entries WHERE skill_name = 'deploy-runbook'").get() as { status: string };
    expect(row.status).toBe("proposed");
  });

  it("skips a file whose frontmatter is invalid, without aborting the rest", () => {
    const f = setup();
    writeClientSkillFile(f, "broken", "not valid SKILL.md");
    writeClientSkillFile(f, "fine");
    const ctx = { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: ensureImportClient(f.db, f.nodeId) };

    const result = importSkillsFrom(ctx, "claude-code", "_me", false, f.home);
    expect(result.imported.map((i) => i.name)).toEqual(["fine"]);
    expect(result.skipped.map((s) => s.name)).toEqual(["broken"]);
  });

  it("dry run reports without writing anything", () => {
    const f = setup();
    writeClientSkillFile(f, "deploy-runbook");
    const ctx = { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: ensureImportClient(f.db, f.nodeId) };

    const result = importSkillsFrom(ctx, "claude-code", "_me", true, f.home);
    expect(result.imported.map((i) => i.name)).toEqual(["deploy-runbook"]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE kind = 'skill'").get()).toEqual({ n: 0 });
  });

  it("skips a file ctxd itself wrote via sync, rather than re-importing its own output (regression: caught in live verification)", () => {
    const f = setup();
    writeSkill(f, "deploy-runbook");
    syncSkillsForClient(f.db, "claude-code", [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, f.home);
    writeClientSkillFile(f, "other-skill");
    const ctx = { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: ensureImportClient(f.db, f.nodeId) };

    const result = importSkillsFrom(ctx, "claude-code", "_me", false, f.home);
    expect(result.imported.map((i) => i.name)).toEqual(["other-skill"]);
    expect(result.skipped[0]).toEqual({ name: "deploy-runbook", reason: expect.stringContaining("already managed by ctxd") });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE kind = 'skill' AND skill_name = 'deploy-runbook'").get()).toEqual({ n: 1 });
  });

  it("imports from codex's folder too (W5.5: ~/.agents/skills)", () => {
    const f = setup();
    const dir = join(f.home, ".agents", "skills", "deploy-runbook");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), SKILL_BODY("deploy-runbook"), "utf8");
    const ctx = { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: ensureImportClient(f.db, f.nodeId) };

    const result = importSkillsFrom(ctx, "codex", "_me", false, f.home);
    expect(result.imported.map((i) => i.name)).toEqual(["deploy-runbook"]);
  });
});

describe("skill visibility by persona and status", () => {
  interface VisFixture extends Fixture {
    sampleAppId: string;
    notesId: string;
    codexId: string;
    cursorId: string;
  }

  function visSetup(): VisFixture {
    const f = setup();
    const { db } = f;
    const sampleAppId = newId();
    db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(sampleAppId, now());
    const notesId = newId();
    db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesId, now());
    const profileId = newId();
    db.prepare("INSERT INTO scopes (scope_id, name, kind, owner, created_at) VALUES (?, '_me.pool-dev', 'profile', 'pool-dev', ?)").run(
      profileId,
      now(),
    );
    db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
    db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-notes', 'pool-notes', ?)").run(now());
    db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(sampleAppId);
    db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-notes', ?, 'write')").run(notesId);

    const addAgent = (name: string, pools: string[]): string => {
      const id = newId();
      db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, 'openai', ?, ?, ?)").run(
        id,
        name,
        f.nodeId,
        newId(),
        now(),
      );
      for (const pool of pools) db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES (?, ?)").run(pool, `client:${id}`);
      return id;
    };
    const codexId = addAgent("codex@laptop", ["pool-dev", "pool-notes"]);
    const cursorId = addAgent("cursor@laptop", ["pool-dev"]);
    return { ...f, sampleAppId, notesId, codexId, cursorId };
  }

  function reqCtx(f: VisFixture, clientId: string, clientName: string, assumedPools: string[]): RequestContext {
    return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId, clientName, vendor: "openai", assumedPools };
  }

  const getEntries = (ctx: RequestContext, ids: string[]): unknown[] =>
    (contextGet(ctx, { ids, related: false, max_tokens: 3000 }) as { entries: unknown[] }).entries;

  const briefText = (ctx: RequestContext, scope: string): string =>
    (assembleBrief(ctx, { scope, size: "normal" }) as { brief: string }).brief;

  const searchTitles = async (ctx: RequestContext, scope: string, query: string): Promise<string[]> => {
    const out = (await contextSearch(ctx, { scope, query, limit: 20, max_tokens: 4000, include_proposed: true })) as {
      results: { title: string }[];
    };
    return out.results.map((r) => r.title);
  };

  // SK-AC-2
  it("shows a pool profile's skill only to sessions in that persona (SK-AC-2)", async () => {
    const f = visSetup();
    const written = writeEntry(ctxFor(f, f.humanId), {
      scope: "_me.pool-dev",
      kind: "skill",
      title: "profile-skill",
      body: SKILL_BODY("profile-skill", "How to rotate the sample-app widgets."),
      request_id: newId(),
    } as never);
    if ("held" in written) throw new Error("unexpected hold");
    expect(f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(written.id)).toEqual({ status: "active" });

    const inPersona = reqCtx(f, f.codexId, "codex@laptop", ["pool-dev"]);
    expect(getEntries(inPersona, ["skill:profile-skill"])).toHaveLength(1);
    expect(briefText(inPersona, "sample-app")).toContain("profile-skill");

    const otherPersona = reqCtx(f, f.codexId, "codex@laptop", ["pool-notes"]);
    expect(getEntries(otherPersona, ["skill:profile-skill"])).toEqual([]);
    expect(briefText(otherPersona, "notes")).not.toContain("profile-skill");
    expect(await searchTitles(otherPersona, "_me.pool-dev", "widgets")).toEqual([]);
  });

  // SK-AC-3: search, lookup, the skill path, the normal brief catalog and sync. The remaining read
  // paths (id, ref, folder listings, related, full brief) are covered by the next test.
  it("hides a proposed agent-written skill from other agents in search, lookup, the skill path, the brief catalog and sync (SK-AC-3)", async () => {
    const f = visSetup();
    const author = reqCtx(f, f.codexId, "codex@laptop", ["pool-dev"]);
    const authorWrite: WriteContext = { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: f.codexId, assumedPools: ["pool-dev"] };
    const written = writeEntry(authorWrite, {
      scope: "sample-app",
      kind: "skill",
      title: "draft-skill",
      body: SKILL_BODY("draft-skill", "How to polish the sample-app gadgets."),
      request_id: newId(),
    } as never);
    if ("held" in written) throw new Error("unexpected hold");
    expect(written.status).toBe("proposed");
    expect(f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(written.id)).toEqual({ status: "proposed" });

    const other = reqCtx(f, f.cursorId, "cursor@laptop", ["pool-dev"]);
    expect(await searchTitles(other, "sample-app", "gadgets")).not.toContain("draft-skill");
    expect(getEntries(other, ["skill:draft-skill"])).toEqual([]);
    expect(getEntries(other, ["ctxd://sample-app/skills/draft-skill/SKILL.md"])).toEqual([]);
    expect(briefText(other, "sample-app")).not.toContain("draft-skill");
    const sync = syncSkillsForClient(f.db, "claude-code", [f.sampleAppId], new Map([[f.sampleAppId, "sample-app"]]), false, f.home);
    expect(sync.written).not.toContain("draft-skill");

    expect(await searchTitles(author, "sample-app", "gadgets")).toContain("draft-skill");
    // Control: the same path form resolves an active skill for this agent, so the empty result above
    // comes from the proposed status, not from a malformed path.
    const live = writeEntry(ctxFor(f, f.humanId), {
      scope: "sample-app",
      kind: "skill",
      title: "live-skill",
      body: SKILL_BODY("live-skill"),
      request_id: newId(),
    } as never);
    if ("held" in live) throw new Error("unexpected hold");
    expect(getEntries(other, ["ctxd://sample-app/skills/live-skill/SKILL.md"])).toHaveLength(1);
  });

  it("hides another agent's proposed skill from context_get by id or ref, folder listings, related entries, supersession and the full brief (SK-AC-3)", () => {
    const f = visSetup();
    const author = reqCtx(f, f.codexId, "codex@laptop", ["pool-dev"]);
    const other = reqCtx(f, f.cursorId, "cursor@laptop", ["pool-dev"]);
    const human: RequestContext = { ...reqCtx(f, f.humanId, "human", []), vendor: "human" };
    const authorWrite: WriteContext = { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: f.codexId, assumedPools: ["pool-dev"] };

    const draft = writeEntry(authorWrite, {
      scope: "sample-app",
      kind: "skill",
      title: "draft-skill",
      body: SKILL_BODY("draft-skill", "How to polish the sample-app gadgets."),
      request_id: newId(),
    } as never);
    if ("held" in draft) throw new Error("unexpected hold");
    expect(draft.status).toBe("proposed");
    // Control: an unrelated proposed entry from the same author stays visible by id (only skills are hidden).
    const proposedDecision = writeEntry(authorWrite, {
      scope: "sample-app",
      kind: "decision",
      title: "Use gadget polish v2",
      body: "Agreed.",
      request_id: newId(),
    } as never);
    if ("held" in proposedDecision) throw new Error("unexpected hold");
    expect(proposedDecision.status).toBe("proposed");
    const live = writeEntry(ctxFor(f, f.humanId), {
      scope: "sample-app",
      kind: "skill",
      title: "live-skill",
      body: SKILL_BODY("live-skill"),
      request_id: newId(),
    } as never);
    if ("held" in live) throw new Error("unexpected hold");
    const pointer = writeEntry(ctxFor(f, f.humanId), {
      scope: "sample-app",
      kind: "decision",
      title: "Gadget polish pointer",
      body: "See the skills.",
      links: [
        { type: "relates_to", ref: draft.ref },
        { type: "relates_to", ref: live.ref },
      ],
      request_id: newId(),
    } as never);
    if ("held" in pointer) throw new Error("unexpected hold");

    const reads = (id: string): number =>
      ((f.db.prepare("SELECT reads FROM read_stats WHERE entry_id = ?").get(id) as { reads: number } | undefined)?.reads ?? 0);
    const briefed = (id: string): number =>
      ((f.db.prepare("SELECT briefed FROM read_stats WHERE entry_id = ?").get(id) as { briefed: number } | undefined)?.briefed ?? 0);

    // By raw id and by formatted ref: nothing for another agent, and no read is counted.
    expect(getEntries(other, [draft.id])).toEqual([]);
    expect(getEntries(other, [draft.ref])).toEqual([]);
    expect(reads(draft.id)).toBe(0);
    expect(getEntries(other, [live.id, proposedDecision.id])).toHaveLength(2);
    // The author and a human still read it directly.
    expect(getEntries(author, [draft.ref])).toHaveLength(1);
    expect(getEntries(human, [draft.id])).toHaveLength(1);

    // Scope listing: the hidden skill does not count toward the skill folder.
    type Folder = { overview: string; children: { summary: string }[] };
    const scopeListing = (ctx: RequestContext): Folder =>
      (contextGet(ctx, { ids: ["ctxd://sample-app/"], related: false, max_tokens: 3000 }) as { folders: Folder[] }).folders[0]!;
    expect(scopeListing(other).overview).toContain("skill: 1");
    expect(scopeListing(author).overview).toContain("skill: 2");
    expect(scopeListing(human).overview).toContain("skill: 2");

    // Related entries: the hidden skill is left out entirely (not even as a restricted stub).
    const relatedRefs = (ctx: RequestContext): string[] => {
      const out = contextGet(ctx, { ids: [pointer.id], related: true, max_tokens: 3000 }) as { entries: { related?: { ref: string }[] }[] };
      return (out.entries[0]!.related ?? []).map((r) => r.ref);
    };
    expect(relatedRefs(other)).toEqual([live.ref]);
    expect(relatedRefs(author).sort()).toEqual([draft.ref, live.ref].sort());

    // Full brief catalog: active skills only (SK-6), for every caller; briefed is never bumped for the draft.
    const fullBrief = (ctx: RequestContext): string => (assembleBrief(ctx, { scope: "sample-app", size: "full" }) as { brief: string }).brief;
    for (const ctx of [other, author, human]) {
      const text = fullBrief(ctx);
      expect(text).toContain("live-skill");
      expect(text).not.toContain("draft-skill");
    }
    expect(briefed(draft.id)).toBe(0);

    // Supersession chain: a proposed skill that supersedes an active one is not named to another agent.
    const v2 = writeEntry(authorWrite, {
      scope: "sample-app",
      kind: "skill",
      title: "live-skill",
      body: SKILL_BODY("live-skill", "Version two."),
      supersedes: live.ref,
      request_id: newId(),
    } as never);
    if ("held" in v2) throw new Error("unexpected hold");
    expect(v2.status).toBe("proposed");
    const supersededBy = (ctx: RequestContext): unknown => (getEntries(ctx, [live.id])[0] as { superseded_by?: unknown }).superseded_by;
    expect(supersededBy(other)).toBeUndefined();
    expect(supersededBy(author)).toBe(v2.ref);
    expect(supersededBy(human)).toBe(v2.ref);

    // Denied scope control: an agent without access to the scope sees nothing, active or proposed.
    const outsider = reqCtx(f, f.codexId, "codex@laptop", ["pool-notes"]);
    expect(getEntries(outsider, [live.id, draft.id])).toEqual([]);
  });
});
