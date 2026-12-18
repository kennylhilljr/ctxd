# Changelog

Notable changes to ctxd, newest first. Each entry links the issue it closes.

## Unreleased

### Fix: a signature made in a sealed pool pins this node's key in the main database ([#134](https://github.com/kennylhilljr/ctxd/issues/134))

A write into a sealed pool now signs with the node's own key file (beside the main database, not a second one beside the sealed file) and pins the key in the main database as well as the sealed one. Before, if this node's first signed event went to a sealed scope, only the sealed database pinned the key: `ctxd features set signed_events off` allowed switching off, and later unsealed writes could be unsigned past the cutoff. A sealed signed write after an unsealed one also no longer fails with "Public key changed". A sealed database that already pins this node's key alone is reconciled into the main database the next time the pool is opened (same key: the main cutoff is kept, and a promoted pin starts after this node's last main event; a key file left beside the sealed database is adopted when the main one does not exist; another key: the pool refuses to open, neither pin is replaced). `sealed_pools` ships off. Design: [LLD: Replication v8](docs/lld/LLD-replication-v8.md) 7.7.

### Peer and persona tokens: three hardening fixes ([#137](https://github.com/kennylhilljr/ctxd/issues/137))

- **Keychain writes keep the secret off the command line.** ctxd now passes a token to the macOS `security` tool on its standard input (`security -i`) instead of as a `-w` argument, so another process of the same user can no longer read it from the process list while `ctxd node add-peer`, `ctxd persona`, `ctxd inbox set-token` or the startup token migration runs. ctxd reads each value back after writing it and fails if the Keychain does not hold it. A value with a control character (such as a newline), or a command longer than 3000 bytes, is refused; the tokens ctxd generates are 64 hex characters.
- **The startup token migration skips only the row it cannot change.** A database error (for example SQLITE_BUSY) while clearing one peer's raw outgoing token no longer stops the migration for the remaining peers. The peer is named on stderr, `ctxd doctor` keeps reporting it, and the next startup retries it.
- **The incoming token file is created 0600.** `ctxd node add-peer` now creates `tokens/peer-<name>.token` with mode 0600 in one step, so it is never readable under the umask first. A leftover file or link at that path is removed and replaced, never written through.

### `ctxd doctor` warns, not fails, on an unbound peer ([#138](https://github.com/kennylhilljr/ctxd/issues/138))

`ctxd doctor` checks now have a warning level: a check printed as `WARN` is shown but does not make doctor exit 1. The "peer binding" check uses it, so an active unbound peer (one with no pinned node id and key, whether added with `--insecure-unbound` or before key binding was the default) prints `WARN peer binding: ...` instead of `FAIL`, as the RP-20 wording approved in [#110](https://github.com/kennylhilljr/ctxd/issues/110) requires: an unbound peer keeps syncing and is flagged as a warning. Before, a deliberately unbound pair kept `ctxd doctor` failing for good, which could hide real failures behind it. Every other check is unchanged. Design: [LLD: Operations v5](docs/lld/LLD-operations-v5.md) 12.

### `ctxd status` warns about an unbound peer ([#136](https://github.com/kennylhilljr/ctxd/issues/136))

`ctxd status` now prints a `warning:` line naming every active peer that is not key-bound, with the same text as `ctxd sync` and a pointer to `ctxd doctor`. Before, `ctxd node add-peer`, `ctxd sync`, `ctxd server` startup and `ctxd doctor` reported an unbound peer but `ctxd status` did not. Bound and revoked peers are not listed, and the one-line `ctxd statusline` is unchanged. Design: [LLD: Replication v7](docs/lld/LLD-replication-v7.md) 7.7.

### A paired peer delivers its own older unsigned history ([#113](https://github.com/kennylhilljr/ctxd/issues/113))

A node created before signing existed keeps its older events unsigned after it turns `signed_events` on. A peer that binds it by key now receives that history. Each pull response from a node that has signed carries its real first signed seq, signed with its key; the puller checks it against the pinned key and then accepts an unsigned event from that peer when its origin is the peer's own bound node id and its origin seq is below that cutoff. Nothing else unsigned is accepted from a key-bound peer, including unsigned history it relays for another node; bind that node directly to receive its history. Both nodes need this version. Events refused under the earlier rule are retried and applied on the next pull. Requirement RP-18 is narrowed and criterion RP-AC-7 reworded, with the new criterion RP-AC-12 ([Replication PRD v8](docs/prd/components/PRD-replication-v8.md)); design: [LLD: Replication v6](docs/lld/LLD-replication-v6.md) 7.1 and 7.7.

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
