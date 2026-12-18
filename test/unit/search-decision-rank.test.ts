import { describe, expect, it } from "vitest";
import { buildBenchDb, fakeCachedModelDataDir, fakeEmbedderFor, loadFixtures } from "../../src/bench/searchBench.js";
import { runSearch, type SearchResultRow } from "../../src/search/fts.js";
import { contextSearch } from "../../src/tools/search.js";
import { parseRef } from "../../src/model/refs.js";
import type { RequestContext } from "../../src/server/context.js";

/**
 * BS-AC-2: when a search query matches a decision's topic, context_search returns that decision
 * among the top 3 results as a one-line preview. Checked against the W6 corpus in
 * test/fixtures/search-bench/: 25 topics, each written as eight near-identical entries of
 * different kinds across eight scopes (200 entries), one of them a decision. Every query searches
 * the whole corpus (`scope: "*"`), so each decision competes with seven copies of its own text.
 */

const fixtures = loadFixtures();
const decisions = fixtures.corpus.filter((e) => e.kind === "decision");
const keywordQueries = fixtures.queries.filter((q) => q.type === "keyword");

function top3(rows: SearchResultRow[], realToFixture: Map<string, string>): (string | undefined)[] {
  return rows.slice(0, 3).map((r) => realToFixture.get(parseRef(r.ref)?.id ?? ""));
}

/** A one-line preview: the row carries a single-line summary and snippet, never the entry body. */
function expectOneLinePreview(row: SearchResultRow | undefined, label: string): void {
  expect(row, label).toBeDefined();
  expect(row, label).not.toHaveProperty("body");
  expect(row!.summary, label).not.toContain("\n");
  expect(row!.snippet, label).not.toContain("\n");
}

describe("a decision ranks in the top 3 for a query on its topic (BS-AC-2)", () => {
  it("default configuration (full-text search only): a query on each decision's topic returns it in the top 3", async () => {
    expect(decisions).toHaveLength(25);
    const { ctx, fixtureToReal, realToFixture } = buildBenchDb(fixtures);
    for (const decision of decisions) {
      // The decision's title names its topic, the same words its seven siblings carry.
      const result = (await contextSearch(ctx, { scope: "*", query: decision.title, limit: 10, max_tokens: 4000, include_proposed: false })) as {
        results: SearchResultRow[];
      };
      expect(top3(result.results, realToFixture), decision.topic).toContain(decision.id);
      const row = result.results.find((r) => parseRef(r.ref)?.id === fixtureToReal.get(decision.id));
      expectOneLinePreview(row, decision.topic);
      expect(row!.kind).toBe("decision");
    }
  });

  it("hybrid search on: every labeled keyword query returns its topic's decision in the top 3", async () => {
    expect(keywordQueries).toHaveLength(25);
    const { ctx, fixtureToReal, realToFixture } = buildBenchDb(fixtures);
    const hybridCtx: RequestContext = { ...ctx, dataDir: fakeCachedModelDataDir(), flags: new Map([["semantic_search", true]]) };
    const embedder = fakeEmbedderFor(fixtures);
    for (const q of keywordQueries) {
      const decision = decisions.find((d) => d.topic === q.topic);
      expect(decision, q.topic).toBeDefined();
      const result = await runSearch(hybridCtx, { scope: "*", query: q.query, limit: 10, max_tokens: 4000, include_proposed: false }, embedder as never);
      expect(top3(result.results, realToFixture), q.query).toContain(decision!.id);
      expectOneLinePreview(
        result.results.find((r) => parseRef(r.ref)?.id === fixtureToReal.get(decision!.id)),
        q.query,
      );
    }
  });
}, 30_000);
