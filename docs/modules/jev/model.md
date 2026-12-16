# jev — model

> Concepts and conditioning invariants owned by `src/jev/`.

## Two-stage overlapping-window scan

`runJevCardScan` packs projected `StepCard`s into overlapping windows (`WINDOW_OVERLAP_CARDS = 2`) bounded by both `JEV_HARD_MAX_QUESTIONS` (`128`) and `JEV_HARD_STATE_TOKEN_BUDGET` (`32,000`), pricing serialization inflation so batches stay under the provider cap.

- **Stage 1A:** classifies each card's keep value (`noise | low | medium | high | critical`) plus instinct/constraint override (`p >= 0.42`) and optional `technicalAnchor` payload override (`hasSubstantiveTechnicalPayload`) so rule-bearing or technical-fact cards never drop as noise.
- **Stage 1B:** routes kept cards over the sanitized episode menu (`noise` omitted from `choose` choices), evaluates instinct predicates (`p >= 0.48`), admits hard-constraint pins strictly at `p >= pinProbabilityThreshold` (`0.85`, with sub-threshold cards excluded and `maxPinTokens = 300`, `maxTotalPinTokens = 1_000` unified between `JevScanner` and engine policy), renders verbatim pins with zero `...` or `...[truncated]...` substrings (using explicit `[paraphrased; full text at seq N]` when compressed under budget), computes choose margin and normalized entropy, and appends enabled category predicates only while their lane flags are active.

## Failure isolation and usage accounting

When a single Stage 1A or 1B window fails (timeout, 429, or token-limit error) and `failClosed` is false, only that window's cards degrade to the deterministic heuristic while recording `windowFailures1A` / `windowFailures1B` and `windowFailureDetail`. Zero scheduled successes on a non-empty span marks `usedFallback: true`; a zero-card span schedules zero windows and reports `usedFallback: false`. Provider-reported `JudgeUsage` accumulates across Stage 1A, Stage 1B, and all probes into `JevScanStats.usage`.

## Witness-in-state post-scan probes

Every JEV probe carries its deciding witness inside `state` rather than relying on bare IDs:

- **Supersession:** includes prior `appliesWhile` / `recheckWhen`, episode deltas, and state-change cards; `narrowed` / `superseded` flips require confidence above threshold.
- **Consolidation:** evaluates `prior + distilled` candidates together with source card evidence excerpts and premise-match probabilities.
- **Closure verification:** chunks episodes so per-episode evidence never shrinks below its readability floor.
- **Extra-notes carry-forward:** evaluates prior notes against recent episode deltas and tail cards.
- **Bipartite user-spec conflict gate (`runUserSpecConflictsProbe`):** one batched calibrated `verify` comparing verified `scope: "user"` instincts against non-user candidates; candidates contradicting or tightening a user acceptance threshold at `p >= 0.75` drop, while uncalibrated backends return `unavailable` without dropping.
- **Blocked Working-Fact belief revision (`runWorkingFactBeliefRevisionProbe`):** one batched calibrated `choose` (`supersedes | redundant_duplicate | contradicts | independent`) over up to 24 blocked candidate pairs carrying only participating facts as witnesses; decisions below `confidence 0.70` or uncalibrated backends default conservatively to `independent`.
- **Listwise Working-Fact cluster adjudication (`runWorkingFactClusterRevisionProbe`):** one calibrated `choose` call per connected component carrying remaining cluster members sorted chronologically by `seq` alongside `epistemicStatus` and edit-staleness witness flags (`editStale`, `staleWitnessSeq`), returning `single_winner` (with causal defeat reason), `unresolved_conflict`, or `orthogonal_siblings`; decisions below `confidence 0.70` or uncalibrated backends default conservatively to `orthogonal_siblings`.
