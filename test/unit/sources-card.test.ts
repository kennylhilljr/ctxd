import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";
import { stringify } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { configSchema } from "../../src/config/config.js";
import { FLAG_REGISTRY, resolveFlags } from "../../src/config/flags.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import "../../src/hooks/handlers.js"; // registers HOOK_HANDLERS for dispatchWithDb
import { dispatchWithDb } from "../../src/cli/hook.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";
import { readStateFile } from "../../src/hooks/stateFile.js";
import {
  MAX_RECORDED_REFS,
  formatSourcesCard,
  recordSources,
  refsInToolResponse,
  refsSince,
  sourcesFilePath,
  type RecordedRef,
  type SourcesState,
} from "../../src/hooks/sourcesCard.js";
import { runSourcesCardCommand } from "../../src/cli/sources-card.js";

/** Sources-used card (HK-20, LLD: Hooks v6 9.11): per-turn reference recording behind `hooks.sources_card`, and `ctxd sources-card`. */

const ULID_A = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const ULID_B = "01JBBBBBBBBBBBBBBBBBBBBBBB";

function rec(at: number, ref: string, kind: string): RecordedRef {
  return { at, ref, kind };
}

interface Fixture {
  db: Database.Database;
  nodeId: string;
  clientId: string;
  dataDir: string;
}

function setup(): Fixture {
  const dataDir = mkdtempSync(join(tmpdir(), "ctxd-sources-"));
  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  const at = new Date().toISOString();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  const scopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(scopeId, at);
  const clientId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'claude-code', 'anthropic', ?, ?, ?)").run(clientId, nodeId, newId(), at);
  db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(
    clientId,
    scopeId,
    new Date(Date.now() + 86_400_000).toISOString(),
  );
  return { db, nodeId, clientId, dataDir };
}

function write(f: Fixture, kind: string, title: string, body: string): string {
  const ctx: WriteContext = { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.clientId };
  const result = writeEntry(ctx, { scope: "notes", kind, title, body, request_id: newId() } as never) as { ref: string };
  return result.ref;
}

/** An agent's new entry starts proposed, and R7 shows only active entries: approve it directly. */
function activate(f: Fixture, ref: string): string {
  f.db.prepare("UPDATE entries SET status = 'active' WHERE entry_id = ?").run(ref.slice(ref.lastIndexOf("/") + 1));
  return ref;
}

function flagsWithCard(on: boolean, extra: Record<string, boolean> = {}): Map<string, boolean> {
  const flags = resolveFlags(undefined, {});
  flags.set("hooks.sources_card", on);
  for (const [name, value] of Object.entries(extra)) flags.set(name, value);
  return flags;
}

function dispatch(
  f: Fixture,
  event: "session-start" | "post-tool-use" | "user-prompt-submit",
  input: Record<string, unknown>,
  cardOn: boolean,
  extraFlags: Record<string, boolean> = {},
) {
  return dispatchWithDb(
    f.db,
    event,
    CLAUDE_CODE_ADAPTER,
    "claude-code",
    undefined,
    "/scratch/sample-app",
    { session_id: "s1", cwd: "/scratch/sample-app", ...input },
    { "/scratch/sample-app": "notes" },
    f.dataDir,
    undefined,
    flagsWithCard(cardOn, extraFlags),
  );
}

function sources(f: Fixture): SourcesState | undefined {
  return readStateFile<SourcesState>(sourcesFilePath(f.dataDir, "claude-code:s1")!);
}

describe("hooks.sources_card flag", () => {
  it("is registered once, under hooks, and ships off", () => {
    const defs = FLAG_REGISTRY.filter((d) => d.name === "hooks.sources_card");
    expect(defs).toHaveLength(1);
    expect(defs[0]!.default).toBe(false);
    expect(defs[0]!.parent).toBe("hooks");
    expect(resolveFlags(undefined, {}).get("hooks.sources_card")).toBe(false);
  });
});

describe("formatSourcesCard", () => {
  it("prints the distinct entry count, then each kind by count", () => {
    const refs = [
      rec(1, "ctxd:notes/A1", "decision"),
      rec(1, "ctxd:notes/A2", "decision"),
      rec(1, "ctxd:notes/A3", "handoff"),
      rec(1, "ctxd:notes/A4", "status"),
      rec(1, "ctxd:notes/A5", "entry"),
    ];
    expect(formatSourcesCard(refs)).toBe("ctxd · 5 entries · 2 decisions · 1 handoff · 1 status");
  });

  it("is empty when nothing was recorded", () => {
    expect(formatSourcesCard([])).toBe("");
  });

  it("pluralizes every kind, including status", () => {
    const refs = [rec(1, "ctxd:notes/S1", "status"), rec(1, "ctxd:notes/S2", "status"), rec(1, "ctxd:notes/Y1", "journal"), rec(1, "ctxd:notes/Y2", "journal")];
    expect(formatSourcesCard(refs)).toBe("ctxd · 4 entries · 2 journals · 2 statuses");
  });

  it("singular entry", () => {
    expect(formatSourcesCard([rec(1, "ctxd:notes/A1", "lesson")])).toBe("ctxd · 1 entry · 1 lesson");
  });
});

describe("refsSince", () => {
  it("keeps references recorded at or after the time, each once", () => {
    const state: SourcesState = {
      version: 1,
      refs: [rec(10, "ctxd:notes/A", "fact"), rec(20, "ctxd:notes/B", "fact"), rec(30, "ctxd:notes/B", "fact"), rec(30, "ctxd:notes/C", "task")],
    };
    expect(refsSince(state, 20).map((r) => r.ref)).toEqual(["ctxd:notes/B", "ctxd:notes/C"]);
    expect(refsSince(state, 0)).toHaveLength(3);
    expect(refsSince(undefined, 0)).toEqual([]);
    expect(refsSince({ version: 2 } as never, 0)).toEqual([]);
  });
});

describe("refsInToolResponse", () => {
  it("finds every reference in a structured or text tool result, once each", () => {
    const response = { content: [{ type: "text", text: `see ctxd:notes/${ULID_A} and ctxd:notes/${ULID_B}, again ctxd:notes/${ULID_A}` }] };
    expect(refsInToolResponse(response)).toEqual([`ctxd:notes/${ULID_A}`, `ctxd:notes/${ULID_B}`]);
    expect(refsInToolResponse(`ctxd:notes/${ULID_B}`)).toEqual([`ctxd:notes/${ULID_B}`]);
    expect(refsInToolResponse(undefined)).toEqual([]);
  });
});

describe("recordSources", () => {
  it("appends, and keeps only the newest references past the cap", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-sources-cap-"));
    const many = Array.from({ length: MAX_RECORDED_REFS + 5 }, (_, i) => ({ ref: `ctxd:notes/R${i}`, kind: "fact" }));
    await recordSources(dataDir, "claude-code:s9", many.slice(0, 10), 1);
    await recordSources(dataDir, "claude-code:s9", many.slice(10), 2);
    const state = readStateFile<SourcesState>(sourcesFilePath(dataDir, "claude-code:s9")!)!;
    expect(state.refs).toHaveLength(MAX_RECORDED_REFS);
    expect(state.refs.at(-1)).toEqual({ at: 2, ref: `ctxd:notes/R${MAX_RECORDED_REFS + 4}`, kind: "fact" });
    expect(state.refs[0]!.ref).toBe("ctxd:notes/R5");
  });

  it("keeps every reference when several hooks record at once", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-sources-race-"));
    await Promise.all(Array.from({ length: 8 }, (_, i) => recordSources(dataDir, "claude-code:s7", [{ ref: `ctxd:notes/P${i}`, kind: "fact" }], i)));
    const state = readStateFile<SourcesState>(sourcesFilePath(dataDir, "claude-code:s7")!)!;
    expect(state.refs.map((r) => r.ref).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `ctxd:notes/P${i}`).sort());
  });

  it("never builds a path outside <data>/sessions from a crafted session id", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-sources-escape-"));
    for (const bad of ["claude-code:x/../../victim", "claude-code:..\\victim", "claude-code:a\0b", ".hidden", ""]) {
      expect(sourcesFilePath(dataDir, bad)).toBeUndefined();
      await recordSources(dataDir, bad, [{ ref: "ctxd:notes/X", kind: "fact" }]);
    }
    expect(readdirSync(dataDir)).toEqual([]);
    expect(sourcesFilePath(dataDir, "claude-code:s1")).toBe(join(dataDir, "sessions", "claude-code-s1.sources.json"));
  });

  it("never throws, even when the data folder can't be written", async () => {
    await expect(recordSources("/dev/null/not-a-dir", "claude-code:s1", [{ ref: "ctxd:notes/X", kind: "fact" }])).resolves.toBeUndefined();
  });
});

describe("hook recording (dispatchWithDb)", () => {
  it("records the SessionStart brief's entries with their kinds when the flag is on, without changing the brief", async () => {
    const on = setup();
    const off = setup();
    for (const f of [on, off]) write(f, "status", "Status", "On track.");
    const withCard = await dispatch(on, "session-start", { source: "startup" }, true);
    const without = await dispatch(off, "session-start", { source: "startup" }, false);
    expect(withCard?.text).toContain("On track.");
    expect(withCard?.text).toBe(without?.text);
    const state = sources(on)!;
    expect(state.refs.map((r) => r.kind)).toEqual(["status"]);
    expect(state.refs[0]!.ref).toMatch(/^ctxd:notes\/[0-9A-Z]{26}$/);
    expect(sources(off)).toBeUndefined();
  });

  it("records references a ctxd MCP tool returned on PostToolUse, and ignores other tools", async () => {
    const f = setup();
    const decision = write(f, "decision", "Use SQLite", "Because it is local.");
    const response = { content: [{ type: "text", text: `${decision} Use SQLite` }] };
    await dispatch(f, "post-tool-use", { tool_name: "Bash", tool_input: { command: "echo hi" }, tool_response: { stdout: decision } }, true);
    expect(sources(f)).toBeUndefined();
    const result = await dispatch(f, "post-tool-use", { tool_name: "mcp__ctxd__context_get", tool_input: { ref: decision }, tool_response: response }, true);
    expect(result).toBeUndefined(); // PostToolUse stays silent
    expect(sources(f)!.refs.map((r) => [r.ref, r.kind])).toEqual([[decision, "decision"]]);
  });

  it("SessionStart returns the same brief without waiting when another hook holds the sources lock", async () => {
    const f = setup();
    write(f, "status", "Status", "On track.");
    const path = sourcesFilePath(f.dataDir, "claude-code:s1")!;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.lock`, ""); // held, and fresh, so it is not broken as stale
    const started = Date.now();
    const result = await dispatch(f, "session-start", { source: "startup" }, true);
    expect(Date.now() - started).toBeLessThan(150);
    expect(result?.text).toContain("On track.");
    expect(existsSync(path)).toBe(false);
  });

  it("records R7 prompt-search hints when hooks.prompt_search and the card are both on", async () => {
    const f = setup();
    const fact = activate(f, write(f, "fact", "SQLite storage", "The store is one local SQLite file."));
    const result = await dispatch(f, "user-prompt-submit", { prompt: "storage" }, true, { "hooks.prompt_search": true });
    expect(result?.text).toContain(fact);
    expect(sources(f)!.refs.map((r) => [r.ref, r.kind])).toEqual([[fact, "fact"]]);
  });

  it("R7 matches a multi-word prompt when only some of its words are in an entry (regression for #316)", async () => {
    const f = setup();
    const fact = activate(f, write(f, "fact", "SQLite storage", "The store is one local SQLite file."));
    const result = await dispatch(f, "user-prompt-submit", { prompt: "which storage do we use?" }, false, { "hooks.prompt_search": true });
    expect(result?.text).toBe(`${fact} SQLite storage`);
  });

  it("R7 drops stop words before the 8-word cap, so a wordy prompt still finds its subject", async () => {
    const f = setup();
    const fact = activate(f, write(f, "fact", "SQLite storage", "One local database file."));
    activate(f, write(f, "fact", "Can you help with the rollout", "Please ask me about it."));
    const result = await dispatch(f, "user-prompt-submit", { prompt: "can you please help me with the thing about SQLite storage" }, false, { "hooks.prompt_search": true });
    expect(result?.text).toBe(`${fact} SQLite storage`);
  });

  it("R7 gives no hint when every word of the prompt is a stop word, whatever its case", async () => {
    const f = setup();
    activate(f, write(f, "fact", "Can you do it", "Yes, you can do it."));
    for (const prompt of ["can you do it", "Can YOU do it?"]) {
      const result = await dispatch(f, "user-prompt-submit", { prompt }, false, { "hooks.prompt_search": true });
      expect(result).toBeUndefined();
    }
  });

  it("records nothing for R7 hints when the card is off", async () => {
    const f = setup();
    activate(f, write(f, "fact", "SQLite storage", "The store is one local SQLite file."));
    const result = await dispatch(f, "user-prompt-submit", { prompt: "storage" }, false, { "hooks.prompt_search": true });
    expect(result?.text).toBeTruthy();
    expect(sources(f)).toBeUndefined();
  });

  it("records nothing on PostToolUse when the flag is off", async () => {
    const f = setup();
    const decision = write(f, "decision", "Use SQLite", "Because it is local.");
    await dispatch(f, "post-tool-use", { tool_name: "mcp__ctxd__context_get", tool_response: decision }, false);
    expect(existsSync(sourcesFilePath(f.dataDir, "claude-code:s1")!)).toBe(false);
  });
});

describe("ctxd sources-card", () => {
  let lines: string[] = [];
  beforeEach(() => {
    lines = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.join(" "));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function configPath(dataDir: string, cardOn: boolean): string {
    const path = join(dataDir, "ctxd.toml");
    writeFileSync(path, stringify(configSchema.parse({ node: { name: "air", role: "home", data_dir: dataDir }, features: { "hooks.sources_card": cardOn } })));
    return path;
  }

  it("prints the card for references recorded since --since, and always exits 0", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-sources-cli-"));
    await recordSources(dataDir, "claude-code:s1", [{ ref: "ctxd:notes/OLD", kind: "fact" }], 100);
    await recordSources(dataDir, "claude-code:s1", [{ ref: "ctxd:notes/D1", kind: "decision" }, { ref: "ctxd:notes/H1", kind: "handoff" }], 200);
    const config = configPath(dataDir, true);
    expect(await runSourcesCardCommand(["--session", "s1", "--since", "150", "--config", config])).toBe(0);
    expect(lines).toEqual(["ctxd · 2 entries · 1 decision · 1 handoff"]);
    lines = [];
    expect(await runSourcesCardCommand(["--session", "s1", "--config", config])).toBe(0);
    expect(lines).toEqual(["ctxd · 3 entries · 1 decision · 1 fact · 1 handoff"]);
  });

  it("prints nothing when the flag is off, nothing was recorded, or the arguments are wrong", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-sources-cli-off-"));
    await recordSources(dataDir, "claude-code:s1", [{ ref: "ctxd:notes/D1", kind: "decision" }], 200);
    expect(await runSourcesCardCommand(["--session", "s1", "--config", configPath(dataDir, false)])).toBe(0);
    const on = configPath(dataDir, true);
    expect(await runSourcesCardCommand(["--session", "other", "--config", on])).toBe(0);
    expect(await runSourcesCardCommand(["--config", on])).toBe(0);
    expect(await runSourcesCardCommand(["--session", "s1", "--since", "soon", "--config", on])).toBe(0);
    expect(await runSourcesCardCommand(["--bogus"])).toBe(0);
    expect(lines).toEqual([]);
  });
});
