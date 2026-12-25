# ctxd LLD: Claims and Write Intent (v3)

| | |
|---|---|
| **Status** | Draft v3 |
| **Date** | 2026-12-25 |
| **Layer** | L4 low-level design |
| **Parent** | [Spec v12](../spec/SPEC-v12.md) section 7.5 |
| **Implements** | [Claims and write intent](../prd/components/PRD-claims-v4.md) (CL-1 to CL-14) |
| **Owner** | A (agent-generated) by persona `component-designer`; human review at Gate 3 for contracts, persisted schema and access paths |
| **Code** | `src/claims/`, `src/store/claim.ts`, `src/store/materialize.ts`, `src/cli/hook.ts`, `src/hooks/writeMoments.ts` and `src/sync/apply.ts` (7.5.7) |
| **Moved from** | Spec v9 section 7.5 |
| **Supersedes** | [v2](LLD-claims-v2.md); v3 replaces 7.5.3's renewal by activity: a tool call in the holding session now extends `expires_at` (CL-8, #383), and 7.5.7 says how such a renewal syncs |

Section numbers are the Spec's own (for example 9.1), unchanged from Spec v9, so references in code comments, PRDs and AGENTS.md still resolve. Detail here is normative; [Spec v10](../spec/SPEC-v10.md) states the system-level design.

### 7.5 Claim semantics

Implements [PRD-claims-v4](../prd/components/PRD-claims-v4.md). Claims are events in the task entry's history (`op` `claim` or `release`); the `leases` table is materialized from them.

#### 7.5.1 Write intent normalization

Each pattern in `paths` is validated and normalized without touching the filesystem. Invalid input fails the whole claim with `VALIDATION`.

| Rule | Detail |
|---|---|
| Type and size | Non-empty string, at most 512 bytes; at most 50 patterns per claim |
| Characters | No control characters (U+0000 to U+001F, U+007F) |
| Repository-relative | Reject a leading `/` or `\`, and Windows drive prefixes such as `C:` |
| No escape | Reject any `..` segment |
| No negation | Reject a leading `!` |
| Separators | `\` becomes `/`; empty and `.` segments are removed; trailing `/` is removed |
| Glob syntax | `*` (within a segment), `**` (any depth), `?` (one character). Braces and character classes are rejected in v2 to keep matching predictable |
| Meaning | A pattern without glob characters denotes exactly one file; directories are written as `dir/**` |
| Duplicates | Removed after normalization; the stored list is sorted |
| Omitted vs. empty | `paths` omitted: stored as NULL ("unknown"). `paths: []`: "no file writes" |

#### 7.5.2 Overlap test

Two normalized patterns **may overlap** when:

1. they are identical, or
2. at least one contains a glob character, and their literal prefixes (the segments before the first segment containing a glob character) agree on every segment the two prefixes share.

Two distinct literal paths never overlap. The test is deliberately conservative: it can report overlaps that real files would not produce, but it never misses one. It is a pure function of the two patterns, so every node computes the same result.

Two claims overlap if any pattern pair overlaps. A claim with unknown intent (NULL) is reported as `intent_unknown` alongside overlaps, not as an overlap. A claim with `[]` overlaps nothing.

#### 7.5.3 Claim procedure

`context_claim` with `action: "claim"`:

1. **Normalize** `paths` (7.5.1). Resolve or create the task entry from `task_id` or `title`.
2. **The task is already claimed.** Check the existing lease:
   - **Active, same holder:** renewal. Extend `expires_at`, update `paths` if given, and return the lease.
   - **Active, another holder:** return `CLAIM_HELD` with holder and expiry.
   - **Expired (`now > expires_at`) and `take_over` not set:** return `CLAIM_STALE` with the facts in 7.5.5.
   - **Expired and `take_over: true`:** proceed. The old lease moves to `taken_over`, with `taken_over_by` set.
3. **Overlap check.** Compute overlaps against every other `active` lease in the scope.
4. **Apply the scope's `intent_policy`:**

| Policy | Overlaps found |
|---|---|
| `observe` | Grant; record `claim_overlaps` rows; return `overlaps` |
| `warn` | Grant; record rows; return `overlaps` with the instruction text "Tell the user before proceeding" |
| `strict` | Refuse with `CLAIM_OVERLAP` listing the overlapping claims; nothing is written. The `human` client may override with `take_over: true` |

5. **Record.** Append the claim event, recording `base_head` from the session's latest checkpoint (when known) and `session_ref`.
6. **Return** `{lease, overlaps, intent_unknown}`.

**Renewal by activity.** A tool call in the session that holds a claim keeps it alive. The PostToolUse hook renews, for its own `session_ref`, every claim that meets all of these:

| Condition | Detail |
|---|---|
| Holder | The lease's `session_ref` is the hook's session and `holder` is its client. A claim made without `session` is never renewed |
| Live | State `active`, not suspended (7.6.2), and `now <= expires_at`. An expired, released, lost or taken-over claim is never revived |
| Due | Less than half of the claim's TTL is left, so a claim is renewed at most once per half TTL |
| Local | The claim event originated on this node |
| Access | The client still has `propose` on the scope |

A renewal is a `claim` event with `parentRevs: []` whose payload repeats the claim's (`holder`, `paths`, `ttl_minutes`, `session_ref`, `base_head`) and adds `renewal_of`, the `claim_hlc` it extends. Applying it sets `expires_at` to the renewal's HLC time plus the claim's TTL and updates `last_activity_hlc` of an active lease. It changes nothing else: `claim_hlc` and `claim_event` stay, so the facts counted since the claim (7.5.4, 7.5.5) keep their baseline.

The installed PostToolUse matcher is Bash only (9.4, 9.5), so with the installed configuration it is Bash calls that renew. Renewal runs after the event's own handler (the commit journal, 9.2), so it only uses time that handler left. One call renews at most 20 claims, soonest expiry first, each in its own transaction. Claims in a scope the client lost access to are left out before that limit, and a claim that cannot be renewed does not count toward it, so neither holds back the claims after it. Before each scope's access check, each page of claims and each claim the hook checks that its budget still has room for a lock wait and the exit reserve, and stops otherwise; the rest wait for the next tool call. Expiry is checked again under the write lock and against the renewal event's own HLC, so a claim that expires during the batch gets no event. A failed renewal is ignored: the hook still exits 0. The `claims.activity_renewal` flag switches this off. A `context_write` or `context_handoff` that references the task does not renew by itself; an explicit re-claim still renews as in step 2.

#### 7.5.4 Release and drift audit

`context_claim` with `action: "release"`, by the holder or the `human` client:

1. **Determine `changed_files`:**
   - **Agent-supplied:** if `changed_files` is given, use it after normalizing each path with the 7.5.1 rules (literal paths only).
   - **Derived from git:** otherwise, use the hook-recorded git facts for the holder's sessions since the claim. That is the union of files in commit pointers recorded by the PostToolUse hook (7.5.6), plus the working-tree changes in the latest PreCompact, Stop or SessionEnd checkpoint, relative to `base_head`.
   - **No git facts:** if neither exists, record `changed_files: null` (unknown).
2. **Compute drift.** If the lease has known `paths` and `changed_files` is known, drift is the set of changed files that match no declared pattern. Matching uses the 7.5.1 glob semantics, anchored to the full path. With unknown intent, no drift is computed and the release notes `intent_unknown`.
3. **Record.** Append the release event, and set state to `released`, `released_at`, `changed_files` and `drift`. Both lists are bounded to 200 paths, with a count of any omitted.
4. **Apply the policy:**
   - **Any drift:** add a notice to the scope's next briefs.
   - **`strict` and non-empty drift:** list the release in `ctxd review` under "Drift."
5. **Never touch the repository.** ctxd does not revert, block or modify files.

**Mechanical release.** When a session ends (SessionEnd for Claude Code, or a Stop hook that sees the session closing for Codex) and the session's client still holds an active lease whose work is committed (`HEAD` changed since `base_head` and the working tree is clean), the hook releases it with derived `changed_files`. Otherwise the lease stays active until it expires. This behavior is configurable per scope (PRD Q9).

#### 7.5.5 Stale-claim facts

`CLAIM_STALE` details include:

| Field | Source |
|---|---|
| `holder`, `claimed_at`, `expired_at` | Lease |
| `last_activity` | Latest event by the holder in the scope (time and kind) |
| `holder_session_state` | Last known state of the holder's session from `sessions` (`active`, `compacting`, `idle`, `ended` or `unknown`) |
| `handoffs_since_claim` | Up to 3 handoffs by the holder since `claim_hlc` (id, title, time) |
| `commits_since_claim` | Up to 10 commit pointers by the holder since `claim_hlc` (sha, subject), read from the local `commits` table (7.5.6) |
| `paths` | The stale claim's write intent |
| `guidance` | "Check whether this work is already done before taking over. Retry with take_over: true to proceed." |

A takeover appends a claim event that references the previous lease's claim event. The previous holder receives a brief notice: "Your claim on <task> was taken over by <client> at <time>."

#### 7.5.6 Commit facts

A local, non-replicated `commits` table (4) records one row per `(sha, scope_id)` for every successful `git commit` the PostToolUse hook observes (9.2): `session_ref`, the commit subject, the JSON array of changed files, the authoring `client_id` and the timestamp. It exists to answer 7.5.4's and 7.5.5's "commits since this claim" questions directly from local state, without replaying the event log or shelling out to git again.

Commit facts and the mechanical `journal` entry 9.2 describes for the same commit are two separate records of the same event, written together by the same hook call: the `commits` row is a query-friendly local cache, and the journal entry (with its `points_to commit:<sha>` link) is the replicated, user-visible record. Writing the hook that populates `commits` and the matching journal entry is M2 work; this revision only adds the table.

#### 7.5.7 Claim lineage and forks at sync

Each `claim` and `release` event records what it observed in `parentRevs`, which is already part of the event (Spec 7.1): a claim names the `claim_hlc` of the lease row the node held for the task when it claimed (active or closed), and `[]` when it had none; a release names the `claim_hlc` it releases. Following each claim's parent from the current lease's `claim_event` back to a claim with `[]` gives the task's **lineage** on that node. No event field is added, so events from older peers apply unchanged, and older peers keep applying new events the way they do today. An older peer still decides a fork by arrival order, so a fork converges on every node once all of them run this version; a lease that already diverged before the upgrade converges after `ctxd rebuild`.

A **fork** is two claims naming the same parent. It happens when a node that has not seen a continuation makes another one: the holder renews its claim while, on another node, the `human` client releases that claim through the override (7.5.4) and then reclaims the task. Both claims name the holder's claim as parent. Applying an incoming replicated claim:

| Incoming claim | Decision |
|---|---|
| No lease row for the task, `parentRevs` empty | Fast-forward: a fresh claim |
| `parentRevs` names the current lease's `claim_hlc` | Fast-forward: a renewal, take-over or reclaim of the current lease |
| `parentRevs` empty (or naming more than one claim, which no current client writes) while a lease row exists | Concurrent with the whole history: the earliest `claim_hlc` the task has ever had wins (`earliest_claim_hlc`, Spec 7.4) |
| `parentRevs` names a claim this node has not applied | Deferred (`materialized = 0`) and decided again whenever another event for the task materializes, the same as a release whose target has not arrived. Pull order (Spec 7.1) delivers each origin in order, not causal order across origins, so judging it before its parent arrives could pick the wrong side of a fork, and a decided fork is never revisited |
| `parentRevs` names an applied claim on the current lineage that already has a different child | A fork: the incoming claim wins only if its `claim_hlc` is earlier than that child's. The winner becomes the lease; the evicted head is recorded in `entry_siblings` with reason `lost`, as for any lost claim |
| `parentRevs` names an applied claim not on the current lineage | That branch already lost a fork, so the incoming claim loses too and is recorded as `lost` |

A release naming a claim other than the current lease's `claim_hlc` stays a no-op once that claim has been applied (it was released on a branch that a later claim continued or that lost a fork), and is deferred until then. Two releases of the same current claim keep 7.4's rule: the later release's details win.

**Why this converges.** At each fork the earlier `claim_hlc` wins (Spec 7.4's rule, applied between the two continuations of one parent instead of only between claims with no parent), so the outcome at a fork depends only on the two claims, not on which arrived first. A branch that loses a fork never wins later: any claim arriving afterwards at the same fork is compared with the winner, which is already earlier than the loser. Every node therefore keeps the same lineage once it holds the same events, and `ctxd rebuild`, replaying the log in `hlc` order through the same rules, reaches the same lease. The N-node partition property suite includes `release` (with cross-origin human releases) in its random operations to check this (CL-AC-6).

**Automatic renewals.** A renewal by activity (7.5.3) is not part of the lineage: no claim or release ever names it as a parent, and the table above does not apply to it. It extends the lease only while the lease's `claim_hlc` equals its `renewal_of`, and only when it comes from the claim event's own session (not null), client, scope and origin node, repeats the claim's `holder`, `paths`, `ttl_minutes`, `session_ref` and `base_head`, its HLC is later than the claim's, and its HLC time is not past the expiry reached by the claim and its earlier valid renewals. Any other renewal is stored and ignored. So it never beats a release, a take-over or a reclaim: a take-over or reclaim gives the lease another `claim_hlc`, and a release keeps its state whatever expiry the row shows. A renewal that arrives before its claim is stored and counted when that claim becomes the lease. The expiry is always one TTL after the last extension that counted (the claim or a renewal), whatever order the renewals arrive in. A renewal older than that extension therefore changes nothing. Any other renewal continues from the current `expires_at`, through stored later renewals that it makes count. Neither case reads the renewals before it, so the cost in a hook does not grow with the number of past renewals, and an ignored event cannot force a replay. This holds on every node, and `ctxd rebuild` reaches the same row.

A peer running an earlier version reads a renewal as a claim with no parent that is later than the task's earliest claim: it keeps its lease, does not extend it, and records a `lost` sibling on the task. It may then treat the claim as expired when an upgraded node does not. After upgrading, `ctxd rebuild` applies the stored renewals.
