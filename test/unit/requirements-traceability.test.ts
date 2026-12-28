import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Mechanical check of the test plan's Requirements section: every requirement id in the current
 * PRDs has exactly one row with a valid status, and every proof links a test file that declares a
 * test with the quoted title. PRDs and plan are both found through docs/README.md. Proofs carry no
 * line numbers, so an unrelated edit to a test file cannot break the default branch.
 */

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const readme = read("docs/README.md");

/** The one document a layer row of the doc map links, for example the parent PRD or the test plan. */
function mappedLayer(layer: string, link: RegExp): string {
  const row = readme.split("\n").filter((line) => line.startsWith(`| ${layer} |`));
  if (row.length !== 1) throw new Error(`docs/README.md needs exactly one "${layer}" row, found ${row.length}`);
  const links = [...row[0]!.matchAll(link)];
  if (links.length !== 1) throw new Error(`the ${layer} row needs exactly one link, found ${links.length}`);
  return `docs/${links[0]![1]}`;
}

function componentPrds(): string[] {
  const table = readme.slice(readme.indexOf("## Components"), readme.indexOf("## Conventions"));
  return [...table.matchAll(/\]\((prd\/components\/PRD-[\w-]+-v\d+\.md)\)/g)].map((m) => `docs/${m[1]}`);
}

function idsBetween(path: string, start: RegExp, end: RegExp): string[] {
  const source = read(path);
  const from = source.search(start);
  const to = source.search(end);
  if (from < 0 || to <= from) throw new Error(`cannot find the requirements section in ${path}`);
  return [...source.slice(from, to).matchAll(/^\| ([A-Z]+-\d+) \|/gm)].map((m) => m[1]!);
}

function definedIds(): string[] {
  const parent = mappedLayer("L1 Parent PRD", /\]\((prd\/PRD-v\d+\.md)\)/g);
  return [
    ...idsBetween(parent, /^## \d+\. Functional requirements$/m, /^## \d+\. Success metrics$/m),
    ...componentPrds().flatMap((prd) => idsBetween(prd, /^## \d+\. (?:Component )?[Rr]equirements$/m, /^## \d+\. Acceptance criteria$/m)),
  ];
}

const plan = read(mappedLayer("L4 Test plan", /\]\((test\/test-plan-v\d+\.md)\)/g));
const start = plan.indexOf("\n## Requirements\n");
const section = start < 0 ? "" : plan.slice(start + 1).split("\n## ")[0]!;
const rows = [...section.matchAll(/^\| ([A-Z]+-\d+) \|([^|]*)\|([^|]*)\|([^|]*)\|$/gm)].map((m) => ({
  id: m[1]!,
  status: m[2]!.trim(),
  proof: m[3]!.trim(),
  note: m[4]!.trim(),
}));

const TEST_LINK = /^\[`([\w.-]+\.test\.tsx?)`\]\(\.\.\/\.\.\/([\w/.-]+\.test\.tsx?)\) (.+)$/;
const COMPONENT_ROWS = /^Rows ((?:[A-Z]+-\d+)(?:, [A-Z]+-\d+)*)$/;
const OWNER_ISSUE = /\/issues\/(14[89]|15[0-6])\)/;

const proofParts = (proof: string) => (proof === "" ? [] : proof.split("<br>"));

/** A test that never runs, or that is expected to fail, proves nothing. `skipIf` still runs where it can. */
const PROVES_NOTHING = /^\s*(it|test|describe)(\.\w+)*\.(skip|todo|fails)\b/;

/** Why a test link is wrong for a row with this status, or undefined when the file declares a test with exactly that title. */
function linkProblem(part: string, status: string): string | undefined {
  const m = TEST_LINK.exec(part);
  if (!m) return "not a file-only test link followed by a title";
  const [, label, path, title] = m;
  if (label !== basename(path!)) return "label and target differ";
  if (!existsSync(join(root, path!))) return "no such file";
  const declared = read(path!)
    .split("\n")
    .filter((line) => /^\s*(it|test|describe)(\.\w+)*\b.*\(/.test(line) && ['"', "'", "`"].some((q) => line.includes(`${q}${title}${q}`)));
  if (declared.length === 0) return "no test declares this title";
  if (status === "Covered" && declared.every((line) => PROVES_NOTHING.test(line))) return "a skipped, todo or expected-to-fail test proves nothing";
  return undefined;
}

describe("requirements traceability", () => {
  it("has exactly one row for every requirement id in the current PRDs, and nothing else", () => {
    const defined = definedIds();
    expect(defined.length).toBeGreaterThan(0);
    expect(rows.map((r) => r.id).sort()).toEqual([...defined].sort());
    // A row the pattern above cannot parse (a stray pipe, say) must not go unchecked.
    expect(section.split("\n").filter((l) => /^\| [A-Z]+-\d+ \|/.test(l))).toHaveLength(rows.length);
  });

  it("gives every row a valid status, and every Partial or Gap row a note", () => {
    const bad = rows.filter(
      (r) => !["Covered", "Partial", "Gap", "Owner-only"].includes(r.status) || ((r.status === "Partial" || r.status === "Gap") && r.note === ""),
    );
    expect(bad.map((r) => r.id)).toEqual([]);
  });

  it("links only to declared tests with the quoted title, without line numbers", () => {
    expect(section).not.toMatch(/\.test\.tsx?#L/);
    const stale = rows.flatMap((r) =>
      proofParts(r.proof)
        .filter((part) => !COMPONENT_ROWS.test(part))
        .map((part) => ({ id: r.id, part, problem: linkProblem(part, r.status) }))
        .filter((x) => x.problem !== undefined),
    );
    expect(stale).toEqual([]);
  });

  it("proves every Covered row with a test, or an FR with component rows that are all Covered", () => {
    const status = new Map(rows.map((r) => [r.id, r.status]));
    const unproven = rows.filter((r) => {
      const parts = proofParts(r.proof);
      const components = parts.flatMap((part) => COMPONENT_ROWS.exec(part)?.[1]!.split(", ") ?? []);
      if (components.some((id) => !status.has(id) || id.startsWith("FR-"))) return true;
      if (components.length > 0 && !r.id.startsWith("FR-")) return true;
      if (r.status !== "Covered") return false;
      return parts.length === 0 || components.some((id) => status.get(id) !== "Covered");
    });
    expect(unproven.map((r) => r.id)).toEqual([]);
  });

  it("links an owner issue (#148 to #156) from every Owner-only row", () => {
    const bad = rows.filter((r) => r.status === "Owner-only" && !OWNER_ISSUE.test(r.note));
    expect(bad.map((r) => r.id)).toEqual([]);
  });
});
