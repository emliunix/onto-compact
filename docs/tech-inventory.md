# onto-compact — Technology Inventory & Usage Playbook

Operational playbook for the five computational paradigms used across `onto-compact`.
Global laws live in `docs/principles.md`.

## 1. Analytical / Deterministic Methods

- **Owns:** Non-forgeable provenance (`scope: "user"` vs `user/message` anchors),
  surface-to-journal `seq` alignment, normalized literal provenance lint, hard budget
  clamps, shrink and `INV-01..06` pre-commit gates, schema validation, and deterministic
  state merges.
- **Required contract:** Pure functions over typed records and immutable event logs;
  zero network calls; deterministic tie-breaking using monotonic `seq` clocks (never
  coarse `turn` counters that stall at `1` in single-prompt autonomous runs).
- **Use when:** A property is structurally decidable (authority source, token budget,
  literal presence within half-ULP precision, artifact extension/tier checks, acyclic
  dependency rules).
- **Never use when:** The decision requires open-world semantic equivalence across
  paraphrased subjects, normative conflict interpretation, or narrative synthesis.
- **Known failure modes:** Overly brittle surface regexes (e.g., rejecting `objdump`
  bare hex, `:line` path suffixes, or valid half-ULP rounding) and incomplete evidence
  universes (forgetting `priorCheckpointText`). Mitigate with canonical normalization
  and structured drop telemetry on receipts.

## 2. Data Mining & Search Engine / IR Algorithms

- **Owns:** `O(N)` inverted posting-list candidate blocking (over hex literals, paths,
  symbols, and tokens), cost-aware tiered caching (Landlord / GreedyDual-Size utility
  density `Salience * ReDerivCost / Tokens`), Maximal Marginal Relevance (MMR)
  redundancy-penalized eviction, monotonic event-sequence recency decay, and
  TrustRank-style seeded authority propagation.
- **Required contract:** Fast deterministic indexing over bounded active sets (`<= 100`
  facts/instincts or `<= 500` cards) producing bounded candidate sets (e.g., `<= 24`
  pairs) for downstream semantic adjudication.
- **Use when:** Reducing `O(N^2)` pairwise semantic checks to `O(N * d)` candidate
  pairs, selecting a diverse high-utility subset under a hard token budget, or ranking
  by freshness + distinctiveness.
- **Never use when:** Lexical overlap alone must decide semantic supersession vs.
  contradiction vs. orthogonal sibling facts — hand the blocked pairs to JEV.
- **Known failure modes:** Flat recency clocks collapsing tie-breakers to oldest-first,
  or cost-blind demotion converting high-re-derivation binary constants into useless
  pointers.

## 3. Calibrated Judgment (`JEV` / `T1`)

- **Owns:** Bounded semantic classification and independent auditing: Stage 1A/1B card
  triage, `technicalAnchor` detection, prior-instinct supersession, episode
  `closureVerification`, cross-compaction `instinctConsolidation`, bipartite user-spec
  conflict detection, blocked Working-Fact belief revision (`supersedes`,
  `redundant_duplicate`, `contradicts`, `independent`), and `extraNotes` carry pruning.
- **Required contract (Witness-in-State):**
  1. Every question MUST be answerable solely from the explicit `state` payload passed
     in that batch (include verbatim card evidence, participating facts, or verified
     user specs — never ask JEV to judge an ungrounded summary alone).
  2. Respect `stateTokenBudget` (`<= 24,000` tokens per chunk); chunk multi-item checks
     instead of crushing per-card context below readability.
  3. Apply explicit calibrated confidence/probability gates (`>= 0.70` / `>= 0.75`);
     never compare raw probabilities across separate JEV windows for global ranking.
  4. Return zero-call fast paths on empty inputs and fail closed (never silent mock
     fallback) in live evaluation.
- **Use when:** A bounded set of typed predicates (`verify`, `choose`, `rate`) requires
  calibrated semantic judgment over explicit evidence.
- **Never use when:** Exact/normalized string or numeric checking suffices, or when the
  required output is open-ended prose or new structured records.

## 4. Generative LLMs (`T2 / T3 / T4`) & Prefix Caching

- **Owns:** Open-world structured output that cannot be enumerated as a fixed predicate
  set: warm-prefix compaction steering knobs (`T2-Steer`), incremental episode summaries
  (`T3`), scoped operational instincts (`T4`), Track 3 Working Facts (`T3`), open-world
  `Extra Notes` overflow, and optional category-lane content.
- **Required contract:**
  1. **Context sufficiency:** Provide the exact evidence needed for accurate structured
     output (prior active summaries/facts, full tool outputs for priority/technical-anchor
     cards rather than starved 180-token slices).
  2. **Prefix-cache discipline:**
     - `T2` (warm main-session prefix): reuse the hot KV cache strictly for compact,
       bounded structured steering (`CompactionKnobs`, ~150–400 output tokens) — never
       for fragile 4,000-token monolithic checkpoint dumps, and never on cold wakes.
     - `T3` / `T4` (prefix-free compact context): focused per-episode and per-chunk
       authoring routed to cost-appropriate models under bounded `authorConcurrency`.
  3. **Serialized structured text parsing + downstream audit:** Current warm `T2-Steer`
     and downstream `T3`/`T4` authoring use serialized structured text parsed into
     records, not schema-guarded tool output. Every LLM JSON response is parsed
     defensively, checked by analytical provenance/literal lint, and audited by JEV.
- **Serialized structured text:** the model emits JSON, S-expressions, or another
  machine-parsable representation in assistant text; code parses it afterward and may
  construct a typed record. Prompt instructions and post-parse validation do not change
  the transport's name.
- **Schema-guarded tool output:** the model invokes a dedicated output tool, and the tool
  or transport checks the invocation arguments against a schema. This is a different
  mechanism from JSON-looking assistant text.
- **Unqualified `typed output` is ambiguous:** do not use it as a transport or mechanism
  in current canon. `Typed record` may describe the value constructed after parsing or
  tool validation, not the model's transport. JEV typed predicates (§3) are a separate
  protocol and are not reclassified by this vocabulary.
- **Use when:** Synthesizing new structured claims, summaries, rules, or steering
  priorities from open-ended session context.
- **Never use when:** Enforcing hard security/authority boundaries (`scope: "user"`),
  checking verbatim literal existence, or doing brute-force pairwise deduplication.

## 5. Statistical & Empirical Measurement Methods

- **Owns:** Calibration of JEV thresholds (`technicalAnchorProb`, conflict/supersession
  cutoffs), drop-reason histograms from structured receipt telemetry, exponential
  recency-decay parameterization, and multi-task evaluation analysis separating agent
  strategy variance from compaction-induced rework (`eval/e2e/dsh/scorecard.py`).
- **Required contract:** Grounded in recorded artifacts (`session.v4.jsonl.zstd`,
  `onto-compact-receipts.jsonl`, `scorecard.json`) with apples-to-apples controls
  (`arm0-control` and prior commit baselines) and zero silent metric omission.
- **Use when:** Tuning thresholds, auditing whether a filter has false positives vs.
  true catches, or deciding whether a change improved Steps-to-PASS and total cost.
- **Never use when:** Replacing a deterministic invariant with a soft heuristic, or
  guessing drop causes without logging structured rejection telemetry first.
