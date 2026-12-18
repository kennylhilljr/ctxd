# Changelog

Notable changes to ctxd, newest first. Each entry links the issue it closes.

## Unreleased

### Tests: briefs, memory and journal criteria asserted clause by clause ([#173](https://github.com/kennylhilljr/ctxd/issues/173))

New tests close five Partial rows. BS-AC-1: a `normal` brief carries the latest handoff and the open claims within its 9,500-character budget while every other section is filled. BS-AC-2: over the W6 corpus (`test/fixtures/search-bench/`, 200 entries), a query on each decision's topic returns that decision in the top 3 as a one-line preview, with full-text search alone and with hybrid search on (`test/unit/search-decision-rank.test.ts`; `src/bench/searchBench.ts` now exports its fake model helpers for it). BS-AC-4 and MJ-AC-3: an open blocker shows in `micro`, `normal` and `full` briefs and in the SessionStart and SubagentStart briefs, and leaves them once resolved. MJ-AC-1: a preference an agent writes to `_me` through `context_write` lands `proposed`, stays out of briefs, and after approval appears in every client's brief. MJ-AC-2 stays Partial: the day view's order and entry types are now asserted, but its lines show a derived summary rather than the commit subject ([#217](https://github.com/kennylhilljr/ctxd/issues/217)). A long handoff dropped from the brief is filed as [#216](https://github.com/kennylhilljr/ctxd/issues/216). [Test plan v8](docs/test/test-plan-v8.md) records the rows.

### Tests: the human client's `take_over` wins in a `strict` scope ([#167](https://github.com/kennylhilljr/ctxd/issues/167))

`test/unit/claim.test.ts` now covers CL-AC-3. In a `strict` scope with an active overlapping claim, an agent's claim with `take_over: true` is still refused with `CLAIM_OVERLAP` and writes no lease or event, and the human client's claim with `take_over: true` is granted, with the overlap reported. CL-AC-3 is Covered in [Test plan v7](docs/test/test-plan-v7.md). Found on the way: a refused strict claim made with `title` still writes its new task entry ([#213](https://github.com/kennylhilljr/ctxd/issues/213)).

### Tests: M6 exit checks against real processes ([#162](https://github.com/kennylhilljr/ctxd/issues/162))

`test/conformance/purge-mirror.test.ts` runs the two M6 exit checks the sandbox could not. Two real nodes paired with pinned keys: A writes, B pulls the signed entry, A purges it, B pulls again; `ctxd rebuild` on both re-verifies every signature and keeps the stub, and `context_search` over B's real MCP listener does not find the purged text. A `ctxd server` running with `mirror` on reconciles mirror edits: a stale-revision edit gets a `.conflict.md` copy and a `mirror_conflicts` row and changes nothing, a fresh edit applies, and a status edit is recorded as a human-client event. CH-AC-4, FS-AC-3 and FS-AC-4 are Covered in [Test plan v6](docs/test/test-plan-v6.md). Found on the way: the purge event's slug keeps words of the purged title ([#205](https://github.com/kennylhilljr/ctxd/issues/205)).

### Fix: `ctxd export` warns by category and asks before writing ([#165](https://github.com/kennylhilljr/ctxd/issues/165))

`ctxd export` now checks each file it would write before writing any of them, and prints warnings by category with the refs of the entries in each: possible secret (the existing secret detectors) and private path (a home-directory path such as `/Users/<name>`, `/home/<name>`, `C:\Users\<name>` or this machine's own home). With any warning it asks for confirmation; `--yes` confirms without asking, and a run that cannot prompt (not a terminal) without `--yes` exits 1 and writes nothing. A clean export writes as before, and only the entries checked are written. Personal-data markers wait for TQ-3. [CLI reference v3](docs/contracts/cli-reference-v3.md) documents the flags, and [Test plan v5](docs/test/test-plan-v5.md) marks TS-AC-7 Covered.

### Feature: `ctxd purge --rewrite-backups` ([#159](https://github.com/kennylhilljr/ctxd/issues/159))

After the purge, `--rewrite-backups` makes a fresh encrypted backup through `ctxd backup`'s own code and deletes every other backup, in the local backups directory and in `copy_to` while `backups.copy` is on, with their wrapped sealed pool files and node keys and any plaintext temporary file over an hour old that a killed backup left behind. A shared `copy_to` folder loses every ctxd backup but the fresh one, whichever node wrote it; its other files stay. Purged content no longer waits out the 14-day retention in older backups. The search index is compacted before the fresh backup, because an FTS5 delete leaves the purged words in older index segments that `VACUUM INTO` would copy. It refuses before erasing anything when the `backups` flag is off or no `age_recipient` is set, keeps older backups if the fresh one fails, and exits 1 naming any file it could not delete. The purge's `--yes` confirms the deletion too; without it the command previews both and changes nothing.

Requirement: [Context hygiene PRD v3](docs/prd/components/PRD-context-hygiene-v3.md) CH-AC-6, mapped in [Test plan v4](docs/test/test-plan-v4.md); design: [LLD: Context hygiene v1](docs/lld/LLD-context-hygiene-v1.md) 7.6.6 step 5.

### Docs: peer security rules get requirements, criteria and test-plan rows ([#110](https://github.com/kennylhilljr/ctxd/issues/110))

Two rules already enforced since #78 and #69 now have owner-approved requirements in [Replication PRD v8](docs/prd/components/PRD-replication-v8.md): RP-19, the token a node presents to a peer lives only in the macOS Keychain and fails closed, and RP-20, key pairing is the default for a new peer. Criteria RP-AC-12 to RP-AC-20 are mapped in [Test plan v3](docs/test/test-plan-v3.md), and the tests that verify them name their IDs. [Feature flags PRD v4](docs/prd/components/PRD-feature-flags-v4.md) notes that `ctxd init` writes `signed_events` on for a new node while the registry default stays off. [LLD: Replication v6](docs/lld/LLD-replication-v6.md) records the `security-reviewer` review of 7.1 and 7.7. One behavior change: `ctxd status` now prints a warning line for an active unbound peer, as RP-20 requires and as `ctxd sync` and `ctxd doctor` already did ([#136](https://github.com/kennylhilljr/ctxd/issues/136)).

### Fix: a node that has signed keeps signing ([#130](https://github.com/kennylhilljr/ctxd/issues/130))

Once this node has signed an event and pinned its own key, every new local event is signed, even if `signed_events` is switched off in the config or with `CTXD_FEATURE_SIGNED_EVENTS=0`. Before, a flag switched off while a running server signed its first event, or the environment override, left later events unsigned, and `ctxd rebuild` and every peer that pinned the key refused them ("Unsigned event after signature cutoff"). A node that has never signed is unchanged: with the flag off its events stay unsigned. `ctxd features set signed_events off` still refuses a node that has signed.

Requirement: [Feature flags PRD v3](docs/prd/components/PRD-feature-flags-v3.md) FF-AC-5; design: [LLD: Replication v5](docs/lld/LLD-replication-v5.md) 7.7, [LLD: Configuration v3](docs/lld/LLD-configuration-v3.md) 3.1.

### Breaking: a new peer must be paired by key ([#69](https://github.com/kennylhilljr/ctxd/issues/69))

`ctxd node add-peer` now refuses a new peer unless it is given the peer's `--node-id` and `--public-key`. A paired (key-bound) peer may deliver only signed events, each verified against its origin's pinned key, so a peer can no longer replicate unsigned events, including access-control events, under another node's identity.

- **Pairing two machines.** On each machine, `ctxd node identity` prints its node id, its public key and the `add-peer` command the other machine runs. `add-peer` itself prints this node's id and key in the command it tells you to run on the other side, together with the token.
- **New nodes sign.** `ctxd init` now writes `signed_events = true` into a new node's configuration. The flag's built-in default stays off, so an upgraded node does not start signing on its own.
- **Old behavior, explicitly.** `ctxd node add-peer ... --insecure-unbound` adds a peer without a key, as before. Its unsigned events are accepted whatever node they claim to come from.
- **Existing peers keep working.** Nothing changes for a peer added before this version. ctxd warns about every unbound peer in `ctxd node add-peer`, `ctxd sync`, at `ctxd server` startup, and in the `ctxd doctor` check "peer binding".
- **Older unsigned history.** As first released, a bound peer could deliver only signed events, so a new node that bound an existing node did not receive the events that node wrote before it began signing; [#113](https://github.com/kennylhilljr/ctxd/issues/113) (above) now accepts that history from the node itself. The old flow on both machines (`ctxd features set signed_events off` and `--insecure-unbound`) remains available. An unbound peer's signed events are refused too, so `--insecure-unbound` works only between nodes that do not sign. Only a node that has never signed can do this: once a node has signed an event, its later unsigned events fail verification and `ctxd rebuild` refuses them, so it must keep signing and bind its peers by key. `add-peer` tells you which case applies.
- **Binding an existing peer.** Turn on signing on the machine you want to bind (`ctxd features set signed_events on`), then run `ctxd node add-peer <name> <url> --role <role> --node-id <id> --public-key <key>` for it on each machine that pulls from it; no token is needed. Do this for every peer that pulls from that machine: a node that has not pinned a key refuses that origin's signed events. Events already stored are not checked again.

Design: [LLD: Replication v4](docs/lld/LLD-replication-v4.md) 7.7; commands: [CLI reference v2](docs/contracts/cli-reference-v2.md).

### Security: outgoing peer tokens fail closed ([#78](https://github.com/kennylhilljr/ctxd/issues/78))

A peer is pulled from only once its outgoing token is in the macOS Keychain. A raw token left in the database by an earlier version is moved to the Keychain at startup or, if the Keychain cannot take it, cleared, and the peer is named on stderr; run `ctxd node add-peer <name> <url> --role <role> --token <token>` again once the Keychain is available. `add-peer --token` that cannot write the Keychain now changes nothing and exits 1.
