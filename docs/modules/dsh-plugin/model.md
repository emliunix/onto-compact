# dsh-plugin — model

> The concepts the package rests on and the state it carries.

`dsh-plugin` carries no state between compactions beyond two bookkeeping maps keyed weakly by `Session`: the artifact stashed per `compactionId` (so the post-commit wrapper can write the manifest record without re-running anything) and the set of `compactionId`s whose record was already appended. Everything else is derived per call from the session log, the hook input, and the config.

## The hook input (`SummarizationInput`) and the surface

DSH hands `summarize()` the replayed conversation prefix: `messages` = the derived system head (surface node 0, when it is a `system/message`), then one derived `Message` per shadowed surface node in surface order; `tools` = the request header's tool schemas. It does not hand over seqs. The session log does hold them: `projectLiveSurface(session.snapshotEvents(), upToSeq)` returns the current surface as nodes with real seqs, in surface order, with prior `replace` operations applied. Aligning the two by position — `messages[0]` ↔ node 0 when it is a system head, `messages[i]` ↔ node `i` otherwise — yields `shadowedSeqs` with real seqs for every card, anchor, and handle the checkpoint carries. A surface node whose derived message is `null` projects to no message and therefore to no hook message; alignment walks the live surface and the hook messages together so such a node consumes no position.

## One compaction, end to end

1. **Align** — `alignHookInputToSurface(input, events, liveUpToSeq)` projects with `applyPrunes: true` (DSH's surface includes prune stubs) → `{ shadowedSeqs, shadowedRange: { start, end }, liveUpToSeq }`.
2. **Project** — `projectSessionSpan(session, { startSeq, endSeq: max(shadowedSeqs), liveUpToSeq, shadowedSeqs, applyPrunesToLiveSurface: true })`. The set is positional, not a numeric interval; `endSeq` is the numeric max so a high-seq stub is not cut off. Yields step cards, `priorCheckpointText`, `priorCheckpointManifest`, `shadowedRouteTokenCount`, `liveSurfacePrefix`.
3. **Judge** — when `jev.mode === 'typesafe'`, `createConfiguredJevBackend({ root, apiKeyEnv })` MUST resolve a backend at construction time (missing key throws immediately) and runs with `jevFailClosed: true` so any Stage 1A/1B/supersession JEV error aborts the compaction rather than falling back to heuristics (one deterministic algorithm per setup, no silent fallback). When `jev.mode === 'heuristic'` is explicitly configured (e.g., offline unit tests), `judgeBackend` is `undefined` and `JevScanner` runs the deterministic heuristic path as the declared algorithm. The receipt records `jev.path = 'typesafe' | 'heuristic'`.
4. **Author** — resolve the active session route (`agent.session.requestHeader()?.config`, falling back to `agent.options`; fail-closed if neither carries non-empty `provider` and `model`), then resolve each LLM category route (`T2` prefix, `T3` summary, `T4` reasoning) from `pluginConfig.models` with omitted tiers defaulting to the session route. Run `OntoCompactOrchestrator.compact(span, { mode: 'cold', signal, compactionId })` with `coldLlm = primaryLlm = createHookLlmClient(ctx.llm, { categoryRoutes, sessionId, ... })`, `policy.categoryModels = { prefix: T2, summary: T3, reasoning: T4 }`, and `authorConcurrency = pluginConfig.authorConcurrency`. Cold mode is the hook's only mode: the authoring prompt is built from projected cards, not from the warm conversation prefix, so the hot prefix-reusing form does not apply (`design/13-dsh-plugin.md` Decision 4). Every authoring call carries the 64k output cap; `maxCheckpointTokens = maxContentTokens` (6,000).
5. **Validate** — `parseCheckpoint(checkpoint.renderedText, { manifest: checkpoint.manifestArtifact })` must round-trip (episode and instinct ids, statuses, scopes); `assertShrinkInvariant(checkpoint.tokenCount, span.shadowedRouteTokenCount)` (plus, for a zero-card single-checkpoint span where `shadowedSeqs.length === 1`, comparing unframed `checkpoint.tokenCount` against the single prior checkpoint's unframed summary body so a non-shrinking single-node re-compaction fails closed before `#stash` without orphaned stash entries, manifest records, or receipts); the INV-01..06 scan over the rendered text fails closed on hard structural invariants (`INV-01`, `INV-05`, `INV-06`) and records soft content-ratchet residuals (`INV-02`, `INV-03`, `INV-04`) in `PluginReceipt.invariants` with a logger warning instead of aborting live compaction into a retry loop (P-dsh-03).
6. **Return** — `summary = [{ type: 'text', text: renderedText }]`, `rawOutput = summary`, `provider`/`model` = resolved session route, `maxTokens = 64k`, `usage` = summed provider usage over the authoring calls (P-dsh-04). `llmStreamCall` is deliberately NOT set: the plugin's calls go through its own `LlmClient`, so DSH does not count them as one `ctx.llm.stream()` call.
7. **Stash** — `{ artifact, receipt }` under `compactionId`; `region.ts` frames the summary and commits.
8. **Post-commit** — the wrapper appends the manifest record (contract §Manifest seam) and the receipt line.

## Cancellation

The hook's `AbortSignal` is forwarded into every `GenerateOptions.signal`. The orchestrator's cold path rejects on the first aborted authoring call and re-throws whenever `signal.aborted`; nothing is stashed, so no record and no receipt is written. The inherited engine catches the rejection, sees `signal.aborted`, and re-throws without consulting recovery; it writes the `compaction/end { error }` closer itself. The plugin adds no journal write on any failure path (P-dsh-06).

## Config (`static Config`, schemastery)

`static Config = z.intersect([BasicCompactionEngine.Config, z.object({ … })])`: the base schema's eleven policy fields plus the plugin's. `resolvePluginConfig` returns the plugin view after the unknown-key guard (contract §Config). `super()` receives `inheritedPolicyConfig` of that object — the eleven policy fields only — because the base rejects any other key.

| key | shape | default | rule |
|---|---|---|---|
| `models` | optional `{ prefix?, summary?, reasoning? }`, each `{ provider, model }` | omitted (every LLM tier follows the active session model) | Explicit user opt-in overrides by task category (`T2` prefix, `T3` summary, `T4` reasoning). Omitting `models` or any sub-key keeps that category on the session model; partial or empty `{ provider, model }` throws at validation. |
| `jev.mode` | `z.union(['typesafe', 'heuristic'])` | `'heuristic'` | `heuristic` runs deterministic heuristics explicitly (never builds a backend); `typesafe` requires a non-empty key in `jev.apiKeyEnv` at construction and fails closed (`jevFailClosed: true`) on any runtime JEV error — no silent fallback. |
| `jev.apiKeyEnv` | string | `'TYPESAFE_API_KEY'` | Name of the env var; the value is never logged. |
| `authorConcurrency` | integer ≥ 1 | `1` | Maximum concurrent cold authoring requests forwarded to `OntoCompactOrchestrator`, preventing rate-limit bursts on strict providers while allowing higher concurrency by explicit config. |
| `categories` | the five `CategorySectionFlags` booleans | each `false` | The lane flags flow into `policy.categorySections`; an all-false object becomes `undefined` so the orchestrator sees default policy. |
| `extraNotes` | boolean | `false` | Opt-in `## Extra Notes`. Off leaves prompts and checkpoints unchanged. |
| `maxExtraNotesTokens` | optional integer ≥ 1 | unset → `min(1080, floor(maxCheckpointTokens * 0.18))` | Cap for that section. Omitted keys stay off the inherited policy block. |
| `jevProbes` | optional `{ closureVerification, technicalAnchor, instinctConsolidation }` booleans | each `false` when set; omitted means no probes | Any `true` flows into `policy.jevProbes`. All-false or omitted stays off the orchestrator policy. |
| `maxContentTokens` | integer ≥ 1 | `6000` | `policy.maxCheckpointTokens`; the content-only cap. |
| `diagnosticsDir` | string | `''` → `$DSH_HOME/onto-compact/diagnostics` | Where the receipt JSONL is appended. |
| *(inherited)* `thresholdRatio`, `headroomTokens`, `retainRatio`, `retainTokens`, `summarizationProvider`, `summarizationModel`, `maxTokens`, `compactionRetries`, `maxOverflowRetries`, `modelPolicies`, `auto` | as the base declares | as the base resolves | Read only by the base's `resolveConfig` / `resolveTargetPolicy`; the subclass never interprets them. |

Schemastery is loose (unknown keys pass through), so `resolvePluginConfig` throws on any key outside the composed dicts or inside `models` (P-dsh-07). A `jev.mode` outside the union, a partial/empty `models.*` route, or a non-positive `authorConcurrency` fails validation. Trigger and retention stay on the row's policy block, so control and treatment arms share one policy.

## The receipt

One JSON line per compaction: `schemaVersion: 2`, `compactionId`, `sessionId`, `alignedSeqRange { start, end }`, `shadowedSeqCount`, `cards`, `jev { path, fallbackReason?, stage1ACalls, stage1BCalls, supersessionCalls, windowFailures1A, windowFailures1B, usage? }`, `sessionRoute { provider, model }`, `categoryRoutes { T2, T3, T4 }`, `usage { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, reportedCalls, calls }` (provider-reported, summed over the authoring calls), `usageByCategory { T1?, T2?, T3?, T4? }`, `usageByModel` (array of `{ provider, model, inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, calls, reportedCalls }` including `T1` JEV when reported), `estimates { checkpointTokens, shadowedRouteTokens, framedSummaryTokens, truncationRiskCount, estimated: true }` (the core's fixed-density estimator — always flagged), `categoryFlags`, `invariants { INV-01..06 }` (violation counts), `outcome`, and `durationMs`. It is the only place lifecycle and cost telemetry appears; the checkpoint text never carries a receipt byte.

## Budget and truncation

`maxContentTokens` caps reader-facing content only (the manifest is out-of-band). The authoring output cap is the 64k owner ruling; a `max-tokens` finish from the provider is recorded as `finishReason: 'length'` and counted in the orchestrator's `truncationRiskCount`, which the receipt surfaces so a cap hit is instrument evidence.
