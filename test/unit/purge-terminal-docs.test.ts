import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** #355: flag and status writes on a purged entry are rejected as not found; LLD context hygiene v6 7.6.1 and 7.6.6, the current test plan and the CHANGELOG record it. */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8"); const plan = () => `docs/${/^\| L4 Test plan \|.*\]\((test\/test-plan-v\d+\.md)\)/m.exec(read("docs/README.md"))![1]}`;

describe("the docs record that a purge is terminal for flag and status writes (#355)", () => {
  it("LLD context hygiene v6 states the rule in 7.6.1 and 7.6.6, uses no dashes as punctuation, and the map and Spec point at it", () => {
    const lld = read("docs/lld/LLD-context-hygiene-v6.md");
    expect(lld).toContain("A purged entry cannot be flagged: the flag is rejected as not found (7.6.6).");
    expect(lld).toContain("A flag, and any status change (archive, restore, a tidy action or a status edit in the Markdown mirror), on a purged entry is rejected as not found the same way, and a new entry that names a purged entry in `supersedes` is rejected as a target not found (#355)");
    expect(lld).toContain("[LLD: Context hygiene v5](LLD-context-hygiene-v5.md); v6");
    expect(lld).not.toMatch(/—|–| -- /);
    const map = read("docs/README.md");
    expect(map).toContain("lld/LLD-context-hygiene-v8.md");
    expect(map).not.toContain("LLD-context-hygiene-v5.md");
    expect(read("docs/spec/SPEC-v12.md")).not.toMatch(/LLD-context-hygiene-v[1-7]\.md/);
  });

  it("the current test plan maps the regressions to RP-AC-5 with correct line links, the map points at it and the CHANGELOG records the fix", () => {
    const row = read(plan()).split("\n").find((line) => line.startsWith("| RP-AC-5 |"))!;
    const testLines = read("test/unit/purge-terminal-writes.test.ts").split("\n");
    const links = [...row.matchAll(/purge-terminal-writes\.test\.ts#L(\d+)\) ([^<|]+)/g)];
    expect(links).toHaveLength(5);
    for (const [, line, title] of links) expect(testLines[Number(line) - 1]).toContain(title!.trim());
    expect(Number(/v(\d+)\.md$/.exec(plan())![1])).toBeGreaterThanOrEqual(67);
    expect(read("CHANGELOG.md")).toContain("flag and status writes on a purged entry are rejected");
  });
});
