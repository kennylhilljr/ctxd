/**
 * `ctxd tidy` (SPEC v8 7.6.7): interactive cleanup suggestions, applied only once confirmed.
 *
 *   ctxd tidy [--scope <s>]            in a terminal, ask about each finding: accept, skip (the
 *                                      default) or quit; otherwise list every finding, numbered
 *   ctxd tidy --apply <n> [--scope <s>]  apply finding #n from that same listing
 *
 * Findings are recomputed fresh on every call, not stored; `--apply <n>` must use the same
 * `--scope` (or lack of one) as the listing it is numbered against, same as `ctxd review
 * --remove-rule --index <n>` already works against its own listing.
 */
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { join } from "node:path";
import { resolveDataDir, resolveHumanWriteContext } from "./common.js";
import { openDatabase } from "../store/db.js";
import { findTidyCandidates, applyTidyFinding, applyTidyFindingIfUnchanged, recheckTidyFinding, type TidyFinding } from "../store/tidy.js";
import { CtxdError } from "../core/errors.js";

function resolveScopeId(db: import("better-sqlite3").Database, scopeName: string | undefined): string | undefined {
  if (!scopeName) return undefined;
  const row = db.prepare("SELECT scope_id FROM scopes WHERE name = ?").get(scopeName) as { scope_id: string } | undefined;
  if (!row) throw new CtxdError("VALIDATION", `Unknown scope "${scopeName}"`, {}, "scope");
  return row.scope_id;
}

export interface TidyPrompt {
  /** True when standard input is a terminal, so a person can answer. */
  interactive: boolean;
  /** Asks `question` and resolves with the typed answer. */
  ask(question: string): Promise<string>;
}

const terminalPrompt: TidyPrompt = {
  interactive: Boolean(process.stdin.isTTY),
  async ask(question) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    // Ctrl-C and Ctrl-D quit; without this the question would never settle.
    const closed = new AbortController();
    rl.once("close", () => closed.abort());
    rl.once("SIGINT", () => rl.close());
    try {
      return await rl.question(question, { signal: closed.signal });
    } catch (err) {
      if (closed.signal.aborted) return "quit";
      throw err;
    } finally {
      rl.close();
    }
  },
};

function describeFinding(f: TidyFinding): string {
  const target = f.kind === "duplicate" ? `${f.ref} / ${f.other}` : f.ref;
  return `${f.kind}: ${target} -- ${f.reason}`;
}

/** Asks about each finding in turn and applies only the accepted ones. Returns the exit code. */
async function askEach(db: import("better-sqlite3").Database, findings: TidyFinding[], prompt: TidyPrompt): Promise<number> {
  const ctx = resolveHumanWriteContext(db);
  let code = 0;
  for (const finding of findings) {
    // An earlier answer, or another process, may have settled this one since the list was made.
    const shown = recheckTidyFinding(db, finding);
    if (!shown) continue;
    console.log(describeFinding(shown.finding));
    const answer = (await prompt.ask("[a]ccept, [s]kip, [q]uit (default: skip): ")).trim().toLowerCase();
    if (answer === "q" || answer === "quit") break;
    if (answer !== "a" && answer !== "accept") continue;
    try {
      const result = applyTidyFindingIfUnchanged(ctx, shown.finding, shown.state);
      console.log(result ? `ctxd tidy: ${result.ref} -> ${result.action}` : `ctxd tidy: ${shown.finding.ref} changed while you were deciding; nothing applied.`);
    } catch (err) {
      if (!(err instanceof CtxdError)) throw err;
      console.error(`ctxd tidy: ${err.message}`);
      code = 1;
    }
  }
  return code;
}

function printFindings(findings: TidyFinding[]): void {
  if (findings.length === 0) {
    console.log("ctxd tidy: nothing to suggest.");
    return;
  }
  console.log(`ctxd tidy: ${findings.length} finding(s)`);
  findings.forEach((f, i) => console.log(`  [${i}] ${describeFinding(f)}`));
  console.log("\nApply one with: ctxd tidy --apply <n>");
}

export async function run(argv: string[], prompt: TidyPrompt = terminalPrompt): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { apply: { type: "string" }, scope: { type: "string" }, "data-dir": { type: "string" }, config: { type: "string" } },
    strict: true,
  });
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    const scopeId = resolveScopeId(db, values.scope);
    const findings = findTidyCandidates(db, scopeId);

    if (values.apply === undefined) {
      if (prompt.interactive && findings.length > 0) return await askEach(db, findings, prompt);
      printFindings(findings);
      return 0;
    }

    const index = Number(values.apply);
    const finding = findings[index];
    if (!Number.isInteger(index) || !finding) {
      console.error(`ctxd tidy: no finding at index ${values.apply}. Run ctxd tidy (with the same --scope, if any) to see current indices.`);
      return 1;
    }
    const result = applyTidyFinding(resolveHumanWriteContext(db), finding);
    console.log(`ctxd tidy: ${result.ref} -> ${result.action}`);
    return 0;
  } catch (err) {
    console.error(`ctxd tidy: ${err instanceof CtxdError ? err.message : String(err)}`);
    return 1;
  } finally {
    db.close();
  }
}
