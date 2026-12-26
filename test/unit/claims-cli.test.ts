import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli/claims.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { handleClaim, type ClaimInput } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-claims-cli-"));
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  const nodeId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, at);
  for (const scope of ["sample-app", "notes"]) db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(scope, scope, at);
  const ids: Record<string, string> = {};
  for (const [name, vendor] of [["human", "human"], ["agent-a", "openai"], ["agent-b", "openai"]] as const) {
    ids[name] = newId();
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(ids[name], name, vendor, nodeId, newId(), at);
  }
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(at);
  for (const scope of ["sample-app", "notes"]) db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(scope);
  for (const name of ["agent-a", "agent-b"]) db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${ids[name]}`);
  const clock = new HlcClock(nodeId);
  const claim = (name: string, input: Partial<ClaimInput> & { action: ClaimInput["action"] }): any =>
    handleClaim({ db, clock, nodeId, clientId: ids[name]!, assumedPools: ["pool-dev"] }, { scope: "sample-app", ttl_minutes: 120, ...input });
  const expire = (taskId: string): void => {
    db.prepare("UPDATE leases SET expires_at = '2000-01-01T00:00:00.000Z' WHERE task_id = ?").run(taskId);
  };
  const claims = (...args: string[]): number => run([...args, "--data-dir", dir]);
  const counts = (): unknown =>
    ["events", "entries", "leases", "claim_overlaps", "rejections"].map((t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get());
  return { db, claim, expire, claims, counts };
}

let lines: string[] = [];
let errors: string[] = [];
beforeEach(() => {
  lines = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
});

const output = (): string => lines.join("\n");

describe("ctxd claims (CL-11, CL-12)", () => {
  it("CL-11: says so when there are no claims", () => {
    const f = setup();
    expect(f.claims()).toBe(0);
    expect(output()).toBe("No claims.");
    lines = [];
    expect(f.claims("notes")).toBe(0);
    expect(output()).toBe("No claims in notes.");
  });

  it("CL-11, CL-12: lists an active claim with its task, scope, holder, session state, paths and expiry, changing nothing", () => {
    const f = setup();
    const { lease } = f.claim("agent-a", { action: "claim", title: "Task A", paths: ["src/sync/**"] });
    const before = f.counts();
    expect(f.claims()).toBe(0);
    expect(output()).toContain(`${lease.ref}  Task A`);
    expect(output()).toContain("scope: sample-app · active · holder: agent-a (session unknown)");
    expect(output()).toContain(`expires: ${lease.expires_at}`);
    expect(output()).toContain("paths: src/sync/**");
    expect(output()).toContain("overlaps: none");
    expect(output()).toContain("drift: none");
    expect(f.counts()).toEqual(before);
  });

  it("CL-12: shows the holder's recorded session state", () => {
    const f = setup();
    f.db
      .prepare(
        "INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc) SELECT 'agent-a:s1', client_id, 'sample-app', 'idle', ?, ? FROM clients WHERE name = 'agent-a'",
      )
      .run(new Date().toISOString(), new HlcClock("node-a").tick());
    f.claim("agent-a", { action: "claim", title: "Task A", session: "agent-a:s1" });
    f.claims();
    expect(output()).toContain("holder: agent-a (session idle)");
  });

  it("CL-11: marks an expired claim, and shows the new holder after a take-over", () => {
    const f = setup();
    const id = f.claim("agent-a", { action: "claim", title: "Task A" }).lease.task_id;
    f.expire(id);
    f.claims();
    expect(output()).toContain("· expired · holder: agent-a");
    expect(output()).toContain("paths: unknown");

    f.claim("agent-b", { action: "claim", task_id: id, take_over: true });
    lines = [];
    f.claims();
    expect(output()).toContain("· active · holder: agent-b");
    expect(output()).not.toContain("agent-a");
  });

  it("CL-11: names both sides of an overlap", () => {
    const f = setup();
    const a = f.claim("agent-a", { action: "claim", title: "Task A", paths: ["src/sync/**"] }).lease;
    const b = f.claim("agent-b", { action: "claim", title: "Task B", paths: ["src/sync/apply.ts"] }).lease;
    f.claims();
    expect(output()).toContain(`overlaps: ${b.ref} (agent-b): src/sync/** with src/sync/apply.ts`);
    expect(output()).toContain(`overlaps: ${a.ref} (agent-a): src/sync/apply.ts with src/sync/**`);
  });

  it("CL-11: keeps a released claim only when it recorded drift", () => {
    const f = setup();
    const clean = f.claim("agent-a", { action: "claim", title: "Clean task", paths: ["src/**"] }).lease.task_id;
    f.claim("agent-a", { action: "release", task_id: clean, changed_files: ["src/a.ts"] });
    const drifted = f.claim("agent-a", { action: "claim", title: "Drifted task", paths: ["src/**"] }).lease.task_id;
    f.claim("agent-a", { action: "release", task_id: drifted, changed_files: ["docs/x.md"] });
    f.claims();
    expect(output()).not.toContain("Clean task");
    expect(output()).toContain("Drifted task");
    expect(output()).toContain("· released ·");
    expect(output()).toContain("drift: docs/x.md");
  });

  it("CL-11: filters by scope", () => {
    const f = setup();
    f.claim("agent-a", { action: "claim", title: "App task" });
    f.claim("agent-a", { action: "claim", title: "Notes task", scope: "notes" });
    f.claims();
    expect(output()).toContain("App task");
    expect(output()).toContain("Notes task");
    lines = [];
    expect(f.claims("notes")).toBe(0);
    expect(output()).toContain("Notes task");
    expect(output()).not.toContain("App task");
  });

  it("CL-11: exits 1 with a short message for an unknown scope", () => {
    const f = setup();
    expect(f.claims("project-b")).toBe(1);
    expect(errors).toEqual(["ctxd claims: Scope not found: project-b"]);
    expect(lines).toEqual([]);
  });
});
