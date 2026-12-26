# ctxd Contract: CLI Reference (v12)

| | |
|---|---|
| **Status** | Draft v12 |
| **Date** | 2026-12-25 |
| **Layer** | L4 contract (external surface) |
| **Parent** | [Spec v12](../spec/SPEC-v12.md) section 13 |
| **Owner** | A by persona `component-designer`; human review at Gate 3 for human-only commands |
| **Executable source** | `src/cli/` |
| **Moved from** | Spec v9 section 13; Spec v10 draft W2 (`ctxd pool approve-key-transfer`) |
| **Supersedes** | [v11](cli-reference-v11.md); v12 adds `ctxd pool set-defaults`, and `ctxd pool show` prints the defaults (PA-8, [#378](https://github.com/kennylhilljr/ctxd/issues/378)). Every other row is carried over from v11. v11 added open quarantine batches, holding scopes with waiting entries, and the losing version of each auto-resolved conflict to the `ctxd review` report ([#372](https://github.com/kennylhilljr/ctxd/issues/372)). Every other row is carried over from v10 |

Commands marked human only are refused for agent clients (access evaluation, [LLD: Security and access](../lld/LLD-security-access-v4.md) 10.5).

## 13. CLI reference

| Command | Purpose |
|---|---|
| `ctxd init` | Create config, data dir, node identity, `human` client |
| `ctxd server` | Run the server (used by launchd) |
| `ctxd stdio --client <name>` | MCP stdio proxy for Desktop |
| `ctxd hook <event> --client <name>` | Hook entry point |
| `ctxd scope add <name> [--replication ...] [--vendor-policy ...]` | Manage scopes; `<name>` is 1 to 100 lowercase letters, digits, `_`, `.`, `@` and `-`, and must not start with `.` or `-` |
| `ctxd client add <name> --vendor <v> [--scopes a,b] [--access read\|write]` / `revoke` | Manage client tokens |
| `ctxd node add-peer <name> <url> --role <home\|roaming> (--node-id <id> --public-key <key> \| --insecure-unbound) [--token <token>]` / `revoke` | Manage peers; a new peer is key-bound unless `--insecure-unbound` is given (7.7). `--node-id` must be the peer's id, not this node's own. A revoked peer's name is refused: revoke is final, so the machine is added again under a different name |
| `ctxd node add-peer <existing peer> <url> --role <its role> [--token <token>] [--node-id <id> --public-key <key>]` | Update an existing peer: change its URL (a `<url>` that differs from the stored one), set its outgoing token, bind an unbound peer by key, or any of these in one call (at least one is required). Role is not changed; a token or binding not given is kept |
| `ctxd node identity` | Print this node's id and public key, and the `add-peer` command another node runs to bind it |
| `ctxd sync [--peer <name>]` | Pull now |
| `ctxd brief <scope> [--size ...]` | Print a brief |
| `ctxd review` | Report: proposed, conflicted, auto-resolved, drift, takeovers, and flagged entries (ref, kind and title, with each open flag's problem, reason, author and time, printed on one line with line breaks replaced and control, zero-width and bidi characters removed; an entry still in flagged status after an edit closed its flags is listed with no flags until it is unflagged). Under the flagged list it names how to resolve them: the review actions below, and `ctxd purge <ref> --reason <text>`, which previews until `--yes`. `ctxd flag <ref> --unflag` also still works. Each auto-resolved outcome shows the winning and the losing version (title and body, plus summary and tags when they differ, each field cut at 2,000 characters; or both statuses), and the current one too when it has since changed, newest 10. The winning version is the first one the winning side wrote after the two forked. Each open quarantine batch shows its id, the number of entries still waiting and its `ctxd batch release` and `ctxd batch revert` commands, newest 20. Each holding scope with `proposed` entries shows its owning client and up to 10 of them, oldest first, for up to 20 scopes; these entries are not repeated under proposed. Each of these three sections says how many items it left out, and is omitted when empty. Purged content is never shown |
| `ctxd review --approve <ref>` | Human only: make a proposed or conflicted entry active. One run takes one review action: entry actions and the rule options (`--rules`, `--add-rule`, `--remove-rule`) cannot be combined |
| `ctxd review --approve <ref> --remember [--confirmed-by-user]` | Human only: approve a proposed entry and, in the same transaction, add the auto-accept rule for its scope, kind and author (10.4); `--confirmed-by-user` narrows the rule to writes the user confirmed. A rule the scope already has is not added twice. With `review.remembered_rules` off, or for kind `skill` or `preference`, it is refused and nothing changes |
| `ctxd review --reject <ref>` | Human only: archive a proposed entry, closing its flags and dropping any pending mirror archive request for it. It does not restore an entry that the rejected one superseded |
| `ctxd review --edit <ref> [--title <text>] [--body <text> \| --body-file <path>]` on a proposed entry | Human only: update the title or body and make the entry active, in one transaction, with the same validation and secret redaction as any write. A new title for a skill must match the name in its SKILL.md. Decision, journal, handoff and pointer entries are immutable, so the edit is refused and the entry stays proposed |
| `ctxd review --unflag <ref>` | Human only: unflag a flagged entry, restoring its `status_before` and closing its open flags (7.6.1) |
| `ctxd review --edit <ref> [--title <text>] [--body <text> \| --body-file <path>]` | Human only: update a flagged entry's title or body, then run the human unflag to restore its status (an edit alone closes the flags but leaves the entry flagged). Decision, journal, handoff and pointer entries are immutable, and the entry stays flagged if the update is refused. The update and the unflag are separate events, so if the unflag fails after the update, the entry keeps its new content and stays flagged until `--unflag` |
| `ctxd review --supersede <ref> --title <text> (--body <text> \| --body-file <path>)` | Human only: write a new entry of the same kind and scope that supersedes a flagged entry; the target becomes `superseded` and its flags close |
| `ctxd review --archive <ref> --yes` | Human only: archive a flagged entry, closing its flags and dropping any pending mirror archive request for it. Without `--yes` it previews and changes nothing |
| `ctxd claims [<scope>]` | List claims with state, paths, overlaps and drift |
| `ctxd scope bind <scope> --repo <normalized origin>` / `unbind` | Bind a repository identity to a scope |
| `ctxd history <ref>` | Every change to an entry with part, author, machine, prior and new values |
| `ctxd show <ref> [--at <time>] [--why]` | An entry now, or as it was at a point in time; `--why` explains its importance (11.3) |
| `ctxd status` / `ctxd statusline` | Health, scope, claims, sync; one-line form for the Claude Code status line |
| `ctxd sources-card --session <id> [--client <name>] [--since <ms>]` | One line naming the ctxd entries injected or read in a session since a time (milliseconds since the epoch), for the `ctxd-sources` Claude Code mod. Reads only local hook state, prints nothing while `hooks.sources_card` is off, always exits 0 ([LLD: Hooks](../lld/LLD-hooks-v6.md) 9.11) |
| `ctxd worker <ticket>` | Internal: detached hook work (9.7) |
| `ctxd pool create\|show\|grant\|revoke\|add-member\|remove-member ...` | Persona pools (PRD-pools-access section 8). `show` prints the pool's grants, members and defaults |
| `ctxd pool set-defaults <pool> [--vendor-policy any\|local-only] [--replication all\|home\|local] [--review-policy <JSON list of rules>] [--intent-policy observe\|warn\|strict]` | Human only: set a pool's default policies (PRD-pools-access section 9, PA-8). At least one option is required, only the given defaults change, and the value `unset` clears one. Defaults apply live to every scope the pool grants: the strictest of the scope's own setting and the defaults of all its pools wins, so a default never loosens a scope. The values above are listed loosest first. Review rules (10.4) only loosen review, so an agent's write is auto-accepted only when the scope's own rules and the list of every pool that sets one accept it; `[]` accepts nothing, also not through a rule added by `ctxd review --approve <ref> --remember`. A review rule with an unknown field is refused. Replication limits what is sent from now on: it does not withdraw what a peer already has, a later purge still erases the entry on such a peer, announced without its fingerprint and reason, and events withheld while a default was in force are sent once it is lifted ([LLD: Replication](../lld/LLD-replication-v19.md) 7.2). The `_system` scope ignores replication defaults |
| `ctxd client tag <client> <tag>` | Tag an agent for pool membership |
| `ctxd grant <client> <scope> --level <l> --for <duration>` | Temporary grant |
| `ctxd access <client>` | Effective access per scope and the reason for each |
| `ctxd hold list` / `show <client>` | Holding scopes, their live entries and open access requests (human only) |
| `ctxd hold promote <ref> --to <scope> [--approve]` / `discard <ref>` | Copy one held entry into a scope (`proposed`, or `active` with `--approve`) and archive the original, or drop it (human only; 10.5.1) |
| `ctxd hold adopt <client> --pool <pool> [--to <scope>]` | Add the agent to the pool and move its approved holding entries, in one step (human only; 10.5.1) |
| `ctxd hold decide <request> allow [--approve] \| grant [--level propose\|write] --for <duration> \| pool [--pool <pool>] \| deny [--discard]` | Decide an access request; closes it (human only; 10.5.1) |
| `ctxd flag <ref> --problem <p> --reason <text>` / `ctxd flag <ref> --unflag` | Flag, or clear every open flag and restore the entry's prior status (human only) |
| `ctxd quarantine --client\|--session ... [--since] [--until] [--scope]` | Open a quarantine batch |
| `ctxd batch show <id>` / `revert <id> [--entry <ref>]` / `release <id> [--entry <ref>]` | Inspect and resolve batches |
| `ctxd scope rollback <scope> --to <time>` | Roll a scope back (with preview) |
| `ctxd purge <ref> --reason <text> [--rewrite-backups] [--yes]` | Erase content everywhere; without `--yes` it only previews |
| `ctxd tidy` | Interactive cleanup suggestions |
| `ctxd mcp --client <id>` | Stdio MCP launcher (8.4); the only MCP entry each agent needs |
| `ctxd persona issue\|rotate\|revoke <client> <pool>[,<pool>]` | Persona tokens (secrets go to the Keychain) |
| `ctxd persona prefer <client> <scope> <pool>` | Resolve multi-pool ambiguity for a scope |
| `ctxd pool seal\|enroll\|lock <pool> [<node>]` | Sealed pools (10.6) |
| `ctxd pool approve-key-transfer <transferId>` | Human only, on the source node: approve a pending sealed key transfer and print its confirmation code (10.6.1); needs `sealed_pools.key_transfer` |
| `ctxd pool rekey <pool> [--yes]` | Human only: rotate a sealed pool's key, re-encrypting its file and un-enrolling every other node until it re-enrolls (10.6.2). Without `--yes` it previews and changes nothing; needs `sealed_pools.rekey` |
| `ctxd scope set <name> --intent-policy <observe\|warn\|strict>` | Set a scope's overlap policy |
| `ctxd export --markdown --output <dir> [--scope <name>] [--yes]` | Human-readable export (12.1). A preflight checks each file it would write and prints warnings by category with the refs of the entries in each: possible secret (the 6.1 detectors) and private path (a home-directory path), checked on each entry as stored, before redaction, `<private>` blocks included; personal-data markers (email or phone patterns) wait for TQ-3. With any warning, nothing is written until the human confirms at the prompt or passes `--yes`; a run that cannot prompt (stdin or stdout not a terminal) without `--yes` exits 1 and writes nothing. A clean export writes at once. Only the entries checked are written: one added, changed, purged or sealed while the prompt is open is not. Each written file is redacted in place through the 6.1 pipeline, without truncation: its title, body, tags and author pass through sanitize (a `<private>` block becomes `[private content removed]`, invisible characters are removed, text is NFC normalized) and each detected secret becomes `[REDACTED]`. A home-directory path outside a `<private>` block is warned about, not removed. The export is one way: the mirror (`ctxd mirror`) and stored entries are never redacted, so the mirror still round trips |
| `ctxd ls <path> [--all]` / `tree <path> [-L <n>]` / `read <path>` | Browse the filesystem view (4.2) |
| `ctxd grep <pattern> [<path>]` | Full-text search within a subtree |
| `ctxd open <path>` | Open the entry's mirror file in `$EDITOR` |
| `ctxd mirror start\|sync\|stop\|status` | Markdown mirror (12.1); `sync` runs one pass |
| `ctxd import <dir> --scope <name> [--dry-run]` | Import Markdown files as proposed entries (12.1) |
| `ctxd skills list\|show <name>\|sync [--client <id>]\|import --from <client>` | Skills (4.3, 12.2) |
| `ctxd remember "<text>" [--kind preference\|convention\|fact] [--scope _me]` | Record memory directly as the human client |
| `ctxd log "<text>" [--significance <s>] [--scope <name>] [--resolves <ref>]` | Add a journal entry |
| `ctxd journal [<scope>] [--day <date>\|--since <age>]` | Read the journal; `ctxd digest [<scope>] [--week <id>]` prints or writes a digest (11.5) |
| `ctxd signals [<scope>]` | Open signals with their age (11.4) |
| `ctxd stats [--since <age>]` | Response metering (8.5) |
| `ctxd backup` / `restore <file>` | Backups |
| `ctxd backup schedule install\|uninstall\|status` | Daily launchd agent that runs `ctxd backup` at `backup.schedule` (12) |
| `ctxd rebuild` | Rebuild materialized state and FTS from the event log |
| `ctxd upgrade --from <database> [--to <database>]` | Rebuild a database older than the migration chain's first step (versions 1 to 12) into the current schema, by replaying its event log into a new file. Reads the source read-only and never modifies it; refuses an existing target (4) |
| `ctxd doctor` | Diagnostics |
| `ctxd install-hooks --client <claude-code\|codex>` | Write the hook and MCP config snippets (with confirmation and a backup of existing files) |
| `ctxd inbox pull\|status` | Mobile inbox: pull and apply, pending count (17.6) |
| `ctxd inbox set-token < token-file` | Store the Cloudflare hub token in the Keychain, read from redirected stdin up to EOF with one final LF or CRLF removed. Empty input, control characters and a terminal on stdin are refused; nothing is echoed. A positional `set-token <token>` still works but warns that the token is visible in the process list and shell history (17.6) |
| `ctxd inbox schedule <install\|uninstall\|status>` | Install, remove or check the launchd agent that runs `ctxd inbox pull` every `[inbox] schedule_minutes` (17.6) |
| `ctxd features` / `ctxd features set <name> on\|off` | List every feature flag with its effective value and source, or set one (3.1) |
