# 06 — Session intent frame: what the session is ultimately for

## Status

draft

(pre-experiment — binding only on WS-A/WS-B validation per goals/03)

## Goal

Design the content shape, ontology structure, detection, and rendering options for the
session intent frame — design/04 category 5 — so that the goals/03 experiments measure a
designed artifact rather than an improvisation, and so that WS-C implementation (if the
category binds) does not re-litigate shape questions under quota pressure.

## Problem statement

Episodes carry per-topic goals; nothing carries what the session is ultimately *for*.
The ac193334 evidence (design/04 row 5): the owner's intent re-scoped repeatedly across
six days, and a reader mid-session cannot prioritize conflicting threads without knowing
which intent is current — an **orient**-need failure. The search-recoverability null
hypothesis applies with full force: the intent is in the transcript, in the owner's own
words, so the deletion test must show what breaks when the frame is absent, not merely
that restating it is pleasant.

## Scope — what we touch

Pass 0 ontology emission (intent extraction is a reading task, not a rendering one),
`design/03-checkpoint-output-contract.md` (residency, if validated), and the rendering
surface of the episode track. Not the corpus — probes arrive through normal triage.

## Rationale — the content definition

The intent frame is three things, in decreasing importance order:

1. **The current intent** — the outcome whose achievement would let this session end,
   in one line. Not a summary of activity: a success condition. The ac193334 failure
   shape is a checkpoint that knows everything about bub task #17's state but nothing
   about whether #17 still matters after the owner re-prioritized to Raft work.
2. **Supersession lineage** — when intent is restated, the old intent is not deleted;
   it is superseded. The ontology carries `superseded-by` edges between intent versions
   with seq provenance, so the reader never has to adjudicate between two plausible
   current intents — the exact conflict-resolution failure the category exists to
   prevent. Only the current intent and one-line deltas of what changed are budget
   residents; the full lineage is manifest-grade bookkeeping.
3. **Priority conflicts made explicit** — when the owner states two things that pull
   against each other (quality first vs. ship the experiment), the frame names the
   ordering the owner actually gave, verbatim-pinned where paraphrase loses force.

What the frame is NOT: a session summary (episodes already carry state), a task list
(open-loops, category 7), or owner preferences (rejected candidate 10). The deletion
test's sharpest form here: delete the frame — does the reader pick the wrong thread
when two episodes compete? If episodes implicitly carry intent well enough that nothing
breaks, the category dies at WS-B regardless of how orienting it feels.

## Ontology structure

- Intent nodes with `superseded-by` edges; each edge carries the seq of the restating
  owner message and a verbatim pin candidate.
- Episodes bind to the intent they serve; an episode whose intent was superseded reads
  differently from one whose intent is live — this binding is the mechanism by which
  the frame changes action rather than decorating the checkpoint.
- JEV typed predicates detect restatement (`verify(intent_restated)`,
  `choose(current_intent)` over candidates) — typed judgment, never generative scanning.

## Rendering options (experiment arms may compare)

- **A**: one-to-three-line `# Intent` section atop the checkpoint (maximally visible,
  costs its line even when intent is stable).
- **B**: intent as a header line inside the episode track, zero extra section cost,
  but subordinate to per-topic noise.
The v2 line is 360 tokens either way; the arm choice is a WS-B parameter, not a
pre-decision here.

## Verification

- The frame changes thread choice: probes where two open episodes compete and the
  correct action depends on which intent is live; insertion arm passes, deletion arm
  fails. If both pass, episodes carry intent implicitly and the category is inert
  (falsifier: `incident-real, behaviorally inert`).
- Supersession is unambiguous: a probe whose transcript contains a restated intent
  must never find the consumer acting on the stale one.
- WS-A grounding: incidents exist where re-prioritization against a restated owner
  intent actually occurred in the frozen transcripts — quoted by seq, not inferred.
- Budget: rendering fits inside the 360-token v2 line as ceiling, never fill target.

## Review

Pending — this design is pre-experiment scaffolding; its claims bind only through the
goals/03 validation chain.
