import type Database from "better-sqlite3";
import type { AccessSnapshot, ClientInfo, PoolGrant, ScopeInfo, TemporaryGrant } from "../access/level.js";
import {
  ALWAYS_REVIEWED_KINDS,
  KINDS,
  REPLICATIONS,
  SYSTEM_SCOPE_ID,
  VENDOR_POLICIES,
  type AccessLevel,
  type Kind,
  type Replication,
  type ScopeKind,
  type Vendor,
  type VendorPolicy,
} from "../core/kinds.js";
import { compareHlc } from "../core/hlc.js";
import type { ReviewRule } from "./review.js";

/**
 * Bridges access/level.ts's pure functions to the real database: loads clients, scopes and the
 * access metadata snapshot (pools, grants, members, temporary grants) they need.
 */

interface ClientRow {
  client_id: string;
  vendor: Vendor;
  tags: string;
  revoked_at: string | null;
}

export function loadClient(db: Database.Database, clientId: string): ClientInfo | null {
  const row = db
    .prepare("SELECT client_id, vendor, tags, revoked_at FROM clients WHERE client_id = ?")
    .get(clientId) as ClientRow | undefined;
  if (!row || row.revoked_at !== null) return null;
  return { id: row.client_id, vendor: row.vendor, tags: JSON.parse(row.tags) as string[] };
}

/**
 * A client's display name, falling back to its raw id rather than crashing when the row isn't
 * local: clients never replicate (each node issues its own tokens, Spec 7.1), so a client id that
 * arrived here only via a replicated event (a claim holder, an entry's created_by, ...) has no
 * local row to read a name from. Found via M3 slice 7's N-node property suite, the first test to
 * exercise a claim contended across genuinely separate nodes' own clients.
 */
export function loadClientName(db: Database.Database, clientId: string): string {
  const row = db.prepare("SELECT name FROM clients WHERE client_id = ?").get(clientId) as { name: string } | undefined;
  return row?.name ?? clientId;
}

interface ScopeRow {
  scope_id: string;
  name: string;
  kind: ScopeKind;
  owner: string | null;
  vendor_policy: VendorPolicy;
}

function toScopeInfo(row: ScopeRow): ScopeInfo & { id: string; name: string } {
  return { id: row.scope_id, name: row.name, kind: row.kind, owner: row.owner ?? undefined, vendorPolicy: row.vendor_policy };
}

export function loadScopeByName(db: Database.Database, name: string): (ScopeInfo & { id: string; name: string }) | null {
  const row = db.prepare("SELECT scope_id, name, kind, owner, vendor_policy FROM scopes WHERE name = ?").get(name) as
    | ScopeRow
    | undefined;
  return row ? toScopeInfo(row) : null;
}

export function loadScopeById(db: Database.Database, id: string): (ScopeInfo & { id: string; name: string }) | null {
  const row = db.prepare("SELECT scope_id, name, kind, owner, vendor_policy FROM scopes WHERE scope_id = ?").get(id) as
    | ScopeRow
    | undefined;
  return row ? toScopeInfo(row) : null;
}

/** The values of `scopes.intent_policy` (CL-4), matching the schema's CHECK, loosest first. */
export const INTENT_POLICIES = ["observe", "warn", "strict"] as const;
export type IntentPolicy = (typeof INTENT_POLICIES)[number];

/** `pools.defaults` (PA-8, PRD-pools-access section 9). An absent key means the pool sets no default for it. */
export interface PoolDefaults {
  vendor_policy?: VendorPolicy;
  replication?: Replication;
  review_policy?: ReviewRule[];
  intent_policy?: IntentPolicy;
}

export const POOL_DEFAULT_KEYS = ["vendor_policy", "replication", "review_policy", "intent_policy"] as const;

/** Every field of a rule in Spec 10.4; `created_by` and `created_at` are informational. */
const REVIEW_RULE_FIELDS: ReadonlySet<string> = new Set(["kind", "client", "confirmed_by_user", "action", "created_by", "created_at"]);

/**
 * The constraints of Spec 10.4: a rule names a reviewable kind, and a client or `confirmed_by_user`.
 * An unknown field may be a restriction this version cannot enforce, so it makes the rule invalid.
 */
function isReviewRule(value: unknown): value is ReviewRule {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    Object.keys(r).every((field) => REVIEW_RULE_FIELDS.has(field)) &&
    r.action === "auto-accept" &&
    KINDS.includes(r.kind as Kind) &&
    !ALWAYS_REVIEWED_KINDS.has(r.kind as Kind) &&
    (r.client === undefined || (typeof r.client === "string" && r.client !== "")) &&
    (r.confirmed_by_user === undefined || typeof r.confirmed_by_user === "boolean") &&
    (r.client !== undefined || r.confirmed_by_user === true)
  );
}

export function isPoolDefault(key: (typeof POOL_DEFAULT_KEYS)[number], value: unknown): boolean {
  switch (key) {
    case "vendor_policy":
      return VENDOR_POLICIES.includes(value as VendorPolicy);
    case "replication":
      return REPLICATIONS.includes(value as Replication);
    case "review_policy":
      return Array.isArray(value) && value.every(isReviewRule);
    case "intent_policy":
      return INTENT_POLICIES.includes(value as IntentPolicy);
  }
}

/** Reads a `pools.defaults` column, leaving out any key or value this version does not know. */
export function parsePoolDefaults(json: string): PoolDefaults {
  const stored = JSON.parse(json) as Record<string, unknown>;
  return Object.fromEntries(POOL_DEFAULT_KEYS.filter((key) => isPoolDefault(key, stored[key])).map((key) => [key, stored[key]])) as PoolDefaults;
}

/** The defaults of every pool that contains the scope, whichever pools a session assumes. */
function poolDefaultsOf(db: Database.Database, scopeId: string): PoolDefaults[] {
  const rows = db.prepare("SELECT p.defaults FROM pool_grants g JOIN pools p ON p.pool_id = g.pool_id WHERE g.scope_id = ?").all(scopeId) as { defaults: string }[];
  return rows.map((r) => parsePoolDefaults(r.defaults));
}

/** The strictest of `values`, where `order` lists every value loosest first. */
function strictest<T>(order: readonly T[], values: readonly (T | undefined)[]): T {
  return order[Math.max(0, ...values.map((v) => (v === undefined ? 0 : order.indexOf(v))))]!;
}

/**
 * A scope's effective replication (PA-8): the strictest of its own (`own`) and its pools' defaults.
 * `_system` keeps its own: access metadata must reach every node, whatever a pool says.
 */
export function effectiveReplication(db: Database.Database, scopeId: string, own: Replication): Replication {
  if (scopeId === SYSTEM_SCOPE_ID) return own;
  return strictest(REPLICATIONS, [own, ...poolDefaultsOf(db, scopeId).map((d) => d.replication)]);
}

/** A scope's effective intent policy (PA-8, CL-4): the strictest of its own and its pools' defaults. */
export function effectiveIntentPolicy(db: Database.Database, scopeId: string): IntentPolicy {
  const own = (db.prepare("SELECT intent_policy FROM scopes WHERE scope_id = ?").get(scopeId) as { intent_policy: IntentPolicy }).intent_policy;
  return strictest(INTENT_POLICIES, [own, ...poolDefaultsOf(db, scopeId).map((d) => d.intent_policy)]);
}

interface AclChange {
  hlc: string;
  payload: Record<string, unknown>;
}

/** The stored acl events of these actions on one scope or pool, oldest first, without purged ones. */
function aclChanges(db: Database.Database, entryId: string, actions: readonly string[]): AclChange[] {
  const rows = db
    .prepare(
      `SELECT hlc, payload FROM events WHERE entry_id = ? AND op = 'acl' AND json_extract(payload, '$.action') IN (${actions.map(() => "?").join(", ")})
       ORDER BY hlc, event_id`,
    )
    .all(entryId, ...actions) as { hlc: string; payload: string }[];
  return rows.map((r) => ({ hlc: r.hlc, payload: JSON.parse(r.payload) as Record<string, unknown> })).filter((c) => c.payload.purged !== true);
}

/**
 * The effective intent policy as it stood at `hlc`, read from the event log. A claim's recorded
 * overlaps use this rather than the current policy, so they do not depend on when a policy event
 * reached this node, or on `ctxd rebuild` replaying the claim with later policies already known
 * (Spec 7.3). A setting with no acl event at all (a sealed pool's database holds none) counts as
 * it is now.
 */
export function intentPolicyAt(db: Database.Database, scopeId: string, hlc: string): IntentPolicy {
  const asOf = <T>(changes: readonly AclChange[], read: (c: AclChange) => T, before: T, current: () => T): T => {
    if (changes.length === 0) return current();
    const last = changes.filter((c) => compareHlc(c.hlc, hlc) <= 0).at(-1);
    return last ? read(last) : before;
  };
  const own = asOf<IntentPolicy>(
    aclChanges(db, scopeId, ["scope_intent_policy_set"]).filter((c) => isPoolDefault("intent_policy", c.payload.intent_policy)),
    (c) => c.payload.intent_policy as IntentPolicy,
    "warn",
    () => (db.prepare("SELECT intent_policy FROM scopes WHERE scope_id = ?").get(scopeId) as { intent_policy: IntentPolicy }).intent_policy,
  );
  const values: (IntentPolicy | undefined)[] = [own];
  const isGranted = db.prepare("SELECT 1 FROM pool_grants WHERE pool_id = ? AND scope_id = ?");
  for (const pool of db.prepare("SELECT pool_id, defaults FROM pools").all() as { pool_id: string; defaults: string }[]) {
    const granted = asOf(
      aclChanges(db, pool.pool_id, ["pool_grant", "pool_revoke"]).filter((c) => c.payload.scope_id === scopeId),
      (c) => c.payload.action === "pool_grant",
      false,
      () => isGranted.get(pool.pool_id, scopeId) !== undefined,
    );
    if (!granted) continue;
    const intentOf = (c: AclChange): unknown => (c.payload.defaults as Record<string, unknown> | null | undefined)?.intent_policy;
    values.push(
      asOf<IntentPolicy | undefined>(
        aclChanges(db, pool.pool_id, ["pool_defaults_set"]).filter((c) => intentOf(c) === null || isPoolDefault("intent_policy", intentOf(c))),
        (c) => (intentOf(c) as IntentPolicy | null) ?? undefined,
        undefined,
        () => parsePoolDefaults(pool.defaults).intent_policy,
      ),
    );
  }
  return strictest(INTENT_POLICIES, values);
}

/**
 * The review rule lists of the scope's pools (PA-8). Rules only ever loosen review, so the
 * strictest combination is their intersection: a write is auto-accepted only when the scope's own
 * rules and every one of these lists accept it. An empty list accepts nothing.
 */
export function poolReviewPolicies(db: Database.Database, scopeId: string): ReviewRule[][] {
  return poolDefaultsOf(db, scopeId).flatMap((d) => (d.review_policy ? [d.review_policy] : []));
}

export function loadAccessSnapshot(db: Database.Database): AccessSnapshot {
  const grants: PoolGrant[] = (
    db.prepare("SELECT pool_id, scope_id, level FROM pool_grants").all() as {
      pool_id: string;
      scope_id: string;
      level: Exclude<AccessLevel, "none">;
    }[]
  ).map((r) => ({ poolId: r.pool_id, scopeId: r.scope_id, level: r.level }));

  const members = new Map<string, string[]>();
  for (const r of db.prepare("SELECT pool_id, principal FROM pool_members").all() as {
    pool_id: string;
    principal: string;
  }[]) {
    members.set(r.pool_id, [...(members.get(r.pool_id) ?? []), r.principal]);
  }

  const poolVendorDefaults = new Map<string, VendorPolicy>();
  for (const r of db.prepare("SELECT pool_id, defaults FROM pools").all() as { pool_id: string; defaults: string }[]) {
    const defaults = parsePoolDefaults(r.defaults);
    if (defaults.vendor_policy) poolVendorDefaults.set(r.pool_id, defaults.vendor_policy);
  }

  const temporary: TemporaryGrant[] = (
    db.prepare("SELECT client_id, scope_id, level, expires_at FROM client_grants").all() as {
      client_id: string;
      scope_id: string;
      level: Exclude<AccessLevel, "none">;
      expires_at: string;
    }[]
  ).map((r) => ({ clientId: r.client_id, scopeId: r.scope_id, level: r.level, expiresAt: Date.parse(r.expires_at) }));

  return { grants, members, poolVendorDefaults, temporary };
}
