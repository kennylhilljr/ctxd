import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { CtxdError } from "../../src/core/errors.js";
import { runInit } from "../../src/cli/init.js";
import { resolveHumanWriteContext } from "../../src/cli/common.js";
import { run } from "../../src/cli/review.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { listRules } from "../../src/store/review.js";
import { flagEntry } from "../../src/store/flag.js";
import { purgeEntry } from "../../src/store/purge.js";
import { rebuild } from "../../src/store/rebuild.js";
import { reviewApproveAndRemember, reviewEdit, reviewReject } from "../../src/store/review-actions.js";

/** TS-5, FR-11: `ctxd review` rejects, edits and approves, and approves and remembers proposed entries (#371). */

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
  agentId: string;
}

function setup(): Fixture {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-review-proposed-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, intent_policy, created_at) VALUES ('scope-1', 'sample-app', 'warn', ?)").run(now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  const agentId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(agentId, nodeId, newId(), now());
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', 'scope-1', 'write')").run();
  return { db, clock: new HlcClock(nodeId), nodeId, humanId, agentId };
}

function wctx(f: Fixture, clientId: string, flags?: Map<string, boolean>): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId, assumedPools: ["pool-dev"], ...(flags ? { flags } : {}) };
}

const human = (f: Fixture, flags?: Map<string, boolean>) => wctx(f, f.humanId, flags);
const agent = (f: Fixture) => wctx(f, f.agentId);

function proposed(f: Fixture, kind = "fact", title = "Ports"): { id: string; ref: string } {
  const r = writeEntry(agent(f), { scope: "sample-app", kind, title, body: "Old.", request_id: newId() } as never);
  if ("held" in r) throw new Error("unexpected hold");
  expect(r.status).toBe("proposed");
  return { id: r.id, ref: r.ref };
}

function entry(f: Fixture, id: string): { status: string; title: string; body: string } {
  return f.db.prepare("SELECT status, title, body FROM entries WHERE entry_id = ?").get(id) as never;
}

function eventCount(f: Fixture): number {
  return (f.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof CtxdError ? err.code : `non-CtxdError: ${String(err)}`;
  }
  return undefined;
}

const SECRET = `key AKIA${"ABCDEFGHIJKLMNOP"}`;

describe("TS-5 FR-11 review actions on proposed entries (#371)", () => {
  it("reject archives the entry by a status event", () => {
    const f = setup();
    const e = proposed(f);
    const before = eventCount(f);
    expect(reviewReject(human(f), e.ref)).toEqual({ ref: e.ref, status: "archived" });
    expect(entry(f, e.id).status).toBe("archived");
    expect(eventCount(f)).toBe(before + 1);
  });

  it("edit and approve changes the content and makes it active, as two events", () => {
    const f = setup();
    const e = proposed(f);
    const before = eventCount(f);
    expect(reviewEdit(human(f), e.ref, { title: "Port list", body: "New." }).status).toBe("active");
    expect(entry(f, e.id)).toEqual({ status: "active", title: "Port list", body: "New." });
    expect(eventCount(f)).toBe(before + 2);
  });

  it("edit and approve rolls back the edit when the approval fails", () => {
    const f = setup();
    const e = proposed(f);
    const before = eventCount(f);
    f.db.exec("CREATE TRIGGER no_resolve BEFORE INSERT ON events WHEN NEW.op = 'resolve' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    expect(() => reviewEdit(human(f), e.ref, { body: "New." })).toThrow("boom");
    expect(entry(f, e.id)).toEqual({ status: "proposed", title: "Ports", body: "Old." });
    expect(eventCount(f)).toBe(before);
  });

  it("a secret in the edited text is rejected, changes nothing and records the rejection", () => {
    const f = setup();
    const e = proposed(f);
    const before = eventCount(f);
    expect(codeOf(() => reviewEdit(human(f), e.ref, { body: SECRET }))).toBe("REDACTED_SECRET");
    expect(entry(f, e.id)).toEqual({ status: "proposed", title: "Ports", body: "Old." });
    expect(eventCount(f)).toBe(before);
    const row = f.db.prepare("SELECT code, detail FROM rejections WHERE entry_id = ?").get(e.id) as { code: string; detail: string };
    expect(row.code).toBe("REDACTED_SECRET");
    expect(row.detail).toMatch(/^detectors: /);
    expect(row.detail).not.toContain("AKIA");
  });

  it("edit and approve of an immutable decision is refused and leaves it proposed", () => {
    const f = setup();
    const e = proposed(f, "decision", "Use SQLite");
    expect(codeOf(() => reviewEdit(human(f), e.ref, { body: "New." }))).toBe("IMMUTABLE_KIND");
    expect(entry(f, e.id).status).toBe("proposed");
  });

  it("a title-only edit that breaks a skill's name match is refused, for a proposed or flagged skill", () => {
    const f = setup();
    const body = "---\nname: build-helper\ndescription: Builds things.\n---\n\nRun the build.";
    const r = writeEntry(agent(f), { scope: "sample-app", kind: "skill", title: "build-helper", body, request_id: newId() } as never);
    if ("held" in r) throw new Error("unexpected hold");
    const before = eventCount(f);
    expect(codeOf(() => reviewEdit(human(f), r.ref, { title: "deploy-helper" }))).toBe("VALIDATION");
    expect(entry(f, r.id)).toEqual({ status: "proposed", title: "build-helper", body });
    expect(eventCount(f)).toBe(before);

    flagEntry(human(f), { ref: r.ref, problem: "wrong", reason: "x", request_id: newId() });
    expect(codeOf(() => reviewEdit(human(f), r.ref, { title: "deploy-helper" }))).toBe("VALIDATION");
    expect(entry(f, r.id)).toEqual({ status: "flagged", title: "build-helper", body });
  });

  it("approve and remember approves and adds one narrow rule", () => {
    const f = setup();
    const e = proposed(f);
    const result = reviewApproveAndRemember(human(f), e.ref);
    expect(result.status).toBe("active");
    expect(listRules(f.db, "sample-app")).toEqual([{ kind: "fact", client: "agent-a", action: "auto-accept" }]);
    const next = writeEntry(agent(f), { scope: "sample-app", kind: "fact", title: "Next", body: "B.", request_id: newId() } as never);
    expect("held" in next ? "held" : next.status).toBe("active");
  });

  it("approve and remember does not add the same rule twice", () => {
    const f = setup();
    const a = proposed(f, "fact", "One");
    const b = proposed(f, "fact", "Two");
    reviewApproveAndRemember(human(f), a.ref);
    reviewApproveAndRemember(human(f), b.ref);
    expect(entry(f, b.id).status).toBe("active");
    expect(listRules(f.db, "sample-app")).toHaveLength(1);
  });

  it("with review.remembered_rules off, remember is refused and nothing changes", () => {
    const f = setup();
    const e = proposed(f);
    const before = eventCount(f);
    const off = new Map([["review.remembered_rules", false]]);
    expect(() => reviewApproveAndRemember(human(f, off), e.ref)).toThrow(/review\.remembered_rules is off/);
    expect(entry(f, e.id).status).toBe("proposed");
    expect(listRules(f.db, "sample-app")).toEqual([]);
    expect(eventCount(f)).toBe(before);
  });

  it("remember is refused for a kind no rule may accept, and nothing changes", () => {
    const f = setup();
    const e = proposed(f, "preference", "Tabs");
    const before = eventCount(f);
    expect(codeOf(() => reviewApproveAndRemember(human(f), e.ref))).toBe("VALIDATION");
    expect(entry(f, e.id).status).toBe("proposed");
    expect(eventCount(f)).toBe(before);
  });

  it("refuses agents, entries that are not proposed, and purged entries", () => {
    const f = setup();
    const e = proposed(f);
    const actions = (ctx: WriteContext, ref: string) => [
      () => reviewReject(ctx, ref),
      () => reviewEdit(ctx, ref, { body: "New." }),
      () => reviewApproveAndRemember(ctx, ref),
    ];
    for (const act of actions(agent(f), e.ref)) expect(codeOf(act)).toBe("NOT_ALLOWED");
    expect(entry(f, e.id).status).toBe("proposed");

    reviewReject(human(f), e.ref);
    for (const act of actions(human(f), e.ref)) expect(codeOf(act)).toBe("VALIDATION");

    const gone = proposed(f, "fact", "Gone");
    purgeEntry(human(f), gone.ref, "test");
    for (const act of actions(human(f), gone.ref)) expect(codeOf(act)).toBe("NOT_FOUND");
  });

  it("a rebuild from the event log gives the same entries and rules", () => {
    const f = setup();
    reviewReject(human(f), proposed(f, "fact", "One").ref);
    reviewEdit(human(f), proposed(f, "fact", "Two").ref, { body: "New." });
    reviewApproveAndRemember(human(f), proposed(f, "lesson", "Three").ref);
    const state = () => ({
      entries: f.db.prepare("SELECT entry_id, status, title, body, content_rev, status_rev FROM entries ORDER BY entry_id").all(),
      rules: listRules(f.db, "sample-app"),
    });
    const before = state();
    // The fixture inserts its scope, clients and pools directly, and replay keeps those rows.
    rebuild(f.db);
    expect(state()).toEqual(before);
  });
});

describe("TS-5 FR-11 ctxd review options for proposed entries (#371)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function sandbox() {
    const root = mkdtempSync(join(tmpdir(), "ctxd-review-proposed-cli-"));
    const configPath = join(root, "config.toml");
    const dataDir = join(root, "data");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    expect(runInit({ configPath, dataDir, name: "air", role: "home" })).toBe(0);
    const open = () => openDatabase(join(dataDir, "ctxd.db"));
    return {
      out,
      configPath,
      review: (...flags: string[]) => run([...flags, "--data-dir", dataDir, "--config", configPath]),
      /** A `_me` entry, set to proposed directly: the CLI's own writes are active. */
      entry(): { ref: string; id: string } {
        const db = open();
        try {
          const r = writeEntry(resolveHumanWriteContext(db), { scope: "_me", kind: "note", title: "Ports", body: "Old.", request_id: newId() } as never);
          if ("held" in r) throw new Error("unexpected hold");
          db.prepare("UPDATE entries SET status = 'proposed' WHERE entry_id = ?").run(r.id);
          return { ref: r.ref, id: r.id };
        } finally {
          db.close();
        }
      },
      read(id: string) {
        const db = open();
        try {
          const row = db.prepare("SELECT status, body FROM entries WHERE entry_id = ?").get(id) as { status: string; body: string };
          return { ...row, rules: listRules(db, "_me").length };
        } finally {
          db.close();
        }
      },
    };
  }

  it("--reject archives", async () => {
    const s = sandbox();
    const e = s.entry();
    expect(await s.review("--reject", e.ref)).toBe(0);
    expect(s.read(e.id).status).toBe("archived");
    expect(s.out.join("\n")).toContain(`${e.ref} rejected -> archived`);
  });

  it("--edit on a proposed entry edits and approves it", async () => {
    const s = sandbox();
    const e = s.entry();
    expect(await s.review("--edit", e.ref, "--body", "New.")).toBe(0);
    expect(s.read(e.id)).toEqual({ status: "active", body: "New.", rules: 0 });
    expect(s.out.join("\n")).toContain(`${e.ref} edited and approved -> active`);
  });

  it("--approve with --remember approves and adds a rule", async () => {
    const s = sandbox();
    const e = s.entry();
    expect(await s.review("--approve", e.ref, "--remember")).toBe(0);
    expect(s.read(e.id)).toEqual({ status: "active", body: "Old.", rules: 1 });
  });

  it("--remember with the flag off says so and changes nothing", async () => {
    const s = sandbox();
    const e = s.entry();
    writeFileSync(s.configPath, readFileSync(s.configPath, "utf8").replace("[features]", '[features]\n"review.remembered_rules" = false'));
    // The CLI reads flags only when run as the ctxd entry point, from the --config on its command line.
    const argv = process.argv;
    process.argv = ["node", "/sample-app/cli/index.js", "review", "--config", s.configPath];
    try {
      expect(await s.review("--approve", e.ref, "--remember")).toBe(1);
    } finally {
      process.argv = argv;
    }
    expect(s.read(e.id)).toEqual({ status: "proposed", body: "Old.", rules: 0 });
    expect(s.out.join("\n")).toContain("review.remembered_rules is off");
  });

  it("refuses --remember without --approve, and --reject with another action", async () => {
    const s = sandbox();
    const e = s.entry();
    expect(await s.review("--reject", e.ref, "--remember")).toBe(1);
    expect(await s.review("--reject", e.ref, "--approve", e.ref)).toBe(1);
    expect(s.read(e.id)).toEqual({ status: "proposed", body: "Old.", rules: 0 });
  });

  it("refuses an entry action mixed with rule management, and changes neither", async () => {
    const s = sandbox();
    const e = s.entry();
    expect(await s.review("--add-rule", "--scope", "_me", "--kind", "fact", "--client", "agent-a")).toBe(0);
    const removeRule = ["--remove-rule", "--scope", "_me", "--index", "0"];
    const addRule = ["--add-rule", "--scope", "_me", "--kind", "note", "--client", "agent-a"];
    for (const flags of [
      ["--reject", e.ref, ...removeRule],
      ["--reject", e.ref, ...addRule],
      ["--reject", e.ref, "--rules", "--scope", "_me"],
      ["--approve", e.ref, ...removeRule],
      ["--approve", e.ref, "--remember", "--add-rule"],
      ["--edit", e.ref, "--body", "New.", ...addRule],
      [...addRule, "--remove-rule", "--index", "0"],
    ]) {
      s.out.length = 0;
      expect(await s.review(...flags), flags.join(" ")).toBe(1);
      expect(s.out.join("\n")).toContain("use only one of");
      expect(s.read(e.id)).toEqual({ status: "proposed", body: "Old.", rules: 1 });
    }
  });
});
