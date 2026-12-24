# Client sandboxes: keep agents out of ctxd's folders

ctxd's data directory holds your database and backups. The ctxd config directory holds the client tokens. An agent's shell commands run as you, so they can read both unless the client's sandbox says otherwise. Exclude both directories.

The default locations are:

- data: `~/Library/Application Support/ctxd`
- config: `~/.config/ctxd`

If you moved them (`data_dir` in the config, or `--config`), use your paths. `ctxd doctor` prints the ones to exclude.

Agents reach ctxd through its MCP server and hooks, which run outside the shell sandbox, so this does not stop them working. A `ctxd` command typed by an agent into its sandboxed shell will be refused; run such commands yourself.

## Claude Code

Merge into `~/.claude/settings.json`:

```json
{
  "sandbox": {
    "enabled": true,
    "allowUnsandboxedCommands": false,
    "filesystem": {
      "denyRead": ["~/Library/Application Support/ctxd", "~/.config/ctxd"],
      "denyWrite": ["~/Library/Application Support/ctxd", "~/.config/ctxd"]
    }
  },
  "permissions": {
    "deny": ["Read(~/Library/Application Support/ctxd/**)", "Read(~/.config/ctxd/**)", "Edit(~/Library/Application Support/ctxd/**)", "Edit(~/.config/ctxd/**)"]
  }
}
```

`sandbox` covers shell commands; the `permissions` rules cover the file tools. `allowUnsandboxedCommands: false` stops a command from asking to run outside the sandbox; leave it out if you want to approve such requests one at a time. Do not add either directory to `allowRead`.

## Codex

`sandbox_mode = "workspace-write"` and `"read-only"` limit writes but still allow reading your home folder. Use a permission profile instead. In `~/.codex/config.toml`, remove any `sandbox_mode` line (and `[sandbox_workspace_write]` table), then add:

```toml
default_permissions = "ctxd-guard"

[permissions.ctxd-guard]
extends = ":workspace"

[permissions.ctxd-guard.filesystem]
"~/Library/Application Support/ctxd" = "deny"
"~/.config/ctxd" = "deny"
```

`default_permissions` is a top level key, so put it above the first `[table]` in the file. Settings carried in `sandbox_workspace_write`, such as extra writable folders or network access, need to move into the profile. Do not pass `--sandbox` on the command line, which replaces the profile for that session.

## Check

Run `ctxd doctor`. It reads only the two user-level files above, never changes them, and prints `WARN` for a client that does not show the exclusion. Project settings, managed settings and command line options can change what a session actually does, so also ask the agent to list one of the folders and confirm it is refused.
