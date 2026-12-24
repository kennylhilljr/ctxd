import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { CtxdError } from "../../src/core/errors.js";
import { assembleBrief } from "../../src/brief/assemble.js";
import { openDatabase } from "../../src/store/db.js";
import { handleClaim, type ClaimInput } from "../../src/store/claim.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import type { RequestContext } from "../../src/server/context.js";
import { contextSearch } from "../../src/tools/search.js";
import { contextGet } from "../../src/tools/get.js";

/**
 * PA-AC-1: an access attempt outside the persona is refused and recorded as a rejection. These
 * tests cover the handler paths (get, search, brief, claim); the MCP pre-dispatch check is in
 * mcp-access-rejections.test.ts. Each row carries client, scope, tool and code only.
 */

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  agentId: string;
  humanId: string;
  notesScopeId: string;
  privateAScopeId: string;
}

/** 'notes' is writable through pool-dev (the agent's persona); 'private-a' belongs to pool-private, which the agent is not in. */
function setup(): Fixture {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-access-rejections-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  const notesScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesScopeId, now());
  const privateAScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'private-a', ?)").run(privateAScopeId, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const agentId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(agentId, nodeId, newId(), now());
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(notesScopeId);
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-private', 'pool-private', ?)").run(now());
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-private', ?, 'write')").run(privateAScopeId);
  return { db, clock: new HlcClock(nodeId), nodeId, agentId, humanId, notesScopeId, privateAScopeId };
}

function humanWrite(f: Fixture, scope: string, title: string, body: string, extra: Record<string, unknown> = {}): { ref: string; id: string } {
  const created = writeEntry({ db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: f.humanId } as WriteContext, {
    scope,
    kind: "note",
    title,
    body,
    request_id: newId(),
    ...extra,
  } as never);
  if ("held" in created) throw new Error("unexpected hold");
  return created as unknown as { ref: string; id: string };
}

function agentCtx(f: Fixture): RequestContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: f.agentId, clientName: "agent-a", vendor: "openai", assumedPools: ["pool-dev"] };
}

function rejections(f: Fixture): Record<string, unknown>[] {
  return f.db.prepare("SELECT client_id, scope_id, entry_id, tool, code, detail FROM rejections ORDER BY at, rowid").all() as Record<string, unknown>[];
}

function denial(f: Fixture, tool: string, scopeId = f.privateAScopeId): Record<string, unknown> {
  return { client_id: f.agentId, scope_id: scopeId, entry_id: null, tool, code: "SCOPE_FORBIDDEN", detail: null };
}

function search(f: Fixture, input: Record<string, unknown>) {
  return contextSearch(agentCtx(f), { query: "Private", limit: 10, max_tokens: 4000, include_proposed: true, ...input } as never) as Promise<{ results: unknown[] }>;
}

describe("denied reads are recorded as rejections (PA-AC-1)", () => {
  it("records a denied get by reference, keeps the empty result and writes no content (PA-AC-1)", () => {
    const f = setup();
    const secret = humanWrite(f, "private-a", "Private plan", "Only pool-private reads this.");
    const got = contextGet(agentCtx(f), { ids: [secret.ref], related: false, max_tokens: 3000 }) as { entries: unknown[] };
    expect(got.entries).toHaveLength(0);
    expect(rejections(f)).toEqual([denial(f, "context_get")]);
    const all = JSON.stringify(f.db.prepare("SELECT * FROM rejections").all());
    expect(all).not.toContain("Private plan");
    expect(all).not.toContain("Only pool-private");
    expect(all).not.toContain(secret.ref);
  });

  it("records one row per denied scope in a get call and a new row on each repeated call (PA-AC-1)", () => {
    const f = setup();
    const a = humanWrite(f, "private-a", "Private one", "first");
    const b = humanWrite(f, "private-a", "Private two", "second");
    const open = humanWrite(f, "notes", "Open note", "readable");
    const ctx = agentCtx(f);
    const got = contextGet(ctx, { ids: [a.ref, open.ref, b.ref, "ctxd://private-a/"], related: false, max_tokens: 3000 }) as { entries: { title: string }[] };
    expect(got.entries.map((e) => e.title)).toEqual(["Open note"]);
    expect(rejections(f)).toEqual([denial(f, "context_get")]);
    contextGet(ctx, { ids: [a.ref], related: false, max_tokens: 3000 });
    expect(rejections(f)).toHaveLength(2);
  });

  it("records denied ctxd:// scope, folder, entry and skill paths, and a skill name found only in an unreadable scope (PA-AC-1)", () => {
    const f = setup();
    humanWrite(f, "private-a", "Private plan", "body");
    const ctx = agentCtx(f);
    for (const id of ["ctxd://private-a/", "ctxd://private-a/notes/", "ctxd://private-a/notes/private-plan.md", "ctxd://private-a/skills/hidden-skill/SKILL.md", "ctxd://private-a/brief.md", "ctxd://private-a/skills/", "ctxd://private-a/journal/", "ctxd://private-a/notes/.overview", "ctxd://private-a/.abstract"]) {
      f.db.exec("DELETE FROM rejections");
      // LLD data model 4.2 (#366): the path answers NOT_FOUND, like a scope that does not exist.
      const get = (): unknown => contextGet(ctx, { ids: [id], related: false, max_tokens: 3000 });
      expect(get, id).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
      expect(rejections(f), id).toEqual([denial(f, "context_get")]);
    }
    f.db.exec("DELETE FROM rejections");
    f.db.prepare("UPDATE entries SET skill_name = 'hidden-skill' WHERE scope_id = ?").run(f.privateAScopeId);
    const got = contextGet(ctx, { ids: ["skill:hidden-skill"], related: false, max_tokens: 3000 }) as { entries: unknown[] };
    expect(got.entries).toHaveLength(0);
    expect(rejections(f)).toEqual([denial(f, "context_get")]);
  });

  it("records nothing for allowed gets, missing targets or root discovery (PA-AC-1)", () => {
    const f = setup();
    const open = humanWrite(f, "notes", "Open note", "readable");
    humanWrite(f, "private-a", "Private plan", "body");
    const ctx = agentCtx(f);
    contextGet(ctx, { ids: [open.ref, "ctxd://notes/", "ctxd://", "ctxd://no-such-scope/", "skill:no-such-skill", `ctxd:notes/${newId()}`], related: false, max_tokens: 3000 });
    expect(rejections(f)).toEqual([]);
  });

  it("records a denied named search and a search whose scope comes from path, but not a wildcard search (PA-AC-1)", async () => {
    const f = setup();
    humanWrite(f, "private-a", "Private plan", "body");
    expect((await search(f, { scope: "private-a" })).results).toHaveLength(0);
    expect(rejections(f)).toEqual([denial(f, "context_search")]);
    expect((await search(f, { path: "ctxd://private-a/notes/" })).results).toHaveLength(0);
    expect(rejections(f)).toEqual([denial(f, "context_search"), denial(f, "context_search")]);
    await search(f, { scope: "*" });
    await search(f, { scope: "notes" });
    expect(rejections(f)).toHaveLength(2);
    expect(JSON.stringify(f.db.prepare("SELECT * FROM rejections").all())).not.toContain("Private");
  });

  it("records a denied brief and keeps its SCOPE_FORBIDDEN error (PA-AC-1)", () => {
    const f = setup();
    let thrown: unknown;
    try {
      assembleBrief(agentCtx(f), { scope: "private-a", size: "normal" });
    } catch (err) {
      thrown = err;
    }
    expect((thrown as CtxdError).code).toBe("SCOPE_FORBIDDEN");
    expect(rejections(f)).toEqual([denial(f, "context_brief")]);
    assembleBrief(agentCtx(f), { scope: "notes", size: "normal" });
    expect(rejections(f)).toHaveLength(1);
  });
});

describe("denied claims are recorded as rejections (PA-AC-1)", () => {
  function claim(f: Fixture, input: Partial<ClaimInput>): unknown {
    return handleClaim({ db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: f.agentId, assumedPools: ["pool-dev"] } as WriteContext, {
      ttl_minutes: 120,
      ...input,
    } as ClaimInput);
  }

  it("records denied list, claim and release before any task, event or lease change (PA-AC-1)", () => {
    const f = setup();
    const counts = () => f.db.prepare("SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT COUNT(*) FROM leases) AS leases, (SELECT COUNT(*) FROM entries) AS entries").get();
    const before = counts();
    for (const input of [
      { scope: "private-a", action: "list" },
      { scope: "private-a", action: "claim", title: "Secret task" },
      { scope: "private-a", action: "release", task_id: newId() },
    ] as Partial<ClaimInput>[]) {
      expect(() => claim(f, input)).toThrow(CtxdError);
    }
    expect(counts()).toEqual(before);
    expect(rejections(f)).toEqual([denial(f, "context_claim"), denial(f, "context_claim"), denial(f, "context_claim")]);
    expect(JSON.stringify(f.db.prepare("SELECT * FROM rejections").all())).not.toContain("Secret task");
  });

  it("records nothing for an allowed claim or a missing scope (PA-AC-1)", () => {
    const f = setup();
    claim(f, { scope: "notes", action: "list" });
    claim(f, { scope: "notes", action: "claim", title: "Open task" });
    expect(() => claim(f, { scope: "no-such-scope", action: "list" })).toThrow(CtxdError);
    expect(rejections(f)).toEqual([]);
  });
});
