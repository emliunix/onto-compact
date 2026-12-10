# 12 — Deferred re-experiment backlog: questions parked for lack of evaluative samples

## Status

draft

## Goal

Hold the measurement questions that are real but currently unanswerable — not because
the instrument is wrong but because the sample base is too thin — in one explicit
backlog, each with the evidence already gathered, the exact reason it cannot decide
today, and the pre-conditions under which it re-opens. Trigger: owner ruling 2026-12-04
— "the problem right now is we don't have much samples to eval with"; park these as a
backlog for future re-experiment rather than forcing verdicts or deleting the work.

## Problem statement

The category-expansion screens (goals/03 WS-B) hit the same wall three times: the
existing frozen sessions (ac193334, bf2f8857, 6fe2192a) are the only incident sources,
and they yield too few independent, hard, act-graded probe situations per category for
a k=1 screen to clear its own noise band — the dead-end screen's 9-of-15 inert probes
and the open-loops paper ceiling of 1 are both sample-starvation, not content absence.
A measurement that cannot decide is not a negative result; forcing it into a verdict
corrupts the epistemology the rest of the project stands on. The alternative failure
mode is worse: quietly dropping the question and losing the already-spent evidence.
The backlog is the third option — the question lives, frozen, with its re-entry
conditions named.

## Scope — what we touch

This file and the per-category verdict records it points to. Not the frozen evidence
(never rewritten), not the corpora (new samples enter through normal triage when they
exist), not the flagged-off implementations (retained per the disposal ruling below).

## Rationale — the parking rules

1. **Parked is not rejected.** A backlog entry carries no budget implication in either
   direction: the category neither earns residency nor dies. Rejection requires
   measurable inertness under adequate samples, which is exactly what is missing.
2. **The implementation is retained, flagged off.** Per owner ruling 2026-12-04 the
   WS-C1 dead-end authoring machinery (all three forms, flag-selectable) is NOT
   removed at WS-D disposal — removal would force re-implementation under quota
   pressure when samples arrive, and the byte-neutrality invariant (P-core-41) already
   proves the off state costs nothing behaviorally. The only cost is maintenance
   surface, accepted and recorded here.
3. **What IS final and does not re-open:** the mechanism findings already established
   cross-instrument — the remedy leg is the active ingredient in dead-end content
   (design/07 amendment stands, mandatory), remedy-less renderings are inert, F3 costs
   1.84× F1 for no measured difference, bytes÷4 undercounts prompt tokens 6–40%, the
   v3 corpus tail-anchor falsity, the prune-echo correction. These are structural
   truths; a future re-experiment designs ON them, never re-litigates them.
4. **Re-entry is sample-driven, not time-driven.** An entry re-opens when new frozen
   sessions contribute enough independent incident situations — the entry's own
   pre-condition names the count — or when the owner rules otherwise. New sessions
   accumulate naturally as the pipeline runs in production; harvesting them is normal
   WS-A-style deterministic work, zero model spend.

## The backlog

### Entry 1 — dead-end form question (the two-arm version)

- **Question:** tuple-with-remedy vs instinct-with-remedy — which rendering carries
  dead-end knowledge at equal behavioral effect for less budget. NOT the original
  three-arm question: the screen already measured rendering without remedy as inert,
  collapsing the design space.
- **Evidence in hand:** two k=1 screens (GLM-5.4, grok-4.6), both undecided at the
  band; F3 dropped all 4 C1 retries on grok-4.6 (directional, inside floor); the
  inert-probe analysis (9/15); per-scar carrying costs measured; five harvested scar
  tuples with 54/54 transcript pins.
- **Why it cannot decide today:** the measurable effect is capped by inert probes —
  the scarless base already avoids most scars for capable consumers, and the live
  cells (SCAR-02, SCAR-05) are too few to clear the band even in principle.
- **Re-entry pre-conditions:** ≥ 9–12 act-graded probes per live scar, pre-screened
  so the scarless control demonstrably retries each one (the first screen's own
  lesson); a same-bytes replicate in-chain for the band; the fourth arm pairing
  tuple-with-remedy against remedy-less tuple; premise-death probes to price
  over-trigger; a k=3 budget ruling. The GLM-5.3-Flash consumer smoke (landed
  2026-12-04, `worklog/evidence/category-ablations/dead-end/verdict-flash.md`)
  CLOSED the consumer-swap escape hatch: the weak consumer retries no more than the
  strong ones (R(C1) = 4 on flash and grok-4.6 alike) — the inertness lives in the
  probe situations, not the instrument, so only new incident samples re-open this
  entry. One caveat the flash screen added: the native DE-02 prose bullet stopped
  its retry 0/3 on both strong consumers but only 2/3 on flash — remedy
  effectiveness itself may be consumer-dependent at the weak end; the re-experiment's
  arm design should measure that rather than assume it.
- **Frozen inputs:** `worklog/evidence/category-ablations/dead-end/` (both verdicts,
  arms, harvest, probes — all re-usable unchanged; only the probe set needs
  augmentation).

### Entry 2 — consumer-dependence of category value

- **Question:** does a category's deletion cost scale with consumer capability —
  i.e. is content that is inert for grok-4.6 load-bearing for weaker consumers? If
  yes, residency decisions must name the consumer class they bind for, and the
  design/04 adoption rule gains a consumer-scope qualifier.
- **Evidence in hand:** intent-frame screen-negative on grok-4.6 with the control
  already correct on both strong traps; open-loops screen-positive on grok-4.6; the
  GLM-5.3-Flash smoke of both (dispatched 2026-12-04) is the first direct reading.
- **Why it cannot decide today:** one consumer pair on one screen is an anecdote;
  the question needs the same probe set across ≥ 2 consumer tiers on ≥ 2 categories.
- **Re-entry pre-conditions:** the flash smokes landing plus at least one more
  consumer-tier contrast on a category with a live probe surface. This entry may
  resolve cheaply as a side effect of Entry 1's re-opening.

## Verification

- Each entry names its pre-conditions; a re-experiment dispatched without them is
  void by design/02's pre-registration discipline.
- The entries are re-read at every future epic opening (goals/NN) and either carried
  forward, re-opened, or closed with a verdict — never silently dropped.
- Witness artifacts: the per-category verdict files this file points to; the
  disposal decision recorded in design/04's review record at WS-D.

## Review

Opened 2026-12-04 by owner ruling. This file mutates as entries re-open or close;
it stays `draft` while any entry is live.
