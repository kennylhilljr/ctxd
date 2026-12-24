import { newId } from "../core/ids.js";
import { CtxdError } from "../core/errors.js";
import { isFlagOn } from "../config/flags.js";
import { formatRef, parseRef } from "../model/refs.js";
import { parseSkill } from "../skills/skillmd.js";
import { unflagEntry, type UnflagResult } from "./flag.js";
import { addRule, listRules, resolveEntry, type ReviewRule } from "./review.js";
import { loadClient, loadClientName } from "./snapshot.js";
import { setEntryStatus } from "./tidy.js";
import { rerecordRejection, writeEntry, type WriteContext } from "./write.js";

/**
 * Review actions run from `ctxd review` (human only): unflag, edit, supersede and archive on
 * `flagged` entries (CH-3, SPEC 7.6.1, #294), and reject, edit and approve, and approve and
 * remember on `proposed` entries (TS-5, FR-11, #371). Each one reuses an existing write path, so
 * the event log stays the source of truth: an edit is an ordinary content update followed by the
 * existing human unflag (an edit alone closes the flags but never restores `status_before`, #284)
 * or approval, a supersede is a new entry carrying `supersedes`, an archive or rejection is a
 * status event, and a remembered rule is the `acl` event `--add-rule` writes.
 */

interface ReviewEntry {
  entryId: string;
  kind: string;
  status: string;
  title: string;
  contentRev: string;
  createdBy: string;
  scopeId: string;
  scopeName: string;
  ref: string;
}

/** The entry `ref` names, for the human client only; a purged entry is not found. */
function requireEntry(ctx: WriteContext, ref: string): ReviewEntry {
  const client = loadClient(ctx.db, ctx.clientId);
  if (!client || client.vendor !== "human") throw new CtxdError("NOT_ALLOWED", "review actions are human only");

  const parsed = parseRef(ref);
  const id = parsed ? parsed.id : ref;
  const row = ctx.db
    .prepare(
      "SELECT e.entry_id, e.kind, e.status, e.content_rev, e.title, e.created_by, e.purged_at, e.scope_id, s.name AS scope_name FROM entries e JOIN scopes s ON s.scope_id = e.scope_id WHERE e.entry_id = ?",
    )
    .get(id) as
    | { entry_id: string; kind: string; status: string; content_rev: string; title: string; created_by: string; purged_at: string | null; scope_id: string; scope_name: string }
    | undefined;
  if (!row || row.purged_at !== null) throw new CtxdError("NOT_FOUND", `Entry not found: ${ref}`, {}, "ref");
  return {
    entryId: row.entry_id,
    kind: row.kind,
    status: row.status,
    title: row.title,
    contentRev: row.content_rev,
    createdBy: row.created_by,
    scopeId: row.scope_id,
    scopeName: row.scope_name,
    ref: formatRef(row.scope_name, row.entry_id),
  };
}

function requireFlaggedEntry(ctx: WriteContext, ref: string): ReviewEntry {
  const entry = requireEntry(ctx, ref);
  if (entry.status !== "flagged") {
    throw new CtxdError("VALIDATION", "Entry is not flagged; this review action applies only to flagged entries", {}, "ref");
  }
  return entry;
}

function requireProposedEntry(ctx: WriteContext, ref: string): ReviewEntry {
  const entry = requireEntry(ctx, ref);
  if (entry.status !== "proposed") {
    throw new CtxdError("VALIDATION", "Entry is not proposed; this review action applies only to proposed entries", {}, "ref");
  }
  return entry;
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
  /** True when the entry was `proposed`, so the edit approved it. */
  approved: boolean;
}

/** The new title or body through the ordinary write path: same validation and redaction as any write. */
function writeEdit(ctx: WriteContext, entry: ReviewEntry, input: { title?: string; body?: string }): string {
  // writeEntry checks a skill's title against its SKILL.md name only when a body is given, so a
  // title-only edit is checked against the stored body here.
  if (entry.kind === "skill" && input.title !== undefined && input.body === undefined) {
    const { body } = ctx.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(entry.entryId) as { body: string };
    parseSkill(input.title, body);
  }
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
  return result.rev;
}

/**
 * `ctxd review --edit <ref>`: update a flagged or proposed entry's title or body.
 *
 * A proposed entry is then approved in the same transaction, so a failure leaves it unchanged.
 *
 * A flagged entry then gets the existing human unflag to restore its status. No status event is
 * written here. If the write fails (an immutable kind, for example), the error propagates and the
 * entry stays flagged. The write and the unflag are separate events: if the unflag fails after the
 * write, the entry keeps its new content and stays flagged, a consistent state that `--unflag`
 * resolves.
 */
export function reviewEdit(ctx: WriteContext, ref: string, input: { title?: string; body?: string }): ReviewEditResult {
  if (input.title === undefined && input.body === undefined) {
    throw new CtxdError("VALIDATION", "edit needs a new title or body", {}, "body");
  }
  const entry = requireEntry(ctx, ref);
  if (entry.status === "proposed") {
    try {
      return ctx.db
        .transaction(() => {
          const rev = writeEdit(ctx, requireProposedEntry(ctx, entry.ref), input);
          const { status } = resolveEntry(ctx, entry.ref);
          return { ref: entry.ref, kind: entry.kind, rev, status, approved: true };
        })
        .immediate();
    } catch (err) {
      rerecordRejection(ctx.db, err, ctx.clientId, entry.scopeId);
      throw err;
    }
  }
  if (entry.status !== "flagged") {
    throw new CtxdError("VALIDATION", "Entry is not flagged or proposed; edit applies only to those", {}, "ref");
  }
  const rev = writeEdit(ctx, entry, input);
  const unflagged = unflagEntry(ctx, entry.ref);
  return { ref: entry.ref, kind: entry.kind, rev, status: unflagged.status, approved: false };
}

/** Archive by status event (closing its flags) and drop any pending mirror archive request, as `archive-request confirm` does. */
function archiveEntry(ctx: WriteContext, entry: ReviewEntry): { ref: string; status: "archived" } {
  setEntryStatus(ctx, entry.ref, "archived");
  ctx.db.prepare("DELETE FROM archive_requests WHERE entry_id = ?").run(entry.entryId);
  return { ref: entry.ref, status: "archived" };
}

/** `ctxd review --reject <ref>`: archive a proposed entry. */
export function reviewReject(ctx: WriteContext, ref: string): { ref: string; status: "archived" } {
  return ctx.db.transaction(() => archiveEntry(ctx, requireProposedEntry(ctx, ref))).immediate();
}

export interface ReviewRememberResult {
  ref: string;
  kind: string;
  status: string;
  scope: string;
  rule: ReviewRule;
  /** False when the scope already had this exact rule. */
  added: boolean;
}

/**
 * `ctxd review --approve <ref> --remember`: approve a proposed entry and add the narrowest rule
 * `--add-rule` can express for it (its scope, kind and author), in one transaction. With
 * `review.remembered_rules` off, or for a kind no rule may accept, nothing changes.
 */
export function reviewApproveAndRemember(ctx: WriteContext, ref: string, opts: { confirmedByUser?: boolean } = {}): ReviewRememberResult {
  return ctx.db
    .transaction(() => {
      const entry = requireProposedEntry(ctx, ref);
      if (!isFlagOn(ctx.flags, "review.remembered_rules")) {
        throw new CtxdError("VALIDATION", "Cannot remember: the feature review.remembered_rules is off. Nothing changed; approve without --remember, or turn the feature on");
      }
      const rule: ReviewRule = {
        kind: entry.kind,
        client: loadClientName(ctx.db, entry.createdBy),
        ...(opts.confirmedByUser ? { confirmed_by_user: true } : {}),
        action: "auto-accept",
      };
      const added = !listRules(ctx.db, entry.scopeName).some(
        (r) => r.kind === rule.kind && r.client === rule.client && r.confirmed_by_user === rule.confirmed_by_user,
      );
      if (added) addRule(ctx, entry.scopeName, rule);
      const { status } = resolveEntry(ctx, entry.ref);
      return { ref: entry.ref, kind: entry.kind, status, scope: entry.scopeName, rule, added };
    })
    .immediate();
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

/** `ctxd review --archive <ref> --yes`: archive a flagged entry. */
export function reviewArchive(ctx: WriteContext, ref: string): { ref: string; status: "archived" } {
  return archiveEntry(ctx, requireFlaggedEntry(ctx, ref));
}
