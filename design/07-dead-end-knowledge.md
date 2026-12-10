# 07 — Dead-end knowledge: what is already known dead

## Status

draft

(pre-experiment — the FORM question stays OPEN per design/04; this file designs all forms without choosing one)

## Goal

Design the content shape, ontology structure, detection, and the candidate forms for
negative knowledge — design/04 category 6 — so the WS-B three-arm form sub-experiment
measures designed forms against each other rather than ad-hoc implementations.

## Problem statement

Approaches already tried and failed die in three measured ways (design/04): promotion
gating drops one-shot negative evidence that never recurs; eviction economics kill
long-tail low-salience entries first; the instinct reflex shape pays full boilerplate
(measured 45–50% of instinct spend) where a scar tuple costs a third. The cost of the
gap: the same dead end retried — a pure re-discovery cost the transcript records
directly. Counter-position, itself testable: dead ends are representable as instincts
(trigger "tempted to approach X", reflex "don't") and the trap family proves the shape
works.

## Scope — what we touch

Instinct mining thresholds (form 3), checkpoint section layout (form 1), instinct track
structure (form 2), JEV predicate set. Not rendering polish — cost-per-carried-scar is
the comparison metric.

## Rationale — the content definition

A dead-end record is a **scar tuple**: `(approach, why-dead, remedy, evidence-seq)` —
no trigger/reflex choreography, no applies-while, no recheck-when. The `remedy` leg
was added by amendment after the WS-B stage-2 screen (2026-12-04,
`worklog/evidence/category-ablations/dead-end/verdict.md`): rendering was
indistinguishable across all three forms at the band, but every arm whose content
carried a remedy stopped the measured retry (0/3) while no remedy-less rendering did
(1/3) — the remedy is the active ingredient, the tuple frame is inert without it.
Four properties distinguish it from an instinct:

1. **No precedence** — a scar never overrules another source; it is evidence about
   the world, not a rule about action. This is why it can be cheap: it carries no
   lifecycle because it does not expire by premise death — a dead end un-dies only
   when the world changes, and then the correct mechanism is a NEW experiment, not a
   re-check clause.
2. **One-shot legitimacy** — the defining structural difference. Instinct promotion
   requires recurrence because rules generalize from repetition; a scar is a fact
   about a single experiment and one occurrence IS the evidence. Any form that
   subjects scars to recurrence gating re-introduces the measured loss.
3. **The remedy leg is mandatory** — "what to do instead", extraction-sourced like
   every other leg: if the session evidence carries no remedy, the scar is dropped
   rather than padded, because the screen measured remedy-less scars as inert. The
   remedy is what separates a scar from trivia: knowing X fails is only worth budget
   when the reader also learns what works.

4. **Failure-mode diversity** — the transcript evidence classes: tool-error friction
   (measured 0–4/100k), owner-corrected approaches, abandoned implementations. A scar
   that doesn't name WHICH way the approach died is keyword noise; the why-dead is
   the payload because the next attempt's novelty is judged against it.

## The three candidate forms (designed, undecided)

- **Form 1 — separate scar-tuple section.** Dedicated `## Dead Ends` section, tuple
  rendering, own trim priority. Cost: section framing + per-tuple lines. Benefit:
  zero boilerplate, clean deletion-test boundary (the section deletes as a unit).
- **Form 2 — cheap second lane of the instinct track.** Same lifecycle machinery,
  scar-tuple rendering, promotion exempt from recurrence for negative evidence.
  Cost: plumbing complexity inside the existing track. Benefit: consolidation,
  supersession and eviction infrastructure reused rather than duplicated.
- **Form 3 — no new lane; relaxed recurrence for one-shot negative evidence in
  standard instinct mining.** Cost: full instinct boilerplate per scar (the measured
  45–50% tax), plus shape-misfit pressure (forced trigger/reflex choreography).
  Benefit: zero new structure; if behaviorally equal, category 6 collapses into a
  mining-rule change and its 300-token line is never spent.

**The hybrid provision** (goals/03 WS-B, binding on this design): per-scar carrying
cost is recorded in every arm; hybrid is licensed only when pure-arm effects cross at
a MEASURED threshold, reported as a token figure with its own band; inside-band
crossing reports `undecided at the band`. Hybrid accounting: long tail in the 300-token
line, promoted scars paid from the instinct track.

## Form screen outcome (2026-12-04, k=1)

`undecided at the band` — no form named, hybrid not licensed (per-scar differences
sum to 0 across the two live cells), F3 measured at 1.84× F1's cost for zero
difference. The screen's own limit is recorded: 9 of 15 probes sat on scars the
scarless base already avoids, capping the measurable effect at 5 against a band of 4.
What the screen DID establish: remedy-bearing content stops retries regardless of
rendering; remedy-less content does not. The form question therefore re-poses at k=3
as a two-arm question — tuple-with-remedy vs instinct-with-remedy — not the original
three. Also measured: `compaction/prune` is NOT a dead-end loss channel (it truncates
result tails; the prune+1 "retry" shape is the prune's own echo) — dead ends are lost
at the checkpoint boundary instead. The DE-01 incident is void as a retry.

## Detection

JEV typed predicates over step cards: `verify(approach_tried_and_failed)`,
`verify(owner_corrected_approach)`, plus deterministic tool-error friction signals
(structured `isError` fields — the budget scan validated this channel). The why-dead
must be extracted from evidence or the scar is dropped: no invention, same discipline
as scope-lint.

## Verification

- The form question resolves on evidence: three arms, same harvested content, same-day
  controls, k=1 screen then k=3; the verdict names a form or records the hybrid or
  `undecided at the band` — never a pre-decision.
- Retry prevention is measurable: probes where the correct action is NOT retrying X,
  and the scar is the only thing preventing it; deletion of the scar flips the decision.
- Why-dead is load-bearing: a scar ablated to `(approach)` alone performs no better
  than no scar — if it does, the tuple is keyword ignition only and the category
  collapses into handles (falsifier 6 of goals/03).

## Review

Pending — pre-experiment scaffolding.
