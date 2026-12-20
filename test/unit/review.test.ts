import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { handleClaim } from "../../src/store/claim.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { addRule, buildReviewReport, listRules, removeRule, resolveEntry } from "../../src/store/review.js";
import { flagEntry, unflagEntry } from "../../src/store/flag.js";
import { FLAG_ACTIONS, printReport } from "../../src/cli/review.js";
import { CtxdError } from "../../src/core/errors.js";

/** Tests for `ctxd review` (SPEC v6 13, 10.4, 7.4, 7.5.4): the review report, approvals and rules. */

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-review-")), "ctxd.db");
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
  agentAId: string;
  agentBId: string;
}

function setup(intentPolicy: "observe" | "warn" | "strict" = "warn"): Fixture {
  const db = freshDb();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, intent_policy, created_at) VALUES ('scope-1', 'sample-app', ?, ?)").run(intentPolicy, now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const agentAId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(agentAId, nodeId, newId(), now());
  const agentBId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-b', 'openai', ?, ?, ?)").run(agentBId, nodeId, newId(), now());
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentAId}`);
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentBId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', 'scope-1', 'write')").run();
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, agentAId, agentBId };
}

function wctx(f: Fixture, clientId: string, assumedPools: string[] = ["pool-dev"]): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId, assumedPools };
}

describe("buildReviewReport", () => {
  it("lists a proposed entry (agent-written decision, no auto-accept rule)", () => {
    const f = setup();
    writeEntry(wctx(f, f.agentAId), { scope: "sample-app", kind: "decision", title: "Use SQLite", body: "Because it's simple.", request_id: newId() } as never);

    const report = buildReviewReport(f.db);
    expect(report.proposed).toHaveLength(1);
    expect(report.proposed[0]!.kind).toBe("decision");
    expect(report.proposed[0]!.created_by).toBe("agent-a");
  });

  it("reports conflicted and auto_resolved as empty: both are M3 sync artifacts this single-node build never produces", () => {
    const f = setup();
    const report = buildReviewReport(f.db);
    expect(report.conflicted).toEqual([]);
    expect(report.auto_resolved).toEqual([]);
  });

  it("flags two entries sharing a kind+slug in one scope as a name clash", () => {
    const f = setup();
    writeEntry(wctx(f, f.agentAId), { scope: "sample-app", kind: "task", title: "Ship it", body: "Ship it", request_id: newId() } as never);
    writeEntry(wctx(f, f.agentAId), { scope: "sample-app", kind: "task", title: "Ship it", body: "Ship it again", request_id: newId() } as never);

    const report = buildReviewReport(f.db);
    expect(report.name_clashes).toHaveLength(1);
    expect(report.name_clashes[0]!.refs).toHaveLength(2);
  });

  it("flags two skills sharing a skill_name (not title alone) as a name clash", () => {
    const f = setup();
    const body = (desc: string) => `---\nname: my-skill\ndescription: ${desc}\n---\ndo the thing`;
    writeEntry(wctx(f, f.agentAId), { scope: "sample-app", kind: "skill", title: "my-skill", body: body("First version."), request_id: newId() } as never);
    writeEntry(wctx(f, f.agentAId), { scope: "sample-app", kind: "skill", title: "my-skill", body: body("Second version."), request_id: newId() } as never);

    const report = buildReviewReport(f.db);
    const clash = report.name_clashes.find((c) => c.kind === "skill");
    expect(clash?.name).toBe("my-skill");
    expect(clash?.refs).toHaveLength(2);
  });

  it("lists a release's drift under a strict intent policy, but not under warn", () => {
    for (const policy of ["strict", "warn"] as const) {
      const f = setup(policy);
      const claimed = handleClaim(wctx(f, f.agentAId), {
        scope: "sample-app",
        action: "claim",
        title: "Task",
        paths: ["src/a.ts"],
        ttl_minutes: 120,
      } as never) as { lease: { task_id: string } };
      handleClaim(wctx(f, f.agentAId), {
        scope: "sample-app",
        action: "release",
        task_id: claimed.lease.task_id,
        changed_files: ["src/a.ts", "src/b.ts"],
        ttl_minutes: 120,
      } as never);

      const report = buildReviewReport(f.db);
      if (policy === "strict") {
        expect(report.drift).toHaveLength(1);
        expect(report.drift[0]!.drift).toEqual(["src/b.ts"]);
      } else {
        expect(report.drift).toEqual([]);
      }
    }
  });

  it("lists a stale-claim takeover", () => {
    const f = setup();
    const first = handleClaim(wctx(f, f.agentAId), { scope: "sample-app", action: "claim", title: "Task", ttl_minutes: 15 } as never) as {
      lease: { task_id: string };
    };
    f.db.prepare("UPDATE leases SET expires_at = ? WHERE task_id = ?").run(new Date(Date.now() - 60_000).toISOString(), first.lease.task_id);
    handleClaim(wctx(f, f.agentBId), { scope: "sample-app", action: "claim", task_id: first.lease.task_id, take_over: true, ttl_minutes: 120 } as never);

    const report = buildReviewReport(f.db);
    expect(report.takeovers).toHaveLength(1);
    expect(report.takeovers[0]!.holder).toBe("agent-b");
    expect(report.takeovers[0]!.taken_over_from).toBe("agent-a");
  });

  it("summarizes recent rejections by client, scope and code", () => {
    const f = setup();
    f.db
      .prepare("INSERT INTO rejections (rejection_id, client_id, scope_id, entry_id, tool, code, detail, at) VALUES (?, ?, 'scope-1', NULL, 'context_write', 'REV_CONFLICT', NULL, ?)")
      .run(newId(), f.agentAId, now());
    f.db
      .prepare("INSERT INTO rejections (rejection_id, client_id, scope_id, entry_id, tool, code, detail, at) VALUES (?, ?, 'scope-1', NULL, 'context_write', 'REV_CONFLICT', NULL, ?)")
      .run(newId(), f.agentAId, now());

    const report = buildReviewReport(f.db);
    expect(report.rejections).toEqual([{ client: "agent-a", scope: "sample-app", code: "REV_CONFLICT", count: 2 }]);
  });

  it("excludes rejections older than the window", () => {
    const f = setup();
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
    f.db
      .prepare("INSERT INTO rejections (rejection_id, client_id, scope_id, entry_id, tool, code, detail, at) VALUES (?, ?, 'scope-1', NULL, 'context_write', 'REV_CONFLICT', NULL, ?)")
      .run(newId(), f.agentAId, old);

    expect(buildReviewReport(f.db, 7).rejections).toEqual([]);
  });
});

describe("resolveEntry (ctxd review --approve, human only)", () => {
  it("moves a proposed entry to active", () => {
    const f = setup();
    const result = writeEntry(wctx(f, f.agentAId), { scope: "sample-app", kind: "decision", title: "D", body: "b", request_id: newId() } as never) as {
      ref: string;
      id: string;
    };
    const resolved = resolveEntry(wctx(f, f.humanId), result.ref);
    expect(resolved.status).toBe("active");
    expect(resolved.kind).toBe("decision"); // W5.4: callers (ctxd review --approve) use this to decide whether to schedule a skill sync
  });

  it("records approved_by/approved_hlc as the human who approved (W5.1)", () => {
    const f = setup();
    const result = writeEntry(wctx(f, f.agentAId), { scope: "sample-app", kind: "decision", title: "D", body: "b", request_id: newId() } as never) as {
      ref: string;
      id: string;
    };
    resolveEntry(wctx(f, f.humanId), result.ref);
    const row = f.db.prepare("SELECT approved_by, approved_hlc FROM entries WHERE entry_id = ?").get(result.id) as { approved_by: string | null; approved_hlc: string | null };
    expect(row.approved_by).toBe(f.humanId);
    expect(row.approved_hlc).not.toBeNull();
  });

  it("refuses a non-human client", () => {
    const f = setup();
    const result = writeEntry(wctx(f, f.agentAId), { scope: "sample-app", kind: "decision", title: "D", body: "b", request_id: newId() } as never) as {
      ref: string;
    };
    expect(() => resolveEntry(wctx(f, f.agentAId), result.ref)).toThrow(CtxdError);
  });

  it("refuses an entry that is not proposed or conflicted", () => {
    const f = setup();
    const result = writeEntry(wctx(f, f.humanId), { scope: "sample-app", kind: "note", title: "N", body: "b", request_id: newId() } as never) as {
      ref: string;
    };
    expect(() => resolveEntry(wctx(f, f.humanId), result.ref)).toThrow(CtxdError);
  });
});

describe("review rules (SPEC v6 10.4, human only, narrow by construction)", () => {
  it("adds and lists a rule naming a client", () => {
    const f = setup();
    addRule(wctx(f, f.humanId), "sample-app", { kind: "convention", client: "agent-a", action: "auto-accept" });
    expect(listRules(f.db, "sample-app")).toEqual([{ kind: "convention", client: "agent-a", action: "auto-accept" }]);
  });

  it("rejects a rule naming neither a client nor confirmed_by_user", () => {
    const f = setup();
    expect(() => addRule(wctx(f, f.humanId), "sample-app", { kind: "decision", action: "auto-accept" })).toThrow(CtxdError);
  });

  it("rejects a rule for kind skill or preference", () => {
    const f = setup();
    expect(() => addRule(wctx(f, f.humanId), "sample-app", { kind: "skill", client: "agent-a", action: "auto-accept" })).toThrow(CtxdError);
    expect(() => addRule(wctx(f, f.humanId), "sample-app", { kind: "preference", client: "agent-a", action: "auto-accept" })).toThrow(CtxdError);
  });

  it("refuses a non-human client", () => {
    const f = setup();
    expect(() => addRule(wctx(f, f.agentAId), "sample-app", { kind: "convention", client: "agent-a", action: "auto-accept" })).toThrow(CtxdError);
  });

  it("removes a rule by index", () => {
    const f = setup();
    addRule(wctx(f, f.humanId), "sample-app", { kind: "convention", client: "agent-a", action: "auto-accept" });
    addRule(wctx(f, f.humanId), "sample-app", { kind: "decision", confirmed_by_user: true, action: "auto-accept" });
    const rules = removeRule(wctx(f, f.humanId), "sample-app", 0);
    expect(rules).toEqual([{ kind: "decision", confirmed_by_user: true, action: "auto-accept" }]);
  });

  it("a rule actually takes effect on the next matching write", () => {
    const f = setup();
    addRule(wctx(f, f.humanId), "sample-app", { kind: "decision", client: "agent-a", action: "auto-accept" });
    const result = writeEntry(wctx(f, f.agentAId), { scope: "sample-app", kind: "decision", title: "D", body: "b", request_id: newId() } as never) as {
      status: string;
    };
    expect(result.status).toBe("active");
    expect(buildReviewReport(f.db).proposed).toEqual([]);
  });

  it("records approved_by/approved_hlc at creation for an auto-accepted write (W5.1)", () => {
    const f = setup();
    addRule(wctx(f, f.humanId), "sample-app", { kind: "decision", client: "agent-a", action: "auto-accept" });
    const result = writeEntry(wctx(f, f.agentAId), { scope: "sample-app", kind: "decision", title: "D", body: "b", request_id: newId() } as never) as {
      id: string;
      status: string;
    };
    const row = f.db.prepare("SELECT approved_by, approved_hlc FROM entries WHERE entry_id = ?").get(result.id) as { approved_by: string | null; approved_hlc: string | null };
    expect(row.approved_by).toBe(f.agentAId);
    expect(row.approved_hlc).not.toBeNull();
  });

  it("leaves approved_by/approved_hlc unset for a plain unreviewed write (no rule, human or default-active kind)", () => {
    const f = setup();
    const human = writeEntry(wctx(f, f.humanId), { scope: "sample-app", kind: "decision", title: "D", body: "b", request_id: newId() } as never) as { id: string };
    const row = f.db.prepare("SELECT approved_by, approved_hlc FROM entries WHERE entry_id = ?").get(human.id) as { approved_by: string | null; approved_hlc: string | null };
    expect(row.approved_by).toBeNull();
    expect(row.approved_hlc).toBeNull();
  });

  it("review.remembered_rules off (PRD-feature-flags-v1): a matching rule is ignored and the write stays proposed", () => {
    const f = setup();
    addRule(wctx(f, f.humanId), "sample-app", { kind: "decision", client: "agent-a", action: "auto-accept" });
    const ctx: WriteContext = { ...wctx(f, f.agentAId), flags: new Map([["review.remembered_rules", false]]) };
    const result = writeEntry(ctx, { scope: "sample-app", kind: "decision", title: "D", body: "b", request_id: newId() } as never) as {
      status: string;
    };
    expect(result.status).toBe("proposed");
    expect(buildReviewReport(f.db).proposed).toHaveLength(1);
  });
});

describe("flagged entries in review (CH-3, CH-AC-1)", () => {
  afterEach(() => vi.restoreAllMocks());

  function reviewOutput(f: Fixture): string {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => void lines.push(String(line ?? "")));
    printReport(buildReviewReport(f.db));
    vi.restoreAllMocks();
    return lines.join("\n");
  }

  function humanDecision(f: Fixture, title: string): string {
    const created = writeEntry(wctx(f, f.humanId, []), { scope: "sample-app", kind: "decision", title, body: "Body.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    return created.ref;
  }

  it("is empty, and review prints no Flagged section, when nothing is flagged", () => {
    const f = setup();
    humanDecision(f, "Use SQLite");
    expect(buildReviewReport(f.db).flagged).toEqual([]);
    const out = reviewOutput(f);
    expect(out).toContain("0 flagged");
    expect(out).not.toContain("Flagged:");
  });

  it("CH-AC-1: a decision an agent flags as wrong is listed in ctxd review with the flag and its reason", () => {
    const f = setup();
    const ref = humanDecision(f, "Cache layer");
    flagEntry(wctx(f, f.agentAId), { ref, problem: "wrong", reason: "Reads bypass the cache now.", request_id: newId() });

    const flagged = buildReviewReport(f.db).flagged;
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({ ref, kind: "decision", title: "Cache layer" });
    expect(flagged[0]!.flags).toEqual([{ problem: "wrong", reason: "Reads bypass the cache now.", flagged_by: "agent-a", at: expect.any(String) }]);
    const hlc = (f.db.prepare("SELECT flagged_hlc FROM flags").get() as { flagged_hlc: string }).flagged_hlc;
    expect(flagged[0]!.flags[0]!.at).toBe(hlc);

    const out = reviewOutput(f);
    expect(out).toContain("1 flagged");
    expect(out).toContain(`Flagged:\n  ${ref}  [decision] Cache layer\n    wrong: Reads bypass the cache now. (agent-a, ${hlc})`);
    for (const action of FLAG_ACTIONS) expect(out).toContain(action);
  });

  it("lists every open flag from different agents, oldest first, and drops resolved ones", () => {
    const f = setup();
    const ref = humanDecision(f, "Cache layer");
    const other = humanDecision(f, "Use SQLite");
    flagEntry(wctx(f, f.agentAId), { ref, problem: "wrong", reason: "First.", request_id: newId() });
    flagEntry(wctx(f, f.agentBId), { ref, problem: "stale", reason: "Second.", request_id: newId() });
    flagEntry(wctx(f, f.agentBId), { ref: other, problem: "duplicate", reason: "Same as another.", request_id: newId() });

    const report = buildReviewReport(f.db).flagged;
    expect(report).toHaveLength(2);
    const cache = report.find((i) => i.ref === ref)!;
    expect(cache.flags.map((x) => [x.problem, x.reason, x.flagged_by])).toEqual([
      ["wrong", "First.", "agent-a"],
      ["stale", "Second.", "agent-b"],
    ]);

    unflagEntry(wctx(f, f.humanId, []), ref);
    expect(buildReviewReport(f.db).flagged.map((i) => i.ref)).toEqual([other]);

    flagEntry(wctx(f, f.agentAId), { ref, problem: "unsafe", reason: "Third.", request_id: newId() });
    const again = buildReviewReport(f.db).flagged.find((i) => i.ref === ref)!;
    expect(again.flags.map((x) => x.reason)).toEqual(["Third."]);

    unflagEntry(wctx(f, f.humanId, []), ref);
    unflagEntry(wctx(f, f.humanId, []), other);
    expect(buildReviewReport(f.db).flagged).toEqual([]);
    expect(reviewOutput(f)).not.toContain("Flagged:");
  });

  it("keeps an entry whose flags an edit closed, still flagged, listed until it is unflagged (#284)", () => {
    const f = setup();
    const created = writeEntry(wctx(f, f.humanId, []), { scope: "sample-app", kind: "note", title: "Ports", body: "Old.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    flagEntry(wctx(f, f.agentAId), { ref: created.ref, problem: "stale", reason: "Ports moved.", request_id: newId() });
    const rev = (f.db.prepare("SELECT content_rev FROM entries WHERE entry_id = ?").get(created.id) as { content_rev: string }).content_rev;
    writeEntry(wctx(f, f.humanId, []), { scope: "sample-app", kind: "note", id: created.id, expected_rev: rev, title: "Ports", body: "New.", request_id: newId() } as never);
    expect((f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(created.id) as { status: string }).status).toBe("flagged");

    expect(buildReviewReport(f.db).flagged).toEqual([{ ref: created.ref, kind: "note", title: "Ports", flags: [] }]);
    expect(reviewOutput(f)).toContain(`  ${created.ref}  [note] Ports\n    no open flags (closed by an edit); unflag to restore its status`);

    unflagEntry(wctx(f, f.humanId, []), created.ref);
    expect(buildReviewReport(f.db).flagged).toEqual([]);
  });

  it("prints an agent's flag reason on one line, so it cannot forge review lines or send terminal escapes", () => {
    const f = setup();
    const ref = humanDecision(f, "Cache layer");
    flagEntry(wctx(f, f.agentAId), { ref, problem: "wrong", reason: "Bad.\n  ctxd://sample-app/x  [decision] Fake\u001b[2J\u202eend\u200b\ufeff\u2028!", request_id: newId() });
    const out = reviewOutput(f);
    expect(out).not.toMatch(/[\u001b\u202e\u200b\ufeff\u2028]/);
    expect(out).toContain("    wrong: Bad.   ctxd://sample-app/x  [decision] Fake[2Jend ! (agent-a,");
    expect(out.split("\n").filter((l) => l.includes("ctxd://sample-app/x"))).toHaveLength(1);
  });
});
