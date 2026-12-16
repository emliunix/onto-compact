# 01 — onto-compact: JEV-Backed Two-Track Compaction Plugin for DSH

## Goal

Design `onto-compact`, a TypeScript/Node DeepSeek Harness (DSH) compaction plugin and
offline replay benchmark that keeps long-running agent contexts lean across multi-day
sessions without losing buried session instincts, while preserving hot prompt caches
and cutting uncached primary-model token burn across cache-expiry boundaries.

Source: owner direction on 2026-12-01 following analysis of DEV-DESKTOP Raft/DSH
session `ac193334` (6 days, 716k peak context, 1.91M cold-wake uncached tokens across
5 wakes in 24h) and empirical baseline scoring of DSH's native compaction at `seq 4548`
(`shadowedRange: 9..3209`, 357 step cards, 100% cache miss on the 383k summary call,
~140k retained tail, and only 10/29 buried session instincts kept vs 14/29 dropped).

## Status

reviewed

## Problem

Inspecting DSH `0.2.3-alpha.2` and Whale's recorded `ac193334` log exposes five concrete
defects in single-shot `dsh-compaction-basic`:

1. **Ratio scaling on 1M context windows:** default `thresholdRatio: 0.8` waits until
   ~800k tokens, and `retainRatio: 0.16` keeps ~140k tokens verbatim after compaction.
2. **Broken hot-cache reuse during compaction:** at `seq 4537`, Whale hit 99.7% cache
   (`505,280` cache read); 1.8 seconds later (`seq 4548`), `dsh-compaction-basic`'s
   summarization call hit **0% cache** (`383,105` uncached input). Three DSH mechanics
   caused the miss: `summarizeWithLlm` omitted `reasoningEffort: 'high'`,
   `compactPressure` ran `toolResultPruner.pruneSession()` *before* summarizing (which
   already caused a 100% cache miss at `seq 3892`), and `buildSummarizationInput` sent
   only an interior cut `[system, ...shadowedSeqs]` rather than aligning with tail
   `cache_control` breakpoints.
3. **Cache-lifecycle blindness:** `dsh-compaction-basic` triggers only on in-turn
   pressure or overflow. It never compacts pre-TTL while cache is warm (ZCode cache
   stays ~99.7% warm at 51m and expires by 180m), nor routes cold-wake compaction to a
   cheap model when cache hit is already 0%.
4. **Cross-topic "summary soup":** monolithic chronological summarization blends
   unrelated tasks (`#17`, `#15`, `#19`), dismissed reminders, and 311k tokens of old
   reasoning into one lossy narrative, dropping concrete anchors (16/24 kept on
   `ac193334`).
5. **Instinct amnesia:** tacit operational judgment — user corrections, runtime/PTC
   traps, conditional tradeoffs, and collaboration norms — is buried in early turns and
   heavily lost in plain compaction (only 10/29 instincts kept, 5 softened without their
   *why*, and 14/29 completely dropped on `ac193334`).

Raft's `WakeRecycle` addresses cross-session rotation for other runtimes, but `"dsh"`
is absent from hardcoded `WAKE_RECYCLE_ENABLED_RUNTIMES` in `raft-computer` 1.25.19.
Even once Raft adds `dsh`, interactive `dsh-web`/`dsh-tui` sessions and long active
agent runs still need a cache-aware, instinct-preserving compaction engine.

## Model

`onto-compact` is a standalone DSH `CompactionEngine` (replacing `dsh-compaction-basic`)
that models compacted history as **two orthogonal tracks** built by a **four-stage,
two-pass-JEV, cache-lifecycle-aware pipeline**.

### Two-track checkpoint ontology & round-trip serialization

1. **Episodic track (`Episodes` — task-scoped, decayable):**
   - Each episode holds `id`, `status` (`open` | `closed`), structured summary, concrete
     artifact anchors (SHAs, paths, task IDs, commands), and lossless source `seq`
     ranges.
   - Episode state transitions: an episode becomes `closed` when Pass 0 / Pass 2 marks
     its task resolved or inactive with no pending gate; on subsequent compactions,
     `closed` episodes decay to 2-line stubs with `seq` pointers for drill-down via
     session search / `session_event_read`. If a later turn resumes a closed topic,
     Pass 0 transitions it `closed -> reopened` (`open`) and merges new turns.
2. **Instinct track (`Instincts` — session-wide, cross-cutting, promoted):**
   - Promoted out of individual episodes into a dedicated top-level section so tacit
     judgment survives after the episode that taught it closes.
   - Each instinct has an executable shape: `id`, `trigger`, `reflex`, `why` (1-clause
     scar/mechanism), `scope` (`session` | `repo/env` | `user`), `anchorSeq` (or
     `provisional: true` if unanchored from Pass 3), and `lastConfirmedTurn`.
   - **Capacity & hygiene:** capped at `maxInstincts` (default `25`). New instincts are
     deduplicated/merged by trigger similarity. When over cap, eviction removes
     `provisional` entries first, then oldest unconfirmed `session`-scoped entries,
     retaining `user` and `repo/env` instincts longest (which are graduation candidates
     for `MEMORY.md` / Nowledge Mem).
3. **Single-sourced round-trip checkpoint format:**
   - Every committed replacement `user/message` carries `<compacted-summary>` with two
     human- and model-readable sections (`## Active Instincts & Constraints`,
     `## Episodes & Active State`) where each item carries inline structured metadata
     (`id`, `status`, `scope`, `seq` anchors) plus a **slim metadata-only** machine
     manifest (IDs, `status`, `scope`, `anchorSeq`, `seqRanges`, `lastConfirmedTurn` —
     **never duplicating narrative prose or full instinct text** so the `<= 10k` token
     budget (amended from `<= 6k` by `design/26-checkpoint-macro-frame-and-10k-budget.md`)
     is spent entirely on unique content).
   - On subsequent compactions, `onto-compact` parses the structured Markdown + slim
     manifest deterministically; if a session starts from a legacy
     `dsh-compaction-basic` checkpoint without a manifest, it falls back cleanly to
     treating the legacy summary as one prior episode.

### PTC-aware step-card projection (JEV input unit)

Raw DSH logs contain thousands of fine-grained events (`ac193334` `seq 9..3209` has 782
surface nodes and 240 nested `tool/ptc-dispatch` sub-calls, with 311k tokens in old
assistant reasoning). Before Pass 1, the compactable span is projected into balanced
**step cards**, one per `(turn, step)` (357 cards for `ac193334` `seq 9..3209`), each
pairing:
- `cardId`, `turn`, and exact `seqRange`,
- user prompt / spliced inbox excerpt (when present),
- assistant text / tool intent (excluding bloated raw reasoning blocks from classifier
  cards),
- top-level tool calls **and** nested `tool/ptc-dispatch` sub-call summaries (`bash`,
  `edit`, `write`, `subagent`, etc.),
- bounded head/tail preview of tool output (full payloads remain addressable by `seq`
  for Pass 2).

### Four-stage compaction pipeline

1. **Pass 0 — Ontology & criteria generation:**
   - Emits 3–8 active/recent episode definitions with inclusion criteria (excluding
     `noise`, handled separately in Stage 1A), state updates for prior episodes
     (`open` / `closed` / `reopened`), and session-specific instinct guidance.
   - **Hot-cache mode:** runs on the primary model using the **wire-identical full live
     surface prefix** (see Hot-Cache Prefix Contract below), emitting a short JSON
     schema (~400–800 tokens).
   - **Cold-cache mode:** runs on the configured cheap model over a deterministic
     **compact turn-outline** (per-turn header: `turn`, timestamp, user/inbox excerpt,
     tool names + PTC sub-calls, outcome/error status, and assistant closing line;
     capped to fit cleanly in one cheap request).

2. **Pass 1 — Two-stage batched JEV scan (`deepclause-sdk` limits aware):**
   - Respects JEV's hard limits (`maxQuestions: 128`, `stateTokenBudget: 32_000`,
     `timeoutMs: 30_000`) by packing the ontology + overlapping windows of step cards
     (2-card overlap between adjacent windows so cross-step corrections and traps retain
     context, addressed by explicit `cardId`) with bounded parallel window execution:
     - **Stage 1A (Coarse gate — 2 questions/card, up to 64 cards/batch, ~6 calls for
       357 cards):** `rate(keep_value)` + `verify(has_instinct_or_hard_constraint)`.
       Cards with low `keep_value` and low instinct/constraint score drop immediately
       (0 Stage-1B or Pass-2 cost).
     - **Stage 1B (Fine routing — 5 questions/card, surviving/flagged cards only):**
       `choose(episode_id)` over the 3–8 episodes (no `noise` option in the menu,
       reducing listwise bias) plus 4 orthogonal `verify()` instinct predicates:
       `user_correction_or_pushback`, `expectation_violation_or_trap`,
       `conditional_tradeoff_heuristic`, `collaboration_or_taste_signal`.
   - **Routing precedence & verbatim-pin bounds:**
     - Any card passing `has_instinct_or_hard_constraint` or any Stage-1B instinct
       predicate **strictly overrides** a `noise`/low-`keep_value` drop.
     - High-confidence hard constraints / owner directives (`p >= 0.85`) are pinned
       verbatim subject to a **per-pin cap (`<= 300` tokens)** and **total-pin cap
       (`<= 1,000` tokens, amended from `2,000` by `design/26-checkpoint-macro-frame-and-10k-budget.md`)**; oversized payloads are head/tail-bounded with a `seq`
       pointer.
     - Borderline cards (`0.35 < p < 0.70` or split `choose` confidence) are recorded
       in a compact index for Pass 3.
   - **Deterministic fallback:** if JEV times out, rate-limits, or errors after retry,
     Pass 1 degrades gracefully to deterministic heuristic noise filtering (dropping
     dismissed notices / empty reads while preserving user turns, errors, edits, and
     commits) and proceeds to Pass 2 (or single-shot fallback on `context-overflow`) so
     compaction never bricks an active session.

3. **Pass 2 — Mode-matched synthesis, instinct distillation & supersession:**
   - **Hot-cache mode (session prefix reused — same session model):** because the full
     live session prefix is already warm in KV cache on the session's own model, Pass 2
     runs on **the same session model using the wire-identical full live surface prefix**,
     appending JEV's structured `seq` spotlight (episodes + kept `seq` buckets,
     instinct-flagged `seq`s with firing predicate tags, JEV-pinned hard constraints,
     borderline `seq`s, and the prior checkpoint state) to synthesize the two-track
     checkpoint in **one warm cache-read call**. This gives the summarizer zero
     step-card truncation loss, full cross-episode visibility, and exact anchor fidelity
     directly from the warm KV cache — subsuming a separate Pass 3 calibration call.
     Guarded by a hard TTL check immediately before dispatch
     (`now < lastActivityTime + cacheTtlMs - hotPass2SafetyMarginMs`): if Pass 0–1
     elapsed time consumes the safety margin, Pass 2 falls back cleanly to Cold-cache
     parallel synthesis so it never fires a cold 500k+ primary prefill.
   - **Cold-cache mode (cache expired — no session prefix reuse):** never sends the
     500k+ session prefix to the primary model. Runs in parallel on `coldSummarizer`
     (e.g., `GLM-5.3-Flash` or `deepseek-flash`) across JEV-filtered episode buckets
     plus one dedicated instinct-distillation bucket (`0` primary-model tokens).
   - Dropped noise and unchanged closed episodes consume zero LLM calls.
   - **Instinct supersession check:** on incremental compactions, JEV evaluates each
     prior active instinct (`<= 25`) against a compact state containing the new episode
     deltas plus newly flagged instinct cards (fitting inside one `32_000`-token JEV
     batch) with a 3-way `choose(still_valid | narrowed | superseded)` so partial
     narrowings are refined rather than wrongly deleted.
   - **Pinned-constraint immutability:** synthesis (hot or cold) is forbidden from
     deleting or softening JEV-pinned hard constraints (`p >= 0.85`); any attempted
     mutation is rejected at assembly time.

4. **Pass 3 — Optional bounded hot-cache calibration (only when Hot Pass 2 fell back to
   cold buckets with TTL headroom remaining):**
   - Normally subsumed by Hot Pass 2 when the session model synthesizes directly on the
     warm session prefix. If an implementation splits Pass 2 onto `coldSummarizer`,
     Pass 3 remains guarded by `now < lastActivityTime + cacheTtlMs - pass3SafetyMarginMs`
     and constrained to an additive `<= 800`-token delta (`provisional: true` if
     unanchored) without mutating JEV-pinned constraints.

### Hot-cache prefix contract (preventing `seq 4548`-style misses)

For every hot-cache call reusing the session prefix (Pass 0 and Hot Pass 2, plus
optional Pass 3):
- Use the **exact same session model** and mirror `session.requestHeader().config`
  identically (`reasoningEffort`, `temperature`, `tools`, `system`, `toolHistory`,
  `sessionId`) so provider prompt/thinking templates and `dsh-llm-pi-ai` prefix bindings
  match the live turn byte-for-byte.
- Send the **full live surface prefix** (`[system, ...allSurfaceNodes]`) rather than
  truncating at `shadowedSeqs`, preserving tail `cache_control` breakpoints and giving
  the session model full visibility into the retained tail.
- **Never** mutate earlier surface nodes (forbid `toolResultPruner.pruneSession()`)
  prior to hot-cache prefix-reusing calls.

### Cache-lifecycle triggers & DSH transaction seam

Per `(provider, model)` policy defines:
`{ cacheTtlMs, idleLeadMs, hotPass2SafetyMarginMs, pass3SafetyMarginMs,
idleFloorTokens, pressureTokens, activeRetainTokens, idleRetainTokens, coldSummarizer,
coldWakeTimeoutMs }`.

- **Hot burst (`idle < cacheTtlMs - idleLeadMs`):** no prefix mutation below
  `pressureTokens`. When hit in `agent/pre-step`, run hot-cache mode using
  `activeRetainTokens` (e.g., `24k–32k`), committing as an **open-turn transaction**
  (`owner: current-turn`, `stability: whole-surface`).
- **Pre-TTL idle (`idle >= cacheTtlMs - idleLeadMs` while `idle < cacheTtlMs`):**
  applies only to root sessions (`(header.delegationDepth ?? 0) === 0`) above
  `idleFloorTokens` (e.g., `60k–80k`). Acquires `agent.runMaintenance()`, runs hot-cache
  mode with tight `idleRetainTokens` (e.g., `8k–12k`), commits with `owner: null`,
  `stability: selected-span`, and flushes via `ctx.sessions.flush()`. **Wake-abort
  policy:** if a waking user/ACP prompt arrives before commit, abort the idle compaction
  immediately via its `AbortSignal` and hand off cleanly to `agent/pre-step` so waking
  latency is never blocked by background maintenance.
- **Cold wake (`idle >= cacheTtlMs` in `agent/pre-step`):** elapsed idle time is derived
  from durable `event.time` of the latest `assistant/message` or `compaction/summary`
  (surviving ACP process restarts). Because cache hit is already 0%, run cold-cache mode
  directly inside the open-turn transaction within `coldWakeTimeoutMs` (avoiding
  redundant durable `tool/result` prune replacements that would spam ACP
  `tool_call_update` notifications when the span is about to be replaced).
- **DSH event & shrink invariants:** commit via unmarked `compaction/summary`
  (`llmStreamCall` omitted), synchronously adjacent to the replacement `user/message`
  (`compactCheckpointSource`), priced with `dsh-token-meter`'s fixed heuristic estimator,
  enforcing `framedSummaryTokenCount < shadowedRouteTokenCount` so compaction can never
  enlarge the surface.

## Decisions

1. **Implement as a standalone TypeScript/Node `CompactionEngine` replacing
   `dsh-compaction-basic`.**
   - *Rationale:* `BasicCompactionEngine` hardcodes `retainTokens = 0` in `compactNow`,
     prunes before summarizing (busting warm caches), and marks `llmStreamCall: true`.
     Writing core logic, JEV adapter, replay bench, and DSH plugin in TypeScript shares
     DSH and `deepclause-sdk` types directly without two-language drift (Python stays
     only for the `project-skeleton` doc/canon verification gates).
2. **Separate `Instincts` from `Episodes` as a promoted, bounded top-level track.**
   - *Rationale:* baseline scoring of `ac193334` proved `dsh-compaction-basic` dropped
     14/29 buried instincts and softened 5 more; decoupling instincts from episode
     closure prevents session amnesia while caps + 3-way supersession prevent stale
     dogma.
3. **Two-stage batched JEV Pass 1 over PTC-aware step cards, with deterministic
   fallback.**
   - *Rationale:* fits cleanly inside `deepclause-sdk`'s `maxQuestions: 128` /
     `stateTokenBudget: 32_000` caps, removes `noise` from `choose` options to reduce
     listwise bias, cuts JEV calls ~3–4×, and guarantees JEV outages never stall a
     session.
4. **Enforce a wire-level hot-cache prefix contract and match summarizer model to cache
   warmth.**
   - *Rationale:* `ac193334` `seq 4548` showed that omitting `reasoningEffort`,
     pruning early, or cutting interior prefixes causes 100% cache misses. Whenever the
     summarizer reuses the session as its prefix (Hot Pass 0 & Hot Pass 2), running on
     the exact same session model with byte-identical prefix preserves warm cache hits,
     avoids step-card truncation loss, and subsumes a separate Pass 3 call; when the
     cache is already cold, routing Pass 0 and parallel Pass 2 to `coldSummarizer` over
     JEV-filtered buckets avoids paying cold primary-model prefill.
5. **Use absolute per-model `activeRetainTokens` / `idleRetainTokens` instead of
   `retainRatio`.**
   - *Rationale:* `retainRatio: 0.16` retains ~140k tokens on 1M-window models;
     working-memory retention scales with turn structure, not context window ceiling.

## Scope

In scope:
- TypeScript core engine: PTC-aware step-card projector, compact turn-outline builder,
  two-stage JEV batch judge adapter (`deepclause-sdk`), Pass 0–3 orchestrator,
  round-trip checkpoint serializer/parser, and deterministic JEV fallback.
- Offline replay benchmark harness over recorded `session.v4.jsonl.zstd` logs scored
  against the frozen `ac193334` golden rubric.
- Standalone DSH Cordis `CompactionEngine` plugin compatible with headless `acp`
  (Whale / `oar-dsh-bridge`) and `web`/`tui` profiles.
- Typed module contracts to be updated before code lands:
  `docs/modules/core/{contract,model,properties,verification}.md` (and split module
  docs if replay, JEV adapter, and DSH plugin split into separate packages).

Out of scope:
- Modifying Raft Computer (`WAKE_RECYCLE_ENABLED_RUNTIMES` belongs upstream in Raft).
- Cross-session vector/FTS indexing (owned by `nmem` and session-search plugins such
  as `dsh-session-query-cjk` / `dsh-session-search-plus`).
- Continuous per-turn KG maintenance hooks, agent query tools, and turn-start push
  injection (deferred as a potential later generalization once `onto-compact` proves
  anchor/instinct recall and uncached token savings on real replays, to avoid ontology
  drift, KV-cache invalidation, and overlap with `nmem` / `MEMORY.md`).
- Physical deletion of historical log files on disk (handled separately by
  `dsh-log-trim` or retention timers).

## Verification

### Golden replay anchor and instinct recall (hot and cold modes)
Run the offline replay benchmark on Whale's recorded `ac193334` span (`seq 9..3209`)
scored against the frozen pre-implementation rubric
(`worklog/evidence/ac193334/golden-rubric.json`: 24 anchors, 29 instincts; native
baseline at `seq 4548` scored 16/24 anchors kept and 10/29 instincts kept at ~2.3k
checkpoint / ~142k total post-compaction surface). Run **both hot-cache mode and
cold-cache mode independently**. The check fails if either mode keeps fewer than 20/24
anchors or fewer than 22/29 instincts, drops any anchor kept by the baseline, exceeds a
`<= 10k`-token checkpoint budget, or exceeds total post-compaction surface budgets
(`<= 22k` idle / `<= 40k` active, amended by `design/26-checkpoint-macro-frame-and-10k-budget.md`).

### JEV Pass 1 precision, recall, episode accuracy, and fallback
Run an automated evaluation suite over labeled `ac193334` step cards (housekeeping
noise, routine file/log reads, episode turns, and instinct-bearing cards) through the
two-stage JEV classifier and simulated JEV failure modes. The check fails if:
- instinct-bearing card recall is `< 90%`,
- false-positive instinct flag rate on routine non-housekeeping cards exceeds `20%`,
- housekeeping noise drop rate is `< 80%`,
- episode `choose` accuracy is `< 85%` or reverses on `> 10%` of cards under option
  order permutation, or
- injected JEV timeout / HTTP 429 errors fail to complete compaction via the
  deterministic fallback within `coldWakeTimeoutMs`.

### Hot-cache wire parity, TTL guard, and 24h uncached token bound
Run wire-level request inspection and lifecycle tests covering all three triggers
(`hot burst`, `pre-TTL idle`, `cold wake`) plus the Pass 3 TTL cutoff. The check fails
if:
- Pass 0 or Pass 3 `GenerateOptions` diverge from `dsh-agent-loop`'s `buildRequest`
  prefix fields (`reasoningEffort`, `tools`, `system`, `sessionId`, full surface
  prefix), or if any surface node is pruned before hot Pass 0/3,
- a live probe against `magpie-anthropic/zcode/GLM-5.4` (or recorded provider cassette)
  records `cacheReadTokens == 0` on a hot Pass 0 call,
- cold-cache mode invokes the primary model for Pass 0 or Pass 3,
- a simulated Pass 0–2 overrun past `cacheTtlMs - pass3SafetyMarginMs` fails to skip
  Pass 3, or
- projected total uncached primary-model tokens across `ac193334`'s 24h cold-wake
  sequence fail to beat `dsh-compaction-basic` by at least 50%.

### DSH replay, token-meter projection, ACP silence, and shrink safety
Feed single-pass and multi-pass incremental checkpoint sequences into DSH's own session
loader, `toolPairingBalancedBefore`/`After`, `dsh-token-meter` surface/breakdown
projections, `isCompactCheckpointSource`, and `dsh-llm-pi-ai` `prefix-binding` checks,
plus an ACP event-listener harness for cold-wake and wake-abort idle runs. The check
fails if session load throws, any tool call is orphaned, `dsh-token-meter` projection
diverges from `shadowedTokenCount`, `framedSummaryTokenCount >= shadowedRouteTokenCount`,
a waking prompt fails to abort an in-flight idle compaction, or cold-wake compaction
emits spurious ACP `tool_call_update` notifications for replaced spans.

### Instinct supersession, narrowing, and capacity hygiene
Run a multi-compaction round-trip replay fixture where (a) an early workaround instinct
is explicitly obsoleted by a later fix, (b) another instinct is narrowed by a new
condition, (c) a closed episode is later reopened by a follow-up turn, and (d) total
instincts exceed `maxInstincts`. The check fails if the obsoleted instinct stays
active, the narrowed instinct is dropped instead of refined, the reopened episode fails
to merge cleanly from the checkpoint manifest, or eviction drops a `user`/`repo/env`
instinct ahead of `provisional` or stale `session` entries.
