# 23 — One reading of an instinct line, and the lines behind a soft-invariant count

## Status

reviewed

## Goal

Give the instinct line one reading that no nesting depth defeats, in every place whose
reading feeds a gate, a live receipt or a spend measurement, and let a soft-invariant
residual be traced to its line from the receipt alone. This is the fix decision for
`design/22-open-defect-backlog.md` entry 8 and entry 9, option (a) of each.

## Problem statement

The INV-04 measurement reads an instinct line with two regular expressions that allow one
level of nested parentheses, in the law scanner and in its port alike. A clause that nests
two levels defeats both: a `(refs: …)` parenthetical holding a call with a cast or a nested
call stays in the boilerplate and is counted against the core, and a `(Why: …)` clause
holding such a group is skipped so that the boilerplate starts at a later clause and the
`Why` text is counted as core. The contract this scanner measures —
`design/03-checkpoint-output-contract.md`, iteration-3 amendment 2 — says that refs are
handles and not boilerplate; the depth limit is the scanner's, not the contract's.

The r14 formal round shows the cost. Its 19 receipts record INV-03 = 28 and INV-04 = 38.
One of the 38 residuals is false (the line's prose boilerplate is 224 characters against a
core of 298, and it trips only because its refs are counted), three further lines carry an
overstated boilerplate length in the diagnostic, and two an understated one. The same
receipts show the second gap: they hold the counts and not the lines. The scanner's
diagnostics reach a `logger.warn` and leave with the container, so the audit had to decode
ten journals and re-run the scanner to learn which lines those were — which is how entry 8
was found at all.

## Scope — what we touch

- `tests/checkpoint_invariant_scan.py`, the law, and `packages/dsh-plugin/src/invariants.ts`,
  its port.
- The instinct-line spend split in `src/memory/checkpoint.ts`, which documents itself as the
  scanner's rule.
- The plugin receipt — `packages/dsh-plugin/src/receipt.ts` and `packages/dsh-plugin/src/index.ts`
  — and `docs/modules/dsh-plugin/{model,contract,properties,verification}.md`.
- `docs/modules/memory/contract.md` for the spend split's measurement rule.
- The tests that hold these, and one dated amendment paragraph in
  `design/03-checkpoint-output-contract.md`.

Not touched: `tools/segmentation/segment.mjs`, the historical segmentation tool that
produced the frozen m2b segmentation; the recorded counts in
`tests/data/checkpoint-invariant-baselines.json`, which the re-scan below leaves as they
are; `src/memory/working-facts.ts`, whose entry 1 stays open.

## Rationale

**A balanced reading, not an authoring constraint.** Two levels of nesting is how code
refs and `Why` clauses are written — `__attribute__((packed))`,
`syscall3(SYS_write, 1, (long)&ch, 1)`, `memset(sprtemp, -1, sizeof(sprtemp))`. Telling the
author not to nest asks a model for something the scanner cannot enforce, and the scanner
is the deterministic law the frozen ratchet rests on. Reading the clause by matching
parentheses to depth is what the contract already says; only the regex's depth limit was
wrong.

**The rule keeps the law's behaviour on a line cut mid-clause.** A clause whose
parentheses never close is not a clause: the boilerplate starts at the next labelled clause
that does close, and a line with none has no boilerplate. This is what the law's regex
already does for a checkpoint line the token cap cut inside its `Why` clause — r14 has one
such line — with the body matcher generalised from one nesting level to any depth.

**The lines belong next to the counts.** The receipt already carries capped lines for the
other drop class, `probeActivity.workingFactsLintDrops`. A count without its lines cannot
answer which instinct tripped, and re-deriving them costs a journal decode per trial. The
diagnostics are already computed at the point the receipt is built; recording them is a
transport, not a new judgement.

**The historical tool stays.** `segment.mjs` segmented the frozen m2b checkpoints, no gate
reads it, and its output must stay reproducible by the tool that made it. The price is
that the scanner's reading is no longer byte-exact with `segment.mjs` on a clause nested two
levels or deeper, and the scanner's lineage docstring says so.

## Model

1. **The reading.** An instinct line is core up to its first labelled clause whose
   parentheses close. From there it is lifecycle text. The first `(refs: …)` clause that
   closes is addressing and leaves the lifecycle text. A clause's extent is found by
   matching parentheses to depth, so every nesting depth reads the same. The reading is
   positional and lossless as a span partition: the core, the tail with the first closing
   refs span removed, and that refs span cover the original line in their original order.
   This is not a claim that concatenating `core + boilerplate + refs` preserves a line whose
   refs occur mid-tail. The law and port keep their two-value API (core and measured
   boilerplate); the spend split additionally returns the refs span. If another closing refs
   clause occurs later, it stays in the measured boilerplate, as it does under the law.
2. **One rule, three readers.** The law scanner, its port and the spend split read the line
   the same way, and the parity spec holds the port equal to the law count for count and
   diagnostic for diagnostic.
3. **The receipt.** `invariants` keeps one count per invariant. A new optional
   `invariantDiagnostics` carries the scanner's own diagnostic strings for every invariant
   with a non-zero count, at most ten per invariant. `schemaVersion` stays 2: the field is
   additive, and a reader that does not know it is unaffected.

## Decision

1. **Entry 8, option (a).** The law scanner, the port and the spend split read the instinct
   line by the rule above. The port's transcription note — do not improve the regexes here —
   now means: transcribe the amended law, one to one.
2. **Entry 9, option (a).** The plugin receipt gains `invariantDiagnostics`, capped at ten
   lines per invariant, populated from the same scan whose counts it already records.
3. **The frozen baselines are re-scanned in the same change**, with the amended scanner, and
   re-recorded derived, never edited. The re-scan of 2026-12-14 reads all 911 instinct lines
   of the 50 frozen checkpoint files identically under the law and under the balanced
   reading, so the file is expected to stay byte-identical; the derivation is written to the
   worklog whichever way it comes out. That record distinguishes the 47 recorded
   (generation, checkpoint) pairs from the three unrecorded `m2` checkpoints, compares all
   50, and checks the retired `shares` provenance separately from INV counts.
4. **`design/03` records the amendment** in a dated paragraph beside its earlier ones. The
   dispatch that implements this design orders that scoped edit and carries its text.
5. **Both entries close when the fix lands with the checks below**, and the closing lines
   name the commit.

## Verification

- **The law reads the reproduction lines as entry 8's tables say**
  (`tests/test_checkpoint_invariants.py`). The three refs lines give the balanced-strip
  boilerplate lengths — INST-C4-08 no longer trips INV-04, INST-C1-07 and INST-C5-01 keep
  their verdict with the shorter boilerplate — and INST-C2-08 and INST-C4-02 start their
  boilerplate at the `Why` clause, so their cores shrink to 255 and 292 characters. The claim
  is false when any of the five lines reads as the pre-amendment scanner read it.
- **The port agrees with the law** (`npm test`, the parity specs). The same five lines
  through `scanCheckpointInvariants` give the counts and the diagnostics the Python scanner
  gives. The claim is false when a count or a diagnostic differs.
- **The frozen baselines do not move** (`uv run --group test python -m pytest -q
  tests/test_checkpoint_invariants.py`). The amended scanner's counts equal the recorded
  baselines for every one of the 47 recorded generation/checkpoint pairs. A derivation in
  the worklog also compares the three unrecorded `m2` files, reports all 50 files and 911
  instinct lines, and checks the retired `shares` provenance without mistaking it for an INV
  count. The claim is false when any recorded count drifts or the baseline JSON is edited by
  hand instead of re-derived.
- **The scanner still detects its seeded violations** (the same test file's honesty check).
  The claim is false when a seeded violation scans clean.
- **A receipt names the lines behind a soft residual** (`tests/dsh-plugin/engine-and-receipts.test.ts`).
  A compaction whose checkpoint trips INV-03 or INV-04 writes `invariantDiagnostics` holding
  the scanner's own diagnostic strings, at most ten per invariant, and as many strings as the
  count when the count is ten or fewer. A count above ten stays uncapped while the field keeps
  the first ten strings in scan order; an all-zero scan omits the field. The claim is false
  when a receipt with a non-zero soft count carries no diagnostic, more than ten strings for
  one invariant, a string the scanner did not produce, a capped count, or a diagnostics field
  on an all-zero scan.
- **The spend split uses the same reading** (a character-level serialization/spend spec). A
  nested refs clause is removed whole from the measured boilerplate, a nested `Why` clause
  starts it, and a second closing refs clause remains boilerplate rather than being stripped
  globally.
  The core, measured tail and extracted refs spans cover the original text without reordering.
  The claim is false when only token totals are asserted, the second refs clause is removed,
  or the core/measured-boilerplate lengths differ from the law's on the same line.
- **The amended reading reproduces r14 on its own summaries** (replay on the desktop
  evaluation host, read-only). Re-running the amended scanner over r14's 19
  `compaction/summary` texts gives INV-03 = 28, INV-04 = 37, and the INV-06 counts the
  receipts recorded. The claim is false when any of the 19 texts yields a different count.
- **Full repository gates.** `npm test`, `npm run typecheck`,
  `npm --prefix packages/dsh-plugin run typecheck`, `npm run build`,
  `npm --prefix packages/dsh-plugin run build`, `uv run --group test python -m pytest -q`,
  and `node tools/doc-verify/run.mjs check --all` pass.

## Review

Authored 2026-12-14 by the coordinating session from the forensic audit of formal round r14
(run id `2026-12-14-dsh03-formal-64k-r14`). The audit found no product defect in the round
itself; these two are defects in the measurement of the checkpoint and in the telemetry that
records it. The options were weighed in `design/22` entries 8 and 9; this file decides them.
