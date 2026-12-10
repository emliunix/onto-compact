# 01 — Calibrate the compaction rubrics against measured ablation — CLOSED-GREEN

## Goal

Calibrate the compaction rubrics — the frozen golden rubric and the L2 corpus built
from it — against what the compaction output actually should be, using segmented
ablation of the already-landed checkpoints as the measurement. The epic decides which
content is genuinely key information of the output (what the next acting model cannot
recover by searching history) before any pipeline step is re-tuned, so the pipeline is
calibrated toward writing output that survives measurement, not output that flatters a
vocabulary-matched rubric.

Source: owner direction on 2026-12-02 in the calibration thread (session `6b6024e0`),
following the m2b live replay evidence in `worklog/evidence/ac193334/replay-m2b-report.md`
— where the only chain that reached the checkpoint body was projection → over-wide JEV
pool → Cold Pass 2 → budget trimming, and where 23% of the model-visible budget went to
a slim manifest that scoring strips, while instincts spent roughly half their tokens on
why/applies/re-check boilerplate.

## User requirements — anchored root

1. "it makes no sense to compact to that large things. the output budget control
   should play its role. And we take the time to consider how we organize our output
   layout that gets our ontology projected to it. So we have the valuable things
   kept." — what is valuable: "instincts, rules, insights, key facts w/ ref."
2. "are they measured to be real key info of compaction output? and how much they
   occupy the output, did we let too much go" — and "the grouping/dedupping,
   generalization is one way of the more abstract thing of: abstraction, or say,
   extraction of insights"
3. "even though some may look vital, they might not be important in the compaction
   output, cause agent can search history sessions when they explore"
4. "Can we define to make compaction output useful, what should it be?"
5. "Is it better it's verification only and our output happen to output such content
   and not to deliberately test output" — the handle/verdict reading is a way of
   auditing generated output, never a new output format or a pass condition taught to
   the writer.
6. "the main work is to construct the proper pipeline and calibrate it to do so"
7. "we need to update our rubrics by inspecting what the compaction should be and
   calibrate our final rubrics to it … with some compaction segmented and each
   ablation tested"
8. "lay out a new goal file to plan the sequence of next moves"

## Design files

- design/01-onto-compact.md (pipeline being calibrated)
- design/02-eval-methodology.md (measurement method being calibrated)
- design/03-checkpoint-output-contract.md (to be authored in WS1 — the normative
  definition of what the output should be, frozen once it lands, before rubrics or
  pipeline change)

## Workstreams

The order is load-bearing: each workstream produces the evidence the next consumes.
WS2 and WS3 are independent of each other and may run in either order or in parallel.
Nothing in WS4–WS6 starts before WS3 reports measured numbers and WS1 is frozen.

### WS1 — Output contract (design, no code, no model spend)

Author design/03-checkpoint-output-contract.md defining the reader (the model about
to act, not a knowledge graph), the two legitimate residents of the output budget —
**handles** (minimum addressing that lets a search begin: task id, worktree root, seq
range) and **verdicts** (situation → action → which source overrules which → expiry
condition, one seq) — and the deletion test: a line is a verdict only if deleting it
makes the next action wrong despite available search, because it either never occurs
to the agent to search or the searched sources conflict. Facts, narratives, full SHAs,
and closed-episode prose are presumed recoverable by search unless a measurement says
otherwise. Reviewed before use, then frozen as the yardstick WS2/WS5 apply.

### WS2 — Rubric audit against the contract (read-only reclassification)

Re-read every entry of `worklog/evidence/ac193334/golden-rubric.json` (24 anchors, 29
buried instincts) against the WS1 contract and classify each three ways: **verdict**
(must live in the output), **handle** (output needs only enough addressing to start
the search), or **searchable-fact** (output need not carry it at all). The three-way
split replaces an earlier two-way framing because longitudinal evidence shows
`session_event_read` was never invoked post-compaction — search is a capability, not
an observed habit — so some facts earn a handle even when they do not earn their full
text. Dispositions follow the existing triage discipline: entries contradicted by the
contract are `stale_rubric` candidates carrying before/after tuple, quoted evidence,
and derivation — never changed because a model disagreed. Output: audit report at
worklog/evidence/ac193334/rubric-audit-ws2.md. The golden rubric itself is not
rewritten here.

### WS3 — Segmentation of landed checkpoints (deterministic, no model spend)

Segment the three already-landed checkpoints — native baseline `seq 4548`, m2b Hot,
m2b Cold under `worklog/evidence/ac193334/` — into ablatable units: instinct core
reflexes, instinct boilerplate (why / applies-while / re-check-when / refs), verbatim
pins, open-episode handles, closed-episode stubs and narratives, cross-episode
dependency lines, next steps, and the slim manifest. Measure the token share of each
unit against the 6000-token budget and against what scoring actually sees (the
manifest is stripped before grading). Emit the segmentation table plus one checkpoint
variant per ablated unit, written to a **new** directory — the frozen evidence dirs
are never overwritten. This answers "how much they occupy the output, did we let too
much go" with numbers, and its per-unit shares also expose the unreasonable
cap-truncation already observed in verbatim pins (only 2–3 of 20+ pins reached the
body).

### WS4 — Ablation measurement (consumer-model probes, cost-capped and quota-gated)

Mount each ablated variant into the L2 cached-prefix harness and grade structured
`submit_decision` outcomes deterministically — measurement, not a promotion gate.
Hypotheses under test: ablating searchable-fact segments costs little because the
agent can recover them by exploring; ablating verdict segments breaks situational
decisions; ablating boilerplate is cheap or free; ablating handles is cheap only where
the fact itself is easily found. To keep cost bounded, run a stratified probe subset
rather than the full corpus — a fixed slice per family (anchors / instincts /
anti-dogma / cross-episode), k=1 for measurement, reserving k=3 stability for the
recalibrated corpus in WS5/WS6. Uses consumer models **only after the zcode quota
window is re-verified**; a closed window or HTTP 429 parks the workstream with no
retries. Output: outcome matrix per variant × probe family, written next to the
segmentation artifacts.

### WS5 — Rubric calibration from measurements

Using the WS2 audit and the WS4 outcome matrix, produce the calibrated rubric and
probe-corpus v3 (the measuring instrument — the ablated variants themselves are
measured stimuli under worklog/evidence/, never corpus entries): verdicts dominate; exact-anchor probes whose answers are searchable facts
become handle-level probes (the output must carry the seq/task/worktree addressing,
not the SHA itself); entries the measurements prove unrecoverable in practice despite
being searchable in principle are re-promoted toward verdict. Entries proven safely
recoverable are demoted or retired. Refresh the SHA-256 drift lock with the recorded
triage disposition in one command, per existing governance. The calibration never
teaches the pipeline to write to the rubric — the rubric measures whether the
pipeline's independent output happens to carry what is needed.

### WS6 — Pipeline calibration (only after rubrics settle)

Calibrate the chain that actually wrote the m2b checkpoints — Cold Pass 2 and the
budget allocator in `serializeCheckpoint` — toward the measured contract: Pass 2
collapses searchable facts into one-line handles and writes only verdicts in full; the
budget yields the model-invisible manifest and closed-episode narrative before
touching any verdict. Verified by regression replay plus the recalibrated L2 suite —
a fresh replay, never a re-run or mutation of the frozen m2b evidence.

## AC coverage matrix

| Requirement | Covered by |
|---|---|
| output budget control plays its role; output layout projects the ontology (1) | WS1 contract; WS6 budget-allocator calibration |
| valuable things kept: instincts, rules, insights, key facts w/ ref (1) | WS1 contract definitions; WS2 three-way classification |
| measured to be real key info; how much they occupy the output; did we let too much go (2) | WS3 segmentation token-share table; WS4 outcome matrix |
| grouping/dedupping as abstraction / extraction of insights (2) | WS1 verdict definition; WS6 Pass 2 calibration |
| some vital-looking content is unimportant because the agent can search history (3) | WS1 deletion test; WS4 searchable-fact and handle ablation hypotheses |
| define what compaction output should be to be useful (4) | WS1 design/03-checkpoint-output-contract.md |
| verification only — output happens to carry the content, never taught to it (5) | WS5 corpus governance; design/02-eval-methodology.md grading discipline |
| construct the proper pipeline and calibrate it (6) | WS6; design/01-onto-compact.md |
| update rubrics by inspecting what compaction should be, segmented ablation tested (7) | WS2 audit; WS3 segmentation; WS4 ablation; WS5 calibrated rubric + corpus v3 |
| lay out a new goal file for the sequence of next moves (8) | this file |

## Worklog

- worklog/rubric-calibration.md
