# projection — model

> Concepts and invariants owned by `src/projection/`.

## Session surface and step cards

A DSH v4 session log projects into one `StepCard` per `(turn, step)` carrying `seqRange`, user/inbox excerpts, assistant text (reasoning stripped), and tool/PTC calls with full arguments and outputs. Surface operations accept string (`append`/`replace`) and object (`{ op: "replace", startSeq, endSeq }`) forms; a `replace` occupies the replaced span's position rather than the tail. Prior `<compacted-summary>` / `compact-checkpoint` messages update `priorCheckpointText` and `shadowedRouteTokenCount` without entering StepCard `userExcerpts`. When `shadowedSeqs` is supplied, projection scans through `max(shadowedSeqs)` so inverted numeric bounds (`start > end`) still bind the latest `plugin:onto-compact/manifest`, and correlates non-surface `tool/call` and `tool/ptc-dispatch` events matching in-span `assistant/message` call IDs onto their cards (falling back to inline `tool-call` content blocks when no separate `tool/call` event exists).

## Token pricing and rule-preserving bounds

Token counts use fixed-density character pricing (`CHARS_PER_TOKEN = 4`) plus per-block and per-role overhead matching `dsh-token-meter`. `boundHeadTailWithRules` preserves lines matching `CONSTRAINT_CUE_RE` when trimming long tool outputs or assistant turns, and `serializeStepCardForJev` attaches deterministic `[rules: …]` and technical-payload preview hints whenever a bounded preview omits high-signal content.

## Extraction-only scope, literal, and evidence lints

- **Scope lint (`lintAndRepairInstinctScopes`):** ensures every instinct line carries a structural scope token (path, host, `/dev` node, `.service` unit, `#channel`/`#task`, `dm:@`/`task:@`, or `scope:everywhere`). Repair folds universality only from authored prose or schema fields and never invents a scope token; residuals report to the receipt.
- **Canonical paths and UUID hygiene:** `~/x/y` expands only when the session evidences the absolute home prefix; bare 7–12 hex tokens expand to a full dashed UUID only when unambiguous and recurring across multiple cards, keeping genuine short git SHAs untouched.
- **Evidence-fidelity lint (`lintAndRepairInstinctEvidence`):** runs before literal augmentation and serialization. An anchor resolving to a passive harness notice or sharing nothing with its cited card re-anchors only onto in-span evidence carrying a verbatim core literal (error outputs ranked first, assistant aggregates excluded), retaining the mis-cited seq in `evidenceSeqs` and re-verifying `exactRefs`. Unsupported causal `why` clauses are replaced only by verbatim evidence extraction or dropped cleanly without rendering an empty `(Why:)`.
- **Provenance-bound user authority (`enforceUserScopeProvenance`):** verifies every `scope: "user"` instinct before consolidation/merge. Only instincts anchored to a genuine `user`/`inbox` excerpt (`isGenuineUserExcerpt`, excluding passive harness banners and prior compacted summaries) or carrying a `verifiedPriorUserIds` lineage keep `scope: "user"`; assistant- or tool-anchored claims downgrade deterministically to `scope: "session"` and increment `userScopeDowngrades`.
