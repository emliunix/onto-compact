# 03 — Category expansion: approved candidates to validated budget residents — OPEN

Note: draft — authored 2026-12-04 from a dispatch by the rubric-calibration session, not
yet owner-reviewed. `design/04-checkpoint-category-coverage.md` stays `draft` while this
epic runs, and the dead-end *form* question stays OPEN until WS-B reports it.

## Goal

Take the five design/04 experiment categories — session intent frame, dead-end knowledge,
interaction open-loops, session lexicon, environment/config facts — from *approved for
experimentation* to *validated or rejected budget residents*, using the project's own
epistemology: a category earns residency only if its absence measurably breaks decisions
and its insertion measurably repairs them, at a token cost that fits the design/05 v2
budget line it would occupy.

The sequence is load-bearing and spend-ordered for VALIDATION: deterministic incident
evidence first (zero model spend), category-level ablation second (quota-gated),
activation last and only for categories that survived both. IMPLEMENTATION is decoupled
from validation by owner ruling 2026-12-04 ("validation gates usage, not implementation"
— implementation is cheap labor, validation is expensive truth): scaffolding (WS-C0) and
authoring (WS-C1) build in parallel with the evidence workstreams, behind feature flags
that stay OFF until a category binds. A category that fails validation is recorded as
rejected-with-reason so it does not recur — the same disposition design/04 gave
candidate 10 — and its implementation remains flagged-off dead weight only until WS-D
decides between removal and retention-for-later-evidence.

Source: dispatch 2026-12-04 from the rubric-calibration session (Lody session
`f4c68319`), following design/04's owner ruling that candidates 5–9 are approved for
experimentation and design/05's manifest-free v2 distribution
(`worklog/evidence/budget-scan/distribution-table-v2.json`, re-derived in
`worklog/evidence/budget-scan/re-derivation-note.md`). The quality ceiling this epic
starts from is `worklog/evidence/heldout/iter3-validation/iter3-report.md`: bf2 onto-hot
14/45 = 82% of native parity, with every pipeline-side loss closed and the residual
consumer-side. Category expansion is therefore a *coverage* claim, not a transfer claim,
and it must not be sold as the fix for the iter3 residual.

## User requirements — anchored root

1. "for content of the same category we can distill more valuable carry overs. But we're
   missing categories/sections. Which is deadly." — owner, 2026-12-03, recorded in
   `worklog/dsh-compaction-basic-review.md` and design/04's Goal. A weak category still
   carries something; a missing category loses 100% of its content class every time,
   invisibly.
2. "Owner ruling 2026-12-03: candidates 5–9 are ALL approved for experimentation.
   Candidates 5–7 carry direct incident-base evidence; 8–9 enter the experiment set on
   the same deletion-test terms. 10 is recorded as rejected-with-reason so it does not
   recur." — design/04. Approval is for experiments, never for residency.
3. "no category earns residency because it sounds useful — each is validated by the
   deletion test at category level" and "A category whose deletion shows no measurable
   decision cost does not enter the budget." — design/04's adoption rule, non-negotiable
   and continuous with the project's method.
4. "even though some may look vital, they might not be important in the compaction
   output, cause agent can search history sessions when they explore" — goals/01
   anchored root 3. Search-recoverability is the null hypothesis every candidate must
   beat, not a caveat.
5. "Is it better it's verification only and our output happen to output such content and
   not to deliberately test output" — goals/01 anchored root 5. The handle/verdict
   reading audits generated output; it is never a new output format or a pass condition
   taught to the writer. This binds WS-C.
6. "we may need to make budget room for those content, we can just propose a budget
   distribution value (and skip the test for now), that can be inferred from scanning
   compaction messages exists on disk transcripts of dsh." — owner, 2026-12-03,
   design/05. The v2 proportions are this epic's insertion targets; every `provisional`
   row expires when these experiments produce real ablation data.
7. "This question stays OPEN until the ablation evidence is in; do not implement either
   form as final before then." — design/04's dead-end form question. The form is an
   experiment output, never an input assumption.
8. "Each proposed category: an L2 probe family authored through normal corpus triage,
   then a deletion-test ablation at category level (k=1 screen, k=3 binding, same-day
   controls, max-2 chains) following `docs/eval-tiers.md` discipline." — design/04
   Verification.
9. "new categories cost budget. The 6k checkpoint cap is already contended; category
   additions must be paired with the measured trim hierarchy, and each addition re-runs
   the T2 matrix before binding." — design/04's implementation sequencing constraint.
10. Owner rulings 2026-12-03 (goals/02): output-token limits are 64k everywhere and "A
    truncation caused failure is pure waste of time/experiment work."; "L3 economics
    deferred — quality first; cache-hit metrics are an accepted missing factor for now."
    The measured zcode pair stays the replay default; concurrency and 429 discipline is
    `docs/eval-tiers.md` rules 2 and 4.

## Design files

- design/04-checkpoint-category-coverage.md (the candidate set, the adoption rule, the
  OPEN dead-end form question; its review record receives this epic's verdicts)
- design/05-checkpoint-budget-distribution.md (inference rule; the manifest-free
  amendment that makes the cap content-only)
- design/03-checkpoint-output-contract.md (residency and rendering; the deletion test,
  the trim hierarchy, INV-01..06 — unchanged by this epic until a category binds)
- design/02-eval-methodology.md (L0–L3 pyramid, deterministic grading, three-way corpus
  triage, drift-lock governance)
- design/01-onto-compact.md (the pipeline WS-C would change)
- docs/eval-tiers.md (standing T0/T1/T2 discipline, same-day pairing, noise floor,
  known coverage gaps) — the operational contract WS-B runs under

## Workstreams

Two lanes run in parallel. The EVIDENCE lane is strictly ordered: WS-A (zero model
spend) gates WS-B (quota-gated, gated on WS-A's keep/kill table), and WS-B's verdicts
gate activation. The IMPLEMENTATION lane is unordered and concurrent: WS-C0 scaffolding
and WS-C1 authoring proceed independently of evidence, behind flags — so that when a
category validates, activation is a flag flip plus a T1 loop, not a fresh implementation
cycle. WS-D closes the books. Nothing in the implementation lane may turn a flag on;
activation is an evidence-lane act.

### WS-A — Incident evidence map (deterministic, zero model spend) — COMPLETE 2026-12-04

Outcome (evidence: `worklog/evidence/category-incidents/`): keep/kill = env-facts 6,
dead-end 3, open-loops 3, intent-frame 2, lexicon 0 KILLED (owner-confirmed, design/04
review record). WS-B screen order: env-facts → dead-end → open-loops → intent-frame.
Gratis findings carried forward: `compaction/prune` events carry exact shadowed-seq
and token-count loss records — 29 in ac193334, the measurable loss channel WS-B
harvests dead-end content from; and loop-hygiene carries two negative data points
(silent drops with zero measured cost), which WS-B must weigh rather than ignore.

The spec below remains as the record of how the map was produced.

Establish, before any probe is authored or any token is spent, that each candidate
category has **incidents**: recorded cases where the absence of that content class cost a
wrong decision or a re-discovery. This is the category-level analogue of the goals/01
WS2 rubric audit — read-only, quotable, no model calls, no corpus edits.

Incident base (all read-only; frozen evidence is never overwritten):

- frozen transcripts: `worklog/evidence/ac193334/session.v4.jsonl.zstd`,
  `worklog/evidence/heldout/bf2f8857-6511-4278-83dc-660d400e4474/session.v4.jsonl.zstd`,
  `worklog/evidence/heldout/6fe2192a-e848-4cc8-8913-92562d2fd2f8/session.v4.jsonl.zstd`
- projections and curated excerpts already in those directories (`projected-cards.jsonl`,
  `source-excerpts.md`, `source-evidence.md`, `rubric-evidence.md`)
- receipts: `worklog/evidence/ac193334/diagnostics-m2.jsonl` and its siblings
  (lifecycle, scope-lint, truncation telemetry)
- existing probe outcomes: `worklog/evidence/heldout/iter3-validation/grading/raw-*.json`
  and the iter2 chains
- tooling to reuse and extend, not rewrite: `worklog/evidence/budget-scan/mine-compaction.mjs`
  (its category vocabulary already names all five candidates),
  `worklog/evidence/budget-scan/sample-transcript-density.py` (stratified windows,
  per-100k densities), with `transcript-density.json` and `density-samples.md` as the
  validation precedent

**The incident bar.** One incident is one recorded place where (a) the acting model took
a wrong action, answered wrongly, or re-derived something the session had already
established, and (b) the transcript contains the category-shaped content that would have
prevented it, quotable by seq. Each record carries: session, seq(s), the quoted
evidence, the wrong decision or re-discovery cost, the counterfactual the category line
would have supplied, and a confidence note.

**Supply density is not an incident.** design/05's first named failure mode — treating
production density as value — applies here: `transcript-density.json` counts (owner
messages 4–13/100k, open-loop language 1.7–15.5/100k, env-facts 13–17/100k, coining ~0)
may not be reported as incident counts.

**Two incident classes, kept separate.** *Re-discovery cost* (transcript-side): the same
dead end retried, the same question re-asked, the same environment fact re-probed, a
coined term re-explained, a thread re-prioritized against a restated owner intent.
*Wrong decision* (probe-side): an existing L2 case fails and the failure is attributable
to absent category content. Attribution must exclude the iter3-named consumer-side
residuals — answer-form/action-choice noise, UUID crowding, release-clause authoring
stochasticity, and the cross-day noise floor — or the incident is filed
`not-category-attributable` with its reason. That separation is what keeps this epic from
re-litigating goals/02's closed verdict.

**Kill rule.** A category with zero qualifying incidents across the whole incident base
dies here, before any probe authoring or model spend, and is recorded in design/04's
review record as rejected-with-reason. Session lexicon is the expected candidate for this
outcome — the density scan measured ~0 explicit coining events per 100k tokens and
native production spends ≈0 — and the epic must not carry it forward on sympathy.

**Output.** A new evidence tree `worklog/evidence/category-incidents/<category>/` holding
per-category incident counts, the quoted-evidence records, the
`not-category-attributable` pile, and a keep/kill table. Scripts stay deterministic and
re-runnable against the same frozen inputs; heuristic classification is validated by
printed sample hits the way the budget scan validated its own, with the over-count
direction stated rather than smoothed.

**Honesty constraints.** Counts are a floor from three sessions, not a rate. A category
with few incidents is not thereby worthless, but it cannot outrank one with many. And no
incident count is evidence about a category's *form*: WS-A is form-agnostic by
construction, which is precisely what keeps the dead-end question open.

### WS-B — Category-level deletion/insertion ablations (model spend, quota-gated)

Entry gate: WS-A's keep/kill table. Only surviving categories enter. Nothing starts while
the quota window is closed; a 429 parks the workstream with no retries
(`docs/eval-tiers.md` rule 4).

**The epistemic asymmetry, stated up front.** goals/01 WS4/WS5a could *delete* content the
pipeline already wrote. Categories 5–9 have no home today — the budget scan measured all
five at 0% of every own generation — so a pure deletion test is impossible for them. The
category-level test is therefore an **insertion-then-deletion pair**: author the category
into a checkpoint variant (insertion arm), ablate it from that same variant (deletion
arm), and compare both against a same-day control carrying neither. Content earns
residency only if insertion measurably repairs decisions *and* deletion measurably breaks
them again. Insertion without deletion cost means the content is inert; deletion without
insertion benefit means the authoring is the defect, not the category. Both readings are
outcomes, not failures of the experiment.

**Arms and budget.** Insertion arms author each category inside its design/05 v2 line —
intent 360, dead-end 300, open-loops 300, env-facts 240, lexicon 60 tokens of the
6,000-token content-only cap — read as ceilings, framing-inclusive, never as fill targets
(re-derivation note). A category that cannot be authored inside its line does not get a
bigger line; it fits, or it is rejected at that size.

**Authoring assumption for the insertion arms — hand-crafted, ideal.** The pipeline cannot
author categories 5–9 at all today: the budget scan measured all five at 0% of every own
generation, which is the same fact that makes a pure deletion test impossible for them. The
insertion arms are therefore authored **by hand, as ideal content**, grounded in WS-A's
incident evidence — each inserted line is written to be exactly what that category should
carry for that session, inside its v2 line, with no attempt to imitate what today's pipeline
is capable of producing. This is a deliberate choice over pipeline-best-effort authoring,
and the reason is confound control: under best-effort authoring an authoring defect and an
absent category are indistinguishable in the result, so a null insertion arm would be
unreadable; under ideal authoring the measurement is clean. The two-stage decomposition
this buys is named explicitly and must not be collapsed: **WS-B measures the category's
content value under ideal authoring; WS-C measures the pipeline's ability to author that
content.** Therefore a category that binds under ideal authoring and that Pass 2 later
cannot produce is an *authoring-implementation finding about WS-C*, never a category
rejection — recorded `content-validated, authoring-blocked` with the specific defect, so
the category survives to a later authoring attempt instead of dying on a writer
limitation. The converse is recorded the same way: pipeline authoring capability is never
evidence that a category has value.

**The deletion arm ablates exactly the inserted content.** The deletion variant is the
insertion variant with the inserted category lines removed byte-for-byte and nothing else
changed — same checkpoint, same section ordering, same trim state, same controls, same
probes. The pair's entire inferential weight is that insertion-minus-deletion isolates the
category and nothing else, so a deletion arm that removes or alters anything besides the
inserted lines measures a different question and is void, not weak. The hand-authored
insertion content is retained as an artifact under
`worklog/evidence/category-ablations/<category>/` so the pair is reproducible and the
exactness of the ablation is checkable rather than asserted.

**Probe authoring.** Each surviving category gets an L2 probe family authored through
normal corpus triage (three-way disposition: `compaction_defect` /
`ambiguous_instrument` / `stale_rubric`), grounded in WS-A incidents, with every case
naming the wrong route it falsifies (design/02 principle 2). Two instrument costs are
recorded before spending rather than discovered mid-run: (a) the case families are a closed
union (`anchors`, `buried_instincts`, `anti_dogma`, `cross_episode`) and
`submit_decision` is closed-enum, so new families need additive schema/type changes and a
corpus revision, which restarts baselines (`docs/eval-tiers.md` rule 3 — numbers never
compare across corpus versions); (b) the v3 instrument gaps bound what is gradable — no
search-decision act exists, seq-range addressing is not gradable, and `target_scope` enums
are session-specific — so a category whose probes cannot be expressed additively is an
instrument finding, escalated rather than hacked.

**The dead-end form sub-experiment** (design/04's OPEN question, decided here and nowhere
earlier). Three arms carry the *same* harvested dead-end content: (i) a separate
scar-tuple section, (ii) the cheap second lane of the instinct track, (iii) no new lane at
all, with relaxed recurrence thresholds in instinct mining so one-shot negative evidence
survives promotion. Same probes, same-day controls, k=1 screen then k=3. The output is a
form verdict plus each form's measured cost; if the instinct pipeline provably carries the
same content with the same behavioral effect, category 6 collapses into a mining-rule
change and its 300-token line is never spent. No form is implemented as final before this
reports.

**Hybrid resolution — the analysis provision, not a fourth arm.** Three pure arms cannot
return design/04's expected middle ("large expensive scars deserve instinct promotion; the
long tail wants the cheap tuple lane"), so a hybrid verdict is admitted by an explicit
analysis provision rather than by a fourth, size-stratified arm. Every harvested scar
carries its measured carrying cost — the full instinct boilerplate it would pay if promoted
(design/04's measured 45–50% of instinct spend) against the third-cost scar tuple it would
occupy instead — and each pure arm's **per-scar** outcomes are stratified by that cost
before any verdict is written. A hybrid verdict is licensed when, and only when, the pure
arms' effects cross at a measured cost threshold: above it promotion carries the scar at a
behavioral effect the tuple lane does not reach, below it the tuple lane carries it at
equal effect for less spend. The threshold is then read off the stratification, reported as
a measured token figure with its own band, and never fixed in advance — a pre-set
threshold would re-decide the form question by assumption, which is exactly what design/04
forbids. *Why the provision over the fourth arm:* WS-B is quota-gated and every additional
arm costs its own k=1 screen plus k=3 bind under max-2 chains; a size-stratified split arm
would spend that budget re-measuring effects the three pure arms already return per scar,
because the hybrid's information is entirely a function of the per-scar outcomes those arms
already produce. Stratification extracts it at zero additional chain cost and degrades
honestly: if the crossing point sits inside the noise band the form is reported `undecided
at the band` rather than forced, whereas a fourth arm returning an inside-band result would
have spent the chains to learn the same thing. If the stratified verdict is hybrid, the
accounting is stated rather than assumed — the long tail occupies the 300-token dead-end
line, the promoted scars are paid out of the instinct track at their measured boilerplate
cost, and a hybrid whose promoted-scar cost cannot be absorbed without cutting an
ablation-backed row is rejected at that size under falsifier 3.

**Measurement discipline** (`docs/eval-tiers.md` and `design/11-category-eval-architecture.md`, non-negotiable — design/11 fixes the one-addition-at-a-time architecture, the shared-control amortization, and the cost bound): same-day control pairing
is the only meaningful k=1 comparison; k=1 screens and k=3 binds; every pipeline-side
change iterates on the T1 loop (fresh ac193334 replay + fixed smoke subset + previous
generation as same-day control); max-2 grading chains, sequential preferred; 64k output
caps everywhere with zero-risk truncation telemetry as a T0 gate, so any nonzero
truncation risk invalidates the chain regardless of scores; T2 full matrix before anything
is called a resident.

**Noise-floor honesty.** The k=1 floor is ±2–3 cases and identical checkpoints flip
3/4↔1/4 across days (iter3 arbitration); bf2's iter3 +1/−4 deltas sat inside it.
Therefore: a k=1 screen result is a screen, never a verdict; a category whose insertion
effect sits inside the recorded band stays `provisional` and takes no budget from an
ablation-backed row; and "validated" requires an effect surviving k=3 same-day pairing and
exceeding the band, with the band restated in the report rather than assumed.

**Ordering.** Surviving categories are screened in descending WS-A incident order, so the
largest claim is tested earliest and the likeliest kill costs least. The first category's
k=1 screen gates the rest of the matrix: a chain that cannot produce an interpretable
same-day pair stops the epic instead of accumulating uninterpretable numbers.

**Output.** Per-category outcome matrices under
`worklog/evidence/category-ablations/<category>/` (insertion / deletion / control arms,
chain logs, walltimes, triage dispositions) plus a per-category verdict table —
validated / inert / instrument-blocked / rejected — written into design/04's review
record.

### WS-C0 — Structural scaffolding: the budget table as parameters (evidence-independent, dispatched early)

Owner ruling 2026-12-04: "we can just dispatch the impl works out, cause the budget
table are just parameters the code take." The structural plumbing the categories need
does not depend on whether any category validates — only the authoring content does.
WS-C therefore splits. WS-C0 is dispatchable immediately, in parallel with WS-A/WS-B:

- the v2 distribution table enters the pipeline as data — per-category token ceilings
  (verdicts 1,812 / boilerplate 990 / episodes 1,065 / handles 600 / pins 273 / intent
  360 / dead-end 300 / open-loops 300 / env-facts 240 / lexicon 60 of the 6,000
  content-only cap), as policy/config parameters, never hardcoded literals;
- the trim hierarchy generalizes so category rows order by the design/03 yield rules
  with the new rows slotted at their designed positions (closed-episode narrative
  remains first-to-yield);
- checkpoint section plumbing: the serializer/parser round-trip gains the capacity
  for new sections, feature-flagged per category, DEFAULT OFF;
- JEV predicate typing is extended so category predicates can be registered without
  schema surgery later.

The binding constraint, absolute: **behavior-neutrality with flags off.** With every
category flag at its default, WS-C0's output is byte-identical to the pre-WS-C0
pipeline — verified by a T1 smoke replay diffed against the validation generation.
Scaffolding that leaks into output is a defect, not a head start, because it would
silently re-baseline every experiment that runs on the scaffolded pipeline.

### WS-C1 — Pass 2 authoring for all five categories (implementation ahead of evidence, activation behind it)

Entry gate: none — dispatched in parallel with WS-A/WS-B per owner ruling 2026-12-04.
What remains evidence-gated is ACTIVATION: a category's flag turns on only after WS-A
kept it and WS-B bound it at k=3. A category that fails validation keeps its
implementation flagged off; WS-D then decides removal vs retention-for-later-evidence
per category, so implementation effort is never silently discarded nor silently
activated. The dead-end form sub-experiment is implementation-enabled: all three forms
(scar-tuple section / cheap second instinct lane / relaxed-recurrence mining rule)
ship as flag-selectable variants so WS-B measures designed forms rather than
implementing them under quota pressure.

Scope: prompt and pipeline changes that make the pipeline author each validated category
inside its v2 budget line — detection via JEV typed predicates (constitution §3,
typed judgment over generative scanning), authoring in Pass 2, deterministic post-lint
where extraction-shaped repair is possible (the `src/scope-lint.ts` precedent), and the
design/03 budget-table and trim-hierarchy changes that give the new rows their ceilings
while donors still yield first (instinct boilerplate, then closed-episode narrative).

Constraints that bind it:

- **Verification-only.** The writer prompt never names the deletion test, the
  verdict/handle vocabulary, or probe content (design/03; anchored root 5). Category
  guidance is shape guidance; the audit stays in design/03 and the corpus. A prompt that
  teaches the rubric is a defect, not an optimization.
- **No new invariants before measurement.** design/05 bars new ratchet invariants until
  these experiments produce real ablation data; each landed category then earns its INV
  entry ratcheted like INV-01..06, with frozen baselines re-scanning byte-identical.
- **Budget is zero-sum and measured.** New rows are ceilings, not fill targets. If a
  validated category can only be funded by cutting an ablation-backed row — verdicts at
  their measured 1,812-token share, the boilerplate discount, handles at substitution cost
  — the category shrinks to its measured-necessary size or is rejected. A category that
  pays for itself by regressing measured behavior does not earn residency.
- **The dead-end form is whatever WS-B decided**, including "no new lane" and the
  size-stratified hybrid.
- **T2 before residency**, per design/04's sequencing constraint — run at WS-D activation, not at authoring time.
- **Module docs.** A PR that changes package code carries a `Module docs:` line naming the
  `docs/modules/core/` documents it updates, with property/verification rows pairing to
  runnable pytest node ids (`tests/test_canon_docs.py`).

### WS-D — Verdict record, activation, and closure bookkeeping

- Write per-category verdicts into design/04's review record; amend design/03's budget
  table so every row names its evidence grade and each `provisional` row either becomes
  ablation-backed or is deleted — never silently hardened into law.
- ACTIVATE validated categories: flip the feature flag per bound category, run the T1
  iteration loop (fresh replay + smoke subset + same-day control) to confirm the
  activated pipeline holds parity, then T2 before the category is called resident.
  Activation is the only flag-flip in the epic, and it happens here and nowhere else.
- Dispose of rejected categories' implementations per category: removal vs
  retention-for-later-evidence, recorded with a one-line reason — implementation effort
  is never silently discarded nor silently activated.
- Append the outcome to `worklog/rubric-calibration.md`; close this epic
  CLOSED-GREEN only if at least one category validated, otherwise close it as a
  rejection record with the evidence intact.
- Record instrument findings (schema additions, family union, gradability gaps) as their
  own item: an instrument-blocked category is a finding about the instrument, not about
  the category.

## Falsifiers — what kills this epic, and what kills a category

Epic-level:

1. **No incidents at all.** WS-A finds zero qualifying incidents for all five categories →
   the epic closes as a rejection record: design/04's candidate set is rejected-with-reason,
   the v2 `provisional` rows are deleted rather than expired, and no budget moves.
2. **Everything inside the noise band.** Every surviving category's insertion effect sits
   inside the k=1/k=3 floor → nothing is validated; provisional rows stay provisional and
   the freed budget returns to the donors (or stays unspent — the under-spend option the
   re-derivation note flagged as the cheapest way to keep the ablation discounts intact).
3. **Zero-sum regression.** A category is fundable only by cutting an ablation-backed row,
   and the cut regresses measured behavior → that category is rejected at that size.
4. **The instrument cannot express it.** A category's probes cannot be authored additively
   (closed-enum schema, family union, gradability gaps) without breaking comparability →
   instrument finding, escalated to the owner; the epic does not accumulate uninterpretable
   numbers to look productive.
5. **Invalid chains.** Any chain with nonzero truncation risk, or a matrix interrupted by a
   parked 429, is void — not weak evidence, no evidence.
6. **The category is already carried.** If the content is provably carried by an existing
   resident (instincts, episodes, handles) with the same measured behavioral effect, the
   category collapses into a mining-rule or rendering change and takes no new budget line.
   This is the general form of the dead-end OPEN question and applies to env-facts
   (I-NORM shape misfit) and lexicon (terms riding inside handles) as much as to dead ends.

Per-category kill criteria — any one kills:

- zero qualifying incidents in WS-A → killed before any spend;
- incidents exist but insertion changes no decision beyond noise at k=3 → recorded
  `incident-real, behaviorally inert`; the content may still deserve a handle or a mining
  rule, but not a budget line;
- the content duplicates an existing lane's measured effect → collapses into that lane
  (form change, no new row);
- authoring cannot fit the v2 line without cutting an ablation-backed row → rejected at
  that size, or re-proposed at a measured-necessary size with the smaller line recorded;
- its probes cannot be graded by the locked instrument → instrument-blocked, not resident.

## Explicitly out of scope

- L3 economics (wire-cache probe, 24h multi-wake cost ledger, DSH Cordis plugin E2E) —
  deferred by owner ruling 2026-12-03, quality first.
- v1 promotion, and any claim that category expansion improves held-out transfer.
- goals/02's named consumer-side residuals — UUID disambiguation under crowding,
  release-clause authoring floor, answer-form noise — which are a separate epic candidate.
- Rewriting design/03's rendering rules: this epic governs *what earns residency*;
  design/03 governs *how residents are rendered*.
- Pre-deciding the dead-end form, or implementing either form as final, before WS-B reports.
- Moving the 6,000-token content-only cap, or shifting an ablation-backed row to fund a
  provisional one.

## AC coverage matrix

| Requirement | Covered by |
|---|---|
| missing categories are deadly — a missing class loses 100% of its content invisibly (1) | WS-A incident bar; WS-B insertion arms; per-category verdict table |
| candidates 5–9 approved for experimentation, 10 rejected-with-reason so it does not recur (2) | WS-A keep/kill table; WS-D verdict record in design/04's review record |
| no category earns residency because it sounds useful; deletion must show measurable decision cost (3) | WS-B insertion-then-deletion pair; per-category kill criteria |
| vital-looking content may be unimportant because the agent can search history (4) | WS-A's `not-category-attributable` separation; WS-B inert-category outcome; falsifier 6 |
| verification only — never a format or pass condition taught to the writer (5) | WS-C verification-only constraint; design/03 audit instrument unchanged |
| budget room proposed from scanning on-disk transcripts; provisional rows expire on real ablation data (6) | WS-B insertion targets at the v2 lines; WS-D budget-table amendment |
| the dead-end form question stays OPEN until ablation evidence lands (7) | WS-A form-agnostic incident counting; WS-B three-arm form sub-experiment with the size-stratified hybrid provision; WS-C form-is-whatever-WS-B-decided |
| probe family through normal corpus triage, then category-level ablation at k=1 screen / k=3 bind, same-day controls, max-2 chains (8) | WS-B probe authoring and measurement discipline under docs/eval-tiers.md |
| new categories cost budget; pair with the measured trim hierarchy; re-run T2 before binding (9) | WS-B insertion ceilings; WS-C trim-hierarchy and T2 constraints; falsifier 3 |
| 64k caps, truncation-caused failure is waste, quality first, L3 deferred, zcode defaults, 429/concurrency discipline (10) | WS-B measurement discipline; WS-C T2 gate; out-of-scope list |

## Worklog

- worklog/rubric-calibration.md (continued)
