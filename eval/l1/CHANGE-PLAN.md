# L1 JEV calibration change plan

## Facts

- The recovered `snapshot/src/` tree contains the frozen M1.6 projector, scanner, checkpoint merge, types, token helpers, and TypeSafe/JEV bootstrap. `ontology-m16-cold.json` contains six frozen episode options.
- The gitignored evidence directory already contains 357 projected card dumps for seq 9..3209, readable card text, the source session, and `golden-rubric.json`. Rubric entries are candidate pointers only; labels must quote the projected source cards, never candidate checkpoint prose.
- The scanner exposes deterministic fallback scanning, Stage 1A/1B data, choose margin/entropy, pin extraction, and supersession evaluation. The frozen checkpoint exposes `mergeAndEnforceInstinctCap`, which retains narrowed premises/release conditions and retires superseded instincts.
- No L1 runner, labels, metrics, fixtures, or tests currently exist. Root Vitest config does not include `eval/l1`; the L1 TypeScript config already includes `src/**/*.ts` and `tests/**/*.ts`.
- Writes are restricted to `eval/l1/**` and gitignored `worklog/evidence/ac193334/l1-jev-*`. No commits, pushes, GLM calls, credential output, or moving-M2 imports are permitted.

## Design

1. Add a snapshot fingerprint manifest covering every frozen source and the cold ontology. Add a source-grounded stratified label file with exact `cardId`, `seq`, source field, and verbatim quote for every included card. Use tri-state labels (`true`, `false`, `null`) for overall instinct, routine inspection, housekeeping, hard pin, each Stage 1B predicate, and episode route; `null` is unlabeled and excluded from that metric's denominator. Record passive-banner status separately.
2. Add typed corpus loading/validation and deterministic menu permutations (identity, reversed, left-shifted). Add metric code that reports labeled and predicted coverage, transport failures separately, gate numerators/denominators, confusion counts, per-predicate TRUE/FALSE probability quantiles and threshold bands, and choose margin/entropy split by correct/incorrect route.
3. Add a runner that always executes the frozen deterministic Stage 1A/1B scanner over all 357 cards and all three menu orders. Its `--live` mode first performs a minimal TypeSafe/JEV health request, then scans with concurrency 2, hard caps, and timeout <=30s. It must not fall back silently: failed live gates are `NOT_MEASURED`, with sanitized transport accounting and an exact deferred command. Offline results are explicitly identified as heuristic, not JEV quality claims.
4. Add curated incremental supersession fixtures for `still_valid`, `narrowed`, `superseded`, and an out-of-scope lookalike. Include version-premise changes and expected refined `appliesWhile`/`recheckWhen`; apply decisions through the frozen checkpoint merge and verify surviving conditions, audit retirement, and resurrection blocking.
5. Add L0 tests using `node:test` against the compiled L1 tree. Test source evidence/denominator validity, null exclusion, menu generation, metric edge cases, passive-banner false pins, transport-failure accounting, and supersession condition retention.
6. Emit deterministic offline assets and live assets when available to `l1-jev-results.json` and `l1-jev-report.md`, including exact coverage and generic threshold/predicate recommendations without hiding regressions.

## Why it works

- All evaluated behavior comes from the immutable recovered snapshot, while evidence quotes are checked against the recovered card dump. This prevents M2 drift and checkpoint-derived labels.
- Tri-state per-metric labels make every denominator explicit and prevent uncertain cards or transport failures from being scored as classifier mistakes.
- Running identical card inputs under stable episode IDs but different option orders isolates menu-position sensitivity.
- The frozen checkpoint merge is the production lifecycle boundary, so fixture assertions test actual narrowing/retirement semantics rather than a test-only reimplementation.
- A health probe and sanitized error receipts distinguish unavailable JEV transport from false classifier predictions and provide a reproducible deferred live command.

## Expansion (landed 2026-12-02)

The 40-card seed was expanded to all 357 projected cards. Method: the unlabeled 317 cards
were rendered verbatim from the card dump into 12 chunks, first-pass labeled against
`l1-labeling-guide.md` (itself derived from the frozen seed's semantics), mechanically
validated (every evidence quote verbatim in the named dump field at the named seq — 10
coordinate errors repaired, 0 quotes invented), and independently audit-sampled
(117 cards audited across instinct/pin positives, cross-field inconsistencies, and samples
of routine/episode/predicate labels: 113 accepted, 4 corrected). Uncertain fields stay
`null` and out of denominators.

Integrity: `eval/l1/labels/integrity-manifest.json` freezes label count, card ordering,
per-field true/false/null distributions, episode routing counts, and per-card canonical
classification hashes. L0 tests fail if any denominator or exclusion moves without a
deliberate manifest update. The offline heuristic report is emitted as
`l1-jev-expanded-report.md` / `l1-jev-expanded-results.json` via `--out-prefix
l1-jev-expanded`; live JEV remains NOT_MEASURED and the deferred live command was not run.
No thresholds were tuned: overlapping heuristic score distributions leave every predicate
recommendation at "do not tighten".

## Files

- Add `eval/l1/CHANGE-PLAN.md` (this plan).
- Add `eval/l1/snapshot/fingerprints.json`.
- Add `eval/l1/labels/ac193334-stratified.json`.
- Add `eval/l1/fixtures/supersession.json`.
- Add `eval/l1/src/types.ts`, `src/corpus.ts`, `src/metrics.ts`, `src/supersession.ts`, `src/report.ts`, and `src/run.ts` (exact module split may be consolidated where simpler).
- Add `eval/l1/tests/l0.test.ts` and focused companion test files if needed.
- Add generated `eval/l1/dist/**` through the existing TypeScript build.
- Add gitignored `worklog/evidence/ac193334/l1-jev-results.json`, `l1-jev-report.md`, and optional sanitized raw prediction receipts under the same `l1-jev-*` prefix.

## Verification commands

- Typecheck: `npx tsc -p eval/l1/tsconfig.json --noEmit`.
- Tests: `npx vitest run --config eval/l1/vitest.config.ts`. The L0 suite is written
  against `node:test` and the compiled L1 tree (it resolves source paths through the
  emitted sourcemaps), which cannot execute inside Vitest's vite-node transform. The
  added `eval/l1/vitest.config.ts` therefore includes only `tests/l0.harness.test.ts`,
  a Vitest bridge that compiles `eval/l1` and runs `node --test` over the compiled
  tree as a child process, surfacing the exact node:test counts (currently
  13 tests / 13 pass) as Vitest assertions. No test semantics, assertions, or labels
  were changed by this bridge.
