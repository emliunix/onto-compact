# core — model

> The concepts the package rests on and the state it carries.

`core` models a compacted DSH session as a two-track checkpoint built by a four-stage cache-lifecycle-aware pipeline. It carries no state between calls: an orchestrator holds only policy, LLM clients, clock and JEV scanner; everything flows through `compact(span, options)`.

## Projection (`ProjectedSpan`, `StepCard`)

A recorded DSH v4 log projects into one `StepCard` per `(turn, step)`: `seqRange`, user/inbox excerpts, assistant text (reasoning stripped), tool calls and PTC sub-calls with full arguments and outputs. Prior `<compacted-summary>` / `compact-checkpoint` `user/message` carriers update `priorCheckpointText` (latest wins) and `shadowedRouteTokenCount`, but are excluded from StepCard `userExcerpts`/`seqs`. Serialization appends a `[rules: …]` hint whenever the bounded preview hid a line matching `CONSTRAINT_CUE_RE`; `cardTokenEstimate` prices it.

## Two-track checkpoint ontology

- **Episodes** (`EpisodeRecord`): `id`, `title`, `status ∈ {open, closed}`, summary, verbatim anchors, lossless `seqRanges`, `lastUpdatedTurn`. Pass 0 drives transitions; closed episodes decay to stubs — long ones keep one line, a small one (`isSmallClosedEpisode`) up to four, its stub being the checkpoint's only resident of that decision.
  - **Anchors are keyword-optimized addressing**: the exact string a reader would type into a history keyword search — task ids, deep file/worktree paths, host names, distinctive literals — never a bare seq number. Wherever capped, strict parents sort behind their deeper children.
- **Instincts** (`InstinctRecord`): `trigger → reflex → why`, `scope ∈ {session, repo/env, user}`, `anchorSeq` (or `provisional`), `lastConfirmedTurn`, `category`, plus the lifecycle fields: `appliesWhile` (≤ 140 chars; the premise the rule depends on — path, version, owner gate, host, runtime state; absent means unscoped), `recheckWhen` (≤ 120 chars), `exactRefs` (up to three verbatim literals from the anchored card, verified against its payload), and the audit metadata `narrowedCount`, `evidenceSeqs`.
- **Pinned constraints** (`PinnedConstraint`): verbatim JEV-flagged hard constraints (`p ≥ 0.85`), immutable across Pass 2 / Pass 3. `scope ∈ {global, episode}`: owner / privacy / safety vocabulary keeps a pin `global`; approval cards and subagent briefs are `episode`-scoped, render only while open, and demote to out-of-band audit when closed or expired.
- **Superseded audit** (`SupersededInstinctAudit`): retired instincts kept (bounded) in the out-of-band manifest only, so retirement stays traceable by `seq`.
- **Working Facts & Experience Pointers** (`WorkingFactRecord`, `design/17`, opt-in via `policy.workingFacts`): Track 3 declarative semantic memory over the shared Entity/Handle layer. Each record binds `subject`, `kind ∈ {value, pointer}`, `claim`, optional `location`, `epistemicStatus ∈ {verified, measured, derived, falsified, hypothesis}`, optional `verifyHandle`, `sourceSeq`, and graph edges (`producedByEpisode`, `activeForEpisodes[]`, `supersededBy?`). Survives `producedByEpisode` closing while any consumer remains open, auto-retires to out-of-band `archivedWorkingFacts` when all consumers close, re-materializes as a compact `pointer` if a consumer reopens, and demotes file-backed `value` nodes to `pointer` under trim pressure (`yieldRank 25`) before instinct boilerplate (`30`) and low-salience Track 3 eviction (`35`).

## Unified salience ranking & JEV conditioning (`design/16`)

- **Tiered KG salience ranking:** growing tracks (Pins, Working Facts, Handles/Anchors, Instincts) rank by structural liveness/scope (`global`/`open` > `closed`/expired) → open-episode centrality → sole-carrier uniqueness → re-derivation/impact tier → confirmation/recency. Pin scoping runs **before** capacity eviction under `maxTotalPinTokens`; raw cross-window/cross-compaction JEV probabilities never act as a global priority sort key (Rule J1).
- **Witness-in-state & Cold Pass-2 visibility:** every JEV prompt carries its deciding witness in `state` (Rule J2: technical preview hints parallel to `[rules: ...]` + Stage-1A technical-card override, anchored card excerpts for consolidation grounding, confidence-gated supersession, chunked closure verification); Cold Pass 2 feeds `existing.summary` for incremental open-episode updates and lifts fixed `180`-token non-error tool output caps to dynamic per-card budget shares; projection scans through `max(shadowedSeqs)` so inverted `start > end` ranges never load a stale `priorManifest`.

## Evaluation vocabulary (corpus, stimulus, fixture)

- **Corpus** — the measuring instrument (probes, `submit_decision` schema, locks under `eval/l2/corpus/`); `tests/test_spine_integrity.py` fails when a checkpoint body appears there.
- **Stimulus** — the measured artifact: a checkpoint body, full or ablated, mounted as the frozen prefix; lives under `worklog/evidence/`, never in the corpus.
- **Fixture** — a stimulus pinned into a locked harness setup; treating ablated checkpoints as corpus inverts the measurement.

## Serialization (content-only text, out-of-band `schemaVersion: 2` manifest)

The Markdown body is the only place prose lives and the only thing the reader sees. An instinct line is `- ID [scope; seq N]: When T -> R (Why: W) (Applies while: …) (Re-check when: …; premise dead → rule inert) (refs: a | b)` — the release clause carries its consequence inline, rendered sugar that parses back losslessly, and labeled parentheticals strip with balanced-paren checks so prose parentheses round-trip. Long digests collapse to 12-char prefixes at ingress; `~/x` expands to the evidenced home prefix in anchors and instinct text, never in verbatim pins; a bare UUID prefix expands to the evidenced full UUID when unambiguous and not independently evidenced, and anchor lists dedupe longest-form-wins.

The round-trip metadata (ids, scope, anchors, turns, pin scoping, superseded audit) is not in the text: it leaves as the out-of-band artifact — a `plugin:onto-compact/manifest` journal record live, the sibling `<checkpoint>.manifest.json` in the bench. Episode `title`/`seqRanges` live only in the header line. Parsing prefers the artifact, then a legacy embedded block, then wraps manifest-less text as one legacy episode; it never throws. Hex of 40+ chars collapses to 12; shorter hex stays. Opt-in `extraNotes` and `jevProbes` default off (capped notes, closure check, technical-anchor flag, JEV consolidation).

## Budget allocation (`serializeCheckpoint` trim order)

`maxCheckpointTokens` prices reader-facing content only; the manifest is out-of-band. The allocation is data — `CATEGORY_BUDGET_TABLE` carries each category's ceiling at the content-only cap, evidence grade, residency and design/03 yield position, and `resolveCategoryBudget(overrides, cap)` merges caller overrides — and so is the ladder: `TRIM_HIERARCHY` names each row, the categories it spends and its yield position. Resident rows keep the measured order: closed-episode narrative decays to stubs, lifecycle boilerplate compresses then eliminates in full before any core, open narrative and verbose pins follow, severity-ranked eviction removes whole instincts, core truncation last; audit metadata has no trim step because it is out-of-band, and cores, headers and pin directives are the last residents.

Experiment lanes render under their own heading after the episode section and carry their own trim rows; a flag-off lane is neither trimmed, rendered, parsed, nor carried into the manifest. `policy.enforceCategoryCeilings` (off by default) fires a row whose category exceeds its ceiling; `policy.measureCategorySpend` attaches the per-category spend, the unlabeled remainder as `structural`.

## Category ontologies (design/04 lanes, out-of-band)

Five session-level ontologies ride the manifest, each folded forward from the prior compaction so supersession and resolution accumulate:

- **Intent frame** (`IntentFrame`): the current intent plus a bounded lineage (≤ 8) of superseded versions; every `superseded-by` edge carries the seq of the restatement that created it, and a stale restatement never displaces a newer intent.
- **Scar tuples** (`ScarTuple`): `approach → whyDead`, a failure class, and both carrying costs (tuple bytes vs promoted-instinct bytes). Admitted on ONE occurrence — no recurrence gate, the defining structural difference from instincts — and deduped by approach keeping the earliest death.
- **Open loops** (`OpenLoop`): the `awaiting → blocked → answered/expired` state machine with counterparty typing; a resolution must postdate its open, expiry is never invented, and a resolved loop leaves the budget. Residents render ordered by counterparty class, then age.
- **Env facts** (`EnvFact`): `subject → value` with observed-at seqs and a verification handle (the re-check command). A changed value creates a conflict edge; only conflict-bearing facts render, each with its handle.
- **Lexicon** (`LexiconEntry`): `term → referent` plus its coining seq; a handle-riding term already carried by an anchor or instinct takes no budget.

The dead-end form is undecided by design/07 and parameterized as `policy.deadEndForm`: `scar-section` renders its own lane, `instinct-lane` promotes scars as cheap second-lane instinct lines without lifecycle boilerplate, `relaxed-recurrence` promotes them as full instinct lines; all three render the same harvested tuples, so the experiment needs no fourth arm.

## Instinct lifecycle (`mergeAndEnforceInstinctCap`)

The prior active set reconciles with the new one in this order:

1. **Supersession** (JEV 3-way, premise-aware): `still_valid` keeps the record; `narrowed` refines core/premise in place, increments `narrowedCount`, archives the old anchor in `evidenceSeqs`, and clears incoherent prior `appliesWhile`/`recheckWhen`; `superseded` retires it to audit.
2. **Resurrection guard**: a candidate anchored on a retired rule's own card — or on older evidence with a near-identical trigger — is dropped and counted; a genuine replacement from the newer card passes.
3. **Consolidation**: collision-free across compactions (`allocateNonCollidingInstinctId` keeps `INST-C<chunk>-<nn>` on C1, allocates fresh IDs on C2+; `isDuplicateOf` merges on situation/lexical equivalence, never blind ID collision). `extractScopeKeys` lifts host/path/task/episode keys (conflicts never merge; shared keys merge at 0.30 with incompatible-action veto). `mergeInstinctPair` protects non-provisional `user` rules from `session` overwrite, inherits coherent `loser` premises only, and unions evidence/refs.
4. **Capacity** (`maxInstincts`, `maxEpisodes`): `instinctSeverityScore` evicts provisional first, protecting `user` tier above `session` (closed-only demoted unless durable/`user`). `mergeEpisodes` deduplicates overlapping episodes, enforces `maxEpisodes` (default 8), keeps technical constants/anchors on closure, reopens unresolved tail-error/mid-session mass closures, and drops stale closed-episode dependencies.

**Literal preservation**: distinctive literals — multi-segment paths, dashed UUIDs, env-var names, `*.local` hosts, `file:` URIs — survive end-to-end. A backstop attaches session-recurring literals standing verbatim in an instinct's own evidence cards to its `exactRefs` (`literalsAugmented`), and the episode backstop unions recurring cross-card deep paths and task-branch tokens into shallow anchors; merges copy the loser's missing literals into the winner's refs, a literal's sole carrier scores up at eviction, and a literal still lost is salvaged into the anchors covering its seq (`literalsSalvaged`).

## Deterministic applicability (`evaluateInstinctApplicability`)

A coarse pre-filter: for each premise identifier kind (path, version, host, task, env) the situation mentions, the premise must contain a matching value; unmentioned kinds are unconstrained; a premise with no identifiers always applies.

## Pipeline (`OntoCompactOrchestrator.compact`)

- **Zero-card fast-path** — when `span.cards.length === 0` and `span.priorCheckpointText` is present, `compact()` carries forward `priorManifest` directly (0 LLM / 0 JEV calls, `usedFallback: false`, `assertShrinkInvariant` enforced).
- **Pass 0** — ontology: Hot uses the wire-identical live prefix on the session model; Cold uses a turn outline on the cheap model.
- **Pass 1** — two-stage batched JEV (`1A` coarse gate, `1B` episode routing + four instinct predicates), with instinct-overrides-noise precedence, optional `failClosed` strict mode (throws on missing backend or any JEV error), and provider-reported `JudgeUsage` accumulation into `JevScanStats.usage` and `jevCalibration.usage`. Window packing prices JSON inflation; a failing window degrades only its cards unless `failClosed` (`windowFailures1A`/`1B` + first cause); zero successes on a non-empty scan report `usedFallback`, and a zero-card scan does not. Category predicates register additively and reach the `1B` wire only while their lane flag is on — one question per card, one packing slot, one `categoryPredicates` key; a prefix shadowing a resident question or a duplicate id throws.
- **Pass 2** — Hot: one prefix-reusing synthesis whose spotlight lists every flagged seq, highest-value first; aborts after `hotPass2TimeoutMs`; a cap-truncated response is salvaged deterministically — closed elements kept, brackets re-balanced, nothing invented. Cold, including that fallback: episode summaries (`T3`: `pass2-episode`) + per-chunk instinct distillation (`T4`: `pass2-instinct`), optional consolidation (`T4`: `pass2-consolidate`) inside `hotFallbackWorkBudgetMs`, a severity-ranked cap, one bounded recovery pass (`T4`: `pass2-recover`) for uncovered high-value cards, and optional category authoring (`T3`: `pass2-categories`). Every LLM call maps exhaustively via `classifyLlmPurpose` to `T2` (prefix-reusing), `T3` (compact summarization), or `T4` (compact structural reasoning), resolves its `{ provider, model }` from `policy.categoryModels` (defaulting omitted tiers to the session/cold route), and respects `authorConcurrency` via an abort-safe semaphore across cold calls.

  Authoring is calibrated to what survives in the output budget: self-sufficient cores with the disambiguating condition folded inline, `appliesWhile` / `recheckWhen` one short clause apiece, scope in the core as an addressable token (path, host, `#channel`/`#task`, `dm:@`/`task:@`, `/dev` node, `.service` unit; a universal rule declares `scope:everywhere`), and closed episodes as one-line decision pointers. Every error fallback records its cause in `hotPass2Detail`.
- **Pass 2 categories** — when any lane flag is on, one bounded extra call on the cold model authors category records over the deterministic evidence pool; the parse checks every load-bearing field against the cited card and drops failures into the receipt, the fold merges into the prior ontology, and lane content renders through the WS-C0 plumbing inside each lane's ceiling. Verification-only: the prompt never names the audit vocabulary, and at default policy no call is made and no receipt field appears.
- **Continuity guard** — closure is model-authored; scan fallback or window loss + all episodes closed + zero surviving next steps forces tail-reaching episodes back open.
- **Pin scoping / dependencies / next steps** — pins are scoped after episodes merge; an open episode referencing a path inside a sibling's ephemeral worktree root yields a cross-episode dependency; next steps bound to closed episodes drop.
- **Pass 3** — optional additive hot delta only when Hot Pass 2 fell back, Pass 2 work is inside `hotFallbackWorkBudgetMs`, and TTL headroom remains.
- **Ingress lint** — before serialization every surviving instinct line passes two deterministic extraction-only lints, stated as claims in P-core-32 / P-core-50 / P-core-51. The INV-03 scope lint repairs scopeless lines ONLY by extraction (`scope:everywhere` folds in from authored universality prose or a schema declaration), never inventing a scope; residuals reach the receipt. The evidence-fidelity lint runs first: a mis-cited anchor re-anchors ONLY onto evidence items carrying a verbatim core literal — extraction, never a guess — and an unsupported causal `why` clause is replaced ONLY by a verbatim extraction or dropped outright. Both lints treat evidence outside the span as unverifiable lineage and never mutate it.
- **Receipt** — `CompactionDiagnosticReceipt` with the `instinctLifecycle` block (consolidation, supersession, evictions, premise/ref and card coverage, pin scoping, recovery, salvage, scope lint, literal augmentation).

## Output budget and truncation telemetry

A truncation-caused failure is pure experiment waste. Every Pass 0 / Pass 2 authoring call uses the full 64k output cap (`AUTHORING_MAX_OUTPUT_TOKENS`), the replay floor is 64k, and `hotPass2TimeoutMs` scales with it; only the additive Pass 3 delta keeps its 800-token cap. Every authoring response is metered into `funnel.llmOutputTelemetry`; `finish_reason=length` or output ≥ 85% of the cap counts `truncationRiskCount`. The L2 probe runner mirrors this.

## Cache lifecycle

`selectCompactionPlan` maps idle time and token pressure to `hot-burst`, `pre-ttl-idle`, `cold-wake`, or `context-overflow`, choosing Hot (prefix reuse) or Cold (cheap summarizer). The default pair is `zcode/GLM-5.4` + `zcode/GLM-5.3-Flash`; the gemini pair is an opt-in override. `buildHotPrefixRequest` refuses any pruned node (`HotPrefixIntegrityError`) and mirrors `requestHeader.config`; the receipt flags `wirePrefixDriftAlert` when a predicted-warm call reads below 80% cache.
