# 10 — Environment/config facts: state with verification handles

## Status

draft

(pre-experiment — binding only on WS-A/WS-B validation per goals/03)

## Goal

Design the content shape, ontology structure, detection, and rendering of
environment/config facts — design/04 category 9: service states, versions, topology —
facts, not reflexes. The measured defect is a shape misfit: I-NORM instincts force
facts into reflex shape (WS2 audit).

## Problem statement

Facts about the world (lockfile says 22.7, live runs 22.8; the staging service is
down; the quota window resets at 5h boundaries) are not rules about action. Forcing
them into trigger/reflex form invents choreography nobody acts on, and — worse —
drops exactly what makes a fact useful: WHEN it was observed and HOW to re-verify
it. Design/03's verdict definition already names the legitimation path: a fact earns
residency when sources conflict so search alone cannot resolve precedence (lockfile
vs. live), or when the agent would never think to search. Everything else is
recoverable-by-search and must stay out — the search-recoverability null hypothesis
bites hardest on this category because facts are the most searchable content class
of all five.

## Scope — what we touch

Instinct mining (the shape-misfit repair: facts stop being forced into reflex shape),
checkpoint layout, JEV predicates. The interaction with category 6's form question
is real: if facts un-misfit from instincts, the instinct track's composition changes.

## Rationale — the content definition

An env-fact record is `(fact, observed-at seq, verification handle)`:

1. **Staleness is checkable rather than assumed** — the central design claim. A fact
   carrying its verification handle (the command or probe that re-checks it) turns
   expiry from a premise-guessing game into an executable test. This is the ontology
   enhancement no other category has: the fact's lifecycle is not authored, it is
   COMPUTED at read time.
2. **Conflict precedence is the residency test** — a fact whose sources agree is a
   searchable fact and stays out of the budget regardless of importance; a fact
   whose sources conflict (or whose truth changed mid-session) earns residency with
   the conflict named. This is design/03's verdict legitimation applied to facts,
   and it keeps the category narrow enough to fit 240 tokens.
3. **The instinct boundary**: a fact that teaches a lesson is an instinct (never-uv
   is a rule, not a fact); a fact that situates the agent is env-knowledge (uv is
   broken in this environment is a fact). The WS2-documented misfit is authored
   facts wearing instinct clothes; the repair is extraction into fact shape, and
   the deletion test then decides whether fact shape earns residency at all —
   collapse-back-into-instincts is an admissible experimental outcome (goals/03
   falsifier 6).

## Ontology structure

Fact nodes with verification handles and observed-at seqs; conflict edges where two
sources disagree (the conflict is first-class — it is WHY the fact is resident).
Detection: JEV typed predicates `verify(environment_state_observed)`,
`verify(source_conflict_on_fact)`, plus deterministic version/service-string
extraction validated against samples.

## Rendering

Compact tuples, verification handle inline; v2 line 240 tokens ceiling. Trim position
below open handles — a stale fact is worse than no fact, so eviction pressure should
prefer dropping facts over carrying them unverified.

## Verification

- The conflict test: probes where live-state and recorded-state disagree and the
  correct action depends on the precedence; insertion arm resolves correctly,
  deletion arm follows the stale source.
- Shape-misfit repair is real: I-NORM-family cases improve or hold when facts leave
  reflex shape — a regression here means the misfit was load-bearing and the design
  premise is false.
- Verification handles are used: measured by whether consumers invoke the handle
  rather than trusting the fact blindly (probe-side behavior, not just presence).
- WS-A grounding: re-probing incidents — the same environment fact re-established
  after compaction — quoted by seq.

## Review

Pending — pre-experiment scaffolding.
