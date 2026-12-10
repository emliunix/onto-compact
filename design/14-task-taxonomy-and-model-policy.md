# 14 — Task taxonomy, model-choice policy, and total-cost evaluation

## Status

reviewed

## Goal

Formalize the processing-task taxonomy (`T0`–`T4`) inside `onto-compact`, bind each task category
to a principled model-choice policy (session model by default, high-intelligence routing only on
prefix-free compact reasoning tasks by explicit user opt-in), add complete per-model and
per-category token accounting (including JEV `JudgeUsage`), and define the bounded 5-task
Terminal-Bench 2.1 cost-savings comparison.

## Problem statement

Prior to this decision (`design/13-dsh-plugin.md` Decision 3), the DSH plugin required a single
flat `author: { provider, model }` route and the primary E2E control overrode stock
`dsh-compaction-basic` from the session model (`zcode/GLM-5.3-Flash`) to `zcode/GLM-5.4`. That
setup has three defects:

1. **Prefix-cache destruction on stock control and hot paths.** In production, prefix-reusing
   compaction (`dsh-compaction-basic` and `onto-compact` hot passes) must run on the active
   session model so the provider's warm KV cache is reused; switching models forces full uncached
   prefill over `84k–384k+` tokens, which is economically unacceptable unless a user explicitly
   opts in and accepts that cost.
2. **Undifferentiated model assignment inside `onto-compact`.** After deterministic projection
   (`T0`) and typed JEV triage (`T1`) shrink a span by `5–20×`, the remaining prefix-free LLM
   calls are not homogeneous: per-episode compression is local summarization, whereas ontology
   planning, instinct distillation, rule consolidation, and missed-card recovery are compact,
   high-leverage structural reasoning tasks. A flat `author` field cannot keep summarization on
   the session model while selectively opting high-intelligence capacity into structural
   reasoning.
3. **Incomplete cost telemetry and burst rate-limiting.** Live smoke testing (`Test B4`) showed
   that firing parallel cold authoring requests on rate-limited providers (`ZCode [1302]`) causes
   HTTP 429 failures even when window quota is nearly empty (`3%` 5-hour), and that JEV `JudgeUsage`
   tokens were dropped rather than surfaced alongside LLM tokens in per-compaction receipts.

## Scope — what we touch

- `docs/models-use.md` — codify the `T0`–`T4` model-choice policy as standing law.
- `docs/modules/core/contract.md`, `docs/modules/core/model.md`, `docs/modules/core/properties.md`,
  `docs/modules/core/verification.md` — add the canonical task-category classifier, category model
  routing, bounded authoring concurrency, and JEV `JudgeUsage` accumulation.
- `docs/modules/dsh-plugin/contract.md`, `docs/modules/dsh-plugin/model.md`,
  `docs/modules/dsh-plugin/properties.md`, `docs/modules/dsh-plugin/verification.md` — replace the
  flat required `author` config with optional category-routed `models` defaulting to the active
  session model, add `authorConcurrency`, and extend receipts with per-category and per-model
  measured token ledgers (`schemaVersion: 2`).
- `design/13-dsh-plugin.md` — cross-reference this record for Decision 3's arm and author model
  policy.
- `eval/e2e/dsh/README.md`, `eval/e2e/dsh/arms/`, and `eval/e2e/dsh/scorecard.py` — replace the
  obsolete forced-`GLM-5.4` control overlay with the Arm 0 / Arm 1 / Arm 2 layout and a
  reproducible Total Cost vs Pass/Fail scorecard over the five hard Terminal-Bench 2.1 tasks.

## Rationale

### Decision 1 — Formal five-category task taxonomy (`T0`–`T4`)

Every step in `onto-compact` belongs to exactly one category based on whether it requires warm
prefix cache, its input size, and its cognitive demand:

```mermaid
flowchart LR
    RAW["Raw Session History (84k-384k+ tokens)"]
    RAW --> T2["T2 · Prefix-Reusing Synthesis\nStock basic · pass0/2/3-hot\nDefault: Session Model (KV hit)"]
    RAW --> T0A["T0 · Deterministic Code\nAlign · Project · Step Cards"]
    T0A --> T1["T1 · Typed Judgment\nJEV jev-1.13.0 (fail-closed)\nStage 1A/1B + Supersession"]
    T1 --> T3["T3 · Compact Summarization\npass2-episode · pass2-categories\nDefault: Session Model"]
    T1 --> T4["T4 · Compact Structural Reasoning\npass0-cold · pass2-instinct\npass2-consolidate · pass2-recover\nDefault: Session Model (High-Intel Eligible)"]
    T3 --> T0B["T0 · Deterministic Post-Processing\nLint · Backfill · Evict · Serialize · Hard INV Gate"]
    T4 --> T0B
```

| Category | Processing kind | Prefix cache required | Typical input | Exact `onto-compact` operations | Default execution | High-intel eligible |
|---|---|---|---|---|---|---|
| **T0** | Deterministic code | No | Full log / cards | Surface alignment, span projection, scope lint, literal/anchor backfill, eviction, serialization, round-trip and hard invariant gates | Local TypeScript (`0` tokens) | No |
| **T1** | Typed judgment | No (`<= 32k` windows) | Medium (step cards) | `JevScanner.scanCards` (Stage 1A/1B), `evaluateInstinctSupersession` | `jev-1.13.0` (fail-closed) | No (dedicated judge) |
| **T2** | Prefix-reusing full-context synthesis | **Yes** (cost-critical) | Huge (`84k–384k+`) | Stock `dsh-compaction-basic`; `pass0-hot`, `pass2-hot`, `pass3-hot`, `diag-critique` | **Active session model** | Explicit opt-in only (forfeits KV cache) |
| **T3** | Prefix-free compact summarization | No | Small–medium (one episode's kept cards) | `pass2-episode`, `pass2-categories` | **Active session model** | Optional opt-in |
| **T4** | Prefix-free compact structural reasoning | No | Tiny–small (`~1k–12k`) | `pass0-cold`, `pass2-instinct`, `pass2-consolidate`, `pass2-recover` | **Active session model** | **Yes (primary eligible tier)** |

Why `T3` and `T4` split here: `pass2-episode` and `pass2-categories` perform bounded local
compression where exact literals are independently safeguarded by `T0` backfill, so the session
model is fast and cost-effective. By contrast, `pass0-cold` defines the episode topology for the
entire compaction, and `pass2-instinct` / `pass2-consolidate` / `pass2-recover` synthesize the
behavioral rules that prevent repeated agent mistakes and wasted steps; because `T0` + `T1` have
already eliminated prefix dependence and shrunk input volume, `T4` is the sole tier where
selective high-intelligence routing is economically viable.

### Decision 2 — Four standing model-choice rules

1. **Session-model default:** Every LLM category (`T2`, `T3`, `T4`) defaults to the active
   session model (`session.requestHeader()?.config`, falling back to `agent.options`; fail-closed
   if neither is populated). Omitting `models` yields a valid single-model deployment with zero
   unexpected cross-model spend.
2. **Prefix-cache preservation on `T2`:** Prefix-reusing compaction stays on the session model
   unless a user explicitly configures `models.prefix` (accepting uncached prefill cost).
3. **Scoped high-intelligence eligibility (`T4`):** Cross-model high-intelligence routing is
   recommended only on `T4` (`models.reasoning`) because `T4` is prefix-free, low-volume, and
   high-leverage.
4. **One deterministic algorithm per setup:** No implicit fallback across `T0`/`T1`/LLM or across
   model tiers (owner ruling 2026-12-09). Each configured category executes its resolved route or
   fails closed.

### Decision 3 — Bounded authoring concurrency

Parallel cold Pass 2 calls (`pass2-episode` and `pass2-instinct` batches) can trip provider
per-second concurrency limits (measured as `ZCode [1302]` HTTP 429 in `Test B4`). The core
orchestrator accepts an optional positive-integer `authorConcurrency` cap enforced via an
abort-aware semaphore across cold authoring calls. The DSH plugin exposes `authorConcurrency` and
defaults it to `1` so rate-limited providers cannot self-burst by default while high-RPM
deployments can opt into higher concurrency explicitly.

### Decision 4 — Complete total-cost accounting (`T1` + `T2` + `T3` + `T4`)

Because the E2E evaluation measures **total cost (tokens per model, active time, compaction time,
session steps) at equal Pass/Fail**, every provider-reported token count must be captured verbatim:

- `JevScanner` accumulates `JudgeUsage` (`inputTokens`, `outputTokens`, `totalTokens`,
  `reportedCalls`) across Stage 1A, Stage 1B, and supersession into `JevScanStats.usage` and
  `CompactionDiagnosticReceipt.jevCalibration.usage`.
- The plugin's diagnostic receipt (`schemaVersion: 2`) records `sessionRoute`, `categoryRoutes`
  (`T2`/`T3`/`T4`), total `usage`, `jev.usage`, `usageByCategory` (`T1`/`T2`/`T3`/`T4`), and
  `usageByModel` (one record per distinct `{ provider, model }`, never packing identity into a
  delimited key).
- `eval/e2e/dsh/scorecard.py` combines Harbor verifier results, DSH session logs, and plugin
  receipts into a deterministic Markdown Total Cost vs Pass/Fail table.

### Decision 5 — E2E arm matrix over the five hard Terminal-Bench 2.1 tasks

Full Terminal-Bench 2.1 runs exceed budget; evaluation is bounded to **five hard, compaction-firing
tasks** (`make-mips-interpreter`, `schemelike-metacircular-eval`, `path-tracing`,
`write-compressor`, `make-doom-for-mips`, frozen in the eval workspace's `design/01`) across all
three arms (**15 trials total**, `N = 1` per `(task, arm)`) at **trial concurrency `2`** with
`authorConcurrency: 1` per trial under the real `0.384 / 0.16` policy and native `128,000` output
cap:

| Arm | Configuration | `T1` (Judge) | `T2` (Prefix) | `T3` (Summary) | `T4` (Reasoning) | Question answered |
|---|---|---|---|---|---|---|
| **Arm 0 · Primary Control** | Unmodified `onto-bench-acp` (stock `dsh-compaction-basic`, no overlay) | — | `GLM-5.3-Flash` (warm KV cache) | — | — | Production baseline cost and pass rate |
| **Arm 1 · Primary Treatment** | `eval/e2e/dsh/arms/treatment-default.patch.yml` (`models` omitted) | `jev-1.13.0` | — | `GLM-5.3-Flash` | `GLM-5.3-Flash` | Pure `onto-compact` cost savings with zero stronger-LLM confound |
| **Arm 2 · Hybrid Treatment** | `eval/e2e/dsh/arms/treatment-t4-glm54.patch.yml` (`models.reasoning = GLM-5.4`) | `jev-1.13.0` | — | `GLM-5.3-Flash` | `GLM-5.4` | Marginal cost/step ROI of selective high-intel on `T4` only |

The former `control-author-glm54` overlay (forcing stock DSH off the session model) is retired.

## Verification

- **Core taxonomy, routing, concurrency, and JEV usage (`P-core-52`):** `uv run --group test
  python -m pytest -q tests/test_core_gates.py` (delegating to `tests/orchestrator.test.ts` and
  `tests/jev-scanner.test.ts`) fails if any `LlmGenerateRequest["purpose"]` is misclassified, if
  `categoryModels` fails to route `T3` vs `T4` independently, if peak in-flight cold calls exceed
  `authorConcurrency`, or if `JudgeUsage` from Stage 1A/1B/supersession is omitted from
  `JevScanStats` or `CompactionDiagnosticReceipt`.
- **Plugin session-model default, category opt-in, and receipt ledger (`P-dsh-07`, `P-dsh-10`):**
  `uv run --group test python -m pytest -q tests/test_dsh_plugin_gates.py` (delegating to
  `tests/dsh-plugin-config.test.ts` and `tests/dsh-plugin-engine.test.ts`) fails if omitting
  `models` throws at load or fails to resolve the active session model, if opting into
  `models.reasoning` leaks onto `T3` calls, if a partial model route passes validation, if
  `authorConcurrency` fails to serialize calls, or if `PluginReceipt` omits per-category/per-model
  usage including `T1` JEV usage.
- **Arm overlays and policy parity (`P-dsh-08`):** `uv run --group test python -m pytest -q
  tests/test_dsh_plugin_gates.py -k test_compose_overlay_gates` fails if `treatment-default`
  overrides `models`, if `treatment-t4-glm54` overrides any category other than `reasoning`, or if
  either treatment overlay drifts from the control profile's `0.384 / 0.16 / 128000` policy.
- **Total-cost scorecard parser:** `uv run --group test python -m pytest -q
  tests/test_e2e_scorecard.py` fails if `eval/e2e/dsh/scorecard.py` miscounts consumer tokens,
  per-model compaction tokens, JEV tokens, active/compaction time, session steps, or Harbor
  pass/fail status on synthetic control and treatment trial fixtures.
- **Document spine and contract checks:** `node tools/doc-verify/run.mjs check --all` and
  `python3 tools/rule_quality/run.py --only mutations` fail if any design, module doc, or
  property/verification pairing drifts.

## Review

Owner confirmed the session-model default, `T0`–`T4` task taxonomy, Arm 0 / 1 / 2 decomposition,
total-cost-vs-pass/fail evaluation objective, `authorConcurrency: 1` per trial, trial concurrency
`2`, and the five hard Terminal-Bench 2.1 tasks (`5 × 3 = 15` trials) on 2026-12-09.
