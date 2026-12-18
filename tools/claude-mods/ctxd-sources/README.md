# ctxd-sources

A Claude Code mod that prints the sources-used card (HK-20): one line under each answer naming the ctxd entries that were injected or read during that turn.

```text
ctxd · 6 entries · 2 decisions · 1 handoff · 1 status
```

ctxd's own hooks record the references; this mod only asks `ctxd sources-card` for the turn's line at `turn.complete` and prints it under the answer. It never blocks or changes a tool call, a prompt or an answer. Details: [LLD: Hooks v2](../../../docs/lld/LLD-hooks-v2.md) section 9.11.

## What counts

- **Injected:** the entries in the SessionStart brief (counted on the first answer; a brief re-injected after a compaction or `/clear` counts on the next answer), and the R7 prompt hints when `hooks.prompt_search` is on. Each answer's card covers what was recorded since the previous answer.
- **Read:** every entry reference in the result of a ctxd MCP tool (`mcp__ctxd__*`) that reaches ctxd's PostToolUse hook. `ctxd install-hooks` routes only `Bash` to PostToolUse, so to count reads, add a second PostToolUse group to `.claude/settings.json`:

  ```json
  { "matcher": "mcp__ctxd__.*", "hooks": [{ "type": "command", "command": "ctxd", "args": ["hook", "post-tool-use", "--client", "claude-code"], "timeout": 5, "async": true }] }
  ```

Subagent turns and interrupted turns get no card.

## Requirements

- Claude Code v2.1.287 or later (mods on by default; the Desktop app from v2.1.286).
- The `hooks.sources_card` flag on, which is off by default:

  ```bash
  ctxd features set hooks.sources_card on
  ```

With the flag off, or with nothing recorded for a turn, `ctxd sources-card` prints nothing and the mod adds nothing.

## Install

For one session, from the root of your ctxd clone:

```bash
claude --plugin-dir tools/claude-mods/ctxd-sources
```

To keep it, add this repository as a marketplace and install `ctxd-sources` from it.

## Develop

```bash
claude plugin validate tools/claude-mods/ctxd-sources
claude plugin test tools/claude-mods/ctxd-sources
```
