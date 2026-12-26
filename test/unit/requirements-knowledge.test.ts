import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "smol-toml";
import { resolveSessionPersona } from "../../src/access/persona.js";
import { assembleBrief } from "../../src/brief/assemble.js";
import { resolveHumanWriteContext } from "../../src/cli/common.js";
import { run as runClient } from "../../src/cli/client.js";
import { run as runGrant } from "../../src/cli/grant.js";
import { run as runGrep } from "../../src/cli/grep.js";
import { run as runImport } from "../../src/cli/import.js";
import { runInit } from "../../src/cli/init.js";
import { run as runLs } from "../../src/cli/ls.js";
import { launcherScope, launcherToken } from "../../src/cli/mcp.js";
import { run as runOpen } from "../../src/cli/open.js";
import { issuePersona, preferPersona } from "../../src/cli/persona.js";
import { run as runPool } from "../../src/cli/pool.js";
import { run as runRead } from "../../src/cli/read.js";
import { runRemember } from "../../src/cli/remember.js";
import { run as runScope } from "../../src/cli/scope.js";
import { run as runSkills } from "../../src/cli/skills.js";
import { printShow } from "../../src/cli/show.js";
import { run as runTree } from "../../src/cli/tree.js";
import { sha256Hex } from "../../src/core/hash.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { KINDS, ME_SCOPE_ID, RELATION_TYPES, SIGNIFICANCES, type Kind, type Status } from "../../src/core/kinds.js";
import { syncMirror } from "../../src/mirror/markdown.js";
import type { RequestContext } from "../../src/server/context.js";
import { startServer } from "../../src/server/mcp.js";
import { syncSkillsForClient } from "../../src/skills/sync.js";
import { openDatabase } from "../../src/store/db.js";
import { openQuarantine } from "../../src/store/hygiene.js";
import { resolveEntry } from "../../src/store/review.js";
import { findTidyCandidates, applyTidyFinding } from "../../src/store/tidy.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent } from "../../src/sync/apply.js";
import { contextClaim } from "../../src/tools/claim.js";
import { contextFlag } from "../../src/tools/flag.js";
import { contextGet } from "../../src/tools/get.js";
import { contextClaimInput, contextSearchInput, contextWriteInput } from "../../src/tools/schemas.js";
import { contextSearch } from "../../src/tools/search.js";

/**
 * Requirement ids (not acceptance criteria) of the knowledge model, access, filesystem view,
 * skills and memory PRDs that no other test proved as a whole (#396).
 */

type Out = Record<string, any>;
const DAY_MS = 86_400_000;
const KEYCHAIN = Symbol.for("ctxd.testKeychainExec");

let out: string[] = [];
const temp: string[] = [];

function tmp(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ctxd-req-${label}-`));
  temp.push(dir);
  return dir;
}

beforeEach(() => {
  out = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete (globalThis as Record<symbol, unknown>)[KEYCHAIN];
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A node with `_me`, the `_me.pool-dev` profile, two projects, the human and one agent in pool-dev. */
function setup(nodeName = "node-a", ids?: { app: string }) {
  const dir = tmp("db");
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  const at = new Date().toISOString();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, nodeName, at);
  const scope = (name: string, kind = "project", id: string = newId(), owner: string | null = null): string => {
    db.prepare("INSERT INTO scopes (scope_id, name, kind, owner, created_at) VALUES (?, ?, ?, ?, ?)").run(id, name, kind, owner, at);
    return id;
  };
  scope("_me", "me", ME_SCOPE_ID);
  const profile = scope("_me.pool-dev", "profile", newId(), "pool-dev");
  const app = scope("sample-app", "project", ids?.app);
  const hidden = scope("private-a");
  const client = (name: string, vendor: string): string => {
    const id = newId();
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, vendor, nodeId, newId(), at);
    return id;
  };
  const human = client("human", "human");
  const agent = client("codex", "openai");
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(at);
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agent}`);
  for (const id of [app, profile]) db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(id);

  const clock = new HlcClock(nodeId, () => Date.now()); // follows vi.setSystemTime
  const as = (clientId: string): WriteContext => ({ db, clock, nodeId, clientId, assumedPools: ["pool-dev"] });
  const request = (clientId = agent, pools: string[] = ["pool-dev"]): RequestContext => ({
    db,
    clock,
    nodeId,
    clientId,
    clientName: clientId === human ? "human" : "codex",
    vendor: clientId === human ? "human" : "openai",
    assumedPools: pools,
  });
  const write = (input: Out, clientId = human): { id: string; ref: string; rev: string; status: string } => {
    const result = writeEntry(as(clientId), { scope: "sample-app", kind: "note", body: "Body.", request_id: newId(), ...input } as never);
    if ("held" in result) throw new Error(`unexpected hold: ${result.message}`);
    return result;
  };
  return { dir, db, nodeId, app, hidden, profile, human, agent, clock, as, request, write };
}

const skillBody = (name: string): string => `---\nname: ${name}\ndescription: How to run ${name}.\n---\nSteps.`;

const row = (db: Database.Database, id: string): Out => db.prepare("SELECT * FROM entries WHERE entry_id = ?").get(id) as Out;

describe("knowledge model", () => {
  it("KM-1: every entry kind gets its default status and mutability, whether an agent or the human writes it", () => {
    const f = setup();
    // PRD knowledge model section 3: kind, default status from an agent, editable after creation.
    const table: [Kind, Status, boolean][] = [
      ["brief", "proposed", true],
      ["status", "active", true],
      ["decision", "proposed", false],
      ["convention", "proposed", true],
      ["fact", "proposed", true],
      ["lesson", "proposed", true],
      ["handoff", "active", false],
      ["task", "active", true],
      ["pointer", "active", false],
      ["note", "active", true],
      ["preference", "proposed", true],
      ["skill", "proposed", true],
      ["journal", "active", false],
    ];
    expect(table.map(([kind]) => kind).sort()).toEqual([...KINDS].sort());
    for (const [kind, status, editable] of table) {
      for (const [writer, expected] of [[f.agent, status], [f.human, "active"]] as const) {
        const title = kind === "skill" ? `skill-${writer === f.agent ? "agent" : "human"}` : `A ${kind} by ${writer}`;
        const body = kind === "skill" ? skillBody(title) : "Body.";
        const made = f.write({ kind, title, body }, writer);
        expect([kind, made.status]).toEqual([kind, expected]);
        const update = (): unknown => f.write({ kind, title, body: `${body}\nMore.`, id: made.id, expected_rev: made.rev }, f.human);
        if (editable) expect(update).not.toThrow();
        else expect(update).toThrow(/cannot be updated/);
      }
    }
    for (const significance of SIGNIFICANCES) {
      const made = f.write({ kind: "journal", title: `Event ${significance}`, significance }, f.agent);
      expect([significance, made.status]).toEqual([significance, significance === "decision" ? "proposed" : "active"]);
    }
  });

  it("KM-2: content, status, relations and claim are versioned on their own, and a concurrency check looks only at its part", () => {
    const f = setup();
    const target = f.write({ title: "Target" });
    const task = f.write({ kind: "task", title: "Build cache", links: [{ type: "relates_to", ref: target.ref }] });
    // The create set the content and status parts; its link then moved the relations part on its own.
    const made = row(f.db, task.id);
    expect(made.status_rev).toBe(made.content_rev);
    expect(made.relations_rev).toMatch(/^2-/);
    const parts = (): Out => {
      const e = row(f.db, task.id);
      const lease = f.db.prepare("SELECT claim_hlc FROM leases WHERE task_id = ?").get(task.id) as { claim_hlc: string } | undefined;
      return { content: e.content_rev, status: e.status_rev, relations: e.relations_rev, claim: lease?.claim_hlc ?? null };
    };
    /** Which parts `change` moved. */
    const moved = (change: () => unknown): string[] => {
      const before = parts();
      change();
      const after = parts();
      return Object.keys(after).filter((part) => after[part] !== before[part]);
    };
    const update = (expected_rev: string, extra: Out = {}): unknown => f.write({ kind: "task", title: "Build cache", id: task.id, expected_rev, ...extra });

    expect(moved(() => contextClaim(f.request(), contextClaimInput.parse({ scope: "sample-app", action: "claim", task_id: task.id })))).toEqual(["claim"]);
    // The claim did not move the content revision, so an update based on the first read still applies.
    expect(moved(() => update(task.rev, { body: "Second." }))).toEqual(["content"]);
    const second = parts().content as string;
    expect(moved(() => contextFlag(f.request(), { ref: task.ref, problem: "stale", reason: "check", request_id: newId() } as never))).toEqual(["status"]);
    // Neither did the status change.
    expect(moved(() => update(second, { body: "Third." }))).toEqual(["content"]);
    expect(moved(() => expect(() => update(task.rev, { body: "Stale." })).toThrow(/changed since you read it/))).toEqual([]);

    // Across machines: changes to different parts merge, and two changes to one part conflict.
    const ids = { app: newId() };
    const a = setup("node-a", ids);
    const b = setup("node-b", ids);
    const vectors = new Map<Database.Database, Record<string, number>>();
    const pull = (from: typeof a, to: typeof a): void => {
      const vector = vectors.get(to.db) ?? {};
      for (;;) {
        const res = servePull(from.db, "home", { node: to.nodeId, vector, limit: 500 });
        for (const event of res.events) {
          if ("sealed" in event) throw new Error("unexpected sealed event");
          applyEvent(to.db, event);
        }
        Object.assign(vector, res.through);
        if (!res.more) break;
      }
      vectors.set(to.db, vector);
    };
    const shared = a.write({ kind: "task", title: "Shared task" });
    pull(a, b);
    const edit = (n: typeof a, rev: string, body: string): { rev: string } => n.write({ kind: "task", title: "Shared task", body, id: shared.id, expected_rev: rev });
    contextFlag(a.request(a.human), { ref: shared.ref, problem: "stale", reason: "check", request_id: newId() } as never);
    const onB = edit(b, shared.rev, "Edited on B.");
    contextClaim(b.request(b.human), contextClaimInput.parse({ scope: "sample-app", action: "claim", task_id: shared.id }));
    pull(a, b);
    pull(b, a);
    for (const n of [a, b]) {
      expect(row(n.db, shared.id)).toMatchObject({ status: "flagged", body: "Edited on B." });
      expect(n.db.prepare("SELECT state FROM leases WHERE task_id = ?").get(shared.id)).toEqual({ state: "active" });
      expect(n.db.prepare("SELECT * FROM entry_siblings").all()).toEqual([]);
    }
    edit(a, onB.rev, "A again.");
    edit(b, onB.rev, "B again.");
    pull(a, b);
    pull(b, a);
    for (const n of [a, b]) expect(n.db.prepare("SELECT part FROM entry_siblings").all()).toEqual([{ part: "content" }]);
  });

  it("KM-4: exactly the eight relation types are accepted, and context_get returns each one hop away in both directions", () => {
    const f = setup();
    const types = ["supersedes", "implements", "derived_from", "blocks", "relates_to", "points_to", "caused", "resolved"];
    expect([...RELATION_TYPES]).toEqual(types);
    const input = (type: string): Out => ({ scope: "sample-app", kind: "note", title: "t", body: "b", request_id: newId(), links: [{ type, ref: "file:src/db.ts" }] });
    for (const type of types) expect(contextWriteInput.safeParse(input(type)).success).toBe(true);
    for (const type of ["depends_on", "Implements", ""]) expect(contextWriteInput.safeParse(input(type)).success).toBe(false);

    const center = f.write({ title: "Center" });
    const far = f.write({ title: "Far" });
    const near = f.write({ title: "Near", links: [{ type: "relates_to", ref: far.ref }] });
    const inbound = types.map((type) => f.write({ title: `In ${type}`, links: [{ type, ref: center.ref }] }, f.agent));
    const source = f.write({ title: "Source", links: types.map((type) => ({ type, ref: near.ref })) }, f.agent);
    const get = (id: string, related: boolean): Out => (contextGet(f.request(), { ids: [id], related, max_tokens: 8000 }) as { entries: Out[] }).entries[0]!;

    const byType = (list: Out[]): string[] => list.map((r) => `${r.direction} ${r.type} ${r.ref}`).sort();
    expect(byType(get(center.id, true).related)).toEqual(types.map((type, i) => `inbound ${type} ${inbound[i]!.ref}`).sort());
    // Outbound: every type is listed, and `far`, two hops from the source, is not.
    const fromSource = get(source.id, true);
    expect(fromSource.links.map((l: Out) => l.type)).toEqual(types);
    expect([...new Set(fromSource.related.map((r: Out) => `${r.direction} ${r.ref}`))]).toEqual([`outbound ${near.ref}`]);
    expect(get(center.id, false)).not.toHaveProperty("related");
  });
});

describe("persona pools and access", () => {
  it("PA-9: agents get no tool or route that changes pools, grants, members or tags, and every change is the human client's", async () => {
    const root = tmp("pa9");
    const opts = ["--data-dir", join(root, "data"), "--config", join(root, "config.toml")];
    expect(runInit({ configPath: join(root, "config.toml"), dataDir: join(root, "data"), name: "air", role: "home" })).toBe(0);
    const cli = [
      () => runScope(["add", "sample-app", ...opts]),
      () => runClient(["add", "codex", "--vendor", "openai", ...opts]),
      () => runPool(["create", "pool-dev", ...opts]),
      () => runPool(["grant", "pool-dev", "sample-app", "--level", "write", ...opts]),
      () => runPool(["add-member", "pool-dev", "codex", ...opts]),
      () => runPool(["add-member", "pool-dev", "--tag", "coding", ...opts]),
      () => runClient(["tag", "codex", "coding", ...opts]),
      () => runGrant(["codex", "sample-app", "--level", "read", "--for", "2h", ...opts]),
      () => runPool(["remove-member", "pool-dev", "codex", ...opts]),
      () => runPool(["revoke", "pool-dev", "sample-app", ...opts]),
    ];
    for (const command of cli) expect(await command()).toBe(0);

    const db = openDatabase(join(root, "data", "ctxd.db"));
    try {
      const human = resolveHumanWriteContext(db);
      const authors = db.prepare("SELECT DISTINCT client_id FROM events WHERE op = 'acl'").all();
      expect(authors).toEqual([{ client_id: human.clientId }]);

      const token = newId();
      db.prepare("UPDATE clients SET token_hash = ? WHERE name = 'codex'").run(sha256Hex(token));
      const access = (): string =>
        JSON.stringify(["pools", "pool_grants", "pool_members", "client_grants", "clients"].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
      const before = access();
      const server = await startServer({ db, nodeId: human.nodeId, listen: "127.0.0.1:0" });
      try {
        const post = async (path: string, method: string, params?: Out): Promise<{ status: number; body: string }> => {
          const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, connection: "close" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          });
          return { status: res.status, body: await res.text() };
        };
        /** The JSON-RPC message of an /mcp reply, sent as plain JSON or as an SSE data line. */
        const rpc = async (method: string, params?: Out): Promise<Out> => {
          const { body } = await post("/mcp", method, params);
          return JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body) as Out;
        };
        // Every advertised name, whatever it looks like.
        const names = ((await rpc("tools/list")).result.tools as Out[]).map((t) => t.name as string);
        expect(names.sort()).toEqual(["context_brief", "context_claim", "context_flag", "context_get", "context_handoff", "context_search", "context_write"]);
        // Arguments a real tool would accept, so only the name can be the reason for the refusal.
        const calls: [string, Out][] = [
          ["pool_create", { name: "pool-ops" }],
          ["pool_grant", { pool: "pool-dev", scope: "sample-app", level: "write" }],
          ["pool_add_member", { pool: "pool-dev", client: "codex" }],
          ["client_grant", { client: "codex", scope: "sample-app", level: "write", for: "2h" }],
          ["client_tag", { client: "codex", tag: "ops" }],
        ];
        for (const [name, args] of calls) {
          const { result } = await rpc("tools/call", { name, arguments: args });
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result.content)).toContain(`Unknown tool: ${name}`);
        }
        for (const path of ["/pool", "/grant", "/client/tag", "/v1/acl"]) expect((await post(path, "pool_grant")).body).toMatch(/error/);
      } finally {
        await server.close();
      }
      expect(access()).toBe(before);
    } finally {
      db.close();
    }
  });

  it("PA-17: the launcher picks the persona from local bindings, keeps names out of the repository, and refuses ambiguity with a notice", async () => {
    const root = tmp("pa17");
    const configPath = join(root, "config.toml");
    const opts = ["--data-dir", join(root, "data"), "--config", configPath];
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const gitConfig = '[remote "origin"]\n\turl = git@example.com:sample/sample-app.git\n';
    writeFileSync(join(repo, ".git", "config"), gitConfig);
    const keychain = new Map<string, string>();
    (globalThis as Record<symbol, unknown>)[KEYCHAIN] = (args: readonly string[], secret?: string) => {
      const account = args[args.indexOf("-a") + 1]!;
      if (args[0] === "add-generic-password") keychain.set(account, secret!);
      else if (!keychain.has(account)) throw new Error("not found");
      return `${keychain.get(account) ?? ""}\n`;
    };

    expect(runInit({ configPath, dataDir: join(root, "data"), name: "air", role: "home" })).toBe(0);
    expect(runScope(["add", "sample-app", ...opts])).toBe(0);
    expect(runScope(["bind", "sample-app", "--repo", "example.com/sample/sample-app", ...opts])).toBe(0);
    expect(runClient(["add", "claude-code", "--vendor", "anthropic", ...opts])).toBe(0);
    for (const pool of ["pool-dev", "pool-ops"]) {
      expect(await runPool(["create", pool, ...opts])).toBe(0);
      expect(await runPool(["add-member", pool, "claude-code", ...opts])).toBe(0);
    }
    expect(await runPool(["grant", "pool-dev", "sample-app", "--level", "write", ...opts])).toBe(0);

    const db = openDatabase(join(root, "data", "ctxd.db"));
    try {
      const { client_id: id } = db.prepare("SELECT client_id FROM clients WHERE name = 'claude-code'").get() as { client_id: string };
      const { node_id: nodeId } = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string };
      const poolId = (name: string): string => (db.prepare("SELECT pool_id FROM pools WHERE name = ?").get(name) as { pool_id: string }).pool_id;
      for (const pool of ["pool-dev", "pool-ops"]) expect(issuePersona(db, nodeId, "claude-code", [pool])).toBe(0);
      const launch = (env: NodeJS.ProcessEnv = {}): { token: string; assumedPools: string[]; notices: string[] } => {
        const scope = launcherScope(db, undefined, {}, [], env, repo);
        return launcherToken(db, configPath, { id, name: "claude-code" }, { ctxdPool: env.CTXD_POOL, scope });
      };

      expect(launch()).toMatchObject({ assumedPools: [poolId("pool-dev")], token: keychain.get(`claude-code/${poolId("pool-dev")}`), notices: [] });

      expect(await runPool(["grant", "pool-ops", "sample-app", "--level", "read", ...opts])).toBe(0);
      const ambiguous = launch();
      expect(ambiguous.assumedPools).toEqual([]);
      expect(ambiguous.token).toBe(readFileSync(join(root, "tokens", "claude-code.token"), "utf8").trim());
      expect(ambiguous.notices).toEqual([expect.stringMatching(/2 pools grant "sample-app".*_me-only.*ctxd persona prefer/)]);
      expect(resolveSessionPersona(db, id, { scope: "sample-app" }).assumedPools).toEqual([]);

      expect(launch({ CTXD_POOL: "pool-ops" }).assumedPools).toEqual([poolId("pool-ops")]);
      expect(preferPersona(db, "claude-code", "sample-app", "pool-ops")).toBe(0);
      expect(launch()).toMatchObject({ assumedPools: [poolId("pool-ops")], notices: [] });
    } finally {
      db.close();
    }
    expect(readdirSync(repo, { recursive: true }).sort()).toEqual([".git", join(".git", "config")]);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).toBe(gitConfig);
  });

  it("PA-19: links, related entries, supersession, notices and references never reveal an unreadable target", () => {
    const f = setup();
    const secretOld = f.write({ scope: "private-a", kind: "decision", title: "Hidden choice", body: "Hidden body one." });
    const secretNew = f.write({ scope: "private-a", kind: "decision", title: "Hidden replacement", body: "Hidden body two.", supersedes: secretOld.ref });
    const open = f.write({ kind: "decision", title: "Open choice" });
    f.write({ scope: "private-a", kind: "decision", title: "Hidden successor", body: "Hidden body three.", supersedes: open.ref });
    const task = f.write({ kind: "task", title: "Do the work", links: [{ type: "implements", ref: secretOld.ref }] });
    f.write({ scope: "private-a", title: "Hidden inbound", links: [{ type: "relates_to", ref: task.ref }] });
    contextClaim(f.request(), contextClaimInput.parse({ scope: "sample-app", action: "claim", task_id: task.id }));

    const get = (id: string): Out => contextGet(f.request(), { ids: [id], related: true, max_tokens: 8000 }) as Out;
    const traversals = {
      linksAndRelated: get(task.ref),
      supersessionChain: get(open.ref),
      brief: assembleBrief(f.request(), { scope: "sample-app", size: "full" }) as Out,
    };
    expect(traversals.linksAndRelated.entries[0].links).toEqual([{ ref: secretOld.ref, restricted: true }]);
    expect(traversals.linksAndRelated.entries[0].related).toContainEqual({ ref: secretOld.ref, restricted: true });
    expect(traversals.supersessionChain.entries[0].superseded_by).toEqual({ ref: expect.stringMatching(/^ctxd:private-a\//), restricted: true });
    expect(traversals.brief.notices.join(" ")).toContain(`implements ${secretOld.ref}, which was superseded by ${secretNew.ref}.`);
    expect(JSON.stringify(traversals)).not.toMatch(/Hidden/);
    // Resolving a reference, a superseded one included, returns no entry.
    for (const ref of [secretOld.ref, secretNew.ref]) {
      const resolved = get(ref);
      expect(resolved.entries).toEqual([]);
      expect(JSON.stringify(resolved)).not.toMatch(/Hidden/);
    }
  });
});

describe("filesystem view", () => {
  it("FS-5: ctxd ls, tree, read, grep and open each work on the ctxd:// tree", async () => {
    const f = setup();
    const made = f.write({ kind: "lesson", title: "Rollback plan", body: "Use a blue-green rollback." });
    const mirrorDir = tmp("mirror");
    const configPath = join(f.dir, "config.toml");
    writeFileSync(configPath, stringify({ node: { name: "air", role: "home", data_dir: f.dir }, mirror: { dir: mirrorDir }, features: { mirror: true } }));
    syncMirror(f.as(f.human), mirrorDir);
    const opts = ["--data-dir", f.dir, "--config", configPath];
    const printed = async (command: () => number | Promise<number>): Promise<string> => {
      out = [];
      expect(await command()).toBe(0);
      return out.join("\n");
    };

    const listing = await printed(() => runLs(["ctxd://sample-app/lessons/", "--data-dir", f.dir]));
    const path = /ctxd:\/\/sample-app\/lessons\/rollback-plan-\w+\.md/.exec(listing)![0];
    expect(await printed(() => runTree(["ctxd://sample-app", "--data-dir", f.dir]))).toContain("ctxd://sample-app/lessons/");
    expect(await printed(() => runRead([path, "--data-dir", f.dir]))).toContain("Use a blue-green rollback.");
    expect(await printed(() => runGrep(["blue-green", "ctxd://sample-app/", ...opts]))).toContain(path);

    const opened = join(f.dir, "opened.txt");
    const editor = join(f.dir, "editor.sh");
    writeFileSync(editor, `#!/bin/sh\ncat "$1" > "${opened}"\n`);
    chmodSync(editor, 0o700);
    vi.stubEnv("EDITOR", editor);
    expect(runOpen([path, "--config", configPath])).toBe(0);
    expect(readFileSync(opened, "utf8")).toContain("Use a blue-green rollback.");
    expect(readFileSync(opened, "utf8")).toContain(made.ref);
  });

  it("FS-8: ctxd import brings in a folder of Markdown as proposed entries, even where the import client may write", () => {
    const root = tmp("fs8");
    const configPath = join(root, "config.toml");
    const opts = ["--scope", "sample-app", "--data-dir", join(root, "data"), "--config", configPath];
    expect(runInit({ configPath, dataDir: join(root, "data"), name: "air", role: "home" })).toBe(0);
    expect(runScope(["add", "sample-app", "--data-dir", join(root, "data"), "--config", configPath])).toBe(0);
    const folder = (name: string, files: Record<string, string>): string => {
      const dir = join(root, name);
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(join(dir, file, ".."), { recursive: true });
        writeFileSync(join(dir, file), text);
      }
      return dir;
    };
    const entries = (): Out[] => {
      const db = openDatabase(join(root, "data", "ctxd.db"));
      try {
        return db.prepare("SELECT title, kind, status, approved_by FROM entries ORDER BY title").all() as Out[];
      } finally {
        db.close();
      }
    };
    const first = folder("first", {
      "alpha.md": "# Alpha\n\nA note.\n",
      "nested/deeper/beta.md": "---\nkind: handoff\nstatus: active\n---\n# Beta\n\nDone.\n",
      "nested/ignored.txt": "not Markdown",
    });
    expect(runImport([first, ...opts])).toBe(0);
    expect(entries()).toEqual([
      { title: "Alpha", kind: "note", status: "proposed", approved_by: null },
      { title: "Beta", kind: "handoff", status: "proposed", approved_by: null },
    ]);

    // A write grant the human gave the import client is kept, and the entries are still proposed.
    expect(runGrant(["import", "sample-app", "--level", "write", "--for", "2h", "--data-dir", join(root, "data"), "--config", configPath])).toBe(0);
    expect(runImport([folder("second", { "gamma.md": "# Gamma\n\nAnother note.\n" }), ...opts])).toBe(0);
    expect(entries()[2]).toEqual({ title: "Gamma", kind: "note", status: "proposed", approved_by: null });
  });
});

describe("skills", () => {
  // Part of SK-5 only, so the id is not in the title: an agent's edit of an approved skill is synced unreviewed.
  it("ctxd skills sync installs only active _me skills, and narrowing include_scopes removes just those files", () => {
    const root = tmp("sync-cli");
    const home = tmp("sync-home");
    vi.stubEnv("HOME", home);
    expect(homedir()).toBe(home); // the CLI writes under the home directory: never the real one
    const configPath = join(root, "config.toml");
    const dataDir = join(root, "data");
    const opts = ["--data-dir", dataDir, "--config", configPath];
    expect(runInit({ configPath, dataDir, name: "air", role: "home" })).toBe(0);
    for (const scope of ["sample-app", "_me.pool-dev"]) expect(runScope(["add", scope, ...opts])).toBe(0);
    expect(runClient(["add", "codex", "--vendor", "openai", ...opts])).toBe(0);

    const db = openDatabase(join(dataDir, "ctxd.db"));
    try {
      const human = resolveHumanWriteContext(db);
      const agent = (db.prepare("SELECT client_id FROM clients WHERE name = 'codex'").get() as { client_id: string }).client_id;
      const add = (scope: string, name: string, ctx: WriteContext = human): string => {
        const made = writeEntry(ctx, { scope, kind: "skill", title: name, body: skillBody(name), request_id: newId() } as never);
        if ("held" in made) throw new Error("unexpected hold");
        return made.status;
      };
      expect(add("_me", "approved-global")).toBe("active");
      expect(add("_me", "proposed-global", { ...human, clientId: agent })).toBe("proposed");
      expect(add("_me.pool-dev", "approved-persona")).toBe("active");
      expect(add("sample-app", "approved-project")).toBe("active");
    } finally {
      db.close();
    }

    const own = [".claude", ".agents"].map((dir) => join(home, dir, "skills", "my-own", "SKILL.md"));
    for (const file of own) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "Mine.");
    }
    const files = (): string[] =>
      (readdirSync(home, { recursive: true }) as string[]).filter((p) => p.endsWith("SKILL.md")).sort();
    const skillFiles = (...names: string[]): string[] =>
      [".agents", ".claude"].flatMap((dir) => names.map((name) => join(dir, "skills", name, "SKILL.md"))).sort();
    const sync = (settings: Out = {}): void => {
      const config = parse(readFileSync(configPath, "utf8")) as Out;
      config.features = { "skills.native_sync": true };
      config.skills = { sync_clients: ["claude-code", "codex"], ...settings };
      writeFileSync(configPath, stringify(config));
      expect(runSkills(["sync", ...opts])).toBe(0);
    };

    sync(); // include_scopes is left at its default
    expect(files()).toEqual(skillFiles("approved-global", "my-own"));
    sync({ include_scopes: [] });
    expect(files()).toEqual(skillFiles("my-own"));
    for (const file of own) expect(readFileSync(file, "utf8")).toBe("Mine.");
  });

  it("SK-7: a flagged or quarantined skill leaves every catalog at once and the synced folders at the next sync", () => {
    const f = setup();
    const home = tmp("home");
    const skill = (name: string, clientId: string): { id: string; ref: string } => {
      const made = f.write({ scope: "_me", kind: "skill", title: name, body: skillBody(name) }, clientId);
      if (made.status === "proposed") resolveEntry(f.as(f.human), made.ref);
      return made;
    };
    const flagged = skill("flag-me", f.human);
    skill("quarantine-me", f.agent);
    skill("keep-me", f.human);
    const synced = (): string[] => {
      for (const client of ["claude-code", "codex"] as const) syncSkillsForClient(f.db, client, [ME_SCOPE_ID], new Map([[ME_SCOPE_ID, "_me"]]), false, home);
      return [".claude", ".agents"].flatMap((dir) => readdirSync(join(home, dir, "skills")).map((name) => `${dir}/${name}`)).sort();
    };
    const catalog = (): string[] =>
      ["normal", "full"].map((size) => {
        const { brief } = assembleBrief(f.request(), { scope: "sample-app", size: size as "normal" }) as { brief: string };
        return [...brief.matchAll(/^- ([a-z-]+-me): /gm)].map((m) => m[1]).sort().join(",");
      });

    expect(synced()).toHaveLength(6);
    expect(catalog()).toEqual(["flag-me,keep-me,quarantine-me", "flag-me,keep-me,quarantine-me"]);

    contextFlag(f.request(), { ref: flagged.ref, problem: "unsafe", reason: "runs the wrong command", request_id: newId() } as never);
    expect(catalog()).toEqual(["keep-me,quarantine-me", "keep-me,quarantine-me"]);
    expect(synced()).toEqual([".agents/keep-me", ".agents/quarantine-me", ".claude/keep-me", ".claude/quarantine-me"]);

    openQuarantine(f.as(f.human), { client: "codex" });
    expect(catalog()).toEqual(["keep-me", "keep-me"]);
    expect(synced()).toEqual([".agents/keep-me", ".claude/keep-me"]);
    expect(existsSync(join(home, ".claude", "skills", "keep-me", "SKILL.md"))).toBe(true);
  });
});

describe("memory and journal", () => {
  it("MJ-1: preferences, conventions, facts and lessons live in _me or a pool profile, and a profile's memory stays in its persona", async () => {
    const f = setup();
    for (const [kind, text] of [["preference", "Prefer short answers"], ["convention", "Use ISO dates"], ["fact", "The hub is always on"]] as const) {
      expect(runRemember(f.db, `${text} everywhere`, kind, "_me")).toBe(0);
      expect(runRemember(f.db, `${text} for development`, kind, "_me.pool-dev")).toBe(0);
    }
    f.write({ scope: "_me", kind: "lesson", title: "Run tests first everywhere", body: "Run tests first everywhere" });
    f.write({ scope: "_me.pool-dev", kind: "lesson", title: "Run tests first for development", body: "Run tests first for development" });

    // A temporary grant lets the session without the pool still ask for the project's brief.
    f.db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'read', ?, 'human')").run(f.agent, f.app, new Date(Date.now() + DAY_MS).toISOString());
    const brief = (pools: string[]): string =>
      (assembleBrief(f.request(f.agent, pools), { scope: "sample-app", size: "full" }) as { brief: string }).brief;
    for (const text of ["Prefer short answers", "Use ISO dates"]) {
      expect(brief(["pool-dev"])).toContain(`${text} everywhere`);
      expect(brief(["pool-dev"])).toContain(`${text} for development`);
      expect(brief([])).toContain(`${text} everywhere`);
      expect(brief([])).not.toContain(`${text} for development`);
    }
    const found = async (pools: string[]): Promise<string[]> => {
      const input = contextSearchInput.parse({ scope: "*", query: "*", kinds: ["preference", "convention", "fact", "lesson"], limit: 20, max_tokens: 4000 });
      const { results } = (await contextSearch(f.request(f.agent, pools), input)) as { results: Out[] };
      return results.map((r) => `${r.scope} ${r.kind}`).sort();
    };
    const kinds = ["convention", "fact", "lesson", "preference"];
    expect(await found(["pool-dev"])).toEqual([...kinds.map((k) => `_me ${k}`), ...kinds.map((k) => `_me.pool-dev ${k}`)].sort());
    expect(await found([])).toEqual(kinds.map((k) => `_me ${k}`));
  });

  it("MJ-7: context_search takes since and until as ages or dates, for journal entries by creation and others by last update", async () => {
    const f = setup();
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now - 30 * DAY_MS);
    const oldJournal = f.write({ kind: "journal", title: "Gateway old event" });
    const edited = f.write({ title: "Gateway edited note" });
    vi.setSystemTime(now - 10 * DAY_MS);
    f.write({ title: "Gateway middle note" });
    vi.setSystemTime(now);
    f.write({ kind: "journal", title: "Gateway new event" });
    f.write({ title: "Gateway edited note", body: "Changed.", id: edited.id, expected_rev: edited.rev });
    // A later status change does not move a journal entry's time.
    contextFlag(f.request(), { ref: oldJournal.ref, problem: "stale", reason: "check", request_id: newId() } as never);

    const date = (daysAgo: number): string => new Date(now - daysAgo * DAY_MS).toISOString().slice(0, 10);
    const titles = async (window: Out, query = "gateway"): Promise<string[]> => {
      const input = contextSearchInput.parse({ scope: "sample-app", query, limit: 20, max_tokens: 4000, ...window });
      const { results } = (await contextSearch(f.request(), input)) as { results: Out[] };
      return results.map((r) => r.title.replace("Gateway ", "")).sort();
    };
    for (const query of ["gateway", "*"]) {
      expect(await titles({ since: "7d" }, query)).toEqual(["edited note", "new event"]);
      expect(await titles({ since: "2w" }, query)).toEqual(["edited note", "middle note", "new event"]);
      expect(await titles({ until: "7d" }, query)).toEqual(["middle note", "old event"]);
      expect(await titles({ since: date(20), until: date(5) }, query)).toEqual(["middle note"]);
    }
    await expect(titles({ since: "1d", until: "7d" })).rejects.toThrow(/until is before since/);
    await expect(titles({ since: "last week" })).rejects.toThrow(/Invalid since/);
  });

  it("MJ-9: importance shows its parts, ranks results, decides what tidy suggests, and never deletes anything", async () => {
    const f = setup();
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now - 400 * DAY_MS);
    // Two pointers of one age, never read: only importance can tell tidy them apart. The one to keep is written first.
    const kept = f.write({ kind: "pointer", title: "Archive map", body: "Old too." });
    const stale = f.write({ kind: "pointer", title: "Gateway stale pointer", body: "Old." });
    vi.setSystemTime(now);
    const plain = f.write({ title: "Gateway plain" });
    const linked = f.write({ title: "Gateway linked" });
    for (let i = 0; i < 2; i++) f.write({ title: `Map reader ${i}`, links: [{ type: "relates_to", ref: kept.ref }] });
    for (let i = 0; i < 3; i++) f.write({ kind: "journal", title: `Cause ${i}`, links: [{ type: "caused", ref: linked.ref }] });
    const state = (): unknown => ({
      events: f.db.prepare("SELECT COUNT(*) AS n FROM events").get(),
      entries: f.db.prepare("SELECT entry_id, status, title, body, purged_at FROM entries ORDER BY entry_id").all(),
    });
    const before = state();

    out = [];
    expect(printShow(f.db, linked.ref, undefined, true)).toBe(0);
    const why = /importance (\S+) = 0\.35\*weight (\S+) \+ 0\.25\*links (\S+) \+ 0\.25\*recency (\S+) \+ 0\.15\*use (\S+)/.exec(out.join("\n"))!;
    const [score, weight, links, recency, use] = why.slice(1).map(Number) as [number, number, number, number, number];
    expect(links).toBeGreaterThan(0);
    expect(score).toBeCloseTo(0.35 * weight + 0.25 * links + 0.25 * recency + 0.15 * use, 1);

    const input = contextSearchInput.parse({ scope: "sample-app", query: "gateway", max_tokens: 4000 });
    const { results } = (await contextSearch(f.request(), input)) as { results: Out[] };
    expect(results.map((r) => r.ref)).toEqual([linked.ref, plain.ref, stale.ref]);
    assembleBrief(f.request(), { scope: "sample-app", size: "full" });
    const findings = findTidyCandidates(f.db);
    expect(findings).toEqual([expect.objectContaining({ kind: "archive-stale", ref: expect.stringContaining(stale.id) })]);
    // Scoring, ranking and listing suggestions changed nothing.
    vi.setSystemTime(now + 400 * DAY_MS);
    findTidyCandidates(f.db);
    expect(state()).toEqual(before);

    vi.setSystemTime(now);
    applyTidyFinding(f.as(f.human), findings[0]!);
    expect(row(f.db, stale.id)).toMatchObject({ status: "archived", body: "Old.", purged_at: null });
    expect(f.db.prepare("SELECT op FROM events WHERE entry_id = ? AND op IN ('delete', 'purge')").all(stale.id)).toEqual([]);
  });
});
