# projection — contract

> Stable exports and caller guarantees for `src/projection/`.

`projection` ingests DSH v4 session logs into `StepCard` spans, provides fixed-density token estimation and rule-preserving truncation, and runs deterministic extraction-only scope, literal, and evidence-fidelity lints. It imports only `src/types.ts`.

## Public surface

| Module | Exports | Callers rely on |
|---|---|---|
| `src/projection/tokens.ts` | `estimateTextTokens`, `estimateMessage`, `estimateFramedSummaryTokens`, `trimAtBoundary`, `boundHeadTail`, `boundHeadTailWithRules`, `CHARS_PER_TOKEN`, `BLOCK_OVERHEAD`, `ROLE_OVERHEAD` | Fixed-density token pricing matches `dsh-token-meter`; `boundHeadTailWithRules` retains rule-bearing lines when bounding long payloads. |
| `src/projection/projector.ts` | `loadDshSessionFile`, `parseDshJsonl`, `projectSessionSpan`, `projectLiveSurface`, `buildTurnOutline`, `formatTurnOutline`, `serializeStepCardForJev`, `extractCardConstraintHints`, `extractHiddenTechnicalFactHint`, `CONSTRAINT_CUE_RE`, `isSurfaceOpEvent`, `isReplaceOp` | Step cards omit raw reasoning; `serializeStepCardForJev` emits `[rules: …]` and technical-payload hints lifted from full payloads; `projectSessionSpan` scans through `max(shadowedSeqs)` and binds `priorCheckpointManifest` to the newest `plugin:onto-compact/manifest` matching the shadowed summary; `applyPrunes: true` folds tool-result prune stubs like DSH's live surface. |
| `src/projection/scope-lint.ts` | `isPassiveNotificationBanner`, `isGenuineUserExcerpt`, `enforceUserScopeProvenance`, `UserScopeProvenanceResult`, `STRUCTURAL_SCOPE_RE`, `lineHasStructuralScope`, `declaresUniversalityInScopeField`, `lintAndRepairInstinctScopes`, `buildScopeReprompt`, `applyScopeRepromptFixes`, `detectSessionHomePrefix`, `canonicalizeTildePaths`, `buildSessionLiteralTable`, `augmentInstinctLiteralsFromCards`, `buildUuidEvidenceIndex`, `expandUuidPrefixes`, `dedupeUuidPrefixedAnchors`, `buildSpanEvidenceIndex`, `lintAndRepairInstinctEvidence` | All repairs are extraction-only: never invent scope tokens, anchors, causal clauses, or literals; `enforceUserScopeProvenance` verifies `scope: "user"` against genuine `user`/`inbox` excerpts (downgrading assistant/tool-anchored claims to `"session"`); anchors outside the span stay untouched as diagnostic-only lineage; passive harness notices are excluded from evidence targets. |

## Side effects

- `loadDshSessionFile` invokes `zstd -dc` when reading `.zstd`/`.zst` session files. All other exports are pure.
