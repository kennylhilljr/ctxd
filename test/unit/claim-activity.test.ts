import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchWithDb, HOOK_HANDLERS } from "../../src/cli/hook.js";
import { encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { CtxdError } from "../../src/core/errors.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";
import { setHookDeadline } from "../../src/hooks/deadline.js";
import { handleClaim, MAX_RENEWALS_PER_CALL, renewClaimsByActivity } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import { rebuild } from "../../src/store/rebuild.js";
import type { WriteContext } from "../../src/store/write.js";
import { applyEvent, type WireEvent } from "../../src/sync/apply.js";
import { servePull } from "../../src/sync/pull.js";

/** CL-8, LLD Claims v3 7.5.3 and 7.5.7: tool activity in the holding session renews its claim. */

const MINUTE = 60_000;
const START = Date.parse("2026-01-01T00:00:00.000Z");
const SESSION = "agent:session-1";

interface Node {
  db: Database.Database;
  nodeId: string;
  agentId: string;
  humanId: string;
  clock: HlcClock;
}

const SCOPE_ID = newId();
const AGENT_ID = newId();
const HUMAN_ID = newId();

function makeNode(name: string): Node {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-claim-activity-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, name, at);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(SCOPE_ID, at);
  const client = db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  client.run(AGENT_ID, "agent", "anthropic", nodeId, newId(), at);
  client.run(HUMAN_ID, "human", "human", nodeId, newId(), at);
  db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', '2100-01-01T00:00:00.000Z', 'human')").run(AGENT_ID, SCOPE_ID);
  return { db, nodeId, agentId: AGENT_ID, humanId: HUMAN_ID, clock: new HlcClock(nodeId) };
}

function wctx(n: Node, clientId = n.agentId): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId };
}

function claim(n: Node, extra: Record<string, unknown> = {}, clientId = n.agentId): string {
  const result = handleClaim(wctx(n, clientId), {
    scope: "sample-app",
    action: "claim",
    title: "Long task",
    paths: ["src/**"],
    ttl_minutes: 120,
    session: SESSION,
    ...extra,
  }) as { lease: { task_id: string } };
  return result.lease.task_id;
}

function toolCall(n: Node, sessionId = "session-1", flags?: Map<string, boolean>): Promise<unknown> {
  const input = { session_id: sessionId, cwd: tmpdir(), tool_name: "Bash", tool_input: { command: "ls" } };
  return dispatchWithDb(n.db, "post-tool-use", CLAUDE_CODE_ADAPTER, "agent", "sample-app", tmpdir(), input, {}, "", undefined, flags);
}

interface Lease {
  task_id: string;
  holder: string;
  state: string;
  claim_event: string;
  claim_hlc: string;
  paths: string | null;
  session_ref: string | null;
  base_head: string | null;
  expires_at: string;
  last_activity_hlc: string;
}

function lease(n: Node, taskId: string): Lease {
  return n.db
    .prepare(
      "SELECT task_id, holder, state, claim_event, claim_hlc, paths, session_ref, base_head, expires_at, last_activity_hlc FROM leases WHERE task_id = ?",
    )
    .get(taskId) as Lease;
}

function renewals(n: Node): number {
  return (n.db.prepare("SELECT COUNT(*) AS n FROM events WHERE json_extract(payload, '$.renewal_of') IS NOT NULL").get() as { n: number }).n;
}

const at = (minutes: number): void => void vi.setSystemTime(START + minutes * MINUTE);
const iso = (minutes: number): string => new Date(START + minutes * MINUTE).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(0);
});
afterEach(() => {
  setHookDeadline(undefined);
  delete HOOK_HANDLERS["post-tool-use"];
  vi.useRealTimers();
});

describe("claim renewal by activity (CL-8)", () => {
  it("CL-8: a tool call with less than half the TTL left moves the expiry and keeps everything else", async () => {
    const n = makeNode("alpha");
    const task = claim(n);
    const before = lease(n, task);
    at(61);
    await toolCall(n);
    const after = lease(n, task);
    expect(after).toEqual({ ...before, expires_at: iso(181), last_activity_hlc: after.last_activity_hlc });
    expect(after.last_activity_hlc > before.last_activity_hlc).toBe(true);
    expect(renewals(n)).toBe(1);
  });

  it("CL-8: renews at most once per half TTL", async () => {
    const n = makeNode("alpha");
    const task = claim(n);
    at(59);
    await toolCall(n);
    expect(renewals(n)).toBe(0);
    for (const minute of [61, 62, 90, 120]) {
      at(minute);
      await toolCall(n);
    }
    expect(renewals(n)).toBe(1);
    at(122);
    await toolCall(n);
    expect(renewals(n)).toBe(2);
    expect(lease(n, task).expires_at).toBe(iso(242));
  });

  it("CL-8: another session of the same client renews nothing", async () => {
    const n = makeNode("alpha");
    const task = claim(n);
    at(61);
    await toolCall(n, "session-2");
    expect(renewals(n)).toBe(0);
    expect(lease(n, task).expires_at).toBe(iso(120));
  });

  it("CL-8: an expired claim is not revived", async () => {
    const n = makeNode("alpha");
    const task = claim(n);
    at(121);
    await toolCall(n);
    expect(renewals(n)).toBe(0);
    expect(lease(n, task).expires_at).toBe(iso(120));
  });

  it("CL-8: a released claim and a taken-over claim are not renewed", async () => {
    const n = makeNode("alpha");
    const released = claim(n);
    handleClaim(wctx(n), { scope: "sample-app", action: "release", task_id: released, ttl_minutes: 120 });
    const taken = claim(n, { title: "Other task" });
    at(121);
    claim(n, { task_id: taken, take_over: true, session: "human:cli" }, n.humanId);
    at(190);
    await toolCall(n);
    expect(renewals(n)).toBe(0);
    expect(lease(n, released).state).toBe("released");
    expect(lease(n, taken).holder).toBe(n.humanId);
  });

  it("CL-8: claims.activity_renewal off leaves the claim alone", async () => {
    const n = makeNode("alpha");
    claim(n);
    at(61);
    await toolCall(n, "session-1", new Map([["claims.activity_renewal", false]]));
    expect(renewals(n)).toBe(0);
  });

  it("CL-8: rebuild gives the same lease, renewed and then released", async () => {
    const n = makeNode("alpha");
    const task = claim(n);
    at(61);
    await toolCall(n);
    const renewed = lease(n, task);
    rebuild(n.db);
    expect(lease(n, task)).toEqual(renewed);
    // Rebuild drops grants written without an acl event, so the human client releases.
    handleClaim(wctx(n, n.humanId), { scope: "sample-app", action: "release", task_id: task, ttl_minutes: 120 });
    const released = lease(n, task);
    rebuild(n.db);
    expect(lease(n, task)).toEqual(released);
  });
});

describe("renewal inside a hook's time budget (CL-8, HK-6)", () => {
  it("CL-8: a batch stops when the budget runs out, keeps what it renewed, and the next call goes on", () => {
    const n = makeNode("alpha");
    const tasks = Array.from({ length: 5 }, (_, i) => claim(n, { title: `Task ${i}` }));
    at(61);
    expect(renewClaimsByActivity(wctx(n), SESSION, () => renewals(n) < 2)).toBe(2);
    expect(renewals(n)).toBe(2);
    expect(tasks.filter((task) => lease(n, task).expires_at === iso(181))).toHaveLength(2);
    expect(renewClaimsByActivity(wctx(n), SESSION)).toBe(3);
  });

  it("CL-8: one call renews a bounded number of claims", () => {
    const n = makeNode("alpha");
    for (let i = 0; i < MAX_RENEWALS_PER_CALL + 3; i++) claim(n, { title: `Task ${i}` });
    at(61);
    expect(renewClaimsByActivity(wctx(n), SESSION)).toBe(MAX_RENEWALS_PER_CALL);
    expect(renewClaimsByActivity(wctx(n), SESSION)).toBe(3);
  });

  it("CL-8: claims in a scope the client lost access to do not hold back the others", () => {
    const n = makeNode("alpha");
    const other = newId();
    n.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(other, iso(0));
    n.db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', '2100-01-01T00:00:00.000Z', 'human')").run(AGENT_ID, other);
    for (let i = 0; i < MAX_RENEWALS_PER_CALL + 1; i++) claim(n, { title: `Task ${i}` });
    at(1);
    const task = claim(n, { scope: "notes" });
    n.db.prepare("UPDATE client_grants SET expires_at = ? WHERE scope_id = ?").run(iso(30), SCOPE_ID);
    at(62);
    expect(renewClaimsByActivity(wctx(n), SESSION)).toBe(1);
    expect(lease(n, task).expires_at).toBe(iso(182));
  });

  it("CL-8: many due scopes without access cost one access snapshot and stop at the deadline", () => {
    const n = makeNode("alpha");
    const scopes = 200;
    for (let i = 0; i < scopes; i++) {
      const id = newId();
      n.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(id, `notes-${i}`, iso(0));
      n.db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(AGENT_ID, id, iso(30));
      claim(n, { scope: `notes-${i}` });
    }
    at(61);
    // Every statement costs 1 ms of the hook's time.
    const prepare = n.db.prepare.bind(n.db);
    const statements: string[] = [];
    const spy = vi.spyOn(n.db, "prepare").mockImplementation(((sql: string) => {
      statements.push(sql);
      vi.setSystemTime(Date.now() + 1);
      return prepare(sql);
    }) as typeof n.db.prepare);
    try {
      const deadline = Date.now() + 50;
      expect(renewClaimsByActivity(wctx(n), SESSION, () => Date.now() < deadline)).toBe(0);
      expect(Date.now()).toBeLessThanOrEqual(deadline);
      expect(statements.length).toBeGreaterThan(10); // it did start on the scopes

      statements.length = 0;
      expect(renewClaimsByActivity(wctx(n), SESSION)).toBe(0);
      expect(statements.filter((sql) => sql.includes("FROM client_grants"))).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("CL-8: no further page is read once the limit is reached or the time is up", () => {
    const n = makeNode("alpha");
    for (let i = 0; i < MAX_RENEWALS_PER_CALL * 2 + 3; i++) claim(n, { title: `Task ${i}` });
    at(61);
    const spy = vi.spyOn(n.db, "prepare");
    const pages = (): number => spy.mock.calls.filter(([sql]) => sql.includes("ORDER BY l.expires_at")).length;
    try {
      expect(renewClaimsByActivity(wctx(n), SESSION)).toBe(MAX_RENEWALS_PER_CALL);
      expect(pages()).toBe(1);

      // Every claim of the first page is passed over, and the time runs out with its last one.
      spy.mockClear();
      at(119);
      const ahead = new HlcClock(n.nodeId, () => START + 121 * MINUTE);
      const tried = (): number => spy.mock.calls.filter(([sql]) => sql.includes("l.task_id = @taskId")).length;
      expect(renewClaimsByActivity({ ...wctx(n), clock: ahead }, SESSION, () => tried() < MAX_RENEWALS_PER_CALL)).toBe(0);
      expect(tried()).toBe(MAX_RENEWALS_PER_CALL);
      expect(pages()).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("CL-8: claims that cannot be renewed are passed over and do not count toward the limit", () => {
    const n = makeNode("alpha");
    for (let i = 0; i < MAX_RENEWALS_PER_CALL + 1; i++) claim(n, { title: `Task ${i}` });
    const later = claim(n, { title: "Later", ttl_minutes: 180 });
    at(119);
    // Event time runs ahead of the wall clock, past the first claims' expiry but not the last one's.
    const ahead = new HlcClock(n.nodeId, () => START + 121 * MINUTE);
    expect(renewClaimsByActivity({ ...wctx(n), clock: ahead }, SESSION)).toBe(1);
    expect(lease(n, later).expires_at).toBe(iso(301));
  });

  it.each<[string, ((n: Node) => string) | undefined]>([
    ["nothing newer stored", undefined],
    ["a future-dated renewal from another origin", () => newId()],
    ["a future-dated renewal from this origin", (n) => n.nodeId],
  ])("CL-8: a long renewal history does not cost the hook its budget, and rebuild reads it once (%s)", async (_name, futureOrigin) => {
    const n = makeNode("alpha");
    const task = claim(n);
    const history = 400;
    let minute = 0;
    for (let i = 0; i < history; i++) {
      at((minute += 61));
      expect(renewClaimsByActivity(wctx(n), SESSION)).toBe(1);
    }
    const stored = history + (futureOrigin ? 1 : 0);
    if (futureOrigin) {
      // Stored while this node's clock was days ahead, so the local renewal below sorts before it.
      const own = servePull(n.db, "home", { node: newId(), vector: {}, limit: 500 }).events.find((e) => e.payload.renewal_of !== undefined)!;
      const originNode = futureOrigin(n);
      at(minute + 3 * 24 * 60);
      const hlc = encodeHlc({ physical: Date.now(), counter: 0, node: originNode });
      const eventId = newId();
      applyEvent(n.db, { ...own, eventId, originNode, originSeq: 1_000_000, hlc, rev: `1-${eventId}` });
      expect(renewals(n)).toBe(stored);
    }
    at((minute += 61));
    // Every payload parsed costs 1 ms of the hook's time.
    const parse = JSON.parse;
    let parsed = 0;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((...args: Parameters<typeof JSON.parse>) => {
      parsed += 1;
      vi.setSystemTime(Date.now() + 1);
      return parse(...args) as unknown;
    });
    try {
      const deadline = Date.now() + 300;
      setHookDeadline(deadline);
      await toolCall(n);
      expect(Date.now()).toBeLessThan(deadline);
      expect(renewals(n)).toBe(stored + 1);
      const live = lease(n, task);
      // One TTL after this call, whose own simulated cost moved the clock by less than its budget.
      const extendedBy = Date.parse(live.expires_at) - Date.parse(iso(minute + 120));
      expect(extendedBy).toBeGreaterThanOrEqual(0);
      expect(extendedBy).toBeLessThan(300);

      parsed = 0;
      rebuild(n.db);
      expect(parsed).toBeLessThan(history * 20); // linear; a scan per renewal would parse about history * history / 2
      expect(lease(n, task)).toEqual(live);
    } finally {
      spy.mockRestore();
    }
  });

  it("CL-8: the event's own handler runs first, and renewal is skipped when it used the budget", async () => {
    const n = makeNode("alpha");
    claim(n);
    at(61);
    let handlerCost = 800;
    const seen: number[] = [];
    HOOK_HANDLERS["post-tool-use"] = () => {
      seen.push(renewals(n));
      vi.setSystemTime(Date.now() + handlerCost);
      return undefined;
    };
    setHookDeadline(Date.now() + 1000);
    await toolCall(n);
    expect(renewals(n)).toBe(0);
    handlerCost = 10;
    setHookDeadline(Date.now() + 1000);
    await toolCall(n);
    expect(renewals(n)).toBe(1);
    expect(seen).toEqual([0, 0]);
  });

  it("CL-8: a claim that expires while an earlier one is renewed gets no event", () => {
    const n = makeNode("alpha");
    const first = claim(n, { title: "First" });
    const second = claim(n, { title: "Second", ttl_minutes: 121 });
    at(119);
    const renewed = renewClaimsByActivity(wctx(n), SESSION, () => {
      if (renewals(n) === 1) at(122); // before the second claim
      return true;
    });
    expect(renewed).toBe(1);
    expect(lease(n, first).expires_at).toBe(iso(239));
    expect(lease(n, second).expires_at).toBe(iso(121));
  });

  it("CL-8: a renewal whose own timestamp is past the expiry is not written", () => {
    const n = makeNode("alpha");
    const task = claim(n);
    at(119);
    const late = new HlcClock(n.nodeId, () => START + 121 * MINUTE);
    expect(renewClaimsByActivity({ ...wctx(n), clock: late }, SESSION)).toBe(0);
    expect(renewals(n)).toBe(0);
    expect(lease(n, task).expires_at).toBe(iso(120));
  });
});

function pull(from: Node, to: Node): WireEvent[] {
  const events = servePull(from.db, "home", { node: to.nodeId, vector: {}, limit: 500 }).events;
  for (const event of events) applyEvent(to.db, event);
  return events;
}

/** Two nodes pull from each other until neither learns anything. */
function heal(a: Node, b: Node): void {
  for (let i = 0; i < 2; i++) {
    pull(a, b);
    pull(b, a);
  }
}

describe("automatic renewals at sync (CL-8)", () => {
  it("CL-8: an offline renewal never beats a release and re-claim or a take-over made elsewhere", async () => {
    for (const other of ["release-and-reclaim", "take-over"] as const) {
      at(0);
      const a = makeNode("alpha");
      const b = makeNode("beta");
      const task = claim(a);
      heal(a, b);
      at(61);
      await toolCall(a); // renewed before beta acts, and beta never hears of it
      expect(renewals(a)).toBe(1);
      at(other === "take-over" ? 121 : 70);
      if (other === "release-and-reclaim") handleClaim(wctx(b, b.humanId), { scope: "sample-app", action: "release", task_id: task, ttl_minutes: 120 });
      claim(b, { task_id: task, take_over: true, session: "human:cli" }, b.humanId);
      heal(a, b);
      expect(lease(a, task).holder).toBe(a.humanId);
      expect(lease(a, task)).toEqual(lease(b, task));
    }
  });

  it("CL-8: a renewal that arrives before its claim still counts, and creates no lease by itself", async () => {
    const a = makeNode("alpha");
    const task = claim(a);
    at(61);
    await toolCall(a);
    const observer = makeNode("gamma");
    const events = servePull(a.db, "home", { node: observer.nodeId, vector: {}, limit: 500 }).events;
    for (const event of [...events].reverse()) {
      applyEvent(observer.db, event);
      if (event.payload.renewal_of !== undefined) expect(lease(observer, task)).toBeUndefined();
    }
    expect(lease(observer, task)).toEqual(lease(a, task));
    rebuild(observer.db);
    expect(lease(observer, task)).toEqual(lease(a, task));
  });

  it("CL-8: a late renewal makes a stored later one count", async () => {
    const a = makeNode("alpha");
    const task = claim(a);
    for (const minute of [100, 170]) {
      at(minute);
      await toolCall(a);
    }
    const events = servePull(a.db, "home", { node: newId(), vector: {}, limit: 500 }).events;
    const [first, second] = events.filter((e) => e.payload.renewal_of !== undefined);
    const observer = makeNode("gamma");
    for (const event of events) if (event !== first && event !== second) applyEvent(observer.db, event);
    applyEvent(observer.db, second!);
    expect(lease(observer, task).expires_at).toBe(iso(120)); // made at 170, after the only expiry known here
    applyEvent(observer.db, first!);
    expect(lease(observer, task).expires_at).toBe(iso(290));
    expect(lease(observer, task)).toEqual(lease(a, task));
  });

  it("CL-8: a renewal dated before the claim it names changes nothing in either order", async () => {
    const a = makeNode("alpha");
    at(10);
    const task = claim(a);
    const claimed = lease(a, task);
    at(71);
    await toolCall(a);
    const events = servePull(a.db, "home", { node: newId(), vector: {}, limit: 500 }).events.map((e) =>
      e.payload.renewal_of === undefined ? e : { ...e, hlc: encodeHlc({ physical: START + 5 * MINUTE, counter: 0, node: e.originNode }) },
    );
    for (const order of [events, [...events].reverse()]) {
      const observer = makeNode("gamma");
      for (const event of order) applyEvent(observer.db, event);
      expect(renewals(observer)).toBe(1);
      expect(lease(observer, task)).toEqual(claimed);
      expect(lease(observer, task).expires_at).toBe(iso(130));
      rebuild(observer.db);
      expect(lease(observer, task)).toEqual(claimed);
    }
  });

  it("CL-8: property: any delivery order of a claim's renewals gives the lease a rebuild gives", () => {
    const a = makeNode("alpha");
    at(100);
    const task = claim(a);
    at(161);
    renewClaimsByActivity(wctx(a), SESSION);
    const events = servePull(a.db, "home", { node: newId(), vector: {}, limit: 500 }).events;
    const template = events.find((e) => e.payload.renewal_of !== undefined)!;
    const others = events.filter((e) => e !== template);
    const renewal = fc.record({ minute: fc.integer({ min: 0, max: 700 }), counter: fc.nat({ max: 2 }), valid: fc.boolean() });
    const delivery = fc
      .uniqueArray(renewal, { minLength: 1, maxLength: 10, selector: (r) => `${r.minute}-${r.counter}` })
      .chain((rs) => fc.tuple(fc.constant(rs), fc.shuffledSubarray([...rs.keys(), -1], { minLength: rs.length + 1 })));
    fc.assert(
      fc.property(delivery, ([rs, order]) => {
        at(1000);
        const observer = makeNode("gamma");
        const wire = rs.map(({ minute, counter, valid }, i): WireEvent => {
          const eventId = newId();
          const hlc = encodeHlc({ physical: START + minute * MINUTE, counter, node: template.originNode });
          return { ...template, eventId, rev: `1-${eventId}`, originSeq: 1000 + i, hlc, sessionRef: valid ? SESSION : "agent:session-2" };
        });
        for (const i of order) for (const event of i === -1 ? others : [wire[i]!]) applyEvent(observer.db, event);
        const live = lease(observer, task);
        let expiry = 220;
        for (const r of [...rs].sort((x, y) => x.minute - y.minute || x.counter - y.counter)) {
          if (r.valid && (r.minute > 100 || (r.minute === 100 && r.counter > 0)) && r.minute <= expiry) expiry = r.minute + 120;
        }
        expect(live.expires_at).toBe(iso(expiry));
        rebuild(observer.db);
        expect(lease(observer, task)).toEqual(live);
      }),
      { numRuns: 100 },
    );
  }, 120_000);

  it.each<[string, (e: WireEvent) => Partial<WireEvent>]>([
    ["another session", () => ({ sessionRef: "agent:session-2" })],
    ["no session", () => ({ sessionRef: null })],
    ["another session in the payload", (e) => ({ payload: { ...e.payload, session_ref: "agent:session-2" } })],
    ["another origin node", () => ({ originNode: newId() })],
    ["another client", () => ({ clientId: HUMAN_ID })],
    ["another TTL", (e) => ({ payload: { ...e.payload, ttl_minutes: 30 } })],
    ["a longer TTL", (e) => ({ payload: { ...e.payload, ttl_minutes: 600 } })],
    ["other paths", (e) => ({ payload: { ...e.payload, paths: ["docs/**"] } })],
    ["a time past the expiry", (e) => ({ hlc: encodeHlc({ physical: START + 121 * MINUTE, counter: 0, node: e.originNode }) })],
  ])("CL-8: a renewal with %s is ignored in either order and after a rebuild", async (_name, change) => {
    const a = makeNode("alpha");
    const task = claim(a);
    const claimed = lease(a, task);
    at(61);
    await toolCall(a);
    const events = servePull(a.db, "home", { node: newId(), vector: {}, limit: 500 }).events.map((e) =>
      e.payload.renewal_of === undefined ? e : { ...e, ...change(e) },
    );
    for (const order of [events, [...events].reverse()]) {
      const observer = makeNode("gamma");
      for (const event of order) applyEvent(observer.db, event);
      expect(renewals(observer)).toBe(1); // stored, but it extends nothing
      expect(lease(observer, task)).toEqual(claimed);
      rebuild(observer.db);
      expect(lease(observer, task)).toEqual(claimed);
    }
  });

  type Op = { kind: "tool" | "claim" | "release" | "take-over" | "sync"; node: number; minutes: number };

  it("CL-8: property: nodes converge on one lease under renewals, releases, take-overs and partitions", async () => {
    const op: fc.Arbitrary<Op> = fc.record({
      kind: fc.constantFrom("tool", "tool", "claim", "release", "take-over", "sync"),
      node: fc.nat({ max: 1 }),
      minutes: fc.integer({ min: 1, max: 100 }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 14 }), async (ops) => {
        at(0);
        const nodes = [makeNode("alpha"), makeNode("beta")] as const;
        const task = claim(nodes[0]);
        heal(...nodes);
        let minute = 0;
        for (const { kind, node, minutes } of ops) {
          at((minute += minutes));
          const n = nodes[node]!;
          try {
            if (kind === "tool") await toolCall(n);
            else if (kind === "sync") pull(nodes[1 - node]!, n);
            else if (kind === "claim") claim(n, { task_id: task });
            else if (kind === "take-over") claim(n, { task_id: task, take_over: true, session: "human:cli" }, n.humanId);
            else handleClaim(wctx(n, n.humanId), { scope: "sample-app", action: "release", task_id: task, ttl_minutes: 120 });
          } catch (err) {
            if (!(err instanceof CtxdError)) throw err;
          }
        }
        heal(...nodes);
        const expected = lease(nodes[0], task);
        expect(lease(nodes[1], task)).toEqual(expected);
        for (const n of nodes) {
          rebuild(n.db);
          expect(lease(n, task)).toEqual(expected);
        }
      }),
      { numRuns: 60 },
    );
  }, 120_000);
});
