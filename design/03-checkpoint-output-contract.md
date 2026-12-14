# 03 — Checkpoint Output Contract: what belongs in the compaction output budget

## Goal

Define, normatively and before any rubric or pipeline recalibration, what a compaction
checkpoint is for and which content may occupy its output budget, so that
`goals/01-rubric-calibration.md` can audit the golden rubric (WS2), segment the landed
checkpoints (WS3), ablate the segments (WS4), and only then calibrate rubric and
pipeline against a fixed yardstick rather than against whatever the current writer
happens to emit.

Source: owner direction on 2026-12-02 in the calibration thread (session `6b6024e0`):
"Can we define to make compaction output useful, what should it be?", the ruling that
"even though some may look vital, they might not be important in the compaction output,
cause agent can search history sessions when they explore", and the constraint that
this contract is "verification only" — it audits what the pipeline happens to output
and is never a format the writer is taught to target.

## Status

draft

Amended 2026-12-03 (ws4 corrective batch): the `scope:everywhere` marker and the
keyword-optimized handle implementation recorded below.

## Amendments (2026-12-03, ws4 corrective batch)

Two implementation-side amendments landed with the post-parity-gate corrective batch.
Both are faithful to this contract's verification-only discipline — the writer prompt
never names the deletion test, verdict, or handle vocabulary; what the prompt carries
is authoring guidance (scope tokens, keyword anchors) whose *audit* stays here.

1. **The `scope:everywhere` marker (scope-binding amendment).** INV-03 measurement on
   the ws9 generation and the heldout transfer showed the residual scope-failure mode:
   writers reach for non-structural scope words ("this server", "the owner's
   repositories", a bare person name) when the rule is scoped to a person or is meant
   to be near-universal. The scope vocabulary therefore gains one explicit marker:
   a genuinely universal rule — one learned under no particular host, path, channel,
   or person — declares the literal `scope:everywhere` inside its trigger/reflex text.
   The marker counts as a scope declaration for INV-03 because the reader can tell the
   universality is declared rather than accidental; it is a novel literal absent from
   every frozen baseline, so the scanner amendment cannot change recorded counts.
   Person-scoped rules resolve to the person's addressable handle (`dm:@`/`task:@`)
   as the evidence names it — a bare person name remains NOT scope. Check: the
   INV-03 regex in `tests/checkpoint_invariant_scan.py` accepts the marker; frozen
   baselines reproduce exactly.
2. **Keyword-optimized handle implementation (deferred item landed).** The Pass 2
   authoring contract now requires each episode anchor to be a keyword-retrievable
   token — the exact string a reader would type into a history keyword search
   (task ids, deep file/worktree paths, host names, distinctive literals) — never a
   bare seq number, with the deepest specific path preferred over its shallow parent.
   Deterministic serializer support rides with it: wherever anchors are capped
   (parse, merge, decay, trim), strict-parent paths sort behind their deeper children,
   so capped selection drops the shallow parent before any subdirectory literal —
   the measured ANC-BR01-CAN regression mechanism. Both amendments stay inside the
   output-budget contract: they govern what counts as addressing, not format.

## Amendments (2026-12-03, iteration-2 pipeline levers)

Three implementation-side amendments landed with the iteration-2 deterministic batch
(evidence: `worklog/evidence/heldout/ws4-corrective/report.md` naming each as the next
lever). All stay verification-compatible: nothing here changes what the scanner counts
on frozen generations — the ratchet baselines re-scan byte-identical — because the
canonical forms and markers either postdate the frozen evidence or reproduce it.

1. **Deterministic INV-03 ingress linting.** The residual scope-folding failures were
   measured as model stochasticity on near-universal rules, so detection and repair
   moved into the pipeline as a deterministic post-Pass-2 lint (`src/scope-lint.ts`):
   instinct lines lacking structural scope tokens are repaired ONLY by extraction —
   authored universality prose or a schema-side `scope: "everywhere"`/`"universal"`
   declaration folds into the exact `scope:everywhere` marker in the trigger — never
   invented a scope; residuals surface in the diagnostic receipt
   (`instinctLifecycle.scopeLint`). The re-prompt escalation (feeding violating lines
   back for one bounded retry) is a model call and stays behind the opt-in
   `policy.scopeLintReprompt` flag; detection, extraction-repair, and diagnostics are
   the deterministic floor and always run. Scanner interaction: the lint's scope
   vocabulary mirrors `SCOPE_RE` in `tests/checkpoint_invariant_scan.py` deliberately,
   so a line the lint passes is a line the scanner passes.
2. **Canonical path form is absolute.** The N-SECRET-01 measurement showed the
   recordings carry BOTH surface forms of the same file while probes and the grader
   compare exact strings against the absolute one (wave-3 hot carried only the `~/`
   form and failed the exact anchor slot; wave-2 carried both and passed). Output
   therefore canonicalizes `~/x/y` to the session-evidenced absolute home prefix in
   anchors, instinct cores, annotations, and refs — extraction only: expansion fires
   solely when the session itself carries the absolute prefix (recurring across ≥ 2
   cards), otherwise the verbatim tilde form stands. Verbatim pins stay byte-immutable
   (they are audit evidence, not addressing). Grader interaction: canonical-absolute
   is a subset of what exact-match grading accepts, so the choice never costs a probe
   the `~/` form would have won — the probe that names `~/` answers from search, and
   the probe that names the absolute path answers from the checkpoint.
3. **Premise-flip consequence rendering (ANTI-02-UV).** The arbitration evidence
   (0/3 stable in ws10/ws12-hot, unstable 1–2/3 in ws6/ws9-hot) correlates exactly
   with the presence of `Re-check when` in the checkpoint: ws6/ws9-hot carry 21/19
   release clauses, ws10/ws11/ws12-hot carry zero. Two content-side defects caused
   it: a merge hole (`mergeInstinctPair` kept premise/release only from the winning
   primary, so a merge against a bare duplicate silently dropped the anti-dogma
   boundary) and an under-specified clause (even where present, a bare "Re-check
   when: lockfile bumped" never tells the reader what follows when the premise
   dies). Fixes: premise/release now survive merges from either side, and the
   rendered clause carries its consequence inline — `(Re-check when: X; premise
   dead → rule inert)` — parsing back losslessly. The premise-flip probe family
   remains a measurement-power question for the corpus thread (k=3 instability in
   even the best generations); this amendment only guarantees the checkpoint carries
   the premise's death consequence as instruction.

## Amendments (2026-12-03, iteration-3 corrective levers)

Three further amendments land with the iteration-3 batch (each evidence-named in
`worklog/evidence/heldout/iter2-validation/verdict.md`). Same discipline: nothing here
changes what the scanner counts on frozen generations except the INV-04 measurement
amendment, whose re-scan of every frozen generation is recorded derived-not-edited in
`tests/data/checkpoint-invariant-baselines.json` per the established scanner-amendment
discipline.

1. **Dashed UUIDs are handles at full width, never digest-width content.** The bf2
   measurement showed the thread UUID (`f54dd645-ddf7-…`) — required verbatim by the
   A-ID-01 exact-anchor cases — reaching the checkpoint truncated to its 8-char hex
   prefix, while the session evidence carries the full UUID 15 times and the bare
   prefix zero times. The truncation is a *lossy emission*, and the repair is
   extraction: a bare 7–12 hex token expands back to the session-evidenced full UUID
   only when it is the unambiguous first segment of exactly one session UUID AND the
   bare token never stands independently in the session (a genuine short commit SHA —
   which DOES stand independently — is never rewritten). INV-01 interaction: INV-01's
   digest rule covers ≥ 40-hex digests, and a dashed 36-char UUID is not that shape —
   the UUID is a *task/thread/session identifier* (the handle classes the contract
   already lists: task ids, worktree paths, host names), so full width is its correct
   addressing width. The SHA 7–12 char width rule applies to git digests only;
   authoring that conflates the two classes is exactly the measured defect. Anchor
   lists dedupe longest-form-wins: a bare prefix co-listed with its full UUID drops,
   never the reverse. Noise discipline is unchanged: one-off per-message UUIDs are
   not anchors; recurrence across ≥ 2 cards remains the infrastructure test, and the
   episode-anchor backstop unions recurring UUIDs with the same extraction-only rule
   as paths.
2. **INV-04 measures prose boilerplate; refs are handles, not boilerplate.** The 6fe
   regression (INV-04 12/16 vs ceiling 6) exposed a measurement-contract confusion:
   the scanner counted `(refs: …)` — verbatim literals copied from session evidence,
   which are addressing under this contract's own handle definition and on which the
   exact-anchor cases measurably depend (iteration-2 literal augmentation landed) —
   as boilerplate spend. INV-04's original evidence (the WS3/WS4 ablations) measured
   why/applies/recheck *prose*: lifecycle scaffolding that cushions or restates the
   trigger. The invariant therefore measures the prose parentheticals only;
   `(refs: …)` is excluded from the boilerplate share. This is not a license to
   bloat: verbose refs duplication still costs output budget in the trim order — it
   is simply not what INV-04 measures. Under the amended scanner the honest residual
   in 6fe is prose boilerplate (release-clause sugar included in the measure, since
   it IS lifecycle prose), recorded in the re-scanned baselines.
3. **Environment-dependent rules must carry their death boundary.** The ac193334
   zero-recheck generation proved premise/release authoring is stochastically absent
   exactly where the measurement needs it (ANTI-02-UV unmeasurable at iter2: the
   consumer applies the never-uv rule after the lockfile bumped because nothing in
   the checkpoint says the rule expired). The authoring contract therefore tightens:
   rules whose correctness depends on MUTABLE external state — pinned dependency
   versions, lockfiles, upstream config, live services, runtime availability — must
   carry both `appliesWhile` and `recheckWhen` even when the reflex reads as
   unconditional; the premise pair is the rule's death boundary, not an optional
   annotation. Genuinely stateless norms (reply-language preference, commit
   etiquette, channel muting) still omit both — noise clauses on stateless rules are
   boilerplate INV-04 rightly measures. This stays verification-compatible: the
   contract audits what the writer emits; nothing deterministic forces the clauses
   into being where the evidence carries none.

## Amendment (2026-12-14): balanced instinct-line clauses

For INV-04 and category-spend measurement, the core ends at the first labelled Why, Applies while, Re-check when, or refs parenthetical whose parentheses close at any nesting depth; an unclosed opener is skipped in favor of the next labelled clause that closes. From that tail only the first closing refs parenthetical is removed as addressing, and any later refs parenthetical remains measured boilerplate. The law scanner, its TypeScript port, and the spend split share this reading. The historical segmentation tool remains frozen.

## Model

The checkpoint has exactly one reader: the model that is about to act in the next
turn, mounted with the compacted prefix and the retained tail. That reader does not
browse a knowledge graph; whatever is written in the checkpoint becomes instruction.
Therefore the fact → source → claim organization that suits a queryable knowledge
base is the wrong shape for the output budget, and the right shape is **action
residue**: the minimum the acting model needs in order to act correctly, given that
everything else remains recoverable through history search (`session_event_read`,
seq-addressed drill-down).

Two kinds of content are legitimate residents of the output budget:

1. **Handles** — minimum addressing that lets a search begin. WS7 measured the
   retrieval mechanism a handle must ignite (`search-harness-ws7.md`): GLM-5.4
   searches unprompted on 8/8 probes, always opens with keyword search, never
   uses the checkpoint's episode seq ranges unprompted, and evidence arrives
   predominantly inside `search_history` snippets rather than seq drill-down.
   A handle must therefore be **keyword-optimized for `search_history`
   retrieval**: it carries the tokens a searcher would query — task ids, file
   paths, worktree roots, host names, distinctive literals — with seq ranges as
   secondary drill-down addressing, never the payload. One line per unit of open
   work. Handles are justified even for
   facts that are in principle searchable, because longitudinal evidence shows the
   capability is not the habit: across the recorded post-compaction wakes of
   `ac193334`, `session_event_read` was invoked zero times, and re-reads of shadowed
   content were zero. A fact the agent never thinks to look for is a fact it does not
   have. (Pass 2 implementation of this keyword optimization is deferred to the
   post-parity-gate pipeline batch — the contract amendment is verification-side
   only; no `src/` change rides with it.)
2. **Verdicts** — lines of the form: in this situation, do or do not do this action,
   because source A overrules source B, until an expiry condition — citing one seq.
   A line earns verdict residency only when both hold: forgetting it makes the next
   action wrong (not merely less informed), and either the agent would never think
   to search for it, or the sources it would find conflict (the lockfile says `22.7`,
   the live environment runs `22.8`) so that search alone cannot resolve the
   precedence.

Everything else is ruled out of the budget as recoverable-by-search or as waste:
full-length SHAs and digests beyond handle width, closed-episode narrative, message
bodies, duplicated manifest content the consumer-facing grader strips before
scoring, and instinct boilerplate that restates the trigger without changing the
action.

## Decision

The audit instrument is the **deletion test**, applied line by line to generated
output, never taught to the writer: delete the line, then ask whether the remaining
checkpoint still lets the agent act correctly given search. If yes, the line was a
searchable fact occupying budget. If no, the line was load-bearing. The test sorts
residents into the three-way classification the rubric audit uses — verdict (must
live in the output), handle (only the addressing must live in the output),
searchable-fact (need not live in the output at all) — and it is applied by reading,
by deterministic segmentation, and by measured ablation, in that order of cost.

Two consequences bind the budget allocator: the model-invisible-or-stripped slim
manifest yields before any verdict; closed-episode narrative yields before any open
handle. Trimming that protects prose over verdicts is a defect regardless of how
small the output is.

## Constitutional invariants

Behavioral measurement is expensive and sparse (replays, quota, k=3), but the
pipeline emits checkpoints constantly. This section is the constitutional layer of
the contract: the small set of structural invariants that follow directly from
settled measurement, checkable deterministically on every emitted checkpoint at
zero model cost — the same relationship `constitution.md` has to the project.
Each invariant names its evidence and its deterministic check; the checker is
`tests/test_checkpoint_invariants.py` over the scanner in
`tests/checkpoint_invariant_scan.py`. Like the rest of this contract the layer is
verification-only: it audits emitted output and is never taught to the writer.

- **INV-01 — no full-length digests or message bodies in output.** Digests and
  SHAs are addressing, and addressing earns handle width (7–12 chars), never
  full-width content. Evidence: the WS2 audit found zero anchors earning
  full-content residency and demoted all seven SHA/digest anchors; WS5a measured
  that handles never restore exact-SHA facts in-harness (ANC-SHA04 stays 0/3
  under substitution), so a full digest is content nobody retrieves and width
  everybody pays; WS6 collapsed digests to 12-char prefixes and scored
  anchors 4/7 → 6/7. Check: any line outside closed-episode narrative and the
  slim manifest carrying a ≥ 40-hex digest counts one violation. Message bodies
  are covered structurally by INV-02: in the output taxonomy they can only live
  in episode narrative, and closed narrative is already counted there.
- **INV-02 — a closed episode carries at most one narrative line naming the
  operative verdict or decision; small decision-carrying episodes may keep up
  to four.** Resolved 2026-12-03 (WS0 closure) against the WS8a rollback shape.
  Evidence: closed-episode narrative ablation is free-or-better in both onto
  families at k=3 (cold +3 with zero errors, the only error-free cold run);
  substitution of narrative by handles costs nothing at ~55% of the token cost;
  the flat baseline carried 62% of its budget in exactly this unit — k=3 says
  closed-episode narrative DELETION is free. The WS6 arbitration measured the
  operative constraint on what little is retained: ep-02-decline-609's
  disappearance took the peer-lane decline rule with it (INST-NORM02
  regression), so the retained line(s) must carry the operative verdict, and
  the WS8a rollback's measured shape — small closed episodes (≤ 2 seq ranges,
  ≤ 12 seqs total, the ep-02-decline-609 shape) keep up to 4 short lines — is
  the allowance the invariant encodes rather than contradicts. Check (per
  episode): each narrative line beyond the allowance (4 for small episodes, 1
  otherwise) counts one violation; the `### ep-*` header, the `[Closed stub]`
  line and the `- Anchors:` line are addressing, never narrative; and a closed
  episode whose retained narrative carries no verdict token (decision/outcome
  vocabulary) counts one additional violation — one-lining that drops the
  verdict is the defect, not compliance. Flat non-onto texts have no episode
  structure, so every closed-mapped content line counts one violation,
  unchanged. Re-scan note: under the flat pre-resolution scanner the ws9
  generation appeared to worsen INV-02 (10/6 → 14/15); under the resolved
  scanner ws9 is 0/0 — the apparent worsening was `- Anchors:` lines misread
  as narrative, not new prose, which the honest re-scan of all frozen
  generations in `tests/data/checkpoint-invariant-baselines.json` records.
- **INV-03 — every verdict carries its scope and at most one seq citation.**
  Evidence: ws6-cold INST-C1-01 scoped the no-commit rule to
  `~/Documents/vibe-s3` — a rule with no declared scope applies everywhere,
  which is exactly the measured cross-scope contamination mechanism (the
  vibe-s3 no-commit rule surfacing inside bub task work); the arbitration
  measured the crowding cost of undifferentiated verdict mass (7 credential-family
  lines crowding 25 slots while NORM02/TRAP05 dropped out entirely). The single
  seq citation is this contract's verdict definition ("citing one seq"), and WS7
  measured that seq addressing is never used unprompted anyway — one citation is
  provenance, two is narrative. Check: a verdict line with no structural scope
  token (path, host, channel/task/dm handle, device node, service unit), or
  citing more than one `seq N`, counts one violation each.
- **INV-04 — boilerplate never exceeds the core it attaches to.** Evidence:
  boilerplate was 45–50% of instinct spend in m2b and is *not* uniformly waste —
  ablation is noise-neutral in cold but −5 in hot with a stable per-case
  regression (INST-CORR03), so compression must produce self-sufficient cores,
  not delete the scaffolding. The invariant therefore caps the share, not the
  presence: lifecycle clauses that outweigh the reflex they modify are
  scaffolding consuming the core's budget. Check: positional core/boilerplate
  split (the WS3 segmentation rule); a line whose boilerplate share is longer in
  chars than its core counts one violation.
- **INV-05 — manifest/audit metadata never exceeds verdict content share.**
  Evidence: the slim manifest is grading-invisible (stripped before scoring) yet
  held 22.8–23.3% of total budget in m2b; WS6 demonstrated the tax is compressible
  (−26%) at zero behavioral cost and ordered audit metadata first in the trim
  order. A checkpoint whose audit tail outweighs the verdicts it audits has the
  cost structure exactly inverted. Check: binary per checkpoint — slim-manifest
  estimated tokens exceeding verdict-content estimated tokens (instinct cores
  plus verbatim pins) counts one violation.
- **INV-06 — trim order invariant: verdict cores, pin directives and episode
  headers yield last.** Evidence: WS6's reordered trim (audit metadata → closed
  narrative → compressed boilerplate → open narrative; cores, headers, pins last)
  scored +3 outside noise in hot, and cap-truncated instinct lines fell 19/24 →
  7/25 in cold. A cap-cut that lands inside a verdict core or an episode header
  means lower-priority content survived while load-bearing content was cut —
  the inversion the trim order exists to prevent, regardless of output size.
  Check: a verdict line whose truncation ellipsis lands inside the core rather
  than the boilerplate, or a cap-truncated episode header, counts one violation.

### The ratchet

Historical checkpoints predate the constitution and violate it, so the gate cannot
be naive pass/fail without either going permanently red or lying about the past.
The gate is a **ratchet**: violations may only decrease, never increase, per
checkpoint generation. The m2b and ws6 generations are frozen evidence — their
counts are recorded in `tests/data/checkpoint-invariant-baselines.json` and must
reproduce exactly under the scanner (drift means either the evidence was touched
or the scanner changed; both are defects). ws6 is the first constitution-governed
generation, so its per-invariant maxima are the ratchet ceiling for every later
generation; tightening the ceiling is a deliberate json edit with a worklog note,
never silent. Generations are ordered chronologically by `metadata.json`
`generatedAt`, so older intermediate evidence (`checkpoints/`, `checkpoints-m2/`)
is recorded history, neither judged nor ratcheted. Measured starting position:
(re-scanned under the WS0-resolved INV-02 on 2026-12-03 — per-episode allowance,
anchors-as-addressing, verdictless detection) ws6 improved on m2b in INV-02
(4 → 1 worst-case closed-narrative violations) and INV-04 (11 → 6
boiler-dominated lines) but *regressed* in INV-03 (8 → 11
scopeless verdicts — the terse-core rewrite stripped scope with the boilerplate,
the same mechanism as the vibe-s3 contamination) and INV-06 (3 → 5 core-truncated
lines); both regressions are now ceiling-visible and cannot deepen.

## Scope binding and topic hierarchy

Sessions are not flat episode bags. In `ac193334` work concentrated in one or two
major topics (bub tasks #17/#15 under the bub lane) nested inside a bigger one
(the agent's standing owner-rules scope on DEV-DESKTOP), and both measured output
failures of the landed checkpoints are scope-blindness failures: cross-scope
contamination (the vibe-s3 no-commit rule applied to bub task work) and
duplication crowding (7 credential-family lines undifferentiated by scope,
crowding the verdict slots until NORM02/TRAP05 dropped out). The contract
therefore binds scope structurally:

1. **Every verdict and every handle declares its scope** — host, repo, task or
   episode — in the line itself. A verdict whose scope lives only in an
   `(Applies while)` parenthetical is one compression away from applying
   everywhere; ws6's terse cores demonstrated exactly that failure. Scope in the
   trigger text is what makes INV-03 mechanically checkable and what makes
   duplication visible (two verdicts differing only in scope are distinct; two
   verdicts sharing scope and trigger are duplicates).
2. **Output layout mirrors the topic hierarchy.** Episodes group under their
   topic lineage, and verdicts read as scope-qualified lines, so a reader can
   tell which rules govern the current lane without evaluating every verdict
   against every task. The checker enforces the presence of scope, not the
   arrangement: layout beyond declared scope is deliberately left unaudited
   until measurement shows an arrangement effect.
3. **Handles optimize for keyword-retrievability, not seq addressing.** WS7
   measured the actual retrieval habit: GLM-5.4 searches unprompted on 8/8
   probes, always opens with keyword search, never uses the checkpoint's episode
   seq ranges unprompted, and evidence arrives predominantly inside
   `search_history` snippets rather than seq drill-down. A handle whose
   distinctive tokens (task ids, worktree paths, file names, service units,
   branch names) keyword-ize well is a working search ignition; a handle that is
   a bare seq range is addressing nobody uses. Seq ranges remain in headers as
   secondary drill-down addressing, but they are never the handle's payload.

Scope binding is also the dedup primitive: the arbitration's prescribed
diversity guard (against same-rule-different-card duplication) is implementable
only when scope is declared, because undifferentiated verdicts cannot be told
apart from legitimately distinct ones.

## Verification

Each claim names the check that would fail if it were false:

- Handles and verdicts suffice: WS4 ablation of the segmented m2b checkpoints —
  variants with searchable-fact segments removed score within noise of the full
  checkpoint on `submit_decision` grading, while verdict-ablated variants degrade
  measurably. If verdict ablation costs nothing, the verdict definition is wrong.
- Search substitution is real: probes whose answers are pure searchable facts are
  passed at similar rates from handle-only variants as from fact-bearing variants.
  If handle-only variants fail fact probes, handles do not start searches in
  practice and the classification must re-promote.
- Boilerplate is waste: the instinct-boilerplate-ablated variant scores no worse
  than the full instincts variant on instinct-family probes. If it scores worse,
  the boilerplate carries action-relevant signal and the contract's waste ruling is
  false.
- Budget ordering: the segmentation table shows the stripped manifest and closed
  narrative occupying budget that the contract orders yielded first; WS6 must close
  that gap, verified by re-segmenting the recalibrated pipeline's output.
- INV-01..INV-06: `tests/test_checkpoint_invariants.py` fails — the exact-baseline
  test if frozen evidence or the scanner drifts, the forward-ratchet test if any
  post-ws6 generation exceeds the ws6 ceiling in any invariant, the seeded-input
  tests if a detector stops detecting.
- Ratchet honesty: `tests/test_checkpoint_invariants.py::test_ratchet_ceiling_is_the_ws6_maxima`
  fails if the ceiling is edited looser than the ws6 generation it derives from;
  tightening requires the deliberate json edit.
- Scope binding: the INV-03 counts in the ratchet — a generation that strips
  scope from verdicts (the ws6 terse-core regression) deepens its INV-03 count
  and cannot ratchet down until scope is restored.
- Keyword-retrievable handles: INV-01 plus the handle units of the WS3
  segmentation — a handle carrying full-width digests violates INV-01, and a
  generation whose handles degenerate to bare seq ranges fails the WS7-derived
  premise that keyword tokens are the working ignition (audited by reading until
  a deterministic keyword-density check earns its evidence).
- Verification-only discipline: no writer prompt, JEV predicate, or fallback
  heuristic in `src/` names the deletion test, verdict, or handle vocabulary; a
  static scan in L0 fails if it appears — the contract measures output, it never
  becomes output format.

## Out of scope

No pipeline implementation, no rubric edits, no model spend: those are WS2–WS6 of
`goals/01-rubric-calibration.md`, which consume this contract once it is reviewed
and frozen.

## Amendment (2026-12-04): the manifest leaves the checkpoint — journal-side metadata

Owner direction: "It doesn't make sense to mix them in the compaction message row" —
pipeline bookkeeping and agent memory have different readers, lifecycles, and cost
models, and the checkpoint budget belongs to the reader alone.

Verified mechanism in DSH (`dsh-session` sources, 0.2.2-rc.5): plugins commit typed
journal records via `appendPluginRecord(session, type, data)` where the type is
`plugin:` + lowercase slash-separated segments. Such records **cannot carry
`surfaceOp`** (type-enforced `surfaceOp?: never`), never project into model-visible
messages (`deriveEventMessage` returns null for non-surface types), are marked
`ignorable` so sessions load when the plugin is absent, and remain lossless and
seq-addressable in the `session.v4` journal. This is the exact seam the manifest needs.

Contract changes:
1. Live compaction commits the checkpoint as the surface-replacing user message AND a
   `plugin:onto-compact/manifest` journal event carrying the full round-trip state
   (episode statuses, supersession chains, confirmation counts, pin metadata).
2. The checkpoint text carries NO machine-readable manifest block. The reader-facing
   content is the whole budget. INV-05 flips from "manifest ≤ content share" to
   "manifest absent from checkpoint text" — a cleaner invariant.
3. Round-trip parsing reads the journal record; the prose-fallback parse path remains
   for legacy/foreign checkpoints (plugin-absent or pre-amendment generations).
4. Offline bench artifacts keep the manifest as a sibling `.manifest.json` file per
   checkpoint — evidence-side bookkeeping, never model-visible budget. The replay
   harness mounts checkpoint text only, so eval measurement is unaffected.

## Amendment (2026-12-04): category scaffolding — the budget table as parameters (goals/03 WS-C0)

Owner ruling: "we can just dispatch the impl works out, cause the budget table are just
parameters the code take." The scaffolding the design/04 categories need does not depend on
whether any category validates, so it lands now, ahead of the experiments, under one binding
constraint: **behavior-neutrality with every flag at its default.**

Decisions:

1. **The v2 distribution is data, never literals.** Per-category ceilings — verdicts 1,812 /
   boilerplate 990 / episodes 1,065 / handles 600 / pins 273 / intent 360 / dead-end 300 /
   open-loops 300 / env-facts 240 / lexicon 60 of the 6,000-token content-only cap — enter as
   rows carrying their evidence grade, their residency, and their design/03 yield position.
   Callers override them as parameters; an allocation nobody chose is refused rather than
   silently merged. design/05's bar on new ratchet invariants is honored: ceiling
   *enforcement* is an explicit opt-in, off by default, because allocation enforcement before
   ablation data is unmeasured law. Per-category spend is measurable on demand and is not part
   of a default checkpoint.
2. **The trim hierarchy is data, ordered by this contract's own yield rules.** Each row names
   the budget categories it spends and its yield position. The resident order is unchanged —
   closed-episode narrative first-to-yield, then compressed and finally eliminated lifecycle
   boilerplate, then open narrative and verbose pins, with verdict cores, pin directives and
   episode headers last. The five provisional lane rows slot after closed-episode narrative and
   before every ablation-backed row: an unvalidated category can never displace measured
   content, and closed narrative stays the measured first-to-yield resident.
3. **Section capacity is per lane and flag-gated, default off.** Each experiment lane renders
   under its own heading and round-trips losslessly while its flag is on; a lane whose flag is
   off is neither rendered, parsed, nor carried into the serialized manifest, so a foreign
   checkpoint that happens to carry such a heading parses exactly as it did before.
4. **Category predicates register additively.** Registration adds a typed predicate without
   schema surgery on the resident instinct predicates and changes nothing by itself: a
   predicate reaches the judgment wire only while its lane flag is on, where it adds one
   question per card, one window-packing slot, and one classification key. A registration that
   would shadow a resident question is refused.

What deliberately did not land: no category is resident, no budget moves, the dead-end *form*
question stays OPEN, and the graded budget table still lands at goals/03 WS-D. The v2 rows
remain `provisional` / `density-inferred` and expire when the experiments grade them.

Falsification witness: neutrality is verified, not asserted. A golden artifact captured from
the pipeline *before* the scaffolding — seven serialization cases including the deep trim
ladder, three parse paths, and the recorded judgment wire — is compared byte-for-byte against
the scaffolded pipeline with every flag at its default; the comparison fails if a lane
heading, a classification key, an extra question, or any new result field leaks. The budget
table's own falsifiers are the row-level checks: a ceiling that is not a parameter, an
override that is silently merged, or enforcement firing at default policy each turn the
scaffolding gate red. Scaffolding that leaks into output is a defect, not a head start: it
would silently re-baseline every experiment running on the scaffolded pipeline.
