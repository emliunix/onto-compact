# 08 — Interaction open-loops: what is waiting on whom

## Status

draft

(pre-experiment — binding only on WS-A/WS-B validation per goals/03)

## Goal

Design the content shape, ontology structure, detection, and rendering of interaction
open-loops — design/04 category 7: gates, promises, pending questions, awaiting-review
states with unblock conditions.

## Problem statement

The cross-episode family is the weakest measured family (xep 0–3/4 across all
candidates in re-measure), and the ac193334 wake was dominated by open loops (#17
review watch, an unsent question card). Today loops survive only as fragments inside
episode prose and instinct edges — which means a loop dies when its host episode
closes, even though the loop itself is still open. That coupling is the structural
defect: loop lifetime is interaction-shaped, not episode-shaped.

## Scope — what we touch

Pass 0/Pass 2 extraction, checkpoint layout, the closure lifecycle (interaction with
INV-02's closed-episode rules), JEV predicates. Episode internals unchanged.

## Rationale — the content definition

An open-loop record is `(what is awaited, counterparty, unblock condition, opened-at
seq)`. Four design decisions follow from the measured failure shapes:

1. **Loop closure is a first-class transition.** A loop that resolved is waste at
   full cost — worse than a closed episode, because a resolved gate actively
   misinforms (the reader waits for something already answered). The ontology is a
   small state machine: `awaiting / blocked / answered / expired`, with resolution
   detected on later transcripts and resolved loops dropping out of the budget
   entirely at next compaction. This is the strongest deletion-test argument the
   category has: its ABSENCE of hygiene is measurable, not just its presence.
2. **Counterparty is typed** — owner, external service, another agent/session, a
   machine condition (a deploy, a review, a quota window). The unblock condition
   differs in kind by counterparty, and the reader's correct action differs: wait
   vs. poll vs. nudge vs. abandon.
3. **Loops are cross-episode by nature.** The xep weakness may be exactly this:
   loops were probed as episode content when they are session-content. The
   experiment must distinguish "category inert" from "category homeless" — a loop
   that lived inside its episode was never testable as a loop.
4. **Boundary with episode next-steps**: a next-step is work WE owe; a loop is work
   we WAIT on. Overlap exists (a promised delivery is both), and the design ruling
   is: if the next action is ours, it is a next-step; if the next event is theirs,
   it is a loop. Misfiled loops are the prediction for the WS-A audit to confirm or
   kill.

## Ontology structure

Pending-interaction state machine with counterparty edges and timeout semantics;
each loop carries opened-at seq and (when blocked) the blocking condition's evidence
seq. Loops bind to episodes loosely (a loop may serve an episode but outlives it) —
the binding is a reference, not containment. Detection via JEV typed predicates:
`verify(commitment_or_promise_made)`, `verify(awaiting_external_event)`,
`choose(counterparty_class)`.

## Rendering

Compact tuples in their own section or sub-section, ordered by counterparty class;
v2 line is 300 tokens as ceiling. The trim-order position is a design question the
experiment answers: unresolved loops plausibly outrank closed-episode narrative
(already first-to-yield) but rank below open-episode handles.

## Verification

- Loop survival across episode closure: probe where the host episode closed but the
  loop is open; insertion arm acts on the loop, deletion arm drops it.
- Hygiene is measurable: a resolved loop that stays in the checkpoint must measurably
  mislead (probe: does the consumer still wait?) — if not, closure transitions are
  cost without benefit and the category shrinks to extraction-only.
- The wait/act confusion probe: consumer must not poll or re-ask what is already
  awaited — measured as wrong-action reduction in xep-family cases.
- WS-A grounding: re-discovery incidents where the same question was re-asked or the
  same gate re-checked, quoted by seq.

## Review

Pending — pre-experiment scaffolding.
