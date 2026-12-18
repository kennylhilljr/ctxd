# ctxd key helper build

| | |
|---|---|
| **Supersedes** | [ctxd-keyhelper-build-v1.md](ctxd-keyhelper-build-v1.md) |

The helper requires macOS, a code signing identity and the owner's Touch ID check. Run these steps on the target Mac from the repository root.

```bash
swiftc native/ctxd-keyhelper/main.swift \
  -framework Security -framework LocalAuthentication \
  -o .build/ctxd-keyhelper
codesign --force --options runtime \
  --sign "<owner signing identity>" .build/ctxd-keyhelper
codesign --verify --strict --verbose=2 .build/ctxd-keyhelper
```

Place the signed binary on the server service path. Set `sealed.key_helper` to that absolute path.

## Actions

Every action takes exactly one argument, the pool id. Keys live in the Keychain as generic passwords under the service `dev.ctxd.sealed-pool`, with user-presence access control.

- `create <pool-id>` generates a random 32-byte key, saves it, and prints it in base64; if a key already exists for that pool id it prints the existing key.
- `get <pool-id>` prints the saved key in base64 after a user-presence check.
- `remove <pool-id>` deletes the saved key; a missing key is not an error.
- `store <pool-id>` reads a base64 32-byte key on stdin (never argv, where other processes could read it with `ps`) and replaces any existing Keychain item for that pool id. It uses the same service and user-presence access control as `create`, and prints nothing on success. W2 key transfer (enroll) and W9 `ctxd pool rekey` call it.

Pool ids match `^[A-Za-z0-9_-]+$`, optionally followed by `.rekey-pending`. That suffix is the staging id `ctxd pool rekey` stores the new key under before promoting it.

## Scratch pool test

```bash
.build/ctxd-keyhelper create <scratch-pool-id>
.build/ctxd-keyhelper get <scratch-pool-id>
.build/ctxd-keyhelper remove <scratch-pool-id>
head -c 32 /dev/urandom | base64 | .build/ctxd-keyhelper store <scratch-pool-id>
.build/ctxd-keyhelper get <scratch-pool-id>
.build/ctxd-keyhelper remove <scratch-pool-id>
```

`create` and `get` print a base64 key. They should request user presence. `store` prints nothing; the `get` after it should print a new key. The final signing, installation, Keychain and Touch ID checks belong to the owner because they use owner identity and hardware.
