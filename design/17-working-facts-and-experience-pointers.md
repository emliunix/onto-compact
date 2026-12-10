# 17 — Track 3: Working Facts and Experience Pointers (Semantic Memory Layer)

## Status

reviewed

## Goal

Establish the theoretical foundation, graph-typed ontology, projection economics,
lifecycle state machine, and expansion roadmap for **Track 3 — Working Facts &
Experience Pointers**, completing `onto-compact`'s cognitive/KG architecture alongside
Track 1 (Episodes) and Track 2 (Instincts & Pins) to optimize **Steps to PASS** on
multi-compaction sessions.

## Problem statement

The original two-track checkpoint ontology (`design/01`) paired with the searchable-fact
exclusion rule (`design/03`) rested on an implicit zero-cost retrieval assumption: if a
fact exists in shadowed history, the agent can search for it, so only open-work handles
and normative verdicts earn checkpoint budget. Three lines of empirical and structural
evidence falsify that assumption for long-horizon technical work:

1. **Transactive-memory failure (knowing *where* is itself knowledge).** Longitudinal
   audits of `ac193334` recorded zero post-compaction `session_event_read` calls, and 64k
   `path-tracing` runs showed agents re-disassembling binaries (`73` vs. `20` reads) after
   compaction even when `/app/orig` appeared in the anchor list. A bare handle names an
   entity; it does not record *that* its constants were already decoded or *where* the
   result was saved. Without that experience pointer, search never fires and the agent
   pays the full re-derivation cost.
2. **Lifecycle and shape mismatch with Tracks 1 and 2.** Derived technical facts (decoded
   `.rodata` float tables, cryptanalysis parity equations, ABI/struct layouts, recovered
   keys, empirical measurements) fit neither existing track:
   - **Episodes (Track 1)** are phase-decaying trajectories: Phase 1 (*"disassemble binary"*)
     legitimately closes before Phase 2 (*"implement renderer"*) finishes, collapsing its
     summary to a 1-line stub (`INV-02`) precisely when Phase 2 needs its outputs.
   - **Instincts (Track 2)** are normative/procedural rules (`When T -> R because W`)
     governed by scope (`INV-03`) and boilerplate caps (`INV-04`). Forcing declarative
     facts into trigger/reflex form causes shape misfit and ~2× boilerplate waste.
3. **Fragmentation of prior workarounds.** Because semantic memory had no first-class
   track, partial patches proliferated without shared theory: `design/10` (`envFacts`)
   restricted residency to conflicting environment sources (dropping agreeing-source facts
   despite measured recall gains); `design/07` (`deadEnd`) mixed empirical falsifications
   with behavioral remedies; and `design/15` added an opt-in `## Extra Notes` drawer
   defined only by negation ("residual knowledge not in episodes or instincts") with no
   graph link to producer or consumer episodes.

## Scope — what we touch

- `design/03-checkpoint-output-contract.md` (future amendment replacing binary
  "searchable -> drop" with the re-derivation-cost residency law once empirically gated).
- `design/10-environment-facts.md` (subsumed into Track 3 as `verifyHandle`-backed
  Working Facts).
- `design/16-kg-ontology-ranking-and-jev-conditioning.md` (shares the underlying Entity/
  Handle layer, unified salience ranking, and JEV conditioning Rules J1–J3).
- `docs/modules/core/{model,contract,properties,verification}.md` and
  `docs/modules/dsh-plugin/{model,contract,verification}.md` (once promoted from `draft`
  following `r3` empirical gating).
- Does not modify frozen L2 evaluation corpora or historical invariant baselines.

## Rationale — Theoretical Analysis and Reasoning

### 1. Cognitive & Knowledge-Graph Completeness (Why Exactly Three Tracks)

Long-horizon reasoning separates memory into three orthogonal systems with distinct truth
conditions, schemas, and decay laws (Tulving's episodic/semantic split combined with
procedural memory in ACT-R, mirrored in typed knowledge graphs):

| Memory Track | Question Answered | Schema Form | Truth Condition | Natural Lifecycle |
|---|---|---|---|---|
| **Track 1: Episodic** *(Episodes)* | *What work is in flight and what happened?* | Process state + next steps + `seqRanges` | Temporal progress | Decays when the workstream closes |
| **Track 2: Procedural** *(Instincts & Pins)* | *How must I act / what must I never do?* | Normative rule `Trigger -> Reflex -> Why` | Behavioral invariance while premise holds | Cross-episode; retires on premise death or supersession |
| **Track 3: Semantic** *(Working Facts & Experience Pointers)* | *What is true about artifacts/world, and where do derived results live?* | Declarative assertion `Subject -> Value or Pointer [seq]` | Epistemic validity + re-derivation economics | Survives producer closure; retires when all consumers close or subject updates |

All three tracks anchor onto one **Shared Entity / Handle Layer** (canonical paths,
symbols, UUIDs, commits, issues) so entities are resolved once and referenced by edges
rather than repeated as unranked prose across tracks.

```mermaid
flowchart TB
    ENT["Shared Entity / Handle Layer<br/>(canonical paths, symbols, artifacts, UUIDs, seqs)"]
    EP["Track 1: Episodic<br/>Episodes (process & trajectory)"]
    IN["Track 2: Procedural<br/>Instincts & Pins (normative rules)"]
    WF["Track 3: Semantic<br/>Working Facts & Experience Pointers<br/>(declarative state & transactive memory)"]

    EP -->|"operates_on"| ENT
    IN -->|"scoped_to"| ENT
    WF -->|"about / located_at"| ENT
    EP -->|"produces"| WF
    WF -->|"active_for (survives producer closure)"| EP
    WF -.->|"superseded_by"| WF
```

This partition is **mutually exclusive and collectively exhaustive** for coding and
engineering sessions:
- Anything about *what we are doing / did* → Track 1.
- Anything about *how to behave / what to avoid (with remedy)* → Track 2.
- Anything about *what is true / measured / derived / falsified / where it lives* → Track 3.
- Anything about *naming or locating an entity* (including `design/09` aliases) → Shared
  Entity / Handle Layer.

### 2. Transactive Memory and Rate-Distortion Residency Economics

Wegner's *transactive memory* framework distinguishes **content knowledge** (*knowing the
value*) from **directory knowledge** (*knowing that the value exists and where to fetch
it*). In a compacted agent session, dropping a fact imposes three separable costs:

1. **Ignorance cost** ($P(\text{lookup}) \approx 0$): the agent does not know the work
   was already done, so it pays the full **re-derivation cost** $C_{\text{re-derive}}$
   (measured in Steps to PASS — e.g., 20–60 steps re-disassembling a binary or re-running
   cryptanalysis).
2. **Dereference cost** ($C_{\text{deref}}$): given a known pointer (e.g., `/app/scene.h`
   or `seq 42`), retrieving the payload costs 1 cheap read step for a workspace file, or
   effectively $\infty$ if the value only lived in shadowed stdout and the agent never
   invokes history-read tools.
3. **Carry cost** ($\lambda \cdot T$): carrying $T$ tokens in the checkpoint consumes
   bounded checkpoint budget and marginal prompt tokens, where $\lambda$ is the budget
   exchange rate (steps-equivalent per checkpoint token under the 6k cap).

Let $p_{\text{use}}(f)$ be the probability that currently open work needs fact $f$,
$T_{\text{ptr}}(f)$ be its pointer token size ($\approx 15\text{–}30$ tok), and
$T_{\text{val}}(f)$ be its inline value size ($T_{\text{ptr}} \ll T_{\text{val}}$).
Minimizing expected total cost yields a **three-way optimal projection rule** for every
semantic node $f$:

- **Drop ($0$ tokens):** when no open work needs $f$ ($p_{\text{use}}(f) \approx 0$) or
  re-derivation is trivial ($p_{\text{use}} \cdot C_{\text{re-derive}} \le \lambda \cdot T_{\text{ptr}}$).
- **Project as Experience Pointer (`kind: "pointer"`, $T_{\text{ptr}}$ tokens):** when a
  stable, cheaply dereferenceable artifact exists (workspace file, script, saved table,
  external URI) AND
  $$p_{\text{use}}(f) \cdot C_{\text{deref}}(f) + \lambda \cdot T_{\text{ptr}}(f) \;<\; \lambda \cdot T_{\text{val}}(f).$$
  The pointer eliminates ignorance cost ($P(\text{lookup}) \to 1$) at $O(1)$ token cost.
- **Project as Inline Value (`kind: "value"`, $T_{\text{val}}$ tokens):** when the finding
  exists only in ephemeral shadowed output (high or infinite $C_{\text{deref}}$) OR is
  compact enough that inline beats a tool round-trip, AND
  $$p_{\text{use}}(f) \cdot C_{\text{re-derive}}(f) \;>\; \lambda \cdot T_{\text{val}}(f).$$

Crucially, **`pointer` and `value` are not two different ontology classes — they are two
rate-distortion projections of the same semantic node.** Under checkpoint budget pressure,
any `value` node that also has a durable `location` degrades gracefully (`value -> pointer`)
before any fact is evicted, preserving directory knowledge rather than collapsing into
total amnesia.

## Model

### 1. Working Fact Record Schema

Each Track 3 node carries content in Markdown (model-visible) and structural lifecycle
metadata in the out-of-band `schemaVersion: 2` journal manifest (zero model-visible cost):

- **Identity & Entity Binding:**
  - `id`: monotonic non-colliding identifier (`FACT-01`, …).
  - `subject`: canonical Entity/Handle key (e.g., `/app/orig:.rodata`, `feal:round_keys`,
    `env:python-venv`) enabling deterministic subject-keyed deduplication and supersession.
- **Projection & Payload:**
  - `kind`: `"value" | "pointer"`.
  - `claim`: concise statement of what was established (for `value`: exact constants,
    equations, layouts, or measurements; for `pointer`: what was already derived plus why
    not to recompute it).
  - `location?`: exact dereference address (file path + line/symbol range, artifact path,
    URI, or `seq` range). Required for `pointer`; optional backing handle for `value` to
    enable graceful `value -> pointer` demotion under trim pressure.
- **Epistemic Status & Verification:**
  - `epistemicStatus`: `"verified" | "measured" | "derived" | "falsified" | "hypothesis"`.
    Prevents unverified working theories from hardening into dogma while allowing active
    hypotheses and disproved dead-end measurements to survive compaction honestly tagged.
  - `verifyHandle?`: optional executable probe/command to re-verify mutable external state
    (subsuming `design/10` `envFacts`; omitted for immutable binary/mathematical facts).
  - `sourceSeq`: exact provenance `seq` anchored to a real StepCard in the span (or
    inherited from prior manifest).
- **Graph Lifecycle Edges (out-of-band manifest):**
  - `producedByEpisode`: episode ID that established the fact.
  - `activeForEpisodes[]`: episode IDs whose open work depends on this fact.
  - `supersededBy?`: ID of a newer fact on the same `subject` that replaced it.
  - `reDerivationTier`: `"high" | "medium" | "low"` (feeds Tier 3 of `design/16`'s unified
    salience ranker).

### 2. Graph-Governed Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> active_value: "Derived in shadowed output (ephemeral or compact)"
    [*] --> active_pointer: "Persisted to durable workspace artifact"
    active_value --> active_pointer: "Backed by file & trim pressure / artifact written"
    active_pointer --> active_value: "Backing file deleted or edited without re-read"
    active_value --> superseded: "Newer observation updates same subject"
    active_pointer --> superseded: "Newer observation updates same subject"
    active_value --> retired: "All activeForEpisodes closed & unreferenced by open episodes"
    active_pointer --> retired: "All activeForEpisodes closed & unreferenced by open episodes"
    retired --> active_pointer: "Consumer episode reopened (re-materialized from manifest)"
```

Key lifecycle guarantees:
1. **Decoupled from producer closure:** when `producedByEpisode` closes, the fact stays
   `active` as long as at least one episode in `activeForEpisodes` remains `open` (or an
   open episode shares its `subject` entity).
2. **Deterministic garbage collection:** when all episodes in `activeForEpisodes` close
   and no open episode references `subject`, the fact retires automatically to out-of-band
   manifest audit — eliminating the ungrounded `still_needed` heuristic guess on `C2+`.
3. **Subject-keyed supersession:** when a newer verified observation updates the same
   `subject` (e.g., `hypothesis -> verified`, `hypothesis -> falsified`, or mutated config),
   the prior node transitions to `superseded` (out-of-band audit only) so contradictory
   facts never coexist in model-visible text.
4. **Zero-LLM re-materialization:** if a closed consumer episode reopens, its retired facts
   can re-enter as compact `pointer` lines directly from the out-of-band manifest.

### 3. Detection, Extraction, and Deterministic Fidelity Lint

- **Pass 1 (JEV — Rule J2 compliant):** Stage 1A protects technical-fact-bearing read cards
  from `low`/`noise` drop via wider `OUT` previews and deterministic technical-payload
  hints (numeric/hex tables, formulas, file-write artifacts) parallel to `[rules: ...]`,
  ensuring disassembly and spec-extraction cards reach Stage 1B `technicalAnchor`.
- **Pass 2 (Zero extra LLM calls & full-table visibility):** authored inside the existing
  Pass 2 episode/hot synthesis call alongside incremental open-episode updates, with
  dynamic tool-output budgets (`design/16` §4 — lifting the `180`-token non-error tool
  output cap) so Pass 2 actually sees full `.rodata` tables and source files. Single-ownership
  separation: episode summaries hold trajectory/status; Track 3 holds concrete multi-value
  specs and experience pointers.
- **Subject-keyed merge & round-trip hygiene (closing all six `r2`-audited `extraNotes`
  defects in `worklog/2026-12-10-steps-to-pass-r2-diagnosis.md`):**
  - Sanitize delimiter characters (such as `:` in `subject` / `topic`) so serialize/parse
    round-trip is unconditionally lossless.
  - Refresh confirmation timestamps whenever a Working Fact is confirmed or referenced on
    `C2+`, and rank under cap by unified salience (`design/16`) rather than evicting
    largest-first.
  - On overlapping `subject` updates, merge or explicitly supersede rather than
    destructively overwriting a sibling table on moderate fuzzy topic similarity.
- **Deterministic provenance lint (extraction-only, zero hallucination):** mirrors
  `scope-lint` and evidence-fidelity lint for Instincts — every numeric/hex literal,
  formula token, or file path carried in a new Track 3 record must verify against its cited
  `sourceSeq` StepCard (or inherited prior manifest); ungrounded constants are stripped or
  flagged in the diagnostic receipt rather than silently emitted.

### 4. Serialization, Budget Ceiling, and Trim-Hierarchy Slot

- **Model-visible Markdown:** renders as `## Working Facts` after `## Episodes & Active
  State`, formatted cleanly by projection kind:
  - Value: `- FACT-01 [verified; seq 42] /app/orig:.rodata — sphere_center=(0,-0.5,-5), plane_y=-1.5, light=norm(1,1,-1)`
  - Pointer: `- FACT-02 [pointer; seq 48] /app/scene.h — Full decoded 14-constant .rodata table already extracted -> read /app/scene.h:1-42`
  - Mutable env fact: `- FACT-03 [verified; seq 61] env:runtime — Live runtime 22.8 overrides lockfile 22.7 (verify: node -v)`
- **Budget ceiling:** unified ceiling `maxWorkingFactsTokens = min(1800, floor(maxCheckpointTokens * 0.30))`
  (raised from `extraNotes`'s `18%` / `4`-note ceiling after the `r2` audit found dense
  derivation tasks need headroom for multiple tables) on the manifest-free 6k basis
  (`design/05`), subsuming `env-facts` (240t) and `extraNotes`. Strictly a ceiling, never
  a fill target (0 tokens emitted when no load-bearing working facts exist).
- **Trim hierarchy (`design/16` salience order — fixing `extraNotes`'s trim inversion):**
  1. Closed-episode narrative decay (`yieldRank 10–11`)
  2. Provisional experimental lanes (`20–24`)
  3. **`working-facts-demote-to-pointer` (`25`):** demote `value` nodes with a durable
     `location` into compact `pointer` lines first (preserving directory knowledge).
  4. Instinct lifecycle boilerplate compression (`30`) — boilerplate yields **before**
     any sole-carrier ephemeral Working Fact is evicted (fixing the `r2` audit's trim
     inversion where `extraNotes` were purged ahead of instinct boilerplate).
  5. **`working-facts-trim-low-salience` (`35`):** drop lowest-salience `hypothesis` /
     low-re-derivation nodes via `design/16`'s unified ranker before touching open
     narrative (`40`), pins (`50`), boilerplate elimination (`60`), or instinct cores (`90`).
- **Invariants:** recognized as unit `"working-facts"` so its lines never trigger
  `INV-02`/`INV-03`/`INV-04`.

### 5. Expansion Architecture — How Track 3 Scales Without Section Sprawl

Because Track 3 is typed by `(subject, kind, epistemicStatus, location, verifyHandle)` and
governed by graph edges, five future capabilities expand cleanly **inside** Track 3 rather
than adding new top-level checkpoint sections:

- **Axis A — Unifying Existing Category Fragments:**
  - `design/15` `extraNotes`: directly promoted and replaced by `kind: "value"` Working
    Facts with explicit episode edges and deterministic retirement.
  - `design/10` `envFacts`: becomes Track 3 nodes with `verifyHandle` set (and optional
    conflict note when sources disagree), keeping executable staleness checks while removing
    the artificial conflict-only exclusion.
  - Negative empirical results (fact half of `design/07` `deadEnd`): remedy-bearing
    behavioral rules remain Track 2 Instincts; pure empirical falsifications become
    `epistemicStatus: "falsified"` Working Facts anchored to `subject`, preventing repeated
    dead-end experiments at ~1/3 the token cost of a full instinct line.
  - Active hypotheses / epistemic frontier: `epistemicStatus: "hypothesis"` carries
    in-flight working theories across compaction without falsely asserting them as verified,
    and auto-supersedes once verification proves or disproves them.
- **Axis B — Progressive Multi-Resolution Compression:** rate-distortion projection
  generalizes beyond two states (`value` / `pointer`) into a continuous compression ladder
  driven by token pressure (`full inline value` -> `compressed key-fields value` ->
  `experience pointer` -> `manifest-archived, re-materializable on reopen`), eliminating
  cliff-edge loss across 5+ compactions.
- **Axis C — Artifact Externalization Sidecar *(future opt-in extension)*:** Phase 1 stays
  strictly pure with zero side effects (capping inline `value` size under
  `maxWorkingFactsTokens`); a future optional DSH sidecar can spill oversized ephemeral
  stdout tables (>300 tokens) to a deterministic read-only session artifact
  (`$DSH_HOME/onto-compact/artifacts/<session>/<fact-id>.txt`) and project a 20-token
  `pointer` into the checkpoint — approaching unbounded lossless working memory at $O(1)$
  prompt cost without mutating hot prefixes.
- **Axis D — Subagent & Cross-Session Transactive Memory:** entity-keyed `subject` edges
  allow a parent to project only the relevant Track 3 subgraph to a spawned subagent,
  merge verified facts and artifact pointers back on return without raw transcript bloat,
  and generalize `location` to external memory URIs (`file://`, `nowledgemem://`).
- **Axis E — Epistemic Provenance & Calibration Metrics:** typed `epistemicStatus`,
  `sourceSeq`, and `verifyHandle` allow offline analyzers to measure post-compaction
  re-derivation rate, pointer dereference rate, and deterministic provenance-lint
  rejection rate against Steps-to-PASS.

## Decision

1. **Keep `design/17` in `draft` pending `r3` Stage 1 empirical readout** (`path-tracing`
   with Step 2's prototype `extraNotes` + 3 `jevProbes`) and owner review.
2. **Phase 1 implementation scope (post-approval):** implement the core Track 3 record
   schema (`value` | `pointer`, `epistemicStatus`, `verifyHandle`, episode edges),
   graph-governed lifecycle (`active -> pointer -> superseded | retired`), deterministic
   provenance lint, and trim-hierarchy slots (`25` / `28`), replacing `extraNotes` cleanly
   behind an opt-in flag before promoting to default.
3. **Defer Axis C (artifact externalization sidecar) and Axis D (subagent subgraph
   handoff)** to subsequent designs so Phase 1 stays strictly pure, side-effect-free, and
   independently measurable.

## Verification

- **Schema, round-trip & invariant isolation:** `npm test` (`tests/checkpoint.test.ts`,
  `tests/test_checkpoint_invariants.py`) fails if `WorkingFactRecord` (`value` or `pointer`)
  loses metadata across serialize/parse round-trip, leaks manifest fields into model-visible
  Markdown, exceeds `maxWorkingFactsTokens`, or triggers `INV-02`/`INV-03`/`INV-04`.
- **Graph-governed lifecycle & producer/consumer decoupling:** `npm test`
  (`tests/orchestrator.test.ts`, `tests/checkpoint.test.ts`) fails if a Working Fact
  produced by a closed episode is dropped while an episode in `activeForEpisodes` remains
  `open`, if it remains rendered after all episodes in `activeForEpisodes` close and no
  open episode references `subject`, or if a newer observation on the same `subject` fails
  to supersede the prior record.
- **Graceful `value -> pointer` demotion & trim-order protection:** `npm test`
  (`tests/checkpoint.test.ts`, `tests/ws-c0-scaffolding.test.ts`) fails if a file-backed
  `value` fact is evicted outright instead of demoting to `pointer` at `yieldRank 25`, if
  sole-carrier ephemeral Working Facts are evicted ahead of instinct boilerplate (`30`),
  if `:` inside a subject/topic breaks round-trip, if confirmed facts fail to refresh
  confirmation turn or evict largest-first, or if Track 3 consumes budget ahead of
  instinct cores and verbatim pins.
- **Deterministic provenance fidelity lint:** `npm test` (`tests/orchestrator.test.ts`)
  fails if a numeric/hex constant or file path absent from the cited `sourceSeq` StepCard
  (and absent from prior manifest) passes silently into a rendered Working Fact.
- **End-to-end Steps-to-PASS & re-derivation measurement:** live 64k Terminal-Bench 2.1
  comparison (`path-tracing` and `make-mips-interpreter`, measured via
  `eval/e2e/dsh/scorecard.py` plus post-compaction re-derivation/dereference audit) must
  verify whether Track 3 reduces Steps-to-PASS and repeated disassembly/re-derivation tool
  calls relative to Step 1 default and Step 2 `extraNotes` while keeping 0 compaction
  errors and PASS parity.
- **Document & spine gates:** `node tools/doc-verify/run.mjs check --all`,
  `uv run --group test python -m pytest -q`, and `privacy_scan.py` pass with zero errors.

## Review

Authored 2026-12-10 at owner request as a dedicated design file for Track 3, paired with
`design/16-kg-ontology-ranking-and-jev-conditioning.md` (which owns JEV state-conditioning
and unified KG salience ranking) while `r3` Stage 1 runs in parallel. Owner approved
promotion to `reviewed` on 2026-12-10 (optimistic parallel track alongside `r3` Stage 1)
to begin module-doc updates and Phase 1 implementation.
