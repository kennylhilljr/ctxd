import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { SYSTEM_SCOPE_ID } from "../../src/core/kinds.js";
import { CtxdError } from "../../src/core/errors.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { requestHash } from "../../src/store/idempotency.js";
import { buildReviewReport, resolveEntry } from "../../src/store/review.js";
import { rebuild } from "../../src/store/rebuild.js";
import { adoptClient, decideAccessRequest, discardHeld, listHoldingScopes, promoteHeld, showHold } from "../../src/store/hold.js";
import { run as runHold } from "../../src/cli/hold.js";
import { servePull } from "../../src/sync/pull.js";
import { applyEvent } from "../../src/sync/apply.js";
import type { NodeRole } from "../../src/core/kinds.js";

/**
 * `ctxd hold` and access-request decisions (LLD security and access v2, 10.5.1; PA-13, PA-14).
 * Fixture names are invented (AGENTS.md): `notes` is the agent's own pool's scope, `private-a`
 * belongs to `pool-private`, which the agent is not in, so writes there are held.
 */

function now(): string {
  return new Date().toISOString();
}

interface Node {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
  agentId: string;
  privateAId: string;
  dataDir: string;
}

const AGENT = "codex@laptop";

function makeNode(role: NodeRole = "home", ids?: { privateAId: string; notesId: string; agentId: string; humanId?: string }): Node {
  const dataDir = mkdtempSync(join(tmpdir(), "ctxd-hold-"));
  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', ?, ?)").run(nodeId, role, now());
  db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES (?, '_system', 'system', 'all', 'local-only', ?)").run(SYSTEM_SCOPE_ID, now());
  const notesId = ids?.notesId ?? newId();
  const privateAId = ids?.privateAId ?? newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'private-a', ?)").run(privateAId, now());
  const humanId = ids?.humanId ?? newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const agentId = ids?.agentId ?? newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, 'openai', ?, ?, ?)").run(agentId, AGENT, nodeId, newId(), now());
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(notesId);
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-private', 'pool-private', ?)").run(now());
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-private', ?, 'write')").run(privateAId);
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, agentId, privateAId, dataDir };
}

function ctx(n: Node, clientId: string): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId };
}

/** An agent write into `private-a`, held in its holding scope. Returns the held ref and the request id. */
function holdWrite(n: Node, title: string, scope = "private-a"): { ref: string; request: string } {
  const result = writeEntry(ctx(n, n.agentId), { scope, kind: "note", title, body: `${title} body.`, request_id: newId() } as never);
  if (!("held" in result)) throw new Error("expected a held write");
  return { ref: result.ref, request: result.access_request };
}

function entriesIn(n: Node, scopeName: string): { entry_id: string; title: string; status: string; origin: string | null; created_by: string }[] {
  return n.db
    .prepare("SELECT e.entry_id, e.title, e.status, e.origin, e.created_by FROM entries e JOIN scopes s ON s.scope_id = e.scope_id WHERE s.name = ? ORDER BY e.created_hlc")
    .all(scopeName) as never;
}

function request(n: Node, id: string): { state: string; attempts: number; held_entries: string; decided_at: string | null } {
  return n.db.prepare("SELECT state, attempts, held_entries, decided_at FROM access_requests WHERE request_id = ?").get(id) as never;
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    expect((err as CtxdError).code).toBe(code);
    return;
  }
  expect.fail(`expected ${code}`);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ctxd hold CLI", () => {
  it("prints usage naming the five subcommands", () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
    expect(runHold([])).toBe(1);
    const out = lines.join("\n");
    for (const sub of ["list", "show", "promote", "discard", "adopt"]) expect(out).toMatch(new RegExp(`^  ${sub} `, "m"));
  });
});

describe("ctxd hold CLI end to end", () => {
  function cli(n: Node, args: string[]): { code: number; out: string; err: string } {
    const out: string[] = [];
    const err: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
    const code = runHold([...args, "--data-dir", n.dataDir]);
    log.mockRestore();
    error.mockRestore();
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("lists, shows, promotes, discards, decides and adopts through the CLI", () => {
    const n = makeNode();
    const a = holdWrite(n, "Promote me");
    const b = holdWrite(n, "Discard me");
    const c = holdWrite(n, "Approve me");
    n.db.close();

    expect(cli(n, ["list"]).out).toContain(`_hold.${AGENT}  3 waiting, 0 approved, 1 open request(s)`);
    expect(cli(n, ["show", AGENT]).out).toContain(`${a.ref}  [note] proposed  Promote me  (for private-a)`);
    expect(cli(n, ["promote", a.ref, "--to", "notes"]).out).toMatch(/-> ctxd:notes\/\S+ \(proposed\)/);
    expect(cli(n, ["discard", b.ref]).out).toContain(`discarded ${b.ref}`);
    expect(cli(n, ["promote", a.ref]).code).toBe(1); // missing --to
    expect(cli(n, ["decide", a.request, "maybe"]).code).toBe(1);
    expect(cli(n, ["decide", a.request, "grant"]).err).toContain("--for");
    const granted = cli(n, ["decide", a.request, "grant", "--level", "propose", "--for", "2h"]);
    expect(granted.code).toBe(0);
    expect(granted.out).toContain(`request ${a.request} -> granted`);

    const db = openDatabase(join(n.dataDir, "ctxd.db"));
    resolveEntry({ db, clock: new HlcClock(n.nodeId), nodeId: n.nodeId, clientId: n.humanId }, c.ref);
    db.close();
    const adopted = cli(n, ["adopt", AGENT, "--pool", "pool-private", "--to", "private-a"]);
    expect(adopted.out).toContain(`${AGENT} is in pool-private; moved 1 approved entry.`);
    expect(cli(n, ["frobnicate"]).code).toBe(1);
    expect(cli(n, ["show", "nobody"]).err).toContain("Client not found");
  });
});

describe("held writes and access requests (PA-14)", () => {
  it("PA-AC-12: repeated separate held writes keep one request, count the attempts, and write nothing to the scope", () => {
    const n = makeNode();
    const a = holdWrite(n, "First try");
    const b = holdWrite(n, "Second try");
    const c = holdWrite(n, "Third try");
    expect(new Set([a.request, b.request, c.request]).size).toBe(1);
    const rows = n.db.prepare("SELECT request_id FROM access_requests WHERE client_id = ?").all(n.agentId);
    expect(rows).toHaveLength(1);
    const r = request(n, a.request);
    expect(r.state).toBe("open");
    expect(r.attempts).toBe(3);
    expect(JSON.parse(r.held_entries)).toEqual([a.ref, b.ref, c.ref]);
    expect(entriesIn(n, "private-a")).toHaveLength(0);
    expect(entriesIn(n, `_hold.${AGENT}`).map((e) => e.status)).toEqual(["proposed", "proposed", "proposed"]);
  });

  it("creates the holding scope through a scope_create acl event, so it replicates (PA-13)", () => {
    const n = makeNode();
    holdWrite(n, "Held");
    const event = n.db.prepare("SELECT payload FROM events WHERE op = 'acl' AND scope_id = ?").get(SYSTEM_SCOPE_ID) as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ action: "scope_create", name: `_hold.${AGENT}`, kind: "hold", owner: n.agentId, replication: "home" });
    const scope = n.db.prepare("SELECT kind, owner, replication FROM scopes WHERE name = ?").get(`_hold.${AGENT}`);
    expect(scope).toEqual({ kind: "hold", owner: n.agentId, replication: "home" });
  });

  it("lists open requests in ctxd review, and drops them once decided", () => {
    const n = makeNode();
    const { request: id } = holdWrite(n, "Held");
    const report = buildReviewReport(n.db);
    expect(report.access_requests).toHaveLength(1);
    expect(report.access_requests[0]).toMatchObject({ request_id: id, client: AGENT, scope: "private-a", pools: ["pool-private"], attempts: 1 });
    decideAccessRequest(ctx(n, n.humanId), id, "deny");
    expect(buildReviewReport(n.db).access_requests).toHaveLength(0);
  });

  it("allow promotes the held entries into the requested scope as proposed, and closes the request", () => {
    const n = makeNode();
    const a = holdWrite(n, "One");
    holdWrite(n, "Two");
    const result = decideAccessRequest(ctx(n, n.humanId), a.request, "allow");
    expect(result.request.state).toBe("allowed_entry");
    expect(request(n, a.request).decided_at).not.toBeNull();
    expect(entriesIn(n, "private-a").map((e) => [e.title, e.status])).toEqual([["One", "proposed"], ["Two", "proposed"]]);
    expect(entriesIn(n, `_hold.${AGENT}`).map((e) => e.status)).toEqual(["archived", "archived"]);
  });

  it("allow --approve lands the entries active", () => {
    const n = makeNode();
    const a = holdWrite(n, "One");
    decideAccessRequest(ctx(n, n.humanId), a.request, "allow", { approve: true });
    expect(entriesIn(n, "private-a").map((e) => e.status)).toEqual(["active"]);
  });

  it("grant adds a temporary client grant through the client_grant path, so the agent can then write", () => {
    const n = makeNode();
    const a = holdWrite(n, "One");
    const expiresAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const result = decideAccessRequest(ctx(n, n.humanId), a.request, "grant", { level: "write", expiresAt });
    expect(result.request.state).toBe("granted");
    expect(n.db.prepare("SELECT level, expires_at FROM client_grants WHERE client_id = ? AND scope_id = ?").get(n.agentId, n.privateAId)).toEqual({ level: "write", expires_at: expiresAt });
    const direct = writeEntry(ctx(n, n.agentId), { scope: "private-a", kind: "note", title: "Direct", body: "Now allowed.", request_id: newId() } as never);
    expect("held" in direct).toBe(false);
    // The held entry itself stays held; granting access says nothing about it.
    expect(entriesIn(n, `_hold.${AGENT}`).map((e) => e.status)).toEqual(["proposed"]);
  });

  it("grant needs an expiry", () => {
    const n = makeNode();
    const a = holdWrite(n, "One");
    expectCode(() => decideAccessRequest(ctx(n, n.humanId), a.request, "grant", {}), "VALIDATION");
    expect(request(n, a.request).state).toBe("open");
  });

  it("pool adds the agent to the request's only pool", () => {
    const n = makeNode();
    const a = holdWrite(n, "One");
    const result = decideAccessRequest(ctx(n, n.humanId), a.request, "pool");
    expect(result.request.state).toBe("added_to_pool");
    expect(n.db.prepare("SELECT 1 AS ok FROM pool_members WHERE pool_id = 'pool-private' AND principal = ?").get(`client:${n.agentId}`)).toEqual({ ok: 1 });
  });

  it("deny closes the request and leaves the held entries; deny --discard drops them", () => {
    const n = makeNode();
    const a = holdWrite(n, "One");
    decideAccessRequest(ctx(n, n.humanId), a.request, "deny");
    expect(request(n, a.request).state).toBe("denied");
    expect(entriesIn(n, `_hold.${AGENT}`).map((e) => e.status)).toEqual(["proposed"]);
    expect(entriesIn(n, "private-a")).toHaveLength(0);

    // A later attempt opens a fresh request; denying that one too must not trip the
    // UNIQUE (client_id, scope_id, state) constraint the earlier denial already occupies.
    const b = holdWrite(n, "Two");
    expect(b.request).not.toBe(a.request);
    const result = decideAccessRequest(ctx(n, n.humanId), b.request, "deny", { discard: true });
    expect(result.discarded).toEqual([b.ref]);
    expect(request(n, b.request).state).toBe("denied");
    expect(entriesIn(n, `_hold.${AGENT}`).map((e) => [e.title, e.status])).toEqual([["One", "proposed"], ["Two", "deleted"]]);
    // The earlier denial is folded into the later one, so its held entry keeps its requested scope.
    expect(n.db.prepare("SELECT COUNT(*) AS n FROM access_requests WHERE state = 'denied'").get()).toEqual({ n: 1 });
    expect(JSON.parse(request(n, b.request).held_entries)).toEqual([a.ref, b.ref]);
    expect(request(n, b.request).attempts).toBe(2);
    expect(showHold(n.db, AGENT).items.map((i) => [i.ref, i.requested_scope])).toEqual([[a.ref, "private-a"]]);
  });

  it("refuses to decide a request twice", () => {
    const n = makeNode();
    const a = holdWrite(n, "One");
    decideAccessRequest(ctx(n, n.humanId), a.request, "deny");
    expectCode(() => decideAccessRequest(ctx(n, n.humanId), a.request, "allow"), "VALIDATION");
  });
});

describe("ctxd hold promote, discard and adopt (PA-13)", () => {
  it("promote copies a held entry into a scope as proposed, records where it came from, and archives the original", () => {
    const n = makeNode();
    const a = holdWrite(n, "Worth keeping");
    const moved = promoteHeld(ctx(n, n.humanId), a.ref, "notes");
    expect(moved).toMatchObject({ from: a.ref, status: "proposed" });
    const [copy] = entriesIn(n, "notes");
    expect(copy?.title).toBe("Worth keeping");
    expect(JSON.parse(copy?.origin ?? "null")).toEqual({ source: "hold", client_ref: a.ref });
    expect(entriesIn(n, `_hold.${AGENT}`)[0]?.status).toBe("archived");
    // Already moved: a second promote, or a discard, refuses.
    expectCode(() => promoteHeld(ctx(n, n.humanId), a.ref, "notes"), "VALIDATION");
    expectCode(() => discardHeld(ctx(n, n.humanId), a.ref), "VALIDATION");
  });

  it("promote --approve lands active, and refuses holding or system scopes as targets", () => {
    const n = makeNode();
    const a = holdWrite(n, "Approved now");
    expectCode(() => promoteHeld(ctx(n, n.humanId), a.ref, `_hold.${AGENT}`), "VALIDATION");
    expectCode(() => promoteHeld(ctx(n, n.humanId), a.ref, "_system"), "VALIDATION");
    expect(promoteHeld(ctx(n, n.humanId), a.ref, "notes", true).status).toBe("active");
  });

  it("promote keeps an entry already approved in the holding scope active", () => {
    const n = makeNode();
    const a = holdWrite(n, "Approved in place");
    resolveEntry(ctx(n, n.humanId), a.ref);
    expect(promoteHeld(ctx(n, n.humanId), a.ref, "notes").status).toBe("active");
  });

  it("promote refuses an entry that is not in a holding scope", () => {
    const n = makeNode();
    const w = writeEntry(ctx(n, n.humanId), { scope: "notes", kind: "note", title: "Plain", body: "Plain.", request_id: newId() } as never);
    if ("held" in w) throw new Error("unexpected hold");
    expectCode(() => promoteHeld(ctx(n, n.humanId), w.ref, "private-a"), "VALIDATION");
  });

  it("discard deletes a held entry, and show no longer lists it", () => {
    const n = makeNode();
    const a = holdWrite(n, "Noise");
    const b = holdWrite(n, "Keep");
    discardHeld(ctx(n, n.humanId), a.ref);
    const view = showHold(n.db, AGENT);
    expect(view.scope).toBe(`_hold.${AGENT}`);
    expect(view.items.map((i) => [i.ref, i.requested_scope])).toEqual([[b.ref, "private-a"]]);
    expect(listHoldingScopes(n.db)).toEqual([{ scope: `_hold.${AGENT}`, client: AGENT, proposed: 1, approved: 0, open_requests: 1 }]);
  });

  it("PA-AC-11: adopt moves the holding scope's approved entries into the project scope and adds the agent to the pool in one step", () => {
    const n = makeNode();
    const approved = holdWrite(n, "Approved one");
    const waiting = holdWrite(n, "Still waiting");
    resolveEntry(ctx(n, n.humanId), approved.ref); // approved in place, via ctxd review --approve

    const result = adoptClient(ctx(n, n.humanId), AGENT, "pool-private", "private-a");
    expect(result.moved).toHaveLength(1);
    expect(result.moved[0]).toMatchObject({ from: approved.ref, status: "active" });
    expect(result.closed).toEqual([approved.request]);
    expect(n.db.prepare("SELECT 1 AS ok FROM pool_members WHERE pool_id = 'pool-private' AND principal = ?").get(`client:${n.agentId}`)).toEqual({ ok: 1 });
    expect(entriesIn(n, "private-a").map((e) => [e.title, e.status])).toEqual([["Approved one", "active"]]);
    expect(entriesIn(n, `_hold.${AGENT}`).map((e) => [e.title, e.status])).toEqual([["Approved one", "archived"], ["Still waiting", "proposed"]]);
    expect(request(n, waiting.request).state).toBe("added_to_pool");
    // The agent is now in the pool, so its next write lands directly.
    const direct = writeEntry(ctx(n, n.agentId), { scope: "private-a", kind: "note", title: "Direct", body: "Direct.", request_id: newId() } as never);
    expect("held" in direct).toBe(false);
  });

  it("PA-AC-11: adopt is one transaction: if any move fails, the agent is not added to the pool either", () => {
    const n = makeNode();
    const approved = holdWrite(n, "Purged content");
    resolveEntry(ctx(n, n.humanId), approved.ref);
    // A recorded purge of the same content blocks reinsertion (SPEC 7.6.6 step 4), so the move throws.
    n.db.prepare(
      "INSERT INTO entries (entry_id, scope_id, kind, slug, title, summary, body, tags, content_rev, content_version, status, status_rev, relations_rev, created_by, updated_by, created_hlc, updated_hlc, purge_fingerprint) SELECT ?, scope_id, 'note', 'purged-x', '', '', '', '[]', '1-x', 1, 'deleted', '1-x', '1-x', 'x', 'x', '0', '0', ? FROM scopes WHERE name = 'notes'",
    ).run(newId(), requestHash({ title: "Purged content", body: "Purged content body." }));
    expectCode(() => adoptClient(ctx(n, n.humanId), AGENT, "pool-private", "private-a"), "VALIDATION");
    expect(n.db.prepare("SELECT 1 FROM pool_members WHERE pool_id = 'pool-private'").get()).toBeUndefined();
    expect(entriesIn(n, `_hold.${AGENT}`)[0]?.status).toBe("active");
    expect(request(n, approved.request).state).toBe("open");
  });

  it("adopt without --to moves each approved entry to the scope it was requested for", () => {
    const n = makeNode();
    const a = holdWrite(n, "For private-a");
    resolveEntry(ctx(n, n.humanId), a.ref);
    const result = adoptClient(ctx(n, n.humanId), AGENT, "pool-private");
    expect(result.moved.map((m) => m.to.startsWith("ctxd:private-a/"))).toEqual([true]);
  });

  it("refuses every hold action for an agent client (10.5: human only)", () => {
    const n = makeNode();
    const a = holdWrite(n, "Held");
    const agent = ctx(n, n.agentId);
    expectCode(() => promoteHeld(agent, a.ref, "notes"), "NOT_ALLOWED");
    expectCode(() => discardHeld(agent, a.ref), "NOT_ALLOWED");
    expectCode(() => adoptClient(agent, AGENT, "pool-private"), "NOT_ALLOWED");
    for (const d of ["allow", "grant", "pool", "deny"] as const) {
      expectCode(() => decideAccessRequest(agent, a.request, d, { expiresAt: now() }), "NOT_ALLOWED");
    }
    expect(request(n, a.request).state).toBe("open");
    expect(n.db.prepare("SELECT 1 FROM pool_members WHERE pool_id = 'pool-private'").get()).toBeUndefined();
  });

  it("rebuild from the log reproduces the hold actions", () => {
    const n = makeNode();
    const a = holdWrite(n, "Promoted");
    const b = holdWrite(n, "Discarded");
    promoteHeld(ctx(n, n.humanId), a.ref, "notes", true);
    discardHeld(ctx(n, n.humanId), b.ref);
    const before = n.db.prepare("SELECT entry_id, scope_id, status, origin FROM entries ORDER BY entry_id").all();
    rebuild(n.db);
    expect(n.db.prepare("SELECT entry_id, scope_id, status, origin FROM entries ORDER BY entry_id").all()).toEqual(before);
  });
});

/** In-process pull, as test/unit/sync-partition-property.test.ts does it. */
function pull(from: Node, to: Node, vectors: Map<string, Record<string, number>>, role: NodeRole = "home"): void {
  const key = `${from.nodeId}>${to.nodeId}`;
  const vector = vectors.get(key) ?? {};
  let more = true;
  while (more) {
    const res = servePull(from.db, role, { node: to.nodeId, vector, limit: 500 });
    for (const event of res.events) applyEvent(to.db, event);
    Object.assign(vector, res.through);
    more = res.more;
  }
  vectors.set(key, vector);
}

function replicatedState(n: Node): string {
  const q = (sql: string) => JSON.stringify(n.db.prepare(sql).all());
  return [
    q("SELECT entry_id, scope_id, kind, title, body, status, origin, created_by, created_hlc FROM entries ORDER BY entry_id"),
    q("SELECT scope_id, name, kind, owner, replication FROM scopes ORDER BY scope_id"),
    q("SELECT pool_id, principal FROM pool_members ORDER BY pool_id, principal"),
    q("SELECT client_id, scope_id, level, expires_at FROM client_grants ORDER BY client_id, scope_id"),
  ].join("\n");
}

describe("hold replication (PA-13)", () => {
  /**
   * Both nodes share one human client id. With a different id per node, Spec 7.4's "a human event
   * wins" status rule diverges whenever the human changes one entry's status on both nodes while
   * partitioned, hold actions or not: each node knows only its own human client. That is issue
   * 198, present on main; this suite checks that hold actions converge under a consistent rule.
   */
  function twoNodes(roleB: NodeRole = "home"): [Node, Node] {
    const a = makeNode();
    const b = makeNode(roleB, { privateAId: a.privateAId, notesId: (a.db.prepare("SELECT scope_id FROM scopes WHERE name = 'notes'").get() as { scope_id: string }).scope_id, agentId: a.agentId, humanId: a.humanId });
    return [a, b];
  }

  it("held entries reach a home node with their holding scope, and never a roaming node; promoted copies reach both", () => {
    const [a, home] = twoNodes("home");
    const roaming = makeNode("roaming", { privateAId: a.privateAId, notesId: (a.db.prepare("SELECT scope_id FROM scopes WHERE name = 'notes'").get() as { scope_id: string }).scope_id, agentId: a.agentId });
    const held = holdWrite(a, "Held note");
    holdWrite(a, "Stays held");
    promoteHeld(ctx(a, a.humanId), held.ref, "notes");
    const vectors = new Map<string, Record<string, number>>();
    pull(a, home, vectors, "home");
    pull(a, roaming, vectors, "roaming");
    expect(entriesIn(home, `_hold.${AGENT}`).map((e) => e.title)).toEqual(["Held note", "Stays held"]);
    expect(entriesIn(roaming, `_hold.${AGENT}`)).toHaveLength(0);
    expect(entriesIn(home, "notes").map((e) => e.title)).toEqual(["Held note"]);
    expect(entriesIn(roaming, "notes").map((e) => e.title)).toEqual(["Held note"]);
  });

  it("a node with a holding scope from before 10.5.1 (random id) skips a peer's scope_create for the same name instead of failing", () => {
    const [a, b] = twoNodes("home");
    const legacyId = newId();
    b.db.prepare("INSERT INTO scopes (scope_id, name, kind, owner, replication, vendor_policy, created_at) VALUES (?, ?, 'hold', ?, 'home', 'any', ?)").run(legacyId, `_hold.${AGENT}`, b.agentId, now());
    holdWrite(a, "Held on A");
    const res = servePull(a.db, "home", { node: b.nodeId, vector: {}, limit: 500 });
    const acl = res.events.filter((e) => "op" in e && e.op === "acl");
    expect(acl).toHaveLength(1);
    for (const event of acl) expect(() => applyEvent(b.db, event as never)).not.toThrow();
    expect(b.db.prepare("SELECT scope_id FROM scopes WHERE name = ?").all(`_hold.${AGENT}`)).toEqual([{ scope_id: legacyId }]);
  });

  type Op =
    | { kind: "hold"; title: string }
    | { kind: "promote"; node: 0 | 1; pick: number; approve: boolean }
    | { kind: "discard"; node: 0 | 1; pick: number }
    | { kind: "sync"; from: 0 | 1 }
    | { kind: "decide"; decision: "allow" | "grant" | "pool" | "deny"; discard: boolean };

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ kind: fc.constant("hold" as const), title: fc.constantFrom("Alpha", "Beta", "Gamma") }),
    fc.record({ kind: fc.constant("promote" as const), node: fc.constantFrom(0 as const, 1 as const), pick: fc.nat(5), approve: fc.boolean() }),
    fc.record({ kind: fc.constant("discard" as const), node: fc.constantFrom(0 as const, 1 as const), pick: fc.nat(5) }),
    fc.record({ kind: fc.constant("sync" as const), from: fc.constantFrom(0 as const, 1 as const) }),
    fc.record({ kind: fc.constant("decide" as const), decision: fc.constantFrom("allow" as const, "grant" as const, "pool" as const, "deny" as const), discard: fc.boolean() }),
  );

  it("two home nodes promoting and discarding held entries while partitioned converge once healed", () => {
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 14 }), (ops) => {
        const nodes = twoNodes("home");
        const vectors = new Map<string, Record<string, number>>();
        for (const op of ops) {
          if (op.kind === "hold") {
            // Held, or direct once a grant or pool decision let the agent in.
            writeEntry(ctx(nodes[0], nodes[0].agentId), { scope: "private-a", kind: "note", title: op.title, body: `${op.title} body.`, request_id: newId() } as never);
            continue;
          }
          if (op.kind === "sync") {
            pull(nodes[op.from], nodes[1 - op.from] as Node, vectors);
            continue;
          }
          if (op.kind === "decide") {
            // Requests open on the node the agent wrote to (node 0); the decision's events replicate.
            const open = nodes[0].db.prepare("SELECT request_id FROM access_requests WHERE state = 'open'").get() as { request_id: string } | undefined;
            if (open) {
              const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
              decideAccessRequest(ctx(nodes[0], nodes[0].humanId), open.request_id, op.decision, { expiresAt, discard: op.discard });
            }
            continue;
          }
          const n = nodes[op.node];
          const live = n.db
            .prepare("SELECT e.entry_id FROM entries e JOIN scopes s ON s.scope_id = e.scope_id WHERE s.kind = 'hold' AND e.status IN ('proposed','active') ORDER BY e.entry_id")
            .all() as { entry_id: string }[];
          if (!live.length) continue;
          const target = live[op.pick % live.length] as { entry_id: string };
          const ref = `ctxd:_hold.${AGENT}/${target.entry_id}`;
          if (op.kind === "promote") promoteHeld(ctx(n, n.humanId), ref, "notes", op.approve);
          else discardHeld(ctx(n, n.humanId), ref);
        }
        for (let i = 0; i < 3; i++) {
          pull(nodes[0], nodes[1], vectors);
          pull(nodes[1], nodes[0], vectors);
        }
        expect(replicatedState(nodes[1])).toBe(replicatedState(nodes[0]));
      }),
      { numRuns: 50 },
    );
  }, 60_000);
});
