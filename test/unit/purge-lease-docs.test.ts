import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** #354: a winning purge deletes a claimed task's lease, claim siblings and overlap pairs; LLD context hygiene v5 7.6.6, LLD replication v18 7.4.2, the current test plan and the CHANGELOG record it. */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8"); const plan = () => `docs/${/^\| L4 Test plan \|.*\]\((test\/test-plan-v\d+\.md)\)/m.exec(read("docs/README.md"))![1]}`;

describe("the docs record that a purge drops a claimed task's lease (#354)", () => {
  it("LLD context hygiene v5 states the lease rule, no longer says claim siblings are left alone, and the map points at it", () => {
    const lld = read("docs/lld/LLD-context-hygiene-v5.md");
    expect(lld).toContain("the purge also deletes its `leases` row, its claim siblings and every `claim_overlaps` pair that names it");
    expect(lld).toContain("A claim that names a purged task is rejected as not found");
    expect(lld).not.toContain("Other siblings (claim races, `revert-conflict`) are not touched");
    expect(lld).not.toMatch(/—|–| -- /);
    const map = read("docs/README.md");
    expect(map).toContain("lld/LLD-context-hygiene-v8.md");
    expect(map).not.toContain("LLD-context-hygiene-v4.md");
  });

  it("LLD replication v19 keeps the purge and rebuild rule for leases and the map points at it", () => {
    const lld = read("docs/lld/LLD-replication-v19.md");
    const bullet = lld.split("\n").find((line) => line.startsWith("- **Purge and rebuild.**"))!;
    expect(bullet).toContain("the winning purge deletes the task's lease");
    expect(bullet).not.toMatch(/—|–/);
    const map = read("docs/README.md");
    expect(map).toContain("lld/LLD-replication-v19.md");
    expect(map).not.toContain("LLD-replication-v17.md");
  });

  it("the current test plan maps the regressions to RP-AC-5, the map points at it and the CHANGELOG records the fix", () => {
    const row = read(plan()).split("\n").find((line) => line.startsWith("| RP-AC-5 |"))!;
    expect(row).toContain("purge-lease-convergence.test.ts");
    expect(Number(/v(\d+)\.md$/.exec(plan())![1])).toBeGreaterThanOrEqual(67);
    expect(read("CHANGELOG.md")).toContain("a purged task no longer keeps its lease");
  });
});
