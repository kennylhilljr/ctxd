import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { handleClaim, type ClaimInput } from "../../src/store/claim.js";
import { flagEntry } from "../../src/store/flag.js";
import { rebuild } from "../../src/store/rebuild.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { CtxdError } from "../../src/core/errors.js";

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-claim-")), "ctxd.db");
  return openDatabase(path, { create: true });
}

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  agentAId: string;
  agentBId: string;
  humanId: string;
}

function setup(intentPolicy: "observe" | "warn" | "strict" = "warn"): Fixture {
  const db = freshDb();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, intent_policy, created_at) VALUES (?, 'sample-app', ?, ?)").run("scope-1", intentPolicy, now());

  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(
    humanId,
    nodeId,
    newId(),
    now(),
  );
  const agentAId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(
    agentAId,
    nodeId,
    newId(),
    now(),
  );
  const agentBId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-b', 'openai', ?, ?, ?)").run(
    agentBId,
    nodeId,
    newId(),
    now(),
  );
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentAId}`);
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentBId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', 'scope-1', 'write')").run();
  return { db, clock: new HlcClock(nodeId), nodeId, agentAId, agentBId, humanId };
}

function wctx(f: Fixture, clientId: string, assumedPools: string[] = []): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId, assumedPools };
}

function claim(input: Partial<ClaimInput> & { scope: string; action: ClaimInput["action"] }): ClaimInput {
  return { ttl_minutes: 120, ...input };
}

function grantReadOnly(f: Fixture): void {
  f.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-read', 'pool-read', ?)").run(now());
  f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-read', ?)").run(`client:${f.agentBId}`);
  f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-read', 'scope-1', 'read')").run();
}

describe("handleClaim (SPEC v6 section 7.5)", () => {
  it("creates a task and claims it when given a title", () => {
    const f = setup();
    const result = handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Wire context_claim", paths: ["src/store/claim.ts"] })) as {
      lease: { holder: string; state: string; paths: string[] | null };
      overlaps: unknown[];
    };
    expect(result.lease.holder).toBe("agent-a");
    expect(result.lease.state).toBe("active");
    expect(result.lease.paths).toEqual(["src/store/claim.ts"]);
    expect(result.overlaps).toEqual([]);
  });

  it("renews the same holder's active claim, extending expires_at", () => {
    const f = setup();
    const first = handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task", ttl_minutes: 15 })) as {
      lease: { task_id: string; expires_at: string };
    };
    const renewed = handleClaim(
      wctx(f, f.agentAId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", task_id: first.lease.task_id, ttl_minutes: 120 }),
    ) as { lease: { expires_at: string } };
    expect(Date.parse(renewed.lease.expires_at)).toBeGreaterThan(Date.parse(first.lease.expires_at));
  });

  it("refuses a second holder with CLAIM_HELD while the lease is active", () => {
    const f = setup();
    const first = handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task" })) as {
      lease: { task_id: string };
    };
    try {
      handleClaim(wctx(f, f.agentBId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", task_id: first.lease.task_id }));
      expect.fail("expected CLAIM_HELD");
    } catch (err) {
      expect(err).toBeInstanceOf(CtxdError);
      expect((err as CtxdError).code).toBe("CLAIM_HELD");
    }
  });

  it("returns CLAIM_STALE for an expired claim without take_over, and allows take_over to proceed", () => {
    const f = setup();
    const first = handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task", ttl_minutes: 15 })) as {
      lease: { task_id: string };
    };
    // Force the lease into the past directly, rather than a time-travel clock, since only expiry matters here.
    f.db.prepare("UPDATE leases SET expires_at = ? WHERE task_id = ?").run(new Date(Date.now() - 60_000).toISOString(), first.lease.task_id);

    try {
      handleClaim(wctx(f, f.agentBId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", task_id: first.lease.task_id }));
      expect.fail("expected CLAIM_STALE");
    } catch (err) {
      expect((err as CtxdError).code).toBe("CLAIM_STALE");
    }

    const takeover = handleClaim(
      wctx(f, f.agentBId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", task_id: first.lease.task_id, take_over: true }),
    ) as { lease: { holder: string; state: string } };
    expect(takeover.lease.holder).toBe("agent-b");
    expect(takeover.lease.state).toBe("active");
  });

  it("reports an overlap under the warn policy without refusing (default scope policy)", () => {
    const f = setup("warn");
    handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task A", paths: ["src/foo/*.ts"] }));
    const result = handleClaim(
      wctx(f, f.agentBId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", title: "Task B", paths: ["src/foo/bar.ts"] }),
    ) as { lease: { state: string }; overlaps: { holder: string }[] };
    expect(result.lease.state).toBe("active");
    expect(result.overlaps).toHaveLength(1);
    expect(result.overlaps[0]!.holder).toBe("agent-a");
  });

  // CL-AC-2: a refused strict claim writes nothing, including the task entry a `title` claim would create.
  it("refuses an overlapping claim under the strict policy, writing nothing (CL-AC-2)", () => {
    const f = setup("strict");
    handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task A", paths: ["src/foo/*.ts"] }));
    const counts = (): Record<string, number> =>
      Object.fromEntries(
        ["events", "entries", "leases", "claim_overlaps"].map((t) => [t, (f.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n]),
      );
    const before = counts();

    for (const takeOver of [false, true]) {
      try {
        handleClaim(
          wctx(f, f.agentBId, ["pool-dev"]),
          claim({ scope: "sample-app", action: "claim", title: "Task B", paths: ["src/foo/bar.ts"], take_over: takeOver }),
        );
        expect.fail("expected CLAIM_OVERLAP");
      } catch (err) {
        expect(err).toBeInstanceOf(CtxdError);
        expect((err as CtxdError).code).toBe("CLAIM_OVERLAP");
      }
      expect(counts()).toEqual(before);
      expect(f.db.prepare("SELECT 1 FROM entries WHERE title = 'Task B'").get()).toBeUndefined();
    }

    // A later non-overlapping title claim still goes through, and replaying its request_id writes nothing more.
    const requestId = newId();
    const input = claim({ scope: "sample-app", action: "claim", title: "Task C", paths: ["src/other.ts"], request_id: requestId });
    const first = handleClaim(wctx(f, f.agentBId, ["pool-dev"]), input) as { lease: { task_id: string; state: string } };
    expect(first.lease.state).toBe("active");
    const afterClaim = counts();
    expect(afterClaim.leases).toBe(before.leases! + 1);
    const replay = handleClaim(wctx(f, f.agentBId, ["pool-dev"]), input) as { lease: { task_id: string } };
    expect(replay.lease.task_id).toBe(first.lease.task_id);
    expect(counts()).toEqual(afterClaim);
  });

  // #213: the write path refuses the new task entry before the overlap check, and its rejection row survives the claim's rollback.
  it("refuses an overlapping title claim carrying a secret with REDACTED_SECRET, keeping the rejection row", () => {
    const f = setup("strict");
    handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task A", paths: ["src/foo/*.ts"] }));
    const events = (f.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    expect(() =>
      handleClaim(
        wctx(f, f.agentBId, ["pool-dev"]),
        claim({ scope: "sample-app", action: "claim", title: "AKIAABCDEFGHIJKLMNOP is our access key", paths: ["src/foo/bar.ts"] }),
      ),
    ).toThrow(expect.objectContaining({ code: "REDACTED_SECRET" }));
    expect(f.db.prepare("SELECT code FROM rejections").all()).toEqual([{ code: "REDACTED_SECRET" }]);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(events);
  });

  // CL-AC-3: the human client's take_over wins in a strict scope; an agent's take_over does not.
  it("grants the human client's take_over despite an overlap under strict, and still refuses an agent's take_over (CL-AC-3)", () => {
    const f = setup("strict");
    handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task A", paths: ["src/foo/*.ts"] }));
    // An unclaimed task B, so the refused claim below creates no task entry of its own.
    const taskB = writeEntry(wctx(f, f.agentBId, ["pool-dev"]), { scope: "sample-app", kind: "task", title: "Task B", body: "Task B", request_id: newId() } as never) as { id: string };
    const leaseCount = (): number => (f.db.prepare("SELECT COUNT(*) AS n FROM leases").get() as { n: number }).n;
    const eventCount = (): number => (f.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    const leasesBefore = leaseCount();
    const eventsBefore = eventCount();

    try {
      handleClaim(
        wctx(f, f.agentBId, ["pool-dev"]),
        claim({ scope: "sample-app", action: "claim", task_id: taskB.id, paths: ["src/foo/bar.ts"], take_over: true }),
      );
      expect.fail("expected CLAIM_OVERLAP");
    } catch (err) {
      expect(err).toBeInstanceOf(CtxdError);
      expect((err as CtxdError).code).toBe("CLAIM_OVERLAP");
    }
    expect(leaseCount()).toBe(leasesBefore);
    expect(eventCount()).toBe(eventsBefore);

    const result = handleClaim(
      wctx(f, f.humanId),
      claim({ scope: "sample-app", action: "claim", title: "Task H", paths: ["src/foo/bar.ts"], take_over: true }),
    ) as { lease: { holder: string; state: string }; overlaps: { holder: string }[] };
    expect(result.lease.holder).toBe("human");
    expect(result.lease.state).toBe("active");
    expect(result.overlaps).toHaveLength(1);
    expect(result.overlaps[0]!.holder).toBe("agent-a");
    expect(leaseCount()).toBe(leasesBefore + 1);
  });

  it("reports distinct literal paths as never overlapping, even under strict", () => {
    const f = setup("strict");
    handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task A", paths: ["src/a.ts"] }));
    const result = handleClaim(
      wctx(f, f.agentBId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", title: "Task B", paths: ["src/b.ts"] }),
    ) as { lease: { state: string }; overlaps: unknown[] };
    expect(result.lease.state).toBe("active");
    expect(result.overlaps).toEqual([]);
  });

  it("marks another active lease with unknown intent as intent_unknown, not an overlap", () => {
    const f = setup("warn");
    handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task A" })); // no paths: unknown intent
    const result = handleClaim(
      wctx(f, f.agentBId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", title: "Task B", paths: ["src/b.ts"] }),
    ) as { overlaps: unknown[]; intent_unknown: string[] };
    expect(result.overlaps).toEqual([]);
    expect(result.intent_unknown).toHaveLength(1);
  });

  it("releases a claim, computing drift against agent-supplied changed_files", () => {
    const f = setup();
    const claimed = handleClaim(
      wctx(f, f.agentAId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", title: "Task", paths: ["src/a.ts"] }),
    ) as { lease: { task_id: string } };

    const released = handleClaim(
      wctx(f, f.agentAId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "release", task_id: claimed.lease.task_id, changed_files: ["src/a.ts", "src/b.ts"] }),
    ) as { lease: { state: string }; changed_files: string[]; drift: string[] };
    expect(released.lease.state).toBe("released");
    expect(released.changed_files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(released.drift).toEqual(["src/b.ts"]);
  });

  it("records null changed_files and drift when the agent doesn't supply changed_files (no hooks in M1)", () => {
    const f = setup();
    const claimed = handleClaim(
      wctx(f, f.agentAId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", title: "Task", paths: ["src/a.ts"] }),
    ) as { lease: { task_id: string } };
    const released = handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "release", task_id: claimed.lease.task_id })) as {
      changed_files: string[] | null;
      drift: string[] | null;
    };
    expect(released.changed_files).toBeNull();
    expect(released.drift).toBeNull();
  });

  it("refuses to release another holder's claim unless the caller is human", () => {
    const f = setup();
    const claimed = handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task" })) as {
      lease: { task_id: string };
    };
    expect(() => handleClaim(wctx(f, f.agentBId, ["pool-dev"]), claim({ scope: "sample-app", action: "release", task_id: claimed.lease.task_id }))).toThrow(
      CtxdError,
    );
    const released = handleClaim(wctx(f, f.humanId), claim({ scope: "sample-app", action: "release", task_id: claimed.lease.task_id })) as {
      lease: { state: string };
    };
    expect(released.lease.state).toBe("released");
  });

  it("lists leases in a scope, including for a client that only assumed read", () => {
    const f = setup();
    grantReadOnly(f);
    handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task A" }));
    const result = handleClaim(wctx(f, f.agentBId, ["pool-read"]), claim({ scope: "sample-app", action: "list" })) as { leases: { holder: string }[] };
    expect(result.leases).toHaveLength(1);
    expect(result.leases[0]!.holder).toBe("agent-a");
  });

  it("rejects claim/release below propose access, but allows list at read", () => {
    const f = setup();
    grantReadOnly(f);
    expect(() => handleClaim(wctx(f, f.agentBId, ["pool-read"]), claim({ scope: "sample-app", action: "claim", title: "Task" }))).toThrow(CtxdError);
    const listed = handleClaim(wctx(f, f.agentBId, ["pool-read"]), claim({ scope: "sample-app", action: "list" })) as { leases: unknown[] };
    expect(listed.leases).toEqual([]);
  });
});

describe("M2 slice 9: session_ref, base_head, holder_session_state, commits_since_claim and release's git-derived changed_files", () => {
  function journalCommit(f: Fixture, holderId: string, sha: string, subject: string, body: string): void {
    writeEntry(wctx(f, holderId, ["pool-dev"]), {
      scope: "sample-app",
      kind: "journal",
      title: subject,
      body,
      significance: "routine",
      tags: ["auto"],
      links: [{ type: "points_to", ref: `commit:${sha}` }],
      request_id: newId(),
    } as never);
  }

  it("records session_ref and base_head (from sessions.head) at claim time", () => {
    const f = setup();
    f.db
      .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, head) VALUES ('agent-a:s1', ?, 'scope-1', 'active', ?, ?, 'abc123')")
      .run(f.agentAId, now(), now());

    const result = handleClaim(
      wctx(f, f.agentAId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", title: "Task", session: "agent-a:s1" }),
    ) as { lease: { task_id: string } };

    const row = f.db.prepare("SELECT session_ref, base_head FROM leases WHERE task_id = ?").get(result.lease.task_id) as {
      session_ref: string | null;
      base_head: string | null;
    };
    expect(row.session_ref).toBe("agent-a:s1");
    expect(row.base_head).toBe("abc123");
  });

  it("reports the real holder session state and recent commit pointers in CLAIM_STALE", () => {
    const f = setup();
    f.db
      .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, head) VALUES ('agent-a:s1', ?, 'scope-1', 'idle', ?, ?, 'abc123')")
      .run(f.agentAId, now(), now());
    const first = handleClaim(
      wctx(f, f.agentAId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", title: "Task", ttl_minutes: 15, session: "agent-a:s1" }),
    ) as { lease: { task_id: string } };
    journalCommit(f, f.agentAId, "deadbeef", "fix the bug", "src/a.ts");
    f.db.prepare("UPDATE leases SET expires_at = ? WHERE task_id = ?").run(new Date(Date.now() - 60_000).toISOString(), first.lease.task_id);

    try {
      handleClaim(wctx(f, f.agentBId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", task_id: first.lease.task_id }));
      expect.fail("expected CLAIM_STALE");
    } catch (err) {
      const e = err as CtxdError;
      expect(e.code).toBe("CLAIM_STALE");
      expect(e.details.holder_session_state).toBe("idle");
      expect(e.details.commits_since_claim).toEqual([{ sha: "deadbeef", subject: "fix the bug" }]);
    }
  });

  it("falls back to holder_session_state unknown when the claim predates session_ref", () => {
    const f = setup();
    const first = handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task", ttl_minutes: 15 })) as {
      lease: { task_id: string };
    };
    f.db.prepare("UPDATE leases SET expires_at = ? WHERE task_id = ?").run(new Date(Date.now() - 60_000).toISOString(), first.lease.task_id);
    try {
      handleClaim(wctx(f, f.agentBId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", task_id: first.lease.task_id }));
      expect.fail("expected CLAIM_STALE");
    } catch (err) {
      expect((err as CtxdError).details.holder_session_state).toBe("unknown");
    }
  });

  it("release derives changed_files and drift from journaled commit pointers when not supplied", () => {
    const f = setup();
    const claimed = handleClaim(
      wctx(f, f.agentAId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", title: "Task", paths: ["src/a.ts"] }),
    ) as { lease: { task_id: string } };
    journalCommit(f, f.agentAId, "deadbeef", "add b", "src/a.ts\nsrc/b.ts");

    const released = handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "release", task_id: claimed.lease.task_id })) as {
      changed_files: string[] | null;
      drift: string[] | null;
    };
    expect(released.changed_files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(released.drift).toEqual(["src/b.ts"]);
  });

  it("release still reports unknown changed_files when there are no commit pointers to derive from", () => {
    const f = setup();
    const claimed = handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "claim", title: "Task" })) as {
      lease: { task_id: string };
    };
    const released = handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "release", task_id: claimed.lease.task_id })) as {
      changed_files: string[] | null;
    };
    expect(released.changed_files).toBeNull();
  });
});

describe("release unions the holder session's latest checkpoint with commit pointers (SPEC 7.5.4, #160)", () => {
  function writeCheckpointFile(dataDir: string, sessionRef: string, changedFiles: string[], at = new Date(Date.now() + 1000).toISOString(), head: string | null = "abc123"): void {
    mkdirSync(join(dataDir, "sessions"), { recursive: true });
    const checkpoint = { at, branch: "main", head, changedFiles, lastAssistantMessageExcerpt: null };
    writeFileSync(join(dataDir, "sessions", `${sessionRef.replace(":", "-")}.checkpoint.json`), JSON.stringify(checkpoint));
  }

  function claimAs(f: Fixture, session: string | undefined, paths: string[] = ["src/a.ts"]): string {
    const claimed = handleClaim(
      wctx(f, f.agentAId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", title: "Task", paths, session }),
    ) as { lease: { task_id: string } };
    return claimed.lease.task_id;
  }

  function recordSession(f: Fixture, sessionRef: string, clientId: string): void {
    f.db
      .prepare("INSERT INTO sessions (session_ref, client_id, scope_id, state, started_at, last_seen_hlc, head) VALUES (?, ?, 'scope-1', 'active', ?, ?, 'abc123')")
      .run(sessionRef, clientId, now(), now());
  }

  function release(f: Fixture, taskId: string, dataDir: string | undefined, session?: string): { changed_files: string[] | null; drift: string[] | null } {
    return handleClaim(
      { ...wctx(f, f.agentAId, ["pool-dev"]), dataDir },
      claim({ scope: "sample-app", action: "release", task_id: taskId, session }),
    ) as { changed_files: string[] | null; drift: string[] | null };
  }

  it("CL-AC-4: an uncommitted change outside the declared paths, recorded in the latest checkpoint, is reported as drift", () => {
    const f = setup();
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-claim-data-"));
    const taskId = claimAs(f, "agent-a:s1");
    writeCheckpointFile(dataDir, "agent-a:s1", ["src/a.ts", "src/outside.ts"]);

    const released = release(f, taskId, dataDir, "agent-a:s1");
    expect(released.changed_files).toEqual(["src/a.ts", "src/outside.ts"]);
    expect(released.drift).toEqual(["src/outside.ts"]);
  });

  it("CL-AC-4: unions checkpoint files with commit pointers, deduplicated", () => {
    const f = setup();
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-claim-data-"));
    const taskId = claimAs(f, "agent-a:s1");
    writeEntry(wctx(f, f.agentAId, ["pool-dev"]), {
      scope: "sample-app",
      kind: "journal",
      title: "add b",
      body: "src/a.ts\nsrc/b.ts",
      significance: "routine",
      tags: ["auto"],
      links: [{ type: "points_to", ref: "commit:deadbeef" }],
      request_id: newId(),
    } as never);
    writeCheckpointFile(dataDir, "agent-a:s1", ["src/b.ts", "docs/c.md"]);

    const released = release(f, taskId, dataDir);
    expect(released.changed_files).toEqual(["src/a.ts", "src/b.ts", "docs/c.md"]);
    expect(released.drift).toEqual(["docs/c.md", "src/b.ts"]);
  });

  it("reads the releasing call's session only when sessions records it for the holder in this scope", () => {
    const f = setup();
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-claim-data-"));
    writeCheckpointFile(dataDir, "agent-a:s2", ["src/outside.ts"]);
    const first = claimAs(f, "agent-a:s1");
    expect(release(f, first, dataDir, "agent-a:s2").changed_files).toBeNull();

    recordSession(f, "agent-a:s2", f.agentAId);
    const second = claimAs(f, "agent-a:s1");
    expect(release(f, second, dataDir, "agent-a:s2").drift).toEqual(["src/outside.ts"]);

    // A sessions row under another client does not count, even with the holder's name prefix.
    writeCheckpointFile(dataDir, "agent-a:s3", ["src/outside.ts"]);
    recordSession(f, "agent-a:s3", f.agentBId);
    const third = claimAs(f, "agent-a:s1");
    expect(release(f, third, dataDir, "agent-a:s3").changed_files).toBeNull();
  });

  it("treats a checkpoint with no git facts (head or changedFiles null) as no checkpoint", () => {
    const f = setup();
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-claim-data-"));
    const taskId = claimAs(f, "agent-a:s1");
    writeCheckpointFile(dataDir, "agent-a:s1", [], undefined, null);
    expect(release(f, taskId, dataDir).changed_files).toBeNull();

    // A checkpoint whose git status failed records changedFiles: null; it is no checkpoint either.
    mkdirSync(join(dataDir, "sessions"), { recursive: true });
    writeFileSync(join(dataDir, "sessions", "agent-a-s1.checkpoint.json"), JSON.stringify({ at: new Date(Date.now() + 1000).toISOString(), branch: "main", head: "abc123", changedFiles: null, lastAssistantMessageExcerpt: null }));
    const second = claimAs(f, "agent-a:s1");
    expect(release(f, second, dataDir).changed_files).toBeNull();
  });

  it("with no checkpoint, behavior is unchanged (unknown changed_files)", () => {
    const f = setup();
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-claim-data-"));
    const taskId = claimAs(f, "agent-a:s1");
    expect(release(f, taskId, dataDir, "agent-a:s1")).toEqual(expect.objectContaining({ changed_files: null, drift: null }));
  });

  it("ignores a checkpoint written before the claim, or without a data directory", () => {
    const f = setup();
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-claim-data-"));
    writeCheckpointFile(dataDir, "agent-a:s1", ["src/outside.ts"], new Date(Date.now() - 60_000).toISOString());
    const first = claimAs(f, "agent-a:s1");
    expect(release(f, first, dataDir).changed_files).toBeNull();

    writeCheckpointFile(dataDir, "agent-a:s1", ["src/outside.ts"]);
    const second = claimAs(f, "agent-a:s1");
    expect(release(f, second, undefined).changed_files).toBeNull();
  });

  it("reads only checkpoints of the holder's own sessions, and never a path outside the sessions directory", () => {
    const f = setup();
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-claim-data-"));
    writeCheckpointFile(dataDir, "agent-b:s9", ["src/outside.ts"]);
    recordSession(f, "agent-b:s9", f.agentAId);
    const taskId = claimAs(f, undefined);
    expect(release(f, taskId, dataDir, "agent-b:s9").changed_files).toBeNull();

    // "agent-a:../sessions/agent-a-s1" would resolve back into the sessions directory; it is refused.
    writeCheckpointFile(dataDir, "agent-a:s1", ["src/outside.ts"]);
    recordSession(f, "agent-a:../sessions/agent-a-s1", f.agentAId);
    const second = claimAs(f, undefined);
    expect(release(f, second, dataDir, "agent-a:../sessions/agent-a-s1").changed_files).toBeNull();
  });

  it("context_claim passes the server's data directory through to release", async () => {
    const { contextClaim } = await import("../../src/tools/claim.js");
    const f = setup();
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-claim-data-"));
    const taskId = claimAs(f, "agent-a:s1");
    writeCheckpointFile(dataDir, "agent-a:s1", ["src/outside.ts"]);
    const rctx = { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId: f.agentAId, clientName: "agent-a", vendor: "openai", assumedPools: ["pool-dev"], dataDir } as never;
    const released = contextClaim(rctx, claim({ scope: "sample-app", action: "release", task_id: taskId })) as { drift: string[] | null };
    expect(released.drift).toEqual(["src/outside.ts"]);
  });

  it("a clean checkpoint means known, empty changed_files and empty drift", () => {
    const f = setup();
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-claim-data-"));
    const taskId = claimAs(f, "agent-a:s1");
    writeCheckpointFile(dataDir, "agent-a:s1", []);
    expect(release(f, taskId, dataDir)).toEqual(expect.objectContaining({ changed_files: [], drift: [] }));
  });
});

function dumpHash(db: Database.Database): string {
  const rows = (table: string, order: string) => JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all());
  const dump = [rows("entries", "entry_id"), rows("flags", "flag_id"), rows("leases", "task_id")].join("\u0000");
  return createHash("sha256").update(dump).digest("hex");
}

describe("ctxd rebuild replays flag and claim/release events (AGENTS.md: sync/apply changes need convergence tests)", () => {
  it("reproduces identical flags and leases from the event log", () => {
    const f = setup();
    const claimed = handleClaim(
      wctx(f, f.agentAId, ["pool-dev"]),
      claim({ scope: "sample-app", action: "claim", title: "Task", paths: ["src/a.ts"] }),
    ) as { lease: { task_id: string } };
    flagEntry(wctx(f, f.agentBId, ["pool-dev"]), { ref: `ctxd:sample-app/${claimed.lease.task_id}`, problem: "stale", reason: "x", request_id: newId() });
    flagEntry(wctx(f, f.agentBId, ["pool-dev"]), { ref: `ctxd:sample-app/${claimed.lease.task_id}`, problem: "wrong", reason: "y", request_id: newId() });
    handleClaim(wctx(f, f.agentAId, ["pool-dev"]), claim({ scope: "sample-app", action: "release", task_id: claimed.lease.task_id, changed_files: ["src/a.ts"] }));

    const before = dumpHash(f.db);
    rebuild(f.db);
    const after = dumpHash(f.db);
    expect(after).toBe(before);
  });
});
