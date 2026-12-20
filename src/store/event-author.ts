import type Database from "better-sqlite3";
import { canonicalJson } from "./idempotency.js";
import { loadClient } from "./snapshot.js";

/**
 * Spec 7.4: the author class every node reads to apply "a human-client event wins" to status
 * conflicts. Clients do not replicate, so a node cannot classify another node's client from its
 * own `clients` table (#198); the class travels in the event payload instead, covered by the
 * event signature when signing is on.
 */
export type AuthorClass = "human" | "agent";

/** True for an event that can hold an entry's `status_rev`: the create event, every status-part event, and a delete (Spec v6 4, src/store/materialize.ts). */
export function holdsStatusRev(op: string, part: string): boolean {
  return part === "status" || op === "create" || op === "delete";
}

/**
 * The payload to store for a locally authored event. A status-rev-holding event gets `author`,
 * derived only from the authenticated local client's vendor; any `author` a caller supplied is
 * overwritten. Every other event is returned unchanged.
 */
export function withAuthor(db: Database.Database, clientId: string, op: string, part: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (!holdsStatusRev(op, part)) return payload;
  const author: AuthorClass = loadClient(db, clientId)?.vendor === "human" ? "human" : "agent";
  return { ...payload, author };
}

/** `withAuthor`, serialized the way the event log stores payloads. */
export function authoredPayloadJson(db: Database.Database, clientId: string, op: string, part: string, payload: Record<string, unknown>): string {
  return canonicalJson(withAuthor(db, clientId, op, part, payload));
}

/** Spec 7.4 precedence: only an explicit `author: "human"` counts. A legacy event without the field is not human on any node, including the one whose human wrote it. */
export function isHumanAuthored(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && (payload as { author?: unknown }).author === "human";
}
