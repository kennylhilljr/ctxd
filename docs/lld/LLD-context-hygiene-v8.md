# ctxd LLD: Context Hygiene (v8)

| | |
|---|---|
| **Status** | Draft v8 |
| **Date** | 2026-12-23 |
| **Layer** | L4 low-level design |
| **Parent** | [Spec v12](../spec/SPEC-v12.md) section 7.6 |
| **Implements** | [Context hygiene](../prd/components/PRD-context-hygiene-v3.md) (CH-1 to CH-12) |
| **Owner** | A (agent-generated) by persona `component-designer`; human review at Gate 3 for contracts, persisted schema and access paths |
| **Code** | `src/hygiene/`, `src/store/purge.ts`, `src/store/rollback.ts` |
| **Moved from** | Spec v9 section 7.6 |
| **Supersedes** | [LLD: Context hygiene v7](LLD-context-hygiene-v7.md); v8 keeps every purge event's own payload: the history erasure rewrites every stored event of the entry except purge events, so a replay of two concurrent purges keeps the later purge's fingerprint and HLC, and a second rebuild agrees with the first (7.6.6; #356). [v7](LLD-context-hygiene-v7.md) keeps a purged entry out of every batch: quarantine and scope rollback never select a purged entry, and revert and release write no event for a member purged after its batch opened, so the purging node never quarantines, tombstones or restores a stub that every peer keeps archived (7.6.2 to 7.6.6; #360). [v6](LLD-context-hygiene-v6.md) makes a purge terminal for flag and status writes too: a flag or status change on a purged entry is rejected as not found, as an update and a claim are, so the purging node cannot flag or move a stub that every peer keeps archived (7.6.1, 7.6.6; #355). [v5](LLD-context-hygiene-v5.md) made a winning purge also delete a claimed task's lease, its claim siblings and every overlap pair that names it, so a rebuilt node, and one that first receives the task after the purge, match one that kept it (7.6.6; #354). [v4](LLD-context-hygiene-v4.md) made a winning purge delete the entry's flag rows and its status and content conflict siblings, and reset every remaining column of the stub row, so a rebuilt node matches one that was not rebuilt (7.6.1, 7.6.6; #340). [v3](LLD-context-hygiene-v3.md) added step 6 to 7.6.6: after a local purge, and once after a pull that applied a purge, the node scrubs the purged bytes from the live database file and its write-ahead log (#252); the rest is unchanged. v2 revised 7.6.6 over [v1](LLD-context-hygiene-v1.md): a slug derived from the title is content, so a purge replaces it with a neutral placeholder in the stub and the purge event (#204, #205) |

Section numbers are the Spec's own (for example 9.1), unchanged from Spec v9, so references in code comments, PRDs and AGENTS.md still resolve. Detail here is normative; [Spec v12](../spec/SPEC-v12.md) states the system-level design.

### 7.6 Cleanup operations

Implements [PRD-context-hygiene-v3](../prd/components/PRD-context-hygiene-v3.md). All of these are events that replicate and converge like any other, except where purge says otherwise.

#### 7.6.1 Flag and unflag

- **`flag`** (status part): any client with any access to the entry's scope (including `read`), or the human client.
  - It appends a `flags` row, records `status_before`, and sets status `flagged`.
  - An entry already flagged gets an additional flag row; its status is unchanged.
  - With `problem = unsafe`, search excludes the entry until it is resolved.
  - A purged entry cannot be flagged: the flag is rejected as not found (7.6.6).
- **`unflag`** (human only): restores `status_before` and closes all open flags on the entry with the resolution `unflagged`. Edit, supersede and archive also close open flags with that action as the resolution. A purge deletes the entry's flag rows (7.6.6).

#### 7.6.2 Quarantine

`ctxd quarantine` (human only) takes a selector: `--client`, `--session`, `--since`, `--until` and `--scope`, with at least one of client or session.

1. **Select events.** Events in the window matching the selector, on content, relations and status parts. Events of a purged entry are never selected (7.6.6): a purge keeps them with stripped payloads, and a quarantine event on the stub is one every peer strips. A selector that matches only purged entries matches nothing.
2. **Group them.** Group the selected events by entry into `batch_members`, noting whether each entry was created inside the window.
3. **Hide the entries.** Append a `quarantine` event per entry (status part), recording `status_before` and setting `quarantined`.
4. **Suspend claims.** Active claims by the selected client in the affected scopes are marked suspended: they no longer block other agents, and overlaps ignore them.

#### 7.6.3 Revert

Revert applies per batch or per entry.

- **Created in the window:** a `delete` event (tombstone).
- **Edited in the window:**
  - **Content:** an `update` event restoring the content part to its value just before `first_event`, taken from the earliest selected event's `prev`.
  - **Relations:** `unrelate` events for links added in the window.
  - **Status:** restored to `status_before`.
- **Later edits by other sources.** If an event *after* the window from another source touched the same part, the entry is not reverted. Instead it becomes `conflicted`, with the would-be reverted content stored as a sibling, and the member outcome is `conflict`.
- **Claims.** Suspended claims are released with `changed_files` unknown.
- **Batch state.** The batch moves to `reverted`, or to `partial` when some members are released instead.
- **Purged since.** A member whose entry was purged after the batch opened gets no event (no tombstone, restore, `unrelate`, conflict status or sibling), since peers strip every one of them; its outcome is `reverted`, as for a member whose entry is gone (7.6.6).

#### 7.6.4 Release

`unquarantine` events restore each member's `status_before`; suspended claims resume; the batch moves to `released` (or `partial`). A member whose entry was purged after the batch opened gets no event, since the purge archived it; its outcome is `released` (7.6.6). Residual: a stub that an older version quarantined after its purge is not moved back by release or revert, so it can stay `quarantined` on that node; nothing reads a purged entry's status to decide behavior (7.6.6).

#### 7.6.5 Scope rollback

`ctxd scope rollback <scope> --to <time>` creates a `rollback` batch: all events in the scope after `<time>` from every source, selected and reverted as in 7.6.2 and 7.6.3 in one step, so a purged entry is neither previewed nor selected. A preview (entry count, diff summary) is printed first, and confirmation is required.

#### 7.6.6 Purge

`ctxd purge <ref> --reason <text>` (human only, confirmed). It appends a `purge` event (meta part) carrying the entry id, the reason, the fingerprint (SHA-256 of the canonical content being removed), the entry's `scope_id` and `kind` as of purge time, and a `slug` that is the neutral placeholder `purged-<entry_id lowercased>`, never the live slug. Carrying the latter three turns applying a purge into a reconstruction, not just an edit: it needs nothing else from the entry's prior history to produce the stub row, which matters because step 2 below neuters that prior history, including the create event that would otherwise supply them. Applying a purge, on the originating node and on every node that receives it:

1. **Erase content in place, as an upsert.** In one transaction, upsert the `entries` row keyed on `entry_id`: `title = '[purged]'`, empty `summary`, `body` and `tags`, `purged_at` and `purge_fingerprint` set, `scope_id`/`kind` from the event's payload, and `slug` set to the placeholder `purged-<entry_id lowercased>` derived from the entry id (see Slug below). This reconstructs the row from nothing when it is not already present (for example mid-rebuild, after the create event replayed neutered per step 2), and normalizes every placeholder field (`content_rev`, `content_version`, `status`, `status_rev`, `relations_rev`, `created_by`, `updated_by`, `created_hlc`, `updated_hlc`) to values derived from the purge event itself either way, and clears `status_before`, `review_after`, `approved_by`, `approved_hlc`, `significance`, `skill_name`, `supersedes`, `confirmed_by_user` and `origin` to the values a reconstructed row has, so the row materializes identically regardless of replay order (the general convergence property, 7.3). `status` becomes `archived`; nothing reads a purged entry's status to decide behavior; `context_get` and search both key off `purged_at` instead. Delete the FTS row and any vector rows. Remove the entry's relations, and mark relations targeting it as `[purged]`.
2. **Erase history.** Rewrite `payload` and `prev` of every stored event for that entry, except purge events, to `{"purged": true}`. No purge event's payload is rewritten, neither the one being applied nor a concurrent one: each records its own fingerprint, and a replay (a rebuild or a schema migration) already has the later of two concurrent purges in the log, so stripping it would make the next rebuild fall back to the earlier purge's fingerprint and HLC and drop the later reinsertion block (#356). Event ids, sequence numbers and HLCs are kept, so sync cursors stay valid. This is the only operation that rewrites stored events. (With signed events in M6, signatures cover a payload hash that the purge keeps, so verification still passes.)
3. **Strip late arrivals.** When a node later receives any event other than a purge for a purged entry (from a peer that was offline), it stores the event with its payload replaced by `{"purged": true}` before applying it, so the content never lands.
4. **Block reinsertion.** Writes whose content fingerprint matches a recorded purge fingerprint are rejected with `VALIDATION` ("this content was purged").
5. **Backups.** `--rewrite-backups` makes a fresh encrypted backup and deletes older ones after confirmation. Otherwise older backups expire on their normal schedule.
6. **Scrub the live file.** Every database connection runs with `PRAGMA secure_delete = ON`, so the rows a purge deletes or rewrites are zeroed in place. After a local purge, and once after a pull that applied a purge, the node merges the search index (FTS5 `optimize`), which drops the deleted tokens, and runs `wal_checkpoint(TRUNCATE)`, so neither the database file nor the write-ahead log keeps the purged bytes. If another connection blocks the checkpoint, the zeroed pages reach the main file at the next checkpoint, and older WAL frames keep the old bytes until the WAL is reused from its start or deleted when the last connection closes. A pull runs the scrub even when a later page fails, and a scrub failure does not fail the pull; a failed scrub is made good by the next one, since every scrub merges the whole index. Sealed pool databases are encrypted at rest and are not scrubbed this way.

**Slug.** A slug derived from the title (4.2) is content: it carries words of the purged title. On purge, the stub's slug and the purge event's `slug` field are both the neutral placeholder `purged-<entry_id lowercased>` (33 characters, a valid slug, unique per entry). It is the same for every kind; a journal fragment becomes `#purged-<entry_id lowercased>`.

- Applying a purge ignores the incoming `payload.slug` and always derives the placeholder from the entry id. Purge events from older nodes, and purge events already stored in a log, that still carry the title slug are accepted (rejecting them would break convergence) and produce the same stub as new ones.
- "Fixed at create" (4.2) applies to live entries only. A purged entry's ctxd:// path moves to the placeholder path.
- The Markdown mirror (12.1) does not mirror purged entries. It deletes the old file by its tracked path, or, for a file written but never tracked, by the `ref` in the file anywhere in the entry's scope folder. It never renames the file to the placeholder name.
- Schema version 27 rewrites the slug of every entry already purged when a database is upgraded.
- Residual: purge events stored before this change keep the title slug in their own payload. Only a purge rewrites stored events, and a purge event's own payload is not rewritten, so those old payloads stay as they are on every node and in backups.
- Residual: a purge event whose payload an older version stripped during a replay of two concurrent purges (#356) is not restored, so that node's reinsertion block covers only the earlier purge's fingerprint.
- Residual: pages freed before secure_delete was on (by a version older than this one) keep their old bytes until a `VACUUM`. Step 6 zeroes only what is freed from then on, and the FTS merge in step 6 frees and zeroes the old index segments themselves.

**Derived rows.** The winning purge deletes the entry's `flags` rows, open or closed, its status siblings with reason `lww`, and its content siblings with reason `lww` or `conflict`, on the live path and in a replay alike. All of them derive from events the purge strips, so a rebuild cannot recreate them, and a node that first receives the entry after the purge never had them. A flag's reason is free text about the content, so it goes with the content. For a task, the purge also deletes its `leases` row, its claim siblings and every `claim_overlaps` pair that names it (#354): they derive from the claim events the purge strips, so a lease left behind would hold or overlap other claims on a node that kept it but not on one that rebuilt. A claim that names a purged task is rejected as not found, as an update to a purged entry is, since peers strip that claim event and the lease would come back on the purging node only. A flag, and any status change (archive, restore, a tidy action or a status edit in the Markdown mirror), on a purged entry is rejected as not found the same way, and a new entry that names a purged entry in `supersedes` is rejected as a target not found (#355): peers strip those events too, so the purging node alone would hold a flagged entry with a flag row, its free-text reason and an open flag signal, and a rebuild would keep the difference. Confirming a mirror archive request for an entry purged since only drops the request, since the purge already archived it. Quarantine and scope rollback never select a purged entry, and revert and release write no event for a member purged after its batch opened (7.6.2 to 7.6.5, #360), for the same reason. `revert-conflict` siblings are not touched. There is no schema change; rows of entries purged by an older version stay until `ctxd rebuild` runs on that node.

**Rebuild.** `ctxd rebuild` replays every event from scratch (14). Because step 1 above is an upsert driven entirely by the purge event's own payload and the entry id, a rebuild after a purge reproduces the purged entry's stub row exactly as it was before the rebuild, in any event order: the entry is never absent from `entries`. The entry's flag rows and conflict siblings are absent both before and after the rebuild.

#### 7.6.7 Review-by and tidy

- **`review_after`** is set at creation from per-kind defaults ([Knowledge model](../prd/components/PRD-knowledge-model-v4.md) 3.1), or explicitly.
- **`ctxd tidy`** reads local `read_stats` and entries. It proposes one action per finding (archive, review, merge, or close a flag) and applies only the ones I confirm, as ordinary events.
