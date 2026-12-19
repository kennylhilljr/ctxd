import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** The key helper build guide records the store action and the doc map points at its latest version (issue 143). */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("key helper build doc (issue 143)", () => {
  it("v2 supersedes v1 and documents store on stdin and the rekey staging id", () => {
    const doc = read("docs/build/ctxd-keyhelper-build-v2.md");
    expect(doc.split("\n").some((line) => line.startsWith("| **Supersedes** |") && line.includes("](ctxd-keyhelper-build-v1.md)"))).toBe(true);
    expect(doc).toContain("store pool-scratch-test");
    expect(doc).toContain("stdin");
    expect(doc).toContain("rekey-pending");
    expect(doc).not.toMatch(/[–—]/);
    expect(doc).not.toContain(" -- ");
  });

  it("the doc map links v2 and not v1", () => {
    const readme = read("docs/README.md");
    const map = readme.slice(0, readme.indexOf("## Conventions"));
    expect(map).toContain("](build/ctxd-keyhelper-build-v2.md)");
    expect(map).not.toContain("ctxd-keyhelper-build-v1.md");
  });
});
