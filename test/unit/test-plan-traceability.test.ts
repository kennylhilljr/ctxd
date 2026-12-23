import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Mechanical check of the test plan (AGENTS.md: "the test plan maps every ID to its tests"; issue 77).
 * Every acceptance criterion in the latest component PRDs has exactly one row, the reported counts
 * match the rows, and every test link points at a test whose title it quotes.
 */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const plan = read(mappedTestPlan());
// Rows in the per-component sections; the "Gaps to close first" table above them repeats some IDs.
const sections = plan.slice(plan.indexOf("\n## BS:"));
const rows = [...sections.matchAll(/^\| ([A-Z]+-AC-\d+) \| ([A-Za-z ]+?) \|/gm)].map((m) => ({ id: m[1]!, status: m[2]! }));

/** The test plan the doc map lists in its L4 Test plan row (issue 102: the plan is versioned like any L4 doc). */
function mappedTestPlan(): string {
  const readme = read("docs/README.md");
  const row = readme.split("\n").filter((line) => line.startsWith("| L4 Test plan |"));
  if (row.length !== 1) throw new Error(`docs/README.md needs exactly one "L4 Test plan" row, found ${row.length}`);
  const links = [...row[0]!.matchAll(/\]\((test\/test-plan-v\d+\.md)\)/g)];
  if (links.length !== 1) throw new Error(`the L4 Test plan row needs exactly one test plan link, found ${links.length}`);
  return `docs/${links[0]![1]}`;
}

function latestComponentPrds(): string[] {
  const readme = read("docs/README.md");
  const table = readme.slice(readme.indexOf("## Components"), readme.indexOf("## Conventions"));
  return [...table.matchAll(/\]\((prd\/components\/PRD-[\w-]+-v\d+\.md)\)/g)].map((m) => `docs/${m[1]}`);
}

describe("test plan traceability", () => {
  it("maps every acceptance criterion of the latest component PRDs exactly once, and nothing else", () => {
    const ids = rows.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    const defined = new Set<string>();
    for (const prd of latestComponentPrds()) {
      for (const m of read(prd).matchAll(/^\| ([A-Z]+-AC-\d+) \|/gm)) defined.add(m[1]!);
    }
    expect(defined.size).toBeGreaterThan(0);
    expect([...ids].sort()).toEqual([...defined].sort());
  });

  it("reports counts that match the rows", () => {
    const count = (status: string) => rows.filter((r) => r.status === status).length;
    const expected = `Counts: **${rows.length} criteria**; Covered: ${count("Covered")}, Diverges: ${count("Diverges")}, Gap: ${count("Gap")}, Partial: ${count("Partial")}.`;
    expect(plan).toContain(expected);
  });

  it("links every test reference to a test or describe declaration with the quoted title", () => {
    const links = [...plan.matchAll(/\[`[\w.-]+\.test\.ts:(\d+)`\]\(\.\.\/\.\.\/(test\/[\w/.-]+)#L(\d+)\) ([^<|]+)/g)];
    expect(links.length).toBeGreaterThan(0);
    const stale: string[] = [];
    for (const [, line, path, anchor, title] of links) {
      if (line !== anchor || !existsSync(join(root, path!))) {
        stale.push(`${path}:${line}`);
        continue;
      }
      const source = read(path!).split("\n")[Number(line) - 1] ?? "";
      const quoted = title!.replaceAll("`", "").trim().slice(0, 40);
      if (!/\b(it|test|describe)(\.\w+)?\(/.test(source) || !source.includes(quoted)) stale.push(`${path}:${line} ${quoted}`);
    }
    expect(stale).toEqual([]);
  });

  it("links every file-only test reference to a file that declares a test with the quoted title", () => {
    const links = [...plan.matchAll(/\[`[\w.-]+\.test\.tsx?`\]\(\.\.\/\.\.\/(test\/[\w/.-]+)\) ([^<|]+)/g)];
    const stale: string[] = [];
    for (const [, path, title] of links) {
      if (!existsSync(join(root, path!))) {
        stale.push(path!);
        continue;
      }
      const quoted = title!.replaceAll("`", "").trim().slice(0, 40);
      const declared = read(path!).split("\n").some((l) => /\b(it|test|describe)(\.\w+)?\(/.test(l) && l.includes(quoted));
      if (!declared) stale.push(`${path} ${quoted}`);
    }
    expect(stale).toEqual([]);
  });

  it("cites each security hardening criterion from issue 77 in at least one test", () => {
    const tests = ["sealed-key-transfer-http", "sync-peer-binding", "sync-acl", "mirror"].map((f) => read(`test/unit/${f}.test.ts`)).join("\n");
    const ids = [
      ...[14, 15, 16, 17, 18].map((n) => `PA-AC-${n}`),
      ...[7, 8, 9, 10, 11].map((n) => `RP-AC-${n}`),
      ...[6, 7, 8, 9, 10, 11].map((n) => `FS-AC-${n}`),
    ];
    expect(ids.filter((id) => !new RegExp(`\\b${id}\\b`).test(tests))).toEqual([]);
  });

  it("cites each peer security criterion from issue 110 in at least one test", () => {
    const tests = ["test/unit/peer-token.test.ts", "test/unit/peer-binding-default.test.ts", "test/unit/sync-unbound-peer.test.ts"].map((f) => read(f)).join("\n");
    const ids = [13, 14, 15, 16, 17, 18, 19, 20, 21].map((n) => `RP-AC-${n}`);
    expect(ids.filter((id) => !new RegExp(`\\b${id}\\b`).test(tests))).toEqual([]);
  });

  it("cites PA-AC-1 in both rejection-recording test files (issue 235)", () => {
    for (const f of ["test/unit/access-rejections.test.ts", "test/unit/mcp-access-rejections.test.ts"]) expect(read(f), f).toMatch(/\bPA-AC-1\b/);
  });

  it("marks RP-AC-6 Covered under its Replication v10 wording, and no longer lists it as a gap (#283)", () => {
    expect(rows.find((r) => r.id === "RP-AC-6")?.status).toBe("Covered");
    const gaps = plan.slice(plan.indexOf("## Gaps to close first"), plan.indexOf("\n## BS:"));
    expect(gaps).not.toMatch(/^\| RP-AC-6 \|/m);
  });

  it("marks MI-AC-8 Covered, since the inbox excludes a sealed pool's scope (#234)", () => {
    expect(rows.find((r) => r.id === "MI-AC-8")?.status).toBe("Covered");
  });

  it("marks MI-AC-3 Covered, since the inbox payload bound counts unknown fields (#240)", () => {
    expect(rows.find((r) => r.id === "MI-AC-3")?.status).toBe("Covered");
  });

  it("marks FF-AC-4 Covered by the byte-identical tools/list test, and no longer lists it as a gap (#169)", () => {
    expect(rows.find((r) => r.id === "FF-AC-4")?.status).toBe("Covered");
    const row = sections.split("\n").find((l) => l.startsWith("| FF-AC-4 |")) ?? "";
    expect(row).toMatch(/\(\.\.\/\.\.\/test\/unit\/tool-footprint\.test\.ts#L\d+\)/);
    expect(row).toContain("FF-AC-4: serves a byte-identical tools/list payload");
    const gaps = plan.slice(plan.indexOf("## Gaps to close first"), plan.indexOf("\n## BS:"));
    expect(gaps).not.toMatch(/^\| FF-AC-4 \|/m);
  });

  it("cites an empty _me test under FS-AC-1 (#264)", () => {
    expect(rows.find((r) => r.id === "FS-AC-1")?.status).toBe("Covered");
    const line = sections.split("\n").find((l) => l.startsWith("| FS-AC-1 |"));
    expect(line).toContain("on an empty _me lists the five canonical folders");
  });

  it("cites the sealed-store claim pre-check test under PA-AC-1 (#272)", () => {
    const line = sections.split("\n").find((l) => l.startsWith("| PA-AC-1 |"));
    expect(line).toMatch(/\(\.\.\/\.\.\/test\/unit\/mcp-claim-precheck\.test\.ts#L\d+\)/);
    expect(read("test/unit/mcp-claim-precheck.test.ts")).toMatch(/\bPA-AC-1\b/);
  });

  it("cites the sealed get rejection tests under PA-AC-1 and PA-AC-7 (#273)", () => {
    const row = (id: string) => sections.split("\n").find((l) => l.startsWith(`| ${id} |`)) ?? "";
    expect(row("PA-AC-1")).toContain("records one pool rejection for a bare ID");
    expect(row("PA-AC-7")).toContain("records one pool rejection for a bare ID");
    expect(read("test/unit/sealed-get-rejections.test.ts")).toMatch(/\bPA-AC-7\b/);
  });

  it("records the CH-3 decision: an edit does not restore status, unflag is required, review actions tracked in #294 (#284)", () => {
    const row = sections.split("\n").find((l) => l.startsWith("| CH-AC-1 |")) ?? "";
    expect(row).toContain("CH-3 is Covered");
    expect(row).not.toContain("CH-3 is Partial");
    expect(row).toContain("does not restore `status_before`");
    expect(row).toContain("ctxd flag <ref> --unflag");
    expect(row).toMatch(/\(\.\.\/\.\.\/test\/unit\/review\.test\.ts#L\d+\) keeps an entry whose flags an edit closed/);
    expect(row).toContain("https://github.com/kennylhilljr/ctxd/issues/294");
  });

  it("records the CH-3 review actions: review runs unflag, edit, supersede and archive on flagged entries (#294)", () => {
    const row = sections.split("\n").find((l) => l.startsWith("| CH-AC-1 |")) ?? "";
    for (const action of ["ctxd review --unflag <ref>", "`--edit <ref>`", "`--supersede <ref> --title <text>`", "`--archive <ref> --yes`"]) expect(row).toContain(action);
    expect(row).not.toContain("does not run them");
    expect(row).toMatch(/\(\.\.\/\.\.\/test\/unit\/review-actions\.test\.ts#L\d+\) edit updates the body/);
    expect(row).toMatch(/\(\.\.\/\.\.\/test\/unit\/review-cli-actions\.test\.ts#L\d+\) --edit with --body/);
  });
});
