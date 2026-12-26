import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { HookContext } from "../../src/cli/hook.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { estimateTokens } from "../../src/core/tokens.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";
import { promptSearchHandler } from "../../src/hooks/readMoments.js";
import { runSearch, type SearchInput } from "../../src/search/fts.js";
import type { RequestContext } from "../../src/server/context.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import { contextHandoff } from "../../src/tools/handoff.js";
import { contextSearch } from "../../src/tools/search.js";

/** Search and handoff output: token budget (BS-4, BS-5) and provenance lines (TS-3). */

function setup(entries: { title: string; body: string }[]) {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-search-output-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  const clientId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(newId(), at);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(clientId, nodeId, newId(), at);
  const ctx: RequestContext = { db, clock: new HlcClock(nodeId), nodeId, clientId, clientName: "human", vendor: "human", assumedPools: [] };
  for (const e of entries) {
    writeEntry({ db, clock: ctx.clock, nodeId, clientId }, { scope: "notes", kind: "fact", title: e.title, body: e.body, request_id: newId() } as never);
  }
  return ctx;
}

const long = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `Deploy note ${i} ${"t".repeat(150)}`, body: `deploy ${"word ".repeat(60)}` }));
const base: SearchInput = { scope: "notes", query: "deploy", limit: 20, max_tokens: 1000, include_proposed: true };
const PROVENANCE = /^\[ctxd:notes\/\w+ \| fact \| active \| by human \| \d{4}-\d{2}-\d{2}\]$/;

describe("context_search output (BS-4, BS-5, TS-3)", () => {
  it("TS-3: puts a provenance line naming the result's own ref on every result", async () => {
    const result = await runSearch(setup(long(3)), { ...base, max_tokens: 4000 });
    expect(result.results).toHaveLength(3);
    for (const r of result.results) {
      expect(r.provenance).toMatch(PROVENANCE);
      expect(r.provenance.startsWith(`[${r.ref} |`)).toBe(true);
    }
    expect(result.truncated).toBe(false);
  });

  it("BS-4, BS-5: keeps the best-ranked prefix that fits max_tokens and says it was cut", async () => {
    const ctx = setup(long(12));
    const all = await runSearch(ctx, { ...base, max_tokens: 100_000 });
    const cut = (await contextSearch(ctx, base)) as Awaited<ReturnType<typeof runSearch>>;
    expect(cut.results.length).toBeGreaterThan(0);
    expect(cut.results.length).toBeLessThan(all.results.length);
    expect(cut.results).toEqual(all.results.slice(0, cut.results.length));
    expect(cut.truncated).toBe(true);
    expect(cut.hint).toContain("path=ctxd://notes/");
    expect(estimateTokens(JSON.stringify(cut))).toBeLessThanOrEqual(1000);
  });

  it("NFR-3: builds snippets only for the results it returns, and prepares no query per match", async () => {
    const ctx = setup(long(12));
    const all = await runSearch(ctx, { ...base, max_tokens: 100_000 });
    const prepare = vi.spyOn(ctx.db, "prepare");
    const few = await runSearch(ctx, { ...base, limit: 3, max_tokens: 100_000 });
    const snippets = prepare.mock.calls.filter(([sql]) => sql.includes("snippet(entries_fts")).length;
    prepare.mockClear();
    await runSearch(ctx, { ...base, query: "deploy 1", limit: 1, max_tokens: 100_000 }); // one match
    const forOneMatch = prepare.mock.calls.length;
    prepare.mockClear();
    await runSearch(ctx, { ...base, limit: 1, max_tokens: 100_000 }); // twelve matches
    const forTwelve = prepare.mock.calls.length;
    prepare.mockRestore();
    expect(forTwelve).toBe(forOneMatch);
    expect(few.results).toEqual(all.results.slice(0, 3));
    expect(few.results.every((r) => r.snippet.includes("deploy"))).toBe(true);
    expect(snippets).toBeLessThanOrEqual(3);
  });

  it("BS-5, TS-3: counts the provenance line in the budget", async () => {
    const ctx = setup(long(3));
    const all = await runSearch(ctx, { ...base, max_tokens: 100_000 });
    const size = estimateTokens(JSON.stringify(all));
    expect((await runSearch(ctx, { ...base, max_tokens: size })).results).toHaveLength(3);
    const withoutProvenance = estimateTokens(JSON.stringify({ ...all, results: all.results.map(({ provenance: _p, ...r }) => r) }));
    expect(withoutProvenance).toBeLessThan(size - 1);
    expect((await runSearch(ctx, { ...base, max_tokens: size - 1 })).results).toHaveLength(2);
  });

  it("BS-5: property: the estimated size never exceeds max_tokens", async () => {
    const entry = fc.record({
      title: fc.string({ minLength: 1, maxLength: 120, unit: "grapheme" }).map((s) => `deploy ${s}`),
      body: fc.string({ maxLength: 600 }).map((s) => `deploy ${s}`),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(entry, { maxLength: 8 }),
        fc.integer({ min: 200, max: 4000 }),
        fc.integer({ min: 1, max: 20 }),
        fc.constantFrom("deploy", "*"),
        async (entries, max_tokens, limit, query) => {
          const result = await runSearch(setup(entries), { ...base, query, limit, max_tokens });
          expect(estimateTokens(JSON.stringify(result))).toBeLessThanOrEqual(max_tokens);
        },
      ),
      { numRuns: 25 },
    );
  });

  it("BS-4: R7 prompt hints still list 3 titles when the full results are large", async () => {
    const ctx = setup(long(3));
    const hookCtx: HookContext = {
      db: ctx.db,
      nodeId: ctx.nodeId,
      clientId: ctx.clientId,
      clientName: "human",
      adapter: CLAUDE_CODE_ADAPTER,
      event: "user-prompt-submit" as HookContext["event"],
      sessionRef: "claude-code:s1",
      scope: "notes",
      scopeNotice: null,
      input: { prompt: "deploy" },
      dataDir: mkdtempSync(join(tmpdir(), "ctxd-search-output-data-")),
      config: undefined,
    };
    const hint = (await promptSearchHandler(hookCtx)) as { text: string };
    expect(hint.text.split("\n")).toHaveLength(3);
  });
});

describe("context_handoff latest output (TS-3)", () => {
  it("TS-3: puts a provenance line on every handoff", () => {
    const ctx = setup([]);
    contextHandoff(ctx, { scope: "notes", action: "write", done: "Shipped A.", request_id: newId() });
    const { handoffs } = contextHandoff(ctx, { scope: "notes", action: "latest" }) as { handoffs: { ref: string; provenance: string }[] };
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.provenance).toMatch(/\| handoff \| active \| by human \| \d{4}-\d{2}-\d{2}\]$/);
    expect(handoffs[0]!.provenance.startsWith(`[${handoffs[0]!.ref} |`)).toBe(true);
  });
});
