# 11 — Category evaluation architecture: one addition at a time

## Status

draft

## Goal

Fix the measurement architecture for the goals/03 category experiments before any
quota is spent: how the five candidate categories are evaluated relative to each
other, what a unit of evidence costs, which comparisons are shared, and which
confounds are accepted versus controlled. Trigger: owner question 2026-12-04 — "We
eval one addition per time or what?" — which goals/03 answers only implicitly.

## Problem statement

Five categories times three-plus arms times k-screens is a combinatorial spend
explosion if run naively, and an attribution mess if run jointly. The design space:
(a) joint insertion — all categories in one checkpoint, one experiment: cheapest,
but a null result is unreadable (which category failed?) and a positive result is
unattributable (which category worked?); (b) fully independent evaluation — every
category its own control: cleanest, but the control is the most expensive repeated
element and identical controls differ only by noise; (c) sequential cumulative —
validate then stack: fastest convergence, but each layer inherits the previous
layer's authoring defects and later categories are measured against a moving
baseline. None is acceptable as stated; the architecture must be a deliberate
composition.

## Scope — what we touch

goals/03 WS-B's execution plan (this design binds it), the evidence directory layout
under `worklog/evidence/category-ablations/`, and the budget order of operations.
Not the per-category content shapes — design/06..10 own those.

## Rationale — the architecture

**Ruling: one addition at a time, independent insertion against a shared same-day
control.** Each category is evaluated as its own experiment: control arm (no new
categories), insertion arm (this category only, ideal-authored per the goals/03
authoring assumption), deletion arm (the insertion arm's checkpoint with exactly
the inserted lines ablated byte-for-byte). No stacking, no joint insertion. The
reasons:

1. **Attribution is the entire point.** The deletion-test epistemology is a marginal
   contribution test; marginal contribution is undefined without a fixed baseline.
   A joint experiment can at best answer "do the five help together" — a question
   nobody asked, because each category must individually earn or lose its budget
   line (design/04's adoption rule is per-category).
2. **The control is shareable because it is category-independent.** The no-new-
   categories control measures the same artifact regardless of which insertion arm
   it is compared against, so one control chain per day serves every category
   screened that day. This halves the naive cost without confounding anything —
   the pairing that matters (insertion vs. deletion vs. control) stays same-day.
3. **Dead-end forms are parallel insertion arms, not sequential experiments.**
   Forms 1/2/3 are mutually exclusive renderings of the SAME content; they are one
   category evaluated in one experiment with three insertion arms sharing the
   control and the deletion discipline. Cost is bounded by the incident-ordered
   screen: categories screen in descending WS-A incident order and the first
   uninterpretable chain stops the matrix (goals/03).
4. **Screen-then-bind amortizes the expensive tier.** k=1 screens kill cheaply;
   only survivors pay k=3. A category killed at screen costs one insertion chain
   plus its deletion arm plus a control share; a category bound at k=3 costs
   roughly 4–6 chains total. Whole-matrix worst case is bounded before the first
   chain starts — the budget order of operations below.
5. **Interaction effects are accepted, honestly.** Categories plausibly interact
   (intent frame changes thread priority, which changes which open-loops matter;
   env-facts leaving instinct shape changes the instinct track's composition).
   These are second-order and below the measured noise floor at any affordable k —
   chasing them would spend the entire quota budget measuring noise. Accepted as a
   documented limitation: if a category's marginal attribution contradicts its
   later joint behavior, THAT is the interaction measurement, run once, a
   posteriori, never as a standing arm.

**The immutability rule.** All insertion arms for a category within one experiment
use the same ideal-authored content, harvested from WS-A incidents at a fixed
quality bar. Content quality is not a treatment variable — letting it vary makes
arms incomparable. If the first authoring is defective, the experiment is void and
re-authored, not interpreted.

## Cost accounting (order-of-operations budget)

Per category at k=1 screen: 1 shared-control share + 1 insertion + 1 deletion ≈
2–2.5 chain-equivalents (control amortized across the day). Per category binding
at k=3: ×3 on insertion and deletion. Dead-end forms: 3 insertion arms instead of
1, same control. Five categories, worst case (everything survives to k=3, dead-end
full form matrix): ~30 chain-equivalents. Kill-early expectation (lexicon dies at
WS-A, one or two die at screen): ~12–18. A parked 429 voids the day, not the
experiment — controls are cheap exactly because they are re-runnable.


## Parallelism doctrine (owner ruling 2026-12-04: requires massive parallelism)

Wall time, not token cost, is the binding constraint on iteration speed — measured:
~25–40s per probe amortized at concurrency 3, 22–30 min per full heldout chain,
~29 min per home chain. The eval design therefore treats parallelism as a first-class
resource to maximize, bounded by exactly one scarce resource: the zcode quota window.
The doctrine has three levels:

1. **Probe-level parallelism is the cheapest wall-time lever and must be exploited
   first.** Probes within a chain share the checkpoint prefix (92–99.7% cache-read
   measured), so raising intra-chain concurrency costs almost nothing in tokens while
   dividing wall time directly. The harness default of 3 is a conservative accident,
   not a measured optimum — the ceiling is wherever provider parallelism limits or
   error rates actually bite, and finding it is a measurement task, not a guess.
2. **Chain-level parallelism is quota-limited, not morality-limited.** The max-2 rule
   exists because the 6-chain burst produced 429s that poisoned measurements — the
   rule protects data validity, not the provider. A chain that hits 429 and backs
   off WITHOUT consuming its results is expensive but not invalid; a chain that
   interprets 429-degraded results is invalid at any concurrency. The correct
   architecture is therefore a lane scheduler: N chains queued, parallelism as high
   as the quota window allows, automatic backoff-and-requeue on 429 (re-running the
   affected probes fresh, never patching partial results), park only when the window
   is exhausted. This replaces "max 2, sequential preferred" as the operating mode
   once the scheduler exists — the rule survives as the fallback when scheduling is
   manual.
3. **Experiment-level parallelism is free wall time.** Independent chains (different
   categories, different corpora) share nothing but quota; the scheduler interleaves
   them so one experiment's replay wall overlaps another's grading wall. The WS-B
   matrix's real bound is quota-tokens-per-window divided by tokens-per-chain, not
   chain count — the design's cost accounting (chain-equivalents) already prices this
   correctly; parallelism only compresses the wall time the same tokens are spread
   across.

What parallelism must never do: change the inferential unit. Same-day pairing, k=1
screen → k=3 bind, insertion/deletion byte-exactness, and the noise floor are
properties of the measurement, not the schedule. A scheduler that trades validity for
speed is a defect regardless of wall time saved.

## Instrument lessons encoded as law (amended 2026-12-04, from the first three screens)

1. **Budget lines are measured in prompt tokens, never bytes÷4.** The estimate
   undercounts measured prompt tokens by 6–40% in every arm of the first three
   screens (measured across env-facts, dead-end, open-loops arms). A block that
   "fits" its v2 line by bytes÷4 may be 32% over it in reality (the open-loops
   block: 297 estimated vs 396 measured against a 300 line). Every arm-construction
   tool must price content in measured harness prompt tokens, and every prior
   "fits the line" claim is re-read on the measured basis: env-facts 130–182 of
   240 fits; dead-end forms 367/370/676 of 300 does NOT — the dead-end lines were
   already over budget before the experiment began, a fact the bytes÷4 estimate hid.
2. **The corpus retained-tail anchor is part of the instrument and can be false.**
   Open-loops discovered v3's tail anchor asserting three loop facts the transcript
   contradicts, byte-identical across v1-m16/v2/v3 and mounted corpora — meaning
   every ac193334 L2 reading to date ran under a partially false mount. Before any
   screen, the anchor's factual assertions about the experiment's subject matter
   must be transcript-pinned, and falsities recorded as instrument findings (a
   corpus revision concern, never silently patched).
3. **Screens must pre-prove their ceiling exceeds the band.** Dead-end's screen
   could not have cleared its band even with perfect content (ceiling 5 vs band 4)
   because most probes tested content the control already handled. Probe
   pre-screening against the control is mandatory: a probe the control already
   passes is dead weight, counted against the ceiling before any spend.
4. **Transcript-pinning is non-optional.** Across three stages: env-facts 4/6
   incidents failed re-verification, dead-end 1/3 void (the prune echo), open-loops
   1/3 void + 1/3 mis-attributed. WS-A incident records are leads, not evidence;
   evidence begins at the pin.

## Verification

- Executional: the WS-B evidence tree contains exactly one control per day, named
  as shared, and every insertion/deletion pair for a category differs ONLY in the
  inserted lines (byte-diffable — the deletion-arm exactness rule of goals/03).
- Attributional: every per-category verdict cites its own insertion-vs-control and
  insertion-vs-deletion deltas; a verdict citing a joint or stacked comparison is
  void.
- Cost honesty: actual chain-equivalents per category recorded in the verdict table
  against this design's bound; overrun requires a named cause.
- This design is false if: a joint-insertion pilot shows per-category attribution
  recoverable from joint data at lower cost — the pilot is admissible as a
  methodological probe but must be proposed and priced before running, not
  discovered mid-matrix.

## Review

Pending owner review.
