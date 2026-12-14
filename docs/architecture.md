# onto-compact — architecture

System boundary and principal flows. Current law; decisions live in `design/`.

## Boundary

`onto-compact` owns the compaction policy, step-card projection, JEV classification
adapter, three-track checkpoint assembly (`Episodes`, `Instincts`, opt-in `Working Facts`),
offline replay and evaluation harnesses, and the live DSH Cordis plugin adapter. Inside the
boundary sit the core engine package (`src/`, decomposed into an acyclic DAG:
`src/types.ts` ← `src/projection/` ← `src/categories/` ← `{src/memory/, src/jev/}` ←
`src/pipeline/` ← `src/index.ts`), the live DSH plugin package (`packages/dsh-plugin/`),
offline and E2E evaluation harnesses and profiles (`eval/`), typed module contracts
(`docs/modules/core/` as the umbrella facade quartet alongside focused submodule quartets
`docs/modules/projection/`, `docs/modules/memory/`, `docs/modules/jev/`,
`docs/modules/categories/`, `docs/modules/pipeline/`, and `docs/modules/dsh-plugin/`),
design records (`design/`), and verification suites (`tests/`, `tools/rule_quality/`).
Outside the boundary sit the host DeepSeek Harness runtime (`@deepseek-ai/dsh`), Raft
Computer session lifecycle management, external LLM providers (such as Magpie/ZCode), and
the TypeSafe JEV decision API.

## Principal flows

- **Design-to-contract flow:** every compaction architecture decision lands first in
  `design/NN-*.md`, then updates the owning `docs/modules/<pkg>/` contracts before code
  changes, and exits at passing TypeScript tests, `pytest -q`, and
  `doc-verify check --all` gates.
- **Offline replay benchmark flow:** a recorded DSH `session.v4.jsonl.zstd` log enters
  the replay harness (`src/pipeline/replay.ts`), runs through the compaction pipeline under
  a controlled budget, and produces a structured checkpoint plus anchor/instinct recall and
  token metrics.
- **Live DSH compaction flow:** `OntoCompactEngine` (`packages/dsh-plugin/`) extends
  `BasicCompactionEngine` as the sole mounted compaction engine in the treatment
  profile, inheriting DSH's pressure measurement, retained-tail selection,
  `compaction/start`–`compaction/end` bracket, `user/message` `surfaceOp: replace`
  commit, shrink validation, tool-pairing balance, and cancellation. Inside the
  `summarize()` hook, the adapter aligns the shadowed surface messages to real session
  `seq` numbers, projects step cards, runs the unified prefix-steered `onto-compact`
  pipeline through the public facade (`src/index.ts`) — issuing one bounded warm-prefix
  `T2-Steer` (`steering-t2`) call reusing `input.messages`/`input.tools` verbatim when
  warm and enabled, or skipping directly to neutral knobs when cold or disabled — with
  `T2-Steer` and downstream `T3`/`T4` authoring using serialized structured text parsed
  into records rather than schema-guarded tool output (`docs/tech-inventory.md` §4) — and
  checks round-trip parsing, shrink, and INV-01..06 invariants before returning the
  checkpoint body; after `super()` commits a non-null compaction result, it appends one
  off-surface `plugin:onto-compact/manifest` journal record and writes a JSONL
  diagnostic receipt.

Each module's current contract: `docs/modules/<pkg>/contract.md`.
