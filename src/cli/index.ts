#!/usr/bin/env node
/**
 * ctxd command-line entry point (SPEC v6 section 13).
 * Scaffold: commands route to their modules as milestones land.
 */
import { run as runHookCommand } from "./hook.js";
import "../hooks/handlers.js"; // registers HOOK_HANDLERS entries (path guard, and later M2 slices) before any hook dispatches
import { run as runInitCommand } from "./init.js";
import { run as runRebuildCommand } from "./rebuild.js";
import { run as runClientCommand } from "./client.js";
import { run as runClaimsCommand } from "./claims.js";
import { run as runScopeCommand } from "./scope.js";
import { run as runPoolCommand } from "./pool.js";
import { run as runGrantCommand } from "./grant.js";
import { run as runHoldCommand } from "./hold.js";
import { run as runAccessCommand } from "./access.js";
import { run as runPersonaCommand } from "./persona.js";
import { run as runServerCommand } from "./server.js";
import { run as runMcpCommand } from "./mcp.js";
import { run as runFlagCommand } from "./flag.js";
import { run as runPurgeCommand } from "./purge.js";
import { run as runQuarantineCommand } from "./quarantine.js";
import { run as runBatchCommand } from "./batch.js";
import { run as runBriefCommand } from "./brief.js";
import { run as runHistoryCommand } from "./history.js";
import { run as runShowCommand } from "./show.js";
import { run as runStatsCommand } from "./stats.js";
import { run as runLsCommand } from "./ls.js";
import { run as runTreeCommand } from "./tree.js";
import { run as runReadCommand } from "./read.js";
import { run as runGrepCommand } from "./grep.js";
import { run as runReviewCommand } from "./review.js";
import { run as runRememberCommand } from "./remember.js";
import { run as runLogCommand } from "./log.js";
import { run as runJournalCommand } from "./journal.js";
import { run as runSignalsCommand } from "./signals.js";
import { run as runInstallHooksCommand } from "./install-hooks.js";
import { run as runFeaturesCommand } from "./features.js";
import { run as runNodeCommand } from "./node.js";
import { run as runSyncCommand } from "./sync.js";
import { run as runServiceCommand } from "./service.js";
import { runBackupCommand, runRestoreCommand } from "./backup.js";
import { run as runDoctorCommand } from "./doctor.js";
import { runStatus, runStatusline } from "./status.js";
import { runSourcesCardCommand } from "./sources-card.js";
import { run as runWorkerCommand } from "./worker.js";
import { run as runTidyCommand } from "./tidy.js";
import { run as runDigestCommand } from "./digest.js";
import { run as runSkillsCommand } from "./skills.js";
import { run as runModelCommand } from "./model.js";
import { run as runExportCommand } from "./export.js";
import { run as runMirrorCommand } from "./mirror.js";
import { run as runImportCommand } from "./import.js";
import { run as runOpenCommand } from "./open.js";
import { run as runArchiveRequestCommand } from "./archive-request.js";
import { run as runInboxCommand } from "./inbox.js";
import { run as runUpgradeCommand } from "./upgrade.js";

/** Each command's parsed-args entry point, added as its milestone lands. */
const COMMAND_RUNNERS: Record<string, (argv: string[]) => number | Promise<number>> = {
  hook: runHookCommand,
  init: runInitCommand,
  rebuild: runRebuildCommand,
  client: runClientCommand,
  scope: runScopeCommand,
  pool: runPoolCommand,
  grant: runGrantCommand,
  hold: runHoldCommand,
  access: runAccessCommand,
  persona: runPersonaCommand,
  server: runServerCommand,
  mcp: runMcpCommand,
  stdio: runMcpCommand, // SPEC v8 calls the same command "ctxd stdio" in 9.6/16.3 and "ctxd mcp" in 8.4; both names stay live (src/cli/mcp.ts's own header)
  flag: runFlagCommand,
  purge: runPurgeCommand,
  quarantine: runQuarantineCommand,
  batch: runBatchCommand,
  brief: runBriefCommand,
  claims: runClaimsCommand,
  history: runHistoryCommand,
  show: runShowCommand,
  stats: runStatsCommand,
  ls: runLsCommand,
  tree: runTreeCommand,
  read: runReadCommand,
  grep: runGrepCommand,
  review: runReviewCommand,
  remember: runRememberCommand,
  log: runLogCommand,
  journal: runJournalCommand,
  signals: runSignalsCommand,
  "install-hooks": runInstallHooksCommand,
  features: runFeaturesCommand,
  node: runNodeCommand,
  sync: runSyncCommand,
  service: runServiceCommand,
  backup: runBackupCommand,
  restore: runRestoreCommand,
  doctor: runDoctorCommand,
  status: runStatus,
  statusline: runStatusline,
  "sources-card": runSourcesCardCommand,
  worker: runWorkerCommand,
  tidy: runTidyCommand,
  digest: runDigestCommand,
  skills: runSkillsCommand,
  model: runModelCommand,
  export: runExportCommand,
  mirror: runMirrorCommand,
  import: runImportCommand,
  open: runOpenCommand,
  "archive-request": runArchiveRequestCommand,
  inbox: runInboxCommand,
  upgrade: runUpgradeCommand,
};

const COMMANDS: Record<string, { milestone: string; summary: string }> = {
  init: { milestone: "M1", summary: "Create config, data dir, node identity, human client" },
  server: { milestone: "M1", summary: "Run the server (used by launchd)" },
  service: { milestone: "M4", summary: "Install, uninstall or check the launchd agent" },
  stdio: { milestone: "M5", summary: "MCP stdio proxy for Claude Desktop" },
  hook: { milestone: "M2", summary: "Hook entry point: ctxd hook <event> --client <name>" },
  scope: { milestone: "M1", summary: "Manage scopes" },
  client: { milestone: "M1", summary: "Manage client tokens" },
  grant: { milestone: "M1", summary: "Temporary grant: ctxd grant <client> <scope> --level <l> --for <duration>" },
  access: { milestone: "M1", summary: "Effective access per scope and the reason for each" },
  hold: { milestone: "M2", summary: "Holding scopes and access requests: list, show, promote, discard, adopt, decide" },
  node: { milestone: "M3", summary: "Manage peers" },
  sync: { milestone: "M3", summary: "Pull from peers now" },
  brief: { milestone: "M1", summary: "Print a brief for a scope" },
  review: { milestone: "M2", summary: "Review proposed, conflicted and auto-resolved entries" },
  export: { milestone: "M6", summary: "Export scopes as Markdown" },
  backup: { milestone: "M4", summary: "Encrypted backup" },
  restore: { milestone: "M4", summary: "Restore from backup" },
  rebuild: { milestone: "M1", summary: "Rebuild state and FTS from the event log" },
  doctor: { milestone: "M4", summary: "Diagnostics" },
  "install-hooks": { milestone: "M2", summary: "Write hook and MCP config for a client" },
  claims: { milestone: "M2", summary: "List claims with state, paths, overlaps and drift" },
  history: { milestone: "M1", summary: "Show every change to an entry" },
  show: { milestone: "M1", summary: "Show an entry, optionally as of a time" },
  status: { milestone: "M4", summary: "Health, scope, claims and sync" },
  statusline: { milestone: "M4", summary: "One-line status for the Claude Code status line" },
  "sources-card": { milestone: "M4", summary: "One-line sources-used card for a session turn (hooks.sources_card)" },
  worker: { milestone: "M4", summary: "Internal: detached hook work" },
  mcp: { milestone: "M1", summary: "Stdio MCP launcher: picks the persona, proxies with its token" },
  persona: { milestone: "M1", summary: "Issue, rotate, revoke or prefer persona tokens" },
  pool: { milestone: "M1", summary: "Persona pools: create, grant, members, seal, enroll, lock" },
  flag: { milestone: "M1", summary: "Flag or unflag an entry" },
  quarantine: { milestone: "M2", summary: "Quarantine a source's writes; then revert or release" },
  batch: { milestone: "M2", summary: "Show, revert or release a quarantine batch" },
  purge: { milestone: "M1", summary: "Erase an entry's content everywhere" },
  tidy: { milestone: "M5", summary: "Interactive cleanup suggestions" },
  ls: { milestone: "M2", summary: "List a ctxd:// folder with summary lines" },
  tree: { milestone: "M2", summary: "Show the ctxd:// tree to a depth" },
  read: { milestone: "M2", summary: "Print an entry, or a folder's overview" },
  grep: { milestone: "M2", summary: "Full-text search within a subtree" },
  open: { milestone: "M6", summary: "Open an entry's mirror file in $EDITOR" },
  mirror: { milestone: "M6", summary: "Start, stop or check the Markdown mirror" },
  "archive-request": { milestone: "M6", summary: "Confirm a mirror deletion archive request" },
  import: { milestone: "M6", summary: "Import Markdown files as proposed entries" },
  skills: { milestone: "M5", summary: "List, show, sync or import skills" },
  remember: { milestone: "M2", summary: "Record a preference, convention or fact in _me" },
  log: { milestone: "M2", summary: "Add a journal entry" },
  journal: { milestone: "M2", summary: "Read the journal by day or time" },
  digest: { milestone: "M5", summary: "Print or write a weekly digest" },
  signals: { milestone: "M2", summary: "Open blockers, incidents, blocking tasks and flags" },
  stats: { milestone: "M1", summary: "Response sizes per tool and client" },
  features: { milestone: "M3", summary: "List or set feature flags" },
  model: { milestone: "M5", summary: "Fetch or check the local embedding model" },
  inbox: { milestone: "M7", summary: "Pull the mobile inbox, or check its status" },
  upgrade: { milestone: "M7", summary: "Rebuild a pre-v13 database into the current schema (writes a new file)" },
};

function usage(): string {
  const lines = Object.entries(COMMANDS).map(([name, c]) => `  ${name.padEnd(14)} ${c.summary}`);
  return ["Usage: ctxd <command> [options]", "", "Commands:", ...lines].join("\n");
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help") {
    console.log(usage());
    return 0;
  }
  if (command === "version" || command === "--version") {
    console.log("ctxd 0.0.1");
    return 0;
  }
  const entry = COMMANDS[command];
  if (!entry) {
    console.error(`Unknown command: ${command}\n\n${usage()}`);
    return 2;
  }
  const runner = COMMAND_RUNNERS[command];
  if (runner) return await runner(rest);
  console.error(`ctxd ${command}: not implemented yet (planned for ${entry.milestone}).`);
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  },
);
