import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Hooks PRD v7 corrected v6's Codex claims to match Spec v11 section 16, items 1, 2 and 9 (issue 269):
 * R3 comes from SessionStart `compact` on both clients, ctxd installs no PostCompact hook, and only
 * Codex SessionEnd is clamped to 3 seconds. Later versions keep these facts, so this checks whichever
 * hooks PRD the documentation map lists. A documentation consistency check, not runtime coverage.
 */

const docs = join(import.meta.dirname, "..", "..", "docs");
const read = (path: string) => readFileSync(join(docs, path), "utf8");
const readme = read("README.md");
const map = readme.slice(0, readme.indexOf("## Conventions"));
const prdPath = /\| Hooks and agent lifecycle \| \[v\d+\]\((prd\/components\/PRD-hooks-v(\d+)\.md)\)/.exec(map)!;
const prd = read(prdPath[1]!);
const version = Number(prdPath[2]);
const specPath = /\[Spec v\d+\]\((spec\/SPEC-v\d+\.md)\)/.exec(map)![1]!;
const lldPath = /\[Hooks v\d+\]\((lld\/LLD-hooks-v\d+\.md)\)/.exec(map)![1]!;

function section(heading: string): string {
  const start = prd.indexOf(`\n## ${heading}`);
  expect(start, heading).toBeGreaterThan(-1);
  const end = prd.indexOf("\n## ", start + 1);
  return prd.slice(start, end === -1 ? undefined : end);
}

const row = (text: string, id: string) => text.split("\n").find((l) => l.startsWith(`| ${id} |`)) ?? "";

describe("Hooks PRD v7 and later (issue 269; Spec v11 section 16 items 1, 2 and 9)", () => {
  it("is the latest hooks PRD on disk, at least v7", () => {
    expect(version).toBeGreaterThanOrEqual(7);
    expect(existsSync(join(docs, `prd/components/PRD-hooks-v${version + 1}.md`))).toBe(false);
  });

  it("R3 comes from SessionStart compact on both clients, never PostCompact", () => {
    const r3 = row(section("4. Read moments"), "R3");
    expect(r3).toContain("`compact` (both clients)");
    expect(r3).toContain("SessionStart hook");
    expect(r3).not.toContain("PostCompact");
  });

  it("the Codex table maps PreCompact to W2 only and SessionStart to R1 to R4, with no PostCompact hook", () => {
    const s7 = section("7. Per-client behavior and adapters");
    const codex = s7.slice(s7.indexOf("**Codex CLI.**"), s7.indexOf("**Claude Desktop chats"));
    expect(codex).not.toContain("| PreCompact / PostCompact |");
    expect(row(codex, "PreCompact")).toContain("W2");
    expect(row(codex, "PreCompact")).not.toContain("R3");
    expect(row(codex, "SessionStart (`startup`, `resume`, `clear`, `compact`)")).toContain("R1 to R4");
    expect(codex).toContain("ctxd installs no PostCompact hook");
  });

  it("states Codex timeouts and async as Spec item 9 does", () => {
    const s7 = section("7. Per-client behavior and adapters");
    expect(s7).not.toContain("about 1 second by default and at most 3 seconds");
    expect(s7).not.toContain("`async` hooks are run synchronously");
    expect(s7).toContain("defaulting to 600 seconds on every event except SessionEnd");
    expect(s7).toContain("defaults to 1 second and is clamped to at most 3");
    expect(s7).toContain("honors `async` only on SessionEnd");
    expect(s7).toContain("skips an `async` hook on any other event");
    expect(s7).toContain("3-second timeout on every Codex hook");
    expect(s7).toContain("sets no `async`");
    expect(s7).toContain("detached background process");
  });

  it("marks HQ-2 resolved with a link to Spec item 2", () => {
    const hq2 = row(section("12. Open questions"), "HQ-2");
    expect(hq2).toContain("Resolved");
    expect(hq2).toContain("../../spec/SPEC-v11.md#16-open-issues");
    expect(hq2).toContain("section 16 item 2");
    expect(row(section("12. Open questions"), "HQ-1")).toContain("section 16 item 1");
  });

  it("keeps HK-1 to HK-26 and HK-AC-1 to HK-AC-8", () => {
    const reqs = section("10. Component requirements");
    for (let i = 1; i <= 26; i++) expect(row(reqs, `HK-${i}`), `HK-${i}`).not.toBe("");
    const acs = section("11. Acceptance criteria");
    for (let i = 1; i <= 8; i++) expect(row(acs, `HK-AC-${i}`), `HK-AC-${i}`).not.toBe("");
  });

  it("the header points at the map's latest Spec, hooks LLD and parent PRD", () => {
    const header = prd.slice(0, prd.indexOf("\n## "));
    expect(header).toContain(`../../${specPath}`);
    expect(header).toContain(`../../${lldPath}`);
    const parent = /\[PRD v\d+\]\((prd\/PRD-v\d+\.md)\)/.exec(map)![1]!;
    expect(header).toContain(`../${parent.replace("prd/", "")}`);
  });

  it("every sibling component PRD link points at the latest version on disk", () => {
    const siblings = [...prd.matchAll(/\]\((PRD-([\w-]+)-v(\d+)\.md)\)/g)].filter((m) => m[2] !== "hooks");
    expect(siblings.length).toBeGreaterThan(0);
    for (const [, file, name, v] of siblings) {
      expect(existsSync(join(docs, "prd/components", file!)), file).toBe(true);
      expect(existsSync(join(docs, "prd/components", `PRD-${name}-v${Number(v) + 1}.md`)), `${file} is superseded`).toBe(false);
    }
  });

  it("the parent PRD's component index and the latest Spec's traceability row link this version", () => {
    const parent = /\[PRD v\d+\]\((prd\/PRD-v\d+\.md)\)/.exec(map)![1]!;
    expect(read(parent)).toContain(`[Hooks and agent lifecycle](components/PRD-hooks-v${version}.md)`);
    expect(read(parent)).not.toContain(`components/PRD-hooks-v${version - 1}.md`);
    expect(read(specPath)).toContain(`[Hooks and agent lifecycle](../${prdPath[1]})`);
  });
});
