# AGENTS.md — onto-compact

`onto-compact` is a JEV-backed, two-track (Episodes + Instincts), cache-lifecycle-aware
compaction plugin and offline replay bench for DeepSeek Harness (DSH).

Working norms: claim a task before working it; peer review before merge (the author
merges their own PR after the other seat approves); verify claims against artifacts,
not summaries. Per-agent memory does not live in the repo (no `MEMORY.md`): record
project experience and facts in `worklog/`; search `nmem` for agent-local, private, or
environment context. A pull request that changes a
package's code carries a `Module docs:` line naming the `docs/modules/<pkg>/` documents
it updates, or `none` with the reason the contract is unchanged.

Division of labor (owner ruling 2026-12-04): the coordinating session authors
`design/NN-*.md` and `goals/NN-*.md` itself — design intent is first-hand knowledge
and degrades in relay. Dispatched Lody sessions execute the work those files specify:
implementation, measurement replays, grading, evidence collection, and the worklog
records of what they did. A dispatched session may amend a design/goal file only when
its dispatch explicitly orders a scoped edit; it never originates one.

## Layout

| Path | Owns |
|---|---|
| `constitution.md` | commitments, roots, falsifiers |
| `design/NN-*.md` | decision records (frozen after landing) |
| `goals/NN-*.md` | epics: anchored requirements, workstreams, coverage |
| `worklog/` | dated process evidence (never law) |
| `docs/` | current contracts (typed canon, `docs/modules/<pkg>/`) |
| `tests/test_layering.py` | the import-direction gate |
| `tests/test_canon_docs.py` | the property/check pairing gate |
| `tests/test_spine_integrity.py` | pin consistency, no MEMORY.md in repo, corpus/stimulus separation |
| `tools/rule_quality/` | prove the doc-verify rules bite |

## Verify

- TypeScript (core + plugin): `npm test` (`vitest run`), `npm run build` (`tsc -p tsconfig.build.json`),
  `npm --prefix packages/dsh-plugin run build`, `npm run typecheck`, and
  `npm --prefix packages/dsh-plugin run typecheck`.
- TypeScript (L2 eval suite): `npx vitest run --config eval/l2/vitest.config.ts`.
- Python (gates wrapping core/plugin vitest specs plus layering, canon-docs, and spine integrity):
  `uv run --group test python -m pytest -q`.
- Documents: `node tools/doc-verify/run.mjs check --all`. The runner clones and builds
  the pinned engine rev itself into `.doc-verify-engine/`; do NOT use
  `npm exec --package=github:...` for this — npm's git-dep cache serves stale builds
  for newer revs and its prepare step exits 128 silently, so the npx form makes the
  gate's verdict depend on cache state (measured 2026-12-02). The pin lives once in
  `tools/doc-verify/run.mjs` (`PINNED_REV`); `tests/test_spine_integrity.py` fails if
  the prek hook or the rule-quality harness drifts from it.
  The key goes in a gitignored `.env.doc-verify`, a symlink to the protected local
  credential file. Without the key the structural checks still run and the semantic ones
  report BLOCKED (exit 3). The prek hook (`.pre-commit-config.yaml`) is installed only
  once the key exists.
- Rule quality: `python3 tools/rule_quality/run.py --only mutations` (each constraint
  must flip on its seeded mutation).
