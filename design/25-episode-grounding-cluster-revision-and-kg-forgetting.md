# 25 — Open-episode grounding, cluster-first conflict revision, and three-class KG forgetting

## Status

landed

Note: Promoted `draft -> reviewed` (2026-12-17, `49532d3`), implemented (`7a62bf3`), verified against all repo gates and live `64k` evaluation, and closed `pending-retro -> landed` (2026-12-17) under `goals/04-state-hygiene-and-kg-revision.md`. (`design/26-checkpoint-macro-frame-and-10k-budget.md` governs the lifted `10,000`-token content ceiling.)

## Goal

Close four architectural gaps surfaced by the 2026-12-17 project retrospective: ground Pass-0 episode-ID selection in what each open task is actively doing, replace order-sensitive pairwise Working-Fact revision with cluster-first listwise adjudication and edit-aware dominance, preserve contrastive defeat rationales and unresolved conflicts in the checkpoint, and separate knowledge-graph forgetting into three explicit lifecycle classes backed by monotonic sequence clocks.

## User inputs

> So at episodes generation, we pass as context the id and what the current open task/work ongoing, right, so they'll precisely point one if one already exists.

> Isn't it better to accumulate all and pick at the final stage?

> and conflicts are actually better than just what's right. That naturally tells why the winner win.

> is it better to explicit consider how we do forget in KG?

> Add a design file to queue for implementation

## Problem statement

Four structural gaps currently reduce precision across multi-compaction sessions:

1. **Unanchored episode IDs at Pass-0 ontology generation.** In `src/pipeline/orchestrator.ts`, Pass-0 receives only `{ id, title, status, seqRanges }` for prior episodes. Closed episodes do not need rich detail during segmentation, whereas an open episode with a terse title leaves the cold ontology pass guessing whether new work continues an existing task or starts a new one—leading to duplicate episode IDs. Stage-2 summarization already receives prior summaries and milestones, too late to prevent duplicate ID assignment.
2. **Order-sensitive pairwise belief revision without causal staleness.** `src/memory/working-facts.ts` resolves candidate conflict pairs sequentially in pair order. Even with redirect chasing across pairs, pairwise adjudication can depend on evaluation order, cannot see a multi-fact progression (`v1 -> v2 -> v3`) in one view, lacks a deterministic signal for whether a file edit between two timestamps invalidated an older verification, and permits an unverified hypothesis to overwrite a verified or measured fact.
3. **Silent erasure of defeat context.** When a newer or higher-priority fact overwrites an older measured or verified fact, the visible checkpoint retains only the bare winning claim. If a stale file comment or retained-tail hint later points back to the overturned value, the acting model cannot see that the alternative was already tested and defeated, inviting oscillation or wasted re-verification.
4. **Conflated forgetting semantics and coarse turn clocks.** Permanent epistemic invalidations (`superseded`, explicit steering retirement), closed-task dormancy (`retired` candidates eligible for zero-LLM reopen re-materialization), and token-budget evictions currently collide in bounded FIFO buffers (`MAX_ARCHIVED_WORKING_FACTS` in `src/memory/working-facts.ts` and `MAX_SUPERSEDED_AUDIT_ENTRIES` in `src/memory/instincts.ts`). Heavy supersession churn can evict reopenable dormant facts or allow old rules to resurrect, capacity eviction writes no tombstone at all, and `InstinctRecord` / `ArchivedWorkingFact` still track `lastConfirmedTurn` without monotonic confirmation sequence clocks.

## Scope — what we touch

- `src/types.ts` for cluster-revision, contrastive conflict metadata, forgetting-class records, and monotonic confirmation sequence fields.
- `src/pipeline/orchestrator.ts` and `src/pipeline/prompts.ts` for open-episode Pass-0 grounding, cluster-level revision orchestration before budget eviction, and edit-staleness witness extraction.
- `src/jev/probes.ts` and `src/jev/scanner.ts` for single listwise cluster adjudication over chronologically ordered facts.
- `src/memory/working-facts.ts`, `src/memory/instincts.ts`, and `src/memory/checkpoint.ts` for union-find cluster fusion, contrastive checkpoint rendering, trim-priority ordering, three-class forgetting separation, and monotonic confirmation clocks.
- Module canon documents updated ahead of code: `docs/modules/pipeline/model.md`, `docs/modules/pipeline/contract.md`, `docs/modules/memory/model.md`, `docs/modules/memory/contract.md`, `docs/modules/memory/properties.md`, `docs/modules/memory/verification.md`, `docs/modules/jev/model.md`, and `docs/modules/jev/contract.md`.
- Verification suites: `tests/pipeline/unified-steering-and-routing.test.ts`, `tests/pipeline/authority-and-working-fact-revision.test.ts`, `tests/memory/working-facts-projection.test.ts`, `tests/memory/instinct-lifecycle.test.ts`, `tests/memory/checkpoint-roundtrip-and-trim.test.ts`, and `tests/jev/authority-and-belief-revision-probes.test.ts`.

Not touched: warm-steering Pass-0 bypass, closed-loop feedback from prior invariant receipts into `T2` steering, `eval/e2e/dsh/scorecard.py`, `eval/l2/src/grader.ts`, and `packages/dsh-plugin/src/index.ts` hook lifecycle boundaries.

## Rationale

**Ground ID selection where IDs are minted.** Passing a compact ongoing-work brief only for currently `open` episodes gives Pass-0 the active file/symbol context and next step needed to match continuing work to its existing episode ID without bloating the prompt with closed-task history.

**Accumulate clusters first, adjudicate listwise, fuse deterministically, then budget-trim.** Materializing connected components of candidate pairs via union-find makes belief revision order-independent. Collapsing exact or subset duplicates deterministically preserves non-conflicting task edges (`activeForEpisodes`), locators, and latest confirmation clocks before any classifier call. A single listwise classifier judgment over the remaining chronologically ordered cluster eliminates pairwise cycles and scales in one call per cluster. Conditioning dominance on whether an intervening mutating event touched the shared path or symbol prevents stale verifications from blocking post-edit findings while stopping unverified hypotheses from overwriting verified facts. Running all cluster resolution ahead of `Landlord` and `MMR` eviction prevents superseded siblings from distorting diversity scores.

**Conflicts carry explanatory power.** Keeping a concise defeat rationale on a resolved winner—and explicitly pairing unresolved equal-authority conflicts—turns the checkpoint from an ungrounded assertion list into self-explaining decision residue that prevents oscillation while keeping contrastive tails trimmable ahead of core facts.

**Forgetting must distinguish falsehood, dormancy, and space pressure.** Epistemic invalidation means an assertion is wrong or obsolete and must never resurrect; closed-task dormancy means an assertion is suspended while its episode is closed and belongs in a short reopen grace window; capacity eviction means a valid assertion was shed solely to fit the `6,000`-token ceiling and must remain distinguishable from falsification. Separating these three classes—and keying retention/recency by monotonic `seq` clocks—eliminates cross-class eviction and single-turn tie-breaking failures.

## Model

1. **Open-episode grounding payload.** For every prior episode whose status is `open` (capped to active open episodes), Pass-0 receives, alongside `{ id, title, status, seqRanges }`, a compact ongoing-work summary bounded per episode (`activeSummaryExcerpt`, top active file/symbol anchors, and current `activeNextSteps`). Closed and reopened stubs continue carrying only `{ id, title, status, seqRanges }`.
2. **Cluster-first belief revision.** Candidate pairs from inverted blocking form connected components under union-find. Each component proceeds through four ordered steps prior to checkpoint serialization and budget trimming:
   - *Deterministic duplicate collapse:* equivalent or subset claims fuse attributes (unioned `activeForEpisodes`, best dereferenceable locator, highest epistemic status, latest `lastConfirmedSeq`).
   - *Causal edit-staleness check:* deterministic scan of span tool calls/outputs checks whether a write, edit, or build mutation touched a cluster member's path or symbol between `older.seq` and `newer.seq`.
   - *Listwise cluster adjudication:* one witness-in-state `JEV` call receives the remaining cluster members sorted by `seq` alongside their `epistemicStatus` and edit-staleness flag, returning one of three outcomes: `single_winner` (with causal defeat reason), `unresolved_conflict` (mutually incompatible claims with no deciding evidence), or `orthogonal_siblings` (retain all).
   - *Entrenchment & attribute fusion:* an unverified `hypothesis` cannot supersede a `verified` or `measured` claim unless an intervening mutating event marked the older claim stale; otherwise non-conflicting task links and latest confirmation clocks fuse onto the winner.
3. **Contrastive conflict representation.**
   - *Pure duplicate:* renders one fused fact with no contrastive suffix.
   - *Resolved conflict:* when a winner overturns a previously `measured` or `verified` claim, renders one compact contrastive clause (`replaces <short defeated claim>: <reason>`) that trims before core fact values under budget pressure.
   - *Unresolved conflict:* retains both competing claims paired with an explicit conflict marker (`CONFLICT` + both `seq` anchors) so the acting model verifies before acting rather than guessing silently.
4. **Three-class KG forgetting & monotonic sequence clocks.**
   - *Class A — Epistemic tombstones:* compact key/claim signatures for `superseded`, `steered_retire`, and superseded instincts stored separately from reopen caches (preventing zombie resurrection without crowding dormant facts).
   - *Class B — Lifecycle dormancy:* `retired` facts tied to closed episodes kept in a dedicated bounded reopen-grace window (`1..3` compactions) for zero-LLM re-materialization on episode reopen.
   - *Class C — Capacity eviction:* facts dropped purely for token budget (`working-facts-trim-low-salience`) record a distinct `capacity_evicted` archive reason rather than posing as `superseded` or remaining untombstoned.
   - *Monotonic confirmation clocks:* `InstinctRecord` and `ArchivedWorkingFact` carry `lastConfirmedSeq` / `archivedAtSeq` alongside turn fields so single-turn autonomous runs order recency strictly by `seq`.

## Decision

1. **Open-episode grounding in Pass-0.** Add bounded ongoing-work context strictly for `status === "open"` prior episodes in `buildPass0Prompt` (`src/pipeline/prompts.ts` and `src/pipeline/orchestrator.ts`).
2. **Cluster-first listwise revision.** Replace greedy pairwise ordering in Working-Fact revision (`src/memory/working-facts.ts`, `src/jev/probes.ts`, `src/jev/scanner.ts`) with union-find connected-component clustering, deterministic attribute fusion, edit-staleness conditioning, single listwise cluster adjudication, and the `hypothesis` entrenchment guard, running strictly before `Landlord`/`MMR` eviction.
3. **Contrastive conflict retention.** Support optional contrastive defeat notes on resolved Working Facts and paired rendering for unresolved conflicts inside `src/memory/checkpoint.ts`, with contrastive tails assigned a lower trim priority than core fact values so the `6,000`-token content ceiling holds.
4. **Three-class forgetting & monotonic `seq` clocks.** Partition manifest archive state into dedicated Class A epistemic tombstones, Class B reopen-grace dormant records, and Class C capacity-eviction records (with no legacy dual-format compatibility shims on `CheckpointManifest`), and add `lastConfirmedSeq` / `archivedAtSeq` to `InstinctRecord` and archive entries (`src/types.ts`, `src/memory/instincts.ts`, `src/memory/working-facts.ts`).

## Verification

- **Open-episode Pass-0 grounding prevents duplicate IDs** (`tests/pipeline/unified-steering-and-routing.test.ts`): given an open prior episode with a generic title and ongoing file/milestone context in Pass-0, the prompt includes its ongoing work snippet while closed episodes omit narrative detail, and when the ongoing snippet is omitted the claim that Pass-0 receives open-task context fails.
- **Cluster-first resolution is order-independent and blocks hypothesis overwrite** (`tests/memory/working-facts-projection.test.ts`, `tests/jev/authority-and-belief-revision-probes.test.ts`): permuting input candidate-pair order over a 3-node component produces the identical fused survivor, `activeForEpisodes` union, and tombstone set; an unverified `hypothesis` fails to overwrite an unedited `verified` fact while a post-edit `derived` fact supersedes a stale `measured` fact. The claim is false if permutation changes the winner or a hypothesis overwrites an unedited verified fact.
- **Listwise cluster probe issues one call per cluster and handles unresolved conflicts** (`tests/jev/authority-and-belief-revision-probes.test.ts`, `tests/pipeline/authority-and-working-fact-revision.test.ts`): a 3-fact cluster dispatches one listwise `JEV` state payload sorted by `seq`; `resolved` retains one winner plus its contrastive defeat clause, and `unresolved_conflict` retains both paired facts with explicit conflict markers. Under tight token caps (`tests/memory/checkpoint-roundtrip-and-trim.test.ts`), contrastive tails yield before core fact claims. The claim is false if multiple calls fire per cluster, unresolved conflicts silently drop one side, or core claims trim before contrastive tails.
- **Three-class forgetting isolation & monotonic `seq` clocks** (`tests/memory/working-facts-projection.test.ts`, `tests/memory/instinct-lifecycle.test.ts`): high-volume `superseded` churn never evicts a `retired` dormant fact inside its reopen grace window, a re-emitted `superseded` fact cannot resurrect in `mergeWorkingFacts`, capacity eviction emits `capacity_evicted` rather than `superseded`, and in a `turn === 1` run a rule confirmed at a later `seq` outranks an unconfirmed rule created at a higher initial `anchorSeq`. The claim is false if supersession churn drops reopenable facts, a superseded fact resurrects, or `turn === 1` recency falls back to creation `anchorSeq`.
- **Full repository gates:** `npm test`, `npm run typecheck`, `npm --prefix packages/dsh-plugin run typecheck`, `npm run build`, `npm --prefix packages/dsh-plugin run build`, `uv run --group test python -m pytest -q`, and `node tools/doc-verify/run.mjs check --all` pass.

## Review

Authored 2026-12-17 by the coordinating session from the project retrospective, multi-domain `/reframe` analysis, and owner architectural review. Promoted to `reviewed` on 2026-12-17 (`49532d3`, WS-1), implemented in `7a62bf3` (WS-2: Pass-0 open-episode grounding, union-find cluster-first listwise revision, contrastive conflict rendering, and three-class KG forgetting with monotonic `seq` clocks across updated `pipeline`, `memory`, and `jev` module canon docs), and verified in live `64k` evaluation (`worklog/2026-12-17-goals04-live-64k-verification.md`, cross-family judge `PASS` eliminating contradictory active facts). Landed 2026-12-17.
