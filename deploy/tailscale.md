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
(which renames the copied node and keeps its node ID, so peers still recognize it), moving the
`tailscale serve` configuration above, and rollback. Run the hub checklist above on the new machine
before you accept the move.

The tokens the hub presents when it pulls from peers live only in the old Mac's Keychain, so the
copy does not carry them. Until they are supplied again, the new hub cannot pull from its peers
(peers can still pull from it). Supply them before the runbook's verification step. If the sync
URL changes, the re-pairing below does it; otherwise, for each peer, copy
`tokens/peer-<old-hub-name>.token` from the peer and run
`ctxd node add-peer <peer-name> <peer-url> --role <peer-role> --token <copied token>` on the new hub.

Peers need no change if the new hub takes over the old sync URL (the same MagicDNS name). A peer's
recorded URL is set only when it is added, and rerunning `ctxd node add-peer` for an existing peer
does not change it. If the URL does change, re-pair each peer with the key-bound form. This needs
the name passed to `ctxd node adopt` to differ from the old hub's name, since a revoked name cannot
be added again. On the new hub, `ctxd node identity` prints its node ID, public key and the
`add-peer` line; on each peer run:

```bash
ctxd node revoke <old-hub-name>
ctxd node add-peer <new-hub-name> <new-hub-url> --role <hub-role> --node-id <hub-node-id> --public-key <hub-public-key> --token <hub-token-for-this-peer>
```

The node ID and public key are the same as before, since adoption keeps the identity. The token is
the contents of `tokens/peer-<peer-name>.token` copied to the new hub with its config. `add-peer`
then writes a new token file on the peer; copy its contents to the hub and run
`ctxd node add-peer <peer-name> <peer-url> --role <peer-role> --token <copied token>` there, which
updates the hub's existing entry for that peer. Then run `ctxd sync` from each peer.
