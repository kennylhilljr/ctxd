# ctxd Component PRD: Replication and Offline Work (v10)

| | |
|---|---|
| **Status** | Draft v10 |
| **Date** | 2026-12-22 |
| **Supersedes** | [v9](PRD-replication-v9.md) |
| **Parent** | [ctxd PRD v8](../PRD-v8.md) |
| **Siblings** | [Knowledge model](PRD-knowledge-model-v4.md), [Persona pools and access](PRD-pools-access-v4.md), [Hooks and agent lifecycle](PRD-hooks-v6.md), [Claims and write intent](PRD-claims-v4.md), [Trust and safety](PRD-trust-safety-v5.md), [Context hygiene](PRD-context-hygiene-v3.md), [Briefs and search](PRD-briefs-search-v5.md), [Filesystem view](PRD-filesystem-view-v3.md), [Skills](PRD-skills-v3.md), [Memory and journal](PRD-memory-journal-v2.md), [Feature flags](PRD-feature-flags-v4.md), [Mobile inbox](PRD-mobile-inbox-v2.md) |
| **Spec** | [Spec v12](../../spec/SPEC-v12.md) (HLD) sections 4, 5, 7.1 to 7.4, 7.7, 11.2, 11.2.1, 12 and 13 (`node`); detail in [LLD: Replication](../../lld/LLD-replication-v14.md), [LLD: Data model](../../lld/LLD-data-model-v3.md), [LLD: Briefs and search](../../lld/LLD-briefs-search-v2.md) |
| **Acceptance tests** | [Test plan v57](../../test/test-plan-v57.md), RP section |
| **ADRs** | [0001 Local-first replicated store](../../adr/0001-local-first-replicated-store.md), [0002 Event log sync](../../adr/0002-event-log-sync.md), [0004 Embeddings replicate](../../adr/0004-embeddings-replicate.md), [0005 Hybrid query model](../../adr/0005-hybrid-query-model.md) (Proposed) |
| **Parent requirements elaborated** | FR-13, FR-14, FR-15, FR-17 (cross-machine); FR-20 (embeddings replicate); FR-21 (signed events, key pairing); FR-35 (peer tokens); NFR-1, NFR-2, NFR-5, NFR-6, NFR-7 |
| **Adapted from** | [OpenWork](https://github.com/different-ai/openwork) remote-sessions journal (input fingerprints for retried requests); [DataHub](https://github.com/datahub-project/datahub) per-aspect versioning |

## Changes in v10

Earlier changes are listed in [v9](PRD-replication-v9.md) and before.

- **Query embedding needs a local model** ([issue 283](https://github.com/kennylhilljr/ctxd/issues/283)). Hybrid search compares the query's vector with stored vectors, so the query must be embedded with the same model that produced them. [ADR 0004](../../adr/0004-embeddings-replicate.md) left out that step. The owner chose option A on issue 283: `semantic_search.compute` controls only whether a node computes entry vectors, and a node still needs the matching model cached locally to embed queries. Without it, search falls back to full text (RP-17). RP-17 and RP-AC-6 now say this; RP-AC-6 previously asked for hybrid search with no embedding model. [ADR 0005](../../adr/0005-hybrid-query-model.md) records the options and awaits the owner's Decision text. Owner sections that still describe model-free serving are listed as RQ-4.
- **Links.** The header points to Spec v12, LLD replication v14, LLD data model v3, LLD briefs and search v2 and test plan v56.

## Changes in v9

- **One meaning for each criterion ID** ([issue 187](https://github.com/kennylhilljr/ctxd/issues/187)). Two changes both cut v8 from v7. The owner's decision on [issue 113](https://github.com/kennylhilljr/ctxd/issues/113) narrowed RP-18, reworded RP-AC-7 and added RP-AC-12 (a key-bound peer's own pre-signing history is accepted). [Issue 110](https://github.com/kennylhilljr/ctxd/issues/110) then rewrote v8 from an older copy: it dropped the #113 text and numbered its new criteria from RP-AC-12, so RP-AC-12 had two meanings. By the owner's decision on issue 187, RP-AC-12 keeps its #113 meaning, the #113 wording of RP-18 and RP-AC-7 is restored, and the RP-19 and RP-20 criteria from #110 are renumbered RP-AC-13 to RP-AC-21 with their text unchanged (old RP-AC-12 is now RP-AC-13, and so on up to old RP-AC-20, now RP-AC-21). There are now 21 criteria.
- **Links.** The header points to Spec v11, LLD replication v9 and test plan v16; sibling links point to current versions.

## 1. Purpose

I work on more than one Mac, sometimes with poor or filtered connections back home. Every machine must work fully offline and converge with the others when they can reach each other, without a server on the internet and without losing anyone's writes.

## 2. Machines and roles

| Machine | Role | Notes |
|---|---|---|
| MacBook Air (Intel) | `home`, hub | Always on and always on the tailnet; holds every scope it is allowed; temporary, approaching macOS end of life; never runs the embedding model (RQ-3, resolved) |
| Daily driver | `roaming` | Travels; never receives `home`-only scopes; the machine that computes embeddings today (`semantic_search.compute` on), since it already runs active sessions |
| Mac Studio (planned) | `home`, hub | Replaces the Air; adds a local model, and can take over embedding compute once it arrives |

Each machine runs its own ctxd with a full copy of the scopes it may hold. Agents only ever talk to the copy on their own machine.

## 3. What replicates

| Scope replication | Home machines | Roaming machines |
|---|---|---|
| `all` | Yes | Yes |
| `home` | Yes | No |
| `local` | No (stays on the machine that wrote it) | No |

**Search indexes (FTS5) never replicate; each machine rebuilds its own.** This is unchanged from v4 and from [ADR 0002](../../adr/0002-event-log-sync.md): FTS is a cheap, purely local, derived view, and carries no meaning across machines.

**Embeddings replicate** ([ADR 0004](../../adr/0004-embeddings-replicate.md), new in v5). A machine with the `semantic_search.compute` flag on computes a vector for each entry revision it writes, using a small, fixed, CPU-friendly local model, and tags it with the model's id and dimension. The vector is carried through sync exactly like any other part of the entry, under the same scope replication and vendor policy. Any machine can serve hybrid search over whatever vectors have already arrived, whether or not it computed them itself: this is what lets the temporary Intel Air hub serve search without ever running the model, and lets the eventual Mac Studio hub take over computing once it arrives, with no change needed on other machines. A revision with no vector yet (nothing with `semantic_search.compute` on has processed it) is not an error; search for it falls back to full-text only, same as `semantic_search` off does everywhere.

**Access metadata.** Pools, grants, memberships, tags and temporary grants replicate to every machine, so an agent has the same access everywhere ([Persona pools and access](PRD-pools-access-v4.md)). Only changes made by the human client are accepted.

**Holding scopes** (`_hold.<client>`) replicate only to home machines, never to the roaming laptop.

**Sealed pools** ([Persona pools and access](PRD-pools-access-v4.md) section 7.1) replicate only to machines I enroll for them. Their changes are encrypted with the pool key before they leave the machine, so a machine that relays them without the key, or a backup, holds only ciphertext. Embeddings for a sealed scope's entries are exactly as restricted: encrypted the same way, never computed or stored outside the enrolled machines.

**Persona tokens.** Token hashes, rotations and revocations replicate, so a revoked token stops working everywhere. Token secrets never leave the Keychain of the machine where they were issued; each machine issues its own.

## 4. How it behaves for me

- **Writes are instant and local.** Nothing waits on the network.
- **Sync is automatic.** It runs every couple of minutes, on reconnect, and shortly after local writes, over Tailscale only.
- **Briefs show freshness.** Every brief says when the machine last synced, so an agent (and I) can tell when information might be stale.
- **Nothing is lost.** Every write made while disconnected reaches the other machines when they reconnect.
- **Retries are safe.** A write retried after a dropped connection is applied once. A retry that reuses a request id with *different* content is refused instead of being silently treated as a duplicate.
- **Search degrades gracefully, never blocks.** A machine that has not yet received an entry's vector, or never computes vectors itself, still searches it by full text; hybrid ranking improves as vectors arrive, it is never a precondition for search to work at all.

## 5. Conflicts

Concurrent edits made on two machines while disconnected are handled **per part**. Edits to different parts of one entry merge cleanly. When both machines change the **same** part:

| Part | Outcome |
|---|---|
| Content of decisions, handoffs, pointers | Cannot happen (immutable; changes are new entries that supersede old ones) |
| Content of status and brief entries | The later edit wins; the other is kept in history and shown as auto-resolved in review |
| Content of conventions, facts, lessons, notes, tasks | Marked conflicted; both versions kept; I merge in `ctxd review` |
| Status | A change I made wins over an agent's; otherwise the later change wins |
| Relations | Merged: additions from both sides are kept; a removal wins only over the specific link it removed |
| Delete vs. edit | The edit wins; the delete is kept in history |
| Claims | Defined in [Claims](PRD-claims-v4.md) sections 5 and 9 (earliest claim wins; overlaps surfaced) |
| Embedding vectors | Cannot conflict: a vector is keyed by its model id, so two machines computing with the same model produce the same payload for the same text, and a different model id is kept alongside rather than overwriting |

### 5.1 Cleanup operations across machines

([Context hygiene](PRD-context-hygiene-v3.md))

- **Flags, quarantine batches, reverts and releases** are ordinary changes. They replicate and converge like any other.
- **A purge** replicates as a special change. Every machine that applies it erases the entry's content and the content of its recorded changes, including any embedding vector computed for it. A machine that receives older changes for a purged entry, for example from a peer that was offline, strips their content on arrival and never shows it.
- **A revert conflicting with a later edit.** If a revert meets a later edit made on another machine, the entry is marked conflicted for my review rather than either side silently winning.

## 6. Moving the hub

When the Mac Studio arrives, moving the hub is a data copy, a configuration change and a Tailscale name change. Clients on other machines need no changes. The Studio may also turn `semantic_search.compute` on for itself at that point, taking over embedding work the daily driver was doing; nothing elsewhere needs to change for that either, since vectors already replicate regardless of which machine produced them.

## 7. Component requirements

| ID | Requirement | Parent | Priority |
|---|---|---|---|
| RP-1 | Full local replica per machine; all reads and writes work offline | FR-13, NFR-2 | P1 |
| RP-2 | Pull-based sync over Tailscale only, triggered on schedule, reconnect and local writes | FR-13, NFR-1 | P1 |
| RP-3 | Scope replication policies enforced when serving events | FR-15 | P1 |
| RP-4 | Per-part conflict handling as in section 5; conflicts listed in review | FR-14 | P1 |
| RP-5 | Every machine with the same events reaches identical state regardless of arrival order | NFR-5 | P1 |
| RP-6 | Idempotent writes keyed by request id, with an input fingerprint; same id with different input is rejected | FR-4 | P0 |
| RP-7 | Briefs report last successful sync time per peer | FR-5 | P1 |
| RP-8 | Partitioned writes are never lost; all eligible events replicate within 5 minutes of reconnection | NFR-5 | P1 |
| RP-9 | Hub migration requires only data copy, configuration and a name change | NFR-7 | P1 |
| RP-11 | Pool and access metadata replicate; only human-client changes accepted | FR-33 | P0 |
| RP-12 | Purge enforced on every machine, including late arrivals of old changes | FR-40 | P0 |
| RP-13 | Holding scopes replicate to home machines only | FR-33 | P1 |
| RP-14 | Sealed pools replicate only to enrolled machines, encrypted end to end | FR-42 | P1 |
| RP-15 | Token hashes and revocations replicate; secrets never do | FR-35 | P0 |
| RP-10 | A lost machine's sync access can be revoked from the hub | [Trust and safety](PRD-trust-safety-v5.md) | P1 |
| RP-16 | Embedding vectors replicate as event data, tagged with model id and dimension, under the same scope and vendor policy as the entry they describe | FR-20 | P2 |
| RP-17 | A machine with `semantic_search.compute` off serves hybrid search over vectors it never computed, embedding the query with the matching model cached locally; with no cached model, or for an entry with no vector yet, search falls back to full text, never an error | FR-20 | P2 |
| RP-18 | A peer bound to a node id or a public key may deliver only signed events, except its own events from before it began signing: other unsigned new events from it are refused and recorded whatever origin they claim, without stalling the pull; signed events it relays are verified against their origin's pinned key; a peer with neither binding keeps unsigned legacy compatibility | FR-13, [Trust and safety](PRD-trust-safety-v5.md) TS-12 | P0 |
| RP-19 | The token a node presents to a peer is held only in the macOS Keychain; the database and its backups hold only a `keychain:` reference. A raw value is never used as a token: one left by an earlier version moves into the Keychain at startup, or is cleared (bytes zeroed, peer named on stderr) if the Keychain can't take it. `ctxd node add-peer --token` that can't write the Keychain changes nothing and exits nonzero, and a peer with no token in the Keychain is not pulled from | FR-35, NFR-1 | P0 |
| RP-20 | `ctxd node add-peer` binds a new peer to its node id and public key (`--node-id`, `--public-key`, printed by `ctxd node identity`); the unpaired flow needs explicit `--insecure-unbound`. `ctxd init` turns `signed_events` on for a new node. An existing unbound peer keeps syncing and is flagged as a warning in `ctxd sync`, `ctxd status` and `ctxd doctor` | FR-21, NFR-1 | P0 |

## 8. Acceptance criteria

> Owner: A (agent-generated) by persona `product-writer`, derived from the requirements above; pending the owner's approval at Gate 1. Verification status per criterion: [test plan](../../test/test-plan-v57.md). RP-AC-6 was narrowed in v10 by the owner's choice of option A on [issue 283](https://github.com/kennylhilljr/ctxd/issues/283). RP-18 was stated by the owner in [issue 77](https://github.com/kennylhilljr/ctxd/issues/77) and narrowed by the owner in [issue 113](https://github.com/kennylhilljr/ctxd/issues/113); RP-AC-7 to RP-AC-12 derive from it and [LLD: Replication](../../lld/LLD-replication-v9.md) 7.7. RP-19 and RP-20 were approved by the owner in [issue 110](https://github.com/kennylhilljr/ctxd/issues/110); RP-AC-13 to RP-AC-21 derive from them and [LLD: Replication](../../lld/LLD-replication-v9.md) 7.1 and 7.7, numbered from 13 by the owner in [issue 187](https://github.com/kennylhilljr/ctxd/issues/187).

| ID | EARS pattern | Acceptance criterion | Traces to |
|---|---|---|---|
| RP-AC-1 | Event-driven | When two nodes edit the same scope while disconnected and then reconnect, both shall show identical content, with conflicts listed for review. | RP-4, RP-5 |
| RP-AC-2 | Event-driven | When one node approves an entry while another adds a relation to it, ctxd shall merge both without a conflict. | RP-4, KM-2 |
| RP-AC-3 | Ubiquitous | ctxd shall never serve an event from a `home` scope to a roaming node. | RP-3 |
| RP-AC-4 | Unwanted behavior | If sync stops mid-transfer and restarts, then ctxd shall neither duplicate nor drop events. | RP-6, RP-8 |
| RP-AC-5 | Ubiquitous | The partition property suite shall pass with random operations, partitions and delivery orders. | RP-5 |
| RP-AC-6 | State-driven | While a node has `semantic_search` on, `semantic_search.compute` off and the matching embedding model cached locally, ctxd shall serve hybrid search over vectors synced from a node that computes them, embedding only the query locally; while the model is not cached, ctxd shall serve full-text results without loading a model. | RP-16, RP-17 |
| RP-AC-7 | Unwanted behavior | If a peer with a bound node id, a bound public key or both delivers an unsigned event not already stored, and the event is not that peer's own pre-signing history (RP-AC-12), then ctxd shall refuse it whatever origin it claims and whatever its operation, and store neither the event nor its effect. | RP-18 |
| RP-AC-8 | Event-driven | When ctxd refuses an unsigned event from a key-bound peer, it shall record the refusal as a rejected event and continue the page, so the pull's cursor advances past it. | RP-18, RP-8 |
| RP-AC-9 | Event-driven | When a key-bound peer delivers an event already stored locally, ctxd shall skip it before any signature check, so this node's own older unsigned events echoed back do not stall the pull. | RP-18 |
| RP-AC-10 | Event-driven | When a key-bound peer relays a signed event from another origin, ctxd shall verify it against that origin's pinned key and apply it if the signature holds. | RP-18 |
| RP-AC-11 | State-driven | While a peer has neither a bound node id nor a bound public key, ctxd shall keep accepting its unsigned events. | RP-18 |
| RP-AC-12 | Event-driven | When a peer bound by both node id and public key (the key pinned for that node) delivers an unsigned event whose origin is its bound node id, with an origin seq below that node's real first signed seq as the node reports it signed with the pinned key, ctxd shall apply it, and `ctxd rebuild` shall still verify it; an unsigned event at or above that cutoff, from a node that reports no verified cutoff, or relayed for any other origin stays refused under RP-AC-7. | RP-18 |
| RP-AC-13 | Ubiquitous | ctxd shall hold the token this node presents to a peer only in the macOS Keychain, so the `peers` row, the database file and every backup image carry at most a `keychain:` reference to it. | RP-19 |
| RP-AC-14 | Event-driven | When `ctxd server`, `ctxd sync`, `ctxd node`, `ctxd pool enroll` or `ctxd backup` starts and finds a raw outgoing token left by an earlier version in the database, ctxd shall move it into the Keychain, or, if the Keychain cannot take it, clear it from the database with its bytes zeroed and name the peer (never the token) on stderr. | RP-19 |
| RP-AC-15 | Unwanted behavior | If `ctxd node add-peer --token` cannot write the token to the Keychain, then ctxd shall leave the peer and any token it already had unchanged, never print the token, and exit nonzero. | RP-19 |
| RP-AC-16 | State-driven | While a peer has no outgoing token in the Keychain, ctxd shall not send it a pull request, and shall never present a raw stored value as a token. | RP-19 |
| RP-AC-17 | Unwanted behavior | If `ctxd node add-peer` is asked to add a new peer without both `--node-id` and `--public-key` and without `--insecure-unbound`, or with a public key that is not an Ed25519 key in the form `ctxd node identity` prints, or with this node's own id, then ctxd shall refuse it and store nothing. | RP-20 |
| RP-AC-18 | Event-driven | When `ctxd node add-peer` is given a peer's `--node-id` and `--public-key`, ctxd shall pin that key to that node id, so the peer is key-bound (RP-18), and print this node's own id and key, the values `ctxd node identity` prints, for the other side. | RP-20, RP-18 |
| RP-AC-19 | Optional feature | Where `--insecure-unbound` is given, ctxd shall add the peer unbound and warn that it is unauthenticated, and shall refuse the option together with `--node-id` or `--public-key`. | RP-20 |
| RP-AC-20 | Event-driven | When `ctxd init` creates a new node, ctxd shall write `signed_events = true` into its configuration, while the flag's registry default stays off for an existing node. | RP-20 |
| RP-AC-21 | State-driven | While an active peer is unbound, ctxd shall keep syncing it and report it as a warning in `ctxd sync`, `ctxd status` and `ctxd doctor`. | RP-20 |

## 9. Open questions

| # | Question |
|---|---|
| RQ-1 | Tailscale identity header use for tagged nodes (Spec open issue 4) |
| RQ-2 | Event log compaction policy for old superseded revisions (after M6) |
| RQ-3 | **Resolved in v5.** The hub is a temporary Intel MacBook Air; replaced later by a Mac Studio. Neither runs the embedding model as part of being the hub; the daily driver computes embeddings today. |
| RQ-4 | **Owner edit needed (issue 283).** Under option A, a node needs the embedding model cached to embed queries for hybrid search; without it, it serves full text. These owner-written passages still describe hybrid search with no model and are left unchanged for the owner to edit: section 2 (the Air "never runs the embedding model"), section 3 ("Any machine can serve hybrid search over whatever vectors have already arrived" and "serve search without ever running the model") and RQ-3 above. Does the hub cache the model for queries, or serve full text only? |
