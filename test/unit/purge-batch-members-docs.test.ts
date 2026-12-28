import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** #360: a purged entry is never a batch member; LLD context hygiene v7 7.6.2 to 7.6.6, the current test plan and the CHANGELOG record it. */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8"); const plan = () => `docs/${/^\| L4 Test plan \|.*\]\((test\/test-plan-v\d+\.md)\)/m.exec(read("docs/README.md"))![1]}`;

describe("the docs record that a purged entry is never a batch member (#360)", () => {
  it("LLD context hygiene v7 states the rule in 7.6.2 to 7.6.6, uses no dashes as punctuation, and the map and Spec point at it", () => {
    const lld = read("docs/lld/LLD-context-hygiene-v7.md");
    expect(lld).toContain("Events of a purged entry are never selected (7.6.6)");
    expect(lld).toContain("- **Purged since.** A member whose entry was purged after the batch opened gets no event");
    expect(lld).toContain("A member whose entry was purged after the batch opened gets no event, since the purge archived it; its outcome is `released` (7.6.6).");
    expect(lld).toContain("so a purged entry is neither previewed nor selected.");
    expect(lld).toContain("[LLD: Context hygiene v6](LLD-context-hygiene-v6.md); v7");
    expect(lld).not.toMatch(/—|–| -- /);
    const map = read("docs/README.md");
    expect(map).toContain("lld/LLD-context-hygiene-v8.md");
    expect(map).not.toContain("LLD-context-hygiene-v6.md");
    expect(read("docs/spec/SPEC-v12.md")).not.toMatch(/LLD-context-hygiene-v[1-7]\.md/);
  });

  it("the current test plan maps the regressions to RP-AC-5 with correct line links, the map points at it and the CHANGELOG records the fix", () => {
    const row = read(plan()).split("\n").find((line) => line.startsWith("| RP-AC-5 |"))!;
    const testLines = read("test/unit/purge-batch-members.test.ts").split("\n");
    const links = [...row.matchAll(/purge-batch-members\.test\.ts#L(\d+)\) ([^<|]+)/g)];
    expect(links).toHaveLength(8);
    for (const [, line, title] of links) expect(testLines[Number(line) - 1]).toContain(title!.trim());
    expect(Number(/v(\d+)\.md$/.exec(plan())![1])).toBeGreaterThanOrEqual(67);
    expect(read("CHANGELOG.md")).toContain("a purged entry is never a quarantine or rollback batch member");
  });
});
