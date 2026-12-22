import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** #252: the post-purge scrub is step 6 of LLD context hygiene v3 7.6.6, and the CHANGELOG records it. */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("LLD context hygiene v3 documents the post-purge scrub (#252)", () => {
  it("states step 6, drops the old residual and uses no dashes as punctuation", () => {
    const lld = read("docs/lld/LLD-context-hygiene-v3.md");
    expect(lld).toContain("**Scrub the live file.**");
    expect(lld).toContain("secure_delete");
    expect(lld).toContain("wal_checkpoint(TRUNCATE)");
    expect(lld).not.toContain("Residual, out of scope here");
    expect(lld).not.toMatch(/—|–| -- /);
  });

  it("is in the CHANGELOG", () => {
    expect(read("CHANGELOG.md")).toContain("purge scrubs the live database file");
  });
});
