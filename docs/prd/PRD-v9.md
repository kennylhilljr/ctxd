# ctxd: Shared Context for AI Agents (PRD v9)

| | |
|---|---|
| **Status** | Draft v9 |
| **Owner** | Kenny Hill |
| **Date** | 2026-12-18 |
| **Supersedes** | [PRD v8](PRD-v8.md) |
| **Parent** | [Vision v1](../vision/vision-v1.md) (draft for the owner's review) |
| **Component PRDs** | [Knowledge model](components/PRD-knowledge-model-v4.md), [Persona pools and access](components/PRD-pools-access-v4.md), [Hooks](components/PRD-hooks-v7.md), [Claims](components/PRD-claims-v4.md), [Trust and safety](components/PRD-trust-safety-v5.md), [Context hygiene](components/PRD-context-hygiene-v3.md), [Replication](components/PRD-replication-v10.md), [Briefs and search](components/PRD-briefs-search-v5.md), [Filesystem view](components/PRD-filesystem-view-v3.md), [Skills](components/PRD-skills-v3.md), [Memory and journal](components/PRD-memory-journal-v2.md), [Feature flags](components/PRD-feature-flags-v5.md), [Mobile inbox](components/PRD-mobile-inbox-v2.md) |
| **Companion docs** | [Doc map](../README.md), [Vision v1](../vision/vision-v1.md), [Technical spec v11](../spec/SPEC-v11.md) (HLD) with its [LLDs](../lld/) and [contracts](../contracts/), [Test plan v37](../test/test-plan-v37.md), [Prior art v4](../research/prior-art-v4.md), [ADRs](../adr/) |

## Changes in v9

Earlier changes are listed in [PRD v8](PRD-v8.md) and before.

| Change | Detailed in |
|---|---|
| **Owner decisions recorded.** The owner accepted the default for decisions D5, D6, D7 and D9 of the [completion kickoff](../build/completion-kickoff-v1.md) section 4, for open questions Q2 to Q16 except Q7 and Q9, and for [Trust and safety](components/PRD-trust-safety-v5.md) TQ-3 ([issue 157](https://github.com/kennylhilljr/ctxd/issues/157)). D8 (Q7, Q9) is deferred until two weeks of use, with the current defaults in force | Section 13 |
| **M7 built.** The mobile inbox (W1) is merged and ships behind `mobile_inbox`, off; deploying it is the owner's step | Sections 10 and 12 |
| **Still open.** Gate 1 review of agent-drafted criteria and of the Vision v1 draft, and the scope and pool for W7 agent team memory; both are the owner's | Section 13 |
| **Links current.** The component index points to the latest LLDs in the [doc map](../README.md), the header lists the Mobile inbox component, and the companion docs point to Spec v11 and Test plan v17 | Header, section 6.1 |
| The non-goals in section 3 are unchanged and stand for v1 | Section 3 |

## 1. Summary

`ctxd` is a small, local-first context store that every AI agent I use can read from and write to over MCP. It gives Claude Code, Codex, Claude Desktop and other MCP clients one shared memory of my projects: what we decided, where work stands, the conventions to follow, and what the last session handed off.

It runs on my own Macs only, with a full replica on each machine. Replicas sync privately over Tailscale whenever they can reach each other. Nothing is exposed to the public internet.

The most important part of the product is not the database. It is **when agents read and write**. The [Hooks and agent lifecycle](components/PRD-hooks-v7.md) component PRD defines that in detail: lifecycle hooks load a compact brief when a session starts and capture a handoff when work ends, so continuity does not depend on an agent remembering to use a tool.

Alongside project knowledge, ctxd keeps **memory** about me (preferences and experience), **skills** (procedures every agent can follow) and a **journal** of what happened, and it can be browsed like a folder of Markdown files.

## 2. Problem

- **Every new session starts from zero.** I re-explain goals, conventions and status to each new chat or coding session.
- **Context is trapped per tool.** Claude's memory and past-chat search do not reach Codex, and Codex's context does not reach Claude. Switching tools (for a usage limit, a strength, or a second opinion) means pasting summaries by hand.
- **Sessions are fragile.** Two long-running sessions were lost around the September 29, 2026 outage. The knowledge built up in them went with them.
- **Agents duplicate and collide.** With no shared record of who is doing what, parallel agents repeat work or edit the same area.
- **Hosting it on the internet is not acceptable.** A cloud-hosted memory, even with IP filtering and OAuth, is an exposure I do not want.

## 3. Goals and non-goals

### Goals

1. **G1. Continuity across tools.** Any supported agent can start a session already knowing the project brief, current status, recent decisions and the last handoff.
2. **G2. Automatic, not aspirational.** Reads and writes at session boundaries happen through hooks wherever the client supports them. Agents do not have to remember.
3. **G3. Small and relevant reads.** Agents get a budgeted brief and targeted search results, never a dump. Shared context must save tokens, not spend them.
4. **G4. Local-first and private.** Every machine works fully offline. Data never leaves my machines except as part of prompts the agent itself sends to its model provider.
5. **G5. Trustworthy content.** Every entry records which agent, client, session and machine wrote it. Important agent-written content is proposed for my review before it is treated as settled.
6. **G6. Safe concurrency.** Two agents, or two machines, cannot silently overwrite each other.
7. **G7. Durable.** Losing a session, a chat, or one machine does not lose the project's accumulated knowledge.

### Non-goals (v1)

- Public or internet-reachable hosting of any kind, including tunnels and Tailscale Funnel.
- claude.ai web and mobile, and ChatGPT, as live clients. They connect from vendor clouds and cannot reach a private server. (A future, minimal mobile inbox is described in section 12.)
- Storing full chat transcripts. `ctxd` stores distilled knowledge: decisions, status, handoffs, conventions and pointers.
- Copying code or documents. Git remains the source of truth for code; `ctxd` stores pointers (paths, commit SHAs, URLs) and the reasoning git does not capture.
- Work data. No employer code, documents or context, and no installation on employer-managed devices.
- Multi-user or team features.

## 4. Users and surfaces

**Primary user:** me, working across personal projects in many tools.
**Machine users:** the agents, each with its own client identity and token.

| Surface | Connects how | Hooks available | Role in v1 |
|---|---|---|---|
| Claude Code (terminal, IDE, Desktop app "Code") | Local MCP over HTTP on `127.0.0.1` | Yes: full lifecycle | Primary |
| Codex CLI | Local MCP over HTTP on `127.0.0.1` | Yes: SessionStart, Stop, SessionEnd (rust-v0.145.0 and later), compaction, tool hooks | Primary |
| Claude Desktop chats (non-Code) | Local MCP via `claude_desktop_config.json` (stdio) | No | Secondary: instruction-driven |
| Gemini CLI, Cursor, VS Code | Local MCP | Varies; verify per client | Opportunistic |
| Phone | SSH over Tailscale into a Mac, then Claude Code or Codex there | Yes (it is Claude Code or Codex) | Secondary |
| Local model (future Mac Studio) | Local MCP | N/A | Future: private scopes, summarization |
| claude.ai web/mobile, ChatGPT | Not supported in v1 | N/A | Non-goal |

### Machines

| Machine | Role |
|---|---|
| MacBook Air (always on, at home) | Hub replica. Always reachable on the tailnet. Hosts home-only scopes. Target for phone SSH. |
| Main Mac (travels) | Full replica of the scopes it is allowed to hold. Works offline; syncs when connected. |
| Mac Studio (planned) | Takes over as hub; adds a local model. Migration is a data copy plus a name change. |

## 5. Core concepts

- **Scope:** a project or area of life (for example `ctxd`, `sample-app`, `notes`). Every entry belongs to exactly one scope. The global `_me` scope holds preferences and conventions that apply everywhere; `_me.<pool>` holds persona-specific ones.
- **Persona pool:** a named persona (for example `pool-dev`, `pool-notes`, `pool-private`) that grants a set of scopes to the agents assigned to it, each at `read`, `propose` or `write`. Agents in a pool share its context; nothing crosses pools unless a scope is placed in both.
- **Holding scope:** a private scope per agent where writes it is not allowed to place are held for my approval. Scopes carry two policies:
  - **replication:** `all` (every node), `home` (home nodes only, never the traveling laptop), or `local` (never leaves the node that wrote it);
  - **vendor policy:** `any` (cloud-model clients may read it) or `local-only` (only a local model may read it).
- **Entry:** one unit of knowledge, fully defined in the [Knowledge model](components/PRD-knowledge-model-v4.md). Each entry has a **kind**:

| Kind | Meaning | Example |
|---|---|---|
| `brief` | The pinned project summary; one per scope | "ctxd is a local-first context store. Goals..." |
| `status` | Where work stands right now | "Sync engine: pull path done, push path in progress" |
| `decision` | A choice that was made, with the reason | "Use an event log, not cr-sqlite, because cr-sqlite is dormant" |
| `convention` | A rule to follow | "All docs avoid em dashes" |
| `fact` | Something learned that is not a decision | "Codex reads the first 512 characters of server instructions most" |
| `lesson` | What went wrong or worked well, as advice for next time | "Run sync property tests with 2,000 cases; 500 missed the tombstone bug" |
| `handoff` | What the last session leaves for the next one | "Stopped mid-refactor of sync/apply.ts; tests failing on tombstones" |
| `task` | A unit of work that can be claimed, optionally with the paths it will write | "Implement FTS5 search" (paths `src/search/**`) |
| `pointer` | A link to something outside ctxd | "Commit 3fa2c1: add HLC clock" |
| `note` | Anything else worth keeping | |
| `preference` | How I like things done (memory) | "Prefers numbered document versions for each round of edits" |
| `skill` | A reusable procedure for agents, in `SKILL.md` form | "release-checklist: how to cut a release" |
| `journal` | A short record of something that happened, with a significance | "blocker: sealed pool tests need a Keychain stub" |

- **Status of an entry:** `active`, `proposed` (awaiting my review), `flagged`, `quarantined`, `superseded`, `archived`, `conflicted`.
- **Path:** a readable, stable address for every entry and folder, for example `ctxd://sample-app/decisions/use-an-event-log-7k2pqz.md`, interchangeable with its reference.
- **Open signal:** a blocker, incident, blocking task or open flag, pinned in briefs until resolved.
- **Brief:** a budgeted, deterministic assembly of a scope's most useful entries, in one of three sizes: `micro` (about 300 tokens), `normal` (about 1,500), `full` (about 4,000).
- **Client (agent):** an agent installation with its own token, for example `claude-code@air` or `codex@laptop`. Every write is attributed to a client. Clients belong to persona pools directly or by tag.
- **Claim (lease):** a time-limited statement that a client is working on a task. A claim may carry **write intent**, a list of repository-relative path patterns such as `src/sync/**`. Omitted write intent means "unknown"; an empty list means "this task writes no files."
- **Drift:** files a client changed under a claim that its declared write intent did not cover.

## 6. How ctxd works, and where each part is specified

This parent PRD sets the product's goals, scope and cross-cutting requirements. Each major part has its own **component PRD** that elaborates the parent requirements, adds component-level requirements (with their own ID prefixes) and links back here. The technical spec implements all of them.

### 6.1 Component PRDs

| Component PRD | Covers | Elaborates | Requirement prefix | Spec sections | LLD |
|---|---|---|---|---|---|
| [Knowledge model](components/PRD-knowledge-model-v4.md) | What is stored: scopes (including reserved `_me`, `_me.<pool>`, `_hold.<client>`), entry kinds (including `preference`, `skill`, `journal`), statuses, independently versioned parts, references and paths, relationships, history, review-by dates | FR-1, FR-3, FR-29 to FR-32 | KM- | 4, 4.1 to 4.3, 6, 8.2 | [Data model](../lld/LLD-data-model-v1.md), [Write path](../lld/LLD-write-path-v1.md) |
| [Persona pools and access](components/PRD-pools-access-v4.md) | Who may see and write what: pools, grants, membership by client or tag, per-session personas and persona tokens, profiles, holding scopes, access requests, sealed pools, per-hop checks | FR-10, FR-16, FR-33 to FR-36, FR-42 | PA- | 4, 8.4, 10.5 to 10.7, 11 | [Security and access](../lld/LLD-security-access-v3.md), [MCP server](../lld/LLD-mcp-server-v3.md) |
| [Hooks and agent lifecycle](components/PRD-hooks-v7.md) | **When agents read and write**: read moments R1 to R8, write moments W1 to W8 (including automatic journal entries), the Stop-hook nudge, per-client behavior, crash sweep, scope resolution, bypass, path guard, status line | FR-7, FR-8, FR-9, FR-27, FR-28 | HK- | 3, 8.1, 8.3, 9 | [Hooks](../lld/LLD-hooks-v6.md) |
| [Claims and write intent](components/PRD-claims-v4.md) | Task claims, write intent, overlap policy, drift audit, stale-claim takeover, claim liveness | FR-17, FR-23 to FR-26 | CL- | 4, 7.4, 7.5, 8.2 | [Claims](../lld/LLD-claims-v2.md) |
| [Trust and safety](components/PRD-trust-safety-v5.md) | Sanitization, capture filters, bypass, path guard, provenance, review queue and remembered approvals, tokens, vendor policy, network exposure, data at rest | FR-11, FR-12, FR-18, FR-21 | TS- | 6, 6.1, 9.9, 10 | [Write path](../lld/LLD-write-path-v1.md), [Security and access](../lld/LLD-security-access-v3.md) |
| [Context hygiene](components/PRD-context-hygiene-v3.md) | Cleaning bad context: flag, quarantine and revert by source, scope rollback, purge, review-by dates, tidy | FR-37 to FR-41 | CH- | 4, 7.6, 8.2, 11, 13 | [Context hygiene](../lld/LLD-context-hygiene-v1.md) |
| [Replication and offline work](components/PRD-replication-v10.md) | Per-machine replicas, scope replication, sync over Tailscale, per-part conflicts, idempotent retries, hub migration | FR-4, FR-13 to FR-15 | RP- | 4, 5, 7, 12 | [Replication](../lld/LLD-replication-v12.md) |
| [Briefs and search](components/PRD-briefs-search-v5.md) | Detail tiers, brief contents and caps (including open signals, the skill catalog and journal highlights), lessons, interrupted-work wording, search scope and filters, tool footprint, agent ergonomics, semantic search | FR-2, FR-5, FR-6, FR-20, FR-56 | BS- | 8.2, 8.5, 11 | [Briefs and search](../lld/LLD-briefs-search-v3.md), [MCP tools contract](../contracts/mcp-tools-v1.md) |
| [Filesystem view](components/PRD-filesystem-view-v3.md) | `ctxd://` paths, folder summaries, browsing for agents and me, the editable Markdown mirror, import | FR-19, FR-43 to FR-45 | FS- | 4.2, 8.2, 12.1, 13 | [Data model](../lld/LLD-data-model-v1.md) 4.2, [Operations](../lld/LLD-operations-v5.md) 12.1 |
| [Skills](components/PRD-skills-v3.md) | Shared, versioned, approved procedures; the skill catalog; native sync into Claude Code and Codex | FR-46 to FR-49 | SK- | 4.3, 6, 10.4, 11.1, 12.2, 13 | [Operations](../lld/LLD-operations-v5.md) 12.2, [Data model](../lld/LLD-data-model-v1.md) 4.3 |
| [Memory and journal](components/PRD-memory-journal-v2.md) | Preferences and the `_me` layout; the journal, digests and time queries; open signals; importance; causal links | FR-50 to FR-55 | MJ- | 4.1, 4.3, 9.2, 11.1 to 11.5, 13 | [Briefs and search](../lld/LLD-briefs-search-v3.md), [Data model](../lld/LLD-data-model-v1.md) 4.3 |
| [Feature flags](components/PRD-feature-flags-v5.md) | Switching optional behavior off per machine: the registry, layers (default, config, environment), live reload, safety rules, the flag list | FR-57; NFR-11 | FF- | 3.1, 7.7, 13 | [Configuration](../lld/LLD-configuration-v3.md) 3.1, [Replication](../lld/LLD-replication-v12.md) 7.7 |
| [Mobile inbox](components/PRD-mobile-inbox-v2.md) | Optional M7: capture from phone assistants through an outbound-only cloud inbox (section 12) | FR-22 | MI- | 17 | [Mobile inbox](../lld/LLD-mobile-inbox-v1.md) |

Each component PRD lists its parent, its siblings and the spec sections that implement it. When a component changes, it gets a new numbered version, and this table is updated in the next parent version.

### 6.2 At a glance: when agents read and write

The full definition is in [Hooks and agent lifecycle](components/PRD-hooks-v7.md). In short:

- **Reads happen at session boundaries automatically.** Hooks inject a budgeted brief when a session starts, resumes, compacts or clears (R1 to R5). Agents search mid-session when they need history (R6), and Desktop chats load a brief through project instructions (R8).
- **Writes happen at session boundaries too.**
  - **Nudged handoff:** a Stop-hook nudge asks the agent for a handoff when meaningful work happened and none was written recently (W1).
  - **Mechanical records:** hooks record checkpoints, and journal entries for sessions and commits, with no model involvement (W2 to W4).
  - **Instruction-driven writes:** agents record decisions I confirm and claim or release tasks (W5, W6, W6b).
  - **Explicit saves:** "save this" always works (W7, W8).
- **Reliability ranking:** hooks first, then instructions, then explicit commands. Clients without hooks (Desktop chats) rely on the last two.

### 6.3 At a glance: who sees what, and cleaning up

- **Persona pools decide access, one persona per session.**
  - **Members:** each agent belongs to zero, one, several, or all pools.
  - **What it sees:** each session assumes one persona through a persona token, and reaches only that pool plus the global `_me`; its other pools are unreachable in that session.
  - **Agents in no pool:** they read the global `_me` and their writes are held privately for me.
  - **Writing into a pool requires my permission.** That means membership, a temporary grant, or approving an access request ([Persona pools and access](components/PRD-pools-access-v4.md)).
- **Bad context is easy to remove.**
  - **Any agent or I can flag an entry**, which pulls it from briefs at once.
  - **I can quarantine everything a misbehaving agent or session wrote**, then revert it or release it.
  - **I can roll a project back to a point in time.**
  - **I can purge content for real** when it must not survive anywhere ([Context hygiene](components/PRD-context-hygiene-v3.md)).

### 6.4 At a glance: memory, journal, skills and browsing

- **Memory about me lives in `_me`.** Preferences, conventions, profile facts and lessons, with per-persona versions in pool profiles. "Remember that..." in any session proposes one; every brief carries the most important.
- **The journal records what happened.** Hooks log sessions and commits; agents and I log milestones, blockers and incidents. Blockers stay pinned in briefs until something resolves them, and a weekly digest sums up each project.
- **Skills are shared procedures.** Approved once, available to every agent the persona allows, listed in briefs and fetched when needed.
- **Everything has a path.** Agents can browse folders as well as search; I can use `ctxd ls`, `tree` and `read`, or a Markdown mirror in my editor.

## 7. Functional requirements

| ID | Requirement | Priority | Detailed in |
|---|---|---|---|
| FR-1 | Store typed entries in scopes, with versions, tags, links and provenance (client, session, node, time) | P0 | [Knowledge](components/PRD-knowledge-model-v4.md) |
| FR-2 | MCP tools: `context_brief`, `context_search`, `context_get`, `context_write`, `context_handoff`, `context_flag`, `context_claim` | P0 | [Briefs](components/PRD-briefs-search-v5.md) |
| FR-3 | Optimistic concurrency: writes to an existing entry require `expected_rev`; mismatches return the current revision, never overwrite | P0 | [Knowledge](components/PRD-knowledge-model-v4.md) |
| FR-4 | Idempotent writes via a client-supplied `request_id` with an input fingerprint; reusing an id with different input is refused | P0 | [Replication](components/PRD-replication-v10.md) |
| FR-5 | Budgeted briefs at `micro`, `normal`, `full`, assembled deterministically (no model call) | P0 | [Briefs](components/PRD-briefs-search-v5.md) |
| FR-6 | Full-text search (SQLite FTS5) with ranking by relevance, recency and kind | P0 | [Briefs](components/PRD-briefs-search-v5.md) |
| FR-7 | `ctxd hook <event>` CLI for Claude Code and Codex hook events (Hooks section 7) | P0 | [Hooks](components/PRD-hooks-v7.md) |
| FR-8 | Stop-hook nudge rules and guards (Hooks section 6), configurable per scope | P0 | [Hooks](components/PRD-hooks-v7.md) |
| FR-9 | Scope resolution from the working directory through local bindings (repository identity or path mapping); nothing stored in repositories | P0 | [Hooks](components/PRD-hooks-v7.md) |
| FR-10 | Per-client tokens; every write attributed; tokens revocable | P0 | [Pools](components/PRD-pools-access-v4.md) |
| FR-11 | Review queue: `proposed` entries listed, approved, edited or rejected via `ctxd review` | P0 | [Trust](components/PRD-trust-safety-v5.md) |
| FR-12 | Redaction on write: strip `<private>` blocks; strip invisible and bidirectional control characters; reject likely secrets in agent writes; redact in place in mechanical hook captures; sanitize before truncating | P0 | [Trust](components/PRD-trust-safety-v5.md) |
| FR-13 | Multi-node replication over Tailscale with offline operation and convergence | P1 | [Replication](components/PRD-replication-v10.md) |
| FR-14 | Conflict policies by kind (spec section 7); conflicted entries surfaced in review | P1 | [Replication](components/PRD-replication-v10.md) |
| FR-15 | Scope replication policies (`all`, `home`, `local`) enforced during sync | P1 | [Replication](components/PRD-replication-v10.md) |
| FR-16 | Scope vendor policy (`any`, `local-only`) enforced per client on every read | P1 | [Pools](components/PRD-pools-access-v4.md) |
| FR-17 | Leases on tasks with expiry; tentative claims while offline; deterministic tie-break on merge | P1 | [Claims](components/PRD-claims-v4.md) |
| FR-18 | Encrypted backups (local, optionally copied to Google Drive as ciphertext) | P1 | [Trust](components/PRD-trust-safety-v5.md) |
| FR-19 | `ctxd export --markdown` for human-readable review and archiving; `ctxd import` of Markdown folders as proposed entries | P2 | [Trust](components/PRD-trust-safety-v5.md), [Filesystem view](components/PRD-filesystem-view-v3.md) |
| FR-20 | Semantic search (sqlite-vec with a local embedding model) blended with FTS | P2 | [Briefs](components/PRD-briefs-search-v5.md) |
| FR-21 | Signed events (per-node Ed25519) for tamper evidence | P2 | [Trust](components/PRD-trust-safety-v5.md) |
| FR-22 | Optional mobile inbox (section 12) | P3 | Section 12 |
| FR-23 | Claims accept optional write intent (`paths`), validated and normalized as repository-relative globs | P1 | [Claims](components/PRD-claims-v4.md) |
| FR-24 | Overlap detection between active claims in a scope, with intent policy `observe`, `warn` (default) or `strict`; overlaps from partitioned nodes surfaced after sync | P1 | [Claims](components/PRD-claims-v4.md) |
| FR-25 | Drift audit on release: changed files (agent-supplied or derived from session git records) compared with declared paths; drift recorded, briefed and reviewable; never modifies the repository | P1 | [Claims](components/PRD-claims-v4.md) |
| FR-26 | Facts-first stale claims: expired claims return `CLAIM_STALE` with holder, last activity, handoffs and commits since the claim; reclaim requires `take_over: true`; takeovers recorded and briefed | P1 | [Claims](components/PRD-claims-v4.md) |
| FR-27 | Hook adapters per client with a conformance kit of recorded fixtures per client version | P0 | [Hooks](components/PRD-hooks-v7.md) |
| FR-28 | Visibility: status line, `ctxd status`, optional sources-used card | P2 | [Hooks](components/PRD-hooks-v7.md) |
| FR-29 | `lesson` entry kind, proposed by default, surfaced by relevance | P1 | [Knowledge](components/PRD-knowledge-model-v4.md) |
| FR-30 | Stable, citable entry references that follow supersession | P1 | [Knowledge](components/PRD-knowledge-model-v4.md) |
| FR-31 | Typed relationships between entries, with one-hop retrieval and supersession notices | P1 | [Knowledge](components/PRD-knowledge-model-v4.md) |
| FR-32 | Full history with prior values per change; rejected writes and access denials recorded as metadata only | P0 | [Knowledge](components/PRD-knowledge-model-v4.md) |
| FR-33 | Persona pools: scope grants at `read`, `propose` or `write`; membership by client or tag; default deny; holding scopes for writes an agent may not place; access requests approved only by me | P0 | [Pools](components/PRD-pools-access-v4.md) |
| FR-34 | Global `_me` readable by every agent; optional `_me.<pool>` profiles | P0 | [Pools](components/PRD-pools-access-v4.md) |
| FR-35 | Each session assumes exactly one persona through a persona token, chosen from local bindings or `CTXD_POOL`; enforced on every call | P0 | [Pools](components/PRD-pools-access-v4.md) |
| FR-36 | Temporary, expiring grants | P1 | [Pools](components/PRD-pools-access-v4.md) |
| FR-37 | Flag entries as wrong, stale, duplicate or unsafe, by any agent or me; flagged entries leave briefs immediately | P0 | [Hygiene](components/PRD-context-hygiene-v3.md) |
| FR-38 | Quarantine by agent, session, time window and scope; revert or release, entirely or per entry | P1 | [Hygiene](components/PRD-context-hygiene-v3.md) |
| FR-39 | Scope rollback to a point in time | P1 | [Hygiene](components/PRD-context-hygiene-v3.md) |
| FR-40 | Purge: real erasure on every machine, including history and indexes, leaving an audited stub | P0 | [Hygiene](components/PRD-context-hygiene-v3.md) |
| FR-41 | Review-by dates and `ctxd tidy` | P1 | [Hygiene](components/PRD-context-hygiene-v3.md) |
| FR-42 | Sealed pools: separate encrypted file, Touch ID protected key, attached only for that persona, replicated only to enrolled machines | P1 | [Pools](components/PRD-pools-access-v4.md) |
| FR-43 | Stable `ctxd://` paths for entries and folders, with generated folder summaries, filtered by persona | P0 | [Filesystem view](components/PRD-filesystem-view-v3.md) |
| FR-44 | Paths accepted by `context_get` and `context_search`; CLI `ls`, `tree`, `read`, `grep`, `open` | P1 | [Filesystem view](components/PRD-filesystem-view-v3.md) |
| FR-45 | Optional two-way Markdown mirror for me, with revision checks; never for sealed pools or agents | P2 | [Filesystem view](components/PRD-filesystem-view-v3.md) |
| FR-46 | `skill` kind in `SKILL.md` form, scoped to `_me`, pool profiles or projects | P0 | [Skills](components/PRD-skills-v3.md) |
| FR-47 | Skill catalog in briefs; skills fetched on demand by name | P0 | [Skills](components/PRD-skills-v3.md) |
| FR-48 | Optional native sync of approved global skills into Claude Code and Codex skill folders | P1 | [Skills](components/PRD-skills-v3.md) |
| FR-49 | Agent-written skills always need my approval; flagged skills are withdrawn everywhere | P0 | [Skills](components/PRD-skills-v3.md) |
| FR-50 | `preference` kind; "remember that..." proposes memory; `ctxd remember` | P0 | [Memory and journal](components/PRD-memory-journal-v2.md) |
| FR-51 | `journal` kind with significance, written by hooks, agents and me | P0 | [Memory and journal](components/PRD-memory-journal-v2.md) |
| FR-52 | Weekly digest per scope; `since` and `until` search filters | P1 | [Memory and journal](components/PRD-memory-journal-v2.md) |
| FR-53 | Open signals pinned in briefs until resolved | P0 | [Memory and journal](components/PRD-memory-journal-v2.md) |
| FR-54 | Transparent importance score for ranking and tidy; never deletes | P1 | [Memory and journal](components/PRD-memory-journal-v2.md) |
| FR-55 | `caused` and `resolved` relations | P1 | [Memory and journal](components/PRD-memory-journal-v2.md) |
| FR-56 | Input aliases, error hints and local response metering, with no added tool tokens | P1 | [Briefs](components/PRD-briefs-search-v5.md) |
| FR-57 | Feature flags: every optional behavior can be switched off per machine, live, through config or environment, with `ctxd features` to see and change them | P0 | [Feature flags](components/PRD-feature-flags-v5.md) |

## 8. Non-functional requirements

| ID | Requirement |
|---|---|
| NFR-1 | **No public exposure.** MCP listens on `127.0.0.1` only. Sync is reachable only on the tailnet via `tailscale serve`. Never `0.0.0.0`, never Funnel. |
| NFR-2 | **Offline-first.** Every read and write works with no network. |
| NFR-3 | **Fast.** Local tool calls p95 under 50 ms; hook commands under 300 ms; SessionEnd work under 1 second. |
| NFR-4 | **Small tool footprint.** All tool definitions together under about 1,500 tokens. |
| NFR-5 | **Convergence.** When nodes are connected, all eligible events replicate within 5 minutes. Partitioned writes are never lost. |
| NFR-6 | **Durability.** WAL mode; daily encrypted backup; restore tested. |
| NFR-7 | **Portability.** All state in one data directory plus one config file. Moving to a new machine is a copy plus a rename. |
| NFR-8 | **Privacy at rest.** FileVault required on every node; backups encrypted before leaving the machine. |
| NFR-9 | **Fail open for reads, fail safe for writes.** If ctxd is down, sessions proceed without context; writes are never silently dropped (the agent sees the error). |
| NFR-10 | **No partial state.** Each write is one transaction: the event, the materialized entry and the indexes all commit, or nothing does, and the caller gets an explicit error. Hook session-state files are written atomically (temporary file, then rename) under a per-session lock. |
| NFR-11 | **Off is safe.** Switching any feature off never deletes or rewrites data, never changes the MCP tool list, and leaves hooks exiting 0; switching it back on resumes and catches up. |

## 9. Success metrics

- **Re-explaining drops.** In 4 weeks of use, at least 80% of sessions start with a brief and need no manual project recap.
- **Handoffs exist.** At least 90% of sessions that changed code end with a handoff (from W1) or at least a mechanical record (W2 or W3).
- **Tool switching is cheap.** Switching from Claude Code to Codex mid-task requires no pasted summary.
- **Low noise.** Fewer than 20% of proposed entries are rejected in review; briefs stay within budget.
- **No incidents.** Zero data loss across sync; zero network exposure findings.

## 10. Milestones

| Milestone | Scope | Exit criteria |
|---|---|---|
| **M0** | PRD, spec, ADRs, repo scaffold | Done |
| **M1** | Single-node core: knowledge model (parts, references, paths, relations, history, including preferences, skills and journal entries), event log, tools with aliases and error hints, FTS5 with path and time filters, tokens, persona pools and holding scopes, full redaction pipeline, flag and purge, metering | Done |
| **M2** | Hooks, claims and hygiene: quarantine, revert, release, access requests in review; hook adapters with conformance kit (Claude Code and Codex, including Codex SessionEnd), crash sweep, nudge rules, scope resolution from git origin, `_me` scope, bypass and path guard, claims with write intent, overlap, drift audit and stale-claim takeover, review CLI; journal entries from hooks, open signals, skill catalog, `remember`, `log`, `ls`, `tree` and `read` | Done |
| **M3** | Feature flags (first), then replication: sync protocol, conflict policies, scope replication, cross-node claim merge and overlap notices | Partition test suite passes; laptop and Air converge |
| **M4** | Air deployment: launchd, `tailscale serve`, backups, phone SSH, status line | Air runs unattended for 2 weeks |
| **M5** | Semantic search, Desktop chat integration, scope rollback, review-by dates and `ctxd tidy`, importance ranking, weekly digests, native skill sync | Hybrid search measurably better on a test set |
| **M6** | Signed events, Markdown export, Markdown mirror and import, Mac Studio migration with local model, sealed pools | Studio is the hub; local-only scopes served by a local model |
| **M7 (optional)** | Mobile inbox | Built in W1 ([W1 handoff](../build/W1-handoff-v1.md)) behind `mobile_inbox`, off by default; deployment is the owner's step |

## 11. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Agents ignore the store mid-session | Hooks for boundary reads and writes; short, consistent instructions; measure via success metrics |
| Stop-hook nudges annoy or cost too much | Rate limits, "nothing material" escape, per-scope switch |
| Noise and stale entries degrade reads | Typed entries, review queue, supersede links, budgets, periodic roll-up |
| Memory poisoning or prompt injection via stored text | Provenance on every entry, `proposed` status, retrieved text framed as data, instruction rule 5 |
| Sync bugs lose or duplicate data | Immutable event log, idempotent apply, partition tests before M3 exit |
| Lost laptop | FileVault, `home`-only scopes, per-node keys revocable |
| Old MacBook Air no longer receives macOS security updates | Tailnet-only exposure, ACLs; move hub to the Mac Studio when available |
| Vendor exposure: retrieved context is sent to the model provider | Vendor policy per scope; sensitive scopes `local-only` |
| Hook APIs change between client versions | One `ctxd hook` entry point; declared adapters per client; conformance fixtures per client version |
| Write intent is wrong or missing, so overlaps go unnoticed | Overlap detection is conservative; drift audit on release catches what intent missed; omitted intent is shown as "unknown" in briefs |
| Overlap warnings become noise and get ignored | Default `warn`, not `strict`; overlaps listed once per claim; per-scope policy |
| Hidden characters smuggle instructions past review | Invisible and bidirectional control characters stripped from all stored text |
| Sessions killed without an end hook leave claims and records dangling | Crash sweep at the next session start ([Hooks](components/PRD-hooks-v7.md) 7.1) |
| Briefs grow past what clients show inline | SessionStart cap of about 9,500 characters, enforced by test |
| Lessons encode a wrong habit that every agent then follows | Lessons are proposed by default, advisory only, and attributed |
| Bad context spreads before anyone notices | Any agent can flag; flags leave briefs at once; quarantine and revert by source ([Context hygiene](components/PRD-context-hygiene-v3.md)) |
| An over-trusted agent reads or writes everything | Persona pools with default deny; one persona per session via persona tokens; holding scopes and human-approved access requests ([Persona pools and access](components/PRD-pools-access-v4.md)) |
| Agents with shell access read ctxd's files directly | Path guard; client sandboxes; sealed pools for the most sensitive context |
| Real project names leak into the public record | No names in repositories: local bindings only; invented examples in all docs and tests |
| Pool setup becomes tedious | Tags for membership, pool default policies, `ctxd access` to explain effective access |
| Purge leaves copies in old backups | Backups expire in 14 days; optional backup rewrite on purge |
| Work data leaks into a personal tool | Non-goal; no install on employer devices; scope naming conventions |
| A bad skill steers every agent | Agent-written skills always need my approval and no rule can auto-accept them; provenance in the catalog; flagging withdraws a skill everywhere, including synced copies; synced skills never pre-approve tools ([Skills](components/PRD-skills-v3.md)) |
| The journal becomes noise | Automatic entries are `routine` and rank low; briefs show only highlights and open signals; weekly digests summarize |
| Memory about me reaches cloud vendors | Memory holds only what I would put in any prompt; anything sensitive belongs in a sealed pool |
| Mirror edits race agents' writes | Revision checks on every edit; conflicts become side files and review items, never silent overwrites |

## 12. Mobile inbox (optional M7)

M7 built a minimal cloud inbox, not a mirror, behind `mobile_inbox`, off by default ([Mobile inbox](components/PRD-mobile-inbox-v2.md)); deploying it is the owner's step. Its shape:

- **Writes only land in an inbox.** Phone chats write summaries there.
- **The hub empties it.** The Air pulls and deletes entries over an outbound connection; nothing connects into the home network.
- **Reads are limited.** At most an allowlisted set of non-sensitive briefs is ever pushed to the cloud.
- **Phone writes are quarantined.** Everything from the inbox arrives `proposed`.

## 13. Open questions

| # | Question |
|---|---|
| Q1 | **Resolved.** The hub is a temporary Intel MacBook Air, approaching macOS end of life, replaced later by a Mac Studio. It does not decide local embeddings in M5 after all: see Q5 and [Replication v6](components/PRD-replication-v6.md) section 2/3, [ADR 0004](../adr/0004-embeddings-replicate.md). |
| Q2 | **Resolved.** The name stays `ctxd`, for the project and the GitHub repository. |
| Q3 | **Resolved (D5).** Every scope's replication policy is `home`, and no scope's vendor policy is `local-only` ([Trust and safety](components/PRD-trust-safety-v5.md) TQ-1), until the owner changes one. A `home` scope never reaches a roaming machine, so the owner sets a scope to `all` for it to travel. |
| Q4 | **Resolved (D6).** Confirmed decisions always go to review; no scope auto-accepts them. |
| Q5 | **Resolved.** A small, CPU-friendly local embedding model, computed on the daily-driver machine (not the hub) and replicated as event data; see [ADR 0004](../adr/0004-embeddings-replicate.md). Pinned in the M5 implementation to `Xenova/all-MiniLM-L6-v2` at commit `751bff37182d3f1213fa05d7196b954e230abad9`, quantized, 384 dimensions. |
| Q6 | **Resolved (D7).** Tasks stay native; Beads does not run alongside ctxd. |
| Q7 | **Deferred (D8)** until two weeks of real use (the owner's step 8); the current defaults (30 minutes, 20 turns) stay in force until then. |
| Q8 | **Resolved (D7).** ctxd stays independent of coordinate-agents; no integration is built. |
| Q9 | **Deferred (D8)** until two weeks of real use (the owner's step 8); the 120-minute lease and the current Stop hook behavior stay in force until then. |
| Q10 | **Resolved (D9).** The minimum client versions are the ones the spec already pins: Codex `rust-v0.145.0` (SessionEnd, skills folder). No minimum is pinned for Claude Code yet; the sources-used card needs one, tracked as [Spec v11](../spec/SPEC-v11.md) open issue 8. |
| Q11 | **Resolved.** Local-model summaries and lesson extraction are built and ship switched off; when switched on, everything they write arrives `proposed`. |
| Q12 | **Resolved.** The initial pool layout follows the example in [Persona pools and access](components/PRD-pools-access-v4.md) section 4: its pools, scopes, levels and members. Each scope's replication and vendor policy follow Q3, which overrides the example's policy column. The real scope and pool names live only in ctxd's local data. |
| Q13 | **Resolved.** No automatic quarantine: repeated redaction rejections or flags from one agent do not quarantine it ([Context hygiene](components/PRD-context-hygiene-v3.md) HQ2-2). This closes [Spec v11](../spec/SPEC-v11.md) open issue 11. |
| Q14 | **Resolved.** One Markdown mirror tree ([Filesystem view](components/PRD-filesystem-view-v3.md) FQ-1). |
| Q15 | **Resolved.** Keep every journal entry; monthly digests of old routine entries may come later ([Memory and journal](components/PRD-memory-journal-v2.md) MQ-2). |
| Q16 | **Resolved.** Not yet: skills stay a single SKILL.md, without supporting files ([Skills](components/PRD-skills-v3.md) SQ-1). |
| TQ-3 | **Resolved.** No personal-data markers for now; export warnings start with secrets and home paths ([Trust and safety](components/PRD-trust-safety-v5.md) TQ-3). |
| Q17 | **Open, the owner's.** Gate 1: approve or revise the acceptance criteria agents drafted (each marked "pending the owner's approval at Gate 1", for example PA-20 and PA-AC-13) and the [Vision v1](../vision/vision-v1.md) draft. |
| Q18 | **Open, the owner's.** W7 agent team memory ([W7 plan](../build/W7-plan-v1.md) item 1): the scope and pool it writes to, set in local data only, with agents limited to `propose`. No ctxd code is needed. |

The owner decided Q2 to Q16 (except Q7 and Q9, deferred under D8) and TQ-3 in [issue 157](https://github.com/kennylhilljr/ctxd/issues/157), accepting the default listed for each: the [completion kickoff](../build/completion-kickoff-v1.md) section 4 gives the defaults for D5 to D9 (Q3, Q4, Q6 to Q10), and issue 157 gives the rest (Q2, Q11 to Q16, TQ-3). Component PRDs keep their open-question rows (HQ2-2, FQ-1, MQ-2, SQ-1, TQ-3) until their next versions; this table is authoritative.

## Appendix A: references

- Claude Code hooks reference: <https://code.claude.com/docs/en/hooks>
- Codex MCP configuration: <https://developers.openai.com/codex/mcp>
- Codex hooks after GA (community guide): <https://codex.danielvaughan.com/2026/05/25/codex-cli-hooks-after-ga-event-model-trust-verification-production-patterns/>
- Prior art survey: [prior-art-v4.md](../research/prior-art-v4.md)
- Claude Code skills: <https://code.claude.com/docs/en/skills>
- memory-journal-mcp: <https://github.com/neverinfamous/memory-journal-mcp>
- coordinate-agents: <https://github.com/hogancv/coordinate-agents>
- OpenWork: <https://github.com/different-ai/openwork>
- OpenViking: <https://github.com/volcengine/OpenViking>
- DataHub: <https://github.com/datahub-project/datahub>; context platform criteria: <https://datahub.com/blog/best-context-management-platform/>

## Appendix B: relationship to other projects

coordinate-agents and ctxd sit in different layers and can coexist:

| | coordinate-agents | ctxd |
|---|---|---|
| Purpose | Runs agents: planner, implementer and reviewer roles, task graphs, worktrees, terminal sessions, release gate | Remembers: decisions, status, conventions, handoffs and claims shared by every agent |
| Scope | One repository on one machine | All projects and areas, across machines |
| Storage | Plaintext files in the repository's `.agent-bus/` | SQLite event log per machine, replicated over Tailscale |
| Agent integration | Drives agent CLIs through terminal sessions | Hooks and MCP tools inside each agent's own session |

**Taken into ctxd:**

- write intent;
- overlap detection with policies;
- drift audit;
- facts-first stale claims;
- the stronger redaction set;
- hook adapter conformance;
- explicit write-failure semantics.

**Deliberately not taken:**

- **The large MCP tool surface (26 tools).** ctxd keeps 6, to protect agents' context windows.
- **Plaintext state inside the repository.** Neither its location nor its lack of encryption fits.
- **Terminal and PTY session management.**
- **Role-based workflow enforcement and the release gate.** These belong to an orchestrator.

The last two remain a useful reference for the separate autonomous-engineering work, not for ctxd.

### OpenWork

[OpenWork](https://github.com/different-ai/openwork) is an open-source desktop agent workspace (Electron and React) on top of the OpenCode engine, positioned as an alternative to Claude Cowork and Codex. Its "Den" control plane shares skills, plugins and MCP connections across a team through a hosted gateway. It has no typed, durable cross-agent context store, no per-client provenance, no write-intent claims and no peer replication, so it is **complementary**. ctxd could even run as a local MCP server inside an OpenWork workspace. Notably, its local server also binds to `127.0.0.1` and recommends `tailscale serve` for remote access, which matches ADR 0003.

**Taken into ctxd:**

- idempotency with input fingerprints;
- never replacing a corrupt store with an empty one;
- recovery-intent checkpoints and "verify before repeating side effects" wording;
- session activity states for claim liveness;
- read-only client tokens;
- remembered, narrow approval rules;
- sanitized exports with warnings.

**Deliberately not taken:**

- **The Den cloud control plane and public OAuth MCP gateway.** They conflict with ADR 0003.
- **Its source-available `ee/` features.**
- **The Electron UI and its OpenCode engine coupling.**
- **Auto-approval as a default.**

### OpenViking

[OpenViking](https://github.com/volcengine/OpenViking) is a self-hosted context database (AGPL-3.0). It organizes knowledge, memories and skills as a virtual filesystem with one-line, overview and full detail tiers, and ships hook-driven memory plugins for Claude Code, Codex and other agents. It binds to `127.0.0.1` by default and can use local models through Ollama.

**How it differs:** it is model-driven (every turn is captured and a model extracts memories), it runs as one primary server with asynchronous backups, and it has no claims, per-client provenance or review queue. It could be run alongside ctxd for automatic recall of conversation history, with ctxd holding the curated, reviewed layer.

**Taken into ctxd:**

- Corrected hook facts for Codex and Claude Code, and the crash sweep.
- Project identity from the git origin, and the `_me` scope.
- Detail tiers.
- Lessons.
- Cross-project search with a penalty.
- Bypass patterns, capture filters and the path guard.
- Status line and sources-used card.

- In v6: the filesystem view (`ctxd://` paths with one-line and overview folder summaries), user memories as preferences, and skills as shared context.

**Not taken:**

- **Automatic capture and model extraction of every turn.** It is noisy, and it sends more to model providers.
- **The filesystem as the storage model.** ctxd keeps typed entries as the source of truth and computes paths from them, so provenance, review, access and sync still work.
- **The single-primary storage.**
- **AGPL-licensed code.** Ideas only.

### memory-journal-mcp

[memory-journal-mcp](https://github.com/neverinfamous/memory-journal-mcp) is a single-user project journal and memory server over MCP, backed by SQLite, with a knowledge graph of entries.

**Taken into ctxd (v6):**

- the journal as its own kind, with significance;
- an importance score that explains itself;
- causal links (`caused`, `resolved`) and signals pinned until resolved;
- weekly digests;
- agent-friendly errors and alias coercion of enum inputs;
- response metering;
- a Markdown round trip for human editing.

**Not taken:** its large tool surface and team features, and any cloud sync.

### DataHub

[DataHub](https://github.com/datahub-project/datahub) (Apache-2.0) is an enterprise metadata platform and data catalog, now positioned as a context platform for data and AI, with an official MCP server.

**Taken into ctxd:**

- Independently versioned parts of an entry (aspects).
- Citable references (URNs).
- A change log carrying prior values.
- Records of rejected changes.
- Typed relationships.
- Its MCP hygiene: response budgets, and a token per caller.

**Not taken:** the platform itself. Kafka, OpenSearch, MySQL and Java services need 8 GB of RAM or more, and the quickstart binds to all interfaces, which conflicts with ADR 0003.

## Appendix C: ctxd against context-platform criteria

DataHub's [context management platform post](https://datahub.com/blog/best-context-management-platform/) (vendor marketing; its statistics are self-reported or sponsored) proposes eight criteria. How ctxd answers them at personal scale:

| Criterion | ctxd |
|---|---|
| 1. Breadth of ingestion | Not a goal; ctxd stores curated knowledge and pointers, not a data estate |
| 2. Metadata and semantic foundation | Typed kinds, parts, relations ([Knowledge model](components/PRD-knowledge-model-v4.md)) |
| 3. Expert-validated context | Proposed status and the review queue ([Trust and safety](components/PRD-trust-safety-v5.md)) |
| 4. Freshness through events | Hooks write at session boundaries; event-log sync ([Hooks](components/PRD-hooks-v7.md), [Replication](components/PRD-replication-v10.md)) |
| 5. Shareability across agents | Every MCP client, with hooks for Claude Code and Codex |
| 6. Activation beyond MCP | Hooks, CLI, Desktop project instructions |
| 7. Provenance, versioning, auditability | Per-client provenance, full history with prior values |
| 8. Open standards | MCP, SQLite, Markdown export and mirror, `SKILL.md` |

## Appendix D: notes for the work use case (out of scope for ctxd)

Kept here so the ideas are not lost; none of this applies to the personal ctxd design.

- **Govern context like data.** Treat agent context (conventions, decisions, runbooks) as governed entities with owners, domains and approval workflows, so what an agent saw is auditable the same way data access is.
- **A token per caller at the MCP layer.** No shared server tokens. Use short-lived, scoped tokens per agent run, with a policy decision on every tool call; this is an authorization-layer concern.
- **Reconstruct what an agent saw.** Version history plus provenance answers "what context drove this change," which matters for model risk and change management.
- **Domain-scoped retrieval.** Limit what context an agent can retrieve by domain or entitlement, enforced at retrieval time.
- **Persona pools map to entitlements.** ctxd's pools, `propose` level, holding scopes and human-approved access requests are a personal-scale version of role-based entitlements with just-in-time elevation and approval workflows. The same shape, backed by enterprise identity and policy, fits agent fleets at work.
- **Evaluate DataHub (or the existing catalog) as the enterprise context layer.** Do this rather than building one.
