import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker.js";
import { CloudflareInboxTransport } from "../../../src/inbox/cloudflareTransport.js";

/**
 * The mobile inbox Worker's fetch handler (LLD-mobile-inbox-v1 17.4 and 17.5), run in Node with no
 * Cloudflare account: D1 is stubbed by an in-memory SQLite database that applies the Worker's own
 * migration, so every query the Worker sends runs against the real schema.
 * Covers MI-5 / MI-AC-3 (the edge-side 16 KB body and 32 KB payload bounds) and the token roles of
 * the threat model (a client token can only append and read allowlisted briefs; the hub token can
 * only pull, ack, report status and publish briefs).
 */

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
const MIGRATION = readFileSync(here("../migrations/0001_init.sql"), "utf8");
const OPENAPI = readFileSync(here("../openapi.yaml"), "utf8");

const CLIENT_TOKEN = "client-token-for-tests";
const HUB_TOKEN = "hub-token-for-tests";
const BASE = "https://inbox.example.test";

/**
 * Just enough of D1's API (prepare with bind, run, all, first; and batch) over better-sqlite3. Every
 * call first yields a macrotask, standing in for D1's network round trip, so concurrent requests
 * interleave between statements as they do on D1; batch runs its statements in one SQLite
 * transaction, as D1 does, so a throwing statement rolls back the others.
 */
const roundTrip = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function d1(db: Database.Database) {
  return {
    prepare(query: string) {
      const stmt = db.prepare(query);
      let params: unknown[] = [];
      const bound = {
        exec() {
          return { results: stmt.reader ? stmt.all(...params) : (stmt.run(...params), []) };
        },
        bind(...values: unknown[]) {
          params = values;
          return bound;
        },
        async run() {
          await roundTrip();
          return stmt.run(...params);
        },
        async all<T>() {
          await roundTrip();
          return { results: stmt.all(...params) as T[] };
        },
        async first<T>() {
          await roundTrip();
          return ((stmt.reader ? stmt.get(...params) : (stmt.run(...params), undefined)) ?? null) as T | null;
        },
      };
      return bound;
    },
    async batch(statements: Array<{ exec(): { results: unknown[] } }>) {
      await roundTrip();
      return db.transaction(() => statements.map((s) => s.exec()))();
    },
  };
}

let db: Database.Database;
let env: { DB: ReturnType<typeof d1> };

beforeEach(() => {
  // The rate limit buckets by wall-clock minute; pin Date mid-minute so a rollover cannot reset it mid-test.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T12:00:30.000Z"));
  db = new Database(":memory:");
  db.exec(MIGRATION);
  const insertToken = db.prepare("INSERT INTO tokens (token_hash, role, label, created_at) VALUES (?, ?, ?, ?)");
  insertToken.run(sha256(CLIENT_TOKEN), "client", "sample-phone", new Date().toISOString());
  insertToken.run(sha256(HUB_TOKEN), "hub", "hub", new Date().toISOString());
  env = { DB: d1(db) };
});

afterEach(() => {
  vi.useRealTimers();
});

function sha256(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function call(method: string, path: string, opts: { token?: string; body?: unknown; rawBody?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
  let body: string | undefined = opts.rawBody;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] = "application/json";
  }
  return worker.fetch(new Request(`${BASE}${path}`, { method, headers, body }), env as never);
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { scope: "notes", kind: "note", title: "Groceries", body: "milk, eggs", capturedAt: "2026-12-01T12:00:00.000Z", ...overrides };
}

function capture(body: unknown = entry(), token = CLIENT_TOKEN): Promise<Response> {
  return call("POST", "/v1/inbox/entries", { token, body });
}

function pendingRows(): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM inbox_entries").get() as { n: number }).n;
}

describe("mobile inbox Worker: token roles (17.4 threat model)", () => {
  const hubOnly: Array<[string, string, unknown]> = [
    ["GET", "/v1/inbox/pull", undefined],
    ["POST", "/v1/inbox/ack", { ids: [] }],
    ["GET", "/v1/inbox/status", undefined],
    ["POST", "/v1/inbox/briefs", { briefs: [] }],
  ];
  const clientOnly: Array<[string, string, unknown]> = [
    ["POST", "/v1/inbox/entries", entry()],
    ["GET", "/v1/inbox/briefs", undefined],
  ];

  it.each(hubOnly)("a client token cannot call %s %s", async (method, path, body) => {
    const res = await call(method, path, { token: CLIENT_TOKEN, body });
    expect(res.status).toBe(401);
  });

  it.each(clientOnly)("the hub token cannot call %s %s", async (method, path, body) => {
    const res = await call(method, path, { token: HUB_TOKEN, body });
    expect(res.status).toBe(401);
    expect(pendingRows()).toBe(0);
  });

  it.each([...hubOnly, ...clientOnly])("%s %s rejects a missing or unknown bearer token", async (method, path, body) => {
    expect((await call(method, path, { body })).status).toBe(401);
    expect((await call(method, path, { token: "not-a-minted-token", body })).status).toBe(401);
    const malformed = await worker.fetch(
      new Request(`${BASE}${path}`, { method, headers: { authorization: `Basic ${CLIENT_TOKEN}` }, body: body === undefined ? undefined : JSON.stringify(body) }),
      env as never,
    );
    expect(malformed.status).toBe(401);
  });

  it("a client token can append but never read the queue back", async () => {
    expect((await capture()).status).toBe(201);
    expect((await call("GET", "/v1/inbox/pull", { token: CLIENT_TOKEN })).status).toBe(401);
    expect((await call("GET", "/v1/inbox/status", { token: CLIENT_TOKEN })).status).toBe(401);
    expect(pendingRows()).toBe(1);
  });

  it("stores only token hashes, so a raw token is never in the database", () => {
    const hashes = (db.prepare("SELECT token_hash FROM tokens").all() as Array<{ token_hash: string }>).map((r) => r.token_hash);
    expect(hashes).not.toContain(CLIENT_TOKEN);
    expect(hashes).not.toContain(HUB_TOKEN);
  });

  it("answers 404 for an unknown route or method", async () => {
    expect((await call("GET", "/v1/inbox/entries", { token: CLIENT_TOKEN })).status).toBe(404);
    expect((await call("GET", "/", { token: HUB_TOKEN })).status).toBe(404);
  });
});

describe("mobile inbox Worker: capture bounds (MI-5, MI-AC-3)", () => {
  const KB16 = 16 * 1024;

  it("accepts a body of exactly 16 KB and rejects one byte more", async () => {
    expect((await capture(entry({ body: "a".repeat(KB16) }))).status).toBe(201);
    const res = await capture(entry({ body: "a".repeat(KB16 + 1) }));
    expect(res.status).toBe(413);
    expect(pendingRows()).toBe(1);
  });

  it("counts the body bound in UTF-8 bytes, not characters", async () => {
    // "é" is two bytes in UTF-8: 8193 of them is 16386 bytes but only 8193 characters.
    const res = await capture(entry({ body: "é".repeat(KB16 / 2 + 1) }));
    expect(res.status).toBe(413);
    expect(pendingRows()).toBe(0);
  });

  it("rejects a payload over 32 KB even when the body itself is within 16 KB", async () => {
    const payload = entry({ body: "a".repeat(KB16), clientRef: "r".repeat(KB16 + 100) });
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeGreaterThan(32 * 1024);
    const res = await capture(payload);
    expect(res.status).toBe(413);
    expect(pendingRows()).toBe(0);
  });

  it("rejects malformed JSON with 400", async () => {
    const res = await call("POST", "/v1/inbox/entries", { token: CLIENT_TOKEN, rawBody: "{not json" });
    expect(res.status).toBe(400);
  });

  it.each(["scope", "kind", "title", "body", "capturedAt"])("rejects an entry without %s with 400", async (field) => {
    const e = entry();
    delete e[field];
    expect((await capture(e)).status).toBe(400);
    expect(pendingRows()).toBe(0);
  });

  it("rejects a non-object JSON value with 400", async () => {
    expect((await capture([entry()])).status).toBe(400);
    expect((await capture("note")).status).toBe(400);
  });

  it("rate limits a token at 10 accepted captures per minute", async () => {
    for (let i = 0; i < 10; i++) expect((await capture(entry({ title: `n${i}` }))).status).toBe(201);
    expect((await capture()).status).toBe(429);
    expect(pendingRows()).toBe(10);

    vi.setSystemTime(new Date("2026-12-01T12:01:30.000Z")); // the next minute's bucket starts empty
    expect((await capture()).status).toBe(201);
  });

  it("rate limits each token separately: another client token still captures while one is limited", async () => {
    const other = "second-client-token-for-tests";
    db.prepare("INSERT INTO tokens (token_hash, role, label, created_at) VALUES (?, ?, ?, ?)").run(sha256(other), "client", "sample-tablet", new Date().toISOString());
    for (let i = 0; i < 10; i++) expect((await capture(entry({ title: `n${i}` }))).status).toBe(201);
    expect((await capture()).status).toBe(429);
    expect((await call("POST", "/v1/inbox/entries", { token: other, body: entry() })).status).toBe(201);
    expect(pendingRows()).toBe(11);
  });

  it("refuses new captures once 500 entries are queued", async () => {
    const insert = db.prepare("INSERT INTO inbox_entries (body, created_at) VALUES (?, ?)");
    for (let i = 0; i < 500; i++) insert.run(JSON.stringify(entry()), new Date().toISOString());
    expect((await capture()).status).toBe(429);
    expect(pendingRows()).toBe(500);
  });
});

describe("mobile inbox Worker: atomic admission under concurrent captures (17.4, #245)", () => {
  const counter = (): number | undefined => (db.prepare("SELECT count FROM rate_limits").get() as { count: number } | undefined)?.count;
  const statuses = async (responses: Array<Promise<Response>>): Promise<number[]> => (await Promise.all(responses)).map((r) => r.status);
  const seedQueue = (n: number) => {
    const insert = db.prepare("INSERT INTO inbox_entries (body, created_at) VALUES (?, ?)");
    for (let i = 0; i < n; i++) insert.run(JSON.stringify(entry()), new Date().toISOString());
  };
  const addClient = (token: string) =>
    db.prepare("INSERT INTO tokens (token_hash, role, label, created_at) VALUES (?, ?, ?, ?)").run(sha256(token), "client", token, new Date().toISOString());

  it("admits exactly 10 of 30 concurrent captures from one token, and counts only those", async () => {
    const results = await statuses(Array.from({ length: 30 }, (_, i) => capture(entry({ title: `n${i}` }))));
    expect(results.filter((s) => s === 201)).toHaveLength(10);
    expect(results.filter((s) => s === 429)).toHaveLength(20);
    expect(pendingRows()).toBe(10);
    expect(counter()).toBe(10);
  });

  it("admits exactly one of many concurrent captures into a queue with one free slot, charging no quota to the losers", async () => {
    seedQueue(499);
    const tokens = Array.from({ length: 8 }, (_, i) => `racer-token-${i}`);
    tokens.forEach(addClient);
    const responses = await Promise.all(tokens.map((t) => call("POST", "/v1/inbox/entries", { token: t, body: entry() })));
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    const losers = responses.filter((r) => r.status === 429);
    expect(losers).toHaveLength(7);
    for (const r of losers) expect(await r.text()).toBe("inbox full");
    expect(pendingRows()).toBe(500);
    expect((db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM rate_limits").get() as { n: number }).n).toBe(1);
  });

  it("says rate limited, not inbox full, when the token is over its limit", async () => {
    for (let i = 0; i < 10; i++) await capture();
    const res = await capture();
    expect(res.status).toBe(429);
    expect(await res.text()).toBe("rate limited");
  });

  it("returns ids that match the stored rows", async () => {
    const responses = await Promise.all(Array.from({ length: 5 }, (_, i) => capture(entry({ title: `n${i}` }))));
    const ids = await Promise.all(responses.map(async (r) => ((await r.json()) as { id: string }).id));
    const stored = (db.prepare("SELECT id FROM inbox_entries ORDER BY id").all() as Array<{ id: number }>).map((r) => String(r.id));
    expect(new Set(ids)).toEqual(new Set(stored));
  });

  it("acking entries frees queue room but does not reset the token's minute quota", async () => {
    seedQueue(490);
    for (let i = 0; i < 10; i++) expect((await capture()).status).toBe(201);
    expect(pendingRows()).toBe(500);
    db.prepare("DELETE FROM inbox_entries").run();
    expect((await capture()).status).toBe(429);
    const other = "after-ack-client-token";
    addClient(other);
    expect((await call("POST", "/v1/inbox/entries", { token: other, body: entry() })).status).toBe(201);
  });

  it("rolls back the stored entry when the counter write fails, and never answers 201", async () => {
    db.exec("CREATE TRIGGER fail_counter BEFORE INSERT ON rate_limits BEGIN SELECT RAISE(ABORT, 'injected'); END");
    await expect(capture()).rejects.toThrow("injected");
    expect(pendingRows()).toBe(0);
    expect(counter()).toBeUndefined();
  });

  it("rejected requests (bad shape, wrong token) leave storage unchanged", async () => {
    await statuses([capture({ nope: true }), capture(entry(), HUB_TOKEN), capture(entry(), "unknown")]);
    expect(pendingRows()).toBe(0);
    expect(counter()).toBeUndefined();
  });
});

describe("mobile inbox Worker: hub pull, ack and status (17.1, 17.4)", () => {
  it("pulls queued entries in order with the Worker's own ids, pages with `more`, and acks delete them", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(((await (await capture(entry({ title: `n${i}` }))).json()) as { id: string }).id);

    const status = await call("GET", "/v1/inbox/status", { token: HUB_TOKEN });
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ pending: 3 });

    const page = await call("GET", "/v1/inbox/pull?limit=2", { token: HUB_TOKEN });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("application/json");
    const body = (await page.json()) as { entries: Array<{ inboxEntryId: string; raw: Record<string, unknown> }>; more: boolean };
    expect(body.more).toBe(true);
    expect(body.entries.map((e) => e.inboxEntryId)).toEqual(ids.slice(0, 2));
    expect(body.entries[0]?.raw).toEqual(entry({ title: "n0" }));

    const ack = await call("POST", "/v1/inbox/ack", { token: HUB_TOKEN, body: { ids: [ids[0], ids[1], "not-an-id"] } });
    expect(ack.status).toBe(200);
    expect(await ack.json()).toEqual({});

    const rest = (await (await call("GET", "/v1/inbox/pull", { token: HUB_TOKEN })).json()) as { entries: Array<{ inboxEntryId: string }>; more: boolean };
    expect(rest).toEqual({ entries: [{ inboxEntryId: ids[2], raw: entry({ title: "n2" }) }], more: false });
    expect(await (await call("GET", "/v1/inbox/status", { token: HUB_TOKEN })).json()).toEqual({ pending: 1 });
  });

  it("takes the inbox entry id from the Worker, never from the captured payload", async () => {
    await capture(entry({ inboxEntryId: "spoofed", id: "spoofed" }));
    const body = (await (await call("GET", "/v1/inbox/pull", { token: HUB_TOKEN })).json()) as { entries: Array<{ inboxEntryId: string }> };
    expect(body.entries[0]?.inboxEntryId).toMatch(/^\d+$/);
  });

  it("clamps the pull limit to 1..500", async () => {
    for (let i = 0; i < 3; i++) await capture(entry({ title: `n${i}` }));
    const one = (await (await call("GET", "/v1/inbox/pull?limit=-5", { token: HUB_TOKEN })).json()) as { entries: unknown[]; more: boolean };
    expect(one.entries).toHaveLength(1);
    expect(one.more).toBe(true);
    const all = (await (await call("GET", "/v1/inbox/pull?limit=9999", { token: HUB_TOKEN })).json()) as { entries: unknown[]; more: boolean };
    expect(all.entries).toHaveLength(3);
    expect(all.more).toBe(false);

    const insert = db.prepare("INSERT INTO inbox_entries (body, created_at) VALUES (?, ?)");
    for (let i = 0; i < 500; i++) insert.run(JSON.stringify(entry()), new Date().toISOString());
    const capped = (await (await call("GET", "/v1/inbox/pull?limit=9999", { token: HUB_TOKEN })).json()) as { entries: unknown[]; more: boolean };
    expect(capped.entries).toHaveLength(500);
    expect(capped.more).toBe(true);
  });
});

describe("mobile inbox Worker: allowlisted briefs (17.5, MI-9)", () => {
  it("publishes briefs only with the hub token and serves them to a client token, upserting by scope", async () => {
    const publish = (payload: unknown, token = HUB_TOKEN) => call("POST", "/v1/inbox/briefs", { token, body: { briefs: [{ scope: "notes", payload }] } });

    expect((await publish({ text: "forged" }, CLIENT_TOKEN)).status).toBe(401);
    expect((await call("GET", "/v1/inbox/briefs", { token: CLIENT_TOKEN })).status).toBe(200);
    expect(await (await call("GET", "/v1/inbox/briefs", { token: CLIENT_TOKEN })).json()).toEqual({ briefs: [] });

    expect((await publish({ text: "v1" })).status).toBe(200);
    expect((await publish({ text: "v2" })).status).toBe(200);
    expect(await (await call("GET", "/v1/inbox/briefs", { token: CLIENT_TOKEN })).json()).toEqual({ briefs: [{ scope: "notes", payload: { text: "v2" } }] });
  });
});

describe("mobile inbox Worker: responses match openapi.yaml", () => {
  /** The status codes openapi.yaml documents for POST /v1/inbox/entries, read from the file itself. */
  function documentedCaptureStatuses(): Set<number> {
    const responses = OPENAPI.slice(OPENAPI.indexOf("responses:"), OPENAPI.indexOf("components:"));
    return new Set([...responses.matchAll(/^\s+"(\d{3})":/gm)].map((m) => Number(m[1])));
  }

  function documentedRequiredFields(): string[] {
    const match = /InboxEntryInput:\s*\n\s+type: object\s*\n\s+required: \[([^\]]+)\]/.exec(OPENAPI);
    if (!match?.[1]) throw new Error("openapi.yaml: InboxEntryInput.required not found");
    return match[1].split(",").map((s) => s.trim());
  }

  it("documents exactly the statuses the capture endpoint returns", async () => {
    const seen = new Set<number>();
    const record = async (res: Promise<Response>) => seen.add((await res).status);
    await record(capture());
    await record(call("POST", "/v1/inbox/entries", { token: CLIENT_TOKEN, rawBody: "{" }));
    await record(call("POST", "/v1/inbox/entries", { body: entry() }));
    await record(capture(entry({ body: "a".repeat(16 * 1024 + 1) })));
    for (let i = 0; i < 10; i++) await record(capture());
    expect(seen).toEqual(documentedCaptureStatuses());
  });

  it("returns 201 with a string id, as the schema says", async () => {
    const res = await capture();
    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toBe("application/json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["id"]);
    expect(typeof body.id).toBe("string");
  });

  it("requires exactly the fields InboxEntryInput lists as required", async () => {
    const required = documentedRequiredFields();
    expect(new Set(required)).toEqual(new Set(["scope", "kind", "title", "body", "capturedAt"]));
    // Each value is valid for its schema type and enum (kind is one of the documented kinds).
    const valid: Record<string, string> = { capturedAt: "2026-12-01T12:00:00.000Z", kind: "note", scope: "notes" };
    const minimal = Object.fromEntries(required.map((f) => [f, valid[f] ?? "x"]));
    expect((await capture(minimal)).status).toBe(201);
    for (const field of required) {
      const { [field]: _omitted, ...rest } = minimal;
      expect((await capture(rest)).status).toBe(400);
    }
  });
});

describe("mobile inbox Worker: the hub's CloudflareInboxTransport against the real handler", () => {
  /** Routes the transport's outbound fetch straight into the Worker, so both halves of the contract meet. */
  const transport = () =>
    new CloudflareInboxTransport(BASE, HUB_TOKEN, (async (input: string | URL | Request, init?: RequestInit) =>
      worker.fetch(new Request(input, init), env as never)) as typeof fetch);

  it("pulls, acks, reports status and publishes briefs end to end", async () => {
    for (let i = 0; i < 3; i++) await capture(entry({ title: `n${i}` }));
    const t = transport();

    expect(await t.status()).toEqual({ pending: 3 });
    const page = await t.pull(2);
    expect(page.more).toBe(true);
    expect(page.entries.map((e) => (e.raw as { title: string }).title)).toEqual(["n0", "n1"]);
    await t.ack(page.entries.map((e) => e.inboxEntryId));
    expect(await t.status()).toEqual({ pending: 1 });

    await t.publishBriefs([{ scope: "notes", payload: { text: "brief" } }]);
    expect(await (await call("GET", "/v1/inbox/briefs", { token: CLIENT_TOKEN })).json()).toEqual({ briefs: [{ scope: "notes", payload: { text: "brief" } }] });
  });

  it("fails loudly when given a client token instead of the hub token", async () => {
    const wrong = new CloudflareInboxTransport(BASE, CLIENT_TOKEN, (async (input: string | URL | Request, init?: RequestInit) =>
      worker.fetch(new Request(input, init), env as never)) as typeof fetch);
    await expect(wrong.pull(10)).rejects.toThrow("HTTP 401");
  });
});
