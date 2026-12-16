# core — verification

| Property | Check (pytest node id) | Limit | Mutation specimen |
|---|---|---|---|
| P-core-01 | `tests/test_memory_gates.py::test_checkpoint_roundtrip_and_trim_gates` | `tests/memory/checkpoint-roundtrip-and-trim.test.ts` + `tests/memory/instinct-lifecycle.test.ts`; out-of-band artifact round-trip | drop `(Applies while: …)` from `serializeCheckpoint` |
| P-core-02 | `tests/test_memory_gates.py::test_checkpoint_roundtrip_and_trim_gates` | corrupt JSON, unusable out-of-band manifest, legacy v1/v2, manifest-less inputs | rethrow on `JSON.parse` failure in `parseCheckpoint` |
| P-core-03 | `tests/test_memory_gates.py::test_instinct_lifecycle_gates` | `tests/memory/instinct-lifecycle.test.ts`; audit capped at 12 out-of-band entries | remove `isResurrectionOfSuperseded` from merge |
| P-core-04 | `tests/test_memory_gates.py::test_instinct_lifecycle_gates` | single narrowing step + stale-premise clearance | ignore `refinedAppliesWhile` on `narrowed` |
| P-core-05 | `tests/test_memory_gates.py::test_instinct_lifecycle_gates` | single-fact and path+version premises | return `applicable: true` unconditionally |
| P-core-06 | `tests/test_memory_gates.py::test_instinct_lifecycle_gates` | seven-item cap-3 and open-episode gate fixtures | evict by array index instead of severity |
| P-core-07 | `tests/test_memory_gates.py::test_instinct_lifecycle_gates` | exact, sloppy, and reflex-incompatible partitions | skip partition and reflex-compatibility checks |
| P-core-08 | `tests/test_memory_gates.py::test_instinct_lifecycle_gates` | five-pin vocabulary/expiry fixture; demoted pins stay out-of-band | treat every pin as `global` |
| P-core-09 | `tests/test_pipeline_gates.py::test_multi_compaction_pipeline_gates` | `tests/pipeline/multi-compaction-pipeline.test.ts`; four synthetic surfaces | extract hints from bounded preview instead of full payload |
| P-core-10 | `tests/test_pipeline_gates.py::test_multi_compaction_pipeline_gates` | stub LLM, mock JEV | use episode formatting mode during instinct distillation |
| P-core-11 | `tests/test_pipeline_gates.py::test_multi_compaction_pipeline_gates` | verbatim ref check against anchored card | return `refs` unverified from `verifyExactRefs` |
| P-core-12 | `tests/test_pipeline_gates.py::test_multi_compaction_pipeline_gates` | pinned-card and at-cap recovery fixtures | remove the Cold-path recovery call |
| P-core-13 | `tests/test_pipeline_gates.py::test_multi_compaction_pipeline_gates` | `/tmp` and `/var/tmp` ephemeral worktree roots | let the dependent own a tied root |
| P-core-14 | `tests/test_pipeline_gates.py::test_multi_compaction_pipeline_gates` | scoped next-step objects and plain strings | pass closed-episode next-step objects through |
| P-core-15 | `tests/test_pipeline_gates.py::test_multi_compaction_pipeline_gates` | mock backend inspects supersession state | omit `appliesWhile` from supersession state |
| P-core-16 | `tests/test_pipeline_gates.py::test_diagnostic_receipts_gates` | `tests/pipeline/diagnostic-receipts.test.ts`; schema v1 receipt | write receipt fields into `<compacted-summary>` |
| P-core-17 | `tests/test_pipeline_gates.py::test_diagnostic_receipts_gates` | static scan over all `src/**/*.ts` | add a banned repository literal under `src/` |
| P-core-18 | `tests/test_jev_gates.py::test_jev_scan_and_fallback_gates` | `tests/jev/jev-scan-and-fallback.test.ts`; injected 429 fallback | rethrow 429 from `runJevCardScan` when not `failClosed` |
| P-core-19 | `tests/test_memory_gates.py::test_instinct_lifecycle_gates` | 3,000-token pressure fixture | clear `exactRefs` before trimming next steps |
| P-core-20 | `tests/test_pipeline_gates.py::test_orchestrator_hot_cold_routing_gates` | `tests/pipeline/unified-steering-and-routing.test.ts`; warm `T2-Steer` clamping, `fallback_neutral` degradation, and cold `skipped_cold` | invoke `steering-t2` in cold mode or fail compaction when `T2-Steer` throws |
| P-core-21 | `tests/test_memory_gates.py::test_checkpoint_roundtrip_and_trim_gates` | `tests/memory/checkpoint-roundtrip-and-trim.test.ts`; dense trim fixture | trim closed narrative after boilerplate or open narrative |
| P-core-22 | `tests/test_memory_gates.py::test_checkpoint_roundtrip_and_trim_gates` | scope-keyed consolidation and non-colliding id fixtures | merge on surface similarity ignoring conflicting scope keys |
| P-core-23 | `tests/test_memory_gates.py::test_checkpoint_roundtrip_and_trim_gates` | `tests/memory/checkpoint-roundtrip-and-trim.test.ts` + `tests/pipeline/unified-steering-and-routing.test.ts` | collapse all closed episodes to one line regardless of size |
| P-core-24 | `tests/test_jev_gates.py::test_jev_scan_and_fallback_gates` | partial window failure, dead backend, zero-card scan, inflation packing | rethrow window errors or mark `usedFallback: true` on zero cards |
| P-core-25 | `tests/test_memory_gates.py::test_checkpoint_roundtrip_and_trim_gates` | parent/child anchor order, merge literal preservation, sole-carrier eviction | slice anchors in input order or drop loser literals on merge |
| P-core-26 | `tests/test_pipeline_gates.py::test_orchestrator_hot_cold_routing_gates` | `tests/pipeline/unified-steering-and-routing.test.ts`; malformed-JSON and error `T2-Steer` fallback fixtures | omit `steering.fallbackReason` on `fallback_neutral` |
| P-core-27 | `tests/test_pipeline_gates.py::test_multi_compaction_pipeline_gates` | degraded-scan mass-closure vs healthy-scan closure fixtures | force tail episodes open on a healthy scan |
| P-core-28 | `tests/test_pipeline_gates.py::test_multi_compaction_pipeline_gates` | cap-truncated Pass 2 and JSON repair unit shapes | drop truncation salvage and fail wholesale |
| P-core-29 | `tests/test_pipeline_gates.py::test_multi_compaction_pipeline_gates` | recurring deep-path backfill, one-off rejection, idempotence | remove anchor backstop or accept single-card mentions |
| P-core-30 | `tests/test_pipeline_gates.py::test_orchestrator_hot_cold_routing_gates` | `tests/pipeline/unified-steering-and-routing.test.ts`; 64k/1500/800 caps and replay defaults | lower authoring cap below 64k or change replay default pair |
| P-core-31 | `tests/test_core_gates.py::test_l2_eval_gates` | `eval/l2/tests/runner.test.ts` + receipt telemetry | count truncation as behavioral failure or omit `truncationRiskCount` |
| P-core-32 | `tests/test_memory_gates.py::test_anti_dogma_and_scope_gates` | `tests/memory/anti-dogma-and-scope.test.ts`; extraction-only scope lint | invent a scope token or fire reprompt without its flag |
| P-core-33 | `tests/test_memory_gates.py::test_anti_dogma_and_scope_gates` | recurring UUID/path literal augmentation and noise rejection | attach literals absent from the rule's own evidence cards |
| P-core-34 | `tests/test_memory_gates.py::test_anti_dogma_and_scope_gates` | evidenced vs unevidenced `~/` expansion and dedup | expand `~/` from process `$HOME` |
| P-core-35 | `tests/test_memory_gates.py::test_anti_dogma_and_scope_gates` | both merge orientations + release consequence round-trip | drop secondary premise/release inheritance |
| P-core-36 | `tests/test_memory_gates.py::test_anchor_and_uuid_hygiene_gates` | `tests/memory/anchor-and-uuid-hygiene.test.ts`; UUID expansion vs short SHAs | expand standalone short SHAs or dedupe away full UUIDs |
| P-core-37 | `tests/test_memory_gates.py::test_anchor_and_uuid_hygiene_gates` | authoring contract clause + premise/release machinery | omit premise/release requirement for environment-dependent rules |
| P-core-38 | `tests/test_memory_gates.py::test_journal_manifest_gates` | `tests/memory/journal-manifest.test.ts`; manifest-free text and content-only cap | re-embed manifest block in `renderedText` |
| P-core-39 | `tests/test_memory_gates.py::test_journal_manifest_gates` | out-of-band preference, legacy fallbacks, `manifestSource`, projector pickup | let embedded manifest override journal record |
| P-core-40 | `tests/test_categories_gates.py::test_flags_off_neutrality_gates` | `tests/categories/flags-off-neutrality.test.ts`; 10-row budget table, overrides, rescaling | hardcode category ceilings or enable enforcement by default |
| P-core-41 | `tests/test_categories_gates.py::test_flags_off_neutrality_gates` | byte-for-byte parity vs `tests/data/ws-c0-neutrality-golden.json` | emit lane headings or `categoryPredicates` with flags off |
| P-core-42 | `tests/test_categories_gates.py::test_flags_off_neutrality_gates` | trim ladder order and per-lane render/parse isolation | place a provisional lane ahead of closed narrative |
| P-core-44 | `tests/test_categories_gates.py::test_flags_off_neutrality_gates` | additive predicate registry, reserved prefix guard, deterministic fallback | wire a category predicate without its lane flag |
| P-core-46 | `tests/test_categories_gates.py::test_category_lanes_gates` | `tests/categories/category-lanes.test.ts`; evidence-or-nothing drop diagnostics | accept category records missing cited load-bearing fields |
| P-core-47 | `tests/test_categories_gates.py::test_category_lanes_gates` | five out-of-band ontology lifecycles | gate scars on recurrence or retain resolved loops in budget |
| P-core-48 | `tests/test_categories_gates.py::test_category_lanes_gates` | three dead-end forms over shared tuples with dual token costs | pre-select one dead-end form or drop promoted cost |
| P-core-49 | `tests/test_categories_gates.py::test_category_lanes_gates` | default-off zero-call check, render order, static audit-word scan | run category authoring at default policy or name audit words in prompts |
| P-core-50 | `tests/test_projection_gates.py::test_instinct_evidence_lint_gates` | `tests/projection/instinct-evidence-lint.test.ts`; anchor re-anchoring and out-of-span safety | fabricate a re-anchor seq or mutate an out-of-span anchor |
| P-core-51 | `tests/test_projection_gates.py::test_instinct_evidence_lint_gates` | causal `why` extraction support, verbatim replacement, clean drop | let placeholder causal prose reach serialized output |
| P-core-52 | `tests/test_core_gates.py::test_task_taxonomy_and_cost_gates` | `tests/pipeline/unified-steering-and-routing.test.ts` + `tests/jev/jev-scan-and-fallback.test.ts` | misroute `T3` to `reasoning`, exceed `authorConcurrency`, or drop `JudgeUsage` |
| P-core-53 | `tests/test_jev_gates.py::test_jev_conditioning_and_probes_gates` | `tests/jev/jev-conditioning-and-probes.test.ts`; inverted-range binding, Rule J1/J2/J3, Cold Pass 2 budgets | stop at `endSeq` on inverted spans, sort pins by raw JEV `p`, or hard-clamp Pass 2 outputs at 180 tok |
| P-core-54 | `tests/test_memory_gates.py::test_working_facts_gates` | `tests/memory/working-facts.test.ts`; Track 3 round-trip, lifecycle, provenance lint, trim, neutrality | drop Working Facts on producer closure with open consumer or pass hallucinated constants |
| P-core-55 | `tests/test_memory_gates.py::test_checkpoint_roundtrip_and_trim_gates` | `tests/memory/checkpoint-roundtrip-and-trim.test.ts`, `tests/memory/working-facts.test.ts`, `tests/jev/jev-scan-and-fallback.test.ts`; macro-frame, `State Now`, Next-Steps pruning, pin honesty, `10k` cap | omit a macro-frame section, keep completed Next Steps, admit `0.62` pins, or truncate `Verbatim` with `...` |
