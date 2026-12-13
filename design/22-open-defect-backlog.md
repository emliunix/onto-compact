# 22 — Open defect backlog: defects recorded before any fix

## Status

draft

## Goal

Give every reproduced-but-unfixed defect one tracked home, written down before anyone
starts fixing it: what the defect is, the reproduction that shows it, the evaluating
evidence it was found in, and the check a fix must land with. Trigger: owner ruling
2026-12-13 — "For problems we keep a bug 'design' file to record first".

## Problem statement

The evaluation loop finds defects in two places: the forensic audit of a formal run's raw
journals, and the gate sweeps that prove the checks bite. A defect found that way used to
live in chat, in session memory, or in a dated worklog entry. The repository keeps
worklog content local on purpose — the worklog directory ignores everything but its own
ignore file, because a worklog is dated process evidence and never law — so a record kept
only there is neither shared nor reviewable, and it does not survive the machine. The
tracked, gated home for a forward-looking record is a design file, and before this one the
repository had no open list at all: its nearest neighbour,
`design/12-deferred-reexperiment-backlog.md`, parks measurement questions that lack
samples, not defects that lack a fix. The failure mode this file removes is the quiet loss
of a finding between rounds — a defect that was seen, measured, and then never written
where the next round looks.

## Scope — what we touch

This file, the entries in it, and the design file an entry may graduate to when its fix
is decided. Not the code behind any entry (a fix is its own decision and lands with its
own regression check), not the worklog (which keeps the dated process evidence of how a
defect was found), and not the frozen evaluation evidence of any run.

## Rationale — the recording rules

1. **Record first, fix second.** A defect found during an evaluation is written here
   before any implementation starts, so the finding survives a context reset, a failed
   fix, or a change of approach.
2. **Reproduced before accepted.** An entry cites the file and symbol that show the defect
   and carries a reproduction someone else can re-run. A claim nobody reproduced is a
   report, not a fact, and is labelled so.
3. **Every entry names its evaluating evidence.** The run, sweep, or artifact that showed
   the defect is named. Where that evidence is not under version control, the entry says
   so — the absence is recorded, not papered over.
4. **A sample is labelled a sample.** A measurement answered once by a judge counts once;
   the entry states how many times it was repeated.
5. **A fix lands with the check that would catch it again**, and the entry closes with the
   commit that lands both. Entries are never deleted, only closed in place.
6. **The file stays `draft` while any entry is live**, and is re-read at the opening of
   every evaluation round.

## The backlog

### Entry 1 — the provenance lint can never ground a decimal that is a component of a dotted token

- **Defect.** The Working Facts provenance lint compares the decimal literals it extracts
  from a fact against the numeric tokens it extracts from the cited evidence. The two
  extractors disagree about a decimal that is a component of a longer dotted token such as
  a version string: the fact side accepts the component, the evidence side refuses to
  tokenize anything inside the dotted token. A literal the fact side emits can therefore
  never be grounded, and the fact is dropped although its evidence is present.
- **Where.** `extractTechnicalLiterals` on the fact side and `getEvidenceNumbers` on the
  evidence side, both in `src/memory/working-facts.ts`. The evidence side is what
  `literalAppearsInEvidence` consults for decimal literals; it compares numerically within
  a tolerance and has no substring fallback for decimals.
- **Reproduction** (both regex literals read from the source file, applied to the strings
  the dropped facts cited):

  ```text
  fact side      TECHNICAL_FLOAT_RE (line 52)          /\b\d+\.\d{2,}\b(?![eE][+-]?\d)/g
  evidence side  EVIDENCE_NUMERIC_TOKEN_RE (line 1919) /(?<![0-9a-zA-Z_.])\d+(?:\.\d+)?(?:e[+-]?\d+)?(?=[fFlL]?(?![0-9a-zA-Z_.]))/gi

  text                              fact side     evidence side
  "newlib-4.4.0.20231231.tar.gz"    0.20231231    (none)
  "newlib-4.4.0.20231231/"          0.20231231    (none)
  "Python 3.13.7"                   3.13          (none)
  "0.20231231"                      0.20231231    0.20231231
  "3.13"                            3.13          3.13
  ```

- **Evaluating evidence.** The r13 formal-64k run on the desktop evaluation host (run id
  2026-12-13-design18-19-formal-64k-r13, plugin commit 90ae2b1). Its forensic audit
  re-checked all 19 lint-drop events (28 literals) against the raw session journals,
  scoped to each compaction's own window: 26 literals are true positives, 2 are grounded
  facts dropped by this asymmetry. That evidence — the run's journals, receipts, and
  worklog — lives on that host outside this repository and is not under version control.

  | Trial | Compaction window | Dropped fact | Literal | In-window evidence |
  |---|---|---|---|---|
  | make-doom-for-mips, arm1 | c1, seq 9..318 | Newlib build recipe and install path | 0.20231231 | seq 253 (tool/call) and seq 256 (tool/result), inside the newlib 4.4.0.20231231 archive name and directory |
  | schemelike-metacircular-eval, arm2 | c5, seq 1242..1314 | Bimodal pass/fail of L1 factorial independent of PYTHONHASHSEED | 3.13 | seq 1302 (tool/result), inside the Python 3.13.7 version banner |

- **Impact.** 2 of the 145 Working Facts authored across r13's 10 trials and 20
  compactions were dropped although grounded.
- **Options (decision pending).** (a) Fact side: stop extracting decimals that are
  components of a longer dotted token — narrow, and removes literals that can never be
  grounded. (b) Evidence side: tokenize version-like dotted tokens — wider, and it must
  not weaken hallucination protection, so it needs a seeded-defect check before it is
  trusted. (c) Accept the loss and record it as a limitation.

### Entry 2 — `spine-roots-do-work` does not flip on its seeded mutation

- **Defect.** The rule-quality sweep requires every constraint to flip on its seeded
  mutation. `spine-roots-do-work` — which forbids an idle root in section 4 of
  `constitution.md`, in `doc-verify/modules/spine.yaml` — does not flip on
  `mut_spine_roots_idle` in `tools/rule_quality/mutations.py`, which appends the root
  "- **Simplicity.** It speaks for itself; no further comment needed." to that section.
  The engine returns PASS with no constraint fired.
- **Reproduction.** `python3 tools/rule_quality/run.py --only mutations` records the case
  `spine-roots-do-work` with `hit: false`, `fired: []`, return code 0 and 2 semantic
  calls. Repeated on 2026-12-13 by staging the same mutation and running the pinned engine
  three more times: two judge-answered runs returned PASS with nothing fired; one run
  returned BLOCKED with zero semantic calls (judge unavailable — an infrastructure
  outcome, not a verdict). Judge-answered samples that did not flip: 3 of 3 (the sweep's
  record plus the two fresh runs).
- **Evaluating evidence.** The harness's own evidence directory under `worklog/`, which
  the repository keeps local: the run record and the per-mutation log.
- **Candidate root causes (not established).** (a) The seeded mutation is too weak — the
  appended bullet may read as a remark rather than a root that only asserts its own value.
  (b) The `idle_root` oracle is too lenient — its question asks the judge to name such a
  root, and the judge named none.
- **Options (decision pending).** Strengthen the mutation, tighten the oracle, or accept
  the constraint as unproven and document the gap.

## Verification

- **An entry's reproduction is the check on its claim.** Entry 1's claim is false exactly
  when the reproduction above prints an evidence-side token for either dotted string;
  Entry 2's claim is false exactly when the mutations sweep reports `hit: true` for
  `spine-roots-do-work`. An entry is closed only when its reproduction stops showing the
  defect, and the closing line names the commit that made it stop.
- **No entry disappears silently.** This file is re-read at the opening of every
  evaluation round; an entry removed without a closing line is a defect in this file.
- **The record itself is gated.** `node tools/doc-verify/run.mjs check --all` passes with
  this file as a design artifact — status word, required heads, resolvable references —
  and `uv run --group test python -m pytest -q` passes the canon-docs and spine-integrity
  gates, which fail when a design file is added without its companion contract.

## Review

Opened 2026-12-13 by owner ruling. This file mutates as entries open or close; it stays
`draft` while any entry is live. The dated process evidence of how each defect was found
stays in the worklog, which the repository keeps local.
