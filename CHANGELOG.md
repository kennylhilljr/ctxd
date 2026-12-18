# Changelog

Notable changes to ctxd, newest first. Each entry links the issue it closes.

## Unreleased

### Breaking: a new peer must be paired by key ([#69](https://github.com/kennylhilljr/ctxd/issues/69))

`ctxd node add-peer` now refuses a new peer unless it is given the peer's `--node-id` and `--public-key`. A paired (key-bound) peer may deliver only signed events, each verified against its origin's pinned key, so a peer can no longer replicate unsigned events, including access-control events, under another node's identity.

- **Pairing two machines.** On each machine, `ctxd node identity` prints its node id, its public key and the `add-peer` command the other machine runs. `add-peer` itself prints this node's id and key in the command it tells you to run on the other side, together with the token.
- **New nodes sign.** `ctxd init` now writes `signed_events = true` into a new node's configuration. The flag's built-in default stays off, so an upgraded node does not start signing on its own.
- **Old behavior, explicitly.** `ctxd node add-peer ... --insecure-unbound` adds a peer without a key, as before. Its unsigned events are accepted whatever node they claim to come from.
- **Existing peers keep working.** Nothing changes for a peer added before this version. ctxd warns about every unbound peer in `ctxd node add-peer`, `ctxd sync`, at `ctxd server` startup, and in the `ctxd doctor` check "peer binding".
- **Known limitation: older unsigned history.** A bound peer may deliver only signed events, so a new node that binds an existing node does not receive the events that node wrote before it began signing ([#113](https://github.com/kennylhilljr/ctxd/issues/113)). To join a new node to peers with unsigned history, use the old flow on both machines: `ctxd features set signed_events off` and `--insecure-unbound`. An unbound peer's signed events are refused too, so `--insecure-unbound` works only between nodes that do not sign. Only a node that has never signed can do this: once a node has signed an event, its later unsigned events fail verification and `ctxd rebuild` refuses them, so it must keep signing and bind its peers by key. `add-peer` tells you which case applies.
- **Binding an existing peer.** Turn on signing on the machine you want to bind (`ctxd features set signed_events on`), then run `ctxd node add-peer <name> <url> --role <role> --node-id <id> --public-key <key>` for it on each machine that pulls from it; no token is needed. Do this for every peer that pulls from that machine: a node that has not pinned a key refuses that origin's signed events. Events already stored are not checked again.

Design: [LLD: Replication v4](docs/lld/LLD-replication-v4.md) 7.7; commands: [CLI reference v2](docs/contracts/cli-reference-v2.md).

### Security: outgoing peer tokens fail closed ([#78](https://github.com/kennylhilljr/ctxd/issues/78))

A peer is pulled from only once its outgoing token is in the macOS Keychain. A raw token left in the database by an earlier version is moved to the Keychain at startup or, if the Keychain cannot take it, cleared, and the peer is named on stderr; run `ctxd node add-peer <name> <url> --role <role> --token <token>` again once the Keychain is available. `add-peer --token` that cannot write the Keychain now changes nothing and exits 1.
