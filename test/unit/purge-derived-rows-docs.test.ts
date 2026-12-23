import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** #340: a winning purge deletes the entry's flag rows and status siblings; LLD context hygiene v4 7.6.6, LLD replication v17 7.4.2, test plan v63 and the CHANGELOG record it. */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("the docs record that a purge drops the rows a rebuild cannot re-derive (#340)", () => {
  it("LLD context hygiene v4 states the derived-rows rule and uses no dashes as punctuation", () => {
    const lld = read("docs/lld/LLD-context-hygiene-v4.md");
    expect(lld).toContain("**Derived rows.**");
    expect(lld).toContain("A purge deletes the entry's flag rows");
    expect(lld).not.toContain("archive and purge also close open flags");
    expect(lld).not.toMatch(/—|–| -- /);
    expect(read("docs/README.md")).toContain("lld/LLD-context-hygiene-v4.md");
  });

  it("LLD replication v17 states the purge and rebuild rule and the map points at it", () => {
    const lld = read("docs/lld/LLD-replication-v17.md");
    expect(lld).toContain("**Purge and rebuild.**");
    expect(lld).toContain("A purge deletes the entry's flag rows and is terminal");
    expect(lld).not.toContain("Purge still closes every flag once");
    const bullet = lld.split("\n").find((line) => line.startsWith("- **Purge and rebuild.**"))!;
    expect(bullet).not.toMatch(/—|–/);
    const map = read("docs/README.md");
    expect(map).toContain("lld/LLD-replication-v17.md");
    expect(map).not.toContain("LLD-replication-v16.md");
  });

  it("test plan v63 maps the regressions to RP-AC-5 and the CHANGELOG records the fix", () => {
    const row = read("docs/test/test-plan-v63.md").split("\n").find((line) => line.startsWith("| RP-AC-5 |"))!;
    expect(row).toContain("purge-rebuild-convergence.test.ts");
    expect(read("CHANGELOG.md")).toContain("a rebuild after a purge no longer loses flag rows");
  });
});
