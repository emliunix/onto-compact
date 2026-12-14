# pipeline — model

> Execution model and lifecycle invariants owned by `src/pipeline/`.

## Cache-lifecycle routing and task taxonomy

`selectCompactionPlan` maps idle time, route continuity, and token pressure to `hot-burst`, `pre-ttl-idle`, `cold-wake`, or `context-overflow`, determining `cacheState ∈ {"warm", "cold"}`. Both states run the **exact same unified downstream pipeline** (monolithic `runHotPass2` is retired per `design/19`); the sole difference is an optional bounded warm-prefix `T2-Steer` call (`steering-t2`) ahead of Pass 0. `buildHotPrefixRequest` mirrors `requestHeader.config`, replays DSH tool-result prune-replacement stubs verbatim, and raises `HotPrefixIntegrityError` only on an in-place prefix mutation — a `pruned` node with no DSH replacement record (`replacementSourceSeqs`). Every LLM request maps exhaustively via `classifyLlmPurpose` to:

- **`T2` (prefix-reusing):** `steering-t2`, `pass3-hot` — defaults to `policy.provider`/`policy.model`.
- **`T3` (compact summarization):** `pass0-cold`, `pass2-episode`, `pass2-categories` — defaults to `policy.coldSummarizer`.
- **`T4` (compact structural reasoning):** `pass2-instinct`, `pass2-consolidate`, `pass2-recover`, `pass2-scope-reprompt` — defaults to `policy.coldSummarizer`, independently overridable via `policy.categoryModels`.

An abort-safe `AsyncSemaphore` bounds simultaneous calls by `policy.authorConcurrency`.

## Unified prefix-steered orchestration

0. **Optional `T2-Steer` (`steering-t2`):** runs only when `cacheState === "warm"`, `policy.steering !== "off"`, and `primaryLlm` is available. Appends a compact steering directive (plus a bounded step-seq index) onto the warm live prefix (`maxTokens: 4096`) requesting optional `CompactionKnobs`. Warm `T2-Steer` and all downstream `T3`/`T4` authoring use **serialized structured text** parsed into records. `parseSteeringKnobsResponse` parses the response text into `CompactionKnobs`, which `clampCompactionKnobs` then validates; Pass 0 and Pass 2 follow the same parse-after-response-text pattern. They do not use a dedicated schema-guarded output tool. LLM errors, aborts, or invalid JSON degrade cleanly to `steering.status = "fallback_neutral"` with `fallbackReason` (never failing compaction). Cold sessions or `steering: "off"` skip `T2-Steer` (`skipped_cold` / `disabled`, `0` `primaryLlm` calls).
1. **Pass 0 (ontology):** generates chronological episode definitions, reopen transitions, and session-specific `instinctGuidance`, conditioned on clamped `openEpisodeIds`, `candidateCloseIds`, and `nextMilestone`. Zero-card spans carrying `priorCheckpointText` short-circuit with zero LLM/JEV calls.
2. **Pass 1 (JEV scan):** classifies cards via `JevScanner` into kept/dropped sets, episode buckets, instinct candidates, and immutable verbatim `PinnedConstraint`s. Cards containing a steered `prioritySeq` receive technical-anchor protection and full Pass-2 tool-output budget. Every `candidateCloseId` still passes through independent JEV `closureVerification` when enabled.
3. **Pass 2 (unified synthesis, authority & belief revision, recovery, optional category authoring):**
   - Parallel episode summaries (feeding `existing.summary`, bounded `PRIOR ACTIVE WORKING FACTS` cap 30, `nextMilestone`, `activeArtifactPaths`, `extraNotesFocus`, and dynamic non-error tool output budgets; when both `workingFacts` and `extraNotes` are on, `WORKING FACTS` precedes `EXTRA NOTES` framed as an open-world overflow sensor) and chunked instinct distillation (provenance-bound `scope: "user"`, zero threshold-escalation coaching).
   - **Authority & Working-Fact gates (`design/18`):** `enforceUserScopeProvenance` downgrades forged `scope: "user"` instincts before consolidation/merge; calibrated bipartite `evaluateUserSpecConflicts` drops non-user candidates contradicting/tightening verified user specs (`p >= 0.75`); normalized `lintWorkingFactsProvenance` checks hard literals against card, span, and `priorCheckpointText` while surfacing bounded `workingFactsLintDrops` (cap 10); steered `retireFactIds` archive as `steered_retire`; two-stage blocked JEV `evaluateWorkingFactBeliefRevision` collapses cross-compaction drifted-subject contradictions (`confidence >= 0.70`, cap 24 pairs).
   - Consolidation, severity eviction, at most one bounded `pass2-recover` pass for uncovered high-value cards, optional category authoring, continuity guard, anchor backstop, cross-episode worktree dependencies, and closed-episode next-step filtering.
4. **Memory projection & Pass 3:** `serializeCheckpoint` enforces clamped `budgetProfile` Working-Fact caps, honors `keepValueFactIds` / cheap `demoteToPointerIds`, runs cost-aware `isCheapPointerDemotable` demotion and Landlord+MMR eviction. Pass 3 is skipped (`unified_steered` or `cold_mode`) because warm steering feeds directly into Pass 0–2.

## Telemetry and L0 literal ban

Authoring calls carry `AUTHORING_MAX_OUTPUT_TOKENS` (`64,000`), `steering-t2` caps at `1,500`, and Pass 3 caps at `800`. Every response logs to `funnel.llmOutputTelemetry` (`truncationRiskCount`), `CompactionDiagnosticReceipt` carries `cacheState`, `steering`, `probeActivity`, and JEV/cache telemetry out-of-band, and static L0 scanning prohibits session- or repository-specific literals anywhere in `src/`.
