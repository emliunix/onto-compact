# 15 — Multi-compaction checkpoint fidelity, prompt generalization, and regression verification

## Status

draft

## Goal

Eliminate the five universal checkpoint-fidelity and generalization defects uncovered by the
formal 64k Terminal-Bench 2.1 ablation (`e562c6a` across all 15 trials), audit the codebase for
remaining hardcodes and non-general assumptions (including where JEV probes should replace
brittle heuristics or prompt priors), and verify recovery on the primary observed regression task
(`path-tracing` at the 64k compaction window).

## Problem statement

The formal 64k Terminal-Bench 2.1 batch (`5 tasks × 3 arms`, `0.064 / 0.026 / 128000`) proved
100% pre-compaction wire parity across all three arms (`seq 0..13` byte-identical) and showed
strong overall consumer-token savings (`−28.3%` on Arm 1, `−36.4%` on Arm 2), but two
read-only post-mortems over both failing and passing runs uncovered five recurring defects inside
`onto-compact` that degrade multi-compaction trajectories (`C2+`) and generalize across every
task:

1. **Prior `<compacted-summary>` leakage into StepCard extraction (`src/projector.ts`).**
   `user/message` events carrying `source.kind === "compact-checkpoint"` (or `<compacted-summary>`)
   seed `priorCheckpointText` but are also pushed into `pendingUserExcerpts`, attaching prior
   checkpoints directly to subsequent StepCards. Across `make-mips-interpreter`, `path-tracing`,
   and `make-doom-for-mips`, this spawned fake checkpoint-rollover episodes (`epE`,
   `ep-checkpoint-context-reload`, `ep-runtime-context-refresh-985`), resurrected solved bugs
   (`opcode 17`), and created self-referential meta-instincts citing prior checkpoint seqs
   (`seq 225`, `seq 580`).
2. **C2+ instinct ID slot-reuse corruption & stale premise splicing (`src/orchestrator.ts`,
   `src/checkpoint.ts`).** Every compaction assigns chunk-relative IDs (`INST-C1-01`, `INST-C1-02`,
   ...) to newly distilled instincts, while `isDuplicateOf` unconditionally returns `true` when
   `existing.id === candidate.id`. On `C2+`, unrelated new rules collide with surviving C1 IDs,
   overwriting core `[user]` and ABI constraints (`doomgeneric_img.c`, `doomgeneric_mips`,
   MIPS1/no-FPU ABI in `make-doom-for-mips` Arm 1) while splicing stale `Applies while:` /
   `Re-check when:` clauses from the overwritten rule (`schemelike` Arm 2 C2, `make-mips` Arm 1).
   Meanwhile, semantically duplicate rules with different IDs escaped consolidation (`6×`
   near-identical `0.99 L2` instincts in `path-tracing` Arm 2).
3. **Hardcoded multi-agent, worktree, and owner-approval prompt bias (`src/orchestrator.ts`,
   `src/jev-scanner.ts`).** T3/T4 authoring prompts and JEV question templates embed priors from
   the original multi-agent/worktree/Raft development corpus (`dm:@lead`, `dm:@owner-handle`,
   `#channel:#A`, `owner/session lead approves`, `shared worktree/venv/source-path cleanup`,
   `reply-language preference`, `channel mute state`). On single-agent coding sessions, this
   fabricated `5–18` boilerplate lines per checkpoint (`42` owner/lead + `15` worktree mentions in
   `path-tracing` Arm 2; hallucinated `'Guarded.'` approval gates from C `#ifndef` comments in
   `make-doom-for-mips` Arm 1) and directly sabotaged `make-mips-interpreter` Arm 1 (C3 injected
   an owner-approval gate against removing temporary `VM_TRACE` probes, causing a `125×` hot-loop
   slowdown and verifier timeout).
4. **Premature episode closure, episode proliferation, and verified technical-fact amnesia
   (`src/orchestrator.ts`, `src/checkpoint.ts`).**
   - `path-tracing` Arm 1 C1 closed all 4 episodes (`0 open / 4 closed`) at Step 17 before
     `image.c` existed and collapsed `.rodata` extraction to a one-line stub with zero float
     constants (forcing `73` disassembly reads vs Arm 0's `20`).
   - `schemelike` Arm 1 C1 closed `ep-3` even while listing 3 failing tests and a live background
     job.
   - Multi-compaction runs ballooned episodes monotonically (`3 → 10` in `make-doom-for-mips`
     Arm 1; `3 → 19` / `5,329` tokens in `path-tracing` Arm 2), fragmenting single tasks across
     overlapping episodes and erasing concrete constants when reverse-engineering episodes closed.
5. **Zero-card checkpoint-only span overhead & retention token underestimation
   (`packages/dsh-plugin/src/index.ts`, `src/orchestrator.ts`).** Commit `a6ee5c4` fixed the
   spurious `usedFallback=true` abort on zero-card spans (`make-doom-for-mips` Arm 1 `seq
   241/248/257`), but a checkpoint-only span still pays unnecessary Pass 0/2 LLM latency, and
   DSH `TokenMeter`'s fixed `~4 chars/tok` heuristic underestimated dense code/hex by `0.67×`
   (`make-doom` Arm 1) to `~2×` (`path-tracing` Arm 2 `/tmp/rt/orig.asm`), leaving `44k–51k` real
   tokens post-compaction on a `64k` window and causing 1-step thrash loops.

## Scope — what we touch

- `src/projector.ts` — exclude `compact-checkpoint` / `<compacted-summary>` `user/message` events
  from `pendingUserExcerpts` while still seeding `priorCheckpointText` and route token accounting.
- `src/checkpoint.ts` & `src/orchestrator.ts` — allocate non-colliding compaction-safe instinct
  IDs, remove blind ID-equality overwrite in `isDuplicateOf`, keep `appliesWhile`/`recheckWhen`
  coherent on supersession rewrite, strengthen duplicate instinct consolidation and `[user]`
  constraint retention, enforce episode consolidation/cap (`maxEpisodes`) and anti-premature
  closure guards, and preserve verified technical facts/constants on episode summaries and
  closures.
- `src/orchestrator.ts`, `src/jev-scanner.ts`, and `src/scope-lint.ts` — strip hardcoded
  multi-agent/worktree/owner-lead/Raft prompt priors in favor of general, strictly
  evidence-driven instructions (preserving `INV-03` structural scope discipline).
- `packages/dsh-plugin/src/index.ts`, `packages/dsh-plugin/src/invariants.ts`, `tests/checkpoint_invariant_scan.py`, & `src/orchestrator.ts` — short-circuit zero-card
  checkpoint-only spans without wasted LLM calls, expose clean opt-in policy toggles (`extraNotes`,
  `jevProbes`) for incremental A/B evaluation without breaking default neutrality, recognize
  `## Extra Notes` cleanly in both INV scanners, and audit retention calibration options within
  `P-dsh-09` (documenting upstream DSH `TokenMeter` boundaries explicitly).
- `docs/modules/core/model.md`, `docs/modules/core/properties.md`,
  `docs/modules/core/verification.md`, and `docs/modules/dsh-plugin/model.md`.
- `tests/` — targeted regression fixtures for every defect above.
- Follow-up incremental smoke evaluations on `DEV-DESKTOP` at the `64k` window
  (`0.064 / 0.026 / 128000`, `--override-cpus 6`): Step 1 on `path-tracing` (Tracks A–D1 baseline),
  followed by Step 2 (`## Extra Notes` + JEV probes) on `path-tracing` and unseen
  `feal-linear-cryptanalysis`.

## Rationale

### Decision 1 — Strict separation between prior checkpoint state and StepCard evidence

A `user/message` with `source.kind === "compact-checkpoint"` or containing `<compacted-summary>`
is a **carried-forward state carrier**, never a new user turn or tool observation. `projectSessionSpan`
extracts `priorCheckpointText` (keeping the latest checkpoint in the span) and counts its message
tokens toward `shadowedRouteTokenCount`, but MUST NOT append it to `pendingUserExcerpts`. This
prevents prior checkpoint text from entering Pass 0 outlines, Pass 1 JEV cards, or Pass 2
instinct distillation, eliminating fake rollover episodes and self-referential meta-instincts at
the source.

### Decision 2 — Collision-free instinct identity and premise-coherent supersession

1. **Monotonic non-colliding IDs across compactions:** Newly distilled instincts in `C2+` must
   never reuse an ID already present in `priorManifest.instincts` (or `priorSuperseded`). First
   compaction (`priorInstincts.length === 0`) preserves existing `INST-C<chunk>-<nn>` formatting;
   subsequent compactions allocate strictly fresh IDs (e.g., advancing past the highest existing
   chunk/generation index or assigning unique non-colliding IDs before `mergeAndEnforceInstinctCap`).
2. **Semantic equivalence, not blind ID overwrite:** In `isDuplicateOf`, two instincts are merged
   only when their trigger/situation and reflex are compatible (never blindly because both share a
   recycled slot ID). Within-call chunk deduplication and prior-vs-new deduplication must protect
   `scope: "user"` requirements from being overwritten or evicted by lower-scope `session` notes.
3. **Premise coherence on rewrite:** When supersession (`narrowed`) replaces `trigger` or `reflex`
   without supplying a matching `refinedAppliesWhile` / `refinedRecheckWhen`, stale premises that
   no longer share subject tokens with the rewritten rule must be cleared rather than spliced onto
   unrelated rules.

### Decision 3 — General-purpose KG algorithms vs. compaction-projection specialization

**Owner architectural ruling (2026-12-10):** `onto-compact` is a **general-purpose** compaction
plugin; its knowledge-graph / ontology algorithms (episodes, instincts, consolidation,
supersession, ranking, scoping, and JEV probes) must operate on **general knowledge** with zero
baked-in assumptions about multi-agent rooms, Raft channels, git worktrees, or owner-approval
gates. Specialization to compaction mechanics belongs strictly in **compaction projection**
(`src/projector.ts` and the DSH adapter boundary — event alignment, `<compacted-summary>`
carry-forward, prune-stub handling, shrink budgeting), never inside the KG/ontology layer.

Concretely:
1. Strip hardcoded multi-agent, Raft, worktree, and owner-approval priors (`dm:@lead`,
   `dm:@owner-handle`, `#channel:#A`, `owner/session lead approves`, `shared worktree/venv`,
   `reply-language preference`, `channel mute state`, `rehearsal cleanup`) from all prompt
   templates (`src/orchestrator.ts`) and JEV question templates (`src/jev-scanner.ts`).
2. Remove or generalize corpus-specific code heuristics exposed by the architectural review:
   - `detectCrossEpisodePathDependencies` (`src/orchestrator.ts`) must not label shared
     `/tmp/*` paths as git worktrees or fabricate cleanup bans (`H10`).
   - `augmentEpisodeAnchorsFromCards` (`src/orchestrator.ts`) must include general workspace
     roots (e.g., `/app`, `/workspace`) rather than only `tmp|home|Users|root|mnt|opt` (`H15`).
   - Generalize scope & dedup heuristics (`src/scope-lint.ts`, `src/checkpoint.ts`) so
     general engineering scopes and non-ASCII/CJK text work cleanly without Raft tokens.
3. Replace remaining brittle domain heuristics with minimal, domain-agnostic **JEV probes**
   (gated cleanly via `policy.jevProbes` so default behavior stays neutral for existing golden
   suites and A/B comparisons):
   - **Episode closure verification probe** (`jevProbes.closureVerification`: post-Pass-2 JEV
     check on episodes proposed as `closed`: `verified_complete` vs `in_progress_or_failing` vs
     `abandoned_or_superseded`, forcing `open` unless verified complete/abandoned at `p >= 0.70`).
   - **Verified technical-anchor probe** (`jevProbes.technicalAnchor`: Stage 1B `verify`
     predicate flagging cards that establish concrete constants, ABIs, formulas, or contracts,
     feeding episode summaries and `## Extra Notes` without polluting instinct pins).
   - **JEV instinct deduplication, session-learned filter & premise-alignment probe**
     (`jevProbes.instinctConsolidation`: replaces the generative T4 `pass2-consolidate` LLM call
     and legacy action-pair heuristics with 1 tiny JEV batch verifying `same_rule` on coarse-overlap
     pairs, `is_session_learned` on non-user candidates, and `premise_matches_rule` on narrowed or
     merged instincts).
4. Always-on safe generalizations: narrow `shortenDigestTokens` from `20+` to `40+` hex chars so
   `INV-01` (`40..64` hex) stays enforced while 64/128-bit hex constants (`20..39` hex) survive
   intact (`H4`); remove legacy corpus-only ranking terms and add general engineering opposition
   pairs (`H14`); make `lintTokens` Unicode/CJK-aware so non-ASCII `why` clauses are checked
   accurately (`H16`).

### Decision 4 — Episode lifecycle integrity, consolidation cap, and verified technical facts

1. **Anti-premature closure:** Prompt rules and deterministic post-merge guards forbid marking an
   episode `closed` when its latest anchored cards still carry unresolved errors, failing tests,
   or unverified deliverables, and forbid mass-closing every episode mid-session without verified
   completion evidence.
2. **Bounded episode count across C2+:** `mergeEpisodes` and Pass 0/2 enforce a bounded episode
   horizon (consolidating overlapping/redundant open or closed episodes rather than accumulating
   10–19 fragmented episodes across multi-compaction trajectories), keeping checkpoint size well
   below `maxCheckpointTokens`.
3. **Technical-fact retention on summary & closure:** Episode summaries (both `open` and `closed`)
   preserve verified technical constants, formulas, ABI/syscall tables, memory maps, and key file
   interfaces (matching stock `compaction-basic`'s `## Files and Code` fidelity) rather than
   collapsing reverse-engineering/investigation episodes to vague one-line stubs.

### Decision 5 — Zero-card fast-path, architectural review with JEV-probe audit, and targeted smoke eval

1. **Zero-card checkpoint-only spans:** When `span.cards.length === 0` and `priorCheckpointText`
   is present, `OntoCompactOrchestrator.compact` skips Pass 0/1/2 LLM calls cleanly (carrying
   forward `priorManifest` with `usedFallback: false`), and `OntoCompactEngine` checks `P-dsh-09`
   boundaries for `TokenMeter` retention calibration (documenting any upstream DSH fix cleanly).
2. **Independent architectural review & JEV-as-probe audit:** A dedicated read-only review
   retells the architecture from the repo, inventories remaining hardcodes and non-general
   assumptions, and identifies where calibrated JEV probes should replace remaining heuristics vs
   where pure subtraction is superior.
3. **Targeted 64k smoke verification:** After all fixes land and pass unit/pytest/doc-verify
   gates, run a targeted 64k smoke evaluation on `path-tracing` (Arm 1 & Arm 2 on `DEV-DESKTOP`)
   comparing directly against the `e562c6a` 64k baseline (Arm 0: `45` steps / `1×`; Arm 1: `116`
   steps / `6×`; Arm 2: `159` steps / `13×`).

### Decision 6 — Open-world `## Extra Notes` residual section (capped & JEV-pruned)

Fixed ontologies (`Instincts` + `Episodes`) inevitably drop or distort load-bearing **dynamic
non-rule knowledge** (decoded `.rodata` constants, linear-cryptanalysis parity equations and
recovered round keys, memory maps, tensor shapes, active hypotheses) that fits neither
behavioral rules nor 1-line episode stubs. Rather than proliferating narrow domain-specific
categories, `onto-compact` adds one general, opt-in open-world residual section (`policy.extraNotes`,
default `false` for neutrality and clean A/B measurement):

1. **Zero-extra-LLM-call authoring:** When `policy.extraNotes` is true, `pass2-episode` (Cold)
   and `pass2-hot` (Hot) emit an optional bounded `extraNotes` array (`topic`, `content`,
   `anchorSeq`) strictly for concrete, load-bearing residual knowledge not already captured in
   episodes or instincts (omitted when none).
2. **Single-sourced serialization, token cap & trim priority:** `## Extra Notes` renders after
   `## Episodes & Active State` (metadata-only `id`/`anchorSeq`/`lastConfirmedTurn` in
   `SlimCheckpointManifest`, prose strictly in Markdown, lossless round-trip in `parseCheckpoint`).
   Budget is capped at `policy.maxExtraNotesTokens` (default `min(1080, floor(maxCheckpointTokens * 0.18))`),
   and under checkpoint pressure trims after closed-episode decay and strictly before open-episode
   narrative, pins, and instinct cores. Both `packages/dsh-plugin/src/invariants.ts` and
   `tests/checkpoint_invariant_scan.py` recognize `## Extra Notes` as unit `"extra-notes"` so its
   lines never trip `INV-02`/`INV-03`/`INV-04`.
3. **C2+ JEV carry-forward pruning:** On subsequent compactions with prior `extraNotes`, a single
   lightweight JEV `verify(still_needed)` batch retires obsolete/completed notes (`p < 0.50`) and
   accumulates `JevUsageStats`, preventing monotonic junk-drawer growth.

## Verification

- **Projector checkpoint exclusion:** `npm test` (`tests/projector.test.ts` and
  `tests/dsh-plugin-seq-alignment.test.ts`) fails if a `compact-checkpoint` or
  `<compacted-summary>` `user/message` leaks into any StepCard's `userExcerpts` or spawns a card
  from a checkpoint-only span.
- **Instinct ID collision, premise coherence, and dedup:** `npm test` (`tests/m2-lifecycle.test.ts`,
  `tests/checkpoint.test.ts`, `tests/orchestrator.test.ts`) fails if a C2+ compaction reuses an
  existing `priorInstincts` ID to overwrite an unrelated `[user]` constraint, splices a stale
  `appliesWhile` clause onto a rewritten rule, or allows identical/near-duplicate instincts to
  survive consolidation.
- **Prompt de-hardcoding and episode fidelity:** `npm test` (`tests/orchestrator.test.ts`,
  `tests/jev-scanner.test.ts`, `tests/iter2-corrective.test.ts`) fails if single-agent sessions
  receive hardcoded `dm:@lead` / `shared worktree/venv` prompt boilerplate, if episodes with
  unresolved error cards mass-close, if multi-compaction episode count grows unbounded across
  overlapping topics, or if closed technical-investigation episodes drop verified constant/path
  anchors.
- **`## Extra Notes`, JEV probes, and H4/H14/H16 generalizations:** `npm test`
  (`tests/checkpoint.test.ts`, `tests/jev-scanner.test.ts`, `tests/orchestrator.test.ts`,
  `tests/dsh-plugin-config.test.ts`, `tests/dsh-plugin-engine.test.ts`,
  `tests/instinct-evidence-lint.test.ts`) fails if `extraNotes` breaks round-trip, exceeds its
  token cap, fails to prune obsolete C2+ notes via JEV, trips `INV-02`/`INV-03`/`INV-04`, if
  `jevProbes` fail to reopen unverified closures, flag technical-anchor cards, or consolidate
  instincts via JEV, if 20..39-char hex constants are truncated (`H4`), or if CJK `why` clauses
  fail `lintTokens` (`H16`).
- **Zero-card fast-path & full suites:** `npm test`, `npm run build`,
  `npm --prefix packages/dsh-plugin run build`, `npm run typecheck`,
  `npm --prefix packages/dsh-plugin run typecheck`, `uv run --group test python -m pytest -q`,
  and `node tools/doc-verify/run.mjs check --all` all pass cleanly.
- **Incremental 64k smoke verification (`path-tracing` + `feal-linear-cryptanalysis`):**
  Step 1 (`path-tracing` Arm 1 & Arm 2) verifies recovery against the `e562c6a` baseline (`116`
  steps / `6×` Arm 1; `159` steps / `13×` Arm 2); Step 2 adds incremental `## Extra Notes` + JEV
  probes on `path-tracing` and unseen `feal-linear-cryptanalysis` (Arm 0 vs Arm 1/2).

## Review

Owner approved dispatching the 5 root-cause fixes, adding a targeted post-fix smoke eval on an
observed regression task, and running a read-only architectural review auditing hardcodes and
JEV-as-probe opportunities on 2026-12-10. Owner additionally ruled on 2026-12-10 that the plugin
is general-purpose: KG/ontology algorithms must remain domain-general with no baked-in
multi-agent/worktree/owner-approval assumptions, scenario specialization belongs solely in
compaction projection, and Step 2 (`## Extra Notes` + JEV probes, paired with unseen
`feal-linear-cryptanalysis` smoke) proceeds in parallel while Step 1's `path-tracing` smoke runs.
