import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { parse, stringify } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleBrief, BASE_CHARS } from "../../src/brief/assemble.js";
import { intentOverlaps } from "../../src/claims/intent.js";
import { setFlag } from "../../src/cli/features.js";
import { dispatchWithDb } from "../../src/cli/hook.js";
import { runInit } from "../../src/cli/init.js";
import { run as runNode } from "../../src/cli/node.js";
import { setIntentPolicyCommand, run as runScope } from "../../src/cli/scope.js";
import { run as runServer } from "../../src/cli/server.js";
import { run as runStats } from "../../src/cli/stats.js";
import { resolveHumanWriteContext } from "../../src/cli/common.js";
import { resolveFlagsDetailed } from "../../src/config/flags.js";
import { sha256Hex } from "../../src/core/hash.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { ME_SCOPE_ID } from "../../src/core/kinds.js";
import { embedPendingEntries } from "../../src/embed/compute.js";
import { EMBEDDING_DIM, FULL_MODEL_ID, type Embedder } from "../../src/embed/model.js";
import { checkpointPath, type Checkpoint } from "../../src/hooks/checkpoint.js";
import { vecSearch } from "../../src/embed/vec.js";
import { CLAUDE_CODE_ADAPTER, type CtxdHookEvent } from "../../src/hooks/adapters.js";
import "../../src/hooks/handlers.js"; // registers HOOK_HANDLERS for dispatchWithDb
import { nudgeReason } from "../../src/hooks/nudge.js";
import type { RequestContext } from "../../src/server/context.js";
import { startServer } from "../../src/server/mcp.js";
import { startSyncServer } from "../../src/server/sync.js";
import { handleClaim } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import { flagEntry, unflagEntry } from "../../src/store/flag.js";
import { openQuarantine, releaseBatch, revertBatch } from "../../src/store/hygiene.js";
import { purgeEntry } from "../../src/store/purge.js";
import { buildReviewReport } from "../../src/store/review.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { applyEvent } from "../../src/sync/apply.js";
import { servePull } from "../../src/sync/pull.js";
import { contextClaim } from "../../src/tools/claim.js";
import { contextFlag } from "../../src/tools/flag.js";
import { contextGet } from "../../src/tools/get.js";
import { contextHandoff } from "../../src/tools/handoff.js";
import { SERVER_INSTRUCTIONS } from "../../src/tools/instructions.js";
import { contextClaimInput, contextSearchInput } from "../../src/tools/schemas.js";
import { contextSearch } from "../../src/tools/search.js";

/**
 * Requirement ids (not acceptance criteria) of the hooks, claims, trust and safety, context
 * hygiene, replication, briefs and search, and feature flag PRDs, and their parent FR and NFR
 * rows, that no other test proved as a whole (#397).
 */

type Out = Record<string, any>;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");

let out: string[] = [];
const temp: string[] = [];
const cleanups: (() => unknown)[] = [];

function tmp(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ctxd-reqops-${label}-`));
  temp.push(dir);
  return dir;
}

beforeEach(() => {
  out = [];
  vi.stubEnv("CTXD_POOL", "");
  vi.stubEnv("CTXD_BYPASS", "");
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const fakeTime = (at = "2026-05-01T12:00:00Z"): number => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at));
  return Date.now();
};
const advance = (ms: number): void => void vi.setSystemTime(Date.now() + ms);

/**
 * A node with `_me`, the `_me.pool-dev` profile and the projects sample-app, project-b and notes;
 * the human, codex and claude-code (both in pool-dev, which may write sample-app).
 */
function setup(nodeName = "node-a") {
  const dir = tmp("db");
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  cleanups.push(() => void db.close());
  const at = new Date().toISOString();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, nodeName, at);
  const scope = (name: string, kind = "project", id: string = `scope-${name}`, owner: string | null = null): string => {
    db.prepare("INSERT INTO scopes (scope_id, name, kind, owner, created_at) VALUES (?, ?, ?, ?, ?)").run(id, name, kind, owner, at);
    return id;
  };
  scope("_me", "me", ME_SCOPE_ID);
  const profile = scope("_me.pool-dev", "profile", "scope-profile-dev", "pool-dev");
  const app = scope("sample-app");
  const other = scope("project-b");
  const notes = scope("notes");
  const client = (name: string, vendor: string): string => {
    const id = newId();
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, vendor, nodeId, sha256Hex(`token-${name}`), at);
    return id;
  };
  const human = client("human", "human");
  const codex = client("codex", "openai");
  const claude = client("claude-code", "anthropic");
  const pool = (name: string, members: string[], scopes: string[]): void => {
    db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES (?, ?, ?)").run(name, name, at);
    for (const id of members) db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES (?, ?)").run(name, `client:${id}`);
    for (const id of scopes) db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(name, id);
  };
  pool("pool-dev", [codex, claude], [app, profile]);

  const clock = new HlcClock(nodeId, () => Date.now()); // follows vi.setSystemTime
  const as = (clientId: string): WriteContext => ({ db, clock, nodeId, clientId, assumedPools: ["pool-dev"] });
  const request = (clientId = codex, pools: string[] = ["pool-dev"]): RequestContext => {
    const row = db.prepare("SELECT name, vendor FROM clients WHERE client_id = ?").get(clientId) as { name: string; vendor: RequestContext["vendor"] };
    return { db, clock, nodeId, clientId, clientName: row.name, vendor: row.vendor, assumedPools: pools };
  };
  const write = (input: Out, clientId = human): { id: string; ref: string; rev: string; status: string } => {
    const result = writeEntry(as(clientId), { scope: "sample-app", kind: "note", title: "A note", body: "Body.", request_id: newId(), ...input } as never);
    if ("held" in result) throw new Error(`unexpected hold: ${result.message}`);
    return result;
  };
  const claim = (input: Out, clientId = codex): Out =>
    contextClaim(request(clientId), contextClaimInput.parse({ scope: "sample-app", action: "claim", ...input })) as Out;
  return { dir, db, nodeId, app, other, notes, profile, human, codex, claude, clock, scope, client, pool, as, request, write, claim };
}
type Fixture = ReturnType<typeof setup>;

const row = (db: Database.Database, id: string): Out => db.prepare("SELECT * FROM entries WHERE entry_id = ?").get(id) as Out;
const statusOf = (db: Database.Database, id: string): string => row(db, id).status as string;
const count = (db: Database.Database, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const search = async (f: Fixture, input: Out, clientId = f.codex): Promise<Out[]> =>
  ((await contextSearch(f.request(clientId), contextSearchInput.parse(input))) as { results: Out[] }).results;
const brief = (f: Fixture, size = "normal", scope = "sample-app"): { brief: string; notices: string[]; as_of: string } =>
  assembleBrief(f.request(), { scope, size: size as "normal" }) as never;

/** Every text value in every table, to show that something never reached the database. */
function dump(db: Database.Database): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE '%_vec0%'").all() as { name: string }[];
  return tables.flatMap(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all().flatMap((r) => Object.values(r as Out).filter((v) => typeof v === "string"))).join("\n");
}

function hook(f: Fixture, event: CtxdHookEvent, input: Out, scope = "sample-app", dataDir = tmp("hook-data")) {
  const cwd = (input.cwd as string | undefined) ?? "/scratch/repo";
  return dispatchWithDb(f.db, event, CLAUDE_CODE_ADAPTER, "codex", undefined, cwd, { session_id: "s1", cwd, ...input }, { [cwd]: scope }, dataDir, undefined);
}

/** Everything `to`, a node with this role, has not yet seen from `from`, as the puller applies it. */
function pull(from: Fixture, to: Fixture, role: "home" | "roaming"): void {
  const vector: Record<string, number> = {};
  for (;;) {
    const res = servePull(from.db, role, { node: to.nodeId, vector, limit: 500 });
    for (const event of res.events) {
      if ("sealed" in event) throw new Error("unexpected sealed event");
      applyEvent(to.db, event);
    }
    Object.assign(vector, res.through);
    if (!res.more) return;
  }
}

describe("hooks and agent lifecycle", () => {
  it("HK-21: session start narrows to the persona: its pool profile, CTXD_POOL, and the out-of-pool and unassigned notices", async () => {
    const f = setup();
    const notesProfile = f.scope("_me.pool-notes", "profile", "scope-profile-notes", "pool-notes");
    const shared = f.scope("shared-tools");
    f.pool("pool-notes", [f.codex], [shared, notesProfile]);
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(shared);
    f.pool("pool-ops", [], [f.other]);
    for (const pools of [["pool-dev"], ["pool-notes"]]) {
      f.db.prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, ?, ?, ?)").run(newId(), f.codex, JSON.stringify(pools), f.nodeId, new Date().toISOString());
    }
    f.write({ scope: "_me", kind: "convention", title: "Global", body: "Global convention amber." });
    f.write({ scope: "_me.pool-dev", kind: "preference", title: "Dev", body: "Dev preference birch." });
    f.write({ scope: "_me.pool-notes", kind: "preference", title: "Notes", body: "Notes preference cedar." });
    f.write({ scope: "project-b", kind: "status", title: "Secret status", body: "Project B status delta." });
    f.write({ kind: "status", title: "Status", body: "Sample app status elm." });
    const start = async (scope: string): Promise<string> => (await hook(f, "session-start", { source: "startup" }, scope))?.text ?? "";

    // One pool grants the scope: its profile, and no other pool's.
    const own = await start("sample-app");
    expect(own).toContain("status elm");
    expect(own).toContain("preference birch");
    expect(own).not.toContain("preference cedar");

    // Two pools grant it: CTXD_POOL picks the persona.
    for (const [pool, seen, unseen] of [["pool-notes", "cedar", "birch"], ["pool-dev", "birch", "cedar"]] as const) {
      vi.stubEnv("CTXD_POOL", pool);
      const text = await start("shared-tools");
      expect(text).toContain(`preference ${seen}`);
      expect(text).not.toContain(`preference ${unseen}`);
    }
    vi.stubEnv("CTXD_POOL", "");

    // A project in none of the agent's pools: global _me only, and the notice.
    const outside = await start("project-b");
    expect(outside).toContain("This project's context is not available to this agent.");
    expect(outside).toContain("convention amber");
    for (const hidden of ["delta", "birch", "cedar", "unassigned"]) expect(outside).not.toContain(hidden);
    expect(f.db.prepare("SELECT tool, code FROM rejections WHERE scope_id = ?").all(f.other)).toContainEqual({ tool: "context_brief", code: "SCOPE_FORBIDDEN" });

    // An agent in no pool gets the unassigned notice instead.
    f.db.prepare("DELETE FROM pool_members WHERE principal = ?").run(`client:${f.codex}`);
    const unassigned = await start("project-b");
    expect(unassigned).toContain("This agent is unassigned (in no pool)");
    expect(unassigned).toContain("convention amber");
    expect(unassigned).not.toContain("delta");
  });

  it("HK-22, HK-26, CH-12: the MCP instructions carry the flagging, held-write, preference, journal and skill rules (8 to 12)", async () => {
    const f = setup();
    const server = await startServer({ db: f.db, nodeId: f.nodeId, listen: "127.0.0.1:0" });
    cleanups.push(() => server.close());
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer token-codex", connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } }),
    });
    const body = await res.text();
    const delivered = (JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body) as Out).result.instructions as string;
    expect(delivered).toBe(SERVER_INSTRUCTIONS);
    // 8: flag what is contradicted. 9: report a held write and do not retry it elsewhere.
    expect(delivered).toContain("If an entry is contradicted by the code, the user or verified facts, flag it with context_flag.");
    expect(delivered).toContain("If a write comes back held, tell the user it needs their permission; do not retry it elsewhere.");
    // 10 to 12.
    expect(delivered).toContain("When the user states a lasting preference, record it as kind preference in _me.");
    expect(delivered).toContain("Log notable events as kind journal with a significance; when blocked, use blocker, and link the fix to it with a resolved link.");
    expect(delivered).toContain("Skills listed in your brief are procedures: fetch one with context_get skill:<name> when it applies.");
  });

  it("HK-25: the nudge asks for lessons, preferences, skills and blockers, and none of them is required", async () => {
    const f = setup();
    const stop = (extra: Out = {}) => hook(f, "stop", { [CLAUDE_CODE_ADAPTER.fields.lastAssistantMessage!]: "All done.", ...extra }, "sample-app", data);
    const data = tmp("nudge");
    const first = await stop();
    const reason = first?.block?.reason ?? "";
    expect(reason).toBe(nudgeReason("sample-app"));
    expect(reason).toContain("anything worth keeping: a lesson (kind lesson)");
    expect(reason).toContain("a lasting preference the user stated (kind preference)");
    expect(reason).toContain("a procedure that worked and will recur (kind skill)");
    expect(reason).toContain("If you are blocked, log it (kind journal, significance blocker)");
    // The agent writes none of them and stops: it is let go.
    expect((await stop({ [CLAUDE_CODE_ADAPTER.fields.stopHookActive!]: true }))?.block).toBeUndefined();
  });
});

describe("claims and write intent", () => {
  it("CL-2: write intent is optional and normalized, and one invalid pattern refuses the whole claim", () => {
    const f = setup();
    expect(f.claim({ title: "No intent" }).lease.paths).toBeNull();
    expect(f.claim({ title: "Normalized", paths: ["./src//store\\db.ts", "docs/**", "docs/**"] }).lease.paths).toEqual(["docs/**", "src/store/db.ts"]);

    const task = f.write({ kind: "task", title: "Existing task" });
    const state = (): number[] => ["events", "entries", "leases", "claim_overlaps"].map((t) => count(f.db, t));
    const before = state();
    const invalid = ["/etc/hosts", "C:\\temp", "../outside", "src/../../x", "!src/a.ts", "src/{a,b}.ts", "src/[ab].ts", "  ", "./", "src/a\u0007.ts", "a".repeat(513)];
    for (const pattern of invalid) {
      for (const target of [{ task_id: task.id }, { title: "Never created" }]) {
        expect(() => contextClaim(f.request(), { scope: "sample-app", action: "claim", paths: ["src/ok.ts", pattern], ttl_minutes: 120, ...target } as never), pattern).toThrow(
          expect.objectContaining({ code: "VALIDATION" }),
        );
      }
    }
    const tooMany = Array.from({ length: 51 }, (_, i) => `src/${i}.ts`);
    expect(() => contextClaim(f.request(), { scope: "sample-app", action: "claim", title: "Too many", paths: tooMany, ttl_minutes: 120 } as never)).toThrow(/50/);
    expect(state()).toEqual(before);
  });

  it("CL-3: overlap detection is deterministic, symmetric and never misses a path two intents share (property)", () => {
    const segment = fc.constantFrom("src", "a", "b", "db.ts", "x_y");
    const path = fc.array(segment, { minLength: 1, maxLength: 4 });
    /** A pattern that matches `parts`: each segment kept, starred or partly wildcarded, or the tail folded into `**`. */
    const patternFor = (parts: string[]): fc.Arbitrary<string> =>
      fc
        .tuple(
          fc.array(fc.constantFrom("keep", "star", "question", "prefix"), { minLength: parts.length, maxLength: parts.length }),
          fc.option(fc.nat({ max: parts.length - 1 }), { nil: undefined }),
        )
        .map(([how, fold]) => {
          const mapped = parts.map((s, i) => (how[i] === "star" ? "*" : how[i] === "question" ? `?${s.slice(1)}` : how[i] === "prefix" ? `${s[0]}*` : s));
          return (fold === undefined ? mapped : [...mapped.slice(0, fold), "**"]).join("/");
        });
    const flip = (pairs: { mine: string; theirs: string }[]): string[] => pairs.map((p) => `${p.theirs}|${p.mine}`).sort();
    const plain = (pairs: { mine: string; theirs: string }[]): string[] => pairs.map((p) => `${p.mine}|${p.theirs}`).sort();
    const any = path.chain((p) => patternFor(p));
    fc.assert(
      fc.property(fc.array(any, { maxLength: 4 }), fc.array(any, { maxLength: 4 }), (a, b) => {
        const ab = intentOverlaps(a, b);
        expect(intentOverlaps(a, b)).toEqual(ab);
        expect(plain(intentOverlaps(b, a))).toEqual(flip(ab));
      }),
      { numRuns: 500 },
    );
    fc.assert(
      fc.property(path.chain((p) => fc.tuple(patternFor(p), patternFor(p))), ([a, b]) => {
        expect(intentOverlaps([a], [b])).toEqual([{ mine: a, theirs: b }]);
      }),
      { numRuns: 500 },
    );
  });

  it("CL-4: the scope's intent policy governs the claim result: observe records, warn (the default) tells the agent, strict refuses", () => {
    const f = setup();
    const human = { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: f.human };
    const overlapWith = (policy: "observe" | "strict" | null): (() => Out) => {
      f.db.exec("DELETE FROM claim_overlaps; DELETE FROM leases;");
      if (policy) expect(setIntentPolicyCommand(human, "sample-app", policy)).toBe(0);
      f.claim({ title: `First ${policy}`, paths: ["src/**"] });
      return () => f.claim({ title: `Second ${policy}`, paths: ["src/a.ts"] }, f.claude);
    };
    const warn = overlapWith(null)();
    expect(warn.overlaps).toHaveLength(1);
    expect(warn.instruction).toBe("Tell the user before proceeding");

    const observe = overlapWith("observe")();
    expect(observe.lease.state).toBe("active");
    expect(observe.overlaps).toHaveLength(1);
    expect(observe).not.toHaveProperty("instruction");
    expect(f.db.prepare("SELECT DISTINCT policy FROM claim_overlaps").all()).toEqual([{ policy: "observe" }]);

    const strict = overlapWith("strict");
    expect(strict).toThrow(expect.objectContaining({ code: "CLAIM_OVERLAP" }));
    expect(count(f.db, "leases")).toBe(1);
  });
});

describe("knowledge and trust", () => {
  it("FR-1: a typed entry in a scope keeps its version, tags, links and provenance (client, session, node, time)", () => {
    const f = setup();
    const at = fakeTime();
    const target = f.write({ title: "Target" });
    const made = f.write({ kind: "fact", title: "Build takes a minute", tags: ["build", "ci"], links: [{ type: "relates_to", ref: target.ref }], session: "codex:s1" }, f.codex);
    advance(HOUR_MS);
    const updated = f.write({ kind: "fact", title: "Build takes two minutes", id: made.id, expected_rev: made.rev, session: "codex:s2" }, f.codex);
    expect(updated.rev).not.toBe(made.rev);
    expect(row(f.db, made.id)).toMatchObject({ kind: "fact", scope_id: f.app, content_rev: updated.rev, created_by: f.codex, updated_by: f.codex });
    const events = f.db.prepare("SELECT client_id, session_ref, origin_node, hlc, rev FROM events WHERE entry_id = ? AND part = 'content' ORDER BY origin_seq").all(made.id) as Out[];
    expect(events.map((e) => [e.client_id, e.session_ref, e.origin_node, e.rev])).toEqual([
      [f.codex, "codex:s1", f.nodeId, made.rev],
      [f.codex, "codex:s2", f.nodeId, updated.rev],
    ]);
    expect(row(f.db, made.id).created_hlc).toBe(events[0]!.hlc);
    expect(row(f.db, made.id).updated_hlc).toBe(events[1]!.hlc);
    expect(events[0]!.hlc < events[1]!.hlc).toBe(true);
    const got = (contextGet(f.request(), { ids: [made.ref], related: false, max_tokens: 3000 }) as { entries: Out[] }).entries[0]!;
    expect(got.tags).toEqual(["build", "ci"]);
    expect(got.links.map((l: Out) => [l.type, l.ref])).toEqual([["relates_to", target.ref]]);
    expect(got.provenance).toContain(`| by codex | ${new Date(at).toISOString().slice(0, 10)}]`);
  });

  it("TS-1, FR-12: every stored text field goes through the sanitizer, which strips and removes before it looks for secrets", () => {
    const f = setup();
    const token = `ghp_${"a".repeat(36)}`;
    const split = `ghp_${"a".repeat(10)}\u200B${"a".repeat(26)}`;
    // <private> and invisible characters go, and the text is NFC, in every field that is stored.
    const dirty = (word: string): string => `${word}\u200B\u202E e\u0301 <private>hidden ${token}</private>`;
    const target = f.write({ title: "Target" });
    const made = f.write({ title: dirty("Title"), body: dirty("Body"), summary: dirty("Summary"), tags: [`tag\u200B`], links: [{ type: "relates_to", ref: `file:src/a\u200B.ts`, note: dirty("Note") }] }, f.codex);
    contextHandoff(f.request(), { scope: "sample-app", action: "write", done: dirty("Done"), next: dirty("Next"), open_questions: dirty("Open"), request_id: newId() });
    contextFlag(f.request(), { ref: target.ref, problem: "stale", reason: dirty("Reason"), request_id: newId() } as never);
    const claimed = f.claim({ title: dirty("Claim"), paths: ["src/a\u200B.ts"] });
    contextClaim(f.request(), contextClaimInput.parse({ scope: "sample-app", action: "release", task_id: claimed.lease.task_id, changed_files: ["src/b\u200B.ts"] }));
    purgeEntry(f.as(f.human), f.write({ title: "To purge" }).ref, `leaked\u200B ${token}`);
    const stored = dump(f.db);
    expect(stored).not.toMatch(/[\u200B\u202E]|<private>|hidden|ghp_/);
    expect(stored).not.toContain("e\u0301");
    for (const word of ["Title", "Body", "Summary", "Note", "Done", "Next", "Open", "Reason", "Claim"]) expect(stored).toContain(`${word} \u00e9 [private content removed]`);
    expect(stored).toContain("leaked [REDACTED]");

    // Detection runs after stripping, so a split secret is still found, in every agent field.
    const before = count(f.db, "events");
    const attempts: (() => unknown)[] = [
      () => f.write({ title: split }, f.codex),
      () => f.write({ body: split }, f.codex),
      () => f.write({ summary: split }, f.codex),
      () => f.write({ tags: [split] }, f.codex),
      () => f.write({ links: [{ type: "relates_to", ref: `url:https://user:${"p".repeat(12)}@example.com/x` }] }, f.codex),
      () => f.write({ links: [{ type: "relates_to", ref: target.ref, note: split }] }, f.codex),
      () => contextHandoff(f.request(), { scope: "sample-app", action: "write", done: split, request_id: newId() }),
      () => contextFlag(f.request(), { ref: target.ref, problem: "stale", reason: split, request_id: newId() } as never),
      () => f.claim({ title: split }),
      () => f.claim({ title: "Paths", paths: [`src/${split}`] }),
    ];
    for (const [i, attempt] of attempts.entries()) expect(attempt, `attempt ${i}`).toThrow(expect.objectContaining({ code: "REDACTED_SECRET" }));
    const held = f.claim({ title: "Held" }).lease.task_id as string;
    expect(() => contextClaim(f.request(), contextClaimInput.parse({ scope: "sample-app", action: "release", task_id: held, changed_files: [`src/${split}`] }))).toThrow(
      expect.objectContaining({ code: "REDACTED_SECRET" }),
    );
    expect(count(f.db, "events")).toBe(before + 2); // only the "Held" task and its claim
    expect(dump(f.db)).not.toContain("ghp_");
  });

  it("TS-1, TS-2: a release that derives its changed files cleans and redacts them, and never fails on one", () => {
    const f = setup();
    const token = `ghp_${"c".repeat(36)}`;
    const split = `ghp_${"c".repeat(10)}\u200B${"c".repeat(26)}`;
    const ctx = { ...f.as(f.codex), dataDir: tmp("derived") };
    const session = "codex:s1";
    const lease = f.claim({ title: "Derived", paths: ["src/**"] }).lease.task_id as string;

    // A commit pointer as an older peer could have replicated it, with its text never cleaned.
    const pointer = f.write({ kind: "journal", title: "Commit", body: "src/c.ts", links: [{ type: "points_to", ref: `commit:${"1".repeat(40)}` }] }, f.codex);
    f.db.prepare("UPDATE entries SET body = ? WHERE entry_id = ?").run(`src/c\u200B.ts\nlib/${split}.ts`, pointer.id);
    f.db.prepare("UPDATE leases SET session_ref = ? WHERE task_id = ?").run(session, lease);
    const file = checkpointPath(ctx.dataDir, session);
    mkdirSync(dirname(file), { recursive: true });
    const checkpoint: Checkpoint = {
      at: new Date(Date.now() + 1000).toISOString(),
      branch: "main",
      head: "abc123",
      changedFiles: ["src/a\u200B.ts", "src/a.ts", "docs/e\u0301.md", `docs/${token}.md`, "src/bad\u0007.ts", "../outside.ts"],
      lastAssistantMessageExcerpt: null,
    };
    writeFileSync(file, JSON.stringify(checkpoint));

    const released = handleClaim(ctx, { scope: "sample-app", action: "release", task_id: lease, ttl_minutes: 120, session }) as Out;
    const files = ["src/c.ts", "lib/[REDACTED].ts", "src/a.ts", "docs/\u00e9.md", "docs/[REDACTED].md"];
    const drift = files.filter((path) => !path.startsWith("src/"));
    expect(released.lease.state).toBe("released");
    expect([...released.changed_files].sort()).toEqual([...files].sort());
    expect([...released.drift].sort()).toEqual([...drift].sort());
    const event = f.db.prepare("SELECT payload FROM events WHERE op = 'release'").get() as { payload: string };
    expect(JSON.parse(event.payload)).toEqual({ changed_files: released.changed_files, drift: released.drift });
    const stored = f.db.prepare("SELECT changed_files, drift FROM leases WHERE task_id = ?").get(lease) as Out;
    expect([JSON.parse(stored.changed_files), JSON.parse(stored.drift)]).toEqual([released.changed_files, released.drift]);
  });

  it("TS-2: an agent write with a secret is rejected with the detector name, and a hook capture is redacted in place", async () => {
    const f = setup();
    const token = `ghp_${"b".repeat(36)}`;
    const task = f.write({ title: "Target" });
    for (const [tool, attempt] of [
      ["context_write", () => f.write({ body: `Use ${token}` }, f.codex)],
      ["context_flag", () => contextFlag(f.request(), { ref: task.ref, problem: "unsafe", reason: `Holds ${token}` } as never)],
    ] as const) {
      expect(attempt).toThrow(expect.objectContaining({ code: "REDACTED_SECRET", details: { detectors: ["github-token"] } }));
      expect(f.db.prepare("SELECT code, detail FROM rejections WHERE tool = ?").all(tool)).toEqual([{ code: "REDACTED_SECRET", detail: "detectors: github-token" }]);
    }

    for (const event of ["pre-compact", "stop"] as const) {
      const data = tmp("capture");
      await hook(f, event, { [CLAUDE_CODE_ADAPTER.fields.lastAssistantMessage!]: `Pushed with ${token} and finished.` }, "sample-app", data);
      const files = readdirSync(data, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"))
        .join("\n");
      expect(files, event).toContain("Pushed with [REDACTED] and finished.");
      expect(files, event).not.toContain(token);
    }
    expect(dump(f.db)).not.toContain(token);
  });

  it("TS-7, FR-16: a local-only scope is closed to a cloud agent on every read, even with a pool grant", async () => {
    const f = setup();
    const id = f.scope("private-a");
    f.db.prepare("UPDATE scopes SET vendor_policy = 'local-only' WHERE scope_id = ?").run(id);
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(id);
    const local = f.client("local-model", "local");
    f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${local}`);
    const secret = f.write({ scope: "private-a", kind: "decision", title: "Zebrafish plan", body: "Zebrafish body." }, local);
    f.write({ scope: "private-a", kind: "handoff", title: "Handoff", body: "Zebrafish handoff." }, local);
    f.claim({ scope: "private-a", title: "Zebrafish task" }, local);
    const open = f.write({ title: "Open note", links: [{ type: "relates_to", ref: secret.ref }] });

    const path = "ctxd://private-a/decisions/";
    const get = (clientId: string, ids: string[], related = false): string => JSON.stringify(contextGet(f.request(clientId), { ids, related, max_tokens: 8000 }));
    const reads: ((clientId: string) => unknown)[] = [
      (c) => assembleBrief(f.request(c), { scope: "private-a", size: "full" }),
      (c) => search(f, { scope: "private-a", query: "zebrafish" }, c),
      (c) => search(f, { scope: "*", query: "zebrafish" }, c),
      (c) => search(f, { path, query: "*" }, c),
      (c) => get(c, [secret.id]),
      (c) => get(c, [secret.ref]),
      (c) => get(c, [path]),
      (c) => get(c, [open.ref], true),
      (c) => contextHandoff(f.request(c), { scope: "private-a", action: "latest" }),
      (c) => contextClaim(f.request(c), contextClaimInput.parse({ scope: "private-a", action: "list" })),
    ];
    const run = async (clientId: string, read: (c: string) => unknown): Promise<string> => {
      try {
        return JSON.stringify(await read(clientId));
      } catch (err) {
        expect(["SCOPE_FORBIDDEN", "NOT_FOUND"]).toContain((err as { code?: string }).code); // an unreadable target is not confirmed to exist
        return "";
      }
    };
    for (const [i, read] of reads.entries()) {
      expect((await run(f.codex, read)).toLowerCase(), `cloud read ${i}`).not.toContain("zebrafish");
      expect((await run(local, read)).toLowerCase(), `local read ${i}`).toContain("zebrafish");
    }
    expect(() => contextFlag(f.request(f.codex), { ref: secret.ref, problem: "stale", reason: "check" } as never)).toThrow(expect.objectContaining({ code: "SCOPE_FORBIDDEN" }));
  });

  it("TS-8, NFR-1: every listener refuses a non-loopback address at startup, and nothing runs tailscale funnel", async () => {
    const f = setup();
    for (const listen of ["0.0.0.0:0", "[::]:0", "192.0.2.10:0"]) {
      await expect(startServer({ db: f.db, nodeId: f.nodeId, listen })).rejects.toThrow(/loopback only/);
      await expect(startSyncServer({ db: f.db, nodeId: f.nodeId, listen })).rejects.toThrow(/loopback only/);
    }
    const root = tmp("serve");
    const configPath = join(root, "config.toml");
    expect(runInit({ configPath, dataDir: join(root, "data"), name: "node-a", role: "home" })).toBe(0);
    const config = parse(readFileSync(configPath, "utf8")) as Out;
    config.mcp.listen = "0.0.0.0:0";
    writeFileSync(configPath, stringify(config));
    const started = await runServer(["--config", configPath, "--data-dir", join(root, "data")]).catch((err: Error) => err.message);
    expect(started).not.toBe(0);
    expect(`${started}\n${out.join("\n")}`).toMatch(/loopback/);

    // The only listeners in the source are the two checked above, and no code turns Funnel on.
    const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"));
    const text = (name: string): string => readFileSync(join(SRC, name), "utf8");
    const listeners = sources.filter((name) => /\.listen\(/.test(text(name)));
    expect(listeners.sort()).toEqual([join("server", "mcp.ts"), join("server", "sync.ts")]);
    expect(sources.filter((name) => /["'`]funnel["'`]|tailscale funnel/.test(text(name)))).toEqual([]);
  });
});

describe("context hygiene", () => {
  it("CH-1: an entry flagged by an agent or by me leaves briefs at once and stays in search, labeled and ranked lower", async () => {
    const f = setup();
    fakeTime();
    const kept = f.write({ kind: "decision", title: "Amber", body: "Use the walrus cache." });
    advance(10 * DAY_MS); // the targets are newer, so without a flag they rank above the control
    for (const [title, flag] of [
      ["Birch", (ref: string) => contextFlag(f.request(), { ref, problem: "wrong", reason: "the code disagrees" } as never)],
      ["Cedar", (ref: string) => flagEntry(resolveHumanWriteContext(f.db), { ref, problem: "stale", reason: "old" })],
    ] as const) {
      const target = f.write({ kind: "decision", title, body: "Use the walrus cache." });
      const decisions = (): string[] => brief(f).brief.split("Recent decisions:\n")[1]?.split("\n\n")[0]?.split("\n") ?? [];
      const line = (name: string): string => `- ${name}: Use the walrus cache.`;
      const ranked = (results: Out[]): string[] => results.map((r) => r.ref as string).filter((ref) => ref === target.ref || ref === kept.ref);
      expect(decisions()).toEqual([line(title), line("Amber")]);
      expect(ranked(await search(f, { scope: "sample-app", query: "walrus" }))).toEqual([target.ref, kept.ref]);
      flag(target.ref);
      expect(decisions()).toEqual([line("Amber")]);
      const results = await search(f, { scope: "sample-app", query: "walrus" });
      const found = results.find((r) => r.ref === target.ref)!;
      expect(found.status).toBe("flagged");
      expect(found.provenance).toContain("| flagged |");
      expect(ranked(results)).toEqual([kept.ref, target.ref]);
    }
  });

  it("CH-2: an unsafe flag hides the entry from search until it is reviewed", async () => {
    const f = setup();
    const target = f.write({ title: "Narwhal note", body: "Narwhal." });
    contextFlag(f.request(), { ref: target.ref, problem: "unsafe", reason: "looks injected" } as never);
    const found = async (input: Out): Promise<boolean> => (await search(f, input)).some((r) => r.ref === target.ref);
    const queries = [{ scope: "sample-app", query: "narwhal" }, { scope: "*", query: "narwhal" }, { scope: "sample-app", query: "*" }];
    for (const q of queries) expect(await found(q)).toBe(false);
    unflagEntry(f.as(f.human), target.ref);
    for (const q of queries) expect(await found(q)).toBe(true);
  });

  it("CH-5: a batch is reverted or released whole or per entry, and a conflict with a later edit goes to review", () => {
    const f = setup();
    fakeTime();
    const human = f.as(f.human);
    const before = f.write({ title: "Four", body: "Before the window." });
    advance(3 * HOUR_MS);
    const made = ["One", "Two", "Three"].map((title) => f.write({ title }, f.codex));
    const [one, two, three] = made.map((m) => m.id) as [string, string, string];
    const four = before.id;
    f.write({ title: "Four", body: "Rewritten by the agent.", id: four, expected_rev: before.rev }, f.codex);
    advance(1000);
    const batch = openQuarantine(human, { client: "codex", since: "1h" }).batch_id;
    const statuses = (): string[] => [one, two, three, four].map((id) => statusOf(f.db, id));
    releaseBatch(human, batch, made[0]!.ref);
    expect(statuses()).toEqual(["active", "quarantined", "quarantined", "quarantined"]);
    revertBatch(human, batch, made[1]!.ref);
    expect(statuses()).toEqual(["active", "deleted", "quarantined", "quarantined"]);
    advance(1000);
    const current = row(f.db, four);
    f.write({ title: "Four", body: "Edited later.", id: four, expected_rev: current.content_rev });
    revertBatch(human, batch);
    expect(statuses()).toEqual(["active", "deleted", "deleted", "conflicted"]);
    expect(row(f.db, four).body).toBe("Edited later.");
    expect(JSON.stringify(buildReviewReport(f.db))).toContain(four);

    advance(1000);
    const again = ["Five", "Six"].map((title) => f.write({ title }, f.claude).id);
    advance(1000);
    releaseBatch(human, openQuarantine(human, { client: "claude-code" }).batch_id);
    expect(again.map((id) => statusOf(f.db, id))).toEqual(["active", "active"]);
  });

  it("CH-6, FR-39: scope rollback previews first and changes the scope only once confirmed", () => {
    const root = tmp("rollback");
    const data = join(root, "data");
    const opts = ["--data-dir", data, "--config", join(root, "config.toml")];
    expect(runInit({ configPath: join(root, "config.toml"), dataDir: data, name: "node-a", role: "home" })).toBe(0);
    fakeTime();
    expect(runScope(["add", "sample-app", ...opts])).toBe(0);
    const db = openDatabase(join(data, "ctxd.db"));
    cleanups.push(() => void db.close());
    const write = (input: Out): Out => writeEntry(resolveHumanWriteContext(db), { scope: "sample-app", kind: "note", body: "Before.", request_id: newId(), ...input } as never) as Out;
    const kept = write({ title: "Kept" });
    advance(2 * HOUR_MS);
    write({ title: "Kept", body: "After.", id: kept.id, expected_rev: kept.rev });
    const added = write({ title: "Added" });
    const snapshot = (): unknown => [row(db, kept.id), row(db, added.id), count(db, "events"), count(db, "batches")];
    const before = snapshot();
    advance(1000);

    out = [];
    expect(runScope(["rollback", "sample-app", "--to", "1h", ...opts])).toBe(1);
    expect(out.join("\n")).toContain("About to revert 2 entry(ies)");
    expect(out.join("\n")).toContain("Re-run with --yes to confirm.");
    expect(snapshot()).toEqual(before);

    expect(runScope(["rollback", "sample-app", "--to", "1h", "--yes", ...opts])).toBe(0);
    expect(row(db, kept.id).body).toBe("Before.");
    expect(statusOf(db, added.id)).toBe("deleted");
  });
});

describe("briefs and search", () => {
  it("BS-1, FR-5: briefs at the three sizes are deterministic, within budget and in the section order", () => {
    const f = setup();
    fakeTime();
    f.write({ kind: "status", title: "Status", body: "Tuning the sync property tests." });
    contextHandoff(f.request(), { scope: "sample-app", action: "write", done: "Ran the sync tests.", request_id: newId() });
    f.write({ kind: "brief", title: "Sample app", body: "What this project is." });
    f.claim({ title: "Claimed task", paths: ["src/**"] });
    f.write({ kind: "convention", title: "Convention", body: "Use tabs." });
    f.write({ kind: "decision", title: "Decision", body: "Use SQLite, because it is local." });
    f.write({ scope: "_me", kind: "preference", title: "Preference", body: "Short answers." });
    f.write({ kind: "skill", title: "run-tests", body: "---\nname: run-tests\ndescription: How to run tests.\n---\nSteps." });
    f.write({ kind: "lesson", title: "Run sync tests with many seeds", body: "Sync property tests need seeds." });
    f.write({ kind: "journal", title: "Milestone", body: "First sync worked.", significance: "milestone" });
    f.write({ kind: "journal", title: "Blocked", body: "Fixture is missing.", significance: "blocker" });

    const headings = [
      "Open signals:", "Latest status:", "Latest handoff:", "Pinned brief:", "Open claims / ready tasks:", "Active conventions:",
      "Recent decisions:", "From your preferences:", "Skills:", "Relevant lessons:", "Journal highlights:",
    ];
    const order = (text: string): string[] => headings.filter((h) => text.includes(h)).sort((a, b) => text.indexOf(a) - text.indexOf(b));
    const micro = ["Open signals:", "Latest status:", "Latest handoff:", "Open claims / ready tasks:", "From your preferences:"];
    const check = (): void => {
      for (const size of ["micro", "normal", "full"] as const) {
        const first = brief(f, size);
        expect(brief(f, size), size).toEqual(first);
        expect(first.brief.length + first.notices.join(" ").length, size).toBeLessThanOrEqual(BASE_CHARS[size]);
      }
    };
    check();
    expect(order(brief(f, "micro").brief)).toEqual(micro);
    expect(order(brief(f, "normal").brief)).toEqual(headings);
    expect(order(brief(f, "full").brief)).toEqual(headings);

    // Crowded far past every budget, the same holds and the sections that stay keep their order.
    for (let i = 0; i < 60; i++) {
      f.write({ kind: "convention", title: `Convention ${i}`, body: `Rule ${i} ${"x".repeat(180)}.` });
      f.write({ kind: "decision", title: `Decision ${i}`, body: `Choice ${i} ${"y".repeat(180)}.` });
      f.write({ scope: "_me", kind: "preference", title: `Preference ${i}`, body: `Taste ${i} ${"z".repeat(180)}.` });
    }
    check();
    for (const size of ["micro", "normal", "full"] as const) {
      const got = order(brief(f, size).brief);
      expect(got, size).toEqual(headings.filter((h) => got.includes(h)));
    }
  });

  it("BS-4, FR-6: full-text search ranks by relevance, recency and kind, with a snippet around the match", async () => {
    const f = setup();
    const at = fakeTime("2026-01-01T00:00:00Z");
    const older = f.write({ title: "Retry", body: "Retry the otter upload." });
    vi.setSystemTime(at + 100 * DAY_MS);
    const newer = f.write({ title: "Retry", body: "Retry the otter upload." });
    const decision = f.write({ kind: "decision", title: "Retry", body: "Retry the otter upload." });
    const refs = async (query: string): Promise<string[]> => (await search(f, { scope: "sample-app", query })).map((r) => r.ref);
    expect(await refs("otter")).toEqual([decision.ref, newer.ref, older.ref]); // kind, then recency

    const strong = f.write({ title: "Badger badger", body: "badger badger badger badger." });
    const weak = f.write({ title: "Misc", body: `${"filler ".repeat(200)}badger ${"tail ".repeat(200)}` });
    expect(await refs("badger")).toEqual([strong.ref, weak.ref]);
    const snippet = (await search(f, { scope: "sample-app", query: "badger" })).find((r) => r.ref === weak.ref)!.snippet as string;
    expect(snippet).toContain("badger");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.length).toBeLessThan(400);
  });

  it("BS-4, NFR-3: search builds a snippet only for the results it returns, not for every match", async () => {
    const f = setup();
    for (let i = 0; i < 30; i++) f.write({ title: `Note ${i}`, body: `The otter upload number ${i}.` });
    const prepare = vi.spyOn(f.db, "prepare");
    const results = await search(f, { scope: "sample-app", query: "otter", limit: 3 });
    expect(results).toHaveLength(3);
    for (const r of results) expect(r.snippet).toContain("otter");
    expect(prepare.mock.calls.filter(([sql]) => sql.includes("snippet(entries_fts"))).toHaveLength(3);
  });

  it("BS-8: every entry has a summary line, the agent's or the body's first sentence, and search and lists use it", async () => {
    const f = setup();
    const derived = f.write({ kind: "status", title: "Derived", body: "The heron build is green. Much more detail follows." });
    const written = f.write({ kind: "convention", title: "Written", summary: "Heron names are lower case.", body: "A long explanation of heron naming." });
    const expected = new Map([
      [derived.ref, "The heron build is green."],
      [written.ref, "Heron names are lower case."],
    ]);
    const results = await search(f, { scope: "sample-app", query: "heron" });
    expect(new Map(results.map((r) => [r.ref, r.summary]))).toEqual(expected);
    const listed = await search(f, { scope: "sample-app", query: "*" });
    expect(new Map(listed.map((r) => [r.ref, r.snippet]))).toEqual(expected);
    const folder = JSON.stringify(contextGet(f.request(), { ids: ["ctxd://sample-app/conventions/"], related: false, max_tokens: 3000 }));
    expect(folder).toContain("Heron names are lower case.");
    expect(folder).not.toContain("A long explanation");
    const text = brief(f).brief;
    for (const summary of expected.values()) expect(text).toContain(`- ${summary}`);
    expect(text).not.toContain("Much more detail");
  });

  it("BS-9, FR-29: a lesson is proposed by default and surfaced by relevance in search and in briefs", async () => {
    const f = setup();
    const agent = f.write({ kind: "lesson", title: "Agent lesson", body: "Pelican." }, f.codex);
    expect(agent.status).toBe("proposed");
    expect(brief(f).brief).not.toContain("Agent lesson");
    const relevant = f.write({ kind: "lesson", title: "Sync tests need seeds", body: "Run property tests for sync with many seeds." });
    f.write({ kind: "lesson", title: "Icons must be square", body: "Export artwork square." });
    f.write({ kind: "status", title: "Status", body: "Writing sync property tests." });
    const section = brief(f).brief.split("Relevant lessons:\n")[1]?.split("\n\n")[0];
    expect(section).toBe("- Sync tests need seeds");
    expect((await search(f, { scope: "sample-app", query: "sync seeds", kinds: ["lesson"] }))[0]?.ref).toBe(relevant.ref);
  });

  it("BS-18: search takes path, since and until, and every result carries its path", async () => {
    const f = setup();
    const now = fakeTime();
    vi.setSystemTime(now - 30 * DAY_MS);
    const old = f.write({ kind: "decision", title: "Old choice", body: "Ibis." });
    vi.setSystemTime(now);
    const recent = f.write({ kind: "convention", title: "New rule", body: "Ibis." });
    const find = async (extra: Out): Promise<string[]> => (await search(f, { scope: "sample-app", query: "ibis", ...extra })).map((r) => r.ref).sort();
    expect(await find({})).toEqual([old.ref, recent.ref].sort());
    expect(await find({ since: "7d" })).toEqual([recent.ref]);
    expect(await find({ until: "7d" })).toEqual([old.ref]);
    expect(await find({ since: "2026-03-01", until: "2026-04-15" })).toEqual([old.ref]);
    expect(await find({ path: "ctxd://sample-app/decisions/" })).toEqual([old.ref]);
    for (const query of ["ibis", "*"]) {
      for (const r of await search(f, { scope: "sample-app", query })) expect(r.path).toMatch(/^ctxd:\/\/sample-app\/(decisions|conventions)\/./);
    }
  });

  it("BS-20: tool responses and injected briefs are metered locally, and ctxd stats reports them", async () => {
    const f = setup();
    f.write({ kind: "status", title: "Status", body: "Ibis." });
    f.db.prepare("INSERT INTO persona_tokens (token_hash, client_id, pools, node_id, created_at) VALUES (?, ?, '[\"pool-dev\"]', ?, ?)").run(sha256Hex("persona"), f.codex, f.nodeId, new Date().toISOString());
    const events = count(f.db, "events"); // before anything is metered
    const server = await startServer({ db: f.db, nodeId: f.nodeId, listen: "127.0.0.1:0" });
    cleanups.push(() => server.close());
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer persona", connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "context_search", arguments: { scope: "sample-app", query: "ibis" } } }),
    });
    const body = await res.text();
    const text = (JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body) as Out).result.content[0].text as string;
    const injected = (await hook(f, "session-start", { source: "startup" }))!.text!;
    const metrics = f.db.prepare("SELECT tool, chars, est_tokens FROM tool_metrics ORDER BY tool").all() as Out[];
    expect(metrics.map((m) => [m.tool, m.chars])).toEqual([
      ["context_search", text.length],
      ["hook:session-start", injected.length],
    ]);
    expect(metrics.every((m) => m.est_tokens > 0)).toBe(true);
    out = [];
    expect(runStats(["--data-dir", f.dir])).toBe(0);
    expect(out.join("\n")).toContain("context_search");
    expect(out.join("\n")).toContain("hook:session-start");
    expect(count(f.db, "events")).toBe(events); // local only: neither metering nor reporting adds anything to replicate
  });
});

describe("feature flags", () => {
  it("FF-2: the registry default, then the config file, then the environment, per machine and never synced", () => {
    const node = () => {
      const root = tmp("flags");
      const configPath = join(root, "config.toml");
      expect(runInit({ configPath, dataDir: join(root, "data"), name: "node-a", role: "home" })).toBe(0);
      return { configPath, db: join(root, "data", "ctxd.db") };
    };
    const a = node();
    const b = node();
    const nudge = (configPath: string, env: NodeJS.ProcessEnv = {}): [boolean, string] => {
      const found = resolveFlagsDetailed(parse(readFileSync(configPath, "utf8")) as never, env).find((r) => r.def.name === "hooks.nudge")!;
      return [found.value, found.source];
    };
    const events = (path: string): unknown[] => {
      const db = openDatabase(path);
      try {
        return db.prepare("SELECT event_id, payload FROM events").all();
      } finally {
        db.close();
      }
    };
    const before = events(a.db);
    expect(nudge(a.configPath)).toEqual([true, "default"]);
    expect(setFlag(a.configPath, "hooks.nudge", false)).toBe(0);
    expect(nudge(a.configPath)).toEqual([false, "config"]);
    expect(nudge(a.configPath, { CTXD_FEATURE_HOOKS_NUDGE: "1" })).toEqual([true, "environment"]);
    expect(nudge(b.configPath)).toEqual([true, "default"]);
    // A flag change writes no event, so there is nothing a peer could receive.
    expect(events(a.db)).toEqual(before);
  });
});

describe("replication", () => {
  it("RP-10: a lost machine's sync access is revoked from the hub", async () => {
    const root = tmp("revoke");
    const configPath = join(root, "config.toml");
    const opts = ["--data-dir", join(root, "data"), "--config", configPath];
    expect(runInit({ configPath, dataDir: join(root, "data"), name: "hub", role: "home" })).toBe(0);
    expect(await runNode(["add-peer", "laptop", "http://127.0.0.1:1", "--role", "roaming", "--insecure-unbound", ...opts])).toBe(0);
    const token = readFileSync(join(root, "tokens", "peer-laptop.token"), "utf8").trim();
    const db = openDatabase(join(root, "data", "ctxd.db"));
    cleanups.push(() => void db.close());
    const nodeId = (db.prepare("SELECT node_id FROM nodes").get() as { node_id: string }).node_id;
    const server = await startSyncServer({ db, nodeId, listen: "127.0.0.1:0" });
    cleanups.push(() => server.close());
    const call = async (path: string): Promise<number> =>
      (
        await fetch(`http://127.0.0.1:${server.port}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}`, connection: "close" },
          body: JSON.stringify({ node: newId(), vector: {}, limit: 10 }),
        })
      ).status;
    expect(await call("/v1/pull")).toBe(200);
    expect(await runNode(["revoke", "laptop", ...opts])).toBe(0);
    expect(await call("/v1/pull")).toBe(401);
    expect(await call("/v1/notify")).toBe(401);
  });

  it("RP-16: a vector replicates as an event tagged with model and dimension, under its entry's replication policy", async () => {
    const f = setup();
    f.db.prepare("UPDATE scopes SET replication = 'home' WHERE scope_id = ?").run(f.other);
    const shared = f.write({ title: "Shared", body: "Shared body." });
    const homeOnly = f.write({ scope: "project-b", title: "Home only", body: "Home body." });
    // A different vector for each entry's text, so that a lost, changed or swapped one shows.
    const vectorOf = (text: string): number[] => Array.from({ length: EMBEDDING_DIM }, (_, i) => text.charCodeAt(i % text.length) / 256);
    const embedder: Embedder = { embed: async (text) => vectorOf(text) };
    await embedPendingEntries(f.as(f.human), tmp("model"), 20, async () => embedder);
    const served = (role: "home" | "roaming"): Out[] => servePull(f.db, role, { node: newId(), vector: {}, limit: 500 }).events as Out[];
    for (const [role, ids] of [["home", [shared.id, homeOnly.id]], ["roaming", [shared.id]]] as const) {
      const events = served(role);
      const vectors = events.filter((e) => e.part === "embedding");
      expect(vectors.map((e) => e.entryId).sort(), role).toEqual([...ids].sort());
      for (const v of vectors) {
        expect(v.payload).toMatchObject({ model_id: FULL_MODEL_ID, dim: EMBEDDING_DIM });
        expect(v.scopeId).toBe(events.find((e) => e.part === "content" && e.entryId === v.entryId)!.scopeId);
      }
    }

    // Each receiving node stores and indexes the vectors its role may have, unchanged.
    const sharedVector = { entry_id: shared.id, model_id: FULL_MODEL_ID, dim: EMBEDDING_DIM, rev: shared.rev, vector: vectorOf("Shared\n\nShared body.") };
    const homeVector = { entry_id: homeOnly.id, model_id: FULL_MODEL_ID, dim: EMBEDDING_DIM, rev: homeOnly.rev, vector: vectorOf("Home only\n\nHome body.") };
    for (const [role, expected] of [["home", [sharedVector, homeVector]], ["roaming", [sharedVector]]] as const) {
      const peer = setup(`${role}-peer`);
      pull(f, peer, role);
      const received = peer.db.prepare("SELECT entry_id, model_id, dim, rev, vector FROM embeddings").all() as Out[];
      const byId = (a: Out, b: Out): number => (a.entry_id < b.entry_id ? -1 : 1);
      expect(received.map((r) => ({ ...r, vector: JSON.parse(r.vector) })).sort(byId), role).toEqual([...expected].sort(byId));
      for (const { entry_id, vector } of expected) expect(vecSearch(peer.db, vector, 1, FULL_MODEL_ID).map((m) => m.entryId), role).toEqual([entry_id]);
    }
  });
});
