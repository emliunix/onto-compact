# jev — contract

> Stable exports and caller guarantees for `src/jev/`.

`jev` owns the two-stage JEV Pass 1 card scanner, post-scan probes (supersession, extra-notes carry-forward, episode closure verification, instinct consolidation), deterministic heuristic fallback, and TypeSafe credential/transport bootstrap. It imports only `src/types.ts`, `src/projection/`, and `src/categories/`.

## Public surface

| Module | Exports | Callers rely on |
|---|---|---|
| `src/jev/env.ts` | `loadJevEnv`, `createConfiguredJevBackend`, `JevEnvConfig` | Loads TypeSafe JEV credentials from environment variables or a configured `.env` path without printing secrets, and constructs a configured `JudgeBackend`. |
| `src/jev/heuristic.ts` | `hasSubstantiveTechnicalPayload`, `heuristicClassifyCardStage1A`, `heuristicClassifyCardStage1B`, `runDeterministicFallbackScan`, `extractPinText`, `buildPinnedConstraints`, `sanitizeEpisodeMenu`, `computeChooseDistributionMetrics`, `heuristicSupersession` | Deterministic zero-network fallback matching Stage 1A/1B schemas, verbatim pin extraction excluding passive notification banners, and technical-payload detection. |
| `src/jev/scan.ts` | `JEV_HARD_MAX_QUESTIONS`, `JEV_HARD_STATE_TOKEN_BUDGET`, `JEV_SAFE_STATE_TOKEN_BUDGET`, `JEV_DEFAULT_TIMEOUT_MS`, `WINDOW_OVERLAP_CARDS`, `buildOverlappingWindows`, `runJevCardScan`, `JevScannerOptions`, `JevScannerConfig`, `CardWindow` | Packs overlapping windows under both 128-question and 32k-token hard caps; degrades failing windows locally unless `failClosed: true`; accumulates provider-reported `JudgeUsage` into `JevScanStats.usage`. |
| `src/jev/probes.ts` | `runInstinctSupersessionProbe`, `runExtraNotesCarryForwardProbe`, `runEpisodeClosureVerificationProbe`, `runInstinctConsolidationProbe`, `runUserSpecConflictsProbe`, `runWorkingFactBeliefRevisionProbe` | Carries deciding witnesses in JEV state: `appliesWhile`/`recheckWhen` in supersession with confidence gating, chunked episode evidence in closure verification, source card excerpts in consolidation, verified user specs vs non-user candidates in bipartite conflict gating (`p >= 0.75`), and participating facts in blocked Working-Fact belief revision (`confidence >= 0.70`, cap 24 pairs). |
| `src/jev/scanner.ts` | `JevScanner` (`isCalibrated`, `scanCards`, `evaluateInstinctSupersession`, `evaluateExtraNotesCarryForward`, `verifyEpisodeClosures`, `evaluateInstinctConsolidation`, `evaluateUserSpecConflicts`, `evaluateWorkingFactBeliefRevision`), `isPassiveNotificationBanner` | Facade registering category predicates idempotently (inert unless flagged on) and delegating scan and probe operations with abort, calibration gating, and timeout enforcement. |
