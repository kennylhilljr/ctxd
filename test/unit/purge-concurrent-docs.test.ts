import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** #356: no purge event's payload is rewritten; LLD context hygiene v8 7.6.6, the current test plan and the CHANGELOG record it. */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8"); const plan = () => `docs/${/^\| L4 Test plan \|.*\]\((test\/test-plan-v\d+\.md)\)/m.exec(read("docs/README.md"))![1]}`;

describe("the docs record that a replay of two concurrent purges keeps both purge payloads (#356)", () => {
  it("LLD context hygiene v8 states the rule in 7.6.6, uses no dashes as punctuation, and the map and Spec point at it", () => {
    const lld = read("docs/lld/LLD-context-hygiene-v8.md");
    expect(lld).toContain("Rewrite `payload` and `prev` of every stored event for that entry, except purge events, to `{\"purged\": true}`.");
    expect(lld).toContain("No purge event's payload is rewritten, neither the one being applied nor a concurrent one");
    expect(lld).toContain("[LLD: Context hygiene v7](LLD-context-hygiene-v7.md); v8");
    expect(lld).not.toMatch(/—|–| -- /);
    const map = read("docs/README.md");
    expect(map).toContain("lld/LLD-context-hygiene-v8.md");
    expect(map).not.toContain("LLD-context-hygiene-v7.md");
    expect(read("docs/spec/SPEC-v12.md")).not.toMatch(/LLD-context-hygiene-v[1-7]\.md/);
  });

  it("the current test plan maps the regression to RP-AC-5 with a correct line link, the map points at it and the CHANGELOG records the fix", () => {
    const row = read(plan()).split("\n").find((line) => line.startsWith("| RP-AC-5 |"))!;
    const testLines = read("test/unit/purge-rebuild-convergence.test.ts").split("\n");
    const links = [...row.matchAll(/purge-rebuild-convergence\.test\.ts#L(\d+)\) ([^<|]+)/g)];
    expect(links).toHaveLength(4);
    for (const [, line, title] of links) expect(testLines[Number(line) - 1]).toContain(title!.trim());
    expect(row).toContain("rebuilding twice after two concurrent purges");
    expect(Number(/v(\d+)\.md$/.exec(plan())![1])).toBeGreaterThanOrEqual(67);
    expect(read("CHANGELOG.md")).toContain("a second rebuild after two concurrent purges keeps the later purge");
  });
});
