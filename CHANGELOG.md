# Changelog

Notable changes to ctxd, newest first. Each entry links the issue it closes.

## Unreleased

### Tests: the mobile inbox Worker is typechecked and tested ([#145](https://github.com/kennylhilljr/ctxd/issues/145))

`cloud/mobile-inbox-worker` has a `typecheck` script and a lockfile, and its `fetch` handler has tests that the root `npm test` runs with no Cloudflare account: token roles (a client token can only append and read allowlisted briefs; the hub token can only pull, ack, report status and publish briefs), the MI-5 bounds, the rate limit and queue cap, ack deletes, brief publishing, the status codes and required fields in `openapi.yaml`, and the hub's own `CloudflareInboxTransport` against the real handler. The hub pull engine gains a test for the 32 KB payload bound, so MI-AC-3 is covered in [Test plan v3](docs/test/test-plan-v3.md). No behavior changes.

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
