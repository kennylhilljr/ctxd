import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { FakeInboxTransport } from "../../src/inbox/fakeTransport.js";
import { runInboxPull } from "../../src/inbox/pull.js";

/**
 * Slice 3: the hub pull engine applies allowlisted entries as `proposed`, holds entries for
 * scopes the mobile-inbox client has no grant for, and hard-rejects sealed/local-only/home scopes,
 * oversized payloads and invalid entries (PRD-mobile-inbox-v1 MI-3, MI-5, MI-6, MI-7).
 */

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  nodeId: string;
  clientId: string;
  allowedScopeId: string;
  homeScopeId: string;
}

function setup(): Fixture {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-inbox-pull-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());

  const allowedScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(allowedScopeId, now());
  const holdOnlyScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'project-b', ?)").run(holdOnlyScopeId, now());
  const homeScopeId = newId();
  db.prepare("INSERT INTO scopes (scope_id, name, replication, created_at) VALUES (?, 'pool-private', 'home', ?)").run(homeScopeId, now());

  const clientId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'mobile-inbox', 'other', ?, ?, ?)").run(
    clientId,
    nodeId,
    newId(),
    now(),
  );
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${clientId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'propose')").run(allowedScopeId);
  // holdOnlyScopeId deliberately has no grant at all for mobile-inbox.

  return { db, nodeId, clientId, allowedScopeId, homeScopeId };
}

const FLAGS_ON = new Map([["mobile_inbox", true]]);

function capture(overrides: Partial<Record<string, unknown>> = {}): unknown {
  return { scope: "sample-app", kind: "note", title: "Call back the dentist", body: "Reminder from the mobile app.", capturedAt: "2026-10-20T12:00:00.000Z", ...overrides };
}

describe("runInboxPull", () => {
  it("makes zero transport calls when mobile_inbox is off", async () => {
    const f = setup();
    let pullCalls = 0;
    const transport = new FakeInboxTransport();
    const realPull = transport.pull.bind(transport);
    transport.pull = (async (limit: number) => {
      pullCalls++;
      return realPull(limit);
    }) as typeof transport.pull;

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, new Map([["mobile_inbox", false]]));
    expect(outcome).toEqual({ fetched: 0, applied: 0, held: 0, rejected: 0, errored: 0 });
    expect(pullCalls).toBe(0);
  });

  it("applies an entry for an allowlisted scope as proposed, with its provenance in entries.origin", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    transport.seed("evt-1", capture({ tags: ["errand"], clientRef: "msg_123" }));

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 1, held: 0, rejected: 0, errored: 0 });
    expect(await transport.status()).toEqual({ pending: 0 }); // acked

    const row = f.db.prepare("SELECT status, tags, created_by, origin FROM entries WHERE scope_id = ?").get(f.allowedScopeId) as {
      status: string;
      tags: string;
      created_by: string;
      origin: string | null;
    };
    expect(row.status).toBe("proposed");
    expect(row.created_by).toBe(f.clientId);
    // W7: provenance is a real column now, so the entry's own tags are left alone rather than
    // rewritten to carry origin, capture time and reference.
    expect(JSON.parse(row.origin as string)).toEqual({ source: "mobile-inbox", captured_at: "2026-10-20T12:00:00.000Z", client_ref: "msg_123" });
    expect(JSON.parse(row.tags)).toEqual(["errand"]);
  });

  it("omits client_ref from the provenance when the capture did not give one", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    transport.seed("evt-1", capture());

    await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);

    const row = f.db.prepare("SELECT origin FROM entries WHERE scope_id = ?").get(f.allowedScopeId) as { origin: string };
    expect(JSON.parse(row.origin)).toEqual({ source: "mobile-inbox", captured_at: "2026-10-20T12:00:00.000Z" });
  });

  it("holds an entry for a scope the client has no grant for, rather than applying or silently dropping it", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    transport.seed("evt-1", capture({ scope: "project-b" }));

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 0, held: 1, rejected: 0, errored: 0 });
    const held = f.db.prepare("SELECT status FROM entries").all() as { status: string }[];
    expect(held.map((r) => r.status)).toEqual(["proposed"]); // the holding scope's own copy
  });

  // MI-AC-8
  it("rejects a home-replication scope outright, without holding it for review (MI-7)", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    transport.seed("evt-1", capture({ scope: "pool-private" }));

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 0, held: 0, rejected: 1, errored: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
    const rejection = f.db.prepare("SELECT code FROM rejections").get() as { code: string };
    expect(rejection.code).toBe("INBOX_SCOPE_EXCLUDED");
  });

  // MI-AC-3
  it("rejects an entry that fails schema validation, and still acks it so it doesn't jam the queue", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    transport.seed("evt-1", { scope: "sample-app" }); // missing required fields

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 0, held: 0, rejected: 1, errored: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
    expect(await transport.status()).toEqual({ pending: 0 });
  });

  // MI-AC-3
  it("rejects a body over the 16 KB bound (MI-5)", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    transport.seed("evt-1", capture({ body: "x".repeat(16 * 1024 + 1) }));

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 0, held: 0, rejected: 1, errored: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
  });

  // MI-AC-3
  it("rejects a payload over the 32 KB bound even when the body is within 16 KB, without storing it (MI-AC-3)", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    const body = '"'.repeat(16 * 1024);
    // The body alone is within its bound; JSON escaping doubles every quote, so only the payload bound can reject it.
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(Buffer.byteLength(JSON.stringify(capture({ body })), "utf8")).toBeGreaterThan(32 * 1024);
    transport.seed("evt-1", capture({ body }));

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 0, held: 0, rejected: 1, errored: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
    const rejection = f.db.prepare("SELECT code FROM rejections").get() as { code: string };
    expect(rejection.code).toBe("INBOX_PAYLOAD_TOO_LARGE");
    expect(await transport.status()).toEqual({ pending: 0 });
  });

  // MI-AC-3 (#240)
  it("rejects a payload padded past 32 KB with an unknown field, which schema parsing would strip, without storing it (MI-AC-3)", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    const raw = capture({ padding: "x".repeat(33 * 1024) });
    expect(Buffer.byteLength(JSON.stringify(raw), "utf8")).toBeGreaterThan(32 * 1024);
    transport.seed("evt-1", raw);

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 0, held: 0, rejected: 1, errored: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
    const rejection = f.db.prepare("SELECT code FROM rejections").get() as { code: string };
    expect(rejection.code).toBe("INBOX_PAYLOAD_TOO_LARGE");
    expect(await transport.status()).toEqual({ pending: 0 });
  });

  // MI-AC-3 (#240)
  it("accepts a delivered payload of exactly 32 KB and rejects one byte more, counting unknown fields in UTF-8 bytes (MI-AC-3)", async () => {
    const limit = 32 * 1024;
    // A capture whose serialized form is `targetBytes` long, padded with a multibyte (3-byte) unknown field plus ASCII to land exactly.
    const sized = (targetBytes: number, title: string): unknown => {
      const base = Buffer.byteLength(JSON.stringify(capture({ title, padding: "" })), "utf8");
      const room = targetBytes - base;
      const wide = Math.floor(room / 3) - 1;
      const padding = "€".repeat(wide) + "x".repeat(room - wide * 3);
      const raw = capture({ title, padding });
      expect(Buffer.byteLength(JSON.stringify(raw), "utf8")).toBe(targetBytes);
      return raw;
    };

    const f = setup();
    const transport = new FakeInboxTransport();
    transport.seed("evt-at-limit", sized(limit, "at the limit"));
    transport.seed("evt-over-limit", sized(limit + 1, "over the limit"));

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 2, applied: 1, held: 0, rejected: 1, errored: 0 });
    expect(f.db.prepare("SELECT title FROM entries").all()).toEqual([{ title: "at the limit" }]);
    const rejection = f.db.prepare("SELECT code, detail FROM rejections").get() as { code: string; detail: string };
    expect(rejection.code).toBe("INBOX_PAYLOAD_TOO_LARGE");
    expect(rejection.detail).toContain(`payload ${limit + 1}B`);
    expect(await transport.status()).toEqual({ pending: 0 });
  });

  // MI-AC-8
  it("rejects a local-only scope outright even when the inbox client has a grant for it (MI-AC-8)", async () => {
    const f = setup();
    const localOnlyScopeId = newId();
    f.db.prepare("INSERT INTO scopes (scope_id, name, vendor_policy, created_at) VALUES (?, 'private-a', 'local-only', ?)").run(localOnlyScopeId, now());
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'propose')").run(localOnlyScopeId);
    const transport = new FakeInboxTransport();
    transport.seed("evt-1", capture({ scope: "private-a" }));

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 0, held: 0, rejected: 1, errored: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
    const rejection = f.db.prepare("SELECT code, detail FROM rejections").get() as { code: string; detail: string };
    expect(rejection).toEqual({ code: "INBOX_SCOPE_EXCLUDED", detail: "scope is local-only" });
  });

  // MI-AC-8
  it("rejects a sealed pool's scope outright even when the inbox client is a member with a grant (MI-AC-8)", async () => {
    const f = setup();
    const sealedScopeId = newId();
    f.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(sealedScopeId, now());
    f.db.prepare("INSERT INTO pools (pool_id, name, storage, sealed_file, created_at) VALUES ('pool-notes', 'pool-notes', 'sealed', 'pool-notes.db', ?)").run(now());
    f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-notes', ?)").run(`client:${f.clientId}`);
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-notes', ?, 'propose')").run(sealedScopeId);
    const transport = new FakeInboxTransport();
    transport.seed("evt-1", capture({ scope: "notes" }));

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 0, held: 0, rejected: 1, errored: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
    const rejection = f.db.prepare("SELECT code, detail FROM rejections").get() as { code: string; detail: string };
    expect(rejection).toEqual({ code: "INBOX_SCOPE_EXCLUDED", detail: "scope is in a sealed pool" });
  });

  it("is idempotent: re-pulling the same inboxEntryId after it was applied is a no-op, not a duplicate", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    transport.seed("evt-1", capture());
    await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);

    transport.seed("evt-1", capture()); // simulates a re-delivery of the same id (at-least-once)
    const second = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(second.applied).toBe(1); // writeEntry's own idempotency replay still counts as "applied", not an error
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries").get()).toEqual({ n: 1 }); // but only one entry ever exists
  });

  // MI-AC-4 (MI-5): an inbox entry containing a secret is redacted before storage, not rejected.
  // The owner ruled "redact" in #147. Fixtures are built by concatenation so no literal secret sits in the repo.
  it("MI-AC-4: stores a capture containing a secret as proposed, with the secret masked and the rest kept", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    const ghToken = "ghp" + "_" + "A".repeat(36);
    const awsKey = "AKIA" + "B".repeat(16);
    transport.seed(
      "evt-1",
      capture({
        title: `Rotate ${awsKey} today`,
        body: `Keep this part. The token is ${ghToken} and this part stays too.`,
        tags: ["errand", `api_key=${"c".repeat(12)}`],
        clientRef: `msg ${ghToken}`,
      }),
    );

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 1, held: 0, rejected: 0, errored: 0 });
    expect(await transport.status()).toEqual({ pending: 0 }); // acked, not left to retry forever

    const row = f.db.prepare("SELECT status, title, body, summary, tags, origin FROM entries WHERE scope_id = ?").get(f.allowedScopeId) as {
      status: string;
      title: string;
      body: string;
      summary: string;
      tags: string;
      origin: string;
    };
    expect(row.status).toBe("proposed");
    expect(row.title).toBe("Rotate [REDACTED] today");
    expect(row.body).toBe("Keep this part. The token is [REDACTED] and this part stays too.");
    expect(JSON.parse(row.tags)).toEqual(["errand", "[REDACTED]"]);
    expect(JSON.parse(row.origin).client_ref).toBe("msg [REDACTED]");

    const stored = JSON.stringify(f.db.prepare("SELECT * FROM entries").all()) + JSON.stringify(f.db.prepare("SELECT payload FROM events").all());
    for (const secret of [ghToken, awsKey, "c".repeat(12), "A".repeat(20), "B".repeat(16)]) expect(stored).not.toContain(secret);
    // No REDACTED_SECRET rejection: the capture was kept, not dropped.
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM rejections").get()).toEqual({ n: 0 });
  });

  it("MI-AC-4: masks a secret that one redaction pass would leave detectable, instead of rejecting the capture", async () => {
    const f = setup();
    const transport = new FakeInboxTransport();
    // Bearer-token redaction first leaves `my_token = [REDACTED]`, which the generic assignment detector matches.
    transport.seed("evt-1", capture({ body: `Note: my_token = Bearer ${"d".repeat(24)} end` }));

    const outcome = await runInboxPull(f.db, f.nodeId, f.clientId, transport, FLAGS_ON);
    expect(outcome).toEqual({ fetched: 1, applied: 1, held: 0, rejected: 0, errored: 0 });
    const row = f.db.prepare("SELECT body FROM entries WHERE scope_id = ?").get(f.allowedScopeId) as { body: string };
    expect(row.body).not.toContain("d".repeat(24));
    expect(row.body.startsWith("Note: ")).toBe(true);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM rejections").get()).toEqual({ n: 0 });
  });
});
