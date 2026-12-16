# core — model

> Umbrella system model and evaluation vocabulary for `src/`; submodule internals live in `docs/modules/{projection,memory,jev,categories,pipeline}/model.md`.

`core` models a compacted DSH session as a stateless unified prefix-steered pipeline (`optional T2-Steer → Pass 0 → Pass 1 → Pass 2 → optional Pass 3`) operating over a three-track checkpoint ontology (`Episodes`, `Instincts`, opt-in `Working Facts`) rendered inside an always-on four-section macro-frame (`## Session Intent`, `## Standing Constraints`, `## Current State`, `## Next Steps`) at a `10,000`-token default content ceiling (`maxPinTokens = 300`, `maxTotalPinTokens = 1,000`, `Working Facts` `2,400` default / `3,000` steered) alongside grounded `### State Now`, `### Reference Anchors`, end-of-span Next-Steps pruning, opt-in `Extra Notes`, and opt-in experimental category lanes. Everything flows through `OntoCompactOrchestrator.compact(span, options)`.

## Layering DAG

`src/` enforces a strict acyclic import graph verified by `tests/test_layering.py`:

- `src/types.ts` (leaf data contracts, zero internal imports)
- `src/projection/` (`← types`) — DSH v4 log projection, token pricing, scope/literal/evidence lints (`docs/modules/projection/model.md`)
- `src/categories/` (`← types, projection`) — budget data table, additive predicates, candidate signals, five out-of-band ontologies, verification-only authoring (`docs/modules/categories/model.md`)
- `src/memory/` (`← types, projection, categories`) — three-track state, salience ranking, trim ladder, Markdown + slim-manifest serialization/parsing (`docs/modules/memory/model.md`)
- `src/jev/` (`← types, projection, categories`) — overlapping-window Stage 1A/1B scan, witness-in-state probes, deterministic fallback (`docs/modules/jev/model.md`)
- `src/pipeline/` (`← types, projection, categories, memory, jev`) — unified warm-prefix `T2-Steer` / cold routing, prompt builders, response parsers, diagnostics, replay (`docs/modules/pipeline/model.md`)
- `src/index.ts` — backward-compatible public facade consumed by `packages/dsh-plugin/`

## Checkpoint ontology and salience

- **Episodes (`EpisodeRecord`):** open/closed task workstreams with keyword-addressable `anchors` (deep paths outranking shallow parents, never bare seq numbers), lossless `seqRanges`, and size-aware closed decay (`isSmallClosedEpisode` preserves up to four lines; larger closed episodes decay to one factual decision line).
- **Instincts (`InstinctRecord`):** `trigger → reflex → why` with `scope ∈ {session, repo/env, user}`, `anchorSeq` (or `provisional`), `appliesWhile` (≤ 140 chars), `recheckWhen` (≤ 120 chars), verbatim `exactRefs` (≤ 3), `narrowedCount`, `evidenceSeqs` (≤ 4), and bounded out-of-band `supersededInstincts` audit (`≤ 12`).
- **Pinned constraints (`PinnedConstraint`):** immutable JEV-flagged hard constraints admitted strictly at `p ≥ 0.85` (`maxPinTokens = 300`, `maxTotalPinTokens = 1,000`). Safety/privacy vocabulary keeps a pin `global`; task-local or expired pins scope to `episode` and move out-of-band on closure/expiry. Items labeled `Verbatim` carry zero `...` or `...[truncated]...` substrings; budget-compressed items render explicitly with `[paraphrased; full text at seq N]`.
- **Working Facts & Experience Pointers (`WorkingFactRecord`, opt-in `policy.workingFacts`):** Track 3 declarative facts (`value | pointer`) with episode producer/consumer edges, monotonic `seq` recency (`lastConfirmedSeq`/`sourceSeq`), explicit `supersedesId`, cluster-first JEV belief revision (`design/25` contrastive defeat clauses and paired `CONFLICT` markers), three-class archive separation (`epistemicTombstones`, reopen-grace `archivedWorkingFacts`, `capacityEvictedWorkingFacts`), normalized `sourceSeq` provenance linting, cost-aware `isCheapPointerDemotable` trim demotion (`yieldRank 25`), `2,400` default / `3,000` steered ceiling, and Landlord+MMR eviction (`yieldRank 35`).
- **Unified salience & JEV conditioning:** growing tracks rank by structural liveness (`global`/`open` > `closed`/expired) → open-episode centrality → sole-carrier uniqueness → re-derivation/impact tier → monotonic `seq` recency. `scope: "user"` authority is provenance-bound (`enforceUserScopeProvenance`) and protected by calibrated bipartite conflict gating (`evaluateUserSpecConflicts`). Pin scoping executes before `maxTotalPinTokens` eviction; raw cross-window JEV probabilities never serve as a global priority key. Every JEV probe carries its deciding witness in `state`.

## Evaluation vocabulary (corpus, stimulus, fixture)

- **Corpus:** the measuring instrument (probes, `submit_decision` schema, locks under `eval/l2/corpus/`); `tests/test_spine_integrity.py` fails if checkpoint stimulus files appear inside a corpus directory.
- **Stimulus:** a measured artifact (a compacted checkpoint body or ablated variant) stored under `worklog/evidence/`, never inside a corpus.
- **Fixture:** a recorded session manifest or synthetic test input (`eval/heldout/fixtures/`, `tests/data/`, `tests/categories/fixtures.ts`).

## Output budget, cache lifecycle, and telemetry

Authoring calls in Pass 0 and Pass 2 use `AUTHORING_MAX_OUTPUT_TOKENS` (`64,000`); warm-prefix `T2-Steer` caps at `1,500` (`reasoningEffort: "low"`); Pass 3 caps at `800`. `selectCompactionPlan` routes `hot-burst`, `pre-ttl-idle`, `cold-wake`, and `context-overflow` to `cacheState ∈ {"warm", "cold"}`: both execute the same unified downstream pipeline (monolithic `runHotPass2` is retired), with warm sessions issuing one optional `steering-t2` call (`HotPrefixIntegrityError` on live-prefix mutation) and cold/`steering: "off"` sessions skipping directly with neutral knobs (`zcode/GLM-5.4` + `zcode/GLM-5.3-Flash` defaults; `categoryModels` overrides `T2`/`T3`/`T4` independently under `authorConcurrency`). Every response meters into `CompactionDiagnosticReceipt.funnel.llmOutputTelemetry` (`truncationRiskCount`), and zero diagnostic bytes enter `<compacted-summary>`.
