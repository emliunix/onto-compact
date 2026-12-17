# 26 — Checkpoint macro-frame, state hygiene, pin honesty, and 10,000-token budget distribution

## Status

landed

Note: Promoted `draft -> reviewed` (2026-12-17, `49532d3`) with `surfaceBudgetIdleTokens` (`18,000 -> 22,000`), `maxCheckpointTokens` (`6,000 -> 10,000`), and `maxTotalPinTokens` (`2,000 -> 1,000`) alignment; implemented (`53deffa`, `5259fb6`), hardened by live-verification fixes (`6022f24`, `8c904bb`), and closed `pending-retro -> landed` (2026-12-17) under `goals/04-state-hygiene-and-kg-revision.md`.

## Goal

Reorganize the model-visible compaction checkpoint into an always-on, primacy-and-recency-aligned four-section macro-frame (`## Session Intent`, `## Standing Constraints`, `## Current State`, `## Next Steps`), enforce truth-in-labeling and state hygiene across pins, end-of-span status, and next actions, and extend the manifest-free content budget ceiling from `6,000` to `10,000` tokens with a reconsidered section allocation table.

## User inputs

> Is it that we actually lost the constitute, the goal and the next steps?

> /swarm to check what other harness does compaction and how they treat these sections, and if there're better naming or framing for such content

> we definitely need this, and in the design we extend token budget for compaction output to 10k for added content, and the distribution among sections are subject to reconsider

> So the exploration's main purpose is 1. what mechanism they use 2. what output content they have

## Problem statement

Real-agent evaluation of a live `onto-compact` compaction output alongside a cross-harness benchmark (`DSH 0.3.0-rc.1`, `Claude Code v2.1.335`, `OpenAI Codex`, `Factory.ai Droid`, `Pi 0.73.1`, `OpenCode`, `Cline`, `Roo Code`, `Aider`, `OpenHands`, `Manus`, and `Letta`) and codebase inspection surfaced five structural defects in checkpoint rendering and budgeting:

1. **Missing primacy frame and buried next steps.** In `src/memory/checkpoint.ts`, the intent lane (`## Session Intent Frame`) stays off by default, so checkpoints open with distilled behavioral rules before stating what the session is trying to accomplish, while actionable next steps sit buried inside `## Episodes & Active State` (`### Active Next Steps`) rather than closing the summary near the retained conversation tail.
2. **Stale next steps and absent end-of-span grounding.** `src/pipeline/orchestrator.ts` aggregates per-episode next steps without reconciling them against end-of-span Working Facts or tail tool outcomes, allowing completed build, install, or edit tasks to survive as "Active Next Steps", while the checkpoint lacks an explicit grounded snapshot of current artifact, build, verification, and repository state.
3. **Unlabeled low-confidence pins and truncated "Verbatim" claims.** `src/jev/scan.ts` contains undocumented threshold backdoors (`userCorrectionOrPushback >= 0.62`, and `collaborationOrTasteSignal >= 0.7 && userCorrectionOrPushback >= 0.42`) that admit borderline turns past `pinProbabilityThreshold` (`0.85`). Simultaneously, `DEFAULT_POLICY` silently tightens `maxPinTokens` (`130`) and `maxTotalPinTokens` (`550`), `src/jev/heuristic.ts` clamps excerpts at `380` characters, and the serializer trims pins and next steps with `...` or `...[truncated]...`—presenting truncated text under a `Verbatim` label and cutting actionable commands mid-sentence at `120`–`180` characters.
4. **High reference noise and flat ordering.** Raw UUIDs, commit hashes, and sequence anchors clutter inline state alongside actionable paths and verification commands, and sections lack an explicit dependency-then-chronology ordering contract.
5. **Starved and inconsistent `6,000`-token budget allocation.** `Working Facts`, `Next Steps`, and `Extra Notes` are absent from `CATEGORY_BUDGET_TABLE` (`src/categories/budget.ts`), while hidden clamps in `src/memory/working-facts.ts` (`1,800` default / `2,400` steered) and `src/memory/extra-notes.ts` (`1,080`) prevent scaling cleanly. Extending the cap to `10,000` tokens by uniform `1.67x` multiplication would inflate instinct boilerplate while starving `pins`, `Working Facts`, `Current State`, and `Next Steps`. Furthermore, architecture gate `G2` (`experiments/architecture-gates/policy-baseline.json`) couples `idleRetainTokens` (`10,000`) plus `maxCheckpointTokens` to `surfaceBudgetIdleTokens <= 18,000`, which would fail at `10,000 + 10,000 = 20,000` without an explicit ceiling update.

## Scope — what we touch

- `src/categories/budget.ts` and `src/memory/trim-hierarchy.ts` for the `10,000`-token content cap, reconsidered `v3` category budget table, and trim-ladder updates.
- `src/memory/checkpoint.ts`, `src/memory/working-facts.ts`, `src/memory/extra-notes.ts`, and `src/pipeline/orchestrator.ts` for the always-on four-section macro-frame, dual-heading Markdown parsing, grounded `### State Now` and reference offloading, end-of-span next-step pruning, whole-item anti-truncation behavior, and updated default budgets.
- `src/jev/scan.ts` and `src/jev/heuristic.ts` for enforcing `pinProbabilityThreshold` (`0.85`), removing the hardcoded `380`-character clamp, and decoupling verbatim preservation from paraphrased compression.
- `packages/dsh-plugin/src/index.ts`, `packages/dsh-plugin/src/invariants.ts`, and `tests/checkpoint_invariant_scan.py` for synchronized `10,000`-token plugin schema defaults and dual-heading invariant scanning.
- `design/01-onto-compact.md` and `experiments/architecture-gates/policy-baseline.json` (plus `eval/e2e/dsh/arms/treatment-default.patch.yml` and `eval/e2e/dsh/arms/treatment-t4-glm54.patch.yml`) for the `maxCheckpointTokens` (`10,000`), `maxPinTokens` / `maxTotalPinTokens` unification, and `surfaceBudgetIdleTokens` (`22,000`) alignment.
- Module canon documents updated ahead of code: `docs/modules/categories/{contract,properties}.md`, `docs/modules/core/{contract,model,properties}.md`, `docs/modules/dsh-plugin/{contract,model}.md`, `docs/modules/jev/{contract,model}.md`, and `docs/modules/memory/{contract,model,verification}.md`.
- Baseline updates alongside implementation for serialization and mock-fixture tests: `tests/categories/flags-off-neutrality.test.ts`, `tests/data/ws-c0-neutrality-golden.json`, `tests/categories/fixtures.ts`, `tests/categories/category-lanes.test.ts`, `tests/memory/checkpoint-roundtrip-and-trim.test.ts`, `tests/memory/working-facts.test.ts`, `tests/memory/extra-notes-and-fidelity.test.ts`, `tests/dsh-plugin/config.test.ts`, and `tests/dsh-plugin/compose.test.ts`.

Not touched: the 50 frozen checkpoint fixtures governed by `tests/data/checkpoint-invariant-baselines.json`, `eval/l1/snapshot/`, `eval/e2e/dsh/scorecard.py`, `eval/l2/src/grader.ts`, and new structural invariant IDs beyond `INV-01..06` (`design/05-checkpoint-budget-distribution.md`).

## Rationale

**Primacy for intent and constraints; recency for live state and next steps.** Across frontier coding harnesses (`Claude Code`, `Factory.ai Droid`, `Pi`, `OpenCode`, `OpenHands`) and serial-position research (*Lost in the Middle*; Chroma *Context Rot*), decoder-only models attend most strongly to the top edge (framing what goal and rules govern interpretation) and the bottom edge immediately before the uncompacted tail (what remains to execute next). Avoiding the label `Constitution` prevents semantic collision with repository governance (`constitution.md`), `INV-01..06`, and safety-dogma priors, whereas `## Session Intent` and `## Standing Constraints` capture intent and premise-scoped obligations without overclaiming permanence.

**Observed-only `State Now` and reconciled `Next Steps` eliminate self-contradiction.** `Pi` and `OpenCode` explicitly instruct recency-wins updates that graduate completed tasks out of `Active` and preserve build, test, and repository state. Pairing structured `### State Now` (strictly restricted to directly observed span outcomes—never synthesized guesses) with end-of-span pruning over `## Next Steps` eliminates stale instructions without abandoning `onto-compact`'s provenance model.

**Honesty over synthetic recall on constraints.** Promoting uncalibrated `0.62` or `0.70 / 0.42` conversation fragments into a section claiming `Verbatim` authority trains the resuming agent to either distrust real constraints or obey noisy chatter. Enforcing the designed `0.85` pin threshold, matching `maxPinTokens = 300`, forbidding ellipses under `Verbatim` labels, and falling back explicitly to labeled paraphrases with sequence pointers restores trust without silencing mid-confidence norms that fit better as distilled instincts or soft guidance.

**Targeted allocation across `10,000` tokens beats linear inflation.** Unconstrained linear scaling from `6,000` to `10,000` would double `verdicts-boilerplate` while leaving `pins` underfunded relative to `design/01-onto-compact.md` (`300` per pin / `2,000` total ceiling) and leaving `Working Facts` and `Next Steps` unmodeled. Re-anchoring the `v3` table around actual failure modes—while keeping `env-facts` folded into `Working Facts` (`design/17-working-facts-and-experience-pointers.md`), `open-loops` merged into `Next Steps`, `lexicon` at zero (`design/04-checkpoint-category-coverage.md`), and all unablated allocations tagged `provisional`—keeps `design/05-checkpoint-budget-distribution.md`'s evidence discipline intact.

## Model

1. **Four-section checkpoint macro-frame (`<compacted-summary>` order):**
   - `## Session Intent` (always emitted at top; `intent` budget): 1–3 concise lines naming the active goal plus any explicit supersession/pivot edge.
   - `## Standing Constraints` (`pins`, `verdicts`, `verdicts-boilerplate` budgets):
     - `### Pinned Constraints`: admitted strictly at `p >= pinProbabilityThreshold` (`0.85`); full verbatim directives or—if compressed under budget—plain paraphrases carrying `[paraphrased; full text at seq N]` with zero mid-sentence ellipsis inside any `Verbatim` block.
     - `### Active Instincts`: scope-bound and premise-gated distilled behavioral rules, enforcing `INV-04` (boilerplate never exceeds core verdict spend).
   - `## Current State` (`current-state-episodes`, `working-facts`, `handles`, `extra-notes` budgets):
     - `### State Now`: concise grounded snapshot built solely from directly observed end-of-span evidence (built/installed artifacts, latest observed test/build/typecheck status, clean/dirty or commit state, running-process staleness when attested); omits unverified fields rather than inferring them.
     - `### Working Facts`: active single-winner beliefs (plus optional contrastive defeat tail or paired `CONFLICT` marker per `design/25-episode-grounding-cluster-revision-and-kg-forgetting.md`), ordered by causal dependency and recency.
     - `### Episodes`: ordered chronologically and by dependency, keeping active narrative on open episodes and compact stubs on closed episodes (`### Cross-Episode Dependencies` when non-empty).
     - `### Extra Notes` (optional open-world notes and opt-in scar headroom, first resident to yield under pressure).
     - `### Reference Anchors`: trailing index holding long UUIDs, commit hashes, and raw `seq` provenance tuples so inline `Working Facts` and `Next Steps` stay readable with paths and verification commands intact.
   - `## Next Steps` (always promoted to the bottom edge before the retained recent conversation tail; `next-steps` budget): ordered actionable steps pruned against end-of-span `### State Now` and final `Working Facts`, serialized whole without `120`–`180`-character mid-sentence truncation.

2. **Dual-heading reader compatibility:**
   - All checkpoint readers and invariant scanners parse both the four new macro-frame headings (plus `### Pinned Constraints`, `### Active Instincts`, `### State Now`, `### Reference Anchors`) and the legacy headings (`## Active Instincts & Constraints`, `## Episodes & Active State`, `### Active Next Steps`, `## Session Intent Frame`), preserving exact invariant counts across all 50 frozen baseline checkpoints in `tests/data/checkpoint-invariant-baselines.json`.

3. **Unmodified failure-safe rules and `v3` provisional `10,000`-token budget table:**
   - The `10,000`-token cap governs model-visible checkpoint content only; the out-of-band journal manifest remains excluded (`design/03-checkpoint-output-contract.md`), `framedSummaryTokens < shadowedRouteTokens` holds, and no invariant ID outside `INV-01..06` is introduced before ablation grading.
   - Hidden fixed-token clamps in `resolveMaxWorkingFactsTokens` (`1,800` default) and `resolveMaxExtraNotesTokens` (`1,080`) yield to the resolved category ceilings (`2,400` default / `3,000` steered for `working-facts`, `500` default for `extra-notes`).
   - Reconsidered `v3` budget distribution across `CONTENT_CAP_TOKENS = 10_000`:

| Category ID | `v3` Tokens | Share | Evidence Grade | Resident | Yield Rank | Role / Notes |
|---|---:|---:|---|---|---|---|
| `extra-notes` | `500` | `5.0%` | `provisional` | true | `10` | Open-world notes + opt-in dead-end scars; first to yield |
| `current-state-episodes` | `1,400` | `14.0%` | `provisional` | true | `20` / `60` | Closed stubs yield first (`20`); `State Now`, deps, open narrative yield later (`60`) |
| `verdicts-boilerplate` | `900` | `9.0%` | `ablation-backed` | true | `30` | Sub-proportional cap prevents `INV-04` bloat |
| `handles` | `900` | `9.0%` | `ablation-backed` | true | `70` | Covers inline paths/commands + `Reference Anchors` |
| `working-facts` | `2,400` | `24.0%` | `provisional` | true | `75` | Absorbs `env-facts` (`design/17`) + `design/25` contrastive tails |
| `next-steps` | `550` | `5.5%` | `provisional` | true | `80` | Absorbs `open-loops`; full multi-command steps without `...` cuts |
| `pins` | `1,000` | `10.0%` | `provisional` | true | `85` | Supports up to `300`-tok unclipped pins (`<= 1,000` total) |
| `verdicts` | `2,000` | `20.0%` | `ablation-backed` | true | `90` | Core reflex verdicts; yields last among actionable rules |
| `intent` | `350` | `3.5%` | `density-inferred` | true | `95` | Primacy frame; native density fits `<= 350` tokens |
| **Total** | **`10,000`** | **`100.0%`** | — | — | — | Retired at `0`: `lexicon` (rejected), `env-facts` (in `working-facts`), `open-loops` (in `next-steps`) |

## Decision

1. **Promote the four-section macro-frame to default emission** (`## Session Intent`, `## Standing Constraints`, `## Current State`, `## Next Steps`) while maintaining dual-heading parsing in `src/memory/checkpoint.ts`, `tests/checkpoint_invariant_scan.py`, and `packages/dsh-plugin/src/invariants.ts` so historical baselines stay unbroken.
2. **Add grounded `### State Now`, `### Reference Anchors`, and end-of-span Next-Steps pruning**, strictly forbidding speculative status fabrication and moving raw UUID/SHA provenance noise out of inline operational text.
3. **Restore pin threshold and representation integrity**: remove the `0.62` and `0.70 / 0.42` admission backdoors in `src/jev/scan.ts`, unify scanner/policy pin caps to `maxPinTokens = 300` and `maxTotalPinTokens = 1_000` (lifting the `380`-character excerpt clamp in `src/jev/heuristic.ts`), forbid `...` / `...[truncated]...` inside any item labeled `Verbatim`, reorder `pin-width-cap` below `boilerplate-eliminate` in `src/memory/trim-hierarchy.ts`, and replace `120`–`180`-character chopping on `Next Steps` with whole-item token budgeting.
4. **Adopt the `10,000`-token content cap and `v3` table**: set `CONTENT_CAP_TOKENS = 10_000`, `DEFAULT_POLICY.maxCheckpointTokens = 10_000`, `serializeCheckpoint` default `10_000`, and DSH plugin `maxContentTokens` default `10_000`; lift hidden clamps in `src/memory/working-facts.ts` and `src/memory/extra-notes.ts`; amend `surfaceBudgetIdleTokens` in `design/01-onto-compact.md` and `experiments/architecture-gates/policy-baseline.json` from `18,000` to `22,000` alongside `maxPinTokens = 300` and `maxTotalPinTokens = 1,000`; and re-baseline the affected golden/mock test fixtures at implementation time.

## Verification

- **Macro-frame ordering and dual-heading preservation** (`uv run --group test python -m pytest -q tests/test_checkpoint_invariants.py`, `tests/dsh-plugin/invariant-parity.test.ts`, `tests/memory/checkpoint-roundtrip-and-trim.test.ts`): emitting a checkpoint renders `## Session Intent`, `## Standing Constraints`, `## Current State`, and `## Next Steps` in exact order while all 50 frozen baseline checkpoints in `tests/data/checkpoint-invariant-baselines.json` pass unchanged under `parse_onto` and `parseOnto`. The claim is false if any baseline regresses or `serializeCheckpoint` omits any of the four top-level headings.
- **Pin threshold honesty and zero-ellipsis verbatim contract** (`tests/jev/jev-scan-and-fallback.test.ts`, `tests/memory/checkpoint-roundtrip-and-trim.test.ts`): Stage-1B cards scoring `0.62`–`0.73` below `0.85` are excluded from `Pinned Constraints` unless `probability >= 0.85`; any rendered constraint marked `Verbatim` contains zero `...` or `...[truncated]...` substrings; and a long multi-step Next Step (`> 180` characters, `<= 150` tokens) renders intact without `...` clipping inside the `550`-token `next-steps` budget. The claim is false if sub-`0.85` pins enter `Pinned Constraints` or any `Verbatim` entry contains truncation markers.
- **End-of-span Next-Steps pruning and grounded `State Now`** (`tests/pipeline/unified-steering-and-routing.test.ts`, `tests/memory/working-facts-projection.test.ts`): a span whose earlier episode emits `"rebuild and reinstall tarball"` and whose later working facts / tail tool records verify the tarball build and install prunes the completed action from `## Next Steps` and surfaces the verified build/install state in `### State Now`. The claim is false if completed steps persist in `## Next Steps` or unattested fields appear in `### State Now`.
- **10k budget resolution, clamp lift, and Architecture Gate `G2`** (`tests/categories/flags-off-neutrality.test.ts`, `tests/memory/working-facts.test.ts`, `python3 experiments/architecture-gates/gates.py`, `python3 experiments/architecture-gates/seed_violations.py`): `resolveCategoryBudget({}, 10_000)` sums to `10,000`, `resolveMaxWorkingFactsTokens(10_000)` returns `2,400` (`3,000` for `fact-heavy`), and `gates.py` + `seed_violations.py` pass after syncing `policy-baseline.json`. The claim is false if the category sum differs from `10,000`, working facts remain capped at `1,800`, or `G2` fails on `surfaceBudgetIdleTokens`.
- **End-to-end live-quality regression check**: replaying a multi-edit diagnostic session under the `design/25` + `design/26` pipeline with a `64k` judge budget eliminates contradictory state pairs, stale next steps, `0.62` pins, and truncated verbatim constraints under a fresh live-agent rubric grade.

## Review

Authored 2026-12-17 by the coordinating session from live-agent compaction evaluation feedback, cross-harness benchmarking across 14 systems/frameworks, and codebase ground-truth audits (`src/memory/checkpoint.ts`, `src/jev/scan.ts`, `src/categories/budget.ts`, `experiments/architecture-gates/policy-baseline.json`). Promoted to `reviewed` on 2026-12-17 (`49532d3`, WS-1) and implemented across `53deffa` and `5259fb6` (WS-3: macro-frame emission & dual-heading parsing, grounded `### State Now` and `### Reference Anchors`, end-of-span Next-Steps pruning, `>= 0.85` pin honesty and zero-ellipsis verbatim enforcement, `10,000`-token `v3` budget table, Gate `G2` sync, and module canon updates). Live `64k` evaluation (`worklog/2026-12-17-goals04-live-64k-verification.md`) passed cross-family rubric grading (`8.3/10` Cold, `8.2/10` Hot vs `4.7/10` Before) and surfaced two `State Now` edge cases fixed in `6022f24` (lowercase `fail` prose false-positive + PTC command parsing) and `8c904bb` (`SHELL_EXEC_TOOL_RE` tool filter + replay label sync). Non-blocking follow-ups recorded in the worklog: `10k`-headroom `INV-04` conciseness (`4` soft lines on `ac193334` Hot below cap) and dead-premise instinct retirement. Landed 2026-12-17.
