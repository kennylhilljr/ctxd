# ctxd LLD: Replication (v19)

| | |
|---|---|
| **Status** | Draft v19 |
| **Date** | 2026-12-24 |
| **Layer** | L4 low-level design |
| **Parent** | [Spec v12](../spec/SPEC-v12.md) section 7 |
| **Implements** | [Replication and offline work](../prd/components/PRD-replication-v10.md) (RP-1 to RP-20); signed events from [Trust and safety](../prd/components/PRD-trust-safety-v5.md); FF-AC-5 from [Feature flags](../prd/components/PRD-feature-flags-v4.md) |
| **Owner** | A (agent-generated) by persona `component-designer`, with 7.1's peer authentication and 7.7's peer binding and pairing reviewed by `security-reviewer` (review record below each); human review at Gate 3 for contracts, persisted schema and access paths |
| **Code** | `src/sync/`, `src/store/materialize.ts`, `src/store/status-history.ts`, `src/store/event-author.ts`, `src/store/hlc.ts`, `src/security/event-signatures.ts`, `src/sealed/store.ts` (signing pin) |
| **Moved from** | Spec v9 sections 7.1 to 7.4 and 7.7 |
| **Supersedes** | [v18](LLD-replication-v18.md); v19 applies pool replication defaults to the policy filter, tracks what they withhold so it is sent once they are lifted, also through relays, announces a purge in a withheld scope without its payload and passes that notice on through relays, drops a page whose cursor has moved since it was requested, and records claim overlaps under the policy in force at the later claim (7.1, 7.2, 7.4, PA-8, [#378](https://github.com/kennylhilljr/ctxd/issues/378)); v18 makes a winning purge also delete a claimed task's lease, its claim siblings and its overlap pairs, which a rebuild cannot re-derive from the stripped claim events (7.4.2, #354); v17 makes a winning purge delete the entry's flag rows and status siblings as well as its content siblings, so a rebuilt node matches one that was not rebuilt (7.4.2, 7.4.3, #340); v16 decides a content conflict by the same fork choice as the status part, so every node records the same content losers for an edit chain, and merges the winner over its own parent; it derives the `conflicted` status from the content conflict siblings and the winning status history instead of writing it when the conflict is detected, so it no longer depends on whether a status event arrived first, and `resolve` records the losers it settles in `resolves_siblings` (7.4, 7.4.3, #322); v15 puts every event that moves `status_rev` (`status`, the review_after-only status event, `flag`, `unflag`, `resolve`, `quarantine`, `unquarantine` and content-part `delete`) through 7.4's status rule, decides a fork by the first event each branch took after it, materializes a winner over its own causal parent, keeps a losing flag's row and a losing quarantine's batch records, and derives flag closures from the winning history, so these events converge whatever the delivery order (7.4.2, #253); v14 applies each pull page in one main-database transaction and refreshes signals once per touched scope per page instead of once per event, so a large pull no longer costs events times entries; the page's events, signals and `through` commit together (7.1, 7.3, #270); v13 holds a replicated event whose hlc is more than 24 hours ahead of the receiving node's wall clock in `sync_rejections` (reason `hlc_ahead`), retries it on every later pull and applies it once the clock is within the bound, so no such event is stored any more; `ctxd doctor` names held events and events stored ahead before this version (7.1, 7.3, #250); v12 has a sealed pool opened beside a main database in memory reconcile this node's pin against the key the process holds in memory, since such a node writes no key file (7.7, #241); v11 decides 7.4's status rule from an author class carried in each event instead of the receiving node's own `clients` table, so nodes with different human clients converge, and replays the log at schema 29 to repair status already materialized under the old rule (7.4.1, #198); v10 makes every local event allocate its hlc after the largest one stored, so a slow or restarted node never writes an event that sorts before one it causally follows, and rebuild agrees with live apply under clock skew (7.3, #206); v9 traces 7.1's outgoing peer token to RP-19 (criteria RP-AC-13 to RP-AC-16) and 7.7's key pairing to RP-20 (RP-AC-17 to RP-AC-21) from [PRD Replication v9](../prd/components/PRD-replication-v9.md), corrects 7.7's statement that a key is pinned on first verification (no key is ever pinned from the network), points its links at the current Claims, MCP server and Replication PRD versions, and records the `security-reviewer` review of 7.1 and 7.7 (#110); that text was first written into v6 in place and is moved here (#187); v8 keeps this node's signing pin in the main database for writes into a sealed pool too (7.7, #134); v7 adds `ctxd status` to the places that report an active unbound peer (7.7, #136); v6 lets a key-bound peer deliver its own unsigned events from before it began signing, below the signature cutoff it serves signed on `POST /v1/pull` (7.1, 7.7), by the owner's decision on #113; v5 kept a node signing once its key is pinned (#130) |

Section numbers are the Spec's own (for example 9.1), unchanged from Spec v9, so references in code comments, PRDs and AGENTS.md still resolve. Detail here is normative; [Spec v11](../spec/SPEC-v11.md) states the system-level design.

## 7. Replication

Claim semantics (7.5) are in [LLD: Claims](LLD-claims-v2.md); cleanup operations (7.6) are in [LLD: Context hygiene](LLD-context-hygiene-v2.md).

### 7.1 Protocol

- **Endpoint:** `POST /v1/pull`, served on the sync listener and reachable only through `tailscale serve`. Body size, bad JSON, timeouts and internal errors follow [LLD: MCP server](LLD-mcp-server-v3.md) 8.3.1.
- **Request:** `{ "node": "<requesting node_id>", "vector": { "<origin_node>": <through_seq>, ... }, "limit": 500, "withheld": [{ "scope": "<scope_id>", "origin": "<origin_node>", "from": <seq> }, ...], "late": <id> }`; `withheld` and `late` serve catching up under pool replication defaults (7.2)
- **Response:** `{ "events": [...], "through": { "<origin_node>": <seq>, ... }, "more": true|false, "withheld": [...], "resumed": [...], "late": <id>, "purge_notices": [...], "signing": { ... } }`; `withheld`, `resumed`, `late` and `purge_notices` are present only when there is something to report (7.2); `signing`, the serving node's signed signature cutoff, is present only once that node has signed (7.7, #113)
- **What the server returns:** events where `origin_seq > vector[origin]`, ordered by `(origin_node, origin_seq)`, filtered by the replication policy for the requesting node (7.2).
- **How `through` works:** it reports the highest seq the server *considered* per origin, including filtered events. The puller can therefore advance past events it is not allowed to receive without seeing a gap.
- **Served watermark:** after serving a page, the handler records, per origin, the highest `origin_seq` served to the requesting peer in `peer_watermarks` (`recordServedThrough`), never lowering an existing value. Pull itself stays stateless for correctness; the watermark is for reporting only (W3).
- **Relaying:** a node serves events from every origin it holds, not just its own, so replication works through the hub.
- **Puller loop:**
  1. Retry the items kept in `sync_rejections` for this peer (below); a row is deleted once its item applies.
  2. Apply each event idempotently; `event_id` is unique, so duplicates are ignored.
  3. Store `through` in `sync_state`, `withheld` and `resumed` in `sync_withheld`, and `late` in `sync_late`. If another pull moved the cursor meanwhile, drop the page before step 2 and ask again (7.2). After the last page, store and apply its purge notices (7.2).
  4. Repeat while `more` is true.
- **Page batches (#270):** step 1, and steps 2 and 3 for each page together with adopting the page's signature cutoff (7.7), each run as one transaction on the main database, opened only after the page's response is fully read, so no transaction is held across a fetch. Each event applies inside it under its own savepoint, so a refused event still rolls back alone and is recorded as before. Instead of refreshing its scope's `signals` (Spec 11.4) as it applies, each event adds its scope to a set owned by the batch, including events a cutoff retry or a deferred-event retry (7.3) materializes; before the commit each collected scope is recomputed once. The recompute reads only current entries, relations and flags, so the rows equal those a refresh after every event would leave. A failure in it rolls back the whole batch, `through` included, so the page is fetched again on the next pull and never leaves signals behind its events; like a database failure, it aborts the pull rather than being recorded as the rejection of one event. A page of already-known or only deferred events refreshes nothing. An item for a sealed pool applies in that pool's own database, which commits separately, so it keeps refreshing per event there. Apply called on its own, outside a pull, still refreshes at once; the local write path (6) collects the scopes of its events the same way and refreshes each once before its transaction commits. `npm run bench:signals` measures the difference on a large history and checks that both paths derive identical signals.
- **Rejected events (#74, RP-5, RP-8, RP-AC-8):** an event that fails to apply (a bad signature, a peer-binding refusal under 7.7, a validation in apply, a sealed envelope that won't decrypt, a malformed item) is recorded in `sync_rejections` with its reason and the item as received (a sealed item stays its ciphertext envelope), and the loop moves on, so `through` still advances and one bad event cannot stall replication from that peer. Kept items are retried on every later pull, since some failures heal on their own (an origin key pinned later, a sealed pool key or store that arrives later), and the row is deleted once its item applies. An item for an entry already purged here is recorded without the item. A purge applied by a pull, or replayed into a sealed pool, deletes the rejection rows for its entry; a sealed envelope that never decrypted has no known entry and stays ciphertext, and if it later decrypts for a purged entry, apply stores it already purged (7.6.6). A failure of the local database itself (any SQLite error other than a constraint violation: busy, locked, full, I/O) is not a rejection: it aborts the pull without advancing `through`, so a sick database never causes good events to be skipped. Rejections show in `ctxd sync` output, in `ctxd status` detail and as a `ctxd doctor` check. An authentic event whose hlc is beyond the receive bound of 7.3 is one of these: it is held with reason `hlc_ahead physical_ms=<ms> skew_ms=<ms> limit_ms=<ms>`, the rest of the page applies and `through` advances past it, and the retry at the start of a later pull (one with no new events included) applies it once this node's wall clock is within the bound (#250).
- **Triggering:**
  - **Scheduled:** every `interval_seconds`.
  - **On reconnect:** when a peer becomes reachable again.
  - **On demand:** when a peer sends `POST /v1/notify` after local writes (debounced to 5 seconds).
- **Authentication:** each node holds a peer token for every peer, sent as a bearer token. The token a peer presents to us is stored as a hash (`incoming_token_hash`); the token we present to a peer lives only in the macOS Keychain, and `peers.outgoing_token` holds a reference to it (`keychain:<account>`), so the database and its backups carry no working credential. Raw values left by earlier versions move into the Keychain when `ctxd server`, `ctxd sync`, `ctxd node`, `ctxd pool enroll` or `ctxd backup` starts, and the same step drops the copy earlier versions wrote into pending `key-transfers/*.json` state files (a file it cannot rewrite is reported on stderr). This fails closed (#78): a raw value the Keychain cannot take (no `security` binary, a locked Keychain) is cleared from the database anyway, with its bytes zeroed, and the peer is named on stderr; a raw value is never used as a token, and `ctxd node add-peer --token` that cannot write the Keychain changes nothing and exits nonzero. A peer without a token in the Keychain is not pulled from until `ctxd node add-peer <peer> <url> --role <role> --token <token>` succeeds. A backup image never carries a raw value either. A database restored on another machine needs `ctxd node add-peer <peer> <url> --role <role> --token <token>` again before it can pull. Optionally (verify), the server also requires the Tailscale identity header that `tailscale serve` adds, and checks it against an allowlist. The outgoing token rules implement RP-19 (criteria RP-AC-13 to RP-AC-16); tests: `test/unit/peer-token.test.ts`. **Security review (#110):** `security-reviewer` reviewed this bullet against the code and found no P0 to P2 findings; its P3 findings on the token path were fixed in [#137](https://github.com/kennylhilljr/ctxd/issues/137).

### 7.2 Replication policy filter

| Scope replication | Sent to `home` nodes | Sent to `roaming` nodes |
|---|---|---|
| `all` | Yes | Yes |
| `home` | Yes | No |
| `local` | No | No |

Scope and client definitions replicate as metadata events in a reserved `_system` scope with replication `all`. Token hashes for client tokens do **not** replicate; each node issues its own client tokens.

**Pool defaults (PA-8, [#378](https://github.com/kennylhilljr/ctxd/issues/378)).** The filter uses the strictest of the scope's own replication and the defaults of every pool that grants it, evaluated on each request, in the order `all`, `home`, `local`. `_system` ignores pool defaults. Unlike a scope's own setting, a default can change, so an event it withholds is not dropped for good:

- **Withheld marks.** `through` still moves past a withheld event, since the acl event that lifts the default can come later from the same origin. The response names, in `withheld`, the first withheld event per scope and origin. The puller stores the lowest one in `sync_withheld` and sends its marks with every request.
- **Catching up.** Once the filter allows a marked scope again, the server first sends that scope's events of that origin from the mark up to the vector, within the page limit, then newer events. `resumed` moves the mark to the next event still to send, or clears it.
- **Relays.** An event can reach a node after it has served later events of the same origin to others: it was withheld from that node at first, or refused and applied on a retry. A pull that stores an event at or below any cursor the node holds for its origin lists it in `late_events`, numbered by arrival. A requester sends `late`, how far it has read that list (`sync_late`), and gets the listed events its vector has already passed, through the same filter. Doing so lists them on the requester too, so a gap closes along any chain of relays.
- **One cursor.** `through`, the marks and `late` are stored in the page's own transaction, so a lost response or a rolled back page is asked for again; duplicates are ignored by `event_id`. Pulls from one peer can overlap (a notify and a scheduled pull). A page is used only if the stored cursor is still the one its request was built from; otherwise it is dropped whole and the pull goes on from the stored cursor. A delayed response therefore never clears a newer mark or lowers `through`, and never stores an event above a gap this node has not recorded, which a node pulling from it could pass for good.
- **Purge notices.** A purge in a withheld scope must still reach every node that has the entry, but its payload holds a fingerprint and a reason, and nothing a requester sends shows that it has the entry: an event id, too, can have been passed on. So the purge event is withheld like the rest, and the last page carries, in `purge_notices`, each such purge without its payload and with the SHA-256 of the entry id in place of the id. It goes to every requester that the scope's own replication setting allows, and for a sealed pool only to enrolled nodes. What it shows a requester is that an entry of the scope was purged, when, and by which node and client.
  - **Sealed pools.** A notice for a scope of a sealed pool travels like that pool's events: encrypted with the pool key, as `{ sealed, pool_id, event_id, envelope }`. The `event_id` here is random and made up for that envelope, so the response shows only that there is a notice for the pool. A node keeps such notices in the pool's own encrypted file, never in the main database, and sealing a pool moves the notices of its scopes there. A notice that cannot be decrypted, or whose pool file cannot be opened, is not kept and counts as rejected; the peer sends it again on the next pull.
  - **Relays.** A puller keeps every notice in `purge_notices`, whether or not it has the entry, and sends them all on in its own last pages. They therefore pass through a node that never had the entry.
  - **Applying.** A notice erases content in the same transaction that stores it: every incoming event, on every page and in the opening retry of rejected items, is checked against the stored notices as it is applied, and so is an item that is refused and kept for a retry. A pull that fails later therefore leaves none of it behind. For entries the node already had, it hashes their ids at the end of the pull, after storing the last page's notices, and applies each notice that matches one. The purge event is stored with `payload_stripped = 1`, so a rebuild erases the entry too, and is never served as an event. Until the full event arrives, the fingerprint that blocks writing the content again comes from the node's own copy.
  - **Trust.** A notice needs what the purge event itself would need. The signature covers the entry id and the payload's hash, so a node that has the entry verifies it with the pinned key (7.7), without the payload. A key-bound peer may deliver an unsigned notice only from its own history before it signed; the exception for an event already stored does not apply, since a sealed notice would be a new event in the pool's own file. A notice that fails the check erases nothing, counts as rejected in the pull's result, and is tried again on the next pull, from whichever peer. For a sealed pool, `sealed_notice_retries` in the main database names the pools that may have such a notice, so that pull opens those files only; a pool that cannot be opened keeps its mark and does not stop the pull. The sealed file and the main database commit separately, so a pull marks each pool it has items for, in a commit of its own, before the batch that may write the pool's file. A peer that does not know the pool is sealed sends its notices unencrypted; the puller sorts those by its own grants once the last page's events are stored, then marks the pool and stores them in its file in a batch that follows. The last page checks every marked pool and clears the mark, in that page's transaction, only if no stored notice failed. A batch that is rolled back, or a pull that stops early, therefore leaves the mark, and the next pull from any peer checks the pool.
  - **Completion.** Once the default is lifted, the full event arrives like any withheld event. It must match the stored one and pass its own signature check; it then sets the payload, and the notice is deleted.
- **Older versions.** A puller from before this version keeps no marks, and a server ignores what it does not know. Such a puller also keeps no purge notices and passes none on, so it gets neither withheld history nor a purge in a withheld scope until it is upgraded; history it missed before that needs a pull from an empty cursor. Marks hold only a scope id, an origin and a seq, which acl events and `through` already show.

A default limits what is sent from then on; it does not withdraw content a peer already has.

### 7.3 Applying an event

Apply is per part. Let `E` be an incoming event for part `P` of entry `X`, with current head rev `H` for that part:

| Case | Condition | Action |
|---|---|---|
| Fast-forward | `E.parent_revs == [H]`, or `X` does not exist and `E.op == create` | Apply; `E.rev` becomes the head |
| Already known | `E.rev` is an ancestor of `H` | Record the event; no state change |
| Missing parent | `E.parent_revs` references an unknown rev | Hold in a pending queue until the parent arrives (bounded; alert after 24 hours) |
| Concurrent | Otherwise | Apply the conflict policy for part `P` and `X.kind` (7.4) |

Events for different parts of the same entry never interact: a status change and a content edit made concurrently both fast-forward their own part.

**Causal timestamps.** Every local event takes its hlc from `nextEventHlc` (`src/store/hlc.ts`): the node's clock merges the largest hlc stored in `events`, deferred (`materialized = 0`) events included, by the receive rule of 5, and the result is the event's hlc. Apply never feeds a clock directly; storing the remote event is what raises the bound. The maximum is read on every allocation through the `events_hlc` index ([LLD: Data model](LLD-data-model-v2.md) 4) and never cached, so a restarted process, several clocks in one process and an event pulled through another connection are all covered. A local event therefore sorts after every event it could have observed, including the peer events it continues: an update after pulling a create, or a release or reclaim naming a peer's claim. Live apply handles any order through deferral, but `ctxd rebuild` replays `ORDER BY hlc` without it, so without this rule a node whose wall clock runs behind a peer's could rebuild to a different state than it reached live. A replicated event rejected before it is stored does not raise the bound, and apply refuses, before storage, any event whose hlc is not canonical (`isCanonicalHlc`: lowercase fixed-width hex physical and counter, then a node id), recording it in `sync_rejections` like any other refused event; the allocator also steps over a malformed hlc already stored, so neither can make local writes fail. Neither does a stored hlc more than 24 hours ahead of this node's wall clock (`MAX_MERGED_HLC_AHEAD_MS`): that is far beyond real skew between nodes, and skipping it keeps a peer with a badly wrong clock from dragging every later local timestamp, and with it lease expiry, journal dates and cleanup windows, into the future. Causal order is guaranteed for skew up to that bound. **Receive bound (#250, RP-AC-1).** Apply also refuses, before storage, an event whose hlc physical time is more than `MAX_MERGED_HLC_AHEAD_MS` ahead of this node's wall clock (exactly at the bound passes). The check runs after signature verification, so only an authentic event is held for the clock; a forged one keeps its signature reason. The pull records the refusal in `sync_rejections` and retries it on every later pull (7.1), so the event is held, not lost: it applies once the clock is within the bound, and a local write after it then sorts after it. There is no switch for this, as there is none for signature verification: it is required receive validation, and switching it off would store events the allocator cannot order behind. With the bound in place, no new event beyond the merge bound is stored except stripped events for purged entries (below), so the allocator's skip above matters for events stored before it and for those; the skip is kept. An event already stored is still `already-known` when delivered again, and an event for an entry already purged here is stored stripped (7.6.6) rather than held, since a held row could not keep its item once the entry is purged. An entry purged here while one of its events is held deletes the held row (7.1) like any other rejection for it, so that event is never stored, not even stripped; the entry's content is gone either way. A chain of nodes can compound skew: a node may merge a stored hlc just inside the bound and stamp its own event there, and a receiver whose clock runs behind that node holds the event until its own clock catches up; it is held, never lost. `ctxd doctor` lists both held events and stored events beyond the bound ([LLD: Operations](LLD-operations-v7.md) 12). Events already stored out of causal order are not rewritten (only purge rewrites history, 7.6.6); repairing such a log is out of scope.

Because merging can stamp a local event ahead of this node's wall clock, a cleanup window that ends now (quarantine or rollback without `until`, 7.6) ends at the later of the wall clock and the physical time of the largest stored hlc within that 24 hour bound, so an event written a moment ago stays inside it. Revert's check for later edits by other sources (7.6.3) also counts any event that sorts after the batch's own `created_hlc`, so an edit made after the batch opened is caught even when it shares the cutoff's millisecond.

### 7.4 Conflict policies

Implements [PRD-replication-v10](../prd/components/PRD-replication-v10.md) section 5. Policies apply only when two events change the **same part** concurrently.

| Part and kind | Policy on concurrent updates |
|---|---|
| Content of `decision`, `handoff`, `pointer` | Immutable after creation, so content cannot conflict. |
| Status (all kinds) | A human-client event wins; otherwise the later HLC wins. The loser is kept as a sibling. Who counts as human is read from the event itself (7.4.1), never from the receiving node's `clients` table. Every event that moves `status_rev` is checked, not only `status` events, and the winner decides the whole status part (7.4.2). |
| Relations (all kinds) | Add-wins set keyed by `link_id`: every `relate` is kept; an `unrelate` removes only the `link_id` it names. Never conflicts. |
| Content of `status`, `brief` | Last writer wins by HLC, decided at the fork (7.4.3). The losing revs are stored in `entry_siblings` with reason `lww`, and the entry is listed in review as "auto-resolved." |
| Content of `convention`, `fact`, `lesson`, `note`, `task` | The entry shows `conflicted`. Both revs are kept; the head is the higher HLC so reads still work, and reads mark it conflicted. A `resolve` event that lists the losing revs in `resolves_siblings` clears it (7.4.3). |
| Delete vs. update | The update wins and the entry is restored, with a sibling marking the losing delete. Deletes are tombstones (`status = deleted`); rows are never physically removed during sync. |
| Concurrent claims on one task | The earliest `claim_hlc` wins. The loser's lease moves to state `lost` with `lost_by` set, and the losing client sees a notice in its next brief. Claims made while a node has had no successful sync for 10 minutes are flagged `tentative`. |
| Concurrent claims on different tasks with overlapping write intent | Both claims stand (they were valid locally). Applying the second one runs the overlap test (7.5.2) and records a `claim_overlaps` row with origin `sync`; both holders see a notice. The row's `policy` is the effective intent policy (the strictest of the scope's own and its pools' defaults, PA-8) as the event log has it at the hlc of the later of the two claims, which is also the row's `detected_hlc`; the pattern pairs are compared from that claim's side. None of them depends on which claim a node applied first, so a rebuild keeps the rows, and a policy, default or grant event that arrives late corrects those of later overlaps. Under `strict`, the later claim by HLC is additionally flagged for review; nothing is revoked automatically. |

**Convergence property:** for any set of events, every node that has applied the same set reaches identical materialized state, whatever the arrival order. This is enforced by the property tests in section 14. Overlap rows are derived state and are included in the convergence check. Purge follows the same property (7.6.6): its event payload carries enough of the entry's structure that a rebuild reconstructs the purged row identically, whether the entry's create event had already been materialized or not.

#### 7.4.1 Status authorship

Implements RP-4 and RP-5 of [PRD-replication-v10](../prd/components/PRD-replication-v10.md); verified under RP-AC-5.

Clients do not replicate, and `ctxd init` gives every node its own human client id, so a node cannot tell from its own `clients` table whether another node's client is human. Deciding 7.4's status rule that way made each node favor only its own human, and a status changed by the human on two partitioned nodes never converged (#198). The author class therefore travels in the event.

- **Field.** Every locally written event that can hold an entry's `status_rev` carries `payload.author`: the create event, every event with part `status` (`status`, `flag`, `unflag`, `resolve`, `quarantine`, `unquarantine`, and the status changes `ctxd hold`, tidy and the Markdown mirror write), and `delete`. The value is `"human"` or `"agent"`. Other events do not carry it.
- **Derivation.** The writing node sets it from the authenticated local client's vendor at write time (`human` vendor gives `"human"`; anything else, including an unknown client, gives `"agent"`). Any `author` in caller input is overwritten. It is part of the stored payload, so the event signature (7.7) covers it when signing is on, and a change in transit fails the payload hash.
- **Comparison.** `applyStatusConflict` compares the incoming event's `payload.author` with the payload of the event that holds the current `status_rev`. Only the exact value `"human"` is human. When both sides have the same class, the later HLC wins, as before.
- **Events from before schema 29.** An event without the field is not human on any node, including the node whose human wrote it: a local lookup for old events would bring the divergence back. So an older human status change can lose to a concurrent agent change on the same `status_rev`. That needs a status conflict during a partition, which is rare with a single owner; the owner accepted this on #198.
- **Upgrade.** Schema 29 changes no table. Opening a version 28 database, main or sealed, replays the event log in one transaction (the same replay `ctxd rebuild` runs, without re-verifying signatures already verified on arrival) and sets version 29 only if the replay succeeds. The replay first clears status siblings with reason `lww`, which only this policy writes, and re-derives them; other siblings are kept. Stored events are not changed.
- **Mixed versions.** Convergence holds among nodes at schema 29. Every node must be upgraded. A node still on an older version accepts events carrying `author` (the extra field is ignored, and it is covered by the signature like any other payload field), but it keeps deciding with its local `clients` table, so it may still disagree with upgraded nodes until it is upgraded.
- **Pending events.** The schema 29 replay applies only events already materialized. An event sync is holding for a missing parent (`materialized = 0`, 7.3) stays pending and is retried when its parent arrives, as before the upgrade.

#### 7.4.2 Every status-moving event, and what a loser keeps

Implements RP-4 and RP-5 of [PRD-replication-v10](../prd/components/PRD-replication-v10.md); verified under RP-AC-5. Decided on [#253](https://github.com/kennylhilljr/ctxd/issues/253).

Before v15 only a `status` event was checked against the current `status_rev`. Every other event that moves it was applied as if it were a fast-forward, so a concurrent `status` and, say, `quarantine` on one entry materialized differently depending on which arrived first.

- **Which events.** Part `status` with op `status` (including the Markdown mirror's review_after-only event), `flag`, `unflag`, `resolve`, `quarantine` and `unquarantine`, and part `content` with op `delete` (7.6.3's revert tombstone). `delete` changes only the status part and its writer names the `status_rev` it read, so apply (7.3) and the conflict check compare it with `status_rev`, not `content_rev`. Rebuild passes every one of these events' recorded `parent_revs` through. An event of the newly checked ops with no recorded parent predates recorded parents and applies as before.
- **Fork choice.** When an event's parent is not the current `status_rev`, both revision chains are walked back through recorded `parent_revs` to their common ancestor, and the first event each branch took after that ancestor is compared under 7.4's rule (7.4.1 for authorship). So a fork is decided the same way on every node, however many events either branch has added since and whichever branch a node saw first. A decided fork is never reopened. When the incoming branch wins, every local event after the fork is kept as a sibling (reason `lww`); when it loses, the incoming event is. Without a common ancestor on record, the incoming event is compared with the current head, as before.
- **Whole status part.** The winner decides the status part as a whole, not field by field: `status`, `status_before`, `review_after` and `approved_by`/`approved_hlc`. It is applied as a delta over the state at its own causal parent, which is replayed from the create event along the recorded chain (`statusStateAt`, `src/store/status-history.ts`), never over a provisional winner it did not see. So a review_after-only event that wins carries its parent's status plus the new date, and a winning `unflag` or `unquarantine` restores the `status_before` its own history recorded. Each delta is the same as the fast-forward handler's, so a node applying an event as a fast-forward and a node applying it as a conflict winner reach the same row. If the chain cannot be replayed here, the winner falls back to the fast-forward handler on the current row.
- **Losing flag.** A flag row is additive, keyed by the flag event's `flag_id`, so it is inserted whether or not the flag wins the status part: losing decides only the entry's `status`. An open `unsafe` flag on such an entry still excludes it from search. A flag written on an entry that was already flagged never moved `status_rev` on its own node (7.6.1's additional flag), so it contends with nothing and only adds its row.
- **Flag closures.** Closures are derived, not applied imperatively: after every content or status event, each flag on the entry is closed by the earliest-HLC closer on the entry's winning history (the current `status_rev` and `content_rev` chains), or left open if none covers it. Closers are `unflag` (`unflagged`), `status` to `archived` (`archive`) or `superseded` (`supersede`), and content `update` (`edit`). A closer that lost, or was displaced by a later concurrent winner, is not on either chain and closes nothing, so closures a provisional winner made are undone when it loses. A purge deletes the entry's flag rows and is terminal (7.6.6).
- **What a closer covers.** New closing events record the open flags they saw in an additive payload field, `closes_flags` (sorted flag ids; an empty array means none), set by the writer inside its transaction and never taken from caller input. Such a closer closes only the flags listed there, never a concurrent flag it could not have seen. A closer written before v15 has no such field; it closes the flags whose flag event has a strictly lower HLC. That is what it closed on a single node before replication, and it does not depend on delivery order, so a rebuild after upgrade keeps flags closed today closed (an `unsafe` flag does not start hiding entries again).
- **Losing quarantine.** Its batch-level effects stay in force. `batches` and `batch_members` are local bookkeeping and do not replicate ([LLD: Context hygiene](LLD-context-hygiene-v5.md) 7.6.2), and the claim suspension is its own `claim` event. A lost status conflict undoes neither: only the entry's `status` follows the winner. The losing quarantine is a status sibling and `ctxd review` lists it as auto-resolved. `ctxd batch release` and `revert` work as before; release emits no `unquarantine` for a member that is no longer quarantined, and the batch resumes (or releases) its claims once every member has a local outcome, never waiting on a status conflict another replica may decide later. A losing `unquarantine` is likewise a sibling; if the entry is still `quarantined` after the winner, a human acts on it with the normal tools.
- **Purge and rebuild.** `ctxd rebuild` clears every flag row and every status sibling with reason `lww` and re-derives them from the log; a purge strips the events they come from, so the winning purge deletes both when it is applied, on the live path and in a replay alike. A node that first receives the entry after the purge never had them, so keeping them could not converge. A claimed task's `leases` row is cleared by a rebuild as well and re-derived only from claim events, which the purge also strips, so the winning purge deletes the task's lease, its claim siblings and every `claim_overlaps` pair that names it in the same step (#354).
- **Limits.** The `conflicted` overlay that a content conflict on a non-LWW kind adds to `status` does not move `status_rev` and is not part of this rule. It is derived after apply from the status part this rule decides (7.4.3).

#### 7.4.3 Content conflicts on an edit chain, and the `conflicted` overlay

Implements RP-4 and RP-5 of [PRD-replication-v10](../prd/components/PRD-replication-v10.md); verified under RP-AC-5. Decided on [#322](https://github.com/kennylhilljr/ctxd/issues/322).

Before v16 a content conflict compared the incoming update with the current head and, when the incoming update won, recorded only that head as a sibling. With an edit chain on one node (E1, then E2 naming E1) and one concurrent edit Y on another, the first node recorded E2 and the second recorded E1 and E2, so `entry_siblings` for part `content` did not converge. The `conflicted` status was written into `status` when the conflict was detected, without moving `status_rev`, so a concurrent status event overwrote it on one node and not on the other.

- **Fork choice.** A content update whose parent is not the current `content_rev` is decided like a status event (7.4.2): both content chains are walked back through recorded `parent_revs` to their common ancestor, and the first update each branch took after it is compared; the later HLC wins. When the incoming branch wins, every local update after the fork is kept as a sibling (reason `lww` for `status` and `brief`, `conflict` for the other mutable kinds); when it loses, the incoming update is. Without a common ancestor on record, the incoming update is compared with the head, as before.
- **Winner over its own parent.** An update carries only the fields it changed (the title always, body, summary and tags when set). A winner is merged over the content at its own parent, replayed from the create event along the recorded chain (`contentStateAt`, `src/store/status-history.ts`), never over the losing branch's fields. If the chain cannot be replayed here, it is merged over the current row, as before.
- **Derived overlay.** After every content or status event, an entry of a non-LWW kind that has content siblings with reason `conflict` shows `conflicted` while any of them is unsettled, unless the status part at the current `status_rev` is already `conflicted`, `deleted`, `archived` or `superseded`, or held by a cleanup state whose own writers look for it: `quarantined` (search, the mirror and signals hide it; batch release and revert unquarantine only a `quarantined` row) or `flagged` (unflag needs it). Otherwise it shows that status part. Once such a state is lifted, the next status event re-derives the overlay and the entry shows `conflicted` again. `status_before` is the status part's own. Both inputs (the content siblings and the winning status chain) converge, so the shown status does not depend on arrival order. An entry without such siblings is left exactly as the status rule made it. If the status chain cannot be replayed here, the overlay is only added, never removed. Status handlers that read the current row read the status part under the overlay, not the overlay: a `flag` on an entry whose status part is already `flagged` is an additional flag (7.6.1) and does not move `status_rev`, whether or not this node shows `conflicted` yet.
- **What settles a loser.** `ctxd review --approve` on a conflicted entry writes a `resolve` whose payload lists the content conflict losers it saw, `resolves_siblings` (sorted event ids, set inside the writer's transaction, never from caller input). It always writes the field, empty when the entry was only `proposed`, so an approval never settles a loser it did not see. A loser is settled by a `resolve` on the winning status chain that lists it. A `resolve` that lost a status conflict is not on that chain and settles nothing. A loser that arrives later, or concurrently with the approval, is not listed, so the entry shows `conflicted` again. A `resolve` written before v16 has no such field; it settles the losers whose event has a lower HLC than its own, so a rebuild keeps an approved entry approved.
- **Rebuild.** Content siblings with reason `lww` or `conflict` are written only by this policy, so `ctxd rebuild` clears and re-derives them, like status `lww` siblings. That repairs sibling sets recorded before v16. A purge strips the events those losers point at, so the winning `purge` deletes the entry's content `lww` and `conflict` siblings when it is applied, on the live path and in a replay alike; a rebuilt node and one that was not rebuilt then agree. It deletes the entry's flag rows and status siblings for the same reason (7.4.2). No schema change: a node picks up the new rule on upgrade, and existing rows are repaired by the next event on the entry or by `ctxd rebuild`.

### 7.7 Signed events

When `signed_events` is on, every new local event is signed with the node's Ed25519 key. Once
this node has signed an event, its own key is pinned in `node_keys` with `first_signed_seq`, and from
then on every new local event is signed whatever `signed_events` resolves to (config file or
`CTXD_FEATURE_SIGNED_EVENTS`): an unsigned event from it after that cutoff would fail verification in
`ctxd rebuild` and on every peer that pinned the key. The write path checks the pin inside the write
transaction, so a flag switched off while a running server signs its first event cannot leave later
events unsigned (#130). `ctxd features set signed_events off` still refuses such a node
([LLD: Configuration](LLD-configuration-v3.md) 3.1). The
private key is stored outside the event database with mode `0600`; the public key is included with
the event. A key is pinned to a node only by this node signing its own first event or by binding a
peer with `ctxd node add-peer` (below), never from an event that arrives over the network: a signed
event verifies only against the key already pinned for its origin, and one from an origin with no
pinned key is refused. A later event that presents another key for the same origin is refused.

**Sealed pools share the main database's signing identity (#134).** A sealed pool's database is a
separate SQLite file, but this node has one signing identity. A write routed into a sealed pool signs
with the key file beside the main database (never one beside the sealed file) and pins this node's key
in the main database before the event is updated, so `ctxd features set signed_events off` and later
unsealed writes see the pin whichever database signed first. The sealed database keeps a matching copy
for its own verification; each time the pool is opened it receives the main database's `node_keys`.
A sealed write also keeps signing when the main database already pins this node's key. A key that
does not match the main pin refuses the write before the event changes, and a failure to write the
main pin aborts the write instead of leaving it unsigned. If the sealed transaction then rolls back,
the main pin stays: later writes keep signing, which is the conservative direction.

A sealed database written before this change may hold a pin for this node that the main database
lacks, made with a key file beside the sealed database. When the pool is next opened, that pin is
reconciled into the main database before the copy above. The key file beside the main database must
hold the pinned key; when it does not exist yet, the one beside the sealed database is adopted as the
node's key file if it holds that key. If the main database already pins the same key, its
`first_signed_seq` is kept and never lowered, since a lower cutoff could invalidate unsigned
events already stored. If the main database has no pin, the sealed pin is promoted with a cutoff after
this node's last event in the main database (or the sealed cutoff, if later). A key different from the main pin or the main key file is refused: the pool does not open, its handle
is closed, and neither pin is replaced, since rewriting signatures is out of scope and needs separate
recovery. Pins for other nodes in a sealed database are never copied to the main database. A locked
pool is not read, so its legacy pin reaches the main database only once the pool is opened; this is not
an offline repair of every affected pool.

**A main database in memory (#241).** A main database with no file (an empty path or `:memory:`, as
in tests and embedded use) has no key file: this node signs with a key held in memory by the process,
and writes into a sealed pool sign with that same key. Each time such a pool is opened and holds a pin
for this node, that pin must match the main pin, if any, and that in-memory key. No key file is read, created or
adopted for the check, including one beside the sealed database. A mismatch is refused as above: the
pool does not open, its handle is closed, and neither pin is replaced. Promotion of a sealed pin
missing from the main database, the rule that a main cutoff is never lowered, and the exclusion of
other nodes' pins apply unchanged. The in-memory key does not outlive the process, so a sealed pool
pinned by one process is refused by a later one with a new in-memory main database.
**Security review (#241).** `security-reviewer`, run by a different agent than the author, reviewed
this paragraph against `reconcileLocalPin` and `test/unit/sealed-signing.test.ts` and found no P0 to
P2 findings: a mismatch fails closed without replacing either pin, cutoffs are kept, and no key file
is read or adopted. Two P3 findings on behavior shared with a file-backed main database are tracked in
[#289](https://github.com/kennylhilljr/ctxd/issues/289).

The signed value is a SHA-256 hash of canonical JSON containing the event payload and prior value.
Replication verifies the hash and signature before storing or materializing an event. Rebuild
verifies every stored signature. Unsigned legacy events remain valid.

**Peer binding.** A peer paired with `--node-id` and `--public-key` (`ctxd node add-peer`) is an
authenticated identity: its key is pinned (with a signature cutoff of 0 for a node with no stored history here), so every
event it delivers on a pull must be signed, apart from its own pre-signing history below. Any other unsigned event from a key-bound peer is refused whatever origin it
claims; it is recorded as a rejected event (7.1) and never applied, and the rest of the page still
applies. This covers a forged `originNode` and unsigned acl or purge events. A signed event is verified against its
origin's pinned key, so a key-bound peer may relay signed events from any other pinned origin. An
event already stored locally is not checked, so this node's own older unsigned events echoed back
by a peer do not stall the pull. A peer added without a node id and key is the legacy
unauthenticated mode: its unsigned events are still accepted, and nothing ties them to the peer.

**A bound peer's own pre-signing history (#113).** A node created before signing existed keeps its
older events unsigned after it turns `signed_events` on. Each `POST /v1/pull` response from a node
that has signed carries `signing: { node, first_signed_seq, signature }`: the node's own signature
cutoff (the origin seq of its first signed event, as pinned in its `node_keys`), signed with its
Ed25519 key over canonical JSON of `{ purpose: "ctxd signing cutoff v1", node, firstSignedSeq }`.
A puller whose peer is bound by both node id and public key, with that key pinned for that node,
verifies the signature against the pinned key; a value that does not verify or names another node
is ignored. For the rest of that pull, an unsigned event whose origin is the peer's bound node id
and whose `origin_seq` is below the reported cutoff is accepted from that peer. The bound is the
reported cutoff, not the pin's `first_signed_seq`, which may have been set higher at binding from
unsigned events other peers delivered earlier. The pin's `first_signed_seq` is raised to the
reported value when lower, so the accepted history verifies on apply and on `ctxd rebuild`; it is
never lowered, since that could invalidate events already stored. Once the cutoff verifies, the
peer's recorded rejections (7.1) from that origin below it are retried at once, so history refused
by an earlier pull or an earlier version heals on the next pull. Everything else
unsigned stays refused: an event at or above the cutoff, an event from a bound node that reports no
cutoff (it has never signed, or runs a version before #113), an event the peer relays for any other
origin, and any unsigned event from a peer bound by only one of node id and key. This grants the
peer nothing new, since it can sign any event under its own key. The raised cutoff also applies to
that origin's unsigned events from an unbound peer, as the cutoff set at binding from stored
history already does. A sealed pool's database gets a fresh copy of `node_keys` each time it is
opened, so it verifies the same history. The served cutoff is read from the main database's
`node_keys`, which also holds the pin of a first signed event written into a sealed pool (see
"Sealed pools share the main database's signing identity" above; before #134 that pin was only in the
pool's database, [#141](https://github.com/kennylhilljr/ctxd/issues/141)). A pin promoted from an
older sealed database can be later than the real first signed seq, which still lets only that node
deliver its own unsigned events. To receive the unsigned history of a node reached only
through a relay, bind that node directly; both nodes need this version.

**Pairing is the default (#69).** `ctxd node add-peer` refuses a new peer unless it is given the
peer's `--node-id` and `--public-key`, which `ctxd node identity` prints on that machine (the
public key is the base64 SPKI DER form of the node's Ed25519 key), and the call prints this node's
own id and key in the command to run on the other side. `--insecure-unbound` is the explicit
opt-in to the unauthenticated mode above and cannot be combined with a node id or key. `ctxd init`
writes `signed_events = true` into a new node's configuration, so a new node signs from its first
event; the flag's registry default stays off, so an existing node is not switched (its unbound
peers refuse signed events from an origin whose key they have not pinned). Existing peers keep
working unchanged. An existing unbound peer is bound by running `ctxd node add-peer` again with
`--node-id` and `--public-key` (a token is not needed); the node it names must then sign its
events. A bound key is pinned with a signature cutoff just after the last unsigned event already
stored from that node (0 when there is none), so stored history still verifies on `ctxd rebuild`
while a later unsigned event from it is refused. `--public-key` must be the base64 SPKI DER form
of an Ed25519 key, exactly as `ctxd node identity` prints it; anything else is refused before
anything is stored. A `--node-id` equal to this node's own id is refused too, since pinning another
key to it would make every later signed local write fail. An active unbound peer is reported by `ctxd node add-peer`, by `ctxd sync` and at
`ctxd server` startup (on stderr), as a `warning:` line in `ctxd status` (#136), and as a `WARN` line from the `ctxd doctor` check "peer binding" (#138); this implements RP-20 (criteria RP-AC-17 to RP-AC-21); tests:
`test/unit/peer-binding-default.test.ts`, `test/unit/status.test.ts` and the two-node conformance test
`test/conformance/sync.test.ts`, which pairs both nodes this way.

Two consequences follow from 7.7 as written and are reported by `ctxd node add-peer`. A bound
peer's own events from before it began signing are accepted from it directly, but unsigned history
it relays for another node is refused, so a new node binds each node with unsigned history directly
to receive that history ([#113](https://github.com/kennylhilljr/ctxd/issues/113)). And an unbound peer's signed events are refused, since no key is pinned for its origin, so
`--insecure-unbound` works only between nodes that do not sign. The older unpaired flow is
therefore `--insecure-unbound` on both machines with `signed_events` off on both, and is open only
to nodes that have never signed: once a node has signed an event its key is pinned with a cutoff,
so its later unsigned events fail verification and `ctxd rebuild` refuses them. `add-peer` offers
the signing-off flow only to such a node and tells a node that has signed to bind its peers instead.
A peer row with only one of the two bound is treated as key-bound. This implements RP-18 (criteria RP-AC-7 to RP-AC-12: refusal whatever the origin, record and continue, already-stored events skipped, signed relays verified, legacy peers kept, a bound peer's own pre-signing history accepted) and extends TS-12 (signed
events with per-node keys); tests: `test/unit/sync-peer-binding.test.ts`, including property tests
over delivery order and paging.

**Security review (#110).** `security-reviewer` reviewed peer binding and pairing in this section
against the code. Its one P2 finding, that `ctxd status` did not report an unbound peer as RP-20
requires, was fixed in [#136](https://github.com/kennylhilljr/ctxd/issues/136), and the wording on
key pinning is corrected above; its remaining P3 findings were fixed in
[#137](https://github.com/kennylhilljr/ctxd/issues/137) and
[#138](https://github.com/kennylhilljr/ctxd/issues/138).

Purge retains `payload_hash`, `signature`, and `public_key` while erasing payload and prior
content. After erasure, verification checks the Ed25519 signature over the retained hash. It cannot
and does not reconstruct erased content. Verification continues while `signed_events` is off. The
off path stops signing new events only on a node that has never signed, and never removes existing
signature data. Tests: `test/unit/signed-events.test.ts` ("keeps signing this node's events once its
key is pinned").
