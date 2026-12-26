#!/usr/bin/env node
/**
 * ctxd command-line entry point (SPEC v6 section 13).
 * Scaffold: commands route to their modules as milestones land.
 */
import nodeModule from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

// Reuses compiled code between runs, which shortens a command's start (NFR-3). The cache is kept
// under the user's home, not the shared temp folder, so other users cannot plant compiled code in it.
// Optional call: older Node 22 releases lack it. NODE_DISABLE_COMPILE_CACHE=1 turns it off.
nodeModule.enableCompileCache?.(join(homedir(), ".cache", "ctxd", "compile-cache"));

type Runner = (argv: string[]) => number | Promise<number>;

/**
 * Each command's parsed-args entry point, added as its milestone lands. A command's module is loaded
 * only when that command runs, so hooks and the status line do not pay for the server (NFR-3).
 */
const COMMAND_RUNNERS: Record<string, () => Promise<Runner>> = {
  hook: async () => {
    // handlers.js registers the HOOK_HANDLERS entries, so it loads before any hook dispatches.
    const [{ run }] = await Promise.all([import("./hook.js"), import("../hooks/handlers.js")]);
    return run;
  },
  init: async () => (await import("./init.js")).run,
  rebuild: async () => (await import("./rebuild.js")).run,
  client: async () => (await import("./client.js")).run,
  scope: async () => (await import("./scope.js")).run,
  pool: async () => (await import("./pool.js")).run,
  grant: async () => (await import("./grant.js")).run,
  hold: async () => (await import("./hold.js")).run,
  access: async () => (await import("./access.js")).run,
  persona: async () => (await import("./persona.js")).run,
  server: async () => (await import("./server.js")).run,
  mcp: async () => (await import("./mcp.js")).run,
  stdio: async () => (await import("./mcp.js")).run, // SPEC v8 calls the same command "ctxd stdio" in 9.6/16.3 and "ctxd mcp" in 8.4; both names stay live (src/cli/mcp.ts's own header)
  flag: async () => (await import("./flag.js")).run,
  purge: async () => (await import("./purge.js")).run,
  quarantine: async () => (await import("./quarantine.js")).run,
  batch: async () => (await import("./batch.js")).run,
  brief: async () => (await import("./brief.js")).run,
  claims: async () => (await import("./claims.js")).run,
  history: async () => (await import("./history.js")).run,
  show: async () => (await import("./show.js")).run,
  stats: async () => (await import("./stats.js")).run,
  ls: async () => (await import("./ls.js")).run,
  tree: async () => (await import("./tree.js")).run,
  read: async () => (await import("./read.js")).run,
  grep: async () => (await import("./grep.js")).run,
  review: async () => (await import("./review.js")).run,
  remember: async () => (await import("./remember.js")).run,
  log: async () => (await import("./log.js")).run,
  journal: async () => (await import("./journal.js")).run,
  signals: async () => (await import("./signals.js")).run,
  "install-hooks": async () => (await import("./install-hooks.js")).run,
  features: async () => (await import("./features.js")).run,
  node: async () => (await import("./node.js")).run,
  sync: async () => (await import("./sync.js")).run,
  service: async () => (await import("./service.js")).run,
  backup: async () => (await import("./backup.js")).runBackupCommand,
  restore: async () => (await import("./backup.js")).runRestoreCommand,
  doctor: async () => (await import("./doctor.js")).run,
  status: async () => (await import("./status.js")).runStatus,
  statusline: async () => (await import("./status.js")).runStatusline,
  "sources-card": async () => (await import("./sources-card.js")).runSourcesCardCommand,
  worker: async () => (await import("./worker.js")).run,
  tidy: async () => (await import("./tidy.js")).run,
  digest: async () => (await import("./digest.js")).run,
  skills: async () => (await import("./skills.js")).run,
  model: async () => (await import("./model.js")).run,
  export: async () => (await import("./export.js")).run,
  mirror: async () => (await import("./mirror.js")).run,
  import: async () => (await import("./import.js")).run,
  open: async () => (await import("./open.js")).run,
  "archive-request": async () => (await import("./archive-request.js")).run,
  inbox: async () => (await import("./inbox.js")).run,
  upgrade: async () => (await import("./upgrade.js")).run,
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
  const load = COMMAND_RUNNERS[command];
  if (load) return await (await load())(rest);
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
