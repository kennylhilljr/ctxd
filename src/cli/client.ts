/** `ctxd client add|revoke|tag`: manage client tokens (SPEC v6 section 13). */
import { parseArgs } from "node:util";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { resolveConfigPath, resolveDataDir, resolveHumanWriteContext, tokensDir } from "./common.js";
import { openDatabase } from "../store/db.js";
import { newId } from "../core/ids.js";
import { nowIso } from "../core/time.js";
import { newToken } from "../core/hash.js";
import { GRANT_LEVELS, VENDORS, type AccessLevel, type Vendor } from "../core/kinds.js";
import { appendAclEvent } from "../store/acl.js";
import { parseDuration } from "./grant.js";
import { deleteSecret, type KeychainOptions } from "../access/keychain.js";

/** The temporary access given to a client at registration (FR-33): one level on each listed scope. Lasting access goes through pools. */
export interface InitialAccess {
  scopes: readonly string[];
  level: Exclude<AccessLevel, "none">;
  /** ISO-8601. */
  expiresAt: string;
}

/** Reads `--scopes`, `--access` and `--for`: undefined when none is given, or a message saying what is wrong. */
function parseInitialAccess(scopes: string | undefined, access: string | undefined, duration: string | undefined): InitialAccess | string | undefined {
  if (scopes === undefined && access === undefined && duration === undefined) return undefined;
  if (scopes === undefined || access === undefined || duration === undefined) return "--scopes, --access and --for must be given together.";
  const level = GRANT_LEVELS.find((l) => l === access);
  if (!level) return `--access must be one of: ${GRANT_LEVELS.join(", ")}.`;
  const names = scopes.split(",").map((s) => s.trim());
  if (names.includes("")) return "--scopes has an empty scope name; use a comma-separated list such as sample-app,notes.";
  try {
    return { scopes: [...new Set(names)], level, expiresAt: new Date(Date.now() + parseDuration(duration)).toISOString() };
  } catch (err) {
    return (err as Error).message;
  }
}

export function addClient(db: Database.Database, name: string, vendor: Vendor, configPath: string, access?: InitialAccess): number {
  if (db.prepare("SELECT 1 FROM clients WHERE name = ?").get(name)) {
    console.error(`ctxd client: "${name}" already exists.`);
    return 1;
  }
  const node = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string } | undefined;
  if (!node) {
    console.error("ctxd client: no node identity found; run ctxd init first.");
    return 1;
  }
  if (access && vendor === "human") {
    console.error("ctxd client: a human client always has full access; --scopes, --access and --for do not apply.");
    return 1;
  }
  // Every scope is checked before anything is created, so a wrong name leaves no half-made client.
  const scopeIds: string[] = [];
  for (const scopeName of access?.scopes ?? []) {
    const scope = db.prepare("SELECT scope_id, kind FROM scopes WHERE name = ?").get(scopeName) as { scope_id: string; kind: string } | undefined;
    if (!scope) {
      console.error(`ctxd client: scope "${scopeName}" not found.`);
      return 1;
    }
    if (scope.kind === "system") {
      console.error(`ctxd client: scope "${scopeName}" is reserved and cannot be granted.`);
      return 1;
    }
    // A new client has no holding scope yet, so any existing one belongs to another client.
    if (scope.kind === "hold") {
      console.error(`ctxd client: "${scopeName}" is another client's holding scope and cannot be granted.`);
      return 1;
    }
    scopeIds.push(scope.scope_id);
  }

  const { raw, hash } = newToken();
  const clientId = newId();
  const tokenPath = join(tokensDir(configPath), `${name}.token`);
  // One transaction: a failed grant or token file leaves neither the client nor part of its access.
  db.transaction(() => {
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      clientId,
      name,
      vendor,
      node.node_id,
      hash,
      nowIso(),
    );
    if (access) {
      // A client grant, not a pool grant: the plain token written below assumes no pool (SPEC 10.5).
      const ctx = resolveHumanWriteContext(db);
      for (const scopeId of scopeIds) {
        appendAclEvent(ctx, clientId, { action: "client_grant", scope_id: scopeId, level: access.level, expires_at: access.expiresAt, granted_by: ctx.clientId });
      }
    }
    mkdirSync(tokensDir(configPath), { recursive: true });
    writeFileSync(tokenPath, raw, { mode: 0o600 });
    chmodSync(tokenPath, 0o600);
  })();

  console.log(`ctxd client added: ${name} (${vendor})`);
  console.log(`  token: ${tokenPath}`);
  if (access) console.log(`  access: ${access.level} on ${access.scopes.join(", ")} until ${access.expiresAt}`);
  return 0;
}

export function revokeClient(db: Database.Database, name: string, opts: KeychainOptions = {}): number {
  const client = db.prepare("SELECT client_id, revoked_at FROM clients WHERE name = ?").get(name) as
    | { client_id: string; revoked_at: string | null }
    | undefined;
  if (!client) {
    console.error(`ctxd client: "${name}" not found.`);
    return 1;
  }
  if (client.revoked_at) {
    console.error(`ctxd client: "${name}" is already revoked.`);
    return 1;
  }
  const at = nowIso();
  db.prepare("UPDATE clients SET revoked_at = ? WHERE client_id = ?").run(at, client.client_id);

  // Revoking a client must not leave its persona tokens usable: a later auth check that only
  // looks at persona_tokens.revoked_at (and forgets to also check the underlying client) would
  // otherwise keep honoring them.
  const activeTokens = db
    .prepare("SELECT token_hash, pools FROM persona_tokens WHERE client_id = ? AND revoked_at IS NULL")
    .all(client.client_id) as { token_hash: string; pools: string }[];
  for (const t of activeTokens) {
    db.prepare("UPDATE persona_tokens SET revoked_at = ? WHERE token_hash = ?").run(at, t.token_hash);
    const poolIds = JSON.parse(t.pools) as string[];
    deleteSecret("ctxd", `${name}/${poolIds.join(",")}`, opts);
  }

  console.log(`ctxd client revoked: ${name}${activeTokens.length ? ` (and ${activeTokens.length} persona token(s))` : ""}`);
  return 0;
}

export function tagClient(db: Database.Database, name: string, tag: string): number {
  const client = db.prepare("SELECT client_id, tags FROM clients WHERE name = ?").get(name) as
    | { client_id: string; tags: string }
    | undefined;
  if (!client) {
    console.error(`ctxd client: "${name}" not found.`);
    return 1;
  }
  const tags = new Set(JSON.parse(client.tags) as string[]);
  tags.add(tag);
  db.prepare("UPDATE clients SET tags = ? WHERE client_id = ?").run(JSON.stringify([...tags].sort()), client.client_id);
  console.log(`ctxd client tagged: ${name} -> ${tag}`);
  return 0;
}

export function run(argv: string[]): number {
  const [sub, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      vendor: { type: "string" },
      scopes: { type: "string" },
      access: { type: "string" },
      for: { type: "string" },
      "data-dir": { type: "string" },
      config: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  if (sub !== "add" && (values.scopes ?? values.access ?? values.for) !== undefined) {
    console.error("ctxd client: --scopes, --access and --for apply only to ctxd client add.");
    return 1;
  }
  const dataDir = resolveDataDir({ dataDir: values["data-dir"], configPath: values.config });
  const configPath = resolveConfigPath({ configPath: values.config });
  const db = openDatabase(join(dataDir, "ctxd.db"));
  try {
    if (sub === "add") {
      const name = positionals[0];
      if (!name) {
        console.error("Usage: ctxd client add <name> --vendor <vendor> [--scopes <a,b> --access read|propose|write --for <duration>]");
        return 1;
      }
      const vendor = (values.vendor ?? "other") as Vendor;
      if (!VENDORS.includes(vendor)) {
        console.error(`ctxd client: --vendor must be one of: ${VENDORS.join(", ")}.`);
        return 1;
      }
      const access = parseInitialAccess(values.scopes, values.access, values.for);
      if (typeof access === "string") {
        console.error(`ctxd client: ${access}`);
        return 1;
      }
      return addClient(db, name, vendor, configPath, access);
    }
    if (sub === "revoke") {
      const name = positionals[0];
      if (!name) {
        console.error("Usage: ctxd client revoke <name>");
        return 1;
      }
      return revokeClient(db, name);
    }
    if (sub === "tag") {
      const [name, tag] = positionals;
      if (!name || !tag) {
        console.error("Usage: ctxd client tag <client> <tag>");
        return 1;
      }
      return tagClient(db, name, tag);
    }
    console.error(`ctxd client: unknown subcommand "${sub}". Use add, revoke or tag.`);
    return 2;
  } finally {
    db.close();
  }
}
