# 16 — Three-Track KG Ontology, Unified Salience Ranking, and JEV State-Conditioning Audit

## Status

reviewed

## Goal

Unify `onto-compact`'s checkpoint ontology into a general three-track knowledge graph
(Episodic, Procedural, and Declarative Facts / Experience Pointers) over a shared ranked
Entity/Handle layer, replace ad-hoc track truncation with one graph-aware salience ranker,
and eliminate the JEV state-conditioning and cross-context probability-ranking defects
identified by auditing the current scanner and pin-merge pipeline — optimizing for
**Steps to PASS** on multi-compaction sessions.

## Problem statement

Live 64k Terminal-Bench 2.1 runs (`design/15`) and a line-level audit of the current
ontology and JEV pipeline expose three coupled structural gaps:

1. **Missing declarative knowledge & experience-pointer track.** The original two-track
   model (`design/01`) paired with the searchable-fact exclusion rule (`design/03`)
   assumes any factual finding can be dropped because the agent can search history. That
   omits two distinct kinds of load-bearing knowledge:
   - **Experience pointers** (*transactive memory*): knowing *that* a fact was already
     established and *where* it lives (a workspace artifact path or `seq`), rather than
     bare handle tokens that merely name a file without recording what was already decoded
     from it.
   - **Derived technical facts** whose re-derivation costs tens of tool steps (decoded
     binary constants, parity equations, ABI/struct layouts, recovered keys). Forcing
     these into Instincts causes a procedural shape misfit and `INV-04` boilerplate bloat;
     keeping them inside Episode summaries causes premature loss when a producer phase
     closes before a consumer phase finishes; relegating them to `design/10` `envFacts`
     fails because `design/10` restricts residency to conflicting environment sources; and
     `design/15`'s opt-in `## Extra Notes` drawer is defined by negation ("residual notes")
     with no graph link to producer or consumer episodes.
2. **Uneven, ad-hoc ranking as checkpoint tracks grow.** Only Instincts currently carry a
   multi-factor retention score (scope, hard-constraint signal, sole-carrier protection,
   recency). Handles use depth-order plus blunt slicing; `extraNotes` drop oldest-first;
   and Pins sort purely by raw JEV `probability` across windows and compactions. As
   sessions grow across `C2+` compactions, high-value handles and facts have no principled
   salience order to decide what survives under the token cap.
3. **Un-audited JEV state/context conditioning and incomparable probabilities.** JEV
   probabilities are conditional estimates `P(predicate | card, window_state, question)`,
   not globally calibrated priorities. Auditing all six JEV call sites reveals concrete
   conditioning defects:
   - **Cross-question, cross-window, cross-compaction Pin ranking:** pin priority takes
     `max(s1a_instinct, s1b_corr)` across two different questions and two different window
     compositions (Stage 1A all-cards vs. Stage 1B survivors-only), then sorts across
     batches and across compactions before pin scoping runs — allowing a stale closed-episode
     pin from an earlier sparse window to evict a live global or open-episode constraint
     under `maxTotalPinTokens`.
   - **Window-contrast bias & missing prior-checkpoint context:** Stage 1A/1B pack up to
     64 cards per window without showing the prior checkpoint's already-resident instincts
     or facts; a card's raw score shifts with neighbor density and re-scores already-known
     items as novel.
   - **Asymmetric preview truncation blinding fact detection:** StepCard serialization
     caps tool outputs and appends middle-line hints exclusively for normative rule cues,
     leaving decoded numeric/hex tables and formulas hidden from `s1a_keep` and
     `technicalAnchor`.
   - **Witness-free grounding checks:** `evaluateInstinctConsolidation` asks JEV whether
     an instinct is grounded in the session while passing only the instinct list in `state`
     with zero session cards or evidence excerpts.
   - **Lifecycle-probe context gaps:** supersession inspects only instinct-flagged cards
     (missing ordinary passing-test or edit cards that falsify a premise) and accepts
     verdicts without a confidence/margin gate; `extraNotes` carry-forward inspects
     shadowed span tail cards rather than the retained active tail and open-episode goals;
     `closureVerification` lacks overall session acceptance criteria and silently shrinks
     per-card evidence caps when many episodes close together; and `instinctConsolidation`
     runs only within a single compaction's newly distilled instincts rather than across
     `prior + distilled`, allowing cross-compaction duplicates and toxic reflexes.
4. **Live-compaction state-integrity & Pass-2 starvation defects (`worklog/2026-12-10-steps-to-pass-r2-diagnosis.md`).**
   Forensic autopsy of `r2` `path-tracing` (`107` / `114` steps vs. `arm0`'s `45`) proved
   four P0 mechanics bugs independent of Step-2 feature flags:
   - **Destructive open-episode overwrite:** Cold Pass 2 never receives `existing.summary`
     for an ongoing open episode, and episode merge unconditionally replaces prior open
     summaries (`<= 170` words), wiping decoded `.rodata` tables on C4–C6 (`+66` / `+46`
     re-disassembly steps).
   - **Cold Pass-2 tool-output blindness:** Live plugin runs in Cold mode where non-error
     tool outputs (`objdump`, `readelf`, `cat`) are capped at `180` tokens and call args
     at `500` tokens, starving both episode summaries and fact extraction of full tables.
   - **Inverted `alignedSeqRange` manifest skew:** When DSH places a prior summary at
     `shadowedSeqs[0]` followed by older unshadowed tail nodes (`start > end`), the
     projector stops scanning at `event.seq > endSeq` before reaching the newer summary
     and its `plugin:onto-compact/manifest` record, pairing a 2-compactions-stale manifest
     with newer Markdown and emitting corrupt empty instincts (`When -> ->`).
   - **Silent-read Stage-1A drop, tail-meter skew & observability blind spot:** Stage 1A
     dropped all 7 silent disassembly-read cards in `arm1` C2 (`stage1BCalls = 0`) on
     260-char previews before Stage-1B `technicalAnchor` could run; `TokenMeter`'s 4
     chars/token heuristic underestimated dense assembly ~2× while counting stripped
     reasoning; and receipts lacked startup config and Step-2 flag/activity telemetry so
     the `r2` `--patch` miswire went undetected.

## Scope — what we touch

- `docs/modules/core/model.md`, `docs/modules/core/contract.md`,
  `docs/modules/core/properties.md`, and `docs/modules/core/verification.md` (three-track
  KG model, unified salience ranking contract, JEV conditioning invariants, and pin-merge
  scoping order).
- `docs/modules/dsh-plugin/contract.md`, `docs/modules/dsh-plugin/model.md`, and
  `docs/modules/dsh-plugin/verification.md` (policy surface migration from ad-hoc
  `extraNotes` to structured Working Facts and diagnostic receipt coverage for JEV
  conditioning telemetry).
- `design/03-checkpoint-output-contract.md` and `design/10-environment-facts.md`
  (amendment superseding the conflict-only residency filter for declarative facts and
  recording the re-derivation-cost residency law once empirically validated).
- Core checkpoint, projector, JEV scanner, and orchestrator modules after design approval
  and `r3` empirical gating. Does not touch frozen L2 corpora or historical evidence
  baselines.

## Model

### 1. Three-track general KG over a shared Entity/Handle graph

`onto-compact` partitions session memory along the standard cognitive/KG boundary
(process, procedural norm, declarative fact) anchored to one shared entity layer, with
zero domain-specific priors:

```mermaid
flowchart LR
    ENT["Shared Entity / Handle Layer<br/>(ranked paths, symbols, artifacts, seqs)"]
    EP["Track 1: Episodic (Process)<br/>Episodes: open / closed state, next steps"]
    IN["Track 2: Procedural (Normative)<br/>Instincts & Pins: Trigger -> Reflex -> Why"]
    WF["Track 3: Semantic (Declarative)<br/>Working Facts & Experience Pointers:<br/>Subject -> Value or Location [seq]"]

    EP -->|"operates on"| ENT
    IN -->|"scoped to"| ENT
    WF -->|"describes / points to"| ENT
    EP -.->|"produces / consumes"| WF
```

- **Shared Entity / Handle Layer:** canonical addressable referents (deepest file/artifact
  paths, symbols, full-width UUIDs, short commit SHAs, issue/thread IDs) shared across
  all tracks rather than duplicated as unranked string bags per episode.
- **Track 1 — Episodes (Process / Trajectory):** workstream status (`open` | `closed`),
  concise state summary, next steps, and `seqRanges`. Decays on closure without needing
  to cram multi-value technical tables into 1-line closed stubs.
- **Track 2 — Instincts & Pinned Constraints (Procedural / Normative):** reusable
  behavioral rules (`Trigger -> Reflex -> Why`, scope, premise/release) and verbatim
  hard constraints. Freed from carrying declarative constants or environment state.
- **Track 3 — Working Facts & Experience Pointers (Semantic / Declarative):** owned in
  full by `design/17-working-facts-and-experience-pointers.md` (cognitive/KG completeness,
  transactive-memory rate-distortion projection between `pointer` and `value`, graph-linked
  lifecycle `active -> pointer -> superseded | retired`, provenance lint, and expansion
  axes A–E). This design (`design/16`) owns the shared Entity/Handle ranking, unified
  salience order across all three tracks, and the JEV state-conditioning contract.

### 2. Unified KG salience ranking across all growing tracks

Every budget-bounded track (Entities/Handles, Working Facts, Instincts, Pins) replaces
ad-hoc slicing and raw-probability sorting with one shared tiered salience order:

1. **Tier 0 — Structural liveness & scope (hard lexical precedence):**
   `global` / `open`-episode-linked items strictly outrank `closed`-only or expired items.
   For Pins, scoping (`global` vs `episode`, `open` vs `closed`, expiry) MUST execute
   **before** capacity eviction under `maxTotalPinTokens` so closed/expired pins never
   evict active constraints.
2. **Tier 1 — Active-goal centrality:** graph distance / edge count connecting the node
   to currently `open` episodes (spreading activation from active work).
3. **Tier 2 — Sole-carrier uniqueness (IDF):** items whose distinctive referent or fact
   appears nowhere else in the rendered checkpoint outrank items already duplicated in
   open-episode prose.
4. **Tier 3 — Re-derivation / impact cost:** irreversible hard constraints and
   high-re-derivation ephemeral values outrank workspace pointers, which outrank easily
   re-checkable facts.
5. **Tier 4 — Confirmation & recency:** verification-confirmed or multi-turn recurring
   nodes outrank one-shot unverified mentions; superseded nodes score zero.

When a track still overflows its ceiling after deterministic tiered ranking, an optional
**same-batch comparative JEV tie-break** may rank only the borderline candidates inside
one shared `state` snapshot — never across disjoint windows or compactions.

### 3. JEV state-conditioning contract (three binding rules)

Every JEV predicate in the pipeline must satisfy three audit invariants:

- **Rule J1 — No cross-context raw-probability ranking.** Raw JEV `probability` and
  `confidence` values are valid solely for within-window categorical/threshold gating or
  same-batch relative comparison over an identical `state`. They MUST NEVER be used as
  a global sort key across different JEV windows, different questions, or different
  compactions (specifically eliminating `max(s1a_instinct, s1b_corr)` sorting in pin
  selection and cross-compaction `b.probability - a.probability` sorting in pin merge).
- **Rule J2 — Witness-in-state sufficiency ("no question without its witness").** Every
  JEV prompt's claim must be decidable from the `state` passed in that exact request:
  - Consolidation grounding checks (`learn__`) MUST either receive the anchored source
    card excerpt in `state` or be restricted strictly to structural/redundancy checks
    decidable from the instinct set alone.
  - Fact/anchor detection (`s1a_keep`, `technicalAnchor`) MUST receive deterministic
    technical-payload preview hints (numeric/hex tables, formulas, structured constants)
    parallel to `[rules: ...]` so output truncation never hides the target evidence.
  - Supersession MUST receive non-instinct state-change evidence (relevant edit/test
    deltas for the rule's scope) and gate `narrowed` / `superseded` flips on an explicit
    confidence/margin threshold rather than bare argmax.
  - Lifecycle checks (`closureVerification`, Working Fact retention) MUST receive active
    open-episode goals and retained-tail context, and must not silently collapse card
    evidence below the verification-output floor when multiple episodes close at once
    (chunking into multiple JEV batches instead).
- **Rule J3 — Prior-checkpoint awareness & fail-loud observability.** Stage 1A/1B receive
  a compact index of already-resident active instincts/facts (novelty conditioning),
  Stage 1A protects technical-fact cards from being dropped before Stage 1B
  `technicalAnchor`, and `instinctConsolidation` runs across `prior + distilled` instincts
  (rejecting empty `trigger`/`reflex` parses and boilerplate/toxic overrides). Plugin
  startup emits a resolved config artifact and every diagnostic receipt carries active
  policy flags, probe-activity counters, and per-window score distributions so config
  miswires and window-contrast drift fail loud rather than silently.

### 4. Projection & Cold Pass-2 State-Integrity Repairs (P0 Prerequisites)

- **Manifest-to-summary identity binding:** Projection MUST scan through `max(shadowedSeqs)`
  (never breaking early on an inverted `start > end` range) and bind `priorManifest` to
  the exact shadowed summary's `compactionId` / `seq` rather than `seq <= alignedSeqRange.end`.
- **Incremental open-episode synthesis:** Cold Pass 2 MUST pass each ongoing open
  episode's `existing.summary` as prior verified state to preserve/update rather than
  overwrite from scratch, with open single-episode budget lifted above 170 words.
- **Dynamic Pass-2 tool-output budget:** Replace the fixed `180`-token non-error tool
  output cap and `500`-token arg cap in Cold Pass 2 with dynamic shares of the per-card
  budget (boosted for `technicalAnchor`-flagged cards), aligning Pass-2 witness
  visibility with Rule J2.
- **Retained-tail calibration awareness:** Document and support explicit `retainTokens`
  calibration (and upstream/plugin exclusion of stripped reasoning + real-vs-meter ratio
  scaling) so 64k dense-assembly sessions do not land at `45k+` post-compaction context
  and thrash every 4–10 steps.

## Decision

1. **Sequence empirically in parallel with `r3`:** keep this design in `draft` while
   `r3` Stage 1 (`path-tracing` with the fixed Step 2 patches) measures whether carrying
   declarative facts and the three JEV probes moves **Steps to PASS** toward `arm0`.
2. **Adopt the P0 state-integrity repairs, JEV conditioning contract (Rules J1–J3),
   pin-scoping order fix, and fail-loud receipt observability unconditionally** as
   correctness repairs independent of `r3`'s outcome: inverted-range manifest skew,
   destructive open-episode overwrites, `180`-token Pass-2 truncation, pin eviction
   ordering, and witness-free JEV questions are verified structural bugs.
3. **Promote the 3-track KG (Working Facts & Experience Pointers) and unified salience
   ranker to implementation** once `r3` confirms declarative-fact preservation improves
   multi-compaction Steps-to-PASS (or diagnose threshold/retain-window bottlenecks first
   if `r3` shows no step reduction).

## Verification

- **Pin-scoping-before-eviction & no raw-probability pin ranking (Rule J1):**
  `npm test` (unit/regression suite in `tests/orchestrator.test.ts` and
  `tests/jev-scanner.test.ts`) fails if a closed or expired C1 pin with higher raw JEV
  `probability` evicts a live `global` or `open`-episode C2 pin under `maxTotalPinTokens`,
  or if pin ordering depends on incomparable cross-window `max(s1a, s1b)` scores instead
  of tiered salience.
- **Witness-in-state sufficiency (Rule J2):** `npm test` (`tests/jev-scanner.test.ts`,
  `tests/projector.test.ts`) fails if: (a) a JEV grounding question (`learn__`) is issued
  with zero source evidence in `state`; (b) a StepCard containing decoded numeric/hex
  constants beyond the 260-char tool-output preview omits technical preview hints in
  `serializeStepCardForJev`; (c) `closureVerification` drops per-episode evidence below
  its verification floor instead of splitting batches; or (d) `supersession` applies a
  low-confidence argmax flip without clearing the configured confidence/margin threshold.
- **Working Facts & Experience Pointers lifecycle:** `npm test` (`tests/checkpoint.test.ts`,
  `tests/orchestrator.test.ts`) fails if a Working Fact produced by a closed episode is
  prematurely dropped while a consuming episode in `activeForEpisodes` remains `open`, if
  it fails to auto-retire once all consuming episodes close, if pointer vs. value records
  fail lossless round-trip, or if `INV-02`/`INV-03`/`INV-04` fire on Working Fact lines.
- **P0 state-integrity & Pass-2 witness visibility:** `npm test`
  (`tests/projector.test.ts`, `tests/orchestrator.test.ts`, `tests/dsh-plugin-engine.test.ts`)
  fails if: (a) an inverted `shadowedSeqs` range (`start > end`) loads a stale
  `priorManifest` or emits an instinct with empty `trigger`/`reflex`; (b) Cold Pass 2
  omits `existing.summary` for an open episode or wipes prior verified facts on C2+;
  (c) a non-error disassembly/constant tool output is hard-clamped at 180 tokens when
  per-card budget allows more; (d) Stage 1A drops a high-constant read-only card before
  Stage 1B `technicalAnchor`; (e) `instinctConsolidation` ignores `priorInstincts`; or
  (f) plugin startup / `PluginReceipt` omits active `extraNotes` / `jevProbes` flags.
- **Unified salience ranking across growing tracks:** `npm test` (`tests/checkpoint.test.ts`)
  fails if open-episode-linked or sole-carrier handles/facts are evicted ahead of
  closed-only or narrative-duplicated entries when a track exceeds its token/count cap.
- **End-to-end Steps-to-PASS and cost measurement:** live 64k Terminal-Bench 2.1 replay
  (`path-tracing` plus `make-mips-interpreter`, comparing `arm0-control`, Step 2 `r3`,
  and the `design/16` 3-track + JEV-conditioned build via `eval/e2e/dsh/scorecard.py`)
  must verify whether Steps-to-PASS narrows toward `arm0-control` without regressing PASS
  rate, compaction error count (`0`), or `INV-01..06` ratchet ceilings.
- **Document & spine gates:** `node tools/doc-verify/run.mjs check --all`,
  `uv run --group test python -m pytest -q`, and `privacy_scan.py` pass with zero errors.

## Review

Drafted 2026-12-10 in parallel with `r3` Stage 1 (`path-tracing` Step 2 smoke) following
owner direction to (a) model experience pointers and derived technical facts natively in
KG theory, (b) introduce unified ranking for growing handle/fact tracks, and (c) audit
JEV probability dependence on supplied state/context. Owner approved promotion to
`reviewed` on 2026-12-10 (optimistic parallel track alongside `r3` Stage 1) to begin
module-doc updates and implementation.
