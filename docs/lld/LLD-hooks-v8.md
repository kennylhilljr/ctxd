# ctxd LLD: Hooks and Agent Lifecycle (v8)

| | |
|---|---|
| **Status** | Draft v8; the direct-store hook model in 9.1 is pending the owner's approval at Gate 2 ([Spec v12](../spec/SPEC-v12.md)) |
| **Date** | 2026-12-23 |
| **Layer** | L4 low-level design |
| **Parent** | [Spec v12](../spec/SPEC-v12.md) sections 3 (scope resolution) and 9 |
| **Implements** | [Hooks and agent lifecycle](../prd/components/PRD-hooks-v7.md) (HK-1 to HK-26); path guard and bypass from [Trust and safety](../prd/components/PRD-trust-safety-v5.md) (TS-13, TS-14) |
| **Owner** | A (agent-generated) by persona `component-designer`; human review at Gate 3 for contracts, persisted schema and access paths |
| **Code** | `src/hooks/` |
| **Moved from** | Spec v9 section 3 (scope resolution, bypass) and sections 9.1 to 9.11; Spec v10 draft W5.2 and the W5 PreCompact limitation |
| **Supersedes** | [v7](LLD-hooks-v7.md); v8 adds the SubagentStart entry to the Codex configuration in 9.5, which 9.2 already listed for both clients (HK-2, [#376](https://github.com/kennylhilljr/ctxd/issues/376)). v7 also checks bypass (3.3) against the session directory of [LLD: MCP server](LLD-mcp-server-v5.md) 8.4 step 1, `CLAUDE_PROJECT_DIR` when the client sets it, the directory the `ctxd mcp` launcher resolves its bypass and scope from (8.4 steps 1 and 2), so a bypassed project bypasses its hooks even when the hook runs elsewhere ([#345](https://github.com/kennylhilljr/ctxd/issues/345)). v6 specified the sources-used card in 9.11 on the verified Claude Code mod API, behind `hooks.sources_card` ([#164](https://github.com/kennylhilljr/ctxd/issues/164)). v5 recorded in 9.1 and 9.7 that a Claude Code hook's deadline is 80% of the per-event timeout ctxd installs (`installedTimeoutMs`), not 80% of Claude Code's 600 second default (issue 277). v4 recorded that hooks open the store directly and never call the server (issue 219): 9.1 replaces the token and server-unreachable rules with store access, a 100 ms busy timeout and store failure handling; 3.3, 9.7 and 9.9 follow. v3 recorded the client facts confirmed in Spec v11 section 16, items 1, 2 and 9 (#232) |

Section numbers are the Spec's own (for example 9.1), unchanged from Spec v9, so references in code comments, PRDs and AGENTS.md still resolve. Detail here is normative; [Spec v12](../spec/SPEC-v12.md) states the system-level design.

## 3. Files and configuration

Only 3.3 lives here. File locations are in [Spec v12](../spec/SPEC-v12.md) section 3; configuration keys and feature flags are in [LLD: Configuration](LLD-configuration-v3.md).

### 3.3 Scope resolution and bypass

Repositories hold no ctxd files. Bindings between repositories and scopes live only in ctxd's database (`scope_repos`), so scope and pool names never reach a repository or GitHub.

**Scope resolution order** (first match wins). Implements [PRD-hooks-v6](../prd/components/PRD-hooks-v6.md) section 2.1.

1. **Repository identity.** Find the repository root by walking up to a `.git` directory or `.git` file (worktrees), read its config file directly (no `git` subprocess) and take `remote "origin"` `url`. Normalize it as follows, then look it up in `scope_repos`:
   - `git@host:owner/repo.git`, `ssh://git@host/owner/repo` and `https://host/owner/repo.git` all become `host/owner/repo`;
   - the result is lowercased and loses any trailing `.git`.
2. `scope_map` entry for the repository root path or `cwd` prefix.
3. **No match.** The session uses only `_me`. The SessionStart brief includes the notice: `This repository is not bound to a ctxd scope. Bind it with: ctxd scope bind <scope> --repo <normalized origin>`.

**Bypass.** Before resolution, if `CTXD_BYPASS` is `1` or `true`, or if the hook process's working directory or the session directory matches any glob in `hooks.bypass_patterns`, every hook exits 0 immediately with no output, before the store is opened (9.9). The session directory is the one the `ctxd mcp` launcher uses ([LLD: MCP server](LLD-mcp-server-v5.md) 8.4 steps 1 and 2): `CLAUDE_PROJECT_DIR` when the client sets it (Claude Code sets it for hooks to the directory the session started in), otherwise the working directory. Either match bypasses: a bypassed project bypasses its hooks wherever they run, and a session that moves into a bypassed directory still leaves no trace there (HK-AC-7). This covers hooks only; what the launcher does for a bypassed directory is in 8.4 step 2. Scope resolution below still follows the hook's `cwd`.

## 9. Hooks

### 9.1 Hook CLI contract

```
ctxd hook <event> --client <claude-code|codex> [--scope <name>]
```

- **Input:** reads the hook JSON from stdin. Both clients send `session_id`, `cwd`, `hook_event_name` and `transcript_path` on the events ctxd uses. SessionStart adds `source` (`startup`, `resume`, `clear` or `compact`; Claude Code also sends `fork`). PreCompact and PostCompact add `trigger` (`manual` or `auto`). Stop adds `last_assistant_message` and the boolean `stop_hook_active` ([Spec v12](../spec/SPEC-v12.md) section 16 item 1).
- **Scope:** resolved from `cwd` (section 3) unless `--scope` is given.
- **Store:** the hook opens the node's `ctxd.db` itself and reads and writes it in process. It never contacts `ctxd server` and reads no token, so a stopped server changes nothing for a hook. Writes share the database with the server and other hooks under SQLite WAL, which serializes writers. A hook's connection waits at most 100 ms (`HOOK_BUSY_TIMEOUT_MS`, `src/cli/hook.ts`), or the dispatch budget left when the store opens if that is less, for another process's write lock; better-sqlite3 waits synchronously, so the deadline below could not interrupt a longer wait. The 100 ms bounds only that lock wait, not other synchronous work.
- **Output:** per event and client, as specified below.
- **Exit code:** 0 in all failure cases except an intentional Stop block, so ctxd never breaks a session.
- **Deadline:** an internal budget of 80% of the timeout for that event, and never more than 1 second for synchronous work on SessionStart and Stop. Where the adapter lists the timeout ctxd itself installs for the event (`installedTimeoutMs`, 9.7), that is the timeout: Claude Code 5 seconds on SessionStart, SubagentStart, PreCompact, Stop and PostToolUse, 2 on SessionEnd and 3 on PreToolUse (9.4), so budgets of 1, 4, 4, 1, 4, 1.6 and 2.4 seconds. That timeout bounds the whole process, so time already spent in the call (loading config, reading stdin) comes out of the budget; Node's own startup is not counted and fits in the remaining 20%. A user who edits a timeout in the client's settings does not change the budget. Otherwise the timeout is the adapter's default (9.7); Claude Code's 600 seconds applies only to an event ctxd does not install (UserPromptSubmit). An adapter whose client default is far longer than the timeout ctxd installs declares its own whole-call cap instead (`hookBudgetMs`): Codex 1 second on every event (HK-6), inside the 3 seconds ctxd installs; time already spent in the call (loading config, reading stdin) comes out of that cap, and when none is left the hook skips its work and exits 0. Work that cannot finish in time is detached (9.7).
- **Store unreachable.** If the store is missing, corrupt or locked, the hook skips the work that needs it and exits 0 within its deadline, printing at most a one-line notice (HK-AC-3). Today both print nothing: a store that fails to open skips dispatch, and a lock that outlasts the busy timeout fails the call (usually at the session update before the handler runs), which the deadline wrapper turns into no output. The server being stopped is not a failure case for hooks, since they do not use it; HK-AC-3's server-unreachable clause holds because of that.

### 9.2 Event handling

| Hook event | Clients | ctxd action | Output |
|---|---|---|---|
| SessionStart `startup` | both | Run the crash sweep (9.10); compute the session working set (10.5, honoring `CTXD_POOL`); build the `normal` brief from it within `session_start_max_chars`, adding the out-of-pool or unassigned notice when applicable; register `session_ref`; record session-start | Plain text brief on stdout (becomes context) |
| SessionStart `resume`, `fork` | both | `micro` brief plus changes since the session's last read | stdout |
| SessionStart `compact` | both | `micro` brief plus latest handoff | stdout |
| SessionStart `clear` | both | `micro` brief | stdout |
| SubagentStart | both | `micro` brief | `hookSpecificOutput.additionalContext` |
| UserPromptSubmit | both | If `hooks.prompt_search` is on (default off, 3.1) and a scope is bound: FTS on the prompt's word tokens; up to 3 matching titles | `additionalContext`; nothing if disabled, unbound, or no match |
| PreCompact | both | Mechanical checkpoint: branch, HEAD, `git status --porcelain` summary, last assistant message excerpt (500 chars, redacted) | none; never blocks compaction |
| Stop | both | Nudge check (9.3); record a working-tree checkpoint (changed file list, redacted) for the drift audit | Either nothing, or `{"decision":"block","reason":"..."}` |
| SessionEnd | Claude Code; Codex rust-v0.145.0 and later | Write the end marker, then hand off to a detached worker: a mechanical session `journal` entry (significance `routine`, tag `auto`: client, duration, branch, HEAD, number of changed files, and the summary of this session's latest handoff if any), titled `Session ended: <client>` with the summary `Session ended: <client>, <n> min, <count> changed files` (`duration unknown` when the session start is unknown, `changed files unknown` when Git status fails) and mechanical claim release when its work is committed (7.5.4) | none (cannot block; Claude Code 1.5 second budget; Codex 1 second by default, clamped to 3; ctxd sets 3; output ignored) |
| PreToolUse (file tools, Bash) | both | Path guard (9.9) | Deny with a reason when a ctxd data path is targeted; otherwise nothing |
| PostToolUse (Bash) | both | If the command was a successful `git commit`: record the commit in the local `commits` table (7.5.6) and write a `journal` entry (significance `routine`, tag `auto`) titled with the commit subject and with the subject as its summary (cut to 200 characters; an empty subject falls back to the summary derived from the body), with the changed file list in its body and a `points_to commit:<sha>` link | none |

ctxd installs no PostCompact hook on either client. Codex ignores a PostCompact hook's plain stdout, and its JSON output can only stop the session or show a `systemMessage` ([`hooks/src/events/compact.rs`](https://github.com/openai/codex/blob/rust-v0.145.0/codex-rs/hooks/src/events/compact.rs)); after compaction Codex queues a SessionStart with `source: "compact"`, whose stdout becomes model context ([`core/src/session/mod.rs`](https://github.com/openai/codex/blob/rust-v0.145.0/codex-rs/core/src/session/mod.rs)). Claude Code behaves the same way, so SessionStart `compact` carries R3 on both clients ([Spec v12](../spec/SPEC-v12.md) section 16 item 2).

**Session state and recovery intent** (implements [PRD-hooks-v6](../prd/components/PRD-hooks-v6.md) HK-12 and HK-13). Every hook call upserts the `sessions` row for its session reference:

| Event | `state` | `recovery` update |
|---|---|---|
| SessionStart | `active` | Cleared on `startup`; kept on `resume` and `compact` |
| PreCompact | `compacting` | Phase and last request summary from the hook input (sanitized, one line) |
| SessionStart `compact` | `active` | Unchanged |
| Stop | `idle` | Phase set to the active claim's task, if any |
| SessionEnd | `ended` | Cleared when no claim is held |

A session not seen for 6 hours while `active` or `compacting` is shown as `unknown` in claims and briefs, until the crash sweep (9.10) finalizes it.

**Accepted limitation: PreCompact phase and summary.** PreCompact writes only the mechanical checkpoint file (branch, HEAD, changed files). The phase and last request summary in the table above have no reliable source: neither Claude Code's nor Codex's documented PreCompact payload carries one, only `session_id`, `cwd` and `trigger`. Revisit only if a client adds such a field. (Spec v10 draft, W5.)

### 9.3 Nudge check

Per-session state lives in `sessions/<client>-<session_id>.json`:

```json
{ "scope": "sample-app", "started_at": "...", "turns": 14, "last_head": "3fa2c1e",
  "last_handoff_at": null, "last_nudge_at": null, "nudge_pending": false }
```

**Algorithm on Stop:**

1. **Loop guard.** If `nudge_pending` is true, or the client's "stop hook active" flag is true (`stop_hook_active` in the Stop input, sent by both clients), set `nudge_pending = false`, record whether a handoff was written since `last_nudge_at`, and exit 0 without output.
2. **Count the turn.** Increment `turns`.
3. **Check for a recent handoff.** If this client wrote a handoff in this scope within `min_minutes_between`, exit 0.
4. **Evaluate triggers.** The nudge is due if any of these holds:
   - HEAD or the working tree changed since `last_head` or the last handoff;
   - `turns` is at least `turns_threshold`;
   - `last_assistant_message` contains a completion marker.
5. **Rate limit.** If a trigger holds and `last_nudge_at` is older than `min_minutes_between`:
   - set `nudge_pending = true` and `last_nudge_at = now`;
   - print the block JSON with the reason text from [Hooks v6](../prd/components/PRD-hooks-v6.md) section 6, filled with the scope and session.
6. **Otherwise** exit 0.

The reason text explicitly allows "no handoff needed," so a nudge never forces filler. Besides the handoff, it asks for lessons, lasting preferences the user stated, procedures worth saving as skills, and a `blocker` journal entry when the agent is blocked; each of these is optional.

### 9.4 Claude Code configuration

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "ctxd", "args": ["hook", "session-start", "--client", "claude-code"], "timeout": 5 }] }],
    "SubagentStart": [{ "hooks": [{ "type": "command", "command": "ctxd", "args": ["hook", "subagent-start", "--client", "claude-code"], "timeout": 5 }] }],
    "PreCompact": [{ "hooks": [{ "type": "command", "command": "ctxd", "args": ["hook", "pre-compact", "--client", "claude-code"], "timeout": 5 }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "ctxd", "args": ["hook", "stop", "--client", "claude-code"], "timeout": 5 }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "ctxd", "args": ["hook", "session-end", "--client", "claude-code"], "timeout": 2 }] }],
    "PostToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "ctxd", "args": ["hook", "post-tool-use", "--client", "claude-code"], "timeout": 5, "async": true }] }],
    "PreToolUse": [{ "matcher": "Read|Edit|Write|MultiEdit|Glob|Grep|Bash", "hooks": [{ "type": "command", "command": "ctxd", "args": ["hook", "pre-tool-use", "--client", "claude-code"], "timeout": 3 }] }]
  }
}
```

MCP registration:

```bash
claude mcp add --scope user ctxd -- ctxd mcp --client claude-code
```

This is the only MCP entry; it is identical in every project and names no scope or pool. The launcher picks the persona (8.4).

### 9.5 Codex configuration

```toml
[mcp_servers.ctxd]
command = "ctxd"
args = ["mcp", "--client", "codex"]
env_vars = ["CTXD_POOL"]

[[hooks.SessionStart]]
[[hooks.SessionStart.hooks]]
type = "command"
command = "ctxd hook session-start --client codex"
timeout = 3

[[hooks.SubagentStart]]
[[hooks.SubagentStart.hooks]]
type = "command"
command = "ctxd hook subagent-start --client codex"
timeout = 3

[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = "ctxd hook stop --client codex"
timeout = 3

[[hooks.PreCompact]]
[[hooks.PreCompact.hooks]]
type = "command"
command = "ctxd hook pre-compact --client codex"
timeout = 3

[[hooks.PostToolUse]]
matcher = "^Bash$"
[[hooks.PostToolUse.hooks]]
type = "command"
command = "ctxd hook post-tool-use --client codex"
timeout = 3

[[hooks.PreToolUse]]
[[hooks.PreToolUse.hooks]]
type = "command"
command = "ctxd hook pre-tool-use --client codex"
timeout = 3

[[hooks.SessionEnd]]
[[hooks.SessionEnd.hooks]]
type = "command"
command = "ctxd hook session-end --client codex"
timeout = 3
```

Codex runs a command hook for its configured `timeout` in seconds (at least 1), defaulting to 600 on every event except SessionEnd, which defaults to 1 second and is clamped to at most 3. `async` is honored only on SessionEnd, where the hook then runs synchronously; on any other event Codex skips an `async` hook with a warning ([Spec v12](../spec/SPEC-v12.md) section 16 item 9). ctxd sets 3 seconds on every Codex hook as its own budget, sets no `async`, and detaches slow work (9.7). There is no PostCompact entry (9.2).

`env_vars = ["CTXD_POOL"]` is there because Codex clears a stdio MCP server's environment down to a fixed list plus the entry's `env` and `env_vars`, so a `CTXD_POOL` set in the user's shell reaches the launcher only through it ([LLD: MCP server v4](LLD-mcp-server-v4.md) 8.4).

New or changed hooks must be approved once in Codex's `/hooks` browser before they run.

### 9.6 Claude Desktop (chats)

```json
{
  "mcpServers": {
    "ctxd": {
      "command": "ctxd",
      "args": ["stdio", "--client", "claude-desktop"]
    }
  }
}
```

Project instructions template (one per Desktop project):

```
This project uses ctxd scope "<scope>". At the start of each chat, call context_brief for that
scope. When we settle a decision, record it with context_write (kind decision, with the reason).
When we reach a conclusion or wrap up, offer to save a handoff with context_handoff.
```

### 9.7 Hook adapters and conformance kit

Implements [PRD-hooks-v6](../prd/components/PRD-hooks-v6.md) section 7. Every client integration is a frozen **adapter descriptor** in `src/hooks/adapters/<client>.ts`. The hook CLI core never branches on client names; it asks the adapter.

```ts
interface HookAdapter {
  id: "claude-code" | "codex" | string;   // new clients add an id
  versions: string;                       // semver range the fixtures cover
  events: Record<CtxdHookEvent, {
    native: string;                       // client event name, e.g. "SessionStart"
    output: "stdout-text" | "additional-context" | "block-json" | "none";
    canBlock: boolean;
  }>;
  fields: {                               // where to read inputs in the client's stdin JSON
                                          // both clients send source (SessionStart) and stop_hook_active (Stop);
                                          // trigger is read on PreCompact
    sessionId: string; cwd: string; source?: string; trigger?: string;
    lastAssistantMessage?: string; stopHookActive?: string; toolName?: string; toolInput?: string;
    toolResponse?: string;                // Claude Code tool_response on PostToolUse, read only for the sources-used card (9.11); Codex: unmapped
  };
  limits: {
    defaultTimeoutMs: number;             // Codex and Claude Code 600000
    maxTimeoutMs: number;                 // Codex: unbounded outside SessionEnd (Infinity)
    asyncSupported: boolean;              // Codex honors async only on SessionEnd, where it runs synchronously; skipped elsewhere
    sessionEndBudgetMs?: number;          // Claude Code 1500; Codex 3000 (default 1000, clamped to 3000)
    hookBudgetMs?: number;                // ctxd's own cap on a whole hook call: Codex 1000 (HK-6)
    installedTimeoutMs?: Partial<Record<CtxdHookEvent, number>>; // the timeout ctxd installs per event; Claude Code only, the same table install-hooks writes (9.4)
    sessionStartMaxChars?: number;        // Claude Code about 10000 inline; ctxd uses 9500
    outputIgnoredOn?: CtxdHookEvent[];    // Codex ignores SessionEnd output
  };
}
```

**Conformance kit** (`test/conformance/`):

- **Recorded fixtures.** Each client gets a directory of recorded stdin fixtures, one per event and variant (for example `startup`, `resume`, `compact`, a stop with the active flag, a git commit). Fixtures are captured from real client versions and sanitized before they are committed.
- **Expected results.** Each fixture has expected stdout and exit code, run through the real `ctxd hook` against a scratch config and `ctxd.db` created for the test; no server, network or provider is involved. Where a test checks store effects (for example the session row SessionStart writes in the lock regression), it reads that scratch database. HK-AC-3 is also replayed with a real server stopped mid-session, with the store replaced by a corrupt file, and with another connection holding the store's write lock.
- **Cross-checks against the descriptor.** The runner fails if:
  - a descriptor claims an event that has no fixture;
  - output does not match the declared format;
  - a non-blocking event ever exits non-zero.
- **Adding a client.** Write a descriptor and fixtures. Core code changes are a review flag.
- **Bound-scope checks.** The unbound fixtures print the same notice whether or not `source` and `stop_hook_active` are read, so the Codex SessionStart `compact` and Stop-active cases are also exercised against a bound scope in `test/conformance/codex-fields.test.ts`.
- **Isolation.** The kit runs in CI under a temporary home directory and never touches real client configuration.

**Detached workers.** When a hook's work cannot fit the adapter's time limit (SessionEnd commits, mechanical release, large checkpoints), the hook:

1. writes an end marker or work ticket file (atomic, 9.8);
2. spawns `ctxd worker <ticket>` as a detached process (new session, stdio closed);
3. exits 0.

The worker takes the per-session lock, does the work, and removes the ticket. Tickets left behind (for example after a reboot) are picked up by the next crash sweep.

### 9.8 Hook state files

Per-session state (9.3) and checkpoints are small JSON files under `sessions/`. To avoid torn or racing writes when several hooks fire together (for example async PostToolUse and Stop):

- **Locking.** Each write takes a per-session lock file created with exclusive-create semantics. Waits are bounded to 200 ms; a stale lock older than 5 seconds whose owner process is gone is broken.
- **Atomic replace.** Writes go to a temporary file in the same directory, are fsynced, then renamed over the target.
- **Lock timeout.** If the lock cannot be taken in time, the hook skips its state update and exits 0. A missed nudge or checkpoint is acceptable; a blocked or broken session is not.
- **Cleanup.** Session files older than 14 days are removed by the nightly maintenance job.

### 9.9 Path guard and bypass

Implements [PRD-trust-safety-v5](../prd/components/PRD-trust-safety-v5.md) TS-13 and TS-14.

- **Path guard.** The PreToolUse hook inspects file-tool inputs (`file_path`, `path`, glob patterns) and, for Bash, the command text. If any resolves under the ctxd data directory or `~/.config/ctxd/`, it denies the call with the reason: `ctxd data is managed by the ctxd server. Use context_search or context_get to read it, and context_write to change it.` Matching is by path prefix after `~` expansion and normalization; it is a guard against accidents and casual bypass, not a sandbox.
- **Bypass.** Checked first in every hook, before reading stdin fully or opening the store (3). A bypassed session also skips the path guard, which is acceptable because a bypassed session never has ctxd tools injected.

### 9.10 Crash sweep

Implements [PRD-hooks-v6](../prd/components/PRD-hooks-v6.md) section 7.1. Runs at the start of every SessionStart hook (bounded to 300 ms; remaining work is detached):

1. Select `sessions` on this node with state other than `ended` and `last_seen_hlc` older than `crash_grace_minutes`, plus any leftover worker tickets.
2. For each, idempotently:
   - set the state to `ended`, recording `ended_by: "sweep"`;
   - write the mechanical session log if missing;
   - run the mechanical claim release if its work is committed (7.5.4);
   - keep `recovery` so the next brief for that client and scope shows the interrupted-work notice.
3. End markers carry their creation time in the file name. A real SessionEnd that arrives after the sweep finds the session already ended and only fills missing fields.
4. **Mechanical work for a crashed session.** For a finalized session that has a recorded `cwd` (`sessions.cwd`, set once at SessionStart) and a scope, the sweep runs the same mechanical journal entry and claim release a real SessionEnd runs (`performSessionEnd`), gated behind `claims.mechanical_release`, the flag that already gates live SessionEnd's release. A session with no recorded `cwd` (a row from before schema version 20) or no scope is only finalized. (Spec v10 draft W5.2.)

### 9.11 Status line and sources-used card

- **`ctxd statusline`** prints one line for Claude Code's status line setting, for example `ctxd ● ctxd · brief ✓ · 2 claims · 3 unsynced`. It reads only local state and finishes within 50 ms. Its `unsynced` count is, for each origin, the slowest active peer's served watermark (`peer_watermarks`) against the highest `origin_seq` this node holds, summed across origins (W3). With the mobile inbox on, it also reports the inbox pending count: a real number for the local transport and `null` (untracked) for the Cloudflare transport, which would need a network call (17.6).
- **`ctxd status`** prints the same information with detail.
- **Sources-used card (optional, `hooks.sources_card`, off by default).** Under each Claude Code answer, one line names the ctxd entries injected or read during that turn, for example `ctxd · 6 entries · 2 decisions · 1 handoff`: the distinct entry count, then each kind by count (most first, then by name).
  - **Display API (verified).** Claude Code mods, from v2.1.287 in the terminal and v2.1.286 in the Desktop app: a mod's `turn.complete` hook may return `{ text }`, which Claude Code shows under the answer. The `ctxd-sources` mod (`tools/claude-mods/ctxd-sources`, listed in the repository's plugin marketplace) is the module. Older Claude Code versions load no mod, so no card appears; nothing else changes.
  - **Recording.** With the flag on, the hook layer appends each reference it injects or sees read, with its kind and the time, to a per-session state file next to the nudge state (9.8): `<data>/sessions/<client>-<session>.sources.json`, capped at the latest 200 references. Recorded: the entries in the SessionStart brief sections actually delivered (R1 to R4), R7 prompt-search hints, and references in a ctxd MCP tool's result (`mcp__ctxd__*`) reaching PostToolUse. Writes are atomic under the file's lock (9.8). SessionStart and the R7 prompt hint try the lock once and skip the record on contention, so recording never delays a brief or a hint; PostToolUse, which Claude Code runs async, waits up to the usual 200 ms. A session id that contains a path separator or NUL, or starts with `.`, is never used in a path: nothing is recorded or read for it. Recording never throws and never changes a hook's output.
  - **Reading.** `ctxd sources-card --session <id> [--client claude-code] [--since <ms>]` ([CLI reference](../contracts/cli-reference-v9.md)) prints the line for the references recorded since a time. It reads only that state file, never the database or the server, prints nothing while the flag (or `hooks`) is off or nothing was recorded, and always exits 0. The mod runs it from `turn.complete` with the time the previous main-conversation turn completed, so references recorded between answers (prompt hints, a brief re-injected after compaction) count toward the next answer. It skips subagent turns and aborted or non-answer turns. Attribution is best effort: an async PostToolUse record that lands after `turn.complete` counts toward the next answer, and every reference in a ctxd tool result counts, including search hits not opened.
  - **Off.** With the flag off nothing is recorded, `ctxd sources-card` prints nothing, briefs and hook output are unchanged, and the MCP tool list is the same.
