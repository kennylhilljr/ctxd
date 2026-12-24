/**
 * `ctxd doctor` (SPEC v8 section 12, PRD-trust-safety-v4 TS-17): the seven checks the spec lists
 * for diagnosing a node, each read-only. Printed as one line per check so a human can scan it;
 * exit code is 0 when no check fails. A check marked `warning` is shown as WARN when it is not ok
 * and does not count toward the exit code (#138). Two later checks are advice or information: a
 * sandbox check per installed client (TS-17) and the list of flags that are off (FF-5).
 *
 * "Last sync age" (one of the spec's own bullets, under peer reachability): W3 closes this,
 * using `peers.last_synced_at` (already recorded per peer by a successful pull) rather than
 * `sync_state`, which never carried a timestamp. Fails past `sync.stale_hours` (default 24).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import type Database from "better-sqlite3";
import { parse as parseToml } from "smol-toml";
import { resolveConfigPath, resolveDataDir, tokensDir } from "./common.js";
import { type CtxdConfig, expandHome, loadConfig } from "../config/config.js";
import { isFlagOn, resolveFlags } from "../config/flags.js";
import { checkDatabaseIntegrity, openDatabase } from "../store/db.js";
import { sanitizeCapture } from "../security/redact.js";
import { EMBEDDING_DIM, isModelCached, loadEmbedder, modelCacheDir } from "../embed/model.js";
import { peerSyncAges } from "../sync/freshness.js";
import { rawPeerOutgoingTokenPeers } from "../sync/peer-token.js";
import {
  claudeCodeSettingsPath,
  codexConfigPath,
  isClaudeCodeHooksInstalled,
  isCodexHooksInstalled,
} from "./install-hooks.js";
import { backupsDir } from "./backup.js";
import { offFlags } from "./status.js";
import { unboundPeers, unboundPeerWarning } from "../sync/peer-binding.js";
import { HLC_AHEAD_REASON, hlcAheadPhysical } from "../sync/apply.js";
import { MAX_MERGED_HLC_AHEAD_MS } from "../store/hlc.js";
import { decodeHlc, encodeHlc, isCanonicalHlc } from "../core/hlc.js";

/** Peer or stored text on one line for terminal output, sanitized like any stored text (TS-9). */
function oneLine(text: string, max: number): string {
  return sanitizeCapture(text, max).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
}

/** At most `max` items, then "and N more". */
function capped(items: string[], max = 10): string[] {
  return items.length > max ? [...items.slice(0, max), `and ${items.length - max} more`] : items;
}

/** "26.5h" for a skew in ms. */
function hours(ms: number): string {
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  /** When set and `ok` is false, the check is printed as WARN and does not fail `ctxd doctor` (#138). */
  warning?: boolean;
}

/** Whether a check makes `ctxd doctor` exit 1: not ok and not a warning. */
export function isDoctorFailure(check: DoctorCheck): boolean {
  return !check.ok && !check.warning;
}

/** One output line per check: OK, WARN (not ok, warning only) or FAIL. */
export function formatDoctorCheck(check: DoctorCheck): string {
  const label = check.ok ? "OK  " : check.warning ? "WARN" : "FAIL";
  return `${label} ${check.name}: ${check.detail}`;
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/** `[::1]:7412` -> `::1`; `127.0.0.1:7411` -> `127.0.0.1` (matches configSchema's own `listen` shape). */
function hostOf(hostPort: string): string {
  const bracketed = /^\[(.+)\]:\d+$/.exec(hostPort);
  return bracketed ? bracketed[1]! : hostPort.replace(/:\d+$/, "");
}

export function checkBindAddresses(config: CtxdConfig): DoctorCheck {
  const listens = [config.mcp.listen, config.sync.listen];
  const bad = listens.filter((l) => !isLoopbackHost(hostOf(l)));
  return {
    name: "bind addresses",
    ok: bad.length === 0,
    detail: bad.length === 0 ? `loopback only (${listens.join(", ")})` : `non-loopback bind address(es): ${bad.join(", ")}`,
  };
}

export function checkTokenFilePermissions(configPath: string): DoctorCheck {
  const dir = tokensDir(configPath);
  if (!existsSync(dir)) return { name: "token file permissions", ok: true, detail: "no tokens directory yet" };
  const files = readdirSync(dir).filter((f) => f.endsWith(".token"));
  const loose = files.filter((f) => (statSync(join(dir, f)).mode & 0o077) !== 0);
  return {
    name: "token file permissions",
    ok: loose.length === 0,
    detail: loose.length === 0 ? `${files.length} token file(s), none readable by group or other` : `readable by group or other: ${loose.join(", ")}`,
  };
}

export function checkDatabaseHealth(db: Database.Database): DoctorCheck {
  const result = checkDatabaseIntegrity(db);
  return { name: "database integrity", ok: result.ok, detail: result.ok ? "PRAGMA quick_check: ok" : result.reason! };
}

interface StoredReviewRule {
  kind?: string;
  client?: string;
  confirmed_by_user?: boolean;
}

/** SPEC 10.4's own narrowness constraints: a rule must name a kind, must name a client or require confirmed_by_user, and never targets skill or preference. */
function ruleIsNarrow(rule: StoredReviewRule): boolean {
  if (!rule.kind || rule.kind === "skill" || rule.kind === "preference") return false;
  return rule.client !== undefined || rule.confirmed_by_user === true;
}

export function checkReviewRuleNarrowness(db: Database.Database): DoctorCheck {
  const scopes = db.prepare("SELECT name, review_policy FROM scopes").all() as { name: string; review_policy: string }[];
  const violations: string[] = [];
  for (const scope of scopes) {
    const parsed = JSON.parse(scope.review_policy) as unknown;
    if (!Array.isArray(parsed)) continue;
    parsed.forEach((rule, index) => {
      if (!ruleIsNarrow(rule as StoredReviewRule)) violations.push(`${scope.name}[${index}]`);
    });
  }
  return {
    name: "review rule narrowness",
    ok: violations.length === 0,
    detail: violations.length === 0 ? "every rule names a kind and a client or confirmed_by_user; none target skill or preference" : `broader than allowed: ${violations.join(", ")}`,
  };
}

export async function checkPeers(db: Database.Database, fetchImpl: typeof fetch = fetch, staleHours = 24): Promise<DoctorCheck> {
  const peers = db.prepare("SELECT name, url FROM peers WHERE revoked_at IS NULL").all() as { name: string; url: string }[];
  if (peers.length === 0) return { name: "peer reachability", ok: true, detail: "no peers configured" };

  const results = await Promise.all(
    peers.map(async (peer) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      try {
        await fetchImpl(peer.url, { signal: controller.signal });
        return { name: peer.name, reachable: true };
      } catch {
        return { name: peer.name, reachable: false };
      } finally {
        clearTimeout(timeout);
      }
    }),
  );
  const unreachable = results.filter((r) => !r.reachable).map((r) => r.name);

  const ages = new Map(peerSyncAges(db, staleHours).map((a) => [a.name, a]));
  const stale = results.map((r) => r.name).filter((name) => ages.get(name)?.stale);
  const summary = results
    .map((r) => {
      const age = ages.get(r.name);
      const ageText = age ? (age.lastSyncedAt === null ? "never synced" : `last sync ${age.ageHours.toFixed(1)}h ago`) : "last sync unknown";
      return `${r.name}: ${r.reachable ? "reachable" : "unreachable"} (${ageText}${age?.stale ? ", STALE" : ""})`;
    })
    .join(", ");
  return {
    name: "peer reachability",
    ok: unreachable.length === 0 && stale.length === 0,
    detail: summary,
  };
}

export function checkFileVault(execFile: typeof execFileSync = execFileSync): DoctorCheck {
  try {
    const output = execFile("fdesetup", ["status"], { encoding: "utf8" }) as unknown as string;
    return { name: "FileVault", ok: /FileVault is On/i.test(output), detail: output.trim() };
  } catch (err) {
    return { name: "FileVault", ok: false, detail: `could not check: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Semantic search (SPEC v8 11.2): informational when off; flags the gap when on but the model is not
 * cached, since search still runs but silently as keyword-only. Cached model files are not proof the
 * model works (#338): a truncated or corrupt file passes `isModelCached`, and search then falls back to
 * full text (#321). So when every file is present, doctor loads the model from the cache only (never the
 * network, #352) and embeds a short probe, and warns with the repair when that fails. A partial cache
 * counts as not cached. `loadEmbedderFn` is injectable for tests.
 */
export async function checkSemanticSearch(
  config: CtxdConfig,
  dataDir: string,
  loadEmbedderFn: typeof loadEmbedder = loadEmbedder,
): Promise<DoctorCheck> {
  const name = "semantic search";
  const on = isFlagOn(resolveFlags(config), "semantic_search");
  if (!on) return { name, ok: true, detail: "semantic_search is off; keyword search only" };
  const cacheDir = modelCacheDir(dataDir);
  if (!isModelCached(dataDir)) {
    return {
      name,
      ok: false,
      detail: `semantic_search is on but the embedding model is not cached at ${cacheDir}; search degrades to keyword-only. Run "ctxd model fetch".`,
    };
  }
  let problem: string | null = null;
  try {
    const embedder = await loadEmbedderFn(dataDir);
    if (!embedder) problem = "the model did not load";
    else {
      const vector = await embedder.embed("ctxd doctor probe");
      if (vector.length !== EMBEDDING_DIM) problem = `the model returned a ${vector.length}-dimension vector, expected ${EMBEDDING_DIM}`;
    }
  } catch (err) {
    problem = oneLine(err instanceof Error ? err.message : String(err), 200);
  }
  if (problem === null) return { name, ok: true, detail: "embedding model is cached and loads; hybrid search is active" };
  return {
    name,
    ok: false,
    warning: true,
    detail: `the cached embedding model at ${cacheDir} fails to load (${problem}); search falls back to keyword-only. If the cached files are damaged, delete ${cacheDir}, then run "ctxd model fetch".`,
  };
}

/** Age of the newest backup (W4), failing past `staleHours` (default 36). Informational, not failing, when `backups` is off. */
export function checkBackupAge(dataDir: string, config: CtxdConfig, staleHours = 36): DoctorCheck {
  if (!isFlagOn(resolveFlags(config), "backups")) return { name: "backup age", ok: true, detail: "backups is off" };

  const dir = backupsDir(dataDir);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".db.age")) : [];
  if (files.length === 0) return { name: "backup age", ok: false, detail: 'no backups yet; run "ctxd backup" or install the schedule (ctxd backup schedule install)' };

  const newestMs = Math.max(...files.map((f) => statSync(join(dir, f)).mtimeMs));
  const ageHours = (Date.now() - newestMs) / 3_600_000;
  return {
    name: "backup age",
    ok: ageHours < staleHours,
    detail: `newest backup ${ageHours.toFixed(1)}h old${ageHours >= staleHours ? " (stale)" : ""}`,
  };
}

export function checkHookInstallation(home: string = homedir()): DoctorCheck {
  const claudeCode = isClaudeCodeHooksInstalled(claudeCodeSettingsPath(home));
  const codex = isCodexHooksInstalled(codexConfigPath(home));
  const missing = [...(claudeCode ? [] : ["claude-code"]), ...(codex ? [] : ["codex"])];
  return {
    name: "hook installation",
    ok: missing.length === 0,
    detail: missing.length === 0 ? "claude-code and codex both have ctxd's hooks installed" : `missing for: ${missing.join(", ")}`,
  };
}

/** FF-5: which flags are off. Information only, so always OK. */
export function checkFeatureFlags(config: CtxdConfig, env: NodeJS.ProcessEnv = process.env): DoctorCheck {
  const off = offFlags(config, env);
  const list = (names: string[]) => (names.length === 0 ? "none" : names.join(", "));
  return {
    name: "feature flags",
    ok: true,
    detail: `off by default: ${list(off.byDefault)}; turned off by owner: ${list(off.byOwner)}; off because a parent is off: ${list(off.byParent)}`,
  };
}

/** A client config path as an absolute path (`~/` against `home`, a trailing `/**` dropped), or null if it is relative or a special token. */
function sandboxPath(entry: string, home: string): string | null {
  const path = entry.replace(/\/\*\*$/, "");
  if (path === "~") return resolve(home);
  if (path.startsWith("~/")) return resolve(home, path.slice(2));
  return path.startsWith("/") ? resolve(path) : null;
}

function isWithin(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

/** Directories that no denied path covers, and covered ones that an allowed path reopens in part (the narrower entry wins). */
function sandboxGaps(dirs: string[], deny: string[], allow: string[], home: string): { uncovered: string[]; reopened: string[] } {
  const absolute = (entries: string[]) => entries.map((e) => sandboxPath(e, home)).filter((p): p is string => p !== null);
  const denied = absolute(deny);
  const allowed = absolute(allow);
  const uncovered: string[] = [];
  const reopened: string[] = [];
  for (const dir of dirs) {
    const covering = denied.filter((d) => isWithin(dir, d));
    const narrowest = Math.max(...covering.map((d) => d.length));
    if (covering.length === 0) uncovered.push(dir);
    else if (allowed.some((a) => isWithin(a, dir) || (isWithin(dir, a) && a.length > narrowest))) reopened.push(dir);
  }
  return { uncovered, reopened };
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** What a client config says about its sandbox: whether it excludes the directories, and the setting that decides it. */
interface SandboxFinding {
  excluded: boolean;
  setting: string;
}

/** A config value for the report: sanitized, one line, quoted when it is text. */
function shown(value: unknown): string {
  if (value === undefined) return "not set";
  return typeof value === "string" ? `"${oneLine(value, 60)}"` : oneLine(String(value), 60);
}

/** Claude Code: `sandbox.enabled` with `sandbox.filesystem.denyRead` covering every directory. */
function claudeCodeSandbox(text: string, dirs: string[], home: string): SandboxFinding {
  const { sandbox } = JSON.parse(text) as { sandbox?: { enabled?: unknown; filesystem?: { denyRead?: unknown; allowRead?: unknown } } };
  const gaps = sandboxGaps(dirs, strings(sandbox?.filesystem?.denyRead), strings(sandbox?.filesystem?.allowRead), home);
  const problems = [
    ...(gaps.uncovered.length ? [`denyRead does not cover ${gaps.uncovered.join(" and ")}`] : []),
    ...(gaps.reopened.length ? [`allowRead reopens ${gaps.reopened.join(" and ")}`] : []),
  ];
  return {
    excluded: sandbox?.enabled === true && problems.length === 0,
    setting: [`sandbox.enabled is ${shown(sandbox?.enabled)}`, ...problems].join("; "),
  };
}

interface CodexProfile {
  extends?: string;
  filesystem?: Record<string, unknown>;
}

/** The built-in profiles Codex accepts as a parent; it can also select `:danger-full-access` directly, but not extend it. */
const CODEX_PARENT_BUILTINS = [":workspace", ":read-only"];
const CODEX_SELECTABLE_BUILTINS = [...CODEX_PARENT_BUILTINS, ":danger-full-access"];

/** Codex: the `default_permissions` profile (and what it extends) denies every directory. A `sandbox_mode` setting takes the profile out of use. */
function codexSandbox(text: string, dirs: string[], home: string): SandboxFinding {
  const config = parseToml(text) as { sandbox_mode?: unknown; default_permissions?: string; permissions?: Record<string, CodexProfile> };
  if (config.sandbox_mode !== undefined) return { excluded: false, setting: `sandbox_mode is ${shown(config.sandbox_mode)}` };
  const selected = `default_permissions is ${shown(config.default_permissions)}`;
  if (config.default_permissions === undefined) return { excluded: false, setting: selected };
  const reserved = Object.keys(config.permissions ?? {}).find((name) => name.startsWith(":"));
  if (reserved !== undefined) return { excluded: false, setting: `${selected}; profile name ${shown(reserved)} is reserved for built-ins` };
  const filesystem: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (let name: string | undefined = config.default_permissions; name !== undefined; name = config.permissions?.[name]?.extends) {
    // Codex rejects a circular or dangling chain, so what was collected from one is not a sandbox.
    if (seen.has(name)) return { excluded: false, setting: `${selected}; its extends chain is circular` };
    seen.add(name);
    // Names starting with ":" are built in and have no table here.
    if (name.startsWith(":")) {
      const supported = seen.size === 1 ? CODEX_SELECTABLE_BUILTINS : CODEX_PARENT_BUILTINS;
      if (!supported.includes(name)) return { excluded: false, setting: `${selected}; profile ${shown(name)} is not a supported built-in` };
    } else if (!config.permissions?.[name]) return { excluded: false, setting: `${selected}; profile ${shown(name)} is undefined` };
    // The child profile is read first, so its entry for a path wins over its parent's.
    for (const [path, access] of Object.entries(config.permissions?.[name]?.filesystem ?? {})) filesystem[path] ??= access;
  }
  const paths = (...access: string[]) => Object.keys(filesystem).filter((p) => access.includes(filesystem[p] as string));
  const gaps = sandboxGaps(dirs, paths("deny", "none"), paths("read", "write"), home);
  const problems = [
    ...(gaps.uncovered.length ? [`its deny entries do not cover ${gaps.uncovered.join(" and ")}`] : []),
    ...(gaps.reopened.length ? [`its read or write entries reopen ${gaps.reopened.join(" and ")}`] : []),
  ];
  return { excluded: problems.length === 0, setting: [selected, ...problems].join("; ") };
}

/**
 * TS-17: for each installed client (its config directory exists), whether its user-level config shows
 * a sandbox that excludes `dirs`. Advice only: always a warning at worst, and nothing is written.
 */
export function checkClientSandboxes(home: string, dirs: string[]): DoctorCheck[] {
  const clients = [
    { client: "claude-code", file: claudeCodeSettingsPath(home), inspect: claudeCodeSandbox },
    { client: "codex", file: codexConfigPath(home), inspect: codexSandbox },
  ];
  const targets = dirs.map((d) => resolve(expandHome(d)));
  return clients
    .filter(({ file }) => existsSync(dirname(file)))
    .map(({ client, file, inspect }) => {
      const name = `${client} sandbox`;
      let finding: string;
      try {
        const { excluded, setting } = inspect(readFileSync(file, "utf8"), targets, home);
        if (excluded) return { name, ok: true, detail: `${file} excludes ${targets.join(" and ")} (${setting})` };
        finding = `${file}: ${setting}`;
      } catch {
        finding = `could not read the setting from ${file}`;
      }
      return { name, ok: false, warning: true, detail: `${finding}; recommended: run ${client} in a sandbox that excludes ${targets.join(" and ")} (see deploy/clients/sandbox.md)` };
    });
}

export interface DoctorOptions {
  configPath: string;
  dataDir: string;
  home?: string;
  fetchImpl?: typeof fetch;
  execFile?: typeof execFileSync;
  loadEmbedder?: typeof loadEmbedder;
}

/** Replicated events a pull refused and keeps retrying (#74): each one is data a peer has that this node does not. */
export function checkSyncRejections(db: Database.Database): DoctorCheck {
  const peers = db.prepare(
    "SELECT peer_node, COUNT(*) AS n, MAX(last_rejected_at) AS last FROM sync_rejections GROUP BY peer_node ORDER BY peer_node",
  ).all() as { peer_node: string; n: number; last: string }[];
  if (peers.length === 0) return { name: "sync rejections", ok: true, detail: "no rejected replicated events" };
  const latestReason = db.prepare("SELECT reason FROM sync_rejections WHERE peer_node = ? ORDER BY last_rejected_at DESC LIMIT 1");
  const summary = peers
    .map((p) => `${p.peer_node}: ${p.n} rejected (last ${p.last}; latest reason: ${(latestReason.get(p.peer_node) as { reason: string }).reason})`)
    .join(", ");
  const held = heldForClock(db, Date.now());
  return { name: "sync rejections", ok: false, detail: held.length === 0 ? summary : `${summary}; held for clock skew: ${capped(held).join(", ")}` };
}

/**
 * Events a pull holds because their hlc is more than MAX_MERGED_HLC_AHEAD_MS ahead of this node's
 * wall clock (Spec 7.3, #250), one line each with the delivering peer, origin node and current
 * skew. Read from the recorded reason, never the stored item, which may be a sealed envelope.
 */
function heldForClock(db: Database.Database, now: number): string[] {
  const rows = db.prepare(
    "SELECT peer_node, event_id, origin_node, reason FROM sync_rejections WHERE reason LIKE ? AND raw IS NOT NULL ORDER BY peer_node, origin_node, origin_seq, event_id",
  ).all(`${HLC_AHEAD_REASON} %`) as { peer_node: string; event_id: string; origin_node: string | null; reason: string }[];
  return rows.flatMap((r) => {
    const physical = hlcAheadPhysical(r.reason);
    if (physical === null) return [];
    const skew = physical - now;
    const state = skew > MAX_MERGED_HLC_AHEAD_MS ? "still beyond the bound" : "within the bound now, applies on the next pull";
    return [`${oneLine(r.event_id, 100)} from ${r.peer_node} (origin ${oneLine(r.origin_node ?? "unknown", 100)}, ${hours(skew)} ahead, ${state})`];
  });
}

/**
 * Stored events whose hlc is more than MAX_MERGED_HLC_AHEAD_MS ahead of this node's wall clock
 * (Spec 7.3, #250): stored before the receive-time bound existed. The allocator skips them, so local
 * writes continue, but a local update of the same entry can sort before them until the clock catches
 * up. A warning: nothing to repair, and purge is the only history rewrite.
 */
export function checkFutureEvents(db: Database.Database, now = Date.now()): DoctorCheck {
  // Every canonical hlc beyond the bound sorts at or above this one.
  const bound = encodeHlc({ physical: now + MAX_MERGED_HLC_AHEAD_MS + 1, counter: 0, node: "" });
  const rows = (db.prepare("SELECT event_id, origin_node, hlc FROM events WHERE hlc >= ? ORDER BY hlc").all(bound) as {
    event_id: string;
    origin_node: string | null;
    hlc: string;
  }[]).filter((r) => isCanonicalHlc(r.hlc));
  if (rows.length === 0) return { name: "future events", ok: true, detail: "no stored event is more than 24h ahead of the wall clock" };
  const shown = rows.map((r) => `${oneLine(r.event_id, 100)} (origin ${oneLine(r.origin_node ?? "unknown", 100)}, ${hours(decodeHlc(r.hlc).physical - now)} ahead)`);
  return {
    name: "future events",
    ok: false,
    warning: true,
    detail: `${rows.length} stored event(s) more than 24h ahead of the wall clock; local writes skip them until the clock catches up: ${capped(shown).join(", ")}`,
  };
}

/**
 * Peers added without --node-id/--public-key (#69): nothing ties their unsigned events to them.
 * A warning, not a failure (RP-20 as approved in #110; #138): an unbound peer keeps syncing, and a
 * deliberately unbound legacy pair (`--insecure-unbound`) must not keep doctor failing for good,
 * which would hide real failures behind it.
 */
export function checkPeerBinding(db: Database.Database): DoctorCheck {
  const unbound = unboundPeers(db);
  if (unbound.length === 0) return { name: "peer binding", ok: true, detail: "every peer is key-bound" };
  return { name: "peer binding", ok: false, warning: true, detail: unboundPeerWarning(unbound) };
}

/**
 * Outgoing peer tokens still stored raw in the database (#111): an earlier version wrote them so,
 * and the startup migration that moves them into the keychain can fail on a SQLite error and only
 * logs it. That leaves a working credential at rest in the database file and every copy of it, so
 * this fails until a later run moves it.
 */
export function checkPeerTokensAtRest(db: Database.Database): DoctorCheck {
  const peers = rawPeerOutgoingTokenPeers(db);
  return {
    name: "peer tokens at rest",
    ok: peers.length === 0,
    detail:
      peers.length === 0
        ? "no raw outgoing peer token in the database"
        : `raw outgoing token stored in the database for peer(s) ${peers.join(", ")}; run ctxd sync or restart ctxd server to move it out, and read its stderr if it stays`,
  };
}

/** New Markdown mirror files the mirror refused to import and keeps retrying (#72): each is a note the user expects in ctxd that is not there. */
export function checkMirrorSkips(db: Database.Database): DoctorCheck {
  const rows = db.prepare("SELECT path, code, reason, last_skipped_at FROM mirror_skips ORDER BY path").all() as { path: string; code: string; reason: string; last_skipped_at: string }[];
  if (rows.length === 0) return { name: "mirror skips", ok: true, detail: "no skipped mirror files" };
  // A file name is user text: sanitized on the way out like the stored reason, on one line (TS-9).
  const shown = capped(rows.map((r) => `${oneLine(r.path, 200)}: ${r.code} (${oneLine(r.reason, 500)}; last ${r.last_skipped_at})`));
  return { name: "mirror skips", ok: false, detail: `${rows.length} file(s) not imported: ${shown.join(", ")}` };
}

export async function runDoctor(db: Database.Database, config: CtxdConfig, opts: DoctorOptions): Promise<DoctorCheck[]> {
  return [
    checkBindAddresses(config),
    checkTokenFilePermissions(opts.configPath),
    checkDatabaseHealth(db),
    checkReviewRuleNarrowness(db),
    await checkPeers(db, opts.fetchImpl, config.sync.stale_hours),
    checkPeerTokensAtRest(db),
    checkSyncRejections(db),
    checkFutureEvents(db),
    checkPeerBinding(db),
    checkMirrorSkips(db),
    checkFileVault(opts.execFile),
    checkHookInstallation(opts.home),
    await checkSemanticSearch(config, opts.dataDir, opts.loadEmbedder),
    checkBackupAge(opts.dataDir, config),
    ...checkClientSandboxes(opts.home ?? homedir(), [opts.dataDir, dirname(opts.configPath)]),
    checkFeatureFlags(config),
  ];
}

export async function run(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { "data-dir": { type: "string" }, config: { type: "string" } }, strict: true });
  const configPath = resolveConfigPath({ configPath: values.config });
  if (!existsSync(configPath)) {
    console.error(`ctxd doctor: no config found at ${configPath}. Run "ctxd init" first.`);
    return 1;
  }
  const config = loadConfig(configPath);
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const dbPath = join(dataDir, "ctxd.db");
  if (!existsSync(dbPath)) {
    console.error(`ctxd doctor: ${dbPath} is missing. Run "ctxd restore <file>" from a backup.`);
    return 1;
  }
  let db: Database.Database;
  try {
    db = openDatabase(dbPath);
  } catch (err) {
    console.error(`ctxd doctor: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const checks = await runDoctor(db, config, { configPath, dataDir });
  db.close();

  for (const check of checks) console.log(formatDoctorCheck(check));
  return checks.some(isDoctorFailure) ? 1 : 0;
}
