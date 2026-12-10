# Model and harness preferences — standing contract

Current law for how processing tasks map to engines and models across `onto-compact`. See
`design/14-task-taxonomy-and-model-policy.md` for the full decision record.

## Task taxonomy and model-choice policy (`T0`–`T4`)

| Category | Processing kind | Prefix cache required | Exact steps | Default execution | High-intel eligible |
|---|---|---|---|---|---|
| **T0** | Deterministic code | No | Alignment, projection, scope lint, literal/anchor backfill, eviction, serialization, round-trip and hard invariant gates | Local TypeScript (`0` tokens) | No |
| **T1** | Typed judgment | No (`<= 32k` windows) | `JevScanner.scanCards` (Stage 1A/1B), `evaluateInstinctSupersession` | `jev-1.13.0` via TypeSafe (fail-closed) | No (dedicated judge) |
| **T2** | Prefix-reusing full-context synthesis | **Yes** (cost-critical) | Stock `dsh-compaction-basic`; `pass0-hot`, `pass2-hot`, `pass3-hot`, `diag-critique` | **Active session model** | Explicit opt-in only (forfeits warm KV cache) |
| **T3** | Prefix-free compact summarization | No | `pass2-episode`, `pass2-categories` | **Active session model** | Optional opt-in |
| **T4** | Prefix-free compact structural reasoning | No | `pass0-cold`, `pass2-instinct`, `pass2-consolidate`, `pass2-recover` | **Active session model** | **Yes (primary eligible tier)** |

## Standing roles

| Role | Model | Rationale |
|---|---|---|
| Live E2E consumer (session model) | `magpie-lan` / `zcode/GLM-5.3-Flash` | Production consumer route under test; every omitted `T2`/`T3`/`T4` compaction tier follows this model |
| Opt-in `T4` high-intel reasoning (`models.reasoning`) | `magpie-lan` / `zcode/GLM-5.4` | Explicit user opt-in on prefix-free compact reasoning only, never silent and never forced onto `T2` |
| `T1` typed judgment | `jev-1.13.0` via TypeSafe | Typed predicates (`choose`/`verify`/`rate`), fail-closed with zero silent heuristic fallback |
| L2 behavioral grading consumer | `grok/grok-4.6` first, `cursor/grok-4.6` when unavailable; fallback chain `gemini-4-hydrogen` then `zcode/GLM-5.3-Flash` | High-volume non-lenient consumer so deletion deltas are not understated |
| Dispatched implementation work | `zcode/GLM-5.4` | High-intelligence implementation route |

## Rules

1. **Session-model default.** Every LLM compaction category (`T2`, `T3`, `T4`) defaults to the
   active session model. Cross-model routing requires explicit configuration so users knowingly
   accept any uncached prefill or higher-tier token cost.
2. **One deterministic algorithm per setup.** Silent fallback between `T0`/`T1`/LLM or across
   model tiers is disallowed; `jev.mode: typesafe` fails closed on missing key or runtime error.
3. **Pin exact provider/model pairs, never `auto/` aliases.** Reproducibility requires a fixed
   route; the gemini pair (`auto/gemini-4-neon`/`auto/gemini-4-hydrogen`) is an explicit opt-in
   alternative only.
4. **Output caps.** Live E2E consumer sessions keep the model's native output limit (`128,000`);
   compaction authoring calls carry `65,536` (`AUTHORING_MAX_OUTPUT_TOKENS`) and truncation risk
   is metered to read zero.
5. **Rate-limit hygiene.** Endpoint is magpie (`http://127.0.0.1:3425` local, LAN gateway from
   desktop). Probe before spend, park on HTTP 429 without retry loops, and keep `authorConcurrency`
   bounded (`1` on ZCode overlays) to avoid burst `1302` limits.

## Harness preference

- L2 behavioral harness (`eval/l2/`) for deterministic checkpoint-consumption grading, zero
  LLM-as-judge — see `docs/eval-tiers.md`.
- Live E2E bench (`eval/e2e/dsh/`) for total-cost (tokens per model, active/compaction time,
  session steps) vs Pass/Fail comparison on the four curated Terminal-Bench 2.1 tasks.
