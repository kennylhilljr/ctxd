import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** #204: the purge placeholder slug rule lives in LLD context hygiene v4 7.6.6, and the map and the latest Spec route to it. */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("LLD context hygiene v4 documents the purge placeholder slug (#204)", () => {
  it("states the placeholder, supersedes v1 and uses no dashes as punctuation", () => {
    const lld = read("docs/lld/LLD-context-hygiene-v4.md");
    expect(lld).toContain("purged-<entry_id lowercased>");
    expect(lld).toContain("| **Supersedes** |");
    expect(lld).not.toMatch(/—|–| -- /);
  });

  it("is the version the map and the latest Spec link", () => {
    expect(read("docs/README.md")).toContain("lld/LLD-context-hygiene-v8.md");
    expect(read("docs/spec/SPEC-v12.md")).not.toMatch(/LLD-context-hygiene-v[123]\.md/);
  });
});
