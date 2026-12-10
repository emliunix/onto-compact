# 09 — Session lexicon: coined terms as search ignition

## Status

draft

(pre-experiment — the weakest candidate; density scan measured ~0 explicit coining events per 100k tokens, and goals/03 names it the expected WS-A kill)

## Goal

Design what a session lexicon would be IF incidents exist — design/04 category 8 —
so that the WS-A kill-or-keep decision is made against a designed artifact, and so
that a surprising keep verdict does not stall for lack of a shape.

## Problem statement

WS7 measured that retrieval succeeds only via keyword ignition: search cannot start
for unnamed concepts. Coined terms, host nicknames, project codewords are the tokens
a searcher needs but cannot guess. The counter-evidence is strong: explicit coining
is rare in the measured sessions (~0/100k), native production spends ≈0 here, and
terms plausibly ride inside existing handles for free. This design therefore carries
an unusual burden: its primary job is to define what evidence would DISTINGUISH a
lexicon-worthy term from a handle-riding one.

## Scope — what we touch

If validated: handle rendering (the likeliest home) or a minimal alias section. The
60-token v2 line already prices it as marginal.

## Rationale — the content definition

A lexicon entry is `(term → canonical referent, one-line gloss)`. The design
hypothesis, stated so WS-B can kill it cleanly:

1. **The alias map is keyword infrastructure, not knowledge.** The entry teaches
   nothing; it connects a token the user says to the entity the transcript uses.
   If the term and the referent co-occur in the transcript often enough, search
   needs no help — the lexicon's value exists only in the gap between owner
   vocabulary and transcript vocabulary.
2. **The handle-riding null hypothesis.** Handles already carry distinctive literals.
   A term that appears inside a handle it names needs no second residency. The
   measurable distinction: a lexicon entry is needed exactly when the term's referent
   is NOT otherwise checkpoint-resident (no handle carries it) AND the term is the
   owner's search word. Both conditions are checkable deterministically, which makes
   this the cheapest category to audit in WS-A.
3. **Cost asymmetry favors inclusion-at-margin**: at 60 tokens the category is nearly
   free, which means the deletion test must be MORE sensitive, not less — small-cost
   content with small benefit is noise-floor invisible, and noise-floor invisible
   content does not earn residency (goals/03 falsifier 2).

## Ontology structure

Entity alias map: term → canonical referent, pure keyword-ignition support for the
handle design. Detection: explicit introduction patterns ("we call it X", "X = ",
nicknamed hosts) plus owner-term/transcript-term vocabulary divergence, both
deterministic-friendly.

## Verification

- The distinguishing measurement: probes where the owner uses a coined/nickname term
  and the correct retrieval target is named differently in the transcript. Insertion
  arm finds it, deletion arm fails — anything else kills the category.
- Handle-riding audit: for each candidate term, is the referent already carried by
  a handle? Terms that pass this test are EXCLUDED from incident counts.
- If WS-A finds zero qualifying incidents (the expected outcome), the category is
  recorded rejected-with-reason in design/04 and this file is superseded by that
  record — an honest death, not a failure of the design.

## Review

Pending — pre-experiment scaffolding, expected to die at WS-A.
