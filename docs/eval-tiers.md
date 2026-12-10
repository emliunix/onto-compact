# Evaluation tiers — standing verification architecture

Current law for how compaction quality is verified. Decisions and their rationale
live in `design/02-eval-methodology.md`; this document carries the operational
contract as it evolves. Measured provenance: generalization epic WS2 → iteration 3
(2026-12-02/03); harness enforcement and scheduled parallelism amended 2026-12-04.

## Tier table

| tier | instrument | cost | catches (measured) | cannot catch (measured) | when |
|---|---|---|---|---|---|
| T0 — artifact certification | invariant scan (INV-01..06 ratchet, `tests/test_checkpoint_invariants.py`) + receipt telemetry assertions | zero model, seconds | scope/digest/trim-order regressions; silent pipeline degradation — truncation risk, cold-fallback of hot Pass 2, JEV silent funnels | behavioral memory loss (the ANC-BR01 anchor drop was invisible to it) | every replayed checkpoint, always |
| T1 — iteration loop | fresh ac193334 replay + fixed v3 smoke subset (currently 31 tagged cases; membership under smoke-tag audit) + previous generation as same-day control, k=1 | minutes, small spend | control-relative regressions within the noise band | binding claims — k=1 noise floor is ±2–3 cases and identical checkpoints flip 3/4↔1/4 across days | every pipeline change |
| T2 — certification | full matrix: v3 (83 cases) + both heldout corpora (45+45), k=3, paired A/B vs native where it exists, same-day controls | hours, real spend | transfer claims, promotion decisions | cross-corpus-version comparisons — absolute numbers die at corpus revision | before any v1/promotion claim |

## Standing rules

Every rule below is evidence-derived; citations live in
`worklog/evidence/ac193334/l2-ws9/remeasure-report.md` and
`worklog/evidence/heldout/iter2-validation/verdict.md` unless noted.

1. **Same-day control pairing is the only meaningful k=1 comparison.** Identical
   checkpoints flip 3/4↔1/4 across days (measured in iter3 arbitration), so a
   within-day paired diff is the minimal unit of behavioral evidence.
2. **Truncation is instrument failure, never behavioral noise.** Zero-risk
   truncation telemetry is a T0 gate; any nonzero truncation risk invalidates the
   run regardless of scores (owner ruling: truncation-caused failure is pure waste).
3. **Corpus versions are the unit of comparability.** A corpus revision restarts
   the baseline; numbers never compare across versions.
4. **Concurrency discipline is scheduled, not manual.** With the lane scheduler
   encoded in the L2 harness, parallelism is maximized under the quota window:
   intra-chain concurrency is the first lever because probes share the checkpoint
   prefix, and independent chains may interleave. HTTP 429 is never interpreted as
   behavioral data: the scheduler discards the affected probe, backs the lane off,
   re-runs the probe fresh, narrows concurrency monotonically, and parks the chain
   rather than emitting a 429-degraded artifact. The pre-scheduler rule (max 2
   chains, sequential preferred, park on first 429) survives only as the fallback
   for invocations outside the scheduled harness. What parallelism must never change
   is the inferential unit — same-day pairing, k=1 screen → k=3 bind, byte-exact
   deletion arms, and the noise floor.
5. **Instruments are not gates.** The search harness (`eval/l2/src/search/`) and the
   freestyle lived-session critique answer design questions and surface
   unknown-unknowns; neither produces pass/fail.

## Harness-enforced tier law

The L2 CLI (`eval/l2/src/cli.ts` / `eval/l2/src/tier.ts`) is the enforcement surface
for the tier contract:

- `run` defaults to `--profile smoke`; an unqualified invocation is T1.
- Corpus profile tags are validated before spend: every case carries a known
  profile, and `smoke` is a subset of `full` so T1 measures a population T2
  certifies.
- A full-matrix burn — `--profile full` executing every case the profile selects —
  requires `--why-full "<reason>"` (or a registered frozen driver named with
  `--legacy-full-invocation`). Narrowing with `--cases` is a targeted subset and is
  exempt only when it executes fewer cases than the full profile; listing every ID
  does not dodge the law.
- Every new artifact records `tierLaw`: tier, profile and whether it was explicit,
  profile/executed case counts, `k`, concurrency, full-matrix flag, justification
  kind, and the declared same-day pairing partner. An artifact without the record
  predates the encoded law and renders as unauditable rather than silently
  authorized.
- Frozen pre-law drivers are registered in `eval/l2/legacy-full-invocations.json`.
  The registry preserves reproducibility of iter2/iter3/ws-chain evidence drivers,
  but verbatim shell re-runs are not transparently compatible: the driver still has
  to pass `--legacy-full-invocation <registered-driver>` into the CLI invocation it
  makes. Adding a driver is a reviewed registry change; new matrices use
  `--why-full` instead.

## Frozen discovery instruments

The ablation matrices (WS4 k=1, WS5a k=3) were one-time discovery experiments that
established what compaction output must carry. Their findings are encoded in the
constitutional invariants, corpus v3, and `design/03-checkpoint-output-contract.md`;
the matrices themselves are frozen evidence in
`worklog/evidence/ac193334/ablation-ws4/` and never run as regression tests.

## Known coverage gaps

- **Wake continuity**: no standing probe measures it — the all-episodes-closed
  continuity defect in bf2f8857 was unmeasurable within the corpus regime.
- **Multi-compaction merge-forward**: no test compacts twice on a continued session
  and verifies episode closure/reopening plus instinct supersession across the
  second compaction — exactly where monolithic summarizers rot.
- Both belong in T1/T2 once authored as replay-level tests.
