---
name: canon
description: >-
  Periodic /canon hygiene for onto-compact. Distill current invariants in
  docs/modules/<pkg>/{contract,model,properties,verification}.md when the
  16,000-byte doc-verify oracle cap signals growth (consolidate, split the
  module, or raise the companion cap up to 64 KB if genuinely needed), and keep
  tests named by the invariant they protect. Use for /canon, canon consolidation,
  evidence-over-cap, current_not_history, properties_are_claims,
  pairs_every_property, or when tests/ accumulates campaign-named files (iter*,
  step*, design*, m2-*, ws-*). Do not use on an ordinary small PR, and do not
  build a programmatic bidirectional tracker.
---

# Canon

Two layers, nothing else.

1. **Tests name the invariant.** Folder + file + `describe`/`it` say *what* is protected, not *when* it was written. A one-line comment may cite `P-<pkg>-NN` and a frozen `design/NN-*.md` when the rationale is not obvious from the name.
2. **Module docs state current law.** `docs/modules/<pkg>/{contract,model,properties,verification}.md` hold the invariants that are true now. History stays in frozen `design/NN-*.md` and dated `worklog/`. Correspondence is the existing checks (`tests/test_canon_docs.py`, `node tools/doc-verify/run.mjs check --all`). Do not add a bidirectional map, index generator, or ID crosswalk.

`/canon` consolidates those two layers. It does not invent law, retitle a design, or rewrite `src/`.

## When to run

Run when any of these is true:

- A module doc crosses the **16,000-byte signal** (`wc -c`), or `doc-verify` reports `semantic.evidence-over-cap` / skips `current_not_history`, `properties_are_claims`, or `pairs_every_property`. Treat 16 KB as a diagnostic signal to decide whether to consolidate prose, split the module itself, or — if the current contract is genuinely cohesive and irreducible — raise `verification.max_oracle_evidence_bytes` in the doc's companion YAML (allowed up to **64 KB** without escalation).
- Two or three design cycles have landed and the module docs grew by appending clauses instead of restating current law.
- `tests/` has accumulated campaign names (`iter*`, `step*`, `m2-*`, `ws-c*`, `ws8*`, `designNN-*`) that say when the file was written.
- A property, its verification row, and the test it names have drifted (a `P-<pkg>-NN` with no row, a row whose pytest node does not exist, a test that no property claims).

Do **not** run for a small PR that only adds one property and its check, for prose polish, or to build tooling that keeps the two layers in sync. Routine correspondence is the gates below. A new package appears when `docs/modules/<pkg>/` exists; `tests/test_canon_docs.py` discovers packages from that directory. Harnesses (`eval/`, `tools/`) have no module-doc quartet; leave them unless the user names them.

Known modules: `core` (`src/`) and `dsh-plugin` (`packages/dsh-plugin/`).

## Scope

- **Targeted.** One package, usually the files already over the cap. Default when a design just landed.
- **Full.** Every `docs/modules/<pkg>/` quartet, plus a test-name census. Default when the user asks for repo hygiene.

Doc consolidation and test moves are separate diffs. Never mix a behavioral change into a rename. Confirm with the user before any `git mv` of tests. Editing module docs inside the named scope does not need a second confirm.

## Phase 0 — Audit (read-only)

Measure, do not edit.

```bash
wc -c docs/modules/*/*.md
node tools/doc-verify/run.mjs check --all
```

`node tools/doc-verify/run.mjs` is the runner. It clones the pinned engine itself. Do not use `npm exec` / `npx` for doc-verify. Exit 3 means the semantic checks are BLOCKED (missing `.env.doc-verify`); say so and do not treat structural green as semantic green.

The default threshold that triggers review is **16,000 bytes per file**, the `max_oracle_evidence_bytes` default in each `docs/modules/<pkg>/*.yaml`. It is a **signal, not a hard limit**: crossing 16 KB pauses semantic oracles (`semantic.evidence-over-cap`) so you explicitly decide between (1) distilling history/duplication out of the doc, (2) breaking down an overgrown module itself, or (3) raising `verification.max_oracle_evidence_bytes` in that file's companion `.yaml` (auto-increment allowed up to **64 KB** / `65536` bytes when the module is genuinely cohesive and current-only). The repo policy cap (`max_evidence_bytes: 36000` in `.doc-verify.yaml`) should also stay aligned if raised past 36 KB.

Census, by eye and by filename:

- Campaign-named tests at `tests/*.test.ts` (`iter*`, `step*`, `m2-*`, `ws-c*`, `ws8*`, `designNN-*`). Domain names already in use (`checkpoint.test.ts`, `jev-scanner.test.ts`, `projector.test.ts`) are fine.
- Pytest node ids in `docs/modules/<pkg>/verification.md` must match `tests/test_<pkg>_gates.py` (`P-<pkg>-NN` with `<pkg>` hyphens turned to underscores: `test_core_gates.py`, `test_dsh_plugin_gates.py`). `tests/test_canon_docs.py` requires the citation shape `` `tests/<file>.py::<def>` `` and that `def` to exist. It does **not** parse `tests/<subdir>/...`.
- History inside a module doc: round numbers, "we tried", a dated decision stated as current law. Those belong in `design/` or `worklog/`.
- Duplicate or superseded `P-<pkg>-NN` claims that restate the same invariant.

Write a short audit the user can reject: per-file bytes, over-cap files, skipped oracles, campaign-named tests, unpaired properties. Stop if nothing is over cap and the names already say what they test.

## Phase 1 — Plan (record-first)

Split the plan into two lists. Do not start Phase 2 until the doc list is explicit. Do not start a test move until the user confirms that list.

**Docs (current law only).** For each over-cap or history-bearing file, name what is distilled, what is deleted because a later property already covers it, and which frozen `design/NN-*.md` keeps the rationale. Do not drop a checkable claim that no remaining property covers. Do not renumber a live `P-<pkg>-NN` to make the list pretty; a gap in the sequence is fine. New claims, if this pass is also landing a design, get the next unused id and a verification row in the same edit.

**Tests (optional, separate diff).** Map each campaign file to a domain path. Target shape:

- `tests/core/<domain>.test.ts` for `src/` invariants (authority, working facts, checkpoint, JEV conditioning, projection).
- `tests/dsh-plugin/<domain>.test.ts` for `packages/dsh-plugin/`.
- Leave `tests/test_canon_docs.py`, `tests/test_layering.py`, `tests/test_spine_integrity.py`, `tests/test_core_gates.py`, and `tests/test_dsh_plugin_gates.py` at `tests/` root. They are the correspondence layer, not campaign files.

A move must update, in the same diff, the vitest path inside `tests/test_*_gates.py` and the Limit cell in `verification.md` that names the old path. The pytest node id itself (`tests/test_core_gates.py::test_...`) stays a root path so `test_canon_docs.py` keeps resolving. Do not add `tests/gates/` and do not generate a map from property id to spec file.

## Phase 2 — Execute

Edit only the files Phase 1 named.

Module docs, each file, in this order: `contract.md`, `model.md`, `properties.md`, `verification.md`.

- First line stays exactly `# <pkg> — <kind>` (`tests/test_canon_docs.py`).
- `contract.md` keeps a `## Public surface` heading. State exports callers rely on now. Point at `model.md` instead of repeating the trim ladder or ontology.
- `model.md` states concepts and state as they are. One statement per fact. If `contract.md` and `model.md` both specify a rule, keep it in one file and point from the other.
- `properties.md` is a list of falsifiable `P-<pkg>-NN` claims. No round narrative. Collapse two properties only when one claim covers both checks; keep both ids if the checks can fail independently.
- `verification.md` is a table: Property, pytest node id, Limit, Mutation specimen. Every id in `properties.md` has a row. A row with no automated check says `no automated check` (the pairing test allows that phrase and nothing vaguer).

While tightening, re-measure:

```bash
wc -c docs/modules/<pkg>/*.md
```

Stop editing a file once it states current law cleanly and is under its companion `max_oracle_evidence_bytes` cap (preferring `< 16,000 B`; if genuinely cohesive current law still exceeds 16 KB after removing history/duplication and a module split is not warranted, raise `verification.max_oracle_evidence_bytes` in that file's companion `.yaml` up to `65536` bytes so semantic oracles run without skipping). Do not pad, and do not split one kind into a second file; the quartet is fixed by `.doc-verify.yaml`.

Test renames, only after confirm: `git mv`, then fix the two path citations (gate file + verification Limit). `describe` / `it` titles state the behavior. Campaign words leave the filename. A header comment may keep `design/NN` and the property id; it does not restate the design.

Do not edit `design/`, `constitution.md`, `src/`, or `packages/` in this skill's pass unless the user scoped a specific clause update because a design just landed. Canon follows the design; it does not rewrite it.

## Phase 3 — Verify and exit

Run the gates that can falsify the edit. From the repo root:

```bash
node tools/doc-verify/run.mjs check --all
uv run --group test python -m pytest -q tests/test_canon_docs.py tests/test_layering.py tests/test_spine_integrity.py
```

If any test file moved or a gate node changed, also run:

```bash
npm test
uv run --group test python -m pytest -q
```

`pytest -q` with no path is the full gate and re-enters vitest through `tests/test_*_gates.py`. Use it when paths moved. The three-file pytest is enough when only module prose changed.

Privacy, when the diff touched tests or docs that might carry a local path:

```bash
python3 ~/.agents/skills/privacy-review/scripts/privacy_scan.py "$(pwd)"
```

If that script is absent, run the installed `prek` privacy hook or say so. Do not invent a scan.

Done means all of:

- Every edited module doc is **under its companion `max_oracle_evidence_bytes` cap** (`16,000 B` default; up to `65,536 B` when explicitly raised after ruling out bloat and module split).
- `doc-verify check --all` reports no `semantic.evidence-over-cap` skip on the edited files, and semantic checks ran (not BLOCKED). If BLOCKED, the byte cap and `tests/test_canon_docs.py` are necessary but not sufficient; say that in the exit.
- `tests/test_canon_docs.py` is green (every `P-<pkg>-NN` has a row, every cited node exists, titles are `# <pkg> — <kind>`).
- No new correspondence tool was added.

Exit with a before/after table: file, bytes before, bytes after, companion cap (if raised), and whether semantic oracles ran. List test moves separately, or write "no test moves". Name anything left over cap or still campaign-named. Do not claim coverage the commands did not print.

## Hard rules

- History is not law. A decision trail moves to `design/` or `worklog/`, or is deleted when the design already has it.
- No programmatic bidirectional mapping.
- No commit and no push unless the user asks.
- 16 KB is a signal, not a cliff: consolidate first, assess whether the module itself needs splitting, and only raise `verification.max_oracle_evidence_bytes` (up to 64 KB) when the remaining contract is genuinely cohesive current law. Above 64 KB, stop and require a module split rather than dodging the cap with a second properties file.
