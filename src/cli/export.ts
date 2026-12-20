import { parseArgs } from "node:util";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { openDatabase } from "../store/db.js";
import { resolveDataDir } from "./common.js";
import { planExport, type ExportWarning } from "../mirror/markdown.js";

/** How `ctxd export` asks the owner to confirm; replaced in tests. */
export interface ExportPrompt {
  /** True when a person can answer: stdin and stdout are both terminals. */
  interactive: boolean;
  /** Asks `question` and resolves true only for a yes. */
  confirm(question: string): Promise<boolean>;
}

const terminalPrompt: ExportPrompt = {
  interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  async confirm(question) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return /^y(es)?$/i.test((await rl.question(question)).trim()); }
    finally { rl.close(); }
  },
};

/** Refs listed per category before the rest are counted. */
const LISTED_REFS = 20;

function printWarnings(warnings: ExportWarning[]): void {
  console.log("ctxd export: review these warnings before sharing the export:");
  for (const { category, refs } of warnings) {
    console.log(`  ${category}: ${refs.length} ${refs.length === 1 ? "entry" : "entries"}`);
    for (const ref of refs.slice(0, LISTED_REFS)) console.log(`    ${ref}`);
    if (refs.length > LISTED_REFS) console.log(`    and ${refs.length - LISTED_REFS} more`);
  }
}

/**
 * `ctxd export --markdown --output <dir> [--scope <name>] [--yes]` (Spec 12.1, TS-9). A preflight
 * prints warnings by category first; with any warning, nothing is written until the owner confirms
 * at the prompt or passes `--yes`. A run that cannot prompt (not a terminal) without `--yes` refuses
 * and writes nothing. A clean export writes at once. Only the entries checked are written, each
 * redacted in place through the 6.1 pipeline (`renderExport`).
 */
export async function run(argv: string[], prompt: ExportPrompt = terminalPrompt): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { markdown: { type: "boolean" }, output: { type: "string" }, scope: { type: "string" }, yes: { type: "boolean" }, "data-dir": { type: "string" }, config: { type: "string" } }, strict: true });
  if (!values.markdown || !values.output) { console.error("Usage: ctxd export --markdown --output <dir> [--scope <name>] [--yes]"); return 1; }
  const db = openDatabase(join(resolveDataDir({ dataDir: values["data-dir"], configPath: values.config }), "ctxd.db"));
  try {
    const plan = planExport(db, values.scope);
    const { warnings } = plan;
    if (warnings.length > 0) {
      printWarnings(warnings);
      if (!values.yes) {
        if (!prompt.interactive) {
          console.error("ctxd export: warnings require --yes after review; nothing was written.");
          return 1;
        }
        if (!(await prompt.confirm(`Write the export to ${values.output} anyway? [y/N] `))) {
          console.error("ctxd export: not confirmed; nothing was written.");
          return 1;
        }
      }
    }
    const result = plan.write(values.output);
    console.log(`ctxd export: ${result.written} Markdown file(s) written to ${values.output}.`);
    return 0;
  } finally { db.close(); }
}
