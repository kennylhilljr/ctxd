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

function mappedReplicationPrd(): string {
  const m = /\| Replication and offline work \| \[v\d+\]\((prd\/components\/PRD-replication-v\d+\.md)\)/.exec(map);
  expect(m).not.toBeNull();
  return read(`docs/${m![1]}`);
}

describe("query embedding decision docs (#283)", () => {
  it("the map lists ADR 0005, which stays Proposed with the owner's Decision section unwritten", () => {
    expect(map).toContain("](adr/0005-hybrid-query-model.md)");
    const adr = read("docs/adr/0005-hybrid-query-model.md");
    expect(adr).toMatch(/^- \*\*Status:\*\* Proposed\b/m);
    const decision = adr.slice(adr.indexOf("## Decision"), adr.indexOf("## Consequences"));
    expect(decision).toContain("> **H** · the owner writes it · Gate 2");
    expect(decision).toContain("Pending.");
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
