# ADR 0005: Hybrid search embeds the query with a locally cached model

- **Status:** Proposed. The owner chose option A on [issue 283](https://github.com/kennylhilljr/ctxd/issues/283); the Decision section awaits the owner's text (Gate 2).
- **Date:** 2026-12-22
- **Layer:** decision record, attached to the HLD ([Spec v12](../spec/SPEC-v12.md) section 11, [LLD: Briefs and search](../lld/LLD-briefs-search-v2.md) 11.2 and 11.2.1)
- **Amends, once accepted:** [ADR 0004](0004-embeddings-replicate.md)'s "Serving hybrid search needs only `sqlite-vec` loaded and whatever vectors have already arrived," for the query vector only. Who computes entry vectors, how they replicate, and FTS5 indexing stay as ADR 0004 and [ADR 0002](0002-event-log-sync.md) decided.

ADRs are numbered once and never versioned. A changed decision is a new ADR that supersedes the old one; the old one only gets its Status line updated.

## Context
> **C** · `architect` drafts options, the owner decides

ADR 0004 lets a node with `semantic_search.compute` off serve hybrid search over vectors other nodes computed, and says that needs only `sqlite-vec` and the synced vectors. That leaves out a step. Hybrid search ranks entries by the distance between the query's vector and each entry's vector ([LLD: Briefs and search](../lld/LLD-briefs-search-v2.md) 11.2), and the two are comparable only when the same model produced both. So the node serving the search must also produce a vector for every query, with the model that computed the stored vectors.

The code follows the LLD: `hybridRelevance` in `src/search/fts.ts` embeds the query only when the pinned model is cached locally, and otherwise returns plain full-text results without loading anything (RP-17's degradation, never an error). Since [issue 227](https://github.com/kennylhilljr/ctxd/issues/227), synced vectors materialize on a node that never computes them, so a compute-off node with a cached model serves hybrid search over them. A node with no model cannot.

[Replication v9](../prd/components/PRD-replication-v9.md) RP-AC-6 asked for hybrid search on a node with compute off and no embedding model, so the test plan marked it Diverges. Requirements involved: FR-20 (embeddings replicate), RP-16, RP-17 and RP-AC-6 ([Replication v10](../prd/components/PRD-replication-v10.md)), and the hub's role in Replication section 2 and RQ-3.

Timeline on issue 283: the analysis asked which option should define RP-AC-6 (2026-12-21); ops recommended option A, and the owner confirmed option A, with the reason that it keeps one model binding across node roles.

## Options
> **A** · written by `architect`

**A. A cached local model embeds queries (chosen on issue 283).** `semantic_search.compute` controls only entry vectors. Any node that serves hybrid search keeps the pinned model cached and embeds each query locally; without it, search is full text.
- For: matches the code and the LLD today, so no runtime change; no new tool parameter, network call or trust path; one model binding per node, checked locally against the stored vectors' `model_id`.
- Against: a node that serves hybrid search must hold the model files and spend CPU on each query. Embedding one short query is far cheaper than embedding every entry on write, but a hub that should never run the model serves full text only.

**B. The requesting client supplies the query vector.** The search tool accepts a vector with its `model_id` and dimension, and the server compares it with stored vectors.
- For: the serving node needs no model.
- Against: every client needs the model instead, which moves the cost to more machines; adds a parameter to the tool surface (NFR-4 footprint); the server must trust the client's claim that the vector came from that model, or reject a mismatch it cannot detect.

**C. A computing peer embeds the query.** The serving node sends the query text to a node with the model and uses the vector it returns.
- For: the serving node needs no model, and clients stay unchanged.
- Against: a new peer route carrying query text, which may come from sealed or `local` scopes, so it needs its own access and replication policy; search depends on that peer being reachable, which breaks offline work (RP-1) unless it falls back to full text anyway; adds latency to every search.

## Decision
> **H** · the owner writes it · Gate 2

Pending. **Draft, awaiting the owner's approval:** ops wrote the paragraph below at the owner's request. It is not the decision until the owner approves it.

Option A. To serve hybrid search, a node needs the embedding model cached locally, because it embeds each query itself. On a node without the cached model, search falls back to full text. We chose it because it keeps one model binding across node roles, matches how the code already works, and adds no tool parameter, peer route or trust path. Options B and C remain open as a separate decision.

## Consequences
> **A** · written by `architect`

Under option A:

- No runtime change. Hybrid search, the full-text fallback and the vector replication from issue 227 keep working as they do now.
- RP-17 and RP-AC-6 in [Replication v10](../prd/components/PRD-replication-v10.md) state the cached-model requirement, and RP-AC-6 can be verified as written; [Test plan v57](../test/test-plan-v57.md) marks it Covered.
- The hub serves hybrid search only if the owner caches the model there; otherwise it serves full text. The owner-written passages in Replication sections 2 and 3, and RQ-3, still describe model-free serving; Replication v10 lists them as RQ-4.
- On acceptance: set this ADR's Status to Accepted, set ADR 0004's Status to "Accepted; amended by ADR 0005", and align the wording of the `semantic_search.compute` row in the next [Feature flags](../prd/components/PRD-feature-flags-v4.md) PRD version and of LLD: Briefs and search 11.2.1 ("can still serve hybrid search over vectors that arrived through sync") with this ADR.
- Options B or C can still be added later as a separate decision if model-free hybrid serving becomes worth a tool parameter or a peer route. Neither is ruled out by option A.
