import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The parent PRD's component index is authoritative (AGENTS.md "Read first"), so it and the doc map must
 * agree on which component PRD versions are current. Issue 327: PRD v9 kept linking Replication PRD v9
 * after Replication v10 was mapped. This checks whichever parent PRD the map lists. History keeps its
 * original links: the change list and resolved open questions cite the versions current at the time.
 * Spec, test plan and LLD links only have to resolve; they version far more often than the parent PRD,
 * and AGENTS.md allows in-place link updates for the HLD, not the parent PRD.
 * A documentation consistency check, not runtime coverage.
 */

const docs = join(import.meta.dirname, "..", "..", "docs");
const read = (path: string) => readFileSync(join(docs, path), "utf8");
const readme = read("README.md");
const map = readme.slice(0, readme.indexOf("## Conventions"));
const parentMatch = /\[PRD v(\d+)\]\((prd\/PRD-v\d+\.md)\)/.exec(map)!;
const parentVersion = Number(parentMatch[1]);
const prd = read(parentMatch[2]!);
// Component PRDs the map lists, by name (for example "replication" -> "PRD-replication-v10.md").
const mappedComponents = new Map(
  [...map.matchAll(/\]\(prd\/components\/(PRD-([\w-]+)-v\d+\.md)\)/g)].map((m) => [m[2]!, m[1]!]),
);

const headerRow = (label: string) => prd.split("\n").find((l) => l.startsWith(`| **${label}** |`)) ?? "";

// Versioned links to component PRDs, the Spec, LLDs, contracts and the test plan, as paths under docs/.
const versionedLink = /\]\((?:\.\/)?((?:\.\.\/)?(?:components|spec|lld|contracts|test)\/[\w-]+-v\d+\.md)(?:#[^)]*)?\)/g;
function links(text: string): string[] {
  return [...text.matchAll(versionedLink)].map((m) => {
    const p = m[1]!;
    return p.startsWith("components/") ? `prd/${p}` : p.replace(/^\.\.\//, "");
  });
}

// Everything except the change list and the resolved rows of the open questions.
function current(): string {
  const changes = prd.search(/^## Changes in v\d+/m);
  expect(changes).toBeGreaterThan(-1);
  const changesEnd = prd.indexOf("\n## ", changes + 1);
  return (prd.slice(0, changes) + prd.slice(changesEnd))
    .split("\n")
    .filter((line) => !/^\| [^|]+ \| \*\*Resolved/.test(line))
    .join("\n");
}

describe("parent PRD links follow the doc map (issue 327)", () => {
  it("the map lists the latest parent PRD on disk, which names the version it supersedes", () => {
    const versions = readdirSync(join(docs, "prd"))
      .map((f) => /^PRD-v(\d+)\.md$/.exec(f)?.[1])
      .filter((v): v is string => v !== undefined)
      .map(Number);
    expect(parentVersion).toBe(Math.max(...versions));
    if (parentVersion > 1) expect(headerRow("Supersedes")).toContain(`](PRD-v${parentVersion - 1}.md)`);
  });

  it("the component index links exactly the component PRD versions the map lists", () => {
    expect(mappedComponents.size).toBeGreaterThan(0);
    const indexed = links(headerRow("Component PRDs"));
    expect(indexed.sort()).toEqual([...mappedComponents.values()].map((f) => `prd/components/${f}`).sort());
  });

  it("outside the history rows, every component PRD link is the version the map lists", () => {
    const found = links(current()).filter((p) => p.startsWith("prd/components/"));
    expect(found.length).toBeGreaterThan(0);
    const wrong = found.filter((p) => {
      const name = /PRD-([\w-]+)-v\d+\.md$/.exec(p)![1]!;
      return mappedComponents.get(name) !== p.replace("prd/components/", "");
    });
    expect([...new Set(wrong)], "component PRD links that differ from docs/README.md").toEqual([]);
  });

  it("every versioned Spec, LLD, contract and test plan link resolves to a file", () => {
    const found = links(prd).filter((p) => !p.startsWith("prd/"));
    expect(found.length).toBeGreaterThan(0);
    const missing = [...new Set(found.filter((p) => !existsSync(join(docs, p))))];
    expect(missing).toEqual([]);
  });
});
