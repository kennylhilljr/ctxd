# Tailscale exposure (SPEC section 10.2)

Expose only the sync listener, to the tailnet only:

```bash
tailscale serve --bg --https=443 --set-path=/ctxd-sync http://127.0.0.1:7412
```

Verify the exact `serve` syntax for the installed Tailscale version.

**Never use `tailscale funnel`**, or any other public tunnel (ADR 0003).

ACL intent: only devices tagged `tag:ctxd-node` may reach port 443 on other `tag:ctxd-node` devices.

## Hub checklist (SPEC section 12)

The hub is the Mac that stays on, serves peers through `tailscale serve` above, and takes nightly
backups. Settings to check once, not re-verified by any ctxd command:

- Prevent sleep on power (System Settings > Lock Screen, or `pmset -c sleep 0` for a headless box).
- Restart automatically after a power failure (System Settings > General > Energy, "automatically
  start up after a power failure" or the UPS-equivalent setting if there is no UPS).
- FileVault on. Accept a manual unlock after power outages; ctxd never stores the FileVault
  passphrase or tries to automate around it.
- Battery charge limiting, if the hardware supports it, to reduce wear on a Mac that stays plugged
  in.

`ctxd doctor` (M4 slice 4) checks FileVault's own status on every run; the sleep, restart and
charge-limiting settings are not independently re-checked by any ctxd command, so this list is the
source of truth for them.

## Migrating to a new hub

Follow the [hub migration runbook](../docs/runbooks/hub-migration-v1.md). It covers stopping the old
hub, copying the data directory and the config directory (which holds `tokens/`), `ctxd node adopt`
(which renames the copied node and keeps its node ID; the signing key file sits in the data directory
and travels with the copy, so peers still recognize it),
moving the `tailscale serve` configuration above, verification and rollback. Run the hub checklist
above on the new machine before you accept the move.

The tokens the hub presents when it pulls from peers live only in the old Mac's Keychain, so the
copy does not carry them. Until they are supplied again, the new hub cannot pull from its peers
(peers can still pull from it). Supply them before the runbook's verification step: for each peer,
copy `tokens/peer-<old-hub-name>.token` from the peer (the file is named after the name that peer
records for the hub) and run, on the new hub,
`ctxd node add-peer <peer-name> <peer-url> --role <peer-role> --token <copied token>`. That updates
the hub's existing entry for the peer.

Peers need no change if the new hub takes over the old sync URL (the same MagicDNS name). If the URL
does change, update it on each peer, under the name that peer already records for the hub (the old
hub name; adoption renames the node but not the peers' entries for it):

```bash
ctxd node add-peer <recorded-hub-name> <new-hub-url> --role <hub-role>
```

Without `--token`, `--node-id` or `--public-key` that call changes only the URL; the peer's token
and key binding stay as they were, and they still match because adoption keeps the identity. If a
peer's entry for the hub is still unbound (added with `--insecure-unbound`), bind it in the same call
by adding `--node-id <hub-node-id> --public-key <hub-public-key>`, both printed by
`ctxd node identity` on the new hub. Do not revoke and re-pair instead: `add-peer` refuses a revoked
name. Then run `ctxd sync` from each peer.

### Pairing a peer

A new peer is key-bound. On each machine, `ctxd node identity` prints its node ID, its public key
and the `add-peer` line the other machine runs. Pair two machines with:

```bash
ctxd node add-peer <peer-name> <peer-url> --role <home|roaming> --node-id <peer-node-id> --public-key <peer-public-key>
```

Replace every angle bracket. Pairing takes three calls, since each side's token exists only once
the other side has generated it. Machine A adds B as above; the call writes
`tokens/peer-<B's name>.token` and prints the line B runs, with `--token` set to that file's
contents. B's call writes its own token file; A then reruns its `add-peer` call for B with `--token`
set to the contents of that file. `--insecure-unbound` in place of `--node-id` and `--public-key`
keeps the older unpaired mode; it needs signing off on both machines and works only between nodes
that have never signed.
