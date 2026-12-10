# 13 — The DSH plugin: onto-compact's checkpoint content inside DSH's compaction lifecycle

## Status

reviewed

## Goal

Turn `onto-compact` from an engine library plus offline replay bench into a real DeepSeek
Harness (DSH) plugin that runs live inside a DSH session, so the Harbor × Terminal-Bench 2.1
evaluation (`eval/e2e/dsh/`, design/02's L3 gate) can measure the incremental effect of
onto-compact's checkpoint content against stock DSH — identical lifecycle, identical trigger,
identical retained tail, only the summary content differing.

## Problem statement

The repository exports an engine (`src/index.ts`), not a plugin. Nothing in it subclasses
DSH's compaction seam, so no live DSH session has ever compacted with an onto-compact
checkpoint; every claim to date is replay-side. DSH's seam (`@deepseek-ai/dsh-compaction`,
unchanged in 0.2.2-rc.5 and 0.2.3-alpha.2) is an abstract `CompactionEngine` with three
operations — `compactIfNeeded` (step-boundary pressure and provider-confirmed overflow),
`compactNow` (manual), `compactRegion` (explicit span) — and the shipped backend
`dsh-compaction-basic` implements them around a log-recorded bracket (`compaction/start` →
`compaction/end`), exactly one surface mutation (the summary rides a `user/message`
replacement; all `compaction/*` events stay log-only), shrink validation, tool-pairing
balance, cancellation, and shadowed-token accounting on `ctx.tokenMeter`.

The hard part of a compaction plugin is that lifecycle, not the summary text. A full
`CompactionEngine` subclass must reproduce all of it correctly on a DSH version whose
replay surface is recorded `NOT_TESTED` for this project (`experiments/dsh-surface`: desktop
0.2.3-alpha.2 differs in system-message estimation, `SessionSurface.systemNodes`, and the
protected-initial-system guard). Meanwhile the content side — episode projection, JEV typed
judgment, two-track checkpoint assembly, handles, verdicts, the trim hierarchy, the category
lanes — is what the whole category epic measured and what the E2E eval exists to test.

`BasicCompactionEngine` exposes exactly one subclass hook: `protected summarize(input, agent,
signal): Promise<SummaryResult>` — "override this sole hook for a template or remote
summarizer" (the basic engine's index module). Pressure, retention, region selection,
cited source events, shrink validation, and shadowed-token accounting stay on the inherited
engine; `region.ts` frames whatever the hook returns with the checkpoint preamble and the
stable `<compacted-summary>` marker.

## Scope — what we touch

A new package, `packages/dsh-plugin/` (`onto-compact-dsh`), outside the core package exactly
as `docs/modules/core/contract.md` already places it ("Live-side — the plugin adapter,
outside this package"). It changes these module documents before code lands:

- `docs/modules/dsh-plugin/contract.md`, `model.md`, `properties.md`, `verification.md` — new.
- `docs/modules/core/contract.md` — the "Manifest seam" paragraph gains the live-side call
  sequence this design fixes (post-commit `appendPluginRecord`, exactly once per compaction).

It does not change `src/` behavior, the corpora, the frozen evidence, `design/03`'s
rendering rules, or the `dsh-compaction-basic` package (never patched; extended).

Target runtime: the desktop's DSH **0.2.3-alpha.2**, the version the E2E runs on. The Mac's
0.2.2-rc.5 is a development convenience only; the compose check and the L3 smoke run on the
desktop.

## Rationale

### Decision 1 — content first, lifecycle inherited

`OntoCompactEngine extends BasicCompactionEngine` and overrides `summarize()` only. Three
thin wrappers over the public operations (`compactIfNeeded`, `compactNow`, `compactRegion`)
call `super()` and, after a non-null result, append the manifest journal record; they change
no decision. Nothing else is overridden; `compactPressure` and `regionDependencies` are
private in the base class and are not reproduced.

Why: the evaluation question is *does onto-compact's content help a live agent* (the eval
workspace's design/01 ablation record: control = stock DSH compaction,
treatment = onto-compact; "we are measuring the incremental effect of `onto-compact`, not
compaction versus no compaction"). Inheriting the lifecycle makes the arms differ in exactly
one variable — the summary content — and makes DSH's own correctness guarantees apply to the
treatment arm for free. A full engine would differ from the control in tail selection,
bracket handling, and overflow behavior at once, and would carry the `NOT_TESTED` risk into
every recorded trial.

### Decision 2 — what runs inside the hook

`summarize()` receives the replayed conversation prefix (`messages`: derived system head,
then the shadowed region in surface order; `tools`) and the `agent` (session, routed-model
history). Inside the hook:

1. **Seq alignment (replay safety).** The hook gets messages, the projector consumes events.
   The adapter projects the live surface from the session log through the existing
   `projectLiveSurface(events, upToSeq)`, then aligns `input.messages` to surface nodes by
   position (system head first, then node 1..k in surface order), yielding the shadowed
   range's seqs. Every `seqRange`, `evidenceSeqs`, and handle anchor the checkpoint carries
   is therefore a real session seq, as the constitution requires ("lossless logs remain
   replayable and searchable"). No second, message-based projector is written.
2. **Projection and typed judgment.** `projectSessionSpan` over that range with
   `priorCheckpointManifest` read from the newest `plugin:onto-compact/manifest` record
   (`projectLiveSurface` already surfaces it) produces the step cards; JEV typed predicates
   (`createConfiguredJevBackend`, `deepclause-sdk`) classify as in the bench.
3. **Authoring.** `OntoCompactOrchestrator.compact` runs Pass 2 with an `LlmClient` whose
   `generate()` is an adapter over `ctx.llm.stream()` carrying the hook's `AbortSignal` into
   `GenerateOptions.signal`, under the profile's declared author route. Deterministic
   post-lint (`src/scope-lint.ts`) and the design/03 budget table apply unchanged;
   `assertShrinkInvariant` and the INV-01..06 scan run on the checkpoint before it is
   returned.
4. **Return.** The checkpoint text as safe text `ContentBlock[]` (≤ 6,000 content tokens by
   design/03; far below the 65,536 summary cap), with the authoring call's `usage` so DSH's
   accounting records real cost. `region.ts` frames it.
5. **Post-commit (wrappers).** `session.appendPluginRecord(session,
   buildManifestJournalRecord(artifact).type, …data)` — the `plugin:onto-compact/manifest`
   record the core contract already defines — exactly once per `compactionId`, no
   `surfaceOp`. The next compaction reads it back as `priorCheckpointManifest`, which is how
   episodes decay and instincts supersede across live compactions without living in the text.
6. **Receipt.** One JSONL diagnostic receipt per compaction under
   `$DSH_HOME/onto-compact/diagnostics/` (mounted out of the task container by the eval):
   `compactionId`, aligned seq range, card and JEV counts, JEV path taken, author route,
   measured usage, token estimates flagged as estimates (never bytes÷4 as a measurement),
   category-flag state.

### Decision 3 — arms, author, and the two routes

Both arms run the same profile policy: `thresholdRatio 0.384` (384,000 tokens on the
1,000,000-token window), `retainRatio 0.16`, 64k caps, consumer `zcode/GLM-5.3-Flash` over
`magpie-lan`, agent timeout 86,400 s (owner rulings 2026-12-04).

- **Control:** `dsh-compaction-basic` unmodified.
- **Treatment:** `onto-compact-dsh` as the **only mounted engine** — the `compaction-basic` row is
  `disabled: true` in the treatment overlay. The plugin extends the base **class**, not the
  base plugin instance: every mounted `BasicCompactionEngine` instance registers its own
  `agent/pre-step` pressure listener (`_registerAutomaticCompaction`, gated by `auto`), so a
  second mounted engine would race the first into `assertNoActiveCompaction`'s busy check.
  The treatment row therefore carries the same policy block as the control (`thresholdRatio
  0.384`, `retainRatio 0.16`, `maxTokens 65536`, `modelPolicies` for the consumer).

The author model policy and experimental arm matrix are superseded by
`design/14-task-taxonomy-and-model-policy.md`: every LLM category (`T2` prefix-reusing synthesis,
`T3` compact summarization, `T4` compact structural reasoning) defaults to the active session
model so prefix-reusing stock control never forfeits its KV cache, and high-intelligence routing
is an explicit user opt-in scoped to prefix-free compact reasoning (`T4`: `models.reasoning`).
The primary comparison runs unmodified stock `onto-bench-acp` (Arm 0) against `onto-compact-dsh`
with default session-model routing (Arm 1), plus an opt-in hybrid arm putting `zcode/GLM-5.4` on
`T4` only (Arm 2). Both canonical profiles declare `zcode/GLM-5.4` on `magpie-lan` for opt-in
`T4` routing.

### Decision 4 — what this design deliberately does not claim

- **Pass 0 / Pass 3 in their cache-lifecycle form** (prefilter on the warm conversation
  prefix; repair pass on warm cache) do not fit the hook: the authoring prompt is built from
  projected cards, not from the conversation prefix, so it does not reuse the warm KV cache
  the way `summarizeWithLlm` does. design/02's L3(a) wire-cache target (`cacheReadTokens /
  totalInputTokens ≥ 0.80` on hot Pass 0/3) is therefore **not claimed** for this phase; the
  authoring call's cost is recorded per compaction from provider usage instead.
- **Custom tail selection** (the newest-operational-tail selector of `experiments/dsh-surface`)
  and **cold-wake prune** are not exercised: retention is basic's newest 16 % in both arms.
- **JEV availability inside the task container (owner ruling 2026-12-09 — no silent fallback).**
  Each experimental setup must execute one deterministic algorithm per step; silent fallback from
  typed JEV to heuristic rules is disallowed at this early algorithm-experiment stage. When
  `jev.mode` is `'typesafe'`, the plugin fails closed at construction if `jev.apiKeyEnv`
  (`TYPESAFE_API_KEY`) is absent and fails closed at runtime (`jevFailClosed: true`) on any Stage
  1A, Stage 1B, or supersession JEV error — there is no `jev-fallback` cohort. The `'heuristic'`
  mode exists only when explicitly selected by configuration (e.g., offline unit tests).

### Phase 2 — the full engine, and only on evidence

A full `CompactionEngine` subclass (own pressure, tail selector, bracket, overflow
recovery, cold-wake prune, Pass 0/3 on the warm prefix) is justified only if Phase 1 shows a
live content effect that the standard tail undermines, or if the cache-economy claims
(design/02 L3(a), the 24h cost ledger) must be measured live. It then starts with the
`experiments/dsh-surface` conformance kit re-run on 0.2.3-alpha.2 (Bun) as its first gate.
This design does not pre-decide Phase 2.

### Package shape

Cordis plugin, mirroring `dsh-compaction-basic`: default export `OntoCompactEngine` with
`static inject = ['llm', 'tokenMeter', 'sessions']` and a schemastery `static Config` that
**extends `BasicCompactionEngine.Config`** (so the inherited policy fields — `thresholdRatio`,
`retainRatio`, `headroomTokens`, `maxTokens`, `modelPolicies`, `summarizationProvider`,
`summarizationModel`, `auto` — are accepted on the plugin row and passed whole to `super()`),
adding: `author { provider, model }`, `jev { mode: 'typesafe' | 'heuristic', apiKeyEnv }`,
`categories` (the five `CategorySectionFlags`, all default off), `maxContentTokens: 6000`,
`diagnosticsDir`. Peer dependencies: `@deepseek-ai/cordis ~4.2.0-alpha.1` (the cordis 0.2.3-alpha.2 ships),
`@deepseek-ai/dsh-compaction` and `@deepseek-ai/dsh-compaction-basic` at `0.2.3-alpha.2`,
`@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-llm`; dependency on the core package and
`deepclause-sdk`. Installed into the eval profile with `dsh plugin --profile onto-bench-acp
add <path>`; the onto-compact arm row is the one sketched at the tail of
`eval/e2e/dsh/profile-onto-bench-acp/cordis.patch.yml`.

## Verification

- **Compose (L0, desktop):** `dsh --profile onto-bench-acp --dump-config` with the plugin row
  present returns rc=0 on 0.2.3-alpha.2 and shows `compaction-basic` mounted and the plugin
  row after it; with the row absent the output is byte-identical to today's profile.
- **Seq alignment (L0, deterministic):** for a recorded session (ac193334), the cards the
  adapter derives inside the hook for a region equal, card for card, the cards the offline
  replay projects for the same seq range; a mismatch is a defect in the adapter, never
  tolerated as drift.
- **Checkpoint validity (L0):** every hook output passes `parseCheckpoint` round-trip,
  `assertShrinkInvariant` (framed summary tokens < shadowed tokens), and the INV-01..06 scan
  (`tests/test_checkpoint_invariants.py`); the manifest record appears exactly once per
  `compactionId` and the next compaction's projection reports `priorCheckpointManifest`.
- **Cancellation (L0, mocked transport in unit tests only):** an aborted `signal` rejects
  `summarize()` without a partial journal record; the inherited engine leaves the unmatched
  `compaction/start` as its busy signal, as documented.
- **Live L3 smoke (desktop):** headless DSH, `≥ 2` incremental compactions in one session,
  episode `open → closed` decay and instinct supersession visible across the two checkpoints,
  session replay validation passes, tool-call/tool-result pairing balanced, truncation risk
  zero. The ACP locality witness is already on record (2026-12-04,
  `hello-world-acp__FeWJWeG`, reward 1.0).
- **This design is false if:** (1) the hook cannot deliver seq-anchored checkpoints that
  replay identically — then replay safety fails and the plugin is void; (2) making it work
  requires overriding anything beyond `summarize()` and the three post-commit wrappers — then
  the seam is insufficient and the Phase 2 decision is forced; (3) matched-author treatment
  and control are indistinguishable across the recorded trials — then onto-compact's content
  is inert live at this consumer, which is a result of the eval, recorded as such.

## Review

Opened 2026-12-04 by the coordinating session, on owner direction ("one step required is to
make it a real dsh plugin") and on the eval session's grounded findings (Harbor 0.28.0 ×
Podman green through the ACP locality smoke; the consumer and trigger rulings).
**Approved by the owner 2026-12-04 ("approve and commit all by you")** — direction accepted as
written: content-first via the `summarize()` hook, matched-author primary arms, the Phase-1
non-claims (Pass 0/3 cache form, custom tail, cold-wake prune) and the Phase-2 evidence gate.
Implementation is dispatched against this record; the design flips to `pending-retro` when the
implementation lands and to `landed` after the retro record reaches the worklog verification note.
Frozen after landing.

**Amended 2026-12-04 (before implementation landed), from the eval session's overlay review:**
the treatment arm disables the `compaction-basic` row instead of leaving it mounted — a patch
row replaces the whole row config, and two mounted engines would each register the automatic
pressure listener; correspondingly the plugin's `static Config` extends the base schema and the
treatment row restates the control's policy block. The arm overlays live in
`eval/e2e/dsh/arms/`.
