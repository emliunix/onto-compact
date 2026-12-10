# core — contract

> The package's stable exports and the rules callers rely on.

`core` is the TypeScript engine behind `onto-compact` (`src/*.ts`, re-exported from `src/index.ts`). Every export is pure over its inputs except the two file side effects named below. Nothing in `src/` names a session, host, repository, or person: the L0 literal ban (`tests/diagnostics.test.ts`) fails the build on any such literal, so every rule below is content-agnostic by construction.

## Public surface

| Module | Exports | Callers rely on |
|---|---|---|
| `tokens` | `estimateTextTokens`, `estimateMessage`, `estimateFramedSummaryTokens`, `trimAtBoundary`, `boundHeadTail`, `boundHeadTailWithRules` | `estimate*` matches `dsh-token-meter`'s fixed-density estimator so replay counts price like DSH does; `boundHeadTailWithRules` keeps rule-bearing lines when a long payload must be cut. |
| `projector` | `loadDshSessionFile`, `parseDshJsonl`, `projectSessionSpan`, `projectLiveSurface`, `buildTurnOutline`, `formatTurnOutline`, `serializeStepCardForJev`, `extractCardConstraintHints`, `CONSTRAINT_CUE_RE`, `isSurfaceOpEvent`, `isReplaceOp` | Step cards exclude raw reasoning; every truncated surface in `serializeStepCardForJev` carries a `[rules: …]` hint lifted from the full payload; the newest `plugin:onto-compact/manifest` journal record becomes `priorCheckpointManifest`. A surface op is either the string `append`/`replace` or the object form DSH records (`{ op: "replace", startSeq, endSeq }`); a replace occupies the replaced span's position, not the log tail. `projectSessionSpan({ shadowedSeqs })` is the live-side span (that positional set); bench callers that omit it keep the numeric `startSeq..endSeq` behaviour. `applyPrunes: true` folds tool-result prune stubs the way DSH's surface does. |
| `jev-scanner` | `JevScanner` (`scanCards`, `evaluateInstinctSupersession`), `buildOverlappingWindows`, `runDeterministicFallbackScan`, `extractPinText`, `isPassiveNotificationBanner`, `computeChooseDistributionMetrics`, `sanitizeEpisodeMenu` | Batches never exceed 128 questions / 32k state tokens; instinct flags override noise drops; `failClosed: true` throws immediately on missing backend or any Stage 1A/1B/supersession error instead of degrading; provider-reported `JudgeUsage` accumulates into `JevScanStats.usage`. |
| `checkpoint` | `parseCheckpoint`, `serializeCheckpoint`, `buildSlimManifest`, `buildManifestArtifact`, `buildManifestJournalRecord`, `readManifestArtifact`, `mergeEpisodes`, `mergeAndEnforceInstinctCap`, `mergeInstinctPair`, `instinctSeverityScore`, `reflexesCompatible`, `scopePinnedConstraints`, `isPinRendered`, `isGlobalSafetyPinText`, `extractPinExpiry`, `evaluateInstinctApplicability`, `extractPremiseIdentifiers`, `extractScopeKeys`, `scopeKeyRelation`, `deduplicateBullets`, `decayClosedSummary`, `shortenDigestTokens`, `assertShrinkInvariant`, `ShrinkInvariantError` | `serializeCheckpoint → parseCheckpoint(text, { manifest })` is lossless for every `InstinctRecord` field except refs that merely repeat the rule text; parsing never throws; the text carries no manifest block and never exceeds `maxCheckpointTokens` — reader-facing content only, audit metadata out-of-band. The trim ladder, consolidation scope-keying, and decay rules are stated once in `model.md` (Budget allocation / Instinct lifecycle) and P-core-21/22/23. |
| `orchestrator` | `OntoCompactOrchestrator` (`compact`), `classifyLlmPurpose`, `resolveCategoryModelRoute`, `selectCompactionPlan`, `buildHotPrefixRequest`, `HotPrefixIntegrityError`, `countBlockedPinMutations`, `verifyExactRefs`, `parseScopedNextSteps`, `detectCrossEpisodePathDependencies`, `isSmallClosedEpisode`, `DEFAULT_POLICY` | Cold mode never calls the primary model; Hot mode reuses the unpruned live prefix byte-for-byte; `classifyLlmPurpose` maps every `LlmGenerateRequest["purpose"]` exhaustively to `T2`/`T3`/`T4`, and `categoryModels` routes each tier independently while defaulting omitted tiers to `provider`/`model` (`T2`) or `coldSummarizer` (`T3`/`T4`); `authorConcurrency` bounds simultaneous cold authoring requests with abort-safe queueing; Hot Pass 2 aborts after `hotPass2TimeoutMs` and falls back to Cold with reason `timeout`; every authoring call carries the full 64k output cap (the additive Pass 3 delta alone keeps its 800-token cap); every diagnostic lives in the JSONL receipt, never in `<compacted-summary>`. |
| `diagnostics` | `buildDiagnosticReceipt`, `appendDiagnosticReceiptJsonl`, `validateDiagnosticReceipt`, `computePrefixDigest`, `computeCacheHitRatio`, `computeQuantiles`, `computeThresholdBands` | The receipt is the only place lifecycle / consolidation / pin-scoping telemetry appears; `funnel.llmOutputTelemetry` meters every authoring response and `truncationRiskCount` makes a cap-hit instrument evidence. |
| `llm-client` | `OpenAICompatibleLlmClient` | Translates `LlmGenerateRequest` to `/v1/chat/completions`; surfaces `cached_tokens` and `finish_reason` when the provider reports them; an omitted `maxTokens` defaults to the 64k authoring cap. |
| `env` | `createConfiguredJevBackend`, `loadJevEnv`, `resolveDocVerifyEnvPath` | Reads `.env.doc-verify` only; never logs or returns a secret value. |
| `replay` | `runOfflineReplay`, `scoreAgainstRubric`, `scoreAgainstRubricWithJev`, `compute24hProjection`, `runFreestyleSessionCritique`, `createDeterministicMockLlm`, CLI `dist/replay.js` | The CLI mirrors the session's own `requestHeader.config` by default and records the effort it actually sent. Defaults are the measured zcode pair (`zcode/GLM-5.4` primary, `zcode/GLM-5.3-Flash` cold) with a 64k hot `maxTokens` floor; the gemini pair is an explicit opt-in override. `--dump-checkpoints` writes each checkpoint beside its sibling `<checkpoint>.manifest.json`. |
| `category-budget` | `CATEGORY_BUDGET_TABLE`, `CATEGORY_SECTIONS`, `CONTENT_CAP_TOKENS`, `resolveCategoryBudget`, `categoryCeiling`, `categoryYieldOrder`, `categorySectionSpec`, `enabledCategorySections`, `isCategorySectionEnabled` | The design/05 v2 distribution is data: one row per category with its token ceiling, evidence grade, residency and yield position; overrides are parameters, an unknown id or non-finite ceiling throws, a cap other than 6,000 rescales the defaults; every experiment lane is off unless its flag is on. |
| `trim-hierarchy` | `TRIM_HIERARCHY`, `resolveTrimHierarchy`, `trimHierarchySlots` | The yield order is data: closed-episode narrative yields first, provisional lane rows sit after it and before every ablation-backed row, the hard clamp last; a lane row resolves only while its flag is on. |
| `category-predicates` | `registerCategoryPredicate`, `unregisterCategoryPredicate`, `listCategoryPredicates`, `enabledCategoryPredicates`, `resetCategoryPredicates`, `buildCategoryPredicateQuestion`, `RESERVED_QUESTION_ID_PREFIXES` | A category predicate registers additively and reaches the wire only while its lane flag is on — registration alone changes nothing; a prefix shadowing a resident question or a duplicate id throws. |
| `category-signals` | `cardBlob`, `ownerText`, `extractToolErrorCandidates`, `extractOwnerCorrectionCandidates`, `extractVersionReadings`, `extractServiceReadings`, `extractVerificationHandles`, `extractAwaitingCandidates`, `extractIntentRestatementCandidates`, `extractLexiconIntroductions`, `detectVocabularyDivergence`, `buildResolutionEvidence` | Pure deterministic extraction over step cards, each candidate carrying its evidence seq; an empty extraction returns empty rather than guessing, and nothing here sends a prompt. |
| `category-detection` | `CATEGORY_PREDICATE_DEFINITIONS`, `registerCategoryPredicates`, `categoryPredicateIdsFor`, `cardHasOwnerText` | One typed predicate set per design/04 lane; evidence questions are `verify`, closed sets are `choose` as typed per-candidate judgments, never a free-form scan. |
| `category-ontology` | `CategoryOntology`, `IntentFrame`, `ScarTuple`, `OpenLoop`, `EnvFact`, `LexiconEntry`, `applyIntentRestatement`, `mergeScars`, `mergeOpenLoops`, `detectLoopResolutions`, `mergeEnvFacts`, `mergeLexicon`, `auditHandleRiding`, `measureScarCarryingCost`, `renderIntentLines`, `renderScarLines`, `renderOpenLoopLines`, `renderEnvFactLines`, `renderLexiconLines` | The five ontologies ride the out-of-band manifest, never the checkpoint text; their semantics are stated once in `model.md` (Category ontologies) and P-core-47/48. |
| `category-authoring` | `DeadEndForm`, `DEAD_END_FORMS`, `buildCategoryEvidenceContext`, `buildCategoryEvidencePool`, `buildCategoryAuthoringPrompt`, `parseCategoryAuthoringResponse`, `assembleCategoryOntology`, `buildCategoryLaneContent`, `measureLaneTokens` | Pass 2 category authoring is verification-only and evidence-or-nothing: shape guidance over the deterministic pool, never the audit vocabulary; unverified records drop into the receipt; the dead-end form is a policy parameter — all three ship, none pre-selected. |

## Category scaffolding — what is parameterized and what is off

The checkpoint budget table, the trim order, the experiment lanes, and category predicates are
parameters the pipeline takes. With every flag at its default the pipeline's output, its parse
result, and its JEV wire are byte-identical to the pipeline without this scaffolding.

- **Budget.** `policy.categoryBudget` carries overrides into `serializeCheckpoint`;
  `policy.enforceCategoryCeilings` (off) makes an over-ceiling row fire its own trim row.
- **Lanes.** `policy.categorySections` carries the per-lane flags; an enabled lane renders under its
  heading and parses back losslessly, a disabled lane is never trimmed, rendered, parsed, or carried.
- **Predicates.** A registered predicate adds one Stage 1B question per card and one
  `categoryPredicates` key per classification, only while its lane flag is on.
- **Measurement.** `policy.measureCategorySpend` (off) attaches per-category spend to each
  checkpoint; measurement never changes the rendered text.

## Category authoring — what Pass 2 adds when a lane is flagged on

- **One bounded authoring call per compaction**, on the cold-summarizer model at low effort,
  and only when at least one lane flag is on AND its evidence pool is non-empty; a failed call
  leaves the lanes empty and says so in the receipt without degrading the resident checkpoint.
- **Drops are evidence.** Rejected records land in `receipt.categoryAuthoring.dropped` with lane
  and reason; `accepted`, `evidenceCandidates`, `loopTransitions`, `intentRestatements` meter the fold.
- **Scar promotion.** The two lane forms append scar instincts AFTER the severity cap, so an
  unvalidated lane never displaces an ablation-backed row; the trim ladder evicts them first.
- **Ontology continuity.** `priorManifest.categoryOntology` seeds each fold, so intent
  supersession and loop resolution accumulate across compactions; the intent frame renders atop
  the checkpoint, every other lane after the episode track.

## Manifest seam — what is bench-side and what is live-side

The checkpoint text is reader-facing content only; the round-trip metadata leaves as
`CompactedCheckpoint.manifestArtifact` (`{ schemaVersion: 2, manifest }`).

- **Bench-side (implemented here).** `serializeCheckpoint` emits no manifest block;
  `buildManifestArtifact` / `buildManifestJournalRecord` shape the payload;
  `readManifestArtifact` normalizes an artifact, a bare slim manifest, a journal record, or
  the JSON text of any of them; `parseCheckpoint(text, { manifest })` prefers that payload
  and reports `manifestSource`; `projectSessionSpan` / `projectLiveSurface` lift the newest
  `plugin:onto-compact/manifest` event into `priorCheckpointManifest`; `runOfflineReplay`
  writes the sibling `.manifest.json` and mounts checkpoint text only.
- **Live-side (the plugin adapter, `packages/dsh-plugin/` — `docs/modules/dsh-plugin/contract.md`).**
  At commit the plugin calls
  `appendPluginRecord(session, buildManifestJournalRecord(artifact).type, …data)` — type
  `plugin:onto-compact/manifest` — in this fixed sequence: the public operation's wrapper
  (`compactIfNeeded` / `compactNow` / `compactRegion`) awaits `super()` unchanged; only on a
  non-null `CompactionResult` does it read the artifact stashed under `result.compactionId`
  and append the record **exactly once per `compactionId`**, after `compaction/end` and the
  replacement `user/message` are already in the log. A `null` result or a rejection appends
  nothing. The record never carries a `surfaceOp`. The next compaction reads it back through
  `projectLiveSurface(...).priorCheckpointManifest` → `span.priorCheckpointManifest`.
  Plugin records carry no `surfaceOp`, never project into model-visible messages, and stay
  lossless and seq-addressable in the `session.v4` journal.
- **Fallback.** A plugin-absent or pre-amendment session still parses: an embedded
  `onto-compact-manifest` block (v2 slim or v1 full) is read, and manifest-less text wraps as
  one legacy episode.

## Side effects

- `appendDiagnosticReceiptJsonl` / `OntoCompactOrchestrator({ diagnosticsJsonlPath })` append one JSON line per compaction to the given path. That is the only write.
- `loadDshSessionFile` shells out to `zstd -dc` for `.zstd`/`.zst` logs.

## Compatibility rules

- A v2 manifest written before M2 (no `appliesWhile`, `recheckWhen`, pin `scope`, `supersededInstincts`) parses unchanged; absent pin scope means `global`.
- A v1 full manifest parses unchanged; a manifest-less `dsh-compaction-basic` summary becomes one open `legacy-prior-summary` episode with no instincts.
- An embedded `onto-compact-manifest` block still parses as a legacy / foreign checkpoint; a usable out-of-band manifest always wins over it, and an unusable one falls through and reports `manifestCorrupt`.
- `CompactionDiagnosticReceipt.schemaVersion` stays `1`; the M2 `instinctLifecycle` block is optional so receipts written by older builds still validate.
- A checkpoint written before the category scaffolding parses unchanged: no lane heading is read while its flag is off, and a foreign checkpoint that happens to carry one keeps its pre-scaffolding parse result.
- `CheckpointManifest.categorySections`, `CompactedCheckpoint.categorySpend`, `Stage1BClassification.categoryPredicates`, and the `categoryBudget` / `categorySections` / `enforceCategoryCeilings` / `measureCategorySpend` policy fields are optional; at default policy none of them is present, so a default compaction's artifacts are unchanged.
