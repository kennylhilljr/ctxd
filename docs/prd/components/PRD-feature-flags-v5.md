# ctxd Component PRD: Feature Flags (v5)

| | |
|---|---|
| **Status** | Draft v5 |
| **Date** | 2026-12-22 |
| **Supersedes** | [v4](PRD-feature-flags-v4.md) |
| **Parent** | [ctxd PRD v10](../PRD-v10.md) |
| **Siblings** | [Knowledge model](PRD-knowledge-model-v4.md), [Persona pools and access](PRD-pools-access-v4.md), [Hooks and agent lifecycle](PRD-hooks-v7.md), [Claims and write intent](PRD-claims-v4.md), [Trust and safety](PRD-trust-safety-v5.md), [Context hygiene](PRD-context-hygiene-v3.md), [Replication](PRD-replication-v10.md), [Briefs and search](PRD-briefs-search-v5.md), [Filesystem view](PRD-filesystem-view-v3.md), [Skills](PRD-skills-v3.md), [Memory and journal](PRD-memory-journal-v2.md), [Mobile inbox](PRD-mobile-inbox-v2.md) |
| **Spec** | [Spec v12](../../spec/SPEC-v12.md) (HLD) sections 3.1, 7.7 (signing on a node that has signed), 9.1 (R7) and 13 (`features`); detail in [LLD: Configuration](../../lld/LLD-configuration-v3.md) and [LLD: Replication](../../lld/LLD-replication-v15.md) 7.7 |
| **Acceptance tests** | [Test plan v59](../../test/test-plan-v59.md), FF section |
| **Parent requirements elaborated** | FR-57; NFR-11 |

## Changes in v5

Earlier changes are listed in [v4](PRD-feature-flags-v4.md) and before.

- **`semantic_search.compute` off still needs a cached model for hybrid search** ([issue 283](https://github.com/kennylhilljr/ctxd/issues/283), decided by the owner in [ADR 0005](../../adr/0005-hybrid-query-model.md)). The flag controls only whether this machine computes entry vectors. Serving hybrid search also means embedding each query, so the machine needs the matching model cached locally; without it, search is full text. The row in section 4 says so. The flag's default and behavior are unchanged, and no requirement or criterion changes.
- **Links.** The header and section 6 point to the current versions.

## 1. Purpose

ctxd runs inside my daily work: hooks fire in every Claude Code and Codex session, sync moves data between Macs, and later milestones add backups, a mirror, semantic search and sealed pools. Any of these can misbehave. I need to switch any optional behavior off on one Mac in seconds, without uninstalling anything, losing data or waiting for a fix, and switch it back on later with everything caught up.

## 2. How flags work

- **One registry in code.** Every flag is declared once with its name, default, the milestone that introduced it, a one-line description, and what turning it off does. Nothing reads a flag that is not in the registry.
- **Per machine.** Flags live in that machine's `~/.config/ctxd/config.toml` under `[features]` and are never synced. Each Mac decides for itself.
- **Three layers, last one wins:** the registry default, then the config file, then an environment variable (`CTXD_FEATURE_<NAME>=0` or `1`, the name upper-cased with dots as underscores). The environment layer lets me disable something for one session or one command without editing a file.
- **Live.** The server applies a change within a few seconds without a restart. Hooks read flags locally from the config file and environment, never from the server, so a disabled hook returns at once with exit 0 even when the server is down.
- **Nested.** A parent flag turns off its children: `hooks` off silences every hook, whatever the individual hook flags say.
- **Visible.** `ctxd features` lists every flag with its effective value and where it came from (default, config or environment). `ctxd status` and `ctxd doctor` list anything switched off.
- **Human only.** `ctxd features set <name> on|off` writes the config file; agents cannot change flags through MCP tools.

## 3. Safety rules

- **Off never deletes.** Turning a feature off stops new work; it never removes or rewrites events, entries, files or configuration. Turning it back on resumes from the event log and catches up.
- **The tool surface stays fixed.** Disabling a feature never removes an MCP tool, so the tool list and its token cost do not change. A call that needs a disabled feature fails with `NOT_ALLOWED` and the hint "Feature `<name>` is disabled on this machine."
- **Hooks fail open.** With a hook feature off, that hook exits 0 with no output, as if ctxd were not installed.
- **Risky new features start off.** Anything that changes what leaves the machine (sync, backups copied elsewhere), writes outside ctxd's data folder (skill sync, the mirror) or needs hardware or keys (sealed pools, a local model) ships with its flag off.

## 4. Flags

| Flag | Default | From | Off means |
|---|---|---|---|
| `hooks` | on | M2 | Every hook exits 0 at once (the master switch) |
| `hooks.session_start` | on | M2 | No brief injected at session start, resume, compaction or for subagents |
| `hooks.nudge` | on | M2 | The Stop hook never blocks to ask for a handoff |
| `hooks.commit_journal` | on | M2 | Commits are not recorded or journaled |
| `hooks.session_end` | on | M2 | No session journal entry or mechanical claim release at session end |
| `hooks.checkpoint` | on | M2 | No PreCompact checkpoints |
| `hooks.crash_sweep` | on | M2 | Orphaned sessions are left as they are |
| `hooks.path_guard` | on | M2 | File tools may touch ctxd's data folder |
| `hooks.prompt_search` | off | M2 | No search on each prompt (read moment R7) |
| `claims.mechanical_release` | on | M2 | Claims are released only explicitly |
| `review.remembered_rules` | on | M2 | Remembered approval rules are ignored; everything proposed waits for review |
| `metering` | on | M1 | Response sizes are not recorded |
| `sync` | off | M3 | This machine neither pulls from nor serves peers; its log keeps growing locally and catches up when switched on |
| `sync.serve` | on | M3 | Peers cannot pull from this machine (it still pulls, if `sync` is on) |
| `backups` | off | M4 | No nightly backup |
| `backups.copy` | off | M4 | Backups stay on this machine (no copy to `copy_to`) |
| `statusline` | on | M4 | `ctxd statusline` prints nothing |
| `importance` | on | M5 | Briefs and search fall back to the Spec v6 ranking without importance |
| `semantic_search` | off | M5 | Full-text search only |
| `semantic_search.compute` | off | M5 | This machine never computes entry vectors itself; it still serves hybrid search over vectors that arrive through sync while the matching model is cached locally to embed the query, and full text otherwise ([Replication v10](PRD-replication-v10.md) RP-17, [ADR 0004](../../adr/0004-embeddings-replicate.md), [ADR 0005](../../adr/0005-hybrid-query-model.md)) |
| `digest` | on | M5 | No weekly digests from this machine |
| `skills.native_sync` | off | M5 | Skills are not written into client skill folders, and nothing already synced is changed |
| `mirror` | off | M6 | The Markdown mirror is neither written nor watched |
| `signed_events` | off (`ctxd init` writes it on for a new node) | M6 | New events are not signed, unless this node has already signed one (then it keeps signing, since its later unsigned events would fail verification); signatures on existing events are still verified |
| `sealed_pools` | off | M6 | Sealed pools stay locked and cannot be opened; their data stays encrypted |
| `local_model` | off | M6 | No local model summaries or suggestions |

## 5. Component requirements

| ID | Requirement | Parent | Priority |
|---|---|---|---|
| FF-1 | One flag registry; every flag has a default, milestone, description and off behavior | FR-57 | P0 |
| FF-2 | Defaults, then config file, then environment variable; per machine; never synced | FR-57 | P0 |
| FF-3 | Live reload in the server; hooks read flags locally and exit 0 when off, even with the server down | FR-57, NFR-9 | P0 |
| FF-4 | Parent flags disable their children | FR-57 | P1 |
| FF-5 | `ctxd features` and `ctxd features set`; disabled flags shown by `status` and `doctor` | FR-57 | P0 |
| FF-6 | Off never deletes or rewrites data; on resumes and catches up | NFR-11 | P0 |
| FF-7 | The MCP tool list never changes with flags; disabled features answer `NOT_ALLOWED` with a hint | NFR-4 | P0 |
| FF-8 | Each flag has a test proving its off path is inert and that turning it back on resumes correctly | NFR-11 | P0 |

## 6. Acceptance criteria

> Owner: A (agent-generated) by persona `product-writer`, derived from the requirements above; pending the owner's approval at Gate 1. Verification status per criterion: [test plan](../../test/test-plan-v59.md).

| ID | EARS pattern | Acceptance criterion | Traces to |
|---|---|---|---|
| FF-AC-1 | State-driven | While `CTXD_FEATURE_HOOKS=0` is set in the environment, every ctxd hook shall exit 0 with no output and no server call, without any configuration file being edited. | FF-2, FF-3 |
| FF-AC-2 | Event-driven | When `sync` is switched back on after a period off, the node shall converge with its peers with no event lost. | FF-6, FF-8 |
| FF-AC-3 | Event-driven | When the human runs `ctxd features set hooks.nudge off`, the next Stop hook shall not nudge, without any restart. | FF-3, FF-5 |
| FF-AC-4 | Ubiquitous | The `tools/list` payload shall be byte-for-byte identical with every flag off and with every flag on. | FF-7 |
| FF-AC-5 | State-driven | While this node's own key is pinned, ctxd shall sign every new local event, even when `signed_events` resolves to off through the config file or the environment. | FF-6 |
