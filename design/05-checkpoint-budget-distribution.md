# 05 — Checkpoint budget distribution inference

## Status

reviewed

## Goal

Propose the token-budget distribution across checkpoint content categories — existing
and the design/04 experiment set — inferred empirically from compaction messages found
in DSH session transcripts on disk, as a working prior that skips the full measurement
cycle for now. Owner direction 2026-12-03: "we may need to make budget room for those
content, we can just propose a budget distribution value (and skip the test for now),
that can be inferred from scanning compaction messages exists on disk transcripts of
dsh."

## Problem statement

The design/04 category expansion needs budget room inside the ~6k checkpoint cap, but
no principled allocation exists: current shares are emergent accidents of the writer,
not allocations (WS3 measured boilerplate at 45–50% of instinct spend and the slim
manifest at 23% of total — neither is a value judgment anyone made). Choosing a
distribution requires evidence about how much information each content class actually
carries in practice. Two failure modes to avoid: (a) treating production density as
value — the deletion test already proved these diverge (flat baseline spends 62% on
closed narrative whose deletion is free); (b) circular inference — onto-compact's own
checkpoints encode our unproven allocation choices, so they cannot arbitrate.

## Scope — what we touch

`design/03-checkpoint-output-contract.md` (budget table), the trim hierarchy and
allocator in `docs/modules/core/` eventually. The scan itself is a deterministic
worklog-level analysis producing a distribution table; this design governs how the
inference is made and how much weight it may carry.

## Rationale

The inference rests on a corpus triad that cancels each other's biases:

1. **Native compaction-basic summaries** — what a production monolithic summarizer
   actually preserves when given a real session. Bias: reflects summarizer habit and
   prompt skeleton, not value. Availability constraint measured 2026-12-03: the local
   inventory (`worklog/evidence/heldout/candidate-inventory.local.json`, 163 archives)
   carries compaction markers in the schema (`compactedSummaryUserMessages`,
   `compactionStarts`) but the count of usable native compactions is small — earlier
   fixture selection found exactly one (`bf2f8857`). The scan must re-verify per
   archive rather than trust the zero-count quick check, since the markers exist
   per session object.
2. **onto-compact's own generations** (m2b → iter3, 15+ checkpoints) — richest
   structure, but circular as value evidence; usable only as *cost* data: what
   categories cost at given density, not what they are worth.
3. **Session transcript content statistics** — the independent term: category-tagged
   density of the raw sessions themselves (how much dead-end discussion, how much
   open-loop interaction, how much intent restatement actually occurs per 100k tokens
   of transcript). Supply-side grounding: a category that barely occurs cannot need
   much budget regardless of value per occurrence.

**The inference rule**: budget share = production density corrected by measured value
multipliers. The value multipliers come from the already-frozen ablation evidence
(WS4/WS5a): narrative-class content gets its multiplier discounted (deletion was
free-or-better), verdict-class content is full-price, handles are priced at their
measured substitution cost. Where a design/04 category has no ablation evidence yet,
its prior comes from transcript density alone and is explicitly marked provisional.
Owner direction is to skip the validation test for now — therefore every number in
the distribution table carries an evidence-grade tag (ablation-backed / density-inferred
/ provisional) so nothing silent-hardens into law.

**Volume fallback**: if the native-compaction scan yields fewer than ~10 usable
summaries, the native arm is demoted to anecdotal comparison and the distribution is
inferred primarily from transcript density + existing ablation multipliers. The scan
report must state which branch fired.

## Verification

- Deterministic scan artifact: `worklog/evidence/budget-scan/report.md` with per-source
  counts, extraction method, and the resulting distribution table with evidence-grade
  tags — reproducible by re-running the scan script against the same archives.
- The distribution lands in design/03 as a budget table where every row names its
  evidence grade; provisional rows carry expiry (revisit after the design/04 category
  experiments produce real ablation data).
- The ratchet gains no new invariants from this design until goals/03 WS-D records
  ablation grades for the provisional rows. The observable set is `INV-01`..`INV-06`,
  declared by `INVARIANT_IDS` in `tests/checkpoint_invariant_scan.py` and
  `packages/dsh-plugin/src/invariants.ts`. An id outside that set, introduced from
  this allocation while that graded table is still unlanded, is the failure —
  allocation enforcement before validation would be unmeasured law. Design/03's
  opt-in ceiling enforcement, off by default, is not such an id.

## Review

Owner-approved 2026-12-04 (verbal ruling, recorded by the coordinating session): the
scan is complete, the volume-fallback branch fired as designed (2 usable native
compactions < 10), and the v2 distribution
(`worklog/evidence/budget-scan/distribution-table-v2.json`, arithmetic in
`re-derivation-note.md`) is the working prior. What deliberately remains open is not
this design but its downstream bookkeeping: provisional rows expire when goals/03's
category experiments produce real ablation data, and the graded budget table lands in
design/03 at goals/03 WS-D — not before, because rows cannot bind before the
experiments that grade them.


## Amendment (2026-12-04): manifest-free budget basis

The slim-manifest row is eliminated, not reduced: design/03's journal-manifest
amendment moves all pipeline metadata into `plugin:` journal records at zero
model-visible cost. The budget table therefore distributes the full ~6k across CONTENT
categories only. The scan's manifest row (19.4%) and structural row (0.9%) leave the
table; the freed ~20% revises the allocation math — new categories no longer need
donor cuts of the same size, and the verdict-core cut (−312 in the scan table) is
reopened: with overhead gone, verdicts can hold their current share while the design/04
categories are still funded. The distribution table is re-derived on this basis before
implementation.

Falsification witness: this amendment is false if any post-amendment replayed
checkpoint still carries manifest-shaped pipeline metadata in its model-visible text,
or if the metadata fails to round-trip out-of-band. The checks that observe exactly
that are `tests/journal-manifest.test.ts` (sibling-artifact round-trip, content-only
budget accounting) and the flipped INV-05 scan in `tests/test_checkpoint_invariants.py`
(manifest absent from checkpoint text), run over the post-amendment generations in
`tests/data/checkpoint-invariant-baselines.json`. If either fails green-to-red on a
new generation, the basis reverts and the v2 table is void.
