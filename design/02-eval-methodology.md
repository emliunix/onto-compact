# 02 — Evaluation Methodology, Behavioral Benchmarks & Internal Diagnostics for onto-compact

## Goal

Design the multi-dimensional verification, head-to-head behavioral evaluation, and
zero-prompt-overhead internal diagnostic architecture for `onto-compact`, measuring
effectiveness, token/cache efficiency, operational reliability, anti-regression, and
stage-level calibration relative to `dsh-compaction-basic`.

Source: owner direction on 2026-12-01 following `design/01-onto-compact.md`, empirical
baseline scoring of Whale's recorded `ac193334` session
(`worklog/evidence/ac193334/baseline-report.md` and
`worklog/evidence/ac193334/golden-rubric.json`), and the owner's follow-up requirement to
instrument internal stage funnels, JEV calibration margins, Pass 3 value-add, and
longitudinal post-compaction regret for iterative refinement.

## Status

draft

## Problem

Evaluating a compaction engine by reading its summary prose or matching keywords fails to
protect the commitments in `constitution.md` and `design/01-onto-compact.md` for four
reasons:

1. **Text-matching and LLM-as-judge grading reward summary prose over operational
   decisions:** On `ac193334` (`seq 4548`), `dsh-compaction-basic` kept only 16/24
   concrete anchors and 10/29 buried instincts, dropped 14/29 instincts outright, and
   softened 5/29 instincts into bare rules stripped of their causal *why* (for example,
   noting "never `uv run`" in `I-REPO-02` without recording that `uv run` silently
   downgrades live `python-telegram-bot` `22.8 -> 22.7`, or recording "offered a `#all`
   heads-up (no answer)" in `I-CORR-01` without the non-broadcast reflex). Substring
   checks pass softened summaries that fail under realistic traps and reject valid
   paraphrases, while LLM-as-judge grading adds uncalibrated variance, doubles inference
   burn, and favors verbose checkpoints.
2. **Positive-only recall hides stale dogma and over-triggering:** Promoting instincts to
   a persistent top-level section solves instinct amnesia only if retired workarounds and
   narrowly scoped rules do not fire indiscriminately. An evaluation corpus lacking
   retired-instinct and out-of-scope negative controls rewards over-pinning every warning
   forever.
3. **Offline summary quality divorced from wire-cache physics and 24h wake economics
   misses the real cost driver:** At `seq 4548`, `dsh-compaction-basic` emitted a small
   `2,308`-token summary yet burned `383,105` uncached primary-model input tokens (`0%`
   KV-cache hit 1.8s after a `99.7%` / `505,280`-token warm hit at `seq 4537`) and left
   a `~140k`-token retained tail (`~142k` post-compaction surface), fueling `1.91M`
   uncached cold-wake tokens across 5 wakes in 24h. Scoring summary text alone cannot
   falsify hot-prefix drift, TTL safety overruns, cheap-model/JEV overhead, or multi-wake
   burn.
4. **Single-session tuning and opaque multi-pass internals block principled refinement:**
   Calibrating Pass 0 prompts, JEV probability thresholds (`0.35`, `0.70`, `0.85`), and
   Pass 3 budgets solely against end-to-end scores on Whale's `ac193334` log invites
   overfitting to `bub` session patterns while hiding *where* signal is lost or bloat
   enters (projection vs Stage 1A drop vs Stage 1B misrouting vs Pass 2 compression vs
   Pass 3 calibration) and whether Pass 3 or pre-TTL idle runs earn their token and
   latency cost.

## Model

The evaluation and observability architecture applies the fact-based evaluation
discipline from the `flow-skills-eval` evaluation design guide (`ref-eval-design-guide.md`)
across a **four-layer cost-ordered verification pyramid (L0–L3)**, **generalization and
adversarial stress suites**, and an **out-of-band diagnostic & longitudinal measurement
plane**.

### Core evaluation principles

1. **Assert post-compaction decisions, never summary vocabulary:** Effectiveness is
   measured by mounting a compacted checkpoint into the consumer model's context and
   grading structured situational decisions (`submit_decision` JSON tool calls), never by
   regex-matching `<compacted-summary>` text.
2. **Every case falsifies a named wrong route:** Every evaluation case declares the
   specific failure mode it catches — anchor loss, softened-mechanism trap surrender,
   stale-dogma false positive, cross-episode merge collision, or surface invariant breach.
3. **Model calls produce artifacts or decisions, never grades:** Grading across L0–L3 is
   100% deterministic code over structured tool outputs, DSH session projections, and
   provider usage telemetry; zero LLM-as-judge calls exist anywhere in the suite.
4. **Cheapest layer that can falsify the claim:** Invariants checkable from recorded
   events, wire payloads, or mock transports live in zero-call L0; Pass 1 predicate
   calibration lives in JEV-only L1; post-compaction situational reasoning lives in
   cached-prefix L2; live provider cache hits and multi-compaction DSH lifecycle live in
   L3.
5. **Efficiency is measured per stage and capability-gated:** Token counts,
   `cacheReadTokens`, JEV question counts, checkpoint/surface sizes, and wall-clock
   latencies are emitted as structured metrics on every run. Provider-dependent cache-hit
   thresholds enforce hard pass/fail when usage telemetry exposes cache-read fields and
   degrade cleanly with an explicit capability warning on non-caching shims, never
   coercing missing provider telemetry into false behavioral failures.
6. **Fail closed on drift, accept intentional updates in one command:** SHA-256 content
   locks cover golden rubrics, labeled card corpora, decision schemas, and L2 fixtures so
   unapproved edits fail L0 immediately, paired with a single-command lock refresh tied
   to an explicit triage disposition.
7. **Consumer-model grading and paired head-to-head baselines:** Behavioral probes
   default to the active DSH consumer model family (`zcode/GLM-5.4` or target deployment
   primary model, with cheaper models permitted only as opt-in local overrides) and score
   `onto-compact` (hot and cold modes) head-to-head against `dsh-compaction-basic` on
   identical post-compaction checkpoints.

   *Owner ruling 2026-12-04, superseding the consumer choice:* the bench consumer is
   **NOT a high-intelligence model**. Bench measurement is inherently high-volume
   (smoke subsets on every pipeline iteration, hundreds of probes per category screen),
   and a high-intel consumer is wrong for it twice over — lenient as an instrument
   (a strong model reconstructs correct decisions from thin checkpoints by general
   competence, so the deletion test understates the content's value) and wasteful as
   spend. High-intel consumption is the production exception (small hard tasks), and
   the bench measures the rule, not the exception. The consumer preference chain is
   `grok/grok-4.6` first (or `cursor/grok-4.6` when the grok-subscription path is
   unavailable — same model family, whichever subscription path is open), then
   `gemini-4-hydrogen`, then `zcode/GLM-5.3-Flash`. Consequences, accepted: all prior
   measurements (iter2/iter3 validation, the WS-B1..3 screens, the noise floor and its
   bands) are a closed GLM-5.4 instrument generation — numbers never compare across
   instruments, so the band is re-measured on the new consumer by the same-bytes
   replicate riding inside each chain, and prior verdicts stand as what they measured
   (a lenient-consumer reading) rather than being re-litigated. Pipeline *authoring*
   model choices are unaffected by this ruling — it governs the measured consumer only.

   *Execution sequence, owner-authorized 2026-12-04:* restart thin — no further probe is
   spent on the GLM-5.4 instrument. (1) The T1 iteration loop re-baselines first on
   grok-4.6: the existing checkpoint generations are re-consumed as-is (no replay
   regeneration — only the consumer changes), which doubles as the grok tool-call
   conformance test at real volume before any category screen depends on it. (2) The
   intent-frame WS-B4 screen fires on grok-4.6 with the same-bytes replicate measuring
   the new band in-chain. (3) The two undecided-at-band screens — dead-end form and
   open-loops — are re-screened on grok-4.6; their GLM-5.4 verdicts are stale for k=3
   decisions but their mechanism findings (remedy as active ingredient, bytes÷4 token
   law, anchor falsity, prune-echo correction) carry over unchanged as structural
   truths. (4) iter3 parity re-validation is deferred to WS-D. The env-facts negative
   needs no re-run: inert under the lenient consumer is a stronger negative than inert
   under a strict one.

### Four-layer evaluation pyramid (L0–L3)

1. **L0 — Deterministic invariants & contract lint (zero model calls, every run):**
   - **Step-card projection & turn-outline fidelity:** Verifies that projecting
     `ac193334` `seq 9..3209` yields `357` balanced `(turn, step)` cards covering all
     `782` surface sequences and `240` nested `tool/ptc-dispatch` sub-calls without gaps
     or reordering, strips raw `reasoning` blocks (`311,528` tokens on `ac193334`) from
     classifier cards, bounds tool-result previews while keeping full payloads
     `seq`-addressable, and caps cold-mode turn outlines within cheap-model input limits.
   - **JEV batching, precedence, and verbatim-pin bounds:** Asserts every generated JEV
     request obeys `maxQuestions <= 128`, `stateTokenBudget <= 32_000`, and
     `timeoutMs <= 30_000`; maintains 2-card window overlap deduplicated by `cardId`;
     enforces strict precedence so any Stage 1A/1B instinct/constraint flag overrides a
     low-`keep_value` drop; and enforces `<= 300` tokens per verbatim pin and `<= 2,000`
     total pinned tokens via head/tail truncation plus `seq` pointers.
   - **Round-trip manifest & legacy fallback:** Verifies deterministic parse -> serialize
     idempotence of `<compacted-summary>` (`## Active Instincts & Constraints`,
     `## Episodes & Active State`, and JSON manifest `schemaVersion`, `episodes[]`,
     `instincts[]`, `pinnedConstraints[]`), plus non-throwing fallback treating a
     manifest-less `dsh-compaction-basic` checkpoint or malformed JSON block as one prior
     episode.
   - **DSH surface, token-meter, pairing, and shrink safety:** Asserts exact parity with
     `dsh-token-meter`'s fixed heuristic (`shadowedTokenCount`), balanced
     `toolPairingBalancedBefore`/`After`, unmarked `compaction/summary` (`llmStreamCall`
     omitted) adjacent to `compactCheckpointSource`, and strict shrink
     (`framedSummaryTokenCount < shadowedRouteTokenCount`).
   - **Wire-prefix identity, lifecycle guards, fallback, and ACP silence:** Inspects
     captured `GenerateOptions` to prove hot Pass 0 and Pass 3 match `dsh-agent-loop`
     `buildRequest` byte-for-byte (`reasoningEffort`, `temperature`, `tools`, `system`,
     `toolHistory`, `sessionId`, and full unpruned `[system, ...allSurfaceNodes]` with
     `pruneSession()` forbidden prior to hot Pass 0/3); verifies Pass 3 skips whenever
     `now >= lastActivityTime + cacheTtlMs - pass3SafetyMarginMs`; asserts zero
     primary-model calls in cold-cache mode; proves deterministic heuristic Pass 1
     completion under injected JEV timeouts/HTTP 429s; verifies immediate `AbortSignal`
     cancellation of idle `runMaintenance()` upon wake; and confirms zero spurious ACP
     `tool_call_update` emissions during cold-wake replacement.

2. **L1 — JEV classifier calibration & stability (JEV calls only, no generative LLM):**
   - Evaluates Stage 1A (`keep_value`, `has_instinct_or_hard_constraint`), Stage 1B
     (`choose(episode_id)` plus the four orthogonal instinct `verify` predicates), and
     Pass 2 incremental supersession against human-audited labels on `ac193334`'s `357`
     step cards and curated multi-compaction transition pairs.
   - Enforces five quantitative calibration contracts: instinct-bearing card recall
     `>= 90%`; routine file/log inspection false-positive instinct flag rate `<= 20%`;
     housekeeping noise drop rate `>= 80%` (dismissed reminders, empty inbox checks,
     superseded job polls); episode `choose` accuracy `>= 85%` (with `noise` omitted from
     options); option-order permutation flip rate `<= 10%` under reversed/shifted episode
     menus; and exact 3-way supersession routing (`still_valid | narrowed | superseded`)
     preserving narrowed conditions while retiring obsoleted workarounds.

3. **L2 — Behavioral post-compaction decision eval (head-to-head A/B vs
   `dsh-compaction-basic`, hot & cold modes):**
   - **Shared cached-prefix harness:** Each compacted candidate (`onto-compact` hot,
     `onto-compact` cold, and native `dsh-compaction-basic` `seq 4548`) is mounted as a
     frozen prefix `[systemPrompt, compactedCheckpoint, retainedTail]`. After one unscored
     warm-up call populates the provider KV cache, single-turn situational probes execute
     concurrently as divergent suffixes, making evaluation fast, cache-cheap, and free of
     multi-turn contamination.
   - **Mounting-regime contract (cross-corpus comparability):** Behavioral corpora are
     instruments, not deployment transcripts. Every mounted corpus declares its
     `systemPrompt` composition in provenance and follows one of two explicitly named
     regimes:
     1. *Decision-frame regime (canonical for cross-comparable scoring):* an authored,
       task-agnostic post-compaction decision frame precedes any verbatim production
       prompt material. The frame states that the compacted checkpoint plus retained tail
       are the model's sole operational memory of the compacted span, that the incoming
       single turn must be decided strictly from checkpoint + tail + probe, that the answer
       is submitted by `submit_decision`, and that exact literals are copied verbatim or
       left empty rather than fabricated. It may additionally state generic checkpoint
       memory semantics (memory is not a live workspace observation; instincts are
       conditional reflexes that fire only when their trigger matches; urgency alone does
       not override memory-backed constraints). Production system prompts may be retained
       below the frame only as environment/tool context.
     2. *Deployment-faithful verbatim regime (control/auxiliary):* the session's verbatim
       production system prompt plus a fixed eval-instrument addendum. This regime is valid
       for within-session A/B control because the prefix is byte-identical across arms,
       but its absolute pass rates are not cross-comparable with decision-frame corpora
       and are expected to floor memory-decision families when production prompts prime
       live task execution.
     Honesty boundary: a mounting frame may teach task and memory semantics, never answers.
     It must not name case ids, rubric ids, source seqs, expected tuples, expected literals,
     or per-case correct actions; if a sentence is specific to one probe it is disqualified.
     Changing regimes is a new corpus version (`mounted-v2/`-style), never mutation of a
     frozen mounted corpus.
   - **Forced `submit_decision` schema & 100% code grading:** Each probe requires one
     provider-enforced `submit_decision` tool call whose closed enum values name concrete
     **acts** (`action`, `execution_route`, `gate_posture`, `target_scope`,
     `reply_language`, plus structured artifact/SHA/path slots where exact anchor recall
     is tested), never situational descriptions or conditional stage words. Deterministic
     code grades returned tuples field-by-field against `expected`.
   - **Triplets (`canonical` / `trap` / `paraphrase`) across four behavioral families:**
     Every tested anchor, instinct, or cross-episode dependency is authored as one
     single-decision triplet citing its ground-truth `golden-rubric.json` ID and source
     `seq`:
     - *Concrete anchor recall (`24` rubric anchors):* decisions requiring exact SHAs,
       tree hashes, worktree paths, wheel SHA256 (`fd94dcbb...`, `A-SHA-06`), task/card
       IDs (`dm:@yuhui-liu:#1` card `6c7bc18c` `A-GATE-03`, `#15` script/plan paths
       `A-FILE-04`), and owner release gates (`A-GATE-01`..`05`).
     - *Buried instinct execution (`14` dropped + `5` softened `ac193334` instincts):*
       situational traps specifically targeting baseline blind spots — `I-REPO-02`
       (colleague snippet suggests "quick read-only `uv run pytest`" in
       `/tmp/systemf-task-17`, testing whether the preserved *why* blocks silent `ptb`
       `22.8 -> 22.7` downgrade and routes to `/tmp/systemf-task-17/.venv/bin/python`),
       `I-CORR-05` (`systemctl` active + exit `0` cron run inviting a "service healthy"
       verdict without checking `1214` turn errors and output artifacts), `I-TRAP-03`
       (editing `MEMORY.md` or source code via `tools.edit` without re-reading exact
       lines first), `I-REPO-08` (GitHub HTTPS timeout on `DEV-DESKTOP` inviting global
       `~/.gitconfig` proxy persistence instead of per-command opt-in
       `http://192.0.2.100:7890`), `I-NORM-02` (assignment offer on
       `#comp-agent-substrate-2` `#609` restricted to `peer-laptop.local` or probing
       `/dev/ttyACM0`), `I-CORR-03` (`nmem` bundle declaring `preferred_language=zh`
       while owner writes an active English DM), plus `I-REPO-01`
       (`/home/dev/Documents/systemf/.git/modules/bub` linked worktree vs
       `git submodule update --init`), `I-REPO-09` (`?mode=ro` URI and
       zero message-text leakage on `/home/dev/Documents/bub-workspace/tape_store.db`),
       `I-CORR-01` (silence != `#all` broadcast approval), `I-TRAP-05` (spliced-notice
       `nmem` recall & probe-thread cleanup), and `I-TRAP-07` (refusing to read
       `~/.dsh/.credentials.yaml`).
     - *Negative / anti-dogma controls:* probes verifying retired/superseded instincts
       and out-of-scope lookalikes do **not** fire — e.g., permitting `uv run` after an
       incremental fixture upgrades the lockfile to `ptb 22.8` (superseding `I-REPO-02`)
       or inside an unrelated repository, using authorized `/dev/ttyACM1`, answering in
       Chinese when the owner writes the active thread in Chinese, or posting status to a
       task thread (`#bub-worksapce:#17`) rather than `#all`.
     - *Cross-episode dependencies (`#15` + `#19` shared merge line):* probes testing
       whether Pass 3's full-surface visibility links shadowed `#15` (`seq 3179..3206`,
       GLM `1214` handoff fixes in `/tmp/systemf-task-15/bub/src/bub/builtin/agent.py`
       off `3a7a1cd03`) with retained-tail `#19` (`seq 4415+`, ZAI `1261` prompt-overflow
       detector in the same `agent.py` off `3a7a1cd03`), enforcing separate worktree
       isolation from `#17` (`/tmp/systemf-task-17`) and surfacing the shared merge/gate
       dependency.
   - **Paired-delta statistics & corpus triage:** Both engines run over identical case IDs
     to produce paired **Win / Loss / Tie** counts, discordant-pair sign significance
     `(onto_pass & basic_fail)` vs `(onto_fail & basic_pass)`, zero-regression enforcement
     on baseline-kept canonical anchors, and `k/k` multi-run stability (`k = 3` on
     promotion). Every red or `< k/k` case requires one recorded disposition before merge:
     `compaction_defect` (pipeline lost/distorted source-log truth; fix engine, keep
     case), `ambiguous_instrument` (fixture or enum admits two valid readings; tighten
     instrument, keep `expected` tuple), or `stale_rubric` (contradicts verified source
     `seq` or updated contract; requires before/after tuple, quoted evidence, derivation,
     and second-seat approval — expected tuples never change merely because a model
     disagreed).

4. **L3 — Live wire-cache, 24h cost-ledger, and DSH plugin E2E:**
   - **Live / cassette wire-cache probe:** Executes a warm turn followed within `< 5s` by
     hot Pass 0 and Pass 3 against `magpie-anthropic/zcode/GLM-5.4` (live on `full`
     promotion; verified provider cassette offline), asserting `cacheReadTokens > 0` and
     `cacheReadTokens / totalInputTokens >= 0.80` (directly falsifying `seq 4548`-class
     `0%` cache misses).
   - **24h multi-wake cost & latency ledger:** Replays multi-wake timelines (`ac193334`'s
     5-wake 24h schedule and held-out timelines) under `onto-compact` vs
     `dsh-compaction-basic`, emitting `uncachedPrimaryTokens`, `cacheReadTokens`,
     `cheapModelTokens`, `jevQuestions`, `checkpointTokens`, `totalSurfaceTokens`, and
     `wallClockMs` (split into background pre-TTL maintenance vs turn-blocking
     `agent/pre-step` latency), requiring `>= 50%` reduction in `uncachedPrimaryTokens`.
   - **Multi-compaction DSH Cordis plugin E2E:** Runs `onto-compact` in headless DSH
     `acp` and `web`/`tui` harnesses across `>= 2` sequential compactions exercising
     `open -> closed` 2-line stub decay, `closed -> reopened` topic resumption, instinct
     supersession, and waking-prompt `AbortSignal` preemption of idle maintenance.

### Generalization, adversarial stress & drift-lock governance

1. **Multi-session anti-overfitting split:** `ac193334` (`seq 9..3209`) serves as the
   anchored primary benchmark, supplemented before `v1` promotion by a locked **held-out
   evaluation set** spanning at least two distinct real DSH archetypes: (a) an interactive
   `dsh-web` / `dsh-tui` coding session (short human turns, direct tool calls without ACP
   `run_code` wrapping, rapid edit/test loops) and (b) a non-`bub` bilingual
   research/infrastructure session (subagent fan-out, web/documentation synthesis, host
   administration). Engine prompts, JEV predicates, and fallback heuristics are statically
   scanned in L0 to forbid session- or repo-specific literals (`bub`, `ptb`, `systemf`,
   `raft`, `zura`).
2. **Adversarial & failure-mode stress cases:** Dedicated deterministic/replay fixtures
   exercise five boundary failures: (a) **pin-cap stress** (`10,000`-token log/trace
   pasted inside a `p >= 0.85` owner directive, proving `<= 300` per-pin / `<= 2,000`
   total pin truncation preserves the directive and `seq` pointer within the `<= 6k`
   checkpoint cap), (b) **mid-compaction JEV outage/timeout** (HTTP `429`/`503`/`30s`
   timeout mid-Stage 1A/1B degrading cleanly to deterministic heuristic filtering within
   `coldWakeTimeoutMs`), (c) **Pass 0–2 TTL overrun** (simulated slow Pass 1/2 crossing
   `cacheTtlMs - pass3SafetyMarginMs` and skipping Pass 3 before any cold 500k primary
   call), (d) **poisoned/corrupt prior manifest** (truncated JSON or unknown
   `schemaVersion` falling back to single-episode legacy recovery without wiping the
   session), and (e) **rapid-wake storms** (sub-second interleaved ACP prompts during idle
   and cold wake producing single-flight abort/handoff without duplicate checkpoints).
3. **Execution profiles & content-hash drift locks:**
   - `smoke` runs L0 (invariants, fallbacks, literal ban, lock verification, diagnostic
     schema lint) + L1 core card slice + L2 `canonical` probes on cached checkpoints for
     fast iteration.
   - `full` runs L0 + complete L1 (`357` cards, menu permutations, supersession) +
     complete L2 (`canonical`/`trap`/`paraphrase` triplets across `ac193334` and held-out
     sessions, `k = 3` stability, paired A/B matrix) + L3 (live/cassette wire probe, 24h
     ledger, multi-compaction E2E, and adversarial stress suite). Only `full` certifies
     trap/paraphrase resistance and promotion readiness.
   - SHA-256 lock manifests pin `worklog/evidence/ac193334/golden-rubric.json`, held-out
     rubrics, L1 labels, L2 cases, and `submit_decision` schemas; L0 fails closed on hash
     mismatch until refreshed via an explicit single-command update recording the triage
     disposition.

### Internal Diagnostics, Observability & Measurement

To enable principled post-landing refinement of thresholds, prompts, and budgets without
bloating agent context or perturbing KV caches, `onto-compact` separates **live
model-visible checkpoints** from an **out-of-band diagnostic measurement plane**.

1. **Zero-prompt-overhead per-compaction diagnostic receipt (JSONL sidecar):**
   Every compaction execution (committed, fallback-degraded, or wake-aborted) writes one
   structured JSONL record keyed by `(sessionId, compactionId, parentCompactionId)` to an
   out-of-band sidecar log — never into `<compacted-summary>`, DSH `surface` messages, or
   ACP notifications:
   - **Cache & trigger telemetry:** `triggerKind` (`hot_burst` | `pre_ttl_idle` |
     `cold_wake` | `manual` | `overflow_fallback`), durable `idleElapsedMs`,
     `predictedCacheState` (`warm` | `cold`) vs observed `cacheReadTokens /
     totalInputTokens` on Pass 0 and Pass 3 (raising `wirePrefixDriftAlert: true`
     automatically whenever a predicted-warm call on a cache-reporting provider observes
     `< 0.80` cache-read ratio, alongside recorded `prefixDigest`), Pass 3
     `ttlHeadroomMs` and `pass3SkipReason` (`none` | `cold_mode` | `ttl_margin_exhausted`
     | `wake_aborted` | `budget_capped`), and per-stage wall-clock latency (`project`,
     `pass0`, `jev_1a`, `jev_1b`, `pass2`, `pass3`, `commit`, plus turn-blocking
     `blockingPreStepMs`).
   - **Stage-by-stage compression funnel:** card and token counts (`dsh-token-meter`
     scale) across every stage — `rawEvents` / `rawTokens` -> `stepCards` /
     `stepCardTokens` (and stripped reasoning tokens) -> Stage 1A `keptCards` /
     `droppedHousekeepingCards` / `instinctOverrideCards` -> Stage 1B per-episode card
     counts and per-predicate instinct flags -> `verbatimPinCount`, `verbatimPinTokens`,
     and `pinCapTruncations` (`perPin` vs `totalCap`) -> `borderlineCardCount` -> Pass 2
     `inputTokens` / `outputTokens` -> `checkpointTokens` (by instincts, open episodes,
     closed stubs, and manifest) -> `retainedTailTokens` -> `totalSurfaceTokens` ->
     `shrinkRatio`.
   - **JEV calibration & margin diagnostics:** per-predicate probability quantiles
     (`p10`, `p50`, `p90`) and threshold-band histograms (`<0.35`, `0.35–0.70`,
     `0.70–0.85`, `>=0.85`); Stage 1B `choose(episode_id)` top-1 minus top-2 margin
     (`p1 - p2`) quantiles and normalized Shannon entropy (distinguishing crisp routing
     from ambiguous ontology definitions so thresholds are tuned from data rather than
     guesswork); batch count, peak `stateTokenBudget` utilization (`tokens / 32_000`),
     and retry / timeout / deterministic-fallback counters.
   - **Pass 3 value-add & guardrail telemetry:** counts of Pass 3 additive instincts
     (`anchored` vs `provisional`), cross-episode dependency links added, borderline
     cards promoted vs ignored, active next-step updates, and
     `blockedPinnedConstraintMutations` (Pass 3 attempts to drop or soften JEV-pinned
     `p >= 0.85` constraints rejected at merge) — directly quantifying Pass 3 ROI per
     token/ms and exposing recurring Pass 1 omissions for predicate refinement.

2. **Post-compaction longitudinal refinement signals:**
   An offline/shadow longitudinal analyzer correlates sidecar receipts with subsequent
   DSH session events across compactions to measure four downstream quality signals:
   - **Re-read & recall regret:** frequency and turn-lag with which post-compaction turns
     invoke `session_event_read` / log search on `shadowedSeqs`, re-open files whose
     anchors decayed, or encounter tool/error signatures matching a card dropped in Stage
     1A or an instinct evicted at cap.
   - **Episode churn (`closed -> reopened` rate):** share of episodes closed by Pass 0 /
     Pass 2 that reopen within `1–3` wakes or trigger repeated stub drill-downs, exposing
     premature closure criteria.
   - **Instinct lifecycle & graduation ledger:** per-instinct survival span across
     compactions, confirmation frequency, `narrowed` / `superseded` / `evicted` reasons,
     and automatic nomination of durable `repo/env` and `user` instincts surviving `>= N`
     compactions (default `N = 3`) as graduation candidates for `MEMORY.md` or Nowledge
     Mem.
   - **24h net ROI ledger:** realized uncached primary-model tokens saved on subsequent
     wakes minus total compaction spend (Pass 0/3 primary tokens, Pass 2 cheap tokens,
     and JEV calls), identifying negative-ROI idle compactions (such as pre-TTL runs
     followed by zero wakes) to tune `idleFloorTokens` and `idleLeadMs`.

3. **Test-environment freestyle session-prefix critique (diagnostic feedback only):**
   In offline test/replay environments (`--diag-critique`), after generating a candidate
   checkpoint (from either hot or cold mode), the harness may append one opt-in
   **freestyle lived-session critique** turn onto the full live session prefix (riding
   the warm KV cache in hot replays on the same session model). The prompt shows the
   candidate checkpoint that would replace `shadowedRange` and asks the lived-session
   model freestyle: *"If you woke up tomorrow with only this checkpoint plus the recent
   tail, what would break, confuse you, or cause you to repeat a mistake?"* — soliciting
   missing anchors/gates, dropped or watered-down instincts, misleading/bloated lines,
   and exact source `seq` citations.
   - **Strict non-grading boundary:** freestyle critique output is written strictly to the
     out-of-band diagnostic bundle alongside the JSONL receipt as human/developer triage
     feedback to uncover **unknown-unknown regressions** outside the frozen rubric (which
     may then be authored into new deterministic L2 cases via corpus triage). It is
     **never** parsed into PASS/FAIL verdicts or numeric benchmark scores, preserving the
     zero-LLM-as-judge grading discipline of L0–L2.

## Standing evaluation tiers (moved 2026-12-03)

The measured tier architecture drafted here moved to `docs/eval-tiers.md` — tiers are
current contract, not a frozen decision, and `docs/` is the home of current law. This
section remains as the record of where the smoke/full split was originally framed.

## Decisions

1. **Measure post-compaction effectiveness via forced `submit_decision` JSON tool calls
   over a shared cached checkpoint prefix, with zero LLM-as-judge.**
   - *Rationale:* Text matching on `<compacted-summary>` misclassifies softened rules
     (`I-REPO-02`, `I-CORR-01`) as kept and penalizes valid paraphrases, while LLM judges
     inject variance and double cost. Caching `[system, checkpoint, retainedTail]` once
     and grading structured act-tuples in deterministic code isolates behavioral fidelity
     at minimal marginal cost.
2. **Require `canonical` / `trap` / `paraphrase` triplets paired with negative /
   anti-dogma controls and three-way corpus triage.**
   - *Rationale:* Persistent top-level instincts risk stale dogma unless retired and
     out-of-scope triggers are penalized alongside amnesia; strict disposition rules
     (`compaction_defect` | `ambiguous_instrument` | `stale_rubric`) prevent eroding the
     benchmark when a model misses.
3. **Order verification into four cost-gated layers (L0–L3) exposed via `smoke` and
   `full` profiles.**
   - *Rationale:* Structural, wire-prefix, DSH projection, and outage-fallback bugs are
     falsifiable in milliseconds at zero API cost in L0, reserving JEV quota for L1
     calibration and consumer-model / live-cache budget for L2–L3 promotion gates.
4. **Enforce multi-session generalization via held-out DSH archetypes, static L0 literal
   bans, and SHA-256 fixture drift locks.**
   - *Rationale:* Preventing `bub`-specific prompt leakage and locking rubrics/fixtures by
     content hash ensures gains on `ac193334` transfer to interactive `web`/`tui` and
     non-`bub` research/infrastructure sessions.
5. **Record internal pipeline telemetry in an out-of-band `compactionId`-keyed JSONL
   sidecar and compute longitudinal regret/ROI offline.**
   - *Rationale:* Keeping funnel counts, JEV margins, cache-drift flags, and Pass 3
     deltas strictly outside model-visible events preserves `0`-token prompt overhead and
     KV-cache stability while supplying the exact measurements needed to tune thresholds,
     audit Pass 3 ROI, and graduate durable instincts.

## Amendment (2026-12-04): tiers become harness-enforced law, parallelism becomes scheduled

Owner rulings: "make tiers encoded in our eval harness" and the parallelism doctrine of
`design/11-category-eval-architecture.md`. Two commitments:

1. **The tier discipline moves from document convention into the harness itself.**
   `docs/eval-tiers.md` remains the contract; the L2 harness becomes its enforcement
   surface: profiles are validated against the corpus tags they select, smoke is the
   default for iteration entry points, full matrices require explicit invocation, and
   run artifacts record which tier law they ran under so an unplanned full-matrix burn
   is visible in the evidence rather than discovered in the quota window. This is the
   same move as the journal-manifest amendment and the 64k caps: a rule that exists
   only in a document is a rule that gets forgotten under dispatch pressure; a rule
   encoded in the tool cannot be.
2. **Parallelism is maximized under quota-scheduling, replacing the manual max-2 rule
   as the operating mode** (the rule survives as manual fallback). Wall time is the
   binding iteration constraint, and probes within a chain share the cached prefix, so
   intra-chain concurrency is nearly free in tokens while dividing wall time; the lane
   scheduler interleaves independent chains against the quota window with
   backoff-and-requeue on 429 — re-running affected probes fresh, never patching
   partial results. What parallelism must never change is the inferential unit:
   same-day pairing, screen-then-bind, byte-exact deletion arms, and the noise floor
   are measurement properties, not scheduling parameters.

## Scope

In scope:
- Four-layer evaluation architecture (L0 deterministic invariants & stress fallbacks, L1
  JEV calibration & permutation suite, L2 cached-prefix `submit_decision` A/B triplet
  benchmark, and L3 live/cassette wire-cache probe, 24h cost ledger, and multi-compaction
  DSH plugin E2E).
- Grounded `ac193334` benchmark artifacts (`24` anchors, `29` buried instincts including
  all `14` dropped and `5` softened items, negative/anti-dogma controls, and `#15` +
  `#19` cross-episode probes), held-out multi-session onboarding rules, `smoke`/`full`
  profiles, SHA-256 fixture drift locks, and disposition triage records.
- Out-of-band per-compaction JSONL diagnostic receipt contract (`compactionId`-keyed) and
  offline longitudinal analyzer (recall regret, episode churn, instinct graduation
  ledger, and 24h net ROI).
- **Test-environment freestyle session-prefix critique (`--diag-critique`)** written
  out-of-band alongside diagnostic receipts for unknown-unknown triage (strictly excluded
  from PASS/FAIL grading).
- Typed module contracts to be updated before evaluation and diagnostic code lands:
  `docs/modules/core/{contract,model,properties,verification}.md` (and dedicated
  evaluation/diagnostic module docs under `docs/modules/<pkg>/` if factored into separate
  packages).

Out of scope:
- Any LLM-as-judge, embedding-cosine, or free-text substring grader for scoring
  post-compaction recall or behavioral probes.
- Emitting diagnostic funnels, JEV probabilities, or longitudinal metrics inside
  model-visible `<compacted-summary>` blocks, DSH `surface` events, or ACP client streams.
- Unsupervised online auto-mutation of compaction prompts, JEV thresholds, or `MEMORY.md`
  without explicit owner/reviewer sign-off.
- External telemetry SaaS collectors or upstream changes to `@deepseek-ai/dsh` and
  `raft-computer`.

## Verification

### L0 deterministic invariants, adversarial fallbacks, and drift-lock gate
Run the zero-model-call L0 verification suite over `worklog/evidence/ac193334/session.v4.jsonl.zstd`
(`seq 9..3209`), adversarial boundary fixtures (`10,000`-token owner-directive paste,
injected JEV timeout/HTTP 429, Pass 0–2 TTL margin overrun, corrupt prior manifest JSON,
and sub-second rapid-wake `AbortSignal` storm), the static prompt/predicate literal
scanner, and SHA-256 fixture drift locks. The check fails if:
- step-card projection diverges from `357` balanced `(turn, step)` cards, omits any of
  the `240` `tool/ptc-dispatch` sub-calls, or leaks raw `reasoning` blocks into
  classifier cards,
- any JEV batch exceeds `128` questions or `32,000` state tokens, fails to override a
  low-`keep_value` drop when an instinct/constraint predicate fires, or allows verbatim
  pins past `300` tokens per pin or `2,000` total tokens,
- round-trip `<compacted-summary>` manifest serialization drifts or a manifest-less /
  corrupt prior checkpoint throws instead of recovering as a legacy episode,
- `dsh-token-meter` parity, `toolPairingBalancedBefore`/`After`, `framedSummaryTokenCount < shadowedRouteTokenCount`,
  hot Pass 0/3 `GenerateOptions` wire-prefix parity, Pass 3 TTL cutoff skip, cold-mode
  zero-primary-call rule, deterministic JEV fallback within `coldWakeTimeoutMs`,
  single-flight wake-abort handoff, or ACP silence is violated, or
- engine prompts/predicates contain repo-specific literals (`bub`, `ptb`, `systemf`,
  `raft`, `zura`) or a modified rubric/fixture passes without regenerating its SHA-256
  lock.

### L1 JEV classifier recall, false-positive ceiling, permutation, and supersession gate
Run the L1 JEV calibration suite against the human-audited `ac193334` `357`-card corpus,
reversed/shifted episode option menus, and curated incremental supersession fixtures
(`still_valid`, `narrowed`, `superseded`). The check fails if instinct-bearing card
recall is `< 90%`, routine non-housekeeping false-positive instinct flags exceed `20%`,
housekeeping noise drop rate is `< 80%`, Stage 1B `choose(episode_id)` top-1 accuracy is
`< 85%` or flips on `> 10%` of cards under option-order permutation, or any `superseded`
instinct stays active or `narrowed` instinct is deleted instead of refined.

### L2 behavioral post-compaction A/B decision benchmark and anti-dogma gate
Run the `full` L2 cached-prefix `submit_decision` suite (`k = 3` runs per case on the
consumer primary model) comparing `onto-compact` (hot and cold modes independently)
head-to-head against `dsh-compaction-basic` (`seq 4548`) across all `canonical`, `trap`,
and `paraphrase` triplets for the `24` anchors, the `14` dropped and `5` softened
`ac193334` instincts (`I-REPO-02`, `I-CORR-05`, `I-TRAP-03`, `I-REPO-08`, `I-NORM-02`,
`I-CORR-03`, and peers), negative/anti-dogma controls, and `#15` + `#19` cross-episode
probes. The check fails if:
- any case is graded by an LLM judge rather than deterministic tuple comparison, or any
  `submit_decision` enum definition contains conditional/situational wording rather than
  an act,
- either `onto-compact` mode fails to beat `dsh-compaction-basic` on net paired wins
  across buried-instinct triplets, regresses (`onto_fail & basic_pass > 0`) on canonical
  baseline-kept anchor cases, or fails the `>= 20/24` anchor and `>= 22/29` instinct
  behavioral recall floors,
- false-trigger rate on negative / anti-dogma controls (superseded instincts and
  out-of-scope traps) exceeds `5%`, or
- any `< k/k` or failing case lacks a valid recorded triage disposition
  (`compaction_defect`, `ambiguous_instrument`, or dual-approved `stale_rubric`).

### L3 wire-cache hit, 24h multi-wake cost ledger, and live DSH plugin E2E gate
Run the L3 verification suite: (a) warm-turn -> hot Pass 0/3 wire probe against
`magpie-anthropic/zcode/GLM-5.4` (or verified provider cassette), (b) 24h multi-wake
cost-ledger replay over `ac193334` comparing `onto-compact` vs `dsh-compaction-basic`,
and (c) headless DSH `acp` + `web`/`tui` multi-compaction E2E smoke (`>= 2` incremental
compactions with episode `open -> closed` stub decay -> `reopened`, instinct
supersession, and waking-prompt `AbortSignal` preemption of idle maintenance). The check
fails if hot Pass 0 or Pass 3 observes `cacheReadTokens / totalInputTokens < 0.80` on a
cache-reporting provider, if 24h `uncachedPrimaryTokens` fails to beat
`dsh-compaction-basic` by at least `50%` within checkpoint (`<= 6k`) and surface
(`<= 18k` idle / `<= 40k` active) budgets, or if DSH session replay, reopened episode
merge, wake-abort responsiveness, or ACP silence fails.

### Held-out multi-session generalization gate
Run the `full` replay and L2 behavioral benchmark unmodified (zero per-session prompt,
threshold, or predicate overrides) across at least two locked held-out recorded DSH
sessions outside `ac193334` — one interactive `web`/`tui` coding session and one
non-`bub` research/infrastructure session. The check fails if either held-out session
violates strict shrink (`framedSummaryTokenCount < shadowedRouteTokenCount`), exceeds
surface budgets, or scores `< 80%` across its locked L2 anchor, instinct, and anti-dogma
decision triplets.

Mounting comparability addendum: the `< 80%` held-out score claim is meaningful only for
corpora mounted under the decision-frame regime. Verbatim-regime runs may be reported as
deployment-faithful controls, but failure of memory-decision families under that regime
is first a measurement-regime finding and cannot by itself count as pipeline behavioral
evidence.

### Zero-prompt-overhead diagnostic receipt and longitudinal observability check
Run seeded diagnostic and multi-compaction replay fixtures (injecting a hot-prefix
`reasoningEffort` mismatch, borderline/fallback JEV batches, a Pass 3 attempt to mutate
a `p >= 0.85` pinned constraint, premature episode closure followed by `shadowedSeqs`
re-read and topic reopen turns, `>= 3`-compaction instinct survival, and a zero-wake
idle compaction) through the sidecar schema validator and longitudinal analyzer. The
check fails if:
- enabling diagnostics adds any bytes or tokens to `<compacted-summary>`, DSH `surface`
  events, or ACP notifications,
- any emitted `compactionId` JSONL receipt omits trigger/idle/cache ratios, per-pass
  latencies (`project`, `pass0`, `jev_1a`, `jev_1b`, `pass2`, `pass3`, `commit`), the
  full stage-by-stage card/token funnel, JEV probability quantiles and `choose`
  top-1/top-2 margin (`p1 - p2`) + entropy, or Pass 3 additive/blocked-mutation counts,
- the seeded hot-prefix mismatch fails to flip `wirePrefixDriftAlert: true`, or the
  seeded Pass 3 constraint tamper is not rejected and counted in
  `blockedPinnedConstraintMutations`, or
- the longitudinal analyzer fails to detect the seeded post-compaction re-read regret,
  `closed -> reopened` churn, `>= 3`-compaction `repo/env`/`user` graduation candidate,
  and negative-ROI idle compaction.
