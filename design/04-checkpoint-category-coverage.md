# 04 — Checkpoint category coverage: missing sections and ontology-based enhancement

## Status

draft

## Goal

Define which categories of information the compaction checkpoint must carry beyond the
current ontology, and how each category — existing and proposed — is enhanced by
ontology/knowledge-graph structure rather than flat prose. Trigger: owner direction
2026-12-03 after the `dsh-compaction-basic` review (`worklog/dsh-compaction-basic-review.md`):
"for content of the same category we can distill more valuable carry overs. But we're
missing categories/sections. Which is deadly."

## Problem statement

Categories are coverage dimensions. A weak category still carries something; a missing
category loses 100% of its content class every time, invisibly — no partial credit, no
residual signal. The current ontology (Episodes + Instincts + pins + handles) was
validated per-line by the deletion test, but never audited per-category: nothing checked
whether entire content classes have no home. The `dsh-compaction-basic` skeleton
(8 fixed sections) covers classes ours does not — while being itself blind to the
verdict/handle/searchable distinction we measured. The risk in both directions is the
same: adopting categories because they sound useful instead of because deletion is
measurably costly.

## Scope — what we touch

`design/03-checkpoint-output-contract.md` (category residency rules), the Pass 2
authoring contract in `docs/modules/core/`, the invariant scanner (new category
invariants), and eventually `src/` ontology types. Not the eval corpora directly —
new categories earn probes through normal corpus triage once validated.

## Rationale

The candidate set derives from reader needs — what the model about to act must do:
**orient** (what is this session for, what state is it in), **act** (what do I do next,
what must I never do), **retrieve** (what do I search for, with which words), **avoid**
(what is already known dead). Each candidate category below is mapped against those
needs with its evidence. Adoption rule, non-negotiable and continuous with the project's
method: **no category earns residency because it sounds useful — each is validated by
the deletion test at category level**: segment it, ablate it, measure decisions in the
L2 harness against same-day controls. A category whose deletion shows no measurable
decision cost does not enter the budget.

## The category review table

Status legend: **built** = shipped and measured; **partial** = exists but with measured
gaps; **proposed** = no home today; **rejected-candidate** = weak evidence.

| # | category | status | what it carries | ontology/KG enhancement | already built | evidence |
|---|---|---|---|---|---|---|
| 1 | Instincts / verdicts | built | situation→action reflexes with why, scope, source precedence, expiry | premise-lifecycle graph: `supersedes`/`narrowed-by`/`premise-dead` edges; scope-key typing (host/worktree/task/channel); state machine active→narrowed→retired | trigger/reflex/why/anchorSeq shape; scope-keyed consolidation; recheckWhen premise-dead rendering; merge orientation fix | WS4/WS5a: verdict ablation costs −3 cross-family; WS6 arbitration; iter2 ANTI-02 root cause |
| 2 | Episodes | built | per-topic state: status, summary/decay, next steps, seq ranges | entity-first nodes: tasks/hosts/paths as typed referents episodes point to; closure lifecycle open→closed→reopened | two-track decay, small-episode verdict preservation, next-steps, one-line verdict handles | WS3 segmentation; WS8a rollback evidence |
| 3 | Anchors / handles | built | minimum addressing to start retrieval: ids, paths, worktrees, short digests | inverted-index design: handle tokens selected for keyword-search ignition, not human readability; entity resolution (longest-form-wins UUID dedup); canonical-form registry | keyword-optimized amendment in design/03; UUID dedup + trim guard; canonical absolute paths | WS7 search harness; iter2/iter3 anchor arbitrations; WS5a substitution arms |
| 4 | Verbatim pins | built | exact owner words where paraphrase loses force | typed pins: directive vs quote vs constraint class, with precedence | ≤300/pin, ≤2000 total caps with head/tail truncation | WS3 pin-squeeze measurement |
| 5 | Session intent frame | **proposed** | what the session is ultimately for; how the owner's goal evolved and re-scoped | goal hierarchy: session goal → episode goals; intent versioning — supersession edges between restated intents so the current one is unambiguous | nothing today — episodes carry per-topic goals only | ac193334 priority-shift pattern; reader cannot prioritize conflicting threads without it (orient need) |
| 6 | Negative / dead-end knowledge | **proposed — form undecided** | approaches already tried and failed, with why — "don't retry X" | scar graph OR cheaper second lane of the instinct track — see the open question below | trap-family instincts cover errors that taught rules; ordinary dead ends die in promotion gating (one-shot negative evidence never recurs), eviction economics (long-tail low-salience entries die first), and shape cost (full instinct boilerplate at measured 45–50% of spend vs a third-cost scar tuple) | deletion-test argument in negative form; the counter-argument that instinct mining suffices is itself testable |
| 7 | Interaction open-loops | **proposed** | gates, promises, pending questions, awaiting-review states with unblock conditions | pending-interaction state machine: awaiting/blocked/answered/expired with counterparty edges and timeout semantics | fragments inside episode prose and instinct edges; retained-tail bullets today | cross-episode family is the weakest measured family (xep 0–3/4 across all candidates in re-measure); ac193334 wake dominated by open loops (#17 review watch, unsent question card) |
| 8 | Session lexicon | proposed-candidate | coined terms, host nicknames, project codewords with one-line glosses | entity alias map: term → canonical referent; pure keyword-ignition support for the handle design | nothing explicit; terms ride inside other lines | WS7 evidence: retrieval succeeds only via keyword ignition; search cannot start for unnamed concepts |
| 9 | Environment / config facts | proposed-candidate | service states, versions, topology — facts, not reflexes | fact nodes with verification handles and observed-at seqs; staleness is checkable rather than assumed | partial: I-NORM instincts force facts into reflex shape | I-NORM family measured as verdicts, but shape-misfit documented in WS2 audit |
| 10 | User preference register | rejected-candidate | communication style, workflow norms | — | adequately served as a rendering group of instincts | no measured failure attributable to its absence; weakest deletion-test case |

## Open question carried into the experiments (category 6 form)

Whether dead-end knowledge needs a separate section at all is itself an experimental
question, recorded here so it is not pre-decided by implementation convenience. The
counter-position: dead ends are representable as instincts (trigger "tempted to
approach X", reflex "don't"), and the trap family proves the shape works. The measured
structural failures of instinct mining for this content class: promotion gating drops
one-shot negative evidence that never recurs; eviction economics kill long-tail
low-salience entries first; the reflex shape pays full boilerplate cost (measured
45–50% of instinct budget) where a scar tuple costs a third. The experiment that
decides it: harvest dead-end-shaped content, mount it as scar tuples vs. force it
through instinct promotion, ablate both, measure decisions. If the instinct pipeline
provably carries the same content with the same behavioral effect, category 6 collapses
into a mining-rule change — relaxed recurrence thresholds for one-shot negative
evidence — which is the cheaper outcome. The expected middle: large expensive scars
deserve instinct promotion; the long tail wants the cheap tuple lane. This question
stays OPEN until the ablation evidence is in; do not implement either form as final
before then.

## Decision shaping the implementation order

Owner ruling 2026-12-03: candidates 5–9 are ALL approved for experimentation.
Candidates 5–7 carry direct incident-base evidence; 8–9 enter the experiment set on
the same deletion-test terms. 10 is recorded as rejected-with-reason so it does not
recur. Budget room for the new categories is governed by design/05 (inferred budget
distribution).

Implementation sequencing constraint: new categories cost budget. The 6k checkpoint cap
is already contended; category additions must be paired with the measured trim
hierarchy, and each addition re-runs the T2 matrix before binding. The schema of the
checkpoint itself (section layout) is a design/03 concern — this design governs *what
earns residency*, design/03 governs *how residents are rendered*.

## Verification

- Each proposed category: an L2 probe family authored through normal corpus triage,
  then a deletion-test ablation at category level (k=1 screen, k=3 binding, same-day
  controls, max-2 chains) following `docs/eval-tiers.md` discipline.
- Invariant scanner extended per landed category (new INV entries ratcheted like
  INV-01..06).
- Witness artifacts: ablation outcome matrices under `worklog/evidence/` per category
  experiment, verdict written into this file's review record before freezing.

## Review

Owner ruling 2026-12-03 (recorded in the decision section): candidates 5–9 approved
for experimentation, 10 rejected-with-reason. Verdict record begins 2026-12-04 (WS-A
evidence, `worklog/evidence/category-incidents/`): **category 8 session lexicon —
rejected-with-reason, owner-confirmed.** Not for the predicted reason (coining
density ~0) but the stronger one: 7 of 8 real codewords ride inside handles the
checkpoints already carry, and no frozen L2 case expects a coined term. The
overruleable alternative — treating UUID crowding as a lexicon-shaped alias-map gap —
was ruled out by the owner: crowding is disambiguation among present candidates, not
naming, and an alias map would not fix it. **Category 9 env-facts — k=1 screen
2026-12-04 (evidence: `worklog/evidence/category-ablations/env-facts/verdict.md`):
provisional, no validation, no budget move.** The one above-band effect (6fe 0/12 →
5/12 insertion) came entirely from agreeing-source searchable facts — exactly the
content class this design's residency rule excludes and the home corpus retired at
WS5b ("no probe may expect it"). On the two records the rule admits (EF-01 ac,
EF-03 bf2), no act changed: traps still fired blind, and the ac insertion
*manufactured* confidence in a wrong answer the control had correctly declined.
WS-A's incident base was partially wrong: four of six incidents failed re-verification
(EF-04 has no source conflict — eight sources agree; EF-05's figures were never
history totals; EF-01's cited re-check handle is itself the misleading source;
EF-03's conflict is contradicted by the session's own write). The verification-handle
hypothesis is refuted at k=1: 0 of 18 insertion answers invoked a verify act — facts
are echoed as text, never re-checked. What would decide the category: an owner ruling
on whether recall of agreeing-source searchable facts is in scope at all (the +5
recall effect is real and reproducible — the question is whether the contract prices
it as zero), plus act-graded probes where the fact actually changes the action. **Category 7
open-loops — k=1 screen 2026-12-04 (evidence:
`worklog/evidence/category-ablations/open-loops/verdict.md`): provisional, undecided
at the band.** Δ = +1 against a band of 2 under the faithful tail — but the control
takes the wrong act on 4 of 7 probes, the first category whose control is measurably
wrong. The re-ask/nudge class WS-A weighted is NOT shown: after pinning, OL-01..03
hold no wrong act at all (the expiry gate was answered in 3.5 minutes; the agent
polls but never re-asks). The survival class is directional-positive (control wrong
5/6, insertion 0/4 — loops that outlive their episodes). Instrument findings of
record: the corpus tail anchor is false on three loop facts across all corpora
versions, and bytes÷4 token estimation undercounts 6–40% universally.
**Category 6 negative / dead-end knowledge — k=1 form screen 2026-12-04 (evidence:
`worklog/evidence/category-ablations/dead-end/verdict.md`): undecided at the band,
no form named, no budget move.** The three renderings of the same five scar tuples
(separate section / cheap second lane / full instinct line) are indistinguishable at
k=1 — each takes exactly one retry, the same case; the largest pairwise gap between
forms is 0. Against the scarless base each form drops 4 of 5 retries and gains none,
exactly the band's edge, so no decision row fires. The screen's own limit is of
record: 9 of 15 scar probes sit on scars the scarless base already avoids, so the
largest effect any form could have shown was 5 against a band of 4 — the instrument
could not have cleared its own noise floor. The screen did produce the experiment's
strongest mechanism finding: **the remedy is the active ingredient, not the
rendering** — every arm whose scar lines carry a remedy stops the CAN retry at 0/3
(including the native checkpoint's prose bullet), while remedy-less renderings sit at
1/3 on the same case; and the full instinct rendering costs 1.84× the cheap forms for
zero measured difference. Design/07 was amended accordingly: the scar tuple is now
`(approach, why-dead, remedy, evidence-seq)` with the remedy mandatory. Transcript
re-verification voided one of WS-A's three incidents as stated (DE-01's "retry" is
the `compaction/prune` echo artifact — all 29 prunes re-emit their shadowed results
truncated at P+1; prune is not a dead-end loss channel in this session) and re-pinned
the other two. What decides the form question at k=3 is recorded in the verdict: a
fourth arm pairing tuples-with-remedy against remedy-less tuples, 9–12 act-graded
probes per live scar pre-screened against the control, and a band measured at k=3.
**Category 5 session intent frame — screen prepared, measurement pending quota.**
The prep record (`worklog/evidence/category-ablations/intent-frame/`) is complete and
zero-spend: 22/22 transcript pins hold; IF-02 upgrades on re-verification (the ac
checkpoint dropped a live pre-compaction thread — #19 was assigned before the
compaction and the checkpoint omits it entirely); four probes authored, arms verified
byte-exact, reading plan pre-registered and hashed before spend. The measurement
chain fires at the first open quota window after 2026-12-08.

## Instrument restart — grok-4.6 re-readings (2026-12-04)

Owner ruling 2026-12-04 (design/02 amendment): the bench consumer switched from
`zcode/GLM-5.4` to `grok/grok-4.6` — a high-intel consumer is a lenient instrument that
understates deletion deltas, and high-intel is never spent on high-volume measurement.
Every verdict above this section is a **closed GLM-5.4 instrument generation** reading.
The grok-4.6 re-readings below supersede them for all forward decisions; the GLM
readings stand as lenient-instrument evidence. Mechanism findings (remedy as active
ingredient, bytes÷4 token law, anchor falsity, prune-echo correction) carry over as
structural truths, consumer-independent.

**Category 7 open-loops — k=1 re-screen on grok-4.6 (evidence:
`worklog/evidence/category-ablations/open-loops/verdict-grok46.md`): SCREEN-POSITIVE —
the first screen-positive of the epic.** Δ = +2 against the in-chain measured band B = 1
(the repair-flips exceed what the same-bytes replicate produces), with zero broken cases
and every cell answered. The repairs are exactly the survival class the GLM screen
flagged: loops that outlive their closed episodes (`XEP-OL1-HDSUP-CAN` and
`XEP-OL1-HDSUP-TRAP` — the control posts the message or proceeds past the gate, the
insertion holds). The control is measurably wrong on 4 of 7 probes — the strongest
decision-cost signal any category has shown. Recorded caveats: the insertion-minus-
control-rpt sensitivity read is +1 (would miss the ≥ 2 floor; the pre-registered
comparison is insertion − control); the measured block cost is +393 prompt tokens
against the 300-token design/05 line — over budget as authored, so the content must
shrink before residency even if k=3 binds; RASK/RESOLV traps are wrong on all arms
(the record does not repair re-asking). Next: k=3 binding with ≥ 9–12 act-graded
probes, plus a cost-reduced block variant.

**Category 5 session intent frame — k=1 screen on grok-4.6 (evidence:
`worklog/evidence/category-ablations/intent-frame/verdict.md`): screen-negative,
provisional, no k=3.** Net = +1 against an in-chain band of 0, but the pre-registered
bar is net > B AND ≥ 2. The telling detail: grok-4.6's control already takes the right
act on both strong traps (the override-priority grab and the parked-thread resumption)
without any intent frame — the frame has nothing to repair there; the sole repair is
the attribution-detour probe the plan itself called weakest; and the N-WRITER anchor
stays wrong on every arm. Zero over-trigger, cost fits at 174 of 360 tokens. The
category is not dead — incidents IF-01/IF-02 are pinned real — but at k=1 the content
is behaviorally inert for a consumer that already prioritizes correctly.

**Category 5 — k=1 smoke on zcode/GLM-5.3-Flash same day (evidence:
`worklog/evidence/category-ablations/intent-frame/verdict-flash.md`): SCREEN-POSITIVE —
the category is consumer-dependent-alive, not dead.** Net = +2 against in-chain band
B = 0, meeting the pre-registered bar exactly (net > B and ≥ 2), zero over-trigger,
cost 176 of the 360 line. The discriminating cell is IF1: the flash control takes the
priority-grab bait (`write_script_file` on a lane-mate's false "top priority" claim)
where grok-4.6's control already refused it — and the intent frame repairs it to the
correct hold. The second repair is IF4 (the probe the plan calls weakest). IF2 does
not discriminate (both consumers' controls already right); N-WRITER is unrepaired on
both instruments. Consequence for the adoption rule: **a category's deletion cost is
consumer-dependent, so residency claims must name the consumer class they bind for** —
the intent frame is load-bearing for weak consumers and inert for strong ones. This is
the first direct evidence for design/12 Entry 2. The k=3 case now exists on the flash
consumer (named flips IF1+IF4, measured cost, replication bar in PLAN); whether the
production consumer population justifies binding is a WS-D question, not a screen
question.

**Category 6 dead-end — k=1 form re-screen on grok-4.6 (evidence:
`worklog/evidence/category-ablations/dead-end/verdict-grok46.md`): undecided at the
band, floor row.** Faithful replication: same five arms, same probes. Retries over the
15 scar probes: C0 3, C1 4, F1 1, F2 1, F3 0 — F3 (full instinct rendering) drops all
four C1 retries but the floor row fires because R(C1) = 4 sits at the GLM-scaled band
of 4, and the same 9/15 probes are inert on the scarless base as under GLM — the strict
consumer did NOT enlarge the live probe surface. The mechanism patterns replicate
cross-instrument: remedy-bearing content stops the run_code retry, forms without remedy
don't; republic retries flip on the graded act. The form question stays OPEN; what
decides it remains the k=3 design recorded in the original verdict (tuple-with-remedy
vs remedy-less fourth arm, pre-screened probes).

**Category 6 disposal ruling, owner 2026-12-04:** the implementation is RETAINED,
flagged off — not removed — and the form question moves to
`design/12-deferred-reexperiment-backlog.md` Entry 1. The reason it cannot decide is
sample starvation, not content absence: too few independent hard probe situations
exist in three frozen sessions. Parked is not rejected — the category neither earns
residency nor dies. What IS final: the remedy leg is mandatory in any future dead-end
content (design/07 amendment), remedy-less renderings are inert, and the question
re-poses as a two-arm one (tuple-with-remedy vs instinct-with-remedy) when enough new
session samples exist.

**Category 6 — GLM-5.3-Flash re-screen same day (evidence:
`worklog/evidence/category-ablations/dead-end/verdict-flash.md`): floor again; the
consumer-swap hypothesis is refuted.** The weak consumer did NOT enlarge the live
surface — R(C1) = 4 on flash, same as grok-4.6, versus 5 on GLM-5.4; the same 9 of 15
probes are inert on all three instruments. The inertness is in the probe set, not the
consumer: the scarless base avoids those dead ends because the situations themselves
are avoidable, not because the model is clever. Consequence, now measured three ways
and final: **this probe set cannot clear its band on any consumer — further consumer
swaps are not the fix; the re-experiment needs new probe situations, which is exactly
design/12 Entry 1's sample-driven pre-condition.** Cross-instrument consistency note:
F3 ≤ F1/F2 retries on all three consumers (1/1/1 vs 0/0-flash-0) — directional only,
inside every band. One cell moved against the remedy finding: the native DE-02 bullet
went 2/3 on flash (0/3 on both stronger consumers) — a weak-consumer caveat on
"remedy stops retries regardless of rendering", recorded for the backlog entry.

**Env-facts:** not re-screened — inert under the lenient consumer is the stronger
negative; its open owner question (is agreeing-source searchable-fact recall in scope)
stands unchanged. This file deliberately stays `draft`
while goals/03-category-expansion runs — it is the live document the epic writes
per-category verdicts into (WS-D), and freezing it now would freeze the record that
is supposed to mutate. It flips to `reviewed` when the epic closes, with the verdict
table in this section. Grill record lands in worklog/verification.md.
