/**
 * `ctxd review` (SPEC v6 section 13): the review queue, approvals and review-rule management.
 *
 *   ctxd review                                             print the full report
 *   ctxd review --approve <ref>                              approve a proposed/conflicted entry
 *   ctxd review --approve <ref> --remember [--confirmed-by-user]   approve a proposed entry and auto-accept its like
 *   ctxd review --reject <ref>                               archive a proposed entry
 *   ctxd review --edit <ref> [--title t] [--body x | --body-file p]   edit a proposed entry, then approve it
 *   ctxd review --unflag <ref>                               unflag a flagged entry, restoring its status
 *   ctxd review --edit <ref> [--title t] [--body x | --body-file p]   edit a flagged entry, then unflag it
 *   ctxd review --supersede <ref> --title t (--body x | --body-file p) supersede a flagged entry
 *   ctxd review --archive <ref> --yes                        archive a flagged entry
 *   ctxd review --rules --scope <s>                          list a scope's review rules
 *   ctxd review --add-rule --scope <s> --kind <k> [--client <c>] [--confirmed-by-user]
 *   ctxd review --remove-rule --scope <s> --index <n>
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { join } from "node:path";
import { resolveConfigPath, resolveDataDir, resolveHumanWriteContext } from "./common.js";
import { openDatabase } from "../store/db.js";
import { buildReviewReport, addRule, listRules, removeRule, resolveEntry, type ContentVersion, type ReviewReport } from "../store/review.js";
import { reviewApproveAndRemember, reviewArchive, reviewEdit, reviewReject, reviewSupersede, reviewUnflag } from "../store/review-actions.js";
import { CtxdError } from "../core/errors.js";
import { isFlagOn } from "../config/flags.js";
import { scheduleSkillSync } from "../skills/sync.js";
import { formatRequest } from "./hold.js";
import { stripInvisible } from "../security/redact.js";

/** How to resolve a flag (CH-3, #294): review runs unflag, edit, supersede and archive itself (human only); purge stays its own command. */
export const FLAG_ACTIONS = [
  "unflag: ctxd review --unflag <ref>",
  "edit: ctxd review --edit <ref> [--title <text>] [--body <text> | --body-file <path>] (updates the entry, then unflags it to restore its status; decisions, journal, handoff and pointer entries are immutable)",
  "supersede: ctxd review --supersede <ref> --title <text> (--body <text> | --body-file <path>) (writes a new entry of the same kind that supersedes it)",
  "archive: ctxd review --archive <ref> --yes",
  "purge: ctxd purge <ref> --reason <text> (previews; add --yes to erase)",
];

/** Agent-written text on one line: line breaks become spaces and the shared sanitizer drops control, zero-width and bidi characters, so the text cannot forge review lines or reach the terminal. */
function oneLine(text: string): string {
  return stripInvisible(text.replace(/[\t\n\r\u0085\u2028\u2029]+/g, " "));
}

/** The most characters of one field of an auto-resolved version that review prints (TS-5). */
export const VERSION_FIELD_CHARS = 2000;

function clip(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= VERSION_FIELD_CHARS) return text;
  return `${chars.slice(0, VERSION_FIELD_CHARS).join("")} [${chars.length - VERSION_FIELD_CHARS} more characters left out]`;
}

/** Title and body always; summary and tags only when the two sides differ. Body lines keep their breaks behind a `|`, so they cannot pass for review lines. */
function printVersion(label: string, v: ContentVersion, other: ContentVersion | null): void {
  console.log(`    ${label}:`);
  console.log(`      title: ${oneLine(clip(v.title))}`);
  if (v.summary !== other?.summary) console.log(`      summary: ${oneLine(clip(v.summary))}`);
  const tags = v.tags.join(", ");
  if (tags !== other?.tags.join(", ")) console.log(`      tags: ${oneLine(clip(tags))}`);
  console.log("      body:");
  for (const line of clip(v.body).split(/\r\n|[\n\r\u0085\u2028\u2029]/)) console.log(`        | ${oneLine(line)}`);
}

function printLeftOut(count: number, what: string): void {
  if (count > 0) console.log(`  ${count} more ${what} left out`);
}

export function printReport(report: ReviewReport): void {
  const counts = [
    `${report.proposed.length} proposed`,
    `${report.conflicted.length} conflicted`,
    `${report.auto_resolved.length + report.auto_resolved_omitted} auto-resolved`,
    `${report.name_clashes.length} name clash(es)`,
    `${report.drift.length} drift notice(s)`,
    `${report.takeovers.length} takeover(s)`,
    `${report.mirror_conflicts.length} mirror conflict(s)`,
    `${report.archive_requests.length} archive request(s)`,
    `${report.access_requests.length} access request(s)`,
    `${report.flagged.length} flagged`,
    `${report.quarantine_batches.length + report.quarantine_batches_omitted} quarantine batch(es)`,
    `${report.holding_scopes.length + report.holding_scopes_omitted} holding scope(s)`,
  ].join(", ");
  console.log(`ctxd review: ${counts}`);

  if (report.proposed.length) {
    console.log("\nProposed:");
    for (const i of report.proposed) console.log(`  ${i.ref}  [${i.kind}] ${i.title} (${i.created_by})`);
  }
  if (report.conflicted.length) {
    console.log("\nConflicted:");
    for (const i of report.conflicted) console.log(`  ${i.ref}  [${i.kind}] ${i.title} (${i.created_by})`);
  }
  if (report.auto_resolved.length) {
    console.log("\nAuto-resolved:");
    for (const i of report.auto_resolved) {
      console.log(`  ${i.ref} (${i.at})`);
      if (i.part === "status") {
        console.log(`    winning status: ${i.won ?? "unavailable"}; losing status: ${i.lost ?? "unavailable"}`);
        if (i.current !== i.won) console.log(`    current status: ${i.current}`);
        continue;
      }
      if (i.won) printVersion("winning version", i.won, i.lost);
      else console.log("    winning version: unavailable");
      if (i.lost) printVersion("losing version", i.lost, i.won);
      else console.log("    losing version: unavailable");
      if (JSON.stringify(i.current) !== JSON.stringify(i.won)) printVersion("current version", i.current, i.won);
    }
    printLeftOut(report.auto_resolved_omitted, "auto-resolved");
  }
  if (report.name_clashes.length) {
    console.log("\nName clashes:");
    for (const c of report.name_clashes) console.log(`  ${c.scope}/${c.kind}/"${c.name}": ${c.refs.join(", ")}`);
  }
  if (report.drift.length) {
    console.log("\nDrift:");
    for (const d of report.drift) console.log(`  ${d.ref} (${d.holder}): ${d.drift.join(", ")}`);
  }
  if (report.takeovers.length) {
    console.log("\nTakeovers:");
    for (const t of report.takeovers) console.log(`  ${t.ref}: ${t.holder} took over from ${t.taken_over_from}`);
  }
  if (report.rejections.length) {
    console.log("\nRejections (last 7 days):");
    for (const r of report.rejections) console.log(`  ${r.client}: ${r.count} ${r.code}${r.scope ? ` on ${r.scope}` : ""}`);
  }
  if (report.quarantine_batches.length) {
    console.log("\nQuarantine batches:");
    for (const b of report.quarantine_batches) {
      console.log(`  ${b.batch_id}: ${b.entries} entry(ies)`);
      console.log(`    release: ctxd batch release ${b.batch_id}`);
      console.log(`    revert:  ctxd batch revert ${b.batch_id}`);
    }
    printLeftOut(report.quarantine_batches_omitted, "quarantine batch(es)");
  }
  if (report.holding_scopes.length) {
    console.log("\nHolding scopes (ctxd hold promote <ref> --to <scope> | ctxd hold discard <ref>):");
    for (const h of report.holding_scopes) {
      console.log(`  ${oneLine(h.scope)} (owner ${oneLine(h.client)}): ${h.waiting.length + h.omitted} waiting`);
      for (const w of h.waiting) console.log(`    ${w.ref}  [${w.kind}] ${oneLine(clip(w.title))}`);
      if (h.omitted > 0) console.log(`    ${h.omitted} more waiting left out`);
    }
    printLeftOut(report.holding_scopes_omitted, "holding scope(s)");
  }
  if (report.access_requests.length) {
    console.log("\nAccess requests (ctxd hold decide <request> allow|grant|pool|deny):");
    for (const r of report.access_requests) console.log(formatRequest(r));
  }
  if (report.flagged.length) {
    console.log("\nFlagged:");
    for (const item of report.flagged) {
      console.log(`  ${item.ref}  [${item.kind}] ${oneLine(item.title)}`);
      for (const f of item.flags) console.log(`    ${oneLine(f.problem)}: ${oneLine(f.reason)} (${oneLine(f.flagged_by)}, ${f.at})`);
      if (!item.flags.length) console.log("    no open flags (closed by an edit); unflag to restore its status");
    }
    console.log("  Resolve with:");
    for (const action of FLAG_ACTIONS) console.log(`    ${action}`);
  }
  if (report.mirror_conflicts.length) {
    console.log("\nMirror conflicts:");
    for (const item of report.mirror_conflicts) console.log(`  ${item.ref}  ${item.path}: ${item.reason}`);
  }
  if (report.archive_requests.length) {
    console.log("\nMirror archive requests:");
    for (const item of report.archive_requests) console.log(`  ${item.ref}  ${item.path}`);
  }
}

export async function run(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      approve: { type: "string" },
      remember: { type: "boolean" },
      reject: { type: "string" },
      unflag: { type: "string" },
      edit: { type: "string" },
      supersede: { type: "string" },
      archive: { type: "string" },
      title: { type: "string" },
      body: { type: "string" },
      "body-file": { type: "string" },
      yes: { type: "boolean" },
      rules: { type: "boolean" },
      "add-rule": { type: "boolean" },
      "remove-rule": { type: "boolean" },
      scope: { type: "string" },
      kind: { type: "string" },
      client: { type: "string" },
      "confirmed-by-user": { type: "boolean" },
      index: { type: "string" },
      "data-dir": { type: "string" },
      config: { type: "string" },
    },
    strict: true,
  });

  const actions = [values.approve, values.reject, values.unflag, values.edit, values.supersede, values.archive, values.rules, values["add-rule"], values["remove-rule"]].filter((v) => v !== undefined);
  if (actions.length > 1) {
    console.error("ctxd review: use only one of --approve, --reject, --unflag, --edit, --supersede, --archive, --rules, --add-rule, --remove-rule.");
    return 1;
  }
  if (values.remember && values.approve === undefined) {
    console.error("ctxd review: --remember goes with --approve <ref>.");
    return 1;
  }
  if (values.remember && (values.scope !== undefined || values.kind !== undefined || values.client !== undefined)) {
    console.error("ctxd review --remember: the rule takes the entry's scope, kind and author; drop --scope, --kind and --client, or use --add-rule.");
    return 1;
  }
  if (values.body !== undefined && values["body-file"] !== undefined) {
    console.error("ctxd review: use --body or --body-file, not both.");
    return 1;
  }
  if (values.supersede !== undefined && (!values.title || (values.body === undefined && values["body-file"] === undefined))) {
    console.error("ctxd review --supersede: --title and --body or --body-file are required.");
    return 1;
  }
  if (values.archive !== undefined && !values.yes) {
    console.log(`About to archive ${values.archive}. Re-run with --yes to confirm.`);
    return 1;
  }
  let body = values.body;
  if (values["body-file"] !== undefined) {
    try {
      body = readFileSync(values["body-file"], "utf8");
    } catch (err) {
      console.error(`ctxd review: cannot read --body-file: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    const ctx = resolveHumanWriteContext(db);
    // W5.4: an approved, edited or superseding skill schedules a sync through the detached worker, never run inline here.
    const syncIfSkill = async (kind: string): Promise<void> => {
      if (kind === "skill" && isFlagOn(ctx.flags, "skills.native_sync")) {
        await scheduleSkillSync(dataDir, resolveConfigPath({ configPath: values.config }));
      }
    };

    if (values.approve && values.remember) {
      const result = reviewApproveAndRemember(ctx, values.approve, { confirmedByUser: values["confirmed-by-user"] });
      console.log(`ctxd review: ${result.ref} -> ${result.status}`);
      console.log(`ctxd review: ${result.added ? "rule added to" : "rule already in"} ${result.scope}: ${JSON.stringify(result.rule)}`);
      await syncIfSkill(result.kind);
      return 0;
    }

    if (values.approve) {
      const result = resolveEntry(ctx, values.approve);
      console.log(`ctxd review: ${result.ref} -> ${result.status}`);
      await syncIfSkill(result.kind);
      return 0;
    }

    if (values.reject !== undefined) {
      const result = reviewReject(ctx, values.reject);
      console.log(`ctxd review: ${result.ref} rejected -> archived`);
      return 0;
    }

    if (values.unflag !== undefined) {
      const result = reviewUnflag(ctx, values.unflag);
      console.log(`ctxd review: ${result.ref} unflagged -> ${result.status} (${result.flags_closed} flag(s) closed)`);
      return 0;
    }

    if (values.edit !== undefined) {
      const result = reviewEdit(ctx, values.edit, { title: values.title, body });
      console.log(`ctxd review: ${result.ref} edited and ${result.approved ? "approved" : "unflagged"} -> ${result.status}`);
      await syncIfSkill(result.kind);
      return 0;
    }

    if (values.supersede !== undefined) {
      const result = reviewSupersede(ctx, values.supersede, { title: values.title!, body });
      console.log(`ctxd review: ${result.ref} supersedes ${result.superseded}`);
      await syncIfSkill(result.kind);
      return 0;
    }

    if (values.archive !== undefined) {
      const result = reviewArchive(ctx, values.archive);
      console.log(`ctxd review: ${result.ref} -> archived`);
      return 0;
    }

    if (values.rules) {
      if (!values.scope) {
        console.error("ctxd review --rules: --scope is required.");
        return 1;
      }
      const rules = listRules(db, values.scope);
      if (!rules.length) console.log(`ctxd review: no rules for ${values.scope}.`);
      else rules.forEach((r, i) => console.log(`  [${i}] ${JSON.stringify(r)}`));
      return 0;
    }

    if (values["add-rule"]) {
      if (!values.scope || !values.kind) {
        console.error("ctxd review --add-rule: --scope and --kind are required.");
        return 1;
      }
      const rules = addRule(ctx, values.scope, {
        kind: values.kind,
        client: values.client,
        confirmed_by_user: values["confirmed-by-user"] ? true : undefined,
        action: "auto-accept",
      });
      console.log(`ctxd review: rule added; ${values.scope} now has ${rules.length} rule(s).`);
      return 0;
    }

    if (values["remove-rule"]) {
      if (!values.scope || values.index === undefined) {
        console.error("ctxd review --remove-rule: --scope and --index are required.");
        return 1;
      }
      const rules = removeRule(ctx, values.scope, Number(values.index));
      console.log(`ctxd review: rule removed; ${values.scope} now has ${rules.length} rule(s).`);
      return 0;
    }

    printReport(buildReviewReport(db));
    return 0;
  } catch (err) {
    console.error(`ctxd review: ${err instanceof CtxdError ? err.message : String(err)}`);
    return 1;
  } finally {
    db.close();
  }
}
