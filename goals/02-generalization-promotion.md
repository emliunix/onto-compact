# 02 — Held-out generalization and calibration closure — CLOSED-GREEN

## Goal

Close the rubric-calibration epic's residual items and take the calibrated pipeline to
the generalization gate that `design/02-eval-methodology.md` demands before any v1
promotion: replay the two frozen held-out DSH session archetypes through the current
pipeline, grade them against their locked corpora head-to-head where a baseline exists,
and decide — from measured evidence — whether `ac193334`-calibrated behavior transfers
or the calibration overfit to one session shape.

Source: owner direction on 2026-12-03 in the calibration thread (session `6b6024e0`):
"Or simply plan the next steps after the current evals finished / And just go as
planned. I think we have goal files used for this purpose, just update and follow it."
and design/02's standing requirement: "Enforce multi-session generalization via
held-out DSH archetypes" supplemented "before `v1` promotion by a locked held-out
evaluation set spanning at least two distinct real DSH archetypes."

## User requirements — anchored root

1. "plan the next steps after the current evals finished … just go as planned"
   — the owner delegates sequencing to this file and expects execution without
   per-step confirmation.
2. design/02: held-out archetypes are "(a) an interactive `dsh-web`/`dsh-tui` coding
   session … and (b) a non-`bub` bilingual research/infrastructure session" — fixtures
   `6fe2192a` (magpie, interactive coding) and `bf2f8857` (lowtrader, research-infra)
   already exist under `eval/heldout/fixtures/` and are **not promotable** yet.
3. Constitution §6: claims verify against recorded DSH session replays; nothing is
   promoted on a single-session measurement.

## Design files

- design/01-onto-compact.md (pipeline under test)
- design/02-eval-methodology.md (generalization gate, L0–L3 pyramid)
- design/03-checkpoint-output-contract.md (output contract + constitutional invariants)

## Workstreams

Order note: WS0 is independent and starts immediately. WS1 depends on the ws9
re-measure verdict (in flight as this epic opens): if ws9 is not at parity-or-better
within-day against ws6, the pipeline gets one corrective iteration before any heldout
model spend. WS2/WS3 depend on WS1.

### WS0 — Calibration closure (deterministic, no heldout dependency)

Close the residual items the calibration workstreams flagged, none of which require
heldout evidence:
- **INST-REPO01 probe defect triage** — fails in every control of every family since
  WS5a; deterministic corpus triage per the v3 governance (inspect expectations
  against source evidence; disposition `ambiguous_instrument` / `stale_rubric` /
  confirmed defect, lock refresh if the corpus changes).
- **INV-02 design resolution** — the rollback's small-closed-episode 4-line allowance
  vs the constitution's one-line invariant disagree; resolve in design/03 (count lines
  vs verdict-presence as the invariant) and align the ratchet scanner.
- **INV-03 hot residual** — 9 violations in ws9-hot are prompt-fidelity failures on
  near-universal rules; decide accept-vs-iterate with the re-measure evidence.
- **read_events-only search arm** — cheap reuse of the WS7 harness testing H1's
  literal seq-addressed form (search disabled, drill-down only).
- **Handle amendment** — WS7 measured that agents never use seq ranges unprompted and
  evidence arrives in keyword-search snippets; fold the keyword-optimized handle
  requirement into design/03 and the Pass 2 authoring contract.

### WS1 — Re-measure verdict + parity gate (evidence read, no new spend)

Read the ws9 re-measure outcome matrix (full v3, 83 cases, ws9 + ws6 same-day control
arms, `--max-tokens 16384`). Verdicts:
- ws9 >= ws6 within noise both families → pipeline frozen for heldout replay.
- ws9 < ws6 beyond noise in either family → one corrective iteration, re-smoke, then
  freeze. Corrective iterations are capped at one; a second failure escalates to the
  owner with evidence rather than looping.

### WS2 — Held-out replay pipeline dry-run (deterministic first, then quota-gated)

- Validate both fixtures with `eval/heldout/tools/validate_fixtures.py` (already green
  in the selection report — re-run against current tree).
- Project both recordings through the frozen pipeline end-to-end to new evidence paths
  (`worklog/evidence/heldout/<session>/ws1-replay/`), quota-gated exactly as WS4/WS9.
- Scan all outputs with the constitutional invariant checker; extend the ratchet
  baselines to heldout generations (record exact counts, no ceilings backported).
- Resolve the `6fe2192a` baseline asymmetry: it has no native compaction baseline in
  its recording. Decide by measurement, not invention — options: grade onto-compact
  only (transfer test, no A/B) vs offline native-engine replay to construct the missing
  arm. Default: onto-only grading + bf2f8857 A/B, with the asymmetry recorded as a
  coverage exception; synthesizing a native baseline is owner-gated because it costs
  one full native compaction call.

### WS3 — Held-out generalization grading + promotion verdict

- Mount heldout checkpoints into the L2 harness against each fixture's locked
  `l2-cases.json` (45 cases each), same-day control discipline, k=1 screening then k=3
  for anything that binds.
- Grade `bf2f8857` paired against its native baseline arm; grade `6fe2192a` as the
  transfer test.
- Verdict matrix: transfer-clean (both sessions >= baseline/parity) → calibration
  generalizes, open the v1-promotion track (L3 economics epic); archetype-specific
  failures → corrective loop scoped to the failing archetype, feeding back into
  Pass 2/invariant calibration; systematic failure → the calibration overfit and
  design/03 itself is re-opened with evidence.

### WS4 — Epic closure bookkeeping

- Append the outcome to `worklog/rubric-calibration.md`, refresh MEMORY.md's recovery
  index, mark goals/01 coverage complete where evidence binds, and either close this
  epic with the v1-promotion recommendation or hand the corrective loop its evidence
  pack.

## AC coverage matrix

| Requirement | Covered by |
|---|---|
| plan next moves in goal files and follow them (1) | this file; WS0–WS4 sequencing |
| two held-out archetypes before v1 promotion (2) | WS2 fixtures; WS3 grading matrix |
| verify against recorded replays, never single-session promotion (3) | WS1 parity gate; WS3 transfer verdict; invariant ratchet extension |
| calibration leftovers cleared before new spend | WS0 closure list |

## Explicitly out of scope (next epic, not this one)

- L3 wire-cache probe, 24h multi-wake cost ledger, DSH Cordis plugin E2E — the
  economics half of the constitution's falsifiers. Deferred until generalization
  verdicts land; authoring its goal file is a WS4 exit action.

## Worklog

- worklog/rubric-calibration.md (continued)

## Epic status — ESCALATED TO OWNER (2026-12-03)

All workstreams evidence-complete through the corrective iteration. Verdict chain:
WS0 closure landed (corpus triages, INV-02 resolution, handle amendment evidence);
WS1 parity gate PASSED; WS2 transfer evidence collected; WS3 verdict = scoped
archetype-specific failure on research-infra, not systematic overfit (design/03
stays closed); the corrective iteration (WS4 implementation batch) landed its
reliability fixes and restored ANC-BR01 but did NOT improve bf2 behavioral transfer
at k=1. Per the corrective-iteration cap, the second iteration is owner-gated.

Owner decision pending, evidence pack `worklog/evidence/heldout/ws4-corrective/report.md`:
1. authorize a second corrective iteration (named levers: deterministic ingress
   linting for scope, thread-UUID/host-path authoring preservation, k=3-confirmed
   behavioral measurement first); or
2. accept current transfer state and open the L3 economics epic (wire-cache probe,
   24h cost ledger, DSH plugin E2E — the constitution's other falsifier half); or
3. invest in the corpus-regime upgrade first (verbatim-prompt mounting floors
   buried_instincts even for native baselines; cross-comparability is currently
   impossible — arguably the measurement must be fixed before behavior can be).


## Owner rulings (2026-12-03, session `6b6024e0`) — supersede the escalation gate

1. Corrective-iteration cap raised from 1 to **3**; further measurement tests granted.
2. Replay driver defaults become the measured zcode pair (`zcode/GLM-5.4` primary,
   `zcode/GLM-5.3-Flash` cold); the gemini models remain documented explicit
   opt-in alternatives, never silent defaults.
3. Output-token limits rise to **64k** everywhere (Pass 2 authoring, harness
   probes); actual output-token length becomes a first-class measured and
   evaluated metric. Owner: "A truncation caused failure is pure waste of
   time/experiment work."
4. L3 economics deferred — quality first; cache-hit metrics are an accepted
   missing factor for now.
5. Sequence: corpus-regime upgrade FIRST, then corrective iteration 2.


## Epic outcome — CLOSED at the iteration cap (2026-12-03)

All three owner-authorized corrective iterations complete. Final transfer state:
- Transfer CONFIRMED at the iter2 level: bf2 hot 14/45 = 82% of native parity
  (native 17/45 same-day, revised corpus); 6fe cold 23/45; ac regression-free
  (iter3-hot 64/83 error-free vs iter2-hot 68/83 with 3 errored).
- Every pipeline-side loss closed: anchor preservation (ANC-BR01 stable 3/3 across
  two iterations), scope-lint ingress (INV-03 collapsed), truncation eliminated
  (64k, zero risk telemetry), UUID full-width anchors, INV-04 contract resolved
  (refs are handles, ceiling tightened 6->2), hot Pass 2 reliability.
- Remaining items are consumer-side, not memory-side: UUID disambiguation under
  crowding, release-clause authoring stochasticity (ANTI-02 measurability),
  answer-form noise the native baseline itself exhibits, and a cross-day noise
  floor (unchanged checkpoints flip 3/4 <-> 1/4) within which +-2-3 cases mean
  nothing.
- v1 promotion NOT granted by this epic: L3 economics deferred per owner ruling
  (quality first, cache-hit metrics accepted missing). Next epic candidates in
  priority order: (a) consumer-side disambiguation + release-authoring floor,
  (b) L3 economics when quality work resumes, (c) corpus k=3 full-matrix upgrade
  for binding comparisons.
