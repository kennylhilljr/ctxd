import { newId } from "../core/ids.js";
import { CtxdError } from "../core/errors.js";
import { formatRef, parseRef } from "../model/refs.js";
import { unflagEntry, type UnflagResult } from "./flag.js";
import { loadClient } from "./snapshot.js";
import { setEntryStatus } from "./tidy.js";
import { writeEntry, type WriteContext } from "./write.js";

/**
 * Review actions on flagged entries (CH-3, SPEC 7.6.1, #294), run from `ctxd review`. Human only,
 * and only for an entry in `flagged` status. Each one reuses an existing write path, so the event
 * log stays the source of truth: an edit is an ordinary content update followed by the existing
 * human unflag (an edit alone closes the flags but never restores `status_before`, #284), a
 * supersede is a new entry carrying `supersedes`, and an archive is a status event.
 */

interface FlaggedEntry {
  entryId: string;
  kind: string;
  title: string;
  contentRev: string;
  scopeName: string;
  ref: string;
}

function requireFlaggedEntry(ctx: WriteContext, ref: string): FlaggedEntry {
  const client = loadClient(ctx.db, ctx.clientId);
  if (!client || client.vendor !== "human") throw new CtxdError("NOT_ALLOWED", "review actions are human only");

  const parsed = parseRef(ref);
  const id = parsed ? parsed.id : ref;
  const row = ctx.db
    .prepare(
      "SELECT e.entry_id, e.kind, e.status, e.content_rev, e.title, e.purged_at, s.name AS scope_name FROM entries e JOIN scopes s ON s.scope_id = e.scope_id WHERE e.entry_id = ?",
    )
    .get(id) as
    | { entry_id: string; kind: string; status: string; content_rev: string; title: string; purged_at: string | null; scope_name: string }
    | undefined;
  if (!row || row.purged_at !== null) throw new CtxdError("NOT_FOUND", `Entry not found: ${ref}`, {}, "ref");
  if (row.status !== "flagged") {
    throw new CtxdError("VALIDATION", "Entry is not flagged; review actions apply only to flagged entries", {}, "ref");
  }
  return {
    entryId: row.entry_id,
    kind: row.kind,
    title: row.title,
    contentRev: row.content_rev,
    scopeName: row.scope_name,
    ref: formatRef(row.scope_name, row.entry_id),
  };
}

/** `ctxd review --unflag <ref>`: the existing human unflag, restoring `status_before`. */
export function reviewUnflag(ctx: WriteContext, ref: string): UnflagResult {
  const entry = requireFlaggedEntry(ctx, ref);
  return unflagEntry(ctx, entry.ref);
}

export interface ReviewEditResult {
  ref: string;
  kind: string;
  rev: string;
  status: string;
}

/**
 * `ctxd review --edit <ref>`: update the entry's title or body, then run the existing human
 * unflag to restore its status. No status event is written here. If the write fails (an
 * immutable kind, for example), the error propagates and the entry stays flagged. The write and
 * the unflag are separate events: if the unflag fails after the write, the entry keeps its new
 * content and stays flagged, a consistent state that `--unflag` resolves.
 */
export function reviewEdit(ctx: WriteContext, ref: string, input: { title?: string; body?: string }): ReviewEditResult {
  if (input.title === undefined && input.body === undefined) {
    throw new CtxdError("VALIDATION", "edit needs a new title or body", {}, "body");
  }
  const entry = requireFlaggedEntry(ctx, ref);
  const result = writeEntry(ctx, {
    scope: entry.scopeName,
    kind: entry.kind,
    id: entry.entryId,
    expected_rev: entry.contentRev,
    title: input.title ?? entry.title,
    ...(input.body !== undefined ? { body: input.body } : {}),
    request_id: newId(),
  } as never);
  // Unreachable for the human client (human writes are always "write"); fail loudly if that changes.
  if ("held" in result) throw new CtxdError("NOT_ALLOWED", result.message);
  const unflagged = unflagEntry(ctx, entry.ref);
  return { ref: entry.ref, kind: entry.kind, rev: result.rev, status: unflagged.status };
}

export interface ReviewSupersedeResult {
  ref: string;
  kind: string;
  superseded: string;
}

/** `ctxd review --supersede <ref>`: write a new entry of the same kind and scope that supersedes it; the write path marks the target superseded and closes its flags. */
export function reviewSupersede(ctx: WriteContext, ref: string, input: { title: string; body?: string }): ReviewSupersedeResult {
  const entry = requireFlaggedEntry(ctx, ref);
  const result = writeEntry(ctx, {
    scope: entry.scopeName,
    kind: entry.kind,
    title: input.title,
    ...(input.body !== undefined ? { body: input.body } : {}),
    supersedes: entry.ref,
    request_id: newId(),
  } as never);
  if ("held" in result) throw new CtxdError("NOT_ALLOWED", result.message);
  return { ref: result.ref, kind: entry.kind, superseded: entry.ref };
}

/** `ctxd review --archive <ref> --yes`: archive by status event (closing its flags) and drop any pending mirror archive request for it, as `archive-request confirm` does. */
export function reviewArchive(ctx: WriteContext, ref: string): { ref: string; status: "archived" } {
  const entry = requireFlaggedEntry(ctx, ref);
  setEntryStatus(ctx, entry.ref, "archived");
  ctx.db.prepare("DELETE FROM archive_requests WHERE entry_id = ?").run(entry.entryId);
  return { ref: entry.ref, status: "archived" };
}
