# Constitution

## 1. Purpose

`onto-compact` tests one proposition: a DeepSeek Harness (DSH) compaction plugin that
separates generative ontology/calibration (main LLM) from prefill-only typed judgment
(JEV) and per-episode cheap-LLM compression can keep long-running agent contexts lean
while preserving cross-cutting session instincts and reducing uncached cold-wake token
burn relative to `dsh-compaction-basic`.

## 2. The commitment, in one sentence

Compact long DSH sessions into decayable episodic checkpoints plus promoted,
verifiable session instincts without mutating hot prompt prefixes or losing tacit
operational judgment.

## 3. What follows from the commitment

- **Two-track retention:** task history decays by episode status (`open` -> `closed`),
  while cross-cutting instincts (`Trigger -> Reflex -> Why -> seq`) are promoted out
  of individual episodes and survive episode closure unless superseded.
- **Cache-lifecycle discipline:** hot prompt prefixes are never mutated mid-burst;
  compaction runs at pre-TTL idle (same model on warm cache), cold wake (zero-LLM
  prune plus cheap model when cache is expired), or a per-model pressure ceiling.
- **Typed judgment over generative scanning:** entry filtering, episode bucketing,
  instinct-signal detection, and supersession checks use JEV typed predicates
  (`choose` / `verify` / `rate`) rather than free-form LLM-as-judge scans.
- **Replay-safe DSH surface:** every committed checkpoint rides standard DSH
  `compaction/*` and `surfaceOp: replace` events carrying source `seq` anchors so
  lossless logs remain replayable and searchable.

## 4. The roots we stand on, and the work each does

- **The spine (this file and `docs/`).** Orients a newcomer and routes every question to
  its owning file; a root that routes nothing is deleted.
- **Designs (`design/NN-*.md`).** Decision records: the model, the decision, the
  verification plan, fixed before implementation.
- **Goals (`goals/NN-*.md`).** Bookkeeping: anchored requirements, workstreams, coverage.
- **Worklog (`worklog/`).** Dated process evidence; never law.
- **The gates (`tests/`, `tools/rule_quality/`).** The checks that fail loudly when a
  claim above stops being true.

## 5. How we treat the project

- Follow `design -> module docs -> code`: review a design before changing module
  contracts or dispatching implementation.
- Verify compaction claims against recorded DSH session replays (starting with real
  multi-day logs) rather than synthetic toy prompts alone.
- Keep secrets and provider credentials out of the repository; point `.env.doc-verify`
  at the protected local judge-key file.

## 6. What would falsify the commitment

- On replay of a recorded multi-day DSH session (such as Whale's `ac193334` through
  `seq 3209`), `onto-compact` retains fewer verifiable anchors (commit SHAs, worktree
  paths, explicit owner constraints, or recorded session instincts) than
  `dsh-compaction-basic` at equal or smaller post-compaction token size.
- Total uncached primary-model token cost (including Pass 0 and Pass 3) exceeds
  `dsh-compaction-basic` across a cold-wake multi-day replay.
- Any committed compaction checkpoint fails DSH session replay validation or breaks
  tool-call/tool-result pairing balance.
- Any document gate (`doc-verify check --all`, `pytest -q`, or `tools/rule_quality`)
  fails on a clean checkout or stays green when a seeded defect is planted.

## 7. Division of labour

- **Owner (`emliunix`):** approves design direction, threshold/budget policies, and
  live DSH profile rollout.
- **Implementer:** drafts designs, maintains module docs ahead of code, builds offline
  replay benchmarks and the DSH Cordis plugin, and runs verification checks.
- **Reviewer:** independently reviews designs and implementation diffs against the
  verification plan and replay evidence before merge.
