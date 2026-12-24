import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CtxdError } from "../../src/core/errors.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { handleClaim, type ClaimInput } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import type { WriteContext } from "../../src/store/write.js";

const HOUR = 3_600_000;

function setup(policy: "observe" | "warn" = "warn") {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-claim-facts-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO scopes (scope_id, name, intent_policy, created_at) VALUES ('scope-1', 'sample-app', ?, ?)").run(policy, at);
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(at);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', 'scope-1', 'write')").run();
  const ids: Record<string, string> = {};
  for (const name of ["agent-a", "agent-b"]) {
    ids[name] = newId();
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, 'openai', ?, ?, ?)").run(ids[name], name, nodeId, newId(), at);
    db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${ids[name]}`);
  }
  const clock = new HlcClock(nodeId);
  const ctx = (name: string): WriteContext => ({ db, clock, nodeId, clientId: ids[name]!, assumedPools: ["pool-dev"] });
  const run = (name: string, input: Partial<ClaimInput> & { action: ClaimInput["action"] }): any =>
    handleClaim(ctx(name), { scope: "sample-app", ttl_minutes: 120, ...input });
  /** A session row for agent-a, last seen `ageMs` ago. */
  const session = (state: string, ageMs: number, ref = "agent-a:s1", owner = "agent-a"): string => {
    const seen = new HlcClock(nodeId, () => Date.now() - ageMs).tick();
    db.prepare("INSERT OR REPLACE INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc) VALUES (?, ?, 'scope-1', ?, ?, ?)").run(ref, ids[owner], state, at, seen);
    return ref;
  };
  const listed = (taskId: string): any => run("agent-b", { action: "list" }).leases.find((l: { task_id: string }) => l.task_id === taskId);
  /** Expires the lease, then returns the CLAIM_STALE details agent-b gets. */
  const stale = (taskId: string): any => {
    db.prepare("UPDATE leases SET expires_at = ? WHERE task_id = ?").run(new Date(Date.now() - 1000).toISOString(), taskId);
    try {
      run("agent-b", { action: "claim", task_id: taskId });
    } catch (err) {
      expect((err as CtxdError).code).toBe("CLAIM_STALE");
      return (err as CtxdError).details;
    }
    throw new Error("expected CLAIM_STALE");
  };
  return { db, run, session, listed, stale };
}

describe("claim facts (CL-7, CL-8, CL-12)", () => {
  it("CL-8: CLAIM_STALE includes the holder's last activity in this scope", () => {
    const f = setup();
    const id = f.run("agent-a", { action: "claim", title: "Task A" }).lease.task_id;
    const details = f.stale(id);
    expect(details.last_activity).toEqual({ at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), kind: "claim" });
  });

  it.each([
    ["active", 5 * HOUR, "active"],
    ["active", 7 * HOUR, "unknown"],
    ["compacting", HOUR, "compacting"],
    ["compacting", 7 * HOUR, "unknown"],
    ["idle", 7 * HOUR, "idle"],
    ["ended", 7 * HOUR, "ended"],
  ])("CL-12: a %s session last seen %d ms ago is shown as %s, in the list and in CLAIM_STALE", (state, age, shown) => {
    const f = setup();
    const ref = f.session(state, age);
    const id = f.run("agent-a", { action: "claim", title: "Task A", session: ref }).lease.task_id;
    expect(f.listed(id).holder_session_state).toBe(shown);
    expect(f.stale(id).holder_session_state).toBe(shown);
  });

  it("CL-12: a holder on another node is shown as unknown even with a matching local session row", () => {
    const f = setup();
    const ref = f.session("active", 0);
    const id = f.run("agent-a", { action: "claim", title: "Task A", session: ref }).lease.task_id;
    f.db.prepare("UPDATE events SET origin_node = ? WHERE event_id = (SELECT claim_event FROM leases WHERE task_id = ?)").run(newId(), id);
    expect(f.listed(id).holder_session_state).toBe("unknown");
    expect(f.stale(id).holder_session_state).toBe("unknown");
  });

  it("CL-12: another client's session is not shown as the holder's", () => {
    const f = setup();
    const ref = f.session("active", 0, "agent-b:s1", "agent-b");
    const id = f.run("agent-a", { action: "claim", title: "Task A", session: ref }).lease.task_id;
    expect(f.listed(id).holder_session_state).toBe("unknown");
  });

  it("CL-8: the list shows current overlaps and writes nothing", () => {
    const f = setup();
    const a = f.run("agent-a", { action: "claim", title: "Task A", paths: ["src/**"] }).lease.task_id;
    const b = f.run("agent-b", { action: "claim", title: "Task B", paths: ["src/a.ts"] }).lease.task_id;
    const changes = (): number => (f.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    expect(f.listed(a).overlaps).toEqual([{ task_id: b, ref: expect.any(String), holder: "agent-b", patterns: [{ mine: "src/**", theirs: "src/a.ts" }] }]);
    expect(changes()).toBe(before);
    f.run("agent-b", { action: "release", task_id: b, changed_files: [] });
    expect(f.listed(a).overlaps).toEqual([]);
    expect(f.listed(b).overlaps).toEqual([]);
  });

  it("CL-8: an overlap under warn tells the agent to tell the user before proceeding", () => {
    for (const [policy, instruction] of [["warn", "Tell the user before proceeding"], ["observe", undefined]] as const) {
      const f = setup(policy);
      const first = f.run("agent-a", { action: "claim", title: "Task A", paths: ["src/a.ts"] });
      expect(first.instruction).toBeUndefined();
      expect(f.run("agent-b", { action: "claim", title: "Task B", paths: ["src/a.ts"] }).instruction).toBe(instruction);
    }
  });

  it("CL-8: replaying a warn claim's request_id repeats the current overlaps and the instruction, writing nothing", () => {
    const f = setup();
    const a = f.run("agent-a", { action: "claim", title: "Task A", paths: ["src/a.ts"] }).lease.task_id;
    const unknown = f.run("agent-a", { action: "claim", title: "Task U" }).lease.task_id;
    const input = { action: "claim" as const, title: "Task B", paths: ["src/a.ts"], request_id: newId() };
    const first = f.run("agent-b", input);
    const changes = (): number => (f.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    expect(f.run("agent-b", input)).toEqual(first);
    expect(first).toMatchObject({ overlaps: [{ task_id: a }], intent_unknown: [unknown], instruction: "Tell the user before proceeding" });
    expect(changes()).toBe(before);

    f.run("agent-a", { action: "release", task_id: a, changed_files: [] });
    const later = f.run("agent-b", input);
    expect(later.overlaps).toEqual([]);
    expect(later).not.toHaveProperty("instruction");
  });

  it("CL-8: replaying a claim another client has since taken over reports no overlaps for it", () => {
    const f = setup();
    f.run("agent-a", { action: "claim", title: "Task A", paths: ["src/a.ts"] });
    const input = { action: "claim" as const, title: "Task B", paths: ["src/a.ts"], request_id: newId() };
    const id = f.run("agent-b", input).lease.task_id;
    f.db.prepare("UPDATE leases SET expires_at = ? WHERE task_id = ?").run(new Date(Date.now() - 1000).toISOString(), id);
    f.run("agent-a", { action: "claim", task_id: id, take_over: true });
    const replay = f.run("agent-b", input);
    expect(replay.lease.holder).toBe("agent-a");
    expect(replay.overlaps).toEqual([]);
    expect(replay).not.toHaveProperty("instruction");
  });

  it("CL-7: changed and drifted files are capped at 200 with a count of the rest, on release and in the list", () => {
    const f = setup();
    const id = f.run("agent-a", { action: "claim", title: "Task A", paths: [] }).lease.task_id;
    const files = Array.from({ length: 205 }, (_, i) => `docs/f${String(i).padStart(3, "0")}.md`);
    const released = f.run("agent-a", { action: "release", task_id: id, changed_files: files });
    expect(released.changed_files).toEqual(files.slice(0, 200));
    expect(released.drift).toEqual(files.slice(0, 200));
    expect(released.changed_files_omitted).toBe(5);
    expect(released.drift_omitted).toBe(5);
    expect(f.listed(id).drift).toEqual(files.slice(0, 200));
    expect(f.listed(id).drift_omitted).toBe(5);
    // Only what is read is capped; the recorded drift stays complete.
    expect(JSON.parse((f.db.prepare("SELECT drift FROM leases WHERE task_id = ?").get(id) as { drift: string }).drift)).toHaveLength(205);
  });

  it("CL-7: exactly 200 files are returned whole, and unrecorded drift is null", () => {
    const f = setup();
    const id = f.run("agent-a", { action: "claim", title: "Task A", paths: [] }).lease.task_id;
    expect(f.listed(id).drift).toBeNull();
    const released = f.run("agent-a", { action: "release", task_id: id, changed_files: Array.from({ length: 200 }, (_, i) => `f${i}`) });
    expect(released.drift).toHaveLength(200);
    expect(released).not.toHaveProperty("drift_omitted");
    expect(released).not.toHaveProperty("changed_files_omitted");
  });
});
