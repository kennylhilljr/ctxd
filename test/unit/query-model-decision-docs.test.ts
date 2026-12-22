import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Documentation checks for issue 283 (option A): hybrid search on a compute-off node embeds the query
 * with a locally cached model. These check the documents only; the behavior itself is asserted by the
 * RP-AC-6 tests in hybrid-search.test.ts and sync-embeddings.test.ts.
 */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const readme = read("docs/README.md");
const map = readme.slice(0, readme.indexOf("## Conventions"));

const APPROVED_DECISION =
  "Option A. To serve hybrid search, a node needs the embedding model cached locally, because it embeds each query itself. On a node without the cached model, search falls back to full text. We chose it because it keeps one model binding across node roles, matches how the code already works, and adds no tool parameter, peer route or trust path. Options B and C remain open as a separate decision.";

function mappedReplicationPrd(): string {
  const m = /\| Replication and offline work \| \[v\d+\]\((prd\/components\/PRD-replication-v\d+\.md)\)/.exec(map);
  expect(m).not.toBeNull();
  return read(`docs/${m![1]}`);
}

describe("query embedding decision docs (#283)", () => {
  it("ADR 0005 is Accepted with the owner's approved Decision text, and amends ADR 0004", () => {
    expect(map).toContain("](adr/0005-hybrid-query-model.md)");
    const adr = read("docs/adr/0005-hybrid-query-model.md");
    expect(adr).toMatch(/^- \*\*Status:\*\* Accepted\b/m);
    const decision = adr.slice(adr.indexOf("## Decision"), adr.indexOf("## Consequences"));
    // The owner approved this paragraph word for word; the section holds nothing else.
    expect(decision).toBe(`## Decision\n> **H** · the owner writes it · Gate 2\n\n${APPROVED_DECISION}\n\n`);
    expect(read("docs/adr/0004-embeddings-replicate.md")).toMatch(
      /^- \*\*Status:\*\* Accepted; amended by \[ADR 0005\]\(0005-hybrid-query-model\.md\)$/m,
    );
  });

  it("no current document still calls ADR 0005 proposed or pending", () => {
    const current = ["docs/README.md", "docs/spec/SPEC-v12.md", "docs/prd/components/PRD-replication-v10.md", "CHANGELOG.md"];
    for (const path of current) {
      const lines = read(path).split("\n").filter((l) => l.includes("0005-hybrid-query-model.md"));
      expect(lines.length, path).toBeGreaterThan(0);
      for (const line of lines) expect(line, path).not.toMatch(/0005-hybrid-query-model\.md\)[^|]*?(Proposed|pending|awaits)/i);
    }
  });

  it("the parent PRD index and the mapped Feature flags PRD and LLD follow ADR 0005", () => {
    const parent = read(`docs/${/\]\((prd\/PRD-v\d+\.md)\)/.exec(map)![1]}`);
    const replication = /PRD-replication-v\d+\.md/.exec(map)![0];
    expect(new Set(parent.match(/components\/PRD-replication-v(?!6\.)\d+\.md/g))).toEqual(new Set([`components/${replication}`]));

    const flags = read(`docs/${/\]\((prd\/components\/PRD-feature-flags-v\d+\.md)\)/.exec(map)![1]}`);
    const row = flags.split("\n").find((l) => l.startsWith("| `semantic_search.compute` |")) ?? "";
    expect(row).toContain("while the matching model is cached locally to embed the query, and full text otherwise");

    const lld = read(`docs/${/\]\((lld\/LLD-briefs-search-v\d+\.md)\)/.exec(map)![1]}`);
    const who = lld.split("\n").find((l) => l.startsWith("- **Who computes.**")) ?? "";
    expect(who).toContain("while the pinned model is cached locally, because it embeds each query itself");
  });

  it("RP-AC-6 in the mapped Replication PRD requires a cached model and keeps the full-text fallback", () => {
    const prd = mappedReplicationPrd();
    const row = prd.split("\n").find((l) => l.startsWith("| RP-AC-6 |")) ?? "";
    expect(row).toContain("the matching embedding model cached locally");
    expect(row).toContain("full-text results without loading a model");
    expect(row).not.toContain("and no embedding model");
    const rp17 = prd.split("\n").find((l) => l.startsWith("| RP-17 |")) ?? "";
    expect(rp17).toContain("with no cached model");
  });
});
