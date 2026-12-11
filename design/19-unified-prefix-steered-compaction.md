# 19 — Unified Prefix-Steered Compaction Strategy (`T2-Steer` Knobs)

## Status

reviewed

## Goal

Eliminate the legacy dual `hot` vs. `cold` authoring split in `onto-compact` and replace
it with **one unified compaction strategy**: an optional warm-prefix **`T2-Steer`** step
that exploits the main session's already-hot KV cache to emit compact, strictly typed
`CompactionKnobs`, feeding a single decomposed authoring, JEV-auditing, and bounded
memory-projection pipeline.

## Problem statement

Maintaining two parallel Pass-2 authoring pipelines (`runHotPass2` vs. `runColdPass2` in
`src/orchestrator.ts`) created both architectural drift and a live performance paradox:

1. **Dual-world maintenance drift:** Every ontology, prompt, Working-Fact, Extra-Notes,
   and JEV-probe change had to be duplicated across monolithic `buildHotPass2SpotlightPrompt`
   / `parseHotPass2Response` and decomposed Cold Pass-2 (`pass0-cold`, `pass2-episode`,
   `pass2-instinct`), plus `HotPass2FallbackReason` recovery code.
2. **Wasted hot KV prefix in live DSH:** Live compaction (`packages/dsh-plugin/src/index.ts`)
   fires immediately after an active turn when the main session's ~64k KV prefix cache is
   100% hot, yet the plugin forces `mode: "cold"` because monolithic `runHotPass2` is too
   fragile to author an entire 4,000-token multi-track checkpoint in one JSON blob.
   Throwing away the hot prefix forces Cold Pass-2 to guess episode focus, priority tool
   outputs, and superseded facts purely from compressed step cards.
3. **Cold-wake cost protection must remain intact:** On cold wakes (expired KV prefix
   TTL or offline cold replays), we must never pay uncached full-session `T2` prefill.

## Scope — what we touch

- `src/types.ts` — define typed `CompactionKnobs`, `CompactionKnobBudgetProfile`,
  `CompactionSteeringResult`, and unified cache-state input (`cacheState: "warm" | "cold"`)
  replacing monolithic Hot Pass-2 fallback types; add `steering` telemetry on
  `CompactionDiagnosticReceipt`.
- `src/pipeline/orchestrator.ts`, `src/pipeline/prompts.ts`, `src/pipeline/parsers.ts`,
  and `src/pipeline/diagnostics.ts` — remove monolithic
  `runHotPass2` / `buildHotPass2SpotlightPrompt` / `parseHotPass2Response`; add bounded
  warm-prefix `runWarmPrefixSteering` (`T2-Steer`, ~150–400 output tokens) and
  deterministic `clampCompactionKnobs`; feed clamped knobs into the single unified
  authoring + JEV + memory-projection pipeline.
- `src/memory/checkpoint.ts`, `src/memory/working-facts.ts`, and `src/memory/trim-hierarchy.ts`
  — honor clamped knob inputs: `budgetProfile` ratio bias, `keepValueFactIds`,
  `demoteToPointerIds`, and `retireFactIds` (strictly inside hard safety invariants).
- `packages/dsh-plugin/src/index.ts` and `packages/dsh-plugin/src/receipt.ts` — detect
  warm vs. cold prefix cache state from DSH turn recency / cache TTL (enabling `T2-Steer`
  when warm, skipping cleanly when cold) and record `steering` telemetry on
  `PluginReceipt`.
- `docs/principles.md`, `docs/tech-inventory.md`, `docs/architecture.md`, and owning
  module docs under `docs/modules/`.
- Unit and replay tests under `tests/`.

## Rationale — Theoretical and Systems Analysis

This design aligns every constraint in `docs/principles.md` and `docs/tech-inventory.md`:

1. **Prefix-cache economics (`T2`):** Appending one short steering prompt onto the
   already-warm main-session prefix reads ~95% from KV cache and generates only
   ~150–400 output tokens (low latency, negligible cost, near-zero truncation risk).
   When the prefix cache is cold, `T2-Steer` is skipped automatically (`0` uncached
   full-session prefill) and neutral default knobs + compact `pass0-cold` run instead.
2. **First-hand transactive knowledge without monolithic fragility:** The main session
   holding the full verbatim context knows better than any card-sliced summarizer:
   - which episode is truly active and what its next concrete milestone is,
   - which exact `seq`s hold load-bearing disassembly/spec outputs needed next,
   - which prior Working Facts are superseded, solved, or still load-bearing inline.
   Emitting these as **typed knobs** transfers first-hand intent into the focused
   per-episode / per-chunk pipeline without asking one call to write the whole checkpoint.
3. **Single unified pipeline (no dual-world split):** Downstream of `clampCompactionKnobs`,
   there is strictly **one** execution path regardless of whether the session arrived
   warm or cold. Removing `runHotPass2` eliminates duplicate prompts, duplicate parsers,
   and Hot/Cold behavioral drift.
4. **Defense in depth (Knobs Steer, JEV Audits, Analytical Clamps):**
   The main session is an untrusted advisor with high context visibility, not an
   unchecked authority:
   - **Analytical clamp** bounds all numeric ratios, validates `prioritySeqs` against
     `shadowedSeqs`, rejects unknown IDs, and preserves `scope: "user"` provenance,
     literal provenance lint, shrink invariant, and `maxCheckpointTokens`.
   - **JEV independent audit** still verifies every `candidateCloseId`
     (`closureVerification`), checks non-user instincts against verified user specs
     (`evaluateUserSpecConflicts`), runs `instinctConsolidation`, and resolves blocked
     Working-Fact contradictions (`evaluateWorkingFactBeliefRevision`).

## Model

### 1. Typed `CompactionKnobs` Contract (Provisional Empirical Starting Set)

Per owner ruling (2026-12-11), the specific `CompactionKnobs` field set below is an
**empirical starting contract**, not a locked specification: knobs remain subject to
smoke/eval evidence and observed agent needs, and fields may be added, pruned, or
re-tuned strictly on measurement. Every field is optional so the warm session may omit
knobs it has no signal on.

```ts
export type CompactionKnobBudgetProfile = "fact-heavy" | "balanced" | "rule-heavy";

export interface CompactionKnobs {
  /** Episode intent from the warm main session (replaces cold Pass-0 guessing when valid). */
  openEpisodeIds?: string[];
  candidateCloseIds?: string[];
  nextMilestone?: string;
  /** Exact shadowed seqs that must receive full verbatim Pass-2 tool-output budget (clamped <= 12). */
  prioritySeqs?: number[];
  /** Active workspace artifact paths load-bearing for upcoming steps (clamped <= 12). */
  activeArtifactPaths?: string[];
  /** Budget profile biasing Track 3 Working Facts vs Track 1/2 allocation within clamped rails. */
  budgetProfile?: CompactionKnobBudgetProfile;
  /** First-hand Working-Fact lifecycle directives referencing existing FACT-NN IDs. */
  retireFactIds?: string[];
  keepValueFactIds?: string[];
  demoteToPointerIds?: string[];
  /** Short focus hint (<= 160 chars) for the open-world Extra Notes overflow sensor. */
  extraNotesFocus?: string;
}
```

### 2. Unified Pipeline Flow (Single Strategy)

1. **Front-end steering (`cacheState === "warm"` only):**
   - When the session KV prefix is warm (`primaryLlm` available, live post-turn within
     cache TTL) and steering is enabled, run 1 bounded `T2-Steer` call (`maxOutputTokens: 600`)
     on the warm session prefix with a compact manifest header (active episode IDs +
     active `FACT-NN` IDs/subjects).
   - If the call fails, times out, or emits invalid JSON, record `steeringStatus: "fallback_neutral"`
     and continue cleanly with neutral default knobs — never abort compaction.
   - When `cacheState === "cold"`, skip `T2-Steer` completely (`steeringStatus: "skipped_cold"`)
     and run compact `pass0-cold` + neutral default knobs.
2. **Deterministic `clampCompactionKnobs(raw, span, priorManifest, policy)`:**
   - Filter `prioritySeqs` strictly to seqs present in `span.shadowedSeqs` (cap `12`).
   - Filter `retireFactIds`, `keepValueFactIds`, `demoteToPointerIds` strictly to active
     IDs in `priorManifest.workingFacts` (disjoint precedence: `keepValue` > `demote` > `retire`
     if contradictory).
   - Map `budgetProfile` strictly within clamped `maxWorkingFactsTokens` rails
     (`fact-heavy`: `0.40`, `balanced`: `0.30`, `rule-heavy`: `0.22` of `maxCheckpointTokens`,
     capped at `2,400` tokens; pins and verified `user` instincts remain strictly protected).
   - Truncate `nextMilestone` / `extraNotesFocus` to `<= 160` chars.
3. **Single Unified Downstream Execution:**
   - **Pass-0 / Episode topology:** If `T2-Steer` supplied valid episode intent matching
     existing episodes (and no new unmapped workstream requires cold discovery), seed
     Pass-0 directly; otherwise run compact `pass0-cold` conditioned on `nextMilestone`.
   - **Stage 1A/1B JEV scan + `prioritySeqs` boost:** Cards covering `prioritySeqs`
     automatically receive technical-anchor protection and full dynamic Pass-2 tool-output
     budget (`P0-2`).
   - **Unified Pass-2 Authoring (`T3` Episodes/Working Facts/Extra Notes + `T4` Instincts):**
     One single set of prompts and parsers; receives `nextMilestone`, `PRIOR ACTIVE WORKING FACTS`,
     and `extraNotesFocus`.
   - **Independent JEV Audit (`T1`):** `closureVerification` on all `candidateCloseIds`,
     `instinctConsolidation`, `evaluateUserSpecConflicts`, and blocked
     `evaluateWorkingFactBeliefRevision`.
   - **Memory Merge & Bounded Projection:** Applies clamped `retireFactIds` (archiving
     into `archivedWorkingFacts`), boosts Landlord utility weight for `keepValueFactIds`
     (never overriding `isCheapPointerDemotable` safety or `maxCheckpointTokens`), allows
     `demoteToPointerIds` when cheap-demotable, runs normalized provenance lint, and
     commits via `dsh-plugin`.

### 3. Retirement of Legacy Monolithic Hot Pass-2

Remove `runHotPass2`, `buildHotPass2SpotlightPrompt`, `parseHotPass2Response`, and
`HotPass2FallbackReason` completely (per zero-dual-world hygiene). Callers pass
`cacheState: "warm" | "cold"` (with `mode` cleanly updated across internal callers and
tests in the same change).

## Decision

1. Adopt **one unified compaction strategy** centered on optional warm-prefix `T2-Steer`
   typed `CompactionKnobs` feeding a single decomposed authoring, JEV-auditing, and
   memory-projection pipeline.
2. Retire the monolithic `runHotPass2` pipeline completely instead of carrying two
   divergent authoring engines.
3. Sequence delivery cleanly: land the `core` structural breakdown (`84c4b007`), then
   implement `design/18` + `design/19` on the decomposed modules, run offline live smoke
   + manual inspection, and then launch the next full formal 64k evaluation (`r5`).

## Verification

- **Knob clamping & safety invariants (`npm test`):**
  - Unknown `prioritySeqs` outside `shadowedSeqs`, unknown `FACT-NN` IDs, contradictory
    `keepValue`/`retire` directives, and out-of-range budget profiles are deterministically
    clamped without mutating hard authority (`scope: "user"`), literal provenance lint,
    or `maxCheckpointTokens`.
  - Malformed/failed `T2-Steer` response degrades cleanly to neutral knobs with
    `steeringStatus: "fallback_neutral"` and zero compaction failure.
- **Warm vs. cold cache discipline (`npm test`):**
  - `cacheState: "warm"` invokes `T2-Steer` once on `primaryLlm` (bounded `maxOutputTokens`),
    passes `prioritySeqs` into full-budget Pass-2 card formatting, honors `budgetProfile`,
    and still runs independent JEV `closureVerification` on `candidateCloseIds`.
  - `cacheState: "cold"` makes `0` warm-prefix `T2-Steer` calls (`steeringStatus: "skipped_cold"`)
    and runs the exact same downstream unified pipeline.
- **No dual-world remnants:** `runHotPass2` and `buildHotPass2SpotlightPrompt` are absent
  from `src/`; `tests/test_layering.py`, `tests/test_canon_docs.py`, `npm test`,
  `uv run --group test python -m pytest -q`, `node tools/doc-verify/run.mjs check --all`,
  and `privacy_scan.py` all pass.
- **Offline live smoke + formal 64k eval (`r5`):**
  - Offline replay smoke on real `r3`/`r4` sessions verifies warm `T2-Steer` cache-read
    ratio, knob quality, `Working Facts` + `extraNotes` overflow separation, and 0
    forged `user` rules.
  - Full 5-task 64k formal eval (`r5`) compared against `arm0-control`, `e562c6a`, and
    `r4` via `eval/e2e/dsh/scorecard.py`.

## Review

Approved by owner 2026-12-11 (unified single-strategy architecture with warm-prefix
`T2-Steer` knobs and full retirement of the legacy `hot`/`cold` authoring split; exact
knob inventory explicitly kept provisional and subject to smoke/eval measurement and
observed agent needs). Promoted to `reviewed` for implementation onto the decomposed
module layout, followed by offline smoke and formal 64k evaluation.
