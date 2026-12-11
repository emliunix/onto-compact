# jev — properties

> Stable ids; each falsifiable.

- **P-jev-01**: `buildOverlappingWindows` and `runJevCardScan` keep every JEV batch within 128 questions and 32,000 state tokens, accumulate provider-reported `JudgeUsage` across Stage 1A, Stage 1B, and probes, and degrade only failing windows (or degrade cleanly on 429/timeout) unless `failClosed: true`; a zero-card scan reports `usedFallback: false`.
- **P-jev-02**: Stage 1A instinct/constraint and technical-payload overrides protect rule-bearing and technical-fact cards from noise/low drops, and Stage 1B pin extraction excludes passive notification banners while respecting per-pin and total pin token caps.
- **P-jev-03**: Post-scan probes carry deciding witnesses in JEV state: supersession passes `appliesWhile`/`recheckWhen` and gates flips on confidence, consolidation grounds cross-compaction merges with source evidence excerpts, and closure verification chunks without starving per-episode evidence.
- **P-jev-04**: `loadJevEnv` and `createConfiguredJevBackend` load TypeSafe credentials cleanly from environment or `.env` configuration and fail explicitly when required credentials are absent.
- **P-jev-05**: `evaluateUserSpecConflicts` drops non-user candidates contradicting or tightening verified `scope: "user"` specs only at `p >= 0.75` on calibrated backends (zero calls when either side is empty), and `evaluateWorkingFactBeliefRevision` evaluates up to 24 blocked Working-Fact pairs in one witness-in-state `choose` batch with `confidence >= 0.70` gating.
