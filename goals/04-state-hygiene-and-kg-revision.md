# 04 — State hygiene, checkpoint macro-frame, and KG belief revision — CLOSED-GREEN

Note: Authored, ratified, implemented, and closed `CLOSED-GREEN` on 2026-12-17 across `49532d3` (WS-1), `7a62bf3` (WS-2), `53deffa` + `5259fb6` (WS-3), and `6022f24` + `8c904bb` + live `64k` verification (`worklog/2026-12-17-goals04-live-64k-verification.md`, WS-4). Both `design/25-episode-grounding-cluster-revision-and-kg-forgetting.md` and `design/26-checkpoint-macro-frame-and-10k-budget.md` are `landed`.

## Goal

Close the state-hygiene, causal knowledge-graph revision, and checkpoint-framing gaps exposed by the 2026-12-17 retrospective and live-agent evaluation so resumed agents receive an unambiguous, non-contradictory checkpoint inside a reconsidered `10,000`-token content budget—ordered from high-primacy `## Session Intent` and `## Standing Constraints` through grounded `## Current State` (with contrastive conflict history and cleanly separated knowledge-graph forgetting) down to recency-aligned, end-of-span-reconciled `## Next Steps`.

## User requirements — anchored root

1. "So at episodes generation, we pass as context the id and what the current open task/work ongoing, right, so they'll precisely point one if one already exists." — owner, 2026-12-17, governed by `design/25-episode-grounding-cluster-revision-and-kg-forgetting.md`.
2. "Isn't it better to accumulate all and pick at the final stage?" and "and conflicts are actually better than just what's right. That naturally tells why the winner win." — owner, 2026-12-17, governed by `design/25-episode-grounding-cluster-revision-and-kg-forgetting.md` (cluster-first listwise revision, edit-staleness conditioning, contrastive defeat rationales, and explicit unresolved-conflict pairing).
3. "is it better to explicit consider how we do forget in KG?" — owner, 2026-12-17, governed by `design/25-episode-grounding-cluster-revision-and-kg-forgetting.md` (strict isolation of epistemic tombstones, lifecycle dormancy, and capacity eviction on monotonic sequence clocks).
4. "Is it that we actually lost the constitute, the goal and the next steps?" and "/swarm to check what other harness does compaction and how they treat these sections, and if there're better naming or framing for such content" ("So the exploration's main purpose is 1. what mechanism they use 2. what output content they have") — owner, 2026-12-17, following live-agent compaction feedback (temporal clarity, stale next steps, truncated verbatim pins, `0.62` low-confidence pins, UUID noise, missing goal/constitute/next-steps macro-frame).
5. "we definitely need this, and in the design we extend token budget for compaction output to 10k for added content, and the distribution among sections are subject to reconsider" — owner, 2026-12-17, governed by `design/26-checkpoint-macro-frame-and-10k-budget.md` (`10,000`-token content ceiling and reconsidered `v3` distribution table, plus truthful pin admission and zero-ellipsis verbatim preservation).
6. "It's ok to mark pass, the pass is terminal bench's pass, easily spottable. mark fail actually adds noise." — owner, 2026-12-17, keeping `eval/e2e/dsh/scorecard.py` zero-compaction `PASS` semantics and `eval/l2/src/grader.ts` untouched.
7. "Ok, anything still unclear among the queue? we can create a new goal file to layout the works now" — owner, 2026-12-17, grouping `design/25` and `design/26` cleanly into a sequenced execution epic while keeping orthogonal pre-existing queue items (`design/20-jev-credential-and-config-sourcing.md` and `design/22-open-defect-backlog.md`) out of scope.

## Design files

- `design/25-episode-grounding-cluster-revision-and-kg-forgetting.md` (Pass-0 open-episode grounding, union-find cluster-first listwise revision, contrastive defeat notes and unresolved conflicts, and three-class KG forgetting with monotonic `seq` clocks; `landed`).
- `design/26-checkpoint-macro-frame-and-10k-budget.md` (always-on four-section macro-frame, dual-heading reader compatibility, grounded `### State Now` and `### Reference Anchors`, end-of-span Next-Steps pruning, pin admission honesty and anti-truncation rules, `10,000`-token content cap, reconsidered `v3` budget table, and `surfaceBudgetIdleTokens` `18,000 -> 22,000` amendment; `landed`).
- `design/01-onto-compact.md` (receives the `surfaceBudgetIdleTokens` `18,000 -> 22,000` and `maxCheckpointTokens` / pin-cap alignment once WS-1 approves).
- `design/03-checkpoint-output-contract.md` and `design/05-checkpoint-budget-distribution.md` (manifest-free content accounting, `INV-01..06` boundary preserved while `v3` rows carry `provisional` grades).
- `design/17-working-facts-and-experience-pointers.md` and `design/18-provenance-authority-and-working-fact-revision.md` (Working Facts representation and authority revision foundation extended by `design/25`).

Independent pre-existing queue items intentionally outside this epic: `design/20-jev-credential-and-config-sourcing.md` (credential/config sourcing cleanup) and `design/22-open-defect-backlog.md` (prior backlog ledger).

## Workstreams

- **WS-1 — Owner design ratification & policy alignment (`design/25`, `design/26`, `design/01`).** Confirm both `draft` designs, explicitly ratify the `surfaceBudgetIdleTokens` `18,000 -> 22,000` amendment (`design/01-onto-compact.md` and `experiments/architecture-gates/policy-baseline.json`), and promote `design/25` and `design/26` to `reviewed`.
- **WS-2 — Knowledge-graph revision & three-class forgetting (`design/25`).** Update the `pipeline`, `memory`, and `jev` module canon docs (`docs/modules/{pipeline,memory,jev}/`), then implement Pass-0 open-episode grounding, union-find cluster-first listwise belief revision with edit-staleness checks, contrastive conflict rendering, and strict separation of epistemic tombstones, reopen-grace dormancy, and `capacity_evicted` tombstones on monotonic `seq` clocks.
- **WS-3 — Macro-frame, pin honesty, state hygiene, and `10,000`-token `v3` budget (`design/26`).** Update the `categories`, `core`, `dsh-plugin`, `jev`, and `memory` module canon docs (`docs/modules/{categories,core,dsh-plugin,jev,memory}/`), then ship the always-on `## Session Intent` -> `## Standing Constraints` -> `## Current State` -> `## Next Steps` emitter alongside dual-heading invariant parsing (preserving all 50 frozen baselines), end-of-span Next-Steps pruning, grounded `### State Now` and `### Reference Anchors`, removal of `0.62` / `0.70+0.42` pin backdoors, zero-ellipsis verbatim enforcement, the `10,000`-token default ceiling, lifted `Working Facts` / `Extra Notes` clamps, and re-baselined golden serialization fixtures.
- **WS-4 — Full gate verification, live `64k` evaluation & pending-retro closure.** Pass all TypeScript (`npm test`, `npm run typecheck`, `npm run build`, `packages/dsh-plugin`), Python (`uv run --group test python -m pytest -q`), architecture gate (`experiments/architecture-gates/gates.py` and `seed_violations.py`), rule-quality mutation checks, and `doc-verify`; run a live multi-edit replay graded against a `64k` budget to verify elimination of contradictory facts, stale next steps, and clipped pins; record evidence under `worklog/` and close `design/25` and `design/26` through `pending-retro -> landed`.

## AC coverage matrix

| Requirement | Covered by |
|---|---|
| 1. Pass-0 open-episode ongoing-work grounding | WS-1, WS-2; `design/25-episode-grounding-cluster-revision-and-kg-forgetting.md` |
| 2. Cluster-first listwise belief revision & contrastive conflict context | WS-1, WS-2; `design/25-episode-grounding-cluster-revision-and-kg-forgetting.md` |
| 3. Three-class KG forgetting & monotonic confirmation clocks | WS-1, WS-2; `design/25-episode-grounding-cluster-revision-and-kg-forgetting.md` |
| 4. Cross-harness benchmark (mechanisms & content), naming, macro-frame & state hygiene | WS-1, WS-3; `design/26-checkpoint-macro-frame-and-10k-budget.md` |
| 5. `10,000`-token content budget, reconsidered `v3` shares, pin threshold & anti-truncation | WS-1, WS-3, WS-4; `design/26-checkpoint-macro-frame-and-10k-budget.md` |
| 6. Preserve Terminal Bench zero-compaction `PASS` semantics (`scorecard.py` & `grader.ts`) | Preserved by scope exclusion across WS-2..WS-4 (`design/25` and `design/26` Scope) |
| 7. Sequenced workstreams excluding orthogonal queue items (`design/20`, `design/22`) | WS-1..WS-4; explicit independence boundary in `## Design files` |

## Worklog

- `worklog/dsh-compaction-basic-review.md` (historic `DSH 0.2.x` section structure baseline used alongside `0.3.0-rc.1` during macro-frame comparison)
- `worklog/rubric-calibration.md` (baseline rubric and threshold calibration history informing pin-admission cleanup)
- `worklog/2026-12-17-goals04-live-64k-verification.md` (WS-4 live `64k` evaluation on multi-edit session `2d76fab8` and canonical golden replay `ac193334`, full gate verification, and retro fixes `6022f24` / `8c904bb`)
