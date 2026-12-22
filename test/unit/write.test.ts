import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { ME_SCOPE_ID } from "../../src/core/kinds.js";
import { CtxdError } from "../../src/core/errors.js";
import { openDatabase } from "../../src/store/db.js";
import { rebuild } from "../../src/store/rebuild.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { setEntryStatus } from "../../src/store/tidy.js";

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-write-")), "ctxd.db");
  return openDatabase(path, { create: true });
}

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  agentId: string;
  agentName: string;
  humanId: string;
  notesScopeId: string;
  privateAScopeId: string;
}

/** A node with: a 'notes' scope the agent's pool can write to, and a pooled 'private-a' scope it cannot. */
function setup(): Fixture {
  const db = freshDb();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());

  const notesScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesScopeId, now());
  const privateAScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'private-a', ?)").run(privateAScopeId, now());

  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(
    humanId,
    nodeId,
    newId(),
    now(),
  );

  const agentId = newId();
  const agentName = "codex@laptop";
  db.prepare(
    "INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, 'openai', ?, ?, ?)",
  ).run(agentId, agentName, nodeId, newId(), now());

  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(notesScopeId);

  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-private', 'pool-private', ?)").run(now());
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-private', ?, 'write')").run(privateAScopeId);

  return { db, clock: new HlcClock(nodeId), nodeId, agentId, agentName, humanId, notesScopeId, privateAScopeId };
}

/** One shared clock per fixture (a real session owns exactly one), so events it produces stay monotonic. */
function ctxFor(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId };
}

function requestId(): string {
  return newId();
}

describe("writeEntry (SPEC v6 section 6)", () => {
  it("creates an active note as the human client", () => {
    const f = setup();
    const result = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "note",
      title: "Sample note",
      body: "This is a sample note.",
      request_id: requestId(),
    } as never);
    expect("held" in result).toBe(false);
    if ("held" in result) return;
    expect(result.status).toBe("active");
    const row = f.db.prepare("SELECT title, summary, status FROM entries WHERE entry_id = ?").get(result.id) as {
      title: string;
      summary: string;
      status: string;
    };
    expect(row.title).toBe("Sample note");
    expect(row.summary).toBe("This is a sample note.");
  });

  it("creates a decision proposed by default for an agent", () => {
    const f = setup();
    const result = writeEntry(ctxFor(f, f.agentId), {
      scope: "notes",
      kind: "decision",
      title: "Use SQLite",
      body: "We will use SQLite for local storage.",
      request_id: requestId(),
    } as never);
    expect("held" in result).toBe(false);
    if ("held" in result) return;
    expect(result.status).toBe("proposed");
  });

  it("rejects a content update on an immutable kind", () => {
    const f = setup();
    const created = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "decision",
      title: "Use SQLite",
      body: "Body.",
      request_id: requestId(),
    } as never);
    if ("held" in created) throw new Error("unexpected hold");
    expect(() =>
      writeEntry(ctxFor(f, f.humanId), {
        scope: "notes",
        kind: "decision",
        title: "Use SQLite",
        body: "Changed body.",
        id: created.id,
        expected_rev: created.rev,
        request_id: requestId(),
      } as never),
    ).toThrow(/IMMUTABLE_KIND|cannot be updated/);
  });

  // KM-AC-5: a journal entry takes no operation after creation except a status change.
  it("KM-AC-5: refuses every update to a journal entry except a status change", () => {
    const f = setup();
    const created = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "journal",
      significance: "routine",
      title: "Tests green",
      body: "All suites pass.",
      request_id: requestId(),
    } as never);
    if ("held" in created) throw new Error("unexpected hold");
    const other = writeEntry(ctxFor(f, f.humanId), { scope: "notes", kind: "note", title: "Other", body: "x", request_id: requestId() } as never);
    if ("held" in other) throw new Error("unexpected hold");

    const attempts: Record<string, unknown>[] = [
      { body: "Changed body." },
      { title: "Renamed" },
      { significance: "blocker" },
      { tags: ["later"] },
      { links: [{ type: "relates_to", ref: other.ref }] },
    ];
    for (const change of attempts) {
      try {
        writeEntry(ctxFor(f, f.humanId), {
          scope: "notes",
          kind: "journal",
          title: "Tests green",
          id: created.id,
          expected_rev: created.rev,
          request_id: requestId(),
          ...change,
        } as never);
        expect.fail(`expected IMMUTABLE_KIND for ${JSON.stringify(change)}`);
      } catch (err) {
        expect((err as CtxdError).code, JSON.stringify(change)).toBe("IMMUTABLE_KIND");
      }
    }
    const row = f.db.prepare("SELECT title, body, significance, tags, content_rev FROM entries WHERE entry_id = ?").get(created.id) as Record<string, unknown>;
    expect(row).toEqual({ title: "Tests green", body: "All suites pass.", significance: "routine", tags: "[]", content_rev: created.rev });
    const ops = f.db.prepare("SELECT op FROM events WHERE entry_id = ? ORDER BY hlc").all(created.id) as { op: string }[];
    expect(ops.map((o) => o.op)).toEqual(["create"]);

    // The one operation a journal entry still takes.
    setEntryStatus(ctxFor(f, f.humanId), created.ref, "archived");
    const after = f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(created.id) as { status: string };
    expect(after.status).toBe("archived");
  });

  it("detects optimistic concurrency conflicts", () => {
    const f = setup();
    const created = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "note",
      title: "Note",
      body: "v1",
      request_id: requestId(),
    } as never);
    if ("held" in created) throw new Error("unexpected hold");

    const first = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "note",
      title: "Note",
      body: "v2",
      id: created.id,
      expected_rev: created.rev,
      request_id: requestId(),
    } as never);
    if ("held" in first) throw new Error("unexpected hold");

    try {
      writeEntry(ctxFor(f, f.humanId), {
        scope: "notes",
        kind: "note",
        title: "Note",
        body: "v3 from a stale read",
        id: created.id,
        expected_rev: created.rev, // the same stale rev the first update also started from
        request_id: requestId(),
      } as never);
      expect.fail("expected REV_CONFLICT");
    } catch (err) {
      expect(err).toBeInstanceOf(CtxdError);
      expect((err as CtxdError).code).toBe("REV_CONFLICT");
    }
    // LLD write path section 6: the rejection row records the current revision (#280).
    expect(f.db.prepare("SELECT code, detail FROM rejections WHERE client_id = ?").all(f.humanId)).toEqual([
      { code: "REV_CONFLICT", detail: `current_rev: ${first.rev}` },
    ]);
  });

  it("is idempotent: the same request_id and input returns the same result without a second write", () => {
    const f = setup();
    const reqId = requestId();
    const input = { scope: "notes", kind: "note", title: "Once", body: "Only once.", request_id: reqId } as never;
    const first = writeEntry(ctxFor(f, f.humanId), input);
    const second = writeEntry(ctxFor(f, f.humanId), input);
    expect(first).toEqual(second);
    const count = f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE title = 'Once'").get() as { n: number };
    expect(count.n).toBe(1);
  });

  it("refuses to reuse a request_id with different input", () => {
    const f = setup();
    const reqId = requestId();
    writeEntry(ctxFor(f, f.humanId), { scope: "notes", kind: "note", title: "A", body: "a", request_id: reqId } as never);
    try {
      writeEntry(ctxFor(f, f.humanId), { scope: "notes", kind: "note", title: "B", body: "b", request_id: reqId } as never);
      expect.fail("expected IDEMPOTENCY_MISMATCH");
    } catch (err) {
      expect((err as CtxdError).code).toBe("IDEMPOTENCY_MISMATCH");
    }
  });

  it("rejects agent writes that match a secret detector, and records a rejection row", () => {
    const f = setup();
    try {
      writeEntry(ctxFor(f, f.agentId), {
        scope: "notes",
        kind: "note",
        title: "Credentials",
        body: "AKIAABCDEFGHIJKLMNOP is our access key",
        request_id: requestId(),
      } as never);
      expect.fail("expected REDACTED_SECRET");
    } catch (err) {
      expect((err as CtxdError).code).toBe("REDACTED_SECRET");
    }
    const rejection = f.db.prepare("SELECT code, detail FROM rejections WHERE client_id = ?").get(f.agentId) as { code: string; detail: string | null };
    expect(rejection.code).toBe("REDACTED_SECRET");
    // LLD write path section 6: detector names only, never matched text (#280).
    expect(rejection.detail).toBe("detectors: aws-access-key-id");
    const count = f.db.prepare("SELECT COUNT(*) AS n FROM entries").get() as { n: number };
    expect(count.n).toBe(0);
  });

  // KM-AC-4: the rejection record holds no part of the secret, in `detail` or any other text column.
  it("KM-AC-4: a secret rejection's record contains no part of the secret", () => {
    const f = setup();
    const secret = "AKIAQWERTYZXCVBNMPQR";
    expect(() =>
      writeEntry(ctxFor(f, f.agentId), {
        scope: "notes",
        kind: "note",
        title: `Key ${secret}`,
        body: `${secret} is our access key`,
        tags: [secret],
        request_id: requestId(),
      } as never),
    ).toThrow(CtxdError);
    const rows = f.db.prepare("SELECT tool, code, detail FROM rejections WHERE client_id = ?").all(f.agentId) as {
      tool: string;
      code: string;
      detail: string | null;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.code).toBe("REDACTED_SECRET");
    expect(rows[0]!.detail).toBe("detectors: aws-access-key-id");
    const recorded = JSON.stringify(rows[0]);
    // Every 4-character window of the secret, so a prefix, suffix or masked fragment also fails.
    for (let i = 0; i + 4 <= secret.length; i++) {
      expect(recorded, `rejection record holds "${secret.slice(i, i + 4)}"`).not.toContain(secret.slice(i, i + 4));
    }
  });

  it("holds a write to a scope outside the client's pools and opens an access request", () => {
    const f = setup();
    const result = writeEntry(ctxFor(f, f.agentId), {
      scope: "private-a",
      kind: "note",
      title: "Can't write here directly",
      body: "Held for review.",
      request_id: requestId(),
    } as never);
    if (!("held" in result)) throw new Error("expected a held result");
    expect(result.held_in).toBe(`_hold.${f.agentName}`);
    const request = f.db.prepare("SELECT client_id, scope_id, attempts FROM access_requests WHERE request_id = ?").get(
      result.access_request,
    ) as { client_id: string; scope_id: string; attempts: number };
    expect(request.client_id).toBe(f.agentId);
    expect(request.scope_id).toBe(f.privateAScopeId);
    expect(request.attempts).toBe(1);
  });

  it("TS-AC-2: records one REDACTED_SECRET rejection for a held write that carries a secret and stores the secret nowhere (#238)", () => {
    const f = setup();
    const secret = "ghp_" + "b".repeat(36);
    try {
      writeEntry(ctxFor(f, f.agentId), {
        scope: "private-a",
        kind: "note",
        title: "Deploy notes",
        body: "use token " + secret,
        request_id: requestId(),
      } as never);
      expect.fail("expected REDACTED_SECRET");
    } catch (err) {
      expect((err as CtxdError).code).toBe("REDACTED_SECRET");
    }
    expect(f.db.prepare("SELECT client_id, scope_id, tool, code, detail FROM rejections").all()).toEqual([
      { client_id: f.agentId, scope_id: f.privateAScopeId, tool: "context_write", code: "REDACTED_SECRET", detail: "detectors: github-token" },
    ]);
    const tables = f.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
    for (const { name } of tables) {
      expect(JSON.stringify(f.db.prepare(`SELECT * FROM "${name}"`).all()), name).not.toContain(secret);
    }
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM access_requests").get() as { n: number }).n).toBe(0);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM scopes WHERE name LIKE '\\_hold.%' ESCAPE '\\'").get() as { n: number }).n).toBe(0);
  });

  it("records the rejection for a held write rejected for a missing body (#238)", () => {
    const f = setup();
    try {
      writeEntry(ctxFor(f, f.agentId), { scope: "private-a", kind: "note", title: "No body", request_id: requestId() } as never);
      expect.fail("expected VALIDATION");
    } catch (err) {
      expect((err as CtxdError).code).toBe("VALIDATION");
    }
    expect(f.db.prepare("SELECT client_id, scope_id, code FROM rejections").all()).toEqual([
      { client_id: f.agentId, scope_id: f.privateAScopeId, code: "VALIDATION" },
    ]);
  });

  it("holds a write to a scope that belongs to no pool, opening an access_requests row with pool_ids '[]' (SPEC v7 section 6 step 1)", () => {
    const f = setup();
    const noPoolScopeId = newId();
    f.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'unassigned', ?)").run(noPoolScopeId, now());

    const result = writeEntry(ctxFor(f, f.agentId), {
      scope: "unassigned",
      kind: "note",
      title: "No pool grants this scope",
      body: "Held for review.",
      request_id: requestId(),
    } as never);
    if (!("held" in result)) throw new Error("expected a held result");
    expect(result.access_request).not.toBe("");
    const request = f.db.prepare("SELECT client_id, scope_id, pool_ids FROM access_requests WHERE request_id = ?").get(
      result.access_request,
    ) as { client_id: string; scope_id: string; pool_ids: string };
    expect(request.client_id).toBe(f.agentId);
    expect(request.scope_id).toBe(noPoolScopeId);
    expect(request.pool_ids).toBe("[]");
  });

  it("replays a held write's idempotent retry without bumping access_requests again", () => {
    const f = setup();
    const reqId = requestId();
    const input = { scope: "private-a", kind: "note", title: "Held", body: "Held body.", request_id: reqId } as never;
    const first = writeEntry(ctxFor(f, f.agentId), input);
    const second = writeEntry(ctxFor(f, f.agentId), input);
    expect(first).toEqual(second);
    if (!("held" in first)) throw new Error("expected a held result");
    const request = f.db.prepare("SELECT attempts FROM access_requests WHERE request_id = ?").get(first.access_request) as {
      attempts: number;
    };
    expect(request.attempts).toBe(1);
  });

  it("rejects an invalid SKILL.md body", () => {
    const f = setup();
    try {
      writeEntry(ctxFor(f, f.humanId), {
        scope: "notes",
        kind: "skill",
        title: "my-skill",
        body: "not a valid skill body",
        request_id: requestId(),
      } as never);
      expect.fail("expected VALIDATION");
    } catch (err) {
      expect((err as CtxdError).code).toBe("VALIDATION");
    }
  });

  it("marks the superseded entry and records a relation", () => {
    const f = setup();
    const original = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "decision",
      title: "Use SQLite",
      body: "Original.",
      request_id: requestId(),
    } as never);
    if ("held" in original) throw new Error("unexpected hold");

    const replacement = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "decision",
      title: "Use SQLite with WAL",
      body: "Replacement.",
      supersedes: original.ref,
      links: [{ type: "supersedes", ref: original.ref }],
      request_id: requestId(),
    } as never);
    if ("held" in replacement) throw new Error("unexpected hold");

    const originalRow = f.db.prepare("SELECT status, created_hlc, updated_hlc FROM entries WHERE entry_id = ?").get(original.id) as {
      status: string;
      created_hlc: string;
      updated_hlc: string;
    };
    expect(originalRow.status).toBe("superseded");
    // Regression: the status-event handler used to leave updated_hlc at its creation-time
    // value, making the superseded entry look like it was active for zero time in signals.
    expect(originalRow.updated_hlc).not.toBe(originalRow.created_hlc);
    const relation = f.db.prepare("SELECT type, target FROM relations WHERE entry_id = ?").get(replacement.id) as {
      type: string;
      target: string;
    };
    expect(relation.type).toBe("supersedes");
    expect(relation.target).toBe(original.ref);
  });

  it("refuses to supersede an entry in a scope the client has no access to (regression: access-control bypass)", () => {
    const f = setup();
    const privateEntry = writeEntry(ctxFor(f, f.humanId), {
      scope: "private-a",
      kind: "decision",
      title: "Private decision",
      body: "Only the human and pool-private can see this.",
      request_id: requestId(),
    } as never);
    if ("held" in privateEntry) throw new Error("unexpected hold");

    try {
      writeEntry(ctxFor(f, f.agentId), {
        scope: "notes",
        kind: "decision",
        title: "Trying to supersede something I can't see",
        body: "Body.",
        supersedes: privateEntry.ref,
        request_id: requestId(),
      } as never);
      expect.fail("expected SCOPE_FORBIDDEN");
    } catch (err) {
      expect((err as CtxdError).code).toBe("SCOPE_FORBIDDEN");
    }
    const row = f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(privateEntry.id) as { status: string };
    expect(row.status).toBe("active");
  });

  it("rejects superseding an entry that's already superseded by someone else", () => {
    const f = setup();
    const original = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "decision",
      title: "Original",
      body: "Body.",
      request_id: requestId(),
    } as never);
    if ("held" in original) throw new Error("unexpected hold");
    writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "decision",
      title: "First replacement",
      body: "Body.",
      supersedes: original.ref,
      request_id: requestId(),
    } as never);

    try {
      writeEntry(ctxFor(f, f.humanId), {
        scope: "notes",
        kind: "decision",
        title: "Second replacement",
        body: "Body.",
        supersedes: original.ref,
        request_id: requestId(),
      } as never);
      expect.fail("expected VALIDATION");
    } catch (err) {
      expect((err as CtxdError).code).toBe("VALIDATION");
    }
  });

  it("preserves the existing body on an update that only changes the title (regression: omitted body wiped it)", () => {
    const f = setup();
    const created = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "note",
      title: "Original title",
      body: "Body that must survive.",
      request_id: requestId(),
    } as never);
    if ("held" in created) throw new Error("unexpected hold");

    writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "note",
      title: "New title",
      id: created.id,
      expected_rev: created.rev,
      request_id: requestId(),
    } as never);

    const row = f.db.prepare("SELECT title, body FROM entries WHERE entry_id = ?").get(created.id) as { title: string; body: string };
    expect(row.title).toBe("New title");
    expect(row.body).toBe("Body that must survive.");
  });

  it("persists skill_name from the SKILL.md frontmatter (regression: parseSkill's result was discarded)", () => {
    const f = setup();
    const body = "---\nname: deploy-runbook\ndescription: How to deploy.\n---\nSteps here.";
    const result = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "skill",
      title: "deploy-runbook",
      body,
      request_id: requestId(),
    } as never);
    if ("held" in result) throw new Error("unexpected hold");
    const row = f.db.prepare("SELECT skill_name FROM entries WHERE entry_id = ?").get(result.id) as { skill_name: string };
    expect(row.skill_name).toBe("deploy-runbook");
  });

  it("a human write of an always-reviewed kind is still active (regression: agent-only rule applied to human writes)", () => {
    const f = setup();
    const result = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "preference",
      title: "Always use pnpm",
      body: "Prefer pnpm over npm.",
      request_id: requestId(),
    } as never);
    expect("held" in result).toBe(false);
    if ("held" in result) return;
    expect(result.status).toBe("active");
  });

  // PA-AC-3: a propose-level write of a confirmed decision stays proposed, even where a review rule
  // auto-accepts confirmed decisions.
  it("stores a propose-level agent's decision as proposed even where a review rule auto-accepts decisions (PA-AC-3)", () => {
    const f = setup();
    const RULE = JSON.stringify([{ kind: "decision", confirmed_by_user: true, action: "auto-accept" }]);
    f.db
      .prepare(
        "INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, review_policy, created_at) VALUES (?, '_me', 'me', 'all', 'any', ?, ?)",
      )
      .run(ME_SCOPE_ID, RULE, now());
    const proposalsScopeId = newId();
    f.db
      .prepare("INSERT INTO scopes (scope_id, name, review_policy, created_at) VALUES (?, 'proposals', ?, ?)")
      .run(proposalsScopeId, RULE, now());
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'propose')").run(proposalsScopeId);

    // Control: with write access, the same rule auto-accepts the decision, so the rule is live.
    f.db.prepare("UPDATE scopes SET review_policy = ? WHERE scope_id = ?").run(RULE, f.notesScopeId);
    const control = writeEntry(ctxFor(f, f.agentId), {
      scope: "notes",
      kind: "decision",
      title: "Use WAL mode",
      body: "Auto-accepted under the rule.",
      confirmed_by_user: true,
      request_id: requestId(),
    } as never);
    if ("held" in control) throw new Error("unexpected hold");
    expect(control.status).toBe("active");

    for (const scope of ["_me", "proposals"]) {
      const result = writeEntry(ctxFor(f, f.agentId), {
        scope,
        kind: "decision",
        title: `Proposed in ${scope}`,
        body: "Written at propose level.",
        confirmed_by_user: true,
        request_id: requestId(),
      } as never);
      expect("held" in result).toBe(false);
      if ("held" in result) return;
      expect(result.status).toBe("proposed");
      const row = f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(result.id) as { status: string };
      expect(row.status).toBe("proposed");
    }
  });

  // PA-AC-12: repeated held writes reuse one access request and never touch the target scope.
  it("keeps one access request across repeated held writes, counts each attempt and writes nothing to the target scope (PA-AC-12)", () => {
    const f = setup();
    const requests = new Set<string>();
    for (const title of ["Held one", "Held two", "Held three"]) {
      const result = writeEntry(ctxFor(f, f.agentId), {
        scope: "private-a",
        kind: "note",
        title,
        body: `${title} body.`,
        request_id: requestId(),
      } as never);
      if (!("held" in result)) throw new Error("expected a held result");
      requests.add(result.access_request);
    }
    expect(requests.size).toBe(1);

    const count = f.db
      .prepare("SELECT COUNT(*) AS n FROM access_requests WHERE client_id = ? AND scope_id = ?")
      .get(f.agentId, f.privateAScopeId) as { n: number };
    expect(count.n).toBe(1);
    const request = f.db
      .prepare("SELECT attempts, held_entries FROM access_requests WHERE client_id = ? AND scope_id = ?")
      .get(f.agentId, f.privateAScopeId) as { attempts: number; held_entries: string };
    expect(request.attempts).toBe(3);
    expect(JSON.parse(request.held_entries)).toHaveLength(3);
    const entries = f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE scope_id = ?").get(f.privateAScopeId) as { n: number };
    expect(entries.n).toBe(0);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE scope_id = ?").get(f.privateAScopeId)).toEqual({ n: 0 });
  });
});

describe("writeEntry's review_after defaults (Knowledge model 3.1, SPEC 7.6.7)", () => {
  function reviewAfter(f: Fixture, entryId: string): string | null {
    return (f.db.prepare("SELECT review_after FROM entries WHERE entry_id = ?").get(entryId) as { review_after: string | null }).review_after;
  }

  /** The exact ISO date defaultReviewAfter would compute right now, within the same millisecond's date truncation defaultReviewAfter itself uses. */
  function expectedDate(days: number): string {
    return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  }

  it("sets status to 14 days, handoff to 30, fact and lesson to 180, preference to 365", () => {
    const f = setup();
    const cases: [kind: string, days: number][] = [
      ["status", 14],
      ["handoff", 30],
      ["fact", 180],
      ["lesson", 180],
      ["preference", 365],
    ];
    for (const [kind, days] of cases) {
      const result = writeEntry(ctxFor(f, f.humanId), { scope: "notes", kind, title: kind, body: "x", request_id: requestId() } as never);
      if ("held" in result) throw new Error("unexpected hold");
      expect(reviewAfter(f, result.id)).toBe(expectedDate(days));
    }
  });

  it("never sets review_after for kinds with no default, e.g. decision and convention", () => {
    const f = setup();
    for (const kind of ["decision", "convention", "note", "pointer", "task", "skill"]) {
      const input = kind === "skill" ? { scope: "notes", kind, title: "a-skill", body: "---\nname: a-skill\ndescription: d\n---\nbody", request_id: requestId() } : { scope: "notes", kind, title: kind, body: "x", request_id: requestId() };
      const result = writeEntry(ctxFor(f, f.humanId), input as never);
      if ("held" in result) throw new Error("unexpected hold");
      expect(reviewAfter(f, result.id)).toBeNull();
    }
  });
});

function dumpHash(db: Database.Database): string {
  const rows = (table: string, order: string) => JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all());
  const dump = [rows("entries", "entry_id"), rows("relations", "link_id"), rows("signals", "entry_id, source")].join("\u0000");
  return createHash("sha256").update(dump).digest("hex");
}

describe("ctxd rebuild (SPEC v6 section 13)", () => {
  it("reproduces identical materialized state from the event log", () => {
    const f = setup();
    const a = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "decision",
      title: "Decision A",
      body: "Body A.",
      request_id: requestId(),
    } as never);
    if ("held" in a) throw new Error("unexpected hold");
    writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "decision",
      title: "Decision B",
      body: "Body B.",
      supersedes: a.ref,
      request_id: requestId(),
    } as never);
    writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "note",
      title: "Note",
      body: "v1",
      request_id: requestId(),
    } as never);

    const before = dumpHash(f.db);
    rebuild(f.db);
    const after = dumpHash(f.db);
    expect(after).toBe(before);
  });

  it("replays entries.origin from the event log (W7), since provenance is carried in the create payload", () => {
    const f = setup();
    const written = writeEntry(
      { ...ctxFor(f, f.humanId), origin: { source: "mobile-inbox", captured_at: "2026-10-20T12:00:00.000Z", client_ref: "msg_123" } },
      { scope: "notes", kind: "note", title: "Captured on the phone", body: "Body.", request_id: requestId() } as never,
    );
    if ("held" in written) throw new Error("unexpected hold");

    const origin = () => (f.db.prepare("SELECT origin FROM entries WHERE entry_id = ?").get(written.id) as { origin: string | null }).origin;
    const beforeRebuild = origin();
    expect(JSON.parse(beforeRebuild as string)).toEqual({ source: "mobile-inbox", captured_at: "2026-10-20T12:00:00.000Z", client_ref: "msg_123" });

    rebuild(f.db);
    expect(origin()).toBe(beforeRebuild);
  });
});

describe("entries.origin (W7)", () => {
  it("is NULL for an ordinary write, which created_by already explains", () => {
    const f = setup();
    const written = writeEntry(ctxFor(f, f.humanId), { scope: "notes", kind: "note", title: "Ordinary", body: "Body.", request_id: requestId() } as never);
    if ("held" in written) throw new Error("unexpected hold");
    const row = f.db.prepare("SELECT origin FROM entries WHERE entry_id = ?").get(written.id) as { origin: string | null };
    expect(row.origin).toBeNull();
  });

  it("is recorded at create and left alone by a later update, even one with no origin in its context", () => {
    const f = setup();
    const created = writeEntry(
      { ...ctxFor(f, f.humanId), origin: { source: "mobile-inbox", captured_at: "2026-10-20T12:00:00.000Z" } },
      { scope: "notes", kind: "note", title: "Captured", body: "v1", request_id: requestId() } as never,
    );
    if ("held" in created) throw new Error("unexpected hold");

    const updated = writeEntry(ctxFor(f, f.humanId), {
      scope: "notes",
      kind: "note",
      id: created.id,
      expected_rev: created.rev,
      title: "Captured, edited",
      body: "v2",
      request_id: requestId(),
    } as never);
    if ("held" in updated) throw new Error("unexpected hold");

    const row = f.db.prepare("SELECT origin, body FROM entries WHERE entry_id = ?").get(created.id) as { origin: string | null; body: string };
    expect(row.body).toBe("v2");
    expect(JSON.parse(row.origin as string)).toEqual({ source: "mobile-inbox", captured_at: "2026-10-20T12:00:00.000Z" });
  });

  it("is deterministic across random sequences of creates and updates (property test)", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.record({ title: fc.string({ minLength: 1, maxLength: 30 }), body: fc.string({ minLength: 1, maxLength: 50 }) }), {
          minLength: 1,
          maxLength: 8,
        }),
        (ops) => {
          const f = setup();
          let lastId: string | undefined;
          let lastRev: string | undefined;
          for (const op of ops) {
            const result = writeEntry(ctxFor(f, f.humanId), {
              scope: "notes",
              kind: "note",
              title: op.title || "untitled",
              body: op.body || "empty",
              ...(lastId ? { id: lastId, expected_rev: lastRev } : {}),
              request_id: requestId(),
            } as never);
            if ("held" in result) throw new Error("unexpected hold");
            lastId = result.id;
            lastRev = result.rev;
          }
          const before = dumpHash(f.db);
          rebuild(f.db);
          const after = dumpHash(f.db);
          return after === before;
        },
      ),
      { numRuns: 25 },
    );
  });

  // AGENTS.md: "every change to sync or apply comes with property tests for convergence."
  // This interleaves content updates with supersede (status-event) transitions, the path
  // the updated_hlc bug above lived in and the prior property test above never touched.
  it("is deterministic across random sequences including supersede/status transitions (property test)", async () => {
    await fc.assert(
      fc.property(
        fc.array(
          fc.record({
            kind: fc.constantFrom<"note" | "supersede">("note", "supersede"),
            title: fc.string({ minLength: 1, maxLength: 30 }),
            body: fc.string({ minLength: 1, maxLength: 50 }),
          }),
          { minLength: 1, maxLength: 10 },
        ),
        (ops) => {
          const f = setup();
          let lastNoteId: string | undefined;
          let lastNoteRev: string | undefined;
          let lastDecisionRef: string | undefined;
          for (const op of ops) {
            if (op.kind === "note") {
              const result = writeEntry(ctxFor(f, f.humanId), {
                scope: "notes",
                kind: "note",
                title: op.title || "untitled",
                body: op.body || "empty",
                ...(lastNoteId ? { id: lastNoteId, expected_rev: lastNoteRev } : {}),
                request_id: requestId(),
              } as never);
              if ("held" in result) throw new Error("unexpected hold");
              lastNoteId = result.id;
              lastNoteRev = result.rev;
            } else {
              const result = writeEntry(ctxFor(f, f.humanId), {
                scope: "notes",
                kind: "decision",
                title: op.title || "untitled decision",
                body: op.body || "empty",
                ...(lastDecisionRef ? { supersedes: lastDecisionRef } : {}),
                request_id: requestId(),
              } as never);
              if ("held" in result) throw new Error("unexpected hold");
              lastDecisionRef = result.ref;
            }
          }
          const before = dumpHash(f.db);
          rebuild(f.db);
          const after = dumpHash(f.db);
          return after === before;
        },
      ),
      { numRuns: 25 },
    );
  });
});
