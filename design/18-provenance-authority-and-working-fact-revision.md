# 18 — Provenance-Bound Authority, Cost-Aware Working-Fact Projection, and Blocked Belief Revision

## Status

reviewed

## Goal

Close the three structural failure modes exposed by live formal 64k evaluation (`r4`,
Waves 1–3 on `4c4016b`) by enforcing strict separation between analytical provenance,
data-mining candidate blocking, calibrated JEV semantic adjudication, and cost-aware
search-engine projection — while preserving `r5` open-world `extraNotes` overflow
observability and zero-regression flags-off neutrality.

## Problem statement

Forensic analysis of `r4` Waves 1–3 (`path-tracing`, `make-mips-interpreter`,
`make-doom-for-mips`) established that `design/16` (`P0-1`–`P0-4`, `P1-1`, `P1-3`)
eliminated destructive open-episode overwrites and empty `When ->` instincts, and that
`make-mips-interpreter` Arm 2 beat base control by `2.7×` (`134` vs `364` steps PASS).
However, three concrete architectural defects remained live:

1. **Unverified self-declared `scope: "user"` authority (forged sovereign rules).**
   In `src/pipeline/orchestrator.ts` and `src/memory/instincts.ts`, an instinct labeled `scope: "user"`
   receives a `+60` retention band, closed-episode immunity, and overwrite protection,
   yet `src/projection/scope-lint.ts` never checks whether `anchorSeq` actually resolves to a
   genuine non-checkpoint `user/message`. On `path-tracing` Arm 1, `INST-C2-03` carried
   `[user; seq 251]` ordering byte-for-byte equality even though `seq 251` was an
   assistant `python3 analyze.py` tool call and the real user specification at `seq 9`
   required normalized L2 `>= 0.99`, forcing 77 extra steps after crossing `0.99`.
2. **Broken single-turn recency clock, blind constant pointerization, and unresolved
   contradictions in Track 3 Working Facts.**
   - In single-prompt autonomous sessions (where every step carries `turn === 1`),
     `lastConfirmedTurn` is constant `1` across all compactions. In
     `rankWorkingFactsBySalience` (`src/memory/working-facts.ts`), the recency term collapses to
     zero and `a.idx - b.idx` sorts oldest-first, so `[...ranked].reverse()` demotes
     and evicts the **newest** Working Facts first. The same flat `turn` assumption
     neutralizes recency in `instinctSeverityScore`.
   - `working-facts-demote-to-pointer` (`src/memory/checkpoint.ts`) demotes *any* `value` fact
     with a non-empty `location`, ignoring `reDerivationTier` and artifact type — causing
     55 pointer demotions on `path-tracing` Arm 2 (`11/35` final facts pointerized) and
     41 on `make-doom-for-mips` Arm 2, whereas winning `make-mips-interpreter` Arm 2 had
     0 demotions.
   - `mergeWorkingFacts` relies on exact normalized `subject` string equality; slight
     subject drift allowed contradictory active facts (e.g. two sphere centers
     `(0,-1,-5)` and `(0,-0.5,-5)`) to coexist on single-open-episode runs where
     closure-triggered retirement is `0`.
3. **Opaque, under-normalized Working-Fact provenance lint.**
   `lintWorkingFactsProvenance` (`src/memory/working-facts.ts`) dropped `31/55` (`56%`) of
   authored Working Facts on `path-tracing` Arm 1 without recording dropped subjects or
   `missingLiterals` on receipts, and checked only `allSpanCards` — omitting
   `priorCheckpointText` and unnormalized `:line` path suffixes or half-ULP decimal
   rounding.

## Scope — what we touch

- `src/types.ts` — optional `lastConfirmedSeq` and `supersedesId` on
  `WorkingFactRecord` / `SlimWorkingFactMeta`; structured `workingFactsLintDrops` and
  `userScopeDowngrades` / `userSpecConflictsDropped` / `workingFactsBeliefRevisionCalls`
  / `workingFactsBeliefArchived` counters on `probeActivity`.
- `src/projection/scope-lint.ts` — deterministic `enforceUserScopeProvenance` verifying
  `scope: "user"` strictly against genuine non-checkpoint `user/message` excerpts.
- `src/jev/probes.ts` and `src/jev/scanner.ts` — bounded bipartite `evaluateUserSpecConflicts` (non-user
  candidates vs verified `user` instincts) and batched `evaluateWorkingFactBeliefRevision`
  over data-mined candidate pairs.
- `src/memory/working-facts.ts`, `src/memory/instincts.ts`, and `src/memory/checkpoint.ts` — monotonic `seq` recency clock in `rankWorkingFactsBySalience`
  and `instinctSeverityScore`; cost-aware `isCheapPointerDemotable` gate; Landlord
  utility-density + MMR redundancy-penalized eviction; `supersedesId` support in
  `mergeWorkingFacts`; inverted-index candidate blocker `findWorkingFactCandidatePairs`
  + deterministic AGM applier `applyWorkingFactBeliefRevision`; normalized
  `lintWorkingFactsProvenance` with `extraEvidenceTexts` and enriched drop records.
- `src/pipeline/orchestrator.ts` and `src/pipeline/prompts.ts` — wire provenance authority enforcement, bipartite user-spec
  conflict gate, Pass-2 `PRIOR ACTIVE WORKING FACTS` context, blocked Working-Fact
  belief revision, `priorCheckpointText` lint universe, structured drop receipts,
  and non-duplicating `extraNotes: true` overflow prompt when paired with
  `workingFacts: true`.
- `packages/dsh-plugin/src/receipt.ts` and `packages/dsh-plugin/src/index.ts` — propagate
  structured `probeActivity` counters and bounded `workingFactsLintDrops` (cap 10) onto
  `PluginReceipt`.
- Owning module docs under `docs/modules/` (`core`, `projection`, `jev`, `memory`,
  `pipeline`, `dsh-plugin`), `tests/test_core_gates.py`, and `tests/test_dsh_plugin_gates.py`.

## Rationale — Theoretical Grounding

### 1. Knowledge Graph theory (PROV-O, Defeasible Logic, AGM Belief Revision)
- **Non-forgeable provenance:** In W3C PROV-O / Named Graphs, assertion authority
  (`prov:wasAttributedTo`) is an immutable property of the source event graph, never a
  self-declared extractor tag. Under trust-stratified defeasible logic
  ($\text{UserDirect} \succ \text{ToolEmpirical} \succ \text{AssistantDerived}$),
  a lower-stratum inference cannot tighten or defeat a verified user bar.
- **AGM Belief Revision over functional predicates:** Adding a newer observation on the
  same underlying entity/predicate requires **contraction** of the superseded or
  conflicting prior assertion before **expansion**, even when surface subject strings
  drift across compactions.
- **Evidence-universe completeness (`wasQuotedFrom` vs `wasDerivedFrom`):** Across
  multi-compaction spans, carried facts legitimately cite literals already verified in
  `priorCheckpointText`; the extraction evidence universe is
  $\text{SpanCards}_t \cup \text{PriorCheckpoint}_{t-1}$.

### 2. Search Engine theory (TrustRank, Landlord Caching, MMR, Inverted Blocking)
- **Seeded authority (TrustRank):** Authority flows strictly from verified non-checkpoint
  `user/message` seeds; self-declared authority labels are ignored.
- **Monotonic event clock:** Freshness uses monotonic `sourceSeq` / `lastConfirmedSeq`
  with smooth decay rather than coarse `turn` counters that stall at `1`.
- **Cost-aware tiered caching (Landlord / GreedyDual-Size) + MMR:** Pointer demotion is
  Pareto-improving only when token savings are material and dereference cost is low
  (`reDerivationTier === "low"` and directly readable text/source path). Under cap
  pressure, eviction ranks by utility density
  $(\text{Salience} \times \text{ReDerivCost} / \text{Tokens})$ penalized by Maximal
  Marginal Relevance (MMR) overlap against higher-ranked facts and open prose.
- **Inverted posting-list blocking:** Pairwise semantic adjudication is $O(N^2)$ if run
  blindly; blocking over shared hex addresses, paths, symbols, and tokens reduces pairs
  to $O(N \cdot d)$ ($\le 24$ pairs) so JEV runs in a single compact batch.

## Model

### 1. Provenance-Bound Authority (`src/projection/scope-lint.ts`, `src/jev/probes.ts`)
- **`enforceUserScopeProvenance(instincts, seqToCard, verifiedPriorUserIds)`:**
  An instinct may retain `scope: "user"` if and only if:
  1. `inst.id` is in `verifiedPriorUserIds` (verified `user` lineage carried from a prior
     manifest), OR
  2. `inst.anchorSeq` resolves to a `StepCard` whose `userExcerpts` contain a genuine
     non-checkpoint user message (`sourceKind === "user"`, not a `<compacted-summary>`
     wrapper) matching `inst.anchorSeq` (or within the card when `anchorSeq` is in
     `card.seqRange` and that card carries a genuine non-checkpoint user excerpt).
  Any other instinct tagged `scope: "user"` is deterministically downgraded to
  `scope: "session"` and counted in `userScopeDowngrades`.
- **`evaluateUserSpecConflicts(verifiedUserInstincts, nonUserCandidates)`:**
  When both lists are non-empty and JEV is calibrated, run 1 batched `verify` call with
  the verified `user` instincts and non-user candidates in state. Any candidate with
  `probability >= 0.75` of contradicting or tightening an explicit user acceptance bar
  or numeric threshold is dropped and counted in `userSpecConflictsDropped`.

### 2. Monotonic Clock, Cost-Aware Projection & Blocked Belief Revision (`src/memory/working-facts.ts`, `src/memory/checkpoint.ts`, `src/jev/probes.ts`)
- **Monotonic recency:**
  - `WorkingFactRecord` carries optional `lastConfirmedSeq?: number` (persisted in
    `SlimWorkingFactMeta`). `rankWorkingFactsBySalience` breaks ties using
    `Math.max(fact.sourceSeq, fact.lastConfirmedSeq ?? 0)` descending before index order.
  - `instinctSeverityScore` uses normalized `anchorSeq` recency when `ctx.maxTurn <= 1`
    or as a sub-turn tie-breaker so single-turn sessions never freeze recency.
- **Cost-aware pointer demotion (`isCheapPointerDemotable`):**
  A `value` Working Fact is eligible for `working-facts-demote-to-pointer` (`yieldRank 25`)
  **only** when:
  1. `reDerivationTier !== "high"` (never demote `"high"` re-derivation facts),
  2. `location` is non-empty, is NOT a bare `seq N` reference, and is NOT a compiled
     binary / raw blob extension (`.o`, `.a`, `.so`, `.elf`, `.bin`, `.wasm`, `.ppm`,
     `.bmp`, `.wad`, `.png`, `.jpg`, `.gz`, `.zst`, `.tar`) or extensionless binary path
     carrying decoded hex/float constants, AND
  3. demotion saves at least `6` estimated tokens.
- **Landlord + MMR eviction (`working-facts-trim-low-salience`, `yieldRank 35`):**
  Computes utility density `(salienceWeight * reDerivWeight * epistemicWeight * seqRecency) / max(12, lineTokens)` penalized by maximum lexical Jaccard similarity against higher-ranked facts and open-episode prose, evicting lowest net-utility redundant/stale facts first.
- **Pass-2 incremental context & explicit `supersedesId`:**
  When `workingFacts: true` and `priorManifest.workingFacts` is non-empty, Pass-2
  receives a compact `PRIOR ACTIVE WORKING FACTS` index and may emit `supersedesId` to
  replace an older fact directly in `mergeWorkingFacts`.
- **Two-stage blocked belief revision:**
  1. `findWorkingFactCandidatePairs(facts, newlyAuthoredIds, maxPairs = 24)` builds an
     inverted index over hex literals, paths/basenames, identifiers, and content tokens,
     returning top overlapping `(older, newer)` pairs.
  2. `evaluateWorkingFactBeliefRevision(facts, pairs)` runs at most 1 batched JEV
     `choose` call (`supersedes | redundant_duplicate | contradicts | independent`,
     witness-in-state with `confidence >= 0.70`).
  3. `applyWorkingFactBeliefRevision(active, archived, decisions, currentTurn)` archives
     superseded/redundant/older-contradicted records into `archivedWorkingFacts` with
     `supersededBy` lineage and increments `workingFactsBeliefArchived`.

### 3. Normalized Provenance Lint & Drop Telemetry (`src/memory/working-facts.ts`, `packages/dsh-plugin/src/receipt.ts`)
- `lintWorkingFactsProvenance` accepts optional `extraEvidenceTexts` (fed
  `span.priorCheckpointText` in `src/pipeline/orchestrator.ts`).
- `literalAppearsInEvidence` adds:
  - `:line` / `:start-end` suffix stripping on workspace paths (e.g. `/app/image.c:1-42`
    matches `/app/image.c`),
  - scientific-notation canonicalization (`1e-4` ↔ `0.0001`),
  - half-ULP decimal rounding matching against numeric tokens present in evidence
    (`|v_claim - v_evid| <= 0.5 * 10^(-decimals)` for decimals with `>= 2` fractional
    digits, rejecting true value fabrications).
- `WorkingFactLintDrop` records `{ id, subject, sourceSeq, reason, missingLiterals }`.
  `probeActivity` emits bounded `workingFactsLintDrops` (at most 10 entries) when
  `workingFactsLintDropped > 0`.

## Decision

1. Adopt the full four-part bundle above ahead of `r5` (alongside the non-duplicating
   `extraNotes: true` overflow prompt when `workingFacts: true`), leaving compaction
   thresholds (`0.064 / 0.026 / 128000`) and transient HTTP 503 retry behavior unchanged
   for clean A/B comparability against `r4` and base `arm0-control`.
2. Keep every new mechanism strictly neutral when `workingFacts: false` and `jevProbes`
   are off (`tests/categories/flags-off-neutrality.test.ts` byte-identical golden invariant).

## Verification

- **Authority provenance & user-spec conflict gate:** unit tests under `tests/` verify
  that assistant-anchored `scope: "user"` instincts (like `seq 251` byte-for-byte) are
  deterministically downgraded to `session`, genuine `user/message` anchors remain
  `user`, and JEV `evaluateUserSpecConflicts` drops non-user instincts that escalate a
  verified user numeric threshold (`probability >= 0.75`).
- **Monotonic `seq` clock, cost-aware demotion & Landlord+MMR eviction:** unit tests
  under `tests/` verify that on single-turn (`turn === 1`) spans, newer `sourceSeq`
  facts outrank stale facts, `"high"`-tier and binary-backed constants are never
  pointer-demoted, cheap source-file facts still demote when saving tokens, and
  near-duplicate facts evict ahead of unique constants.
- **Two-stage blocked belief revision:** unit tests under `tests/` verify that
  `findWorkingFactCandidatePairs` blocks conflicting geometry/constant facts across
  drifted subjects in `O(N)` and `evaluateWorkingFactBeliefRevision` +
  `applyWorkingFactBeliefRevision` collapse contradictory pairs (`(0,-1,-5)` vs
  `(0,-0.5,-5)`) while keeping `independent` siblings untouched.
- **Normalized provenance lint & receipt telemetry:** unit tests under `tests/` verify
  `priorCheckpointText` evidence matching, `:line` path suffix normalization, half-ULP
  decimal rounding (while still dropping real fabrications), and bounded
  `workingFactsLintDrops` emission on `PluginReceipt`.
- **Full repository gates:** `npm run typecheck`,
  `npm --prefix packages/dsh-plugin run typecheck`, `npm run build`,
  `npm --prefix packages/dsh-plugin run build`, `npm test`,
  `uv run --group test python -m pytest -q`, `node tools/doc-verify/run.mjs check --all`,
  and `privacy_scan.py` all pass.

## Review

Authored 2026-12-11 by the coordinating session from the `r4` Waves 1–3 forensic
diagnosis. Owner reviewed the multi-angle KG / search-engine / paradigm analysis and
approved the full four-item bundle (Option 1) for dispatched implementation ahead of `r5`.
