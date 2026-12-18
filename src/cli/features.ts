/** `ctxd features` / `ctxd features set <name> on|off` (PRD-feature-flags-v1 FF-5, Spec v8 13). */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parse, stringify } from "smol-toml";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolveConfigPath } from "./common.js";
import { configSchema, expandHome, loadConfig } from "../config/config.js";
import { FLAG_REGISTRY, resolveFlagsDetailed } from "../config/flags.js";
import { openDatabase } from "../store/db.js";

function printList(configPath: string): void {
  let config;
  try {
    config = loadConfig(configPath);
  } catch {
    config = undefined; // no config yet, or unreadable: every flag falls back to its registry default
  }
  for (const r of resolveFlagsDetailed(config, process.env)) {
    console.log(`${r.def.name.padEnd(28)} ${r.value ? "on " : "off"}  (${r.source}, ${r.def.milestone})  ${r.def.description} -- off: ${r.def.offMeans}`);
  }
}

/**
 * Why `signed_events` cannot be switched off on this node, or undefined when it can.
 * Once the local node has signed an event its own key is pinned in node_keys with first_signed_seq;
 * any unsigned event it writes after that is rejected by `ctxd rebuild` and by every peer that has
 * pinned the key ("Unsigned event after signature cutoff"). A pinned peer key does not count.
 */
function signedEventsOffBlocker(configPath: string): string | undefined {
  let dbPath: string;
  try {
    dbPath = join(expandHome(loadConfig(configPath).node.data_dir), "ctxd.db");
  } catch (err) {
    return `could not read ${configPath} to check whether this node has signed events (${(err as Error).message}).`;
  }
  if (!existsSync(dbPath)) return undefined; // no database yet: the node has never written an event
  let db;
  try {
    db = openDatabase(dbPath);
  } catch (err) {
    return `could not open ${dbPath} to check whether this node has signed events (${(err as Error).message}).`;
  }
  try {
    const node = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string } | undefined;
    if (!node) return undefined;
    const pinned = db.prepare("SELECT first_signed_seq FROM node_keys WHERE node_id = ?").get(node.node_id) as { first_signed_seq: number } | undefined;
    if (!pinned) return undefined;
    return `this node has signed its events since origin_seq ${pinned.first_signed_seq} and its key is pinned. `
      + "Any unsigned event it writes from now on would be rejected by ctxd rebuild and by every peer that has pinned this key "
      + "(\"Unsigned event after signature cutoff\").";
  } finally {
    db.close();
  }
}

export function setFlag(configPath: string, name: string, on: boolean): number {
  if (!FLAG_REGISTRY.some((def) => def.name === name)) {
    console.error(`ctxd features: unknown flag "${name}". Run ctxd features to list every flag.`);
    return 1;
  }
  if (!existsSync(configPath)) {
    console.error("ctxd features: run ctxd init first.");
    return 1;
  }
  // AGENTS.md: switching a flag off must be safe (no data loss). Turning signing off after this
  // node has signed would make its later events unverifiable, so refuse instead.
  if (name === "signed_events" && !on) {
    const blocker = signedEventsOffBlocker(configPath);
    if (blocker) {
      console.error(`ctxd features: cannot turn signed_events off: ${blocker}`);
      return 1;
    }
  }
  const raw = parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const features = { ...((raw.features as Record<string, boolean> | undefined) ?? {}), [name]: on };
  const validated = configSchema.parse({ ...raw, features });
  writeFileSync(configPath, stringify(validated), { mode: 0o600 });
  console.log(`ctxd features: ${name} -> ${on ? "on" : "off"}`);
  return 0;
}

export function run(argv: string[]): number {
  const { values, positionals } = parseArgs({ args: argv, options: { config: { type: "string" } }, allowPositionals: true, strict: true });
  const configPath = resolveConfigPath({ configPath: values.config });
  const [sub, name, state] = positionals;

  if (!sub) {
    printList(configPath);
    return 0;
  }
  if (sub === "set") {
    if (!name || (state !== "on" && state !== "off")) {
      console.error("Usage: ctxd features set <name> on|off");
      return 1;
    }
    return setFlag(configPath, name, state === "on");
  }
  console.error(`ctxd features: unknown subcommand "${sub}".\nUsage: ctxd features [set <name> on|off]`);
  return 1;
}
