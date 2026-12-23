# Instructions for coding agents working on ctxd

## Read first

- [docs/README.md](docs/README.md) is the map: it lists every documentation layer and the latest version of each document. The latest parent PRD, component PRDs, the Spec (the system HLD), the LLDs and the contracts it lists are the source of truth. If code and spec disagree, raise it; do not silently diverge.
- Spec section numbers (for example `SPEC 9.1`) are one namespace across the HLD and the LLDs; the HLD's section table says which file holds each number. A change inside one component goes into the next version of its LLD or contract; a change to system shape goes into the next HLD version, usually with an ADR.
- Acceptance criteria have IDs (`<prefix>-AC-n`). A new or changed test that verifies one names its ID in the test title or a comment, and the [test plan](docs/test/test-plan-v61.md) maps every ID to its tests.
- Component PRDs reference their parent, their siblings and the spec sections that implement them. Keep those references current when adding or versioning a document. Links inside an unchanged component may point to sibling versions current when it was written; the parent PRD's component index is authoritative.
- [docs/README.md](docs/README.md) is authoritative for which version of each document is latest. A new LLD or contract version updates that map and, in the same change, the links in the latest HLD's section table, traceability rows and section summaries. That is a link update in place, not a new HLD version; a new HLD version is cut only for a change to system shape. Rows that record history (the HLD's change list, resolved open issues) keep their original links. If an HLD link and the map ever disagree, follow the map and fix the link.
- Use the latest numbered version of each document. Never edit a past version; create the next numbered file instead.

## Rules

- **Loopback only.** Never bind a listener to anything other than loopback, and never add Tailscale Funnel or any public tunnel (ADR 0003).
- **Hooks never break a session.** Hook code paths exit 0 except an intentional Stop block (SPEC 9.1).
- **Keep the tool surface small.** Tool descriptions stay terse, and the footprint test must pass (PRD NFR-4).
- **The event log is the source of truth.** Never mutate materialized state without an event (ADR 0002).
- **Sync changes ship with tests.** Every change to sync or apply comes with property tests for convergence.
- **No secrets in fixtures or docs.**
- **No real project, scope or pool names anywhere in the repository** (docs, examples, tests, fixtures, commit messages). Use invented examples such as `sample-app`, `notes`, `project-b`, `shared-tools`, `pool-dev`, `pool-notes`, `pool-ops`, `pool-private`, `private-a`. The owner's real names live only in ctxd's local data, never in Git. This rule overrides "never edit a past version" when sanitizing.
- **Access is default deny.** Every new tool or command goes through the access evaluation in Spec 10.5; agents never get human-only operations.
- **Purge is the only history rewrite.** Nothing else may modify stored events (Spec 7.6.6).
- **Writing style for docs:** no em dashes, en dashes or double hyphens in prose; use commas, colons, semicolons, periods or parentheses.
- **Every optional behavior has a feature flag** ([Feature flags](docs/prd/components/PRD-feature-flags-v1.md)): registered once, readable by hooks without the server, safe to switch off (no data loss, no change to the tool list, hooks still exit 0). New risky features ship switched off.
- **Commits are authored by the owner.** Use the git identity already configured on the machine. Never change `user.name` or `user.email` (repository or global), never pass `--author` or `-c user.*`, and never rewrite authors of existing commits. Agents credit themselves with a `Co-Authored-By:` trailer in the commit message instead. If no identity is configured, stop and ask the owner rather than inventing one. One exception, approved by the owner: the owner's ops automation works through the GitHub App `openclaw-ops-assist`, and may commit as `openclaw-ops-assist[bot] <openclaw-ops-assist[bot]@users.noreply.github.com>` (passing that identity with `-c user.*` for its own commits only), open pull requests and squash-merge them. The name and email alone prove nothing, since anyone can set them. On the default branch, a bot-authored commit counts as owner-authorized only when it is a squash merge that GitHub created for the App and signed (shown as Verified). Branch commits under that identity get the same review as any other change. No other agent may use it or any other non-owner identity.

## Personas

Documents are written section by section by named agent personas, defined in [.claude/agents/](.claude/agents/) and governed by the [persona standard](docs/standards/agent-personas-v1.md). Each template section in [docs/templates/](docs/templates/) names its owner (H human, C co-authored, A agent) and, for C and A, its persona. Never write an H section; list it as an open question. Never verify work you produced. Agents without subagent support (Codex) read the persona file for the section they are writing and follow it by hand.

## Commands

```bash
npm run typecheck
npm test
```

## Built-in skills to use while building (Claude Code)

These are Claude Code's built-in slash-command skills. Use them as part of every change, in this order. They are required, not optional; skip one only when its trigger does not apply, and say so in the handoff.

| When | Skill | What it is for here |
|---|---|---|
| Once, as soon as `ctxd server` and the CLI can start (M1), and again whenever the build or launch steps change | `/run-skill-generator` | Teaches `/run` and `/verify` how to build and launch ctxd: `npm run build`, a temporary data directory, `ctxd init`, `ctxd server` on loopback, then CLI and MCP calls against it |
| While developing anything you can observe running (server, CLI, hooks, MCP tools, mirror, skill sync) | `/run` | Launch ctxd and drive it to watch the change live, for example a SessionStart hook printing a brief, or `ctxd tree ctxd://_me` |
| After the change works, before review | `/simplify` | Remove unnecessary complexity in the changed code; keep behavior and tests unchanged |
| After `npm run typecheck` and `npm test` pass | `/verify` | Build and run ctxd to confirm the change actually works end to end, not only that tests and types pass. For hooks, replay a conformance fixture through the real `ctxd hook` binary |
| Before every commit or pull request | `/code-review` | Audit the diff for bugs, logic errors and best practice, and check it against this file's rules (loopback only, hooks exit 0, events as source of truth, default-deny access, footprint budget, no real names) |
| For iterative checks: repeated property-test runs, watching CI, or re-running verification until a fix holds | `/loop` | Run the check on a cadence until it passes or a limit is reached; stop the loop when done |
| Whenever code calls the Anthropic API or SDK (none is planned before M6; ctxd's own model features use a local model) | `/claude-api` | Write and integrate that code correctly |
| When dynamic workflows are enabled and a task splits across agents (for example parallel component work in separate worktrees) | `/workflow-authoring` | Author the multi-agent workflow instead of improvising one |

**Definition of done for a change:** typecheck and tests pass, `/simplify` applied, `/verify` confirms the behavior, `/code-review` finds nothing unresolved, docs and spec references updated, and a handoff written.

Codex and other agents without these skills follow the same steps by hand: run the app to observe the change, simplify, verify end to end, and review the diff against the rules above before committing.
