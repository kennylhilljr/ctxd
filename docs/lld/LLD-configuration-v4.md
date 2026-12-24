# ctxd LLD: Configuration and Feature Flags (v4)

| | |
|---|---|
| **Status** | Draft v4 |
| **Date** | 2026-12-23 |
| **Layer** | L4 low-level design |
| **Parent** | [Spec v12](../spec/SPEC-v12.md) section 3 |
| **Implements** | [Feature flags](../prd/components/PRD-feature-flags-v5.md) (FF-1 to FF-8); [Trust and safety](../prd/components/PRD-trust-safety-v5.md) (capture filters) |
| **Owner** | A (agent-generated) by persona `component-designer`; human review at Gate 3 for contracts, persisted schema and access paths |
| **Code** | `src/config/` |
| **Moved from** | Spec v9 section 3 (configuration examples and keys) and 3.1 |
| **Supersedes** | [v3](LLD-configuration-v3.md). v4 adds the per-scope `[nudge.scopes.<name>]` tables (FR-8, #374); the rest is unchanged |

Section numbers are the Spec's own (for example 9.1), unchanged from Spec v9, so references in code comments, PRDs and AGENTS.md still resolve. Detail here is normative; [Spec v12](../spec/SPEC-v12.md) states the system-level design.

## 3. Configuration

The file locations are listed in [Spec v12](../spec/SPEC-v12.md) section 3. This section holds the configuration keys.

```toml
# ~/.config/ctxd/config.toml (example)
[node]
name = "air"                     # stable, human-readable
role = "home"                    # "home" or "roaming"
data_dir = "~/Library/Application Support/ctxd"

[mcp]
listen = "127.0.0.1:7411"

[sync]
listen = "127.0.0.1:7412"
interval_seconds = 120
stale_hours = 24                 # ctxd doctor warns when a peer's last sync is older (W3)
# Peers live in the database (`ctxd node add-peer`), not here: each one needs a token hash
# this machine can verify, which a config file is the wrong place to carry (3.1's notion of
# "per machine, never synced" config is for behavior flags, not secrets).

[brief]
micro_tokens = 300
normal_tokens = 1500
full_tokens = 4000

[nudge]
enabled = true
min_minutes_between = 30
turns_threshold = 20
completion_markers = ["done", "implemented", "merged", "complete"]

[nudge.scopes.sample-app]        # optional, per scope (FR-8); any [nudge] key
turns_threshold = 10

[nudge.scopes."team.notes"]      # quote a name that has dots or spaces
enabled = false

[scope_map]                      # optional path or remote to scope mapping
"~/code/notes" = "notes"
"github.com/example/sample-app" = "sample-app"

[backup]
age_recipient = "age1..."
copy_to = ""                     # optional, e.g. a Google Drive folder path
schedule = "03:15"               # local HH:MM for the scheduled backup agent (W4)
```

**Per-scope nudge rules (FR-8).** A `[nudge.scopes.<name>]` table applies to Stop hooks in sessions whose resolved scope is exactly `<name>`. It accepts `enabled`, `min_minutes_between`, `turns_threshold` and `completion_markers`; a key it leaves out takes the `[nudge]` value, and a `completion_markers` list replaces the global list. `enabled = false` turns that scope's nudge off. `[nudge] enabled = false` and the `hooks.nudge` flag (3.1) turn every scope off, whatever a scope table says. A session with no scope is not nudged, so no table applies to it. If a session moves to another scope, the nudge state of [LLD: Hooks](LLD-hooks-v8.md) 9.3 (turns, last HEAD, last handoff, last nudge) is kept separately for each scope; only the loop guard is shared, so a session is never blocked twice in a row. An unknown key in a scope table makes the whole file invalid, with an error that names the table, the key and the allowed keys; hooks still exit 0 and run as they do with no config file.

### 3.1 Feature flags

Implements [PRD-feature-flags-v5](../prd/components/PRD-feature-flags-v5.md). One registry in code
(`src/config/flags.ts`): every flag has a name, a default, the milestone that introduced it, a
description and a stated off-behavior; a flag may name a parent, whose own "off" silences it
regardless of its own setting (`hooks.*` under `hooks`). Nothing reads a flag that is not in the
registry.

```toml
[features]                          # per machine; never synced
"hooks.nudge" = false
metering = false
```

**Three layers, last one wins:** the registry default, then `[features]` in `config.toml`, then
`CTXD_FEATURE_<NAME>` (the name upper-cased, dots as underscores; only the literal strings `0` and
`1` are recognized, anything else is ignored). `ctxd features` reports each flag's effective value
and which layer decided it (`default`, `config` or `environment`).

**Live, with no restart.** A hook process loads `config.toml` fresh on every invocation already (a
new process per call), so flag resolution there is live by construction; hooks never call the
server to check a flag, so a disabled hook exits 0 even with the server down. The long-running
server reloads `config.toml` once per incoming request rather than caching it: one small file
parse, and the only way a flag flip takes effect without a restart.

**Safety.** Off never deletes, rewrites or un-syncs data; it only stops new work, and turning a
flag back on resumes from the event log. The `tools/list` payload never varies by flag (`toolDefinitions()`
takes no flag input), so disabling a feature never changes the tool surface or its token cost. A
tool call that specifically needs a disabled feature fails with `NOT_ALLOWED` and the hint
`` Feature `<name>` is disabled on this machine. `` (`requireFlag`); M3's flags change behavior
instead of refusing a call, so the first real use of this is `sync` landing later in M3.

**`ctxd features`** (human only, since it is a local file edit reachable only from the terminal,
never from an MCP tool): no arguments lists every flag; `set <name> on|off` writes `[features]`
after validating the name against the registry. It refuses `set signed_events off` (exit 1, config untouched) once the
local node's own key is pinned in `node_keys`: from `first_signed_seq` on, an unsigned event from this
node fails verification (`Unsigned event after signature cutoff`) in `ctxd rebuild` and on every peer
that pinned the key, so switching signing off would not be safe (no data loss). A pinned peer key or a
missing database does not block it. The refusal is checked before the config is written, so it cannot see a
first signature that a running server makes in between, and it does not cover the
`CTXD_FEATURE_SIGNED_EVENTS=0` override. The write path closes both: once the local key is pinned it signs
every new local event whatever the flag resolves to ([LLD: Replication](LLD-replication-v5.md) 7.7, #130),
so the registry's off meaning for `signed_events` applies only to a node that has never signed.

### 3.2 Additional configuration keys

The mobile inbox's `[inbox]` keys (`transport`, `dir`, `endpoint`, `pull_limit`, `publish_scopes`) are in [LLD: Mobile inbox](LLD-mobile-inbox-v1.md) 17.6.

Scope resolution and bypass, which read `scope_map` and `hooks.bypass_patterns`, are specified in [LLD: Hooks](LLD-hooks-v1.md) section 3.3.

```toml
[hooks]
bypass_patterns = ["/tmp/**", "**/scratch/**"]
session_start_max_chars = 9500     # Claude Code shows about 10,000 characters inline
crash_grace_minutes = 30           # crash sweep (9.10)

[mirror]                           # Markdown mirror (12.1); human only
enabled = false
dir = "~/Library/Application Support/ctxd/mirror"

[local_model]                      # M6 proposal worker; loopback HTTP only
endpoint = "http://127.0.0.1:11434/api/generate"
model = "ctxd-local"
timeout_ms = 30000

[skills]                           # native skill sync (12.2)
sync_clients = []                  # e.g. ["claude-code", "codex"]
include_scopes = ["_me"]           # pool profiles or projects only if listed explicitly

[journal]
digest_node = "air"                # the one node that writes weekly digests (11.5)
digest_weekday = "sunday"

[[capture_filters]]                # user rules applied to mechanical captures (6.1 step 4b)
pattern = "(?i)corp-internal\\.example\\.com"
replace = "[internal-host]"
```
