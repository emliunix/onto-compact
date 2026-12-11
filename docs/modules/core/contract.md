# core — contract

> The package's stable public facade (`src/index.ts`) and the cross-module rules callers rely on.

`core` is the TypeScript compaction engine behind `onto-compact`, decomposed into an acyclic DAG (`src/types.ts` ← `src/projection/` ← `src/categories/` ← `{src/memory/, src/jev/}` ← `src/pipeline/`) and re-exported intact through `src/index.ts`. Detailed per-submodule exports live in each submodule contract (`docs/modules/projection/contract.md`, `docs/modules/memory/contract.md`, `docs/modules/jev/contract.md`, `docs/modules/categories/contract.md`, `docs/modules/pipeline/contract.md`). Nothing in `src/` names a session, host, repository, or person: the static L0 literal ban (`tests/pipeline/diagnostic-receipts.test.ts`) fails on any such literal.

## Public surface

| Submodule | Entry & Contract | Callers rely on |
|---|---|---|
| `types` | `src/types.ts` | Leaf data types and constants (`AUTHORING_MAX_OUTPUT_TOKENS`, `TRUNCATION_RISK_RATIO`, `MANIFEST_JOURNAL_RECORD_TYPE`, session/card/checkpoint/category/policy interfaces) with zero internal imports. |
| `projection` | `src/projection/index.ts` (`docs/modules/projection/contract.md`) | Fixed-density token pricing (`dsh-token-meter` parity), reasoning-free DSH v4 `StepCard` projection with `[rules: …]` and technical-payload hints, positional surface `replace` ops, `max(shadowedSeqs)` manifest binding, and extraction-only scope, canonical-path, UUID, and evidence-fidelity lints. |
| `categories` | `src/categories/index.ts` (`docs/modules/categories/contract.md`) | Ten-row data-driven budget table (`6,000`-token content cap), opt-in lane flags (default off, byte-identical neutrality), additive Stage 1B predicate registration, deterministic signal extraction, five out-of-band ontologies (`intent`, `dead-end`, `open-loops`, `env-facts`, `lexicon`), and verification-only evidence-or-nothing authoring. |
| `memory` | `src/memory/index.ts` (`docs/modules/memory/contract.md`) | Three-track state (`Episodes`, `Instincts`, opt-in `Working Facts`), `PinnedConstraint` scoping, opt-in `Extra Notes`, data-driven trim ladder (`resolveTrimHierarchy`), lossless `serializeCheckpoint` / total `parseCheckpoint`, out-of-band slim `manifestArtifact`, and `assertShrinkInvariant`. |
| `jev` | `src/jev/index.ts` (`docs/modules/jev/contract.md`) | Two-stage overlapping-window `JevScanner` (≤ 128 questions, ≤ 32k state tokens), witness-in-state post-scan probes (supersession, consolidation, closure verification, extra-notes carry-forward), per-window heuristic degradation (or `failClosed`), `JudgeUsage` accumulation, and TypeSafe env bootstrap. |
| `pipeline` | `src/pipeline/index.ts` (`docs/modules/pipeline/contract.md`) | `OntoCompactOrchestrator` unified prefix-steered pipeline (`cacheState: "warm" | "cold"`, optional bounded `T2-Steer` `CompactionKnobs` + deterministic `clampCompactionKnobs`, legacy `runHotPass2` retired), provenance-bound `scope: "user"` + calibrated bipartite conflict gate, blocked JEV Working-Fact belief revision, exhaustive `T2`/`T3`/`T4` classification (`classifyLlmPurpose`) and `categoryModels` dispatch, abort-safe `authorConcurrency`, 64k authoring caps (1500 for `steering-t2`, 800 for Pass 3), `OpenAICompatibleLlmClient`, zero-overhead JSONL diagnostic receipts, and offline replay (`dist/pipeline/replay.js`). |

## Manifest seam — bench-side and live-side

The checkpoint text (`renderedText`) carries reader-facing Markdown only; round-trip metadata travels out-of-band as `CompactedCheckpoint.manifestArtifact` (`{ schemaVersion: 2, manifest }`).

- **Bench-side (`src/memory/checkpoint.ts`, `src/pipeline/replay.ts`):** `serializeCheckpoint` emits no embedded manifest block; `buildManifestArtifact` / `buildManifestJournalRecord` shape the payload; `readManifestArtifact` normalizes artifacts, slim manifests, journal records, or JSON strings; `parseCheckpoint(text, { manifest })` prefers out-of-band metadata and reports `manifestSource`; `projectSessionSpan` / `projectLiveSurface` lift the newest `plugin:onto-compact/manifest` record into `priorCheckpointManifest`; `runOfflineReplay` writes sibling `<checkpoint>.manifest.json` files.
- **Live-side (`packages/dsh-plugin/`, `docs/modules/dsh-plugin/contract.md`):** after `super()` commits a non-null `CompactionResult`, the plugin appends one off-surface `plugin:onto-compact/manifest` journal record per `compactionId` via `appendPluginRecord` (no `surfaceOp`, never model-visible) and reads it back through `projectLiveSurface`.
- **Fallback:** embedded `onto-compact-manifest` blocks (v2 slim or v1 full) still parse as legacy checkpoints, and manifest-less text wraps as one open `legacy-prior-summary` episode.

## Side effects

- `appendDiagnosticReceiptJsonl` / `OntoCompactOrchestrator({ diagnosticsJsonlPath })` append one JSONL line per compaction.
- `loadDshSessionFile` shells out to `zstd -dc` for `.zstd`/`.zst` logs.

## Compatibility rules

- Pre-existing v2 manifests lacking optional lifecycle/category/Working-Facts fields and v1 full manifests parse without error; absent pin scope defaults to `global`.
- Out-of-band manifests always take precedence over embedded blocks; an unusable out-of-band payload falls through and sets `manifestCorrupt: true`.
- `CompactionDiagnosticReceipt.schemaVersion` remains `1` with optional telemetry blocks.
- All experimental category lanes, `extraNotes`, `workingFacts`, `measureCategorySpend`, and `enforceCategoryCeilings` default off, keeping default compaction artifacts byte-identical to the resident baseline.
