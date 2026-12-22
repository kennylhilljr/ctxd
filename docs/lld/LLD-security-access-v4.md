# ctxd LLD: Security and Access (v4)

| | |
|---|---|
| **Status** | Draft v4 |
| **Date** | 2026-12-21 |
| **Layer** | L4 low-level design |
| **Parent** | [Spec v12](../spec/SPEC-v12.md) section 10 (the threat model, 10.1, stays in the HLD) |
| **Implements** | [Trust and safety](../prd/components/PRD-trust-safety-v5.md) (TS-1 to TS-17, access and safety requirements), [Persona pools and access](../prd/components/PRD-pools-access-v4.md) (PA-1 to PA-21) |
| **Owner** | A (agent-generated) by persona `security-reviewer`; human review at Gate 3 for contracts, persisted schema and access paths |
| **Code** | `src/security/`, `src/access/`, `src/sealed/`, `src/store/hold.ts`, `src/cli/hold.ts` |
| **Moved from** | Spec v9 sections 10.2 to 10.7; Spec v10 draft W2 (sealed pool key transfer) |
| **Supersedes** | [v3](LLD-security-access-v3.md); v4 adds 10.6.3, the sealed-entry lookup that lets a denied get by bare ID or skill name of a sealed entry record a rejection (PA-AC-1) without opening the sealed file (#273). Everything else is carried over from v3 |

Section numbers are the Spec's own (for example 9.1), unchanged from Spec v9, so references in code comments, PRDs and AGENTS.md still resolve. Detail here is normative; [Spec v12](../spec/SPEC-v12.md) states the system-level design.

## 10. Security

The threat model (10.1) is system-level and stays in [Spec v11](../spec/SPEC-v11.md) section 10.1.

### 10.2 Tailscale exposure

```bash
# expose only the sync listener, tailnet-only (verify exact syntax for the installed version)
tailscale serve --bg --https=443 --set-path=/ctxd-sync http://127.0.0.1:7412
# never use: tailscale funnel
```

ACL intent: only my own devices (tag `tag:ctxd-node`) may reach port 443 on other `tag:ctxd-node` devices.

### 10.3 Secret detectors

Detectors run at step 4 of the pipeline (6.1). Agent writes are rejected on a match; mechanical hook captures replace the matched span with `[REDACTED]`.

| Detector | Matches |
|---|---|
| `aws-access-key-id` | `AKIA` or `ASIA` followed by 16 uppercase alphanumerics |
| `github-token` | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` tokens; `github_pat_` tokens |
| `slack-token` | `xoxa-`, `xoxb-`, `xoxp-`, `xoxr-`, `xoxs-` tokens |
| `anthropic-api-key` | `sk-ant-` keys |
| `openai-api-key` | `sk-` and `sk-proj-` keys |
| `private-key-block` | PEM `BEGIN ... PRIVATE KEY` blocks (redaction covers through the matching END line, or to end of text) |
| `jwt` | Three base64url segments beginning `eyJ` |
| `authorization-header` | `Authorization:` or `authorization=` values, with or without `Bearer` or `Basic` |
| `bearer-token` | `Bearer <token>` anywhere |
| `cookie` | `Cookie:` and `Set-Cookie:` values |
| `url-credentials` | `scheme://user:password@host` userinfo |
| `generic-secret-assignment` | Assignments to names containing `password`, `passwd`, `secret`, `token`, `api_key` or `apikey`, `credential`, or `cookie`, with a value of 8 or more characters |

Detectors are a pluggable list, and each has positive and negative test cases. False positives can be overridden only by the `human` client.

### 10.4 Review rules

Access levels are now decided by persona pools (10.5).

- **Review rules (remembered approvals).** `scopes.review_policy` holds a JSON list of rules, applied at write path step 6, and the schema's own default for the column is the empty list `'[]'` (matching this description; v6's schema default of `'{}'` was a disagreement between the schema and this section, fixed in this revision):

```json
[{ "kind": "convention", "client": "claude-code@air", "action": "auto-accept", "created_by": "human", "created_at": "..." },
 { "kind": "decision", "confirmed_by_user": true, "action": "auto-accept" }]
```

Rules are created from `ctxd review` ("approve and remember") or `ctxd review --add-rule`. Their constraints:

- **Narrow by construction.** A rule must name a `kind`, and it must name a `client` or require `confirmed_by_user: true`. Global auto-accept is rejected.
- **Never for skills or preferences.** A rule may not name kind `skill` or `preference`. Skills are instructions other agents will follow, and preferences describe me; agent-written ones always wait for my approval.
- **Visible and revocable.** Rules are listed by `ctxd review --rules` and removed with `--remove-rule`.
- **Replicated, but only from a human.** Rules travel through scope metadata events, and only the `human` client can create or change them.

### 10.5 Access evaluation

Implements [PRD-pools-access-v4](../prd/components/PRD-pools-access-v4.md) sections 5 and 6. Every request carries a persona token, which identifies the client and its **assumed pools** for the session. `level(client, assumed pools, scope)` returns `none`, `read`, `propose` or `write`:

1. **Human client:** `write` for every scope (the `all` pool).
2. **Global `_me` (`kind = me`):** `read` for every client. For writes, `propose`, or `write` if a pool grants `_me` at `write`.
3. **Holding scope (`kind = hold`):** `write` for its owner client (with forced `proposed`), `none` for every other agent.
4. **Any other scope:** gather the candidates and take the highest:
   - `pool_grants` for every **assumed** pool (the token's pools, each of which must still list the client as a member, directly or by tag; a pool the client has left yields nothing);
   - unexpired `client_grants` rows for the client and scope.

   With no candidates, the result is `none`.
5. **Vendor policy:** if the scope's effective vendor policy is `local-only` and the client's vendor is not `local` or `human`, the result is `none`, whatever came before. Effective policies take the strictest of the scope's own setting and the defaults of every pool containing it.

**Operations by level:**

| Operation | Minimum level |
|---|---|
| `context_brief`, `context_search`, `context_get`, `context_handoff latest`, `context_claim list`, `context_flag` | `read` |
| `context_write`, `context_handoff write` | `propose` (status forced to `proposed`) or `write`; otherwise held (6, step 1) |
| `context_claim claim` and `release` | `propose` |
| Review actions, unflag, quarantine, revert, release, rollback, purge, pool and grant changes, hold actions and access request decisions (10.5.1) | Human client only |

**Session scope.** Because only assumed pools contribute grants, a client's other pools are unreachable in the session. The *working set* used by briefs (11) is the session scope, the global `_me` and the `_me.<pool>` profiles of the assumed pools.

**Denials.** Every `none` result on a tool call adds a `rejections` row with code `SCOPE_FORBIDDEN` or `HELD`, as metadata only.

**Caching.** Effective access per client is cached in memory and invalidated on any `acl` event or expiry of a temporary grant.

#### 10.5.1 Holding scopes and access requests

Implements PA-13 and PA-14; criteria PA-AC-10, PA-AC-11 and PA-AC-12. The agent side is the write path (6, step 1): a write to a scope below `propose` lands `proposed` in the agent's holding scope `_hold.<client>` (`kind = hold`, `owner` the client id, `replication = home`), and opens an `access_requests` row for that client and scope, or adds the held entry's reference to the open one and counts the attempt. This section is the human side. Every operation below is human only: `src/store/hold.ts` refuses any other client with `NOT_ALLOWED`, and the CLI always acts as the human client.

**The holding scope travels as an event.** The first held write for a client creates its holding scope with a `scope_create` acl event (`kind: hold`, `owner`, `replication: home`), with the id derived from the name like every other scope's. Before this version the scope row was inserted directly, so a home peer received the held entries but had no scope for them. A client name outside the scope name grammar cannot travel in that event; its holding scope stays local, as before. A node that already has a holding scope for the same client from before this version (random id, never replicated) keeps it, and treats a peer's `scope_create` for that name as a no-op; the peer's held entries then wait unapplied on that node, as every held entry did before this version.

**Events, not table writes (ADR 0002).** An entry's scope is fixed at create and decides which nodes ever receive it, so moving a held entry out of a holding scope is a copy:

| Operation | Events, in one transaction |
|---|---|
| Promote `<ref>` to `<scope>` | `create` in the target scope, carrying the held entry's kind, title, body, summary, tags, significance and skill name, with `origin: {source: "hold", client_ref: <held ref>}`; status `proposed`, or `active` (approved) with `--approve` or when the held entry was already approved in place (`ctxd review --approve`). Then a `status` event setting the held entry to `archived` |
| Discard `<ref>` | A `status` event setting the held entry to `deleted` |
| Adopt `<client>` into `<pool>` | `pool_add_member` (skipped if already a member); one promote, as `active`, per approved (`active`) entry in the holding scope, to `--to <scope>` or, without it, the scope the entry was requested for (entries with neither are left held and reported); `access_request_decide` with `added_to_pool` for each open request whose scope the pool grants. Entries still `proposed` stay held |
| Decide a request | The decision's effect (below), then `access_request_decide` with the closed state |

Only `proposed` or `active` held entries can be promoted or discarded; an `archived` or `deleted` one is refused. Relations on a held entry are not copied. Promote and adopt refuse a target of kind `hold` or `system`, and refuse content whose fingerprint matches a recorded purge (7.6.6), as the write path does.

**Request decisions** (PA-14), each closing the row:

| Decision | Effect | State |
|---|---|---|
| `allow [--approve]` | Promote every live held entry the request lists into the requested scope | `allowed_entry` |
| `grant [--level propose\|write] --for <duration>` | A `client_grant` acl event, the same path as `ctxd grant` (default level `propose`) | `granted` |
| `pool [--pool <pool>]` | `pool_add_member` for the request's only pool, or the named one | `added_to_pool` |
| `deny [--discard]` | Nothing, or discard every live held entry the request lists | `denied` |

A decided request cannot be decided again. Open requests are listed in `ctxd review` under "Access requests" and in `ctxd hold list`.

**`access_request_decide`** (acl action, payload `{request_id, state}`, guard target `access_request:<id>`) sets an open row's state and `decided_at`. The `access_requests` row is local metadata opened by the write path on the node the agent wrote to, so on any other node the event is a no-op, and replaying it (`ctxd rebuild`) is a no-op because only an open row changes. `UNIQUE (client_id, scope_id, state)` allows one closed row per outcome, so an older request already closed the same way is folded into the newer one: its held entries, attempts and first attempt time move to the newer row, which keeps `ctxd hold show` and `adopt` able to find where those entries were headed.

**Replication and convergence.** Held entries and their `archived`/`deleted` status events replicate to `home` nodes only; promoted copies replicate under the target scope's policy. Concurrent hold actions on two nodes (one promotes a held entry while the other discards it) are an ordinary status conflict on the held entry (7.4); each promote's copy is a new entry, so two partitioned promotes of one held entry leave two copies, which `ctxd review` reports as a name clash.

### 10.6 Sealed pools

Implements [PRD-pools-access-v4](../prd/components/PRD-pools-access-v4.md) section 7.1.

- **Separate file, same schema.** `ctxd pool seal <pool>` moves the pool's scopes, their entries, events, relations, flags, FTS and vector rows into a new database file under `sealed/`, named from the pool id. It uses the same schema, so the access layer and queries are unchanged apart from the database prefix.
- **Encryption at rest.** The file uses `better-sqlite3-multiple-ciphers` in SQLCipher compatibility mode. The key is 32 random bytes. Database construction is injected so tests use the same lifecycle with an isolated test provider.
- **Key storage.** The key is stored as a macOS Keychain item with a user-presence access control (Touch ID or password), created, stored and read through a small signed helper, `ctxd-keyhelper`, that uses the LocalAuthentication framework ([build guide](../build/ctxd-keyhelper-build-v2.md)). `create` generates a key on this node; `store` writes a key received or generated elsewhere, read on stdin and never from argv. Every stored key is a fresh item with user-presence access control: a duplicate is deleted and added again, never updated in place, because access control is set only when an item is added, and a racing item makes `store` fail closed. Pool ids may carry the `.rekey-pending` suffix that 10.6.2 stages under.
  - The server asks the helper for the key the first time a session whose assumed pools include the sealed pool makes a call. I approve on the Mac.
  - The key is held in memory for the unlock window (`sealed.unlock_minutes`, default 60).
  - `ctxd pool lock <pool>` drops it at once.
- **Attach and detach.** The server attaches the file (`ATTACH DATABASE ... KEY ...`) only while the key is held, and routes queries for the pool's scopes to it. On lock or window expiry, it detaches.
- **Replication.** Events for sealed scopes are encrypted with the pool key (XChaCha20-Poly1305, with event id as associated data) before leaving the machine, and are served only to nodes in `pool_enrollments`. An enrolled node needs the key in its own Keychain, copied once with `ctxd pool enroll <pool> <node>` over the tailnet with my approval on both machines.
- **Backups and purge.** Backups copy the file as ciphertext before the normal `age` encryption. Purge (7.6.6) operates inside the sealed file when it is attached, and is queued until the next unlock otherwise.
- **Denied gets are still audited.** A get by bare ID or `skill:<name>` carries no scope, so it runs against the main database, where a sealed entry is absent. The sealed-entry lookup (10.6.3) tells a denied sealed target from a missing one.

#### 10.6.1 Key transfer to an enrolled node

10.6 already says an enrolled node's key is "copied once ... over the tailnet with my approval on both machines," but no authenticated mechanism existed: `SealedPoolStore.enroll` unconditionally threw "remote sealed key transfer is not implemented." This section designs that mechanism; it does not contradict 10.6, it fills in the "copied" step 10.6 already assumed. Built against the test key provider (W2 slices 2+); the real Keychain/Touch ID path is the owner's step (kickoff section 3 step 6).

**Every node has a long-lived, signed X25519 encryption keypair** (`node_encryption_keys`), separate from its Ed25519 event-signing identity (`node_keys`, M6). Generated lazily, once, the same way `FileEventKeyProvider` generates the Ed25519 identity: a PEM file beside `node.ed25519.pem`. The encryption public key is signed with the node's own Ed25519 private key (`sign(nodeId || encPublicKey)`), so a peer that already trusts this node's Ed25519 identity (via `peers.remote_public_key`, pinned at enrollment, M6) can verify the encryption key actually belongs to it, not to whoever answers on the wire. This is the "recipient's encryption key, bound to its already enrolled signing identity" the kickoff plan asks for, and it is symmetric: the source node signs and presents its own encryption key the same way, since the wrap step below is a Diffie-Hellman exchange, not one-sided.

**The transfer, over the existing sync channel** (two new POST endpoints on the existing peer-authenticated sync listener, `src/server/sync.ts`, never a new listener):

1. The recipient (the new node) calls `POST /v1/key-transfer/request` on the source (the node currently holding the key): `{pool, nodeId, encPublicKey, signature}`. The source verifies the signature against the recipient's already-pinned Ed25519 key and that the recipient is an un-revoked peer; it refuses otherwise. On success it creates a `sealed_key_transfers` row, status `pending`, with a short expiry (10 minutes).
2. **The owner's explicit approval, on the source node:** `ctxd pool approve-key-transfer <transferId>` is a human-only, local command; nothing above this line can move to `approved` without it. Approving computes the ECDH shared secret (`DH(source's X25519 private key, recipient's X25519 public key)`), derives a transfer key via HKDF, and wraps the pool's raw key with it (`encryptSealed`, the pool-event cipher, reused rather than reinvented, with the transfer id as associated data so a wrapped key can never be replayed against a different transfer).
3. **The confirmation code is derived from the same shared secret** (HKDF with a distinct context, truncated to 6 digits), not transmitted. Approving prints it on the source; the recipient's own completion step independently computes and prints the same digits from its side of the same ECDH exchange before it ever installs the key, so the owner compares the two screens, same intent as a Signal-style safety number, sized for a one-time two-device check rather than a standing identity comparison.
4. The recipient calls `POST /v1/key-transfer/fetch` with `transferId`. The source returns the wrapped key only when status is `approved` and `fetched_at` is still null, and marks `fetched_at` immediately in the same transaction: **the one-time-use rule that is this design's replay protection**: a captured or retried fetch request gets refused once consumed, a request replayed after its own expiry gets refused by the expiry check, and a request from a node that was since revoked gets refused by the revocation check, independent of either.
5. The recipient derives the same ECDH shared secret from its side, unwraps the key, confirms the code matches what the owner saw on the source, then calls its own `SealedKeyProvider.store(poolId, key)` (the helper's `store` action, key on stdin) and records `pool_enrollments` plus the `pool_enroll` acl event exactly as `ctxd pool seal` already does locally today.

**Refusal paths**, every one surfaced as a specific error rather than a generic failure: no approval yet (`fetch` before `approve`), wrong or already-used `transferId`, an expired pending request, a revoked or unknown requesting node (checked at request time, not just at approval), and a replayed fetch after the transfer is already consumed.

**Binding to the authenticated peer:** both endpoints act only for the node the peer token authenticates (`peers.remote_node_id`); a token with no pinned node identity gets 403. On `request`, the presented prekey's `nodeId` must be that node (401 otherwise), so a peer cannot replay another node's signed prekey; each peer may hold at most 5 unexpired pending transfers (429 beyond that), and expired pending rows are deleted when a new request arrives. On `fetch`, a caller that is not the transfer's `requester_node_id` gets the same 404 as an unknown id and consumes nothing, so no other peer can burn the one-time fetch. Implements PA-21; criteria PA-AC-14 (no pinned identity, 403), PA-AC-15 (another node's prekey, 401), PA-AC-16 (another peer's fetch, 404), PA-AC-17 (five pending, 429) and PA-AC-18 (expired rows deleted first).

**Revoking a node:** at minimum, no new keys. A revoked node's peer record fails the un-revoked check at request time, so it can never start or complete a new transfer. **Existing sealed pools are not re-keyed** on revocation: a pool key a since-revoked node already received stays valid for whatever that node already holds, since rotating a pool's key and redistributing it to every other enrolled node is a materially heavier operation (decrypt and re-encrypt the sealed file, re-wrap for every remaining node) that this slice does not build. A future `ctxd pool rekey <pool>` is the place for that, not assumed here.

**Flag:** `sealed_pools.key_transfer`, off by default, gating both the new endpoints and the CLI commands; `ctxd pool enroll` keeps refusing outright when it is off, same as today.

#### 10.6.2 Key rotation

Implements PA-20 and PA-AC-13. Builds the `ctxd pool rekey <pool>` that 10.6.1 above named and
deferred, for the case 10.6.1 deliberately does not cover: a key a since-revoked node already
holds. Flag `sealed_pools.rekey`, off by default (a risky operation ships switched off); the
command refuses outright when it is off.

**What it does.** Generates a fresh 32-byte key, re-encrypts the pool's own database file under it
(SQLCipher's `PRAGMA rekey`, through the same injected database provider that `open` uses, so
tests exercise the same lifecycle against an unencrypted test database), commits the new key, and
reports which *other* nodes were holding the old one.

**Step order is the design, because exactly one step cannot be undone:**

1. stage the new key under `<poolId>.rekey-pending`;
2. re-encrypt the file (**irreversible**);
3. promote the new key to `<poolId>` (the helper's `store`, which replaces the old item);
4. drop the staging copy.

A crash between 2 and 3 leaves a file on the new key while `<poolId>` still holds the old one, so
the pool will not unlock. The staging entry is the recovery path, and the error names it rather
than leaving the owner to guess; staging *before* step 2 is what makes that window recoverable at
all. A failure in step 2 itself removes the staging copy, since the old key is still correct.

**Other nodes lose access, by one event each.** Rotation does not re-wrap the new key for the
remaining enrolled nodes: that needs each one's prekey and the owner's approval per node, which is
exactly 10.6.1's transfer flow, and doing it silently here would hand out a pool key without the
confirmation step 10.6.1 exists to provide. Instead each other node gets a `pool_unenroll` acl
event (the inverse of `pool_enroll`, sharing its HLC guard target `pool_enrollment:<pool>:<node>`,
so an enroll and an unenroll for the same node converge on whichever carries the later HLC rather
than on arrival order). `servePull`'s own `pool_enrollments` check then stops serving that node
this pool's sealed events until it re-enrolls through 10.6.1. The store deliberately deletes no
rows itself: materialized access state only ever changes through an event (ADR 0002).

**Backups.** A backup taken before a rotation is ciphertext under the old key, and rotation does
not keep the old key, so such a backup is restorable only if the owner kept that key themselves.
The command says so on every run, and `ctxd pool rekey <pool>` without `--yes` only previews (the
nodes that would lose access, and this warning) and changes nothing.

#### 10.6.3 Sealed-entry lookup

Implements PA-AC-1 for sealed targets while keeping PA-AC-7 (#273). A `context_get` by bare entry ID or `skill:<name>` names no scope, so the MCP server cannot route it to a sealed file and the handler runs against the main database. Sealing removed the entry from there, so without this table a denied get of a sealed entry looks exactly like a get of a missing one and records nothing.

**Table.** The main database holds `sealed_entry_lookup` (schema version 31), local only, never replicated, and never written by an event:

| Column | Holds |
|---|---|
| `entry_id` | The entry's ULID |
| `pool_id` | The sealed pool holding it (already present in main through `pools` and `pool_grants`) |
| `state` | `active`, or `tombstoned` for a deleted or purged entry |
| `skill_hash` | For an active skill only: SHA-256 hex of the UTF-8 string `skill:<name>`, using the skill name exactly as stored (no case folding). Null otherwise |

Primary key `(entry_id, pool_id)`, an index on `pool_id`, and a partial index on `skill_hash`. No foreign keys, since a rebuild deletes and recreates pools around it. It holds no scope id, scope name, plaintext skill name, kind, title, summary or body.

**Maintenance.** The table is a projection of the sealed file, rebuilt for one pool in one main-database transaction whenever the file is open:

1. `SealedPoolStore.seal` builds it from the new sealed file after copying content and before erasing the main copy, so a failure leaves the content where it was.
2. Every authorized unlock rebuilds it. This is how a pool sealed before schema 31 gets its rows.
3. After every routed request (`withPool`: tool calls, sync pulls and applies, queued purge replay), it is rebuilt if the request wrote anything to the sealed handle since the last rebuild (SQLite `total_changes()`, not counting the routing and access metadata `withPool` copies in before each request), including when the request committed and then threw, and after an asynchronous request settles. A read-only request rebuilds nothing. A failed rebuild keeps the previous projection, does not fail the request, and is retried after the next request.

A purge keeps the entry's row as a tombstone, so a later denied get of a purged ID is still audited. A rename, deletion or deactivation of a skill clears its old hash at the next rebuild.

**Use in `context_get`.** When an explicitly named target misses in the database the handler ran against (a ULID or reference with no entry row, or a skill name with no readable active match), the handler reads the lookup in the main database and, for each pool it names that the main database still records as sealed (`pools.storage = 'sealed'`; rows for any other pool are ignored), checks whether the client can read at least one scope that pool grants, with the ordinary access evaluation (10.5) on the main database's snapshot and the session's assumed pools. For each pool it cannot read, it writes one rejection row to the main database: client, tool `context_get`, code `SCOPE_FORBIDDEN`, `scope_id` = `pool:<pool id>`, and null entry id and detail. Rows are deduplicated per pool per call. The response is the same empty result as for a missing target, so it does not reveal whether the target exists. A pool the client can read stays a silent miss: this adds no new routing and never unlocks a pool. The check opens no sealed file and asks the key provider for nothing. Discovery, related-entry placeholders, unknown IDs and a skill that resolves readably elsewhere record nothing, as before.

**What the table reveals.** It is plaintext metadata in the main database. Anyone who can read that file learns which entry IDs belong to which sealed pool, how many entries each pool holds, and whether each is active or tombstoned. The skill hash is deterministic and unsalted, so it confirms a guessed skill name and correlates the same name across pools and machines; it is not encryption and gives no anonymity for guessable names. It does not reveal any scope, title or content.

**Known gap.** A pool sealed before schema 31 has no lookup rows until its next authorized unlock, so until then a denied bare-ID or skill-name get of its entries records nothing, as before #273. There is no separate backfill command; one would be a new issue. A database rebuilt with `ctxd upgrade --from` starts with an empty table for the same reason and is filled the same way. An in-place event replay (`ctxd rebuild`, schema migrations) leaves the table alone: the sealed files are unchanged, and a row whose pool the replay does not restore as sealed is ignored by the check above. A pool with no remaining grants is unreadable to every client, so a get of its entries is recorded as denied.

### 10.7 Traversal rule

Implements [PRD-pools-access-v4](../prd/components/PRD-pools-access-v4.md) section 7.2. Every operation that moves from one entry to another re-evaluates `level` for the target's scope, under the session's persona:

- related entries in `context_get`;
- supersession chains and `superseded_by`;
- reference resolution;
- implements notices;
- relation lists in briefs and history.

When the result is `none`, or the target is in a sealed pool that is locked, the target is returned as `{ref, restricted: true}` with no kind, title, summary or status, and notices about it are not delivered.
