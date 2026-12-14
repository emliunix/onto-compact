# onto-compact — Global Engineering Principles

Universally applicable engineering laws governing every module, design, and evaluation
in `onto-compact`. Technology-specific contracts live in `docs/tech-inventory.md`;
project commitments and falsifiers live in `constitution.md`.

## 1. Separation of Authority, Extraction, and Verification

- **Authority is structural, never self-declared.** Trust strata
  (`user/message` > empirical tool output > assistant inference) flow strictly from
  immutable session provenance, never from an LLM-emitted label.
- **No unchecked single-stage authority.** Generative proposals are independently
  audited by calibrated judgment (`JEV`) and bounded by deterministic invariants
  (provenance, literal verification, shrink, token cap).
- **One concern per module.** When a module grows into multiple independent concerns
  (signaled by code size or module docs repeatedly crossing the 16 KB `doc-verify`
  review threshold), decompose the module along acyclic DAG boundaries rather than
  appending to a monolith.

## 2. Right Tool for the Computational Problem

Match every subproblem to the weakest, most deterministic paradigm that solves it
completely (detailed in `docs/tech-inventory.md`):

1. **Analytical / Deterministic** owns invariants, alignment, provenance, exact/normalized
   literal checks, and hard budget clamps.
2. **Data Mining & Search Engine IR** owns `O(N)` candidate blocking, monotonic recency,
   cost-aware caching (Landlord), and redundancy-penalized selection (MMR).
3. **Calibrated Judgment (`JEV`)** owns bounded semantic predicates (`verify` / `choose` /
   `rate`) over explicit, self-contained witness-in-state.
4. **Generative LLMs** own open-world structured synthesis with explicit context
   sufficiency and prefix-cache discipline. Name the LLM output transport using
   `docs/tech-inventory.md` §4; a typed record constructed after parsing or tool
   validation does not itself name that transport.
5. **Statistical Methods** own threshold calibration, telemetry distributions, and
   separating variance from systematic drift across evaluations.

Never use a generative LLM for a deterministic check or pairwise scoring, and never use
JEV for string/number verification that analytical code decides exactly.

## 3. Cache-Lifecycle and Cost Discipline

- **Respect the KV prefix cache.** Never mutate a hot main-session prefix mid-burst.
  When the main session's KV cache is warm, reuse it only for high-signal, bounded
  structured steering (`T2`); when the cache is cold, never pay uncached full-session
  prefill.
- **Single unified strategy over dual-world maintenance.** Prefer one core compaction
  pipeline modulated by explicit, schema-validated knobs over parallel monolithic
  `hot` vs `cold` codepaths that drift apart.
- **Total-cost honesty.** Measure Steps-to-PASS, active wall time, consumer tokens
  (uncached + cache read + output), compaction LLM tokens, and JEV tokens together;
  never claim a compaction win on checkpoint size alone.

## 4. Evidence, Canon, and Falsification

- **Verify against artifacts, not summaries.** Every bug diagnosis and performance claim
  cites raw session logs, diagnostic receipts, or test outputs.
- **Fail loud on misconfiguration and silent drops.** Emit non-secret startup config
  snapshots and structured drop/gate telemetry on receipts so defects surface on the
  first run.
- **Current law in canon, history in designs and worklogs.** `docs/modules/` states
  current invariants; frozen `design/NN-*.md` keeps rationale; `worklog/` keeps dated
  evidence. Tests encode module and invariant intention in path and name.
- **Falsifiers over aspirational claims.** Every design names concrete red/green tests
  and end-to-end metrics that can disprove it.
