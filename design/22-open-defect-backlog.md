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
  The r14 round on the same host (run id 2026-12-14-dsh03-formal-64k-r14, plugin commit
  `cbe7761`) did not exercise the defect: its 19 receipts authored 140 Working Facts and
  dropped five, and all eight missing literals were hexadecimal. The two regexes are
  unchanged at `cbe7761`, so r14 neither confirms nor clears this entry.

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

### Entry 3 — the document gate passes on a warm oracle cache and fails on a cold one

- **Defect.** `node tools/doc-verify/run.mjs check --all` returns PASS on `main` when the
  oracle cache answers the judge questions, and NO-GO when the same questions are asked
  afresh. The verdict of the document gate therefore depends on cache state, so a fresh
  checkout sees a different verdict from the one the developer host has been passing with.
- **Where.** `tools/doc-verify/run.mjs` and the pinned engine's oracle cache, one file per
  atom answer under the repository's cache directory, keyed by model, question, labels,
  evidence hash and policy version.
- **Reproduction.** `node tools/doc-verify/run.mjs check --all` (warm) against the same
  command with `--no-cache` (cold).
- **Evaluating evidence.** Measured 2026-12-14 on the developer host.

  | Run | Cache | Verdict | Finding the warm run does not report |
  |---|---|---|---|
  | `main`, `check --all` | warm | PASS, 67 artifacts, 4 semantic calls, 255 cache hits | none |
  | `main`, `check --paths design/03-checkpoint-output-contract.md --no-cache` | cold | NO-GO, 65 artifacts, 69 semantic calls, 0 cache hits | `design/05` `design-verification-falsifies` NO-GO |
  | design 21 branch in a fresh worktree, `check --all` | cold | NO-GO | the same `design/05` NO-GO |
  | same worktree, `check design/05-checkpoint-budget-distribution.md --no-cache` | cold | NO-GO | the same `design/05` NO-GO |
  | two further cold runs | cold | BLOCKED | judge request failures (62 and 48 oracle atoms never asked) — infrastructure, not verdicts |

  Judge-answered cold samples carrying the `design/05` NO-GO: 3 of 3. The dangling-path
  warnings (`paths-resolve`) are the same in warm and cold runs — about forty of them, in
  designs 03, 05, 13 to 17 and 19 and in `goals/03`, naming files that no longer exist —
  so they are not what the cache hides. The cold run adds one error on top of them.
- **Candidate root causes (not established).** (a) `design/05`'s Verification section
  genuinely names no falsifying check and the cached PASS is stale. (b) The judge is
  unstable on that section — the rule-quality harness has a stability leg for exactly
  this. (c) The cache key omits something that changes a verdict: it covers the evidence
  text, not the file-system state that `core.dangling` reads.
- **Options (decision pending).** Re-judge `design/05` with the cache off and either fix
  its Verification section or record the judge as unstable on it; add a cold-cache run to
  the gate's own verification; decide whether a cached answer may ever stand in for a
  structural finding.
- **2026-12-14.** The Verification bullet now names the check: `INVARIANT_IDS` stays
  `INV-01`..`INV-06` until goals/03 WS-D records ablation grades; an id introduced from
  this allocation before then is the failure. A cold re-judge,
  `node tools/doc-verify/run.mjs check design/05-checkpoint-budget-distribution.md --no-cache`,
  returned PASS (69 artifacts, 74 semantic calls, 0 cache hits). The only design/05
  finding left is the pre-existing `paths-resolve` warning for
  `tests/journal-manifest.test.ts`. This does not close the entry: whether a warm
  cache may hide a later structural or semantic change is still open.

### Entry 4 — no manifest declares the DSH packages the test suite imports

- **Defect.** The root `package.json` declares no `@deepseek-ai/*` dependency and
  `packages/dsh-plugin/package.json` lists only the plugin's peers, yet the tests import
  DSH packages directly. They resolve only because `node_modules/@deepseek-ai` was linked
  by hand into the globally installed DSH tree. The design 21 branch adds a test helper,
  detached-session.ts under `tests/dsh-plugin/`, which imports
  `@deepseek-ai/dsh-session-data` and `@deepseek-ai/dsh-session-data-persisted` — neither a
  peer nor declared anywhere — so the plugin's declared peers no longer cover what its own
  tests import.
- **Where.** The new helper's imports, and the existing direct imports of cordis,
  dsh-compaction-basic, dsh-llm, dsh-session and dsh-token-meter in
  `tests/dsh-plugin/*.test.ts`; `packages/dsh-plugin/package.json`; the root
  `package.json` and `package-lock.json` (no `deepseek` entry).
- **Reproduction (by inspection, not run to failure).** On the developer host
  `node_modules/@deepseek-ai` held ten hand-made symlinks dated 2026-12-04 into the global
  DSH tree; `dsh-session-store`, `dsh-session-data` and `dsh-session-data-persisted` were
  absent until three more links were added, and `npm ci` alone does not provide any of
  them. The desktop worktree resolved the same imports through the plugin's own installed
  `node_modules`.
- **Options (decision pending).** Declare the test-only packages where the suite can see
  them (root devDependencies pinned to the runtime version, or plugin peers); or make the
  helper import nothing the plugin does not declare; or document the linking as a setup
  step.

### Entry 5 — design 21's profile composition row is false as written

- **Defect.** The third row of the Verification section of
  `design/21-dsh-0.3-compatibility.md` states that after `dsh plugin --profile <name> add`,
  `dsh --profile <name> --dump-config` shows `onto-compact-dsh` mounted and
  `compaction-basic` disabled. `add` installs the package as a plain dependency and mounts
  nothing: the package declares no `dsh.bundle`. A profile patch is what mounts it. A reader
  who follows the row concludes the plugin is mounted when it is not. The Goal clause
  "installs cleanly via `dsh plugin --profile <name> add`, and boots inside the `acp` and
  `dsh-tui` profiles" carries the same implication.
- **Where.** `design/21-dsh-0.3-compatibility.md`, its Goal section and the third row of its
  Verification section. The code is not at fault: `design/13-dsh-plugin.md` and
  `docs/modules/dsh-plugin/contract.md` (P-dsh-08) both state that the overlay inserts the
  plugin row and disables the base row.
- **Reproduction.** On `dsh 0.3.0-rc.1` with an isolated `DSH_HOME`, for each of the profiles
  `acp` and `dsh-tui`:

  | Step | Result |
  |---|---|
  | `dsh plugin --profile <name> add <abs path>/packages/dsh-plugin` | exit 0, warns `declares no dsh.bundle — installed as a plain dependency, not a profile layer` |
  | `dsh --profile <name> --dump-config` | exit 0, no `onto-compact` row, `compaction-basic` enabled |
  | the same dump after the profile's `cordis.patch.yml` disables `compaction-basic` and inserts the `onto-compact` row | exit 0, `compaction-basic` `disabled: true`, `onto-compact` row present |

- **Evaluating evidence.** The design 21 retro's evidence run on the developer host,
  2026-12-14. Its output is kept in the repository's local evidence directory, which is not
  under version control. The install smoke on the desktop evaluation host could not show
  this, because its arm overlays mount the plugin.
- **Impact.** None on behaviour. The check's text was wrong; the claim it was checking — the
  plugin composes into both profiles on this runtime — holds once the mount patch is applied.
- **Fix (closed).** A scoped amendment of the Goal clause and the composition row, with no
  decision changed: the row names the patch step and states what `add` alone yields. Landed
  in `f7b236a`. The check that would catch it again is the row itself, run as written.

### Entry 6 — no check has fired a compaction on DSH `0.3.0-rc.1`

- **Defect.** No check in `design/21-dsh-0.3-compatibility.md`, in the test suite, or in the
  install smoke triggers a compaction through a mounted plugin: the unit tests call the engine
  directly, and the headless boot used a placeholder credential and made no JEV call. Whether
  a compaction fires in a live session on this runtime is unproven. A forced-compaction probe
  was run on 2026-12-14 and produced no compaction; the cause was the probe's own settings,
  given below, so the gap is still open.
- **Where.** The five rows of design 21's Verification section, none of which triggers a
  compaction; `tests/dsh-plugin/engine-and-receipts.test.ts`, which asserts the listener list
  but not a triggered compaction; the install-smoke record on the desktop evaluation host.
- **Reproduction.** The probe of 2026-12-14, in the `0.3.0-rc.1` install-smoke image with the
  headless profile `onto-bench` and the formal arm-1 overlay with `thresholdRatio` 0.002 and
  `retainRatio` 0.0004: four sessions, no receipt line, no `compaction/*` event, empty stderr,
  no circuit-breaker error. In the session with a saved journal the metered context at the
  second step was about 15,100 tokens against a 2,000-token threshold, so pressure qualified,
  and `selectCompactableRange` then returned null: it walks the surface from the end until it
  has retained `floor((1,000,000 − 128,000) × 0.0004)` = 348 tokens, and the probe's surface
  was one large first user message followed by four small nodes worth about 270 tokens in all,
  so the walk reached the first compactable node. A null range makes `compactPressure` return
  with no event and no log line. The explanation is read from the installed source and the
  journal's node sizes; the installed function was not executed against the saved journal.
- **What the failure does not show.** Step pressure runs on the same code on both runtimes:
  `config.ts` and `region.ts` are byte-identical between `0.2.3-alpha.2` and `0.3.0-rc.1`, and
  `compactIfNeeded` and `compactPressure` are textually identical. The only
  automatic-compaction change is that the `agent/request` listener for model-switch compaction
  was folded into `agent/pre-step`; step pressure was already on `agent/pre-step` in
  `0.2.3-alpha.2`.
- **Evaluating evidence.** The probe's evidence directory on the desktop evaluation host,
  named 2026-12-14-dsh03-compaction-probe under the evaluation project's evidence directory
  and outside this repository, and the source comparison above, made on that host between the
  frozen `90ae2b1` checkout and the `cbe7761` worktree.
- **Impact.** A trial in which no compaction fires is invalid under the fail-closed Wave 1
  gate (owner ruling 2026-12-12), so a formal round is still the first place a firing
  compaction can be proven, and a failure there costs a wave. The probe's own failure cost
  four short sessions.
- **Options (decision pending).** (a) A corrected probe in the `0.3.0-rc.1` image before the
  formal run: the formal arm-1 overlay unchanged (`thresholdRatio` 0.064, `retainRatio`
  0.026, a 64,000-token threshold and a 22,672-token retained tail) and a session that crosses
  that threshold with many tool-call/result pairs, so the retained tail leaves a range; it
  passes when a receipt satisfies the launcher's receipt contract and carries `cards` greater
  than 0. (b) Rely on the next formal round's Wave 1 inspection alone. (c) A plugin-level test
  that mounts the plugin and fires `agent/pre-step` pressure against a stub LLM.
- **Fix (closed).** Option (a) was taken. The corrected probe of 2026-12-14 ran the formal
  arm-1 overlay unchanged and passed: evidence directory
  `2026-12-14-dsh03-compaction-probe-v2` under the evaluation project's evidence directory,
  two receipts with `cards: 10` each, and a journal carrying the `compaction/start`,
  `compaction/summary`, `compaction/end` bracket. The r14 formal round then fired 19
  compactions across five trials on DSH `0.3.0-rc.1`; every receipt is `outcome: committed`
  with `jev.path: typesafe`, none has `cards: 0`, and the Wave 1 gate passed with
  `failures: []` (binding fingerprint
  `83315420dfaf46378f0404549782a118c275235dd2408e5caaf6c9d4a4787ab4`). The totals were
  recomputed from the ten trials' receipt files and `scorecard.json` on 2026-12-14; both
  evidence directories are on the desktop evaluation host, outside this repository. Closed
  2026-12-14.

### Entry 7 — the repository's e2e treatment overlays do not enable the policy flags the formal receipt contract requires

- **Defect.** The treatment overlays in `eval/e2e/dsh/arms/` set no `workingFacts`,
  `extraNotes`, `steering` or `jevProbes`, and carry the 384k policy (`thresholdRatio` 0.384,
  `retainRatio` 0.16). The formal 64k arm overlays in the evaluation project set
  `workingFacts: true`, `extraNotes: true`, `steering: auto` and all three `jevProbes`, and
  carry `thresholdRatio` 0.064 and `retainRatio` 0.026. The launcher's
  `receipt_contract_failures` requires the policy flags and all three probes, so a receipt
  produced under the repository's overlay fails that contract.
- **Where.** `eval/e2e/dsh/arms/treatment-default.patch.yml` and
  `eval/e2e/dsh/arms/treatment-t4-glm54.patch.yml`; the evaluation project's
  `arms-64k-d18-19` overlays and `receipt_contract_failures` in its `run-formal-64k-r13.py`,
  all outside this repository.
- **Reproduction (by inspection, not run to failure).** Compare the two overlay sets for the
  keys above. No receipt exists for the repository's overlay, so the contract was not run
  against one.
- **Evaluating evidence.** The r14 probe preparation on 2026-12-14, which had to add the four
  flags to the repository's overlay to meet the contract.
- **Impact.** None on a formal round, which mounts the evaluation project's overlays. A reader
  of the repository would take its e2e arm overlay for the formal arm, and the e2e bench does
  not exercise the features the formal arms enable.
- **Options (decision pending).** (a) Bring the repository's overlays in line with the formal
  ones. (b) State the difference in `eval/e2e/dsh/README.md`. (c) Leave the two sets apart and
  record why.

### Entry 8 — INV-04 counts a `(refs: …)` parenthetical as boilerplate when its content nests parentheses two levels deep

- **Defect.** The iteration-3 amendment 2 of `design/03-checkpoint-output-contract.md` states
  that INV-04 measures the prose parentheticals only and that `(refs: …)` is excluded from
  the boilerplate share. Both scanners read the instinct line with two regular expressions
  that allow one level of nested parentheses, and a clause that nests two levels defeats
  both. (a) The refs strip does not match a `(refs: …)` parenthetical whose content holds a
  parenthesised group that itself contains parentheses — a call with a cast or a nested call,
  the commonest shape a code ref takes — so the refs text stays in the boilerplate string
  and is counted against the core; a line whose prose boilerplate is shorter than its core
  then trips INV-04 on its refs alone. (b) `BOILER_RE`, which finds where the boilerplate
  starts, does not match a first clause that nests two levels — in practice `(Why: …)` —
  and matches a later clause instead, so that clause's text is counted as core and the
  boilerplate share is understated.
- **Where.** `BOILER_RE` (line 77) and the refs regex (line 227) of
  `tests/checkpoint_invariant_scan.py`, and `BOILER_RE` (line 34) and the refs regex (line
  196) of `packages/dsh-plugin/src/invariants.ts`. The two scanners agree with each other,
  so this is a limit of the measurement itself and not a port disagreement.
- **Reproduction.** Apply `split_instinct_line` and a balanced-parenthesis reading to
  instinct lines r14 produced (strings read from the journals named below; each line is
  truncated here to its refs parenthetical). For (a):

  | Line | Core chars | Law: boiler chars (fires) | Balanced strip: boiler chars (fires) |
  |---|---:|---|---|
  | INST-C4-08, `… (refs: /app/doomgeneric/doomgeneric | memset(sprtemp, -1, sizeof(sprtemp)) | f7l7=-71)` | 298 | 310 (yes) | 224 (no) |
  | INST-C1-07, `… (refs: /app/doomgeneric/doomgeneric/my_stdlib.c | syscall3(SYS_write, 1, (long)&ch, 1))` | 213 | 159 (no) | 72 (no) |
  | INST-C5-01, `… (refs: case 0x0a: if (R[rt] === 0) wreg(rd, R[rs]); | wreg(rd, R[rs] === R[rt] ? (curPC + 8) / 0 : R[rd]))` | 265 | 469 (yes) | 363 (yes) |

  For (b), "corrected" starts the boilerplate at the first labelled clause whose parentheses
  close:

  | Line | First labelled clause | `BOILER_RE` starts at | Core chars, law → corrected | Boiler chars, law → corrected | Fires |
  |---|---|---|---|---|---|
  | INST-C2-08 | 255, `(Why:` | 347, `(Applies while:` | 347 → 255 | 142 → 234 | no → no |
  | INST-C4-02 | 292, `(Why:` | 380, `(Applies while:` | 380 → 292 | 152 → 240 | no → no |

- **Evaluating evidence.** The r14 formal-64k run on the desktop evaluation host (run id
  2026-12-14-dsh03-formal-64k-r14, plugin commit `cbe7761`). Re-running the scanner over the
  19 `compaction/summary` texts of its five compacting trials reproduces the receipts' own
  totals exactly — INV-03 = 28 and INV-04 = 38 — and gives INV-04 = 37 with the refs strip
  corrected and 37 with both corrections. The one verdict that changes is INST-C4-08 in
  make-doom-for-mips arm1, compaction `dc9dced9`, whose receipt records `INV-04: 2`. The
  two lines of the second table are in make-doom-for-mips arm2, in the summaries at journal
  seqs 792 and 1379, and change no total. A third line the one-level limit also skips,
  INST-C4-05 in the summary at seq 1379, is not a second-table case: its `(Why: …` clause is
  cut mid-parenthetical and never closes, so the law and a balanced reading both start the
  boilerplate at the clause after it. That evidence lives on that host outside this
  repository and is not under version control.
- **Impact.** 1 of r14's 38 INV-04 residuals is false; three further lines carry an
  overstated boilerplate length in the diagnostic, and two lines an understated one.
  INV-04 is soft: a residual is recorded and never aborts a compaction, so no compaction
  outcome changes. Re-scanning the 50 frozen checkpoint files the law scanner discovers
  with the corrected reading changes nothing: all 911 instinct lines in them read
  identically, no INV count changes, and the law's own counts equal the recorded baselines
  for all 47 (generation, checkpoint) pairs the baselines name. The evidence directory
  those files live in is local and not under version control.
- **Options (decision pending).** (a) Read the instinct line by a balanced-parenthesis scan
  in the law scanner and the port together — the first labelled clause that closes starts
  the boilerplate and the first refs parenthetical that closes is removed whole — keeping
  the parity spec green and re-scanning the frozen generations derived-not-edited. (b) Keep
  the scanner and constrain the authoring of `Why` and `refs` so that they never nest
  parentheses. (c) Accept the limitation and record it.

### Entry 9 — the plugin receipt records invariant counts without the lines that tripped them

- **Defect.** `PluginReceipt.invariants` holds one count per invariant.
  `scanCheckpointInvariants` also returns `diagnostics` — the line behind each count — and the
  plugin writes them only to `ctx.logger.warn`. A headless trial has no log exporter, so the
  lines leave with the container: a forensic auditor reading
  `onto-compact-receipts.jsonl` can see that INV-03 tripped five times and not which instinct
  lines those were, unless the journal's `compaction/summary` text is decoded and the scanner
  re-run. The same receipt already carries the lines for the other drop class,
  `probeActivity.workingFactsLintDrops`, capped at ten.
- **Where.** `packages/dsh-plugin/src/receipt.ts` (line 141, `invariants: Record<InvariantId,
  number>`); `packages/dsh-plugin/src/index.ts` (lines 833–843, soft residuals logged and not
  recorded); `scanCheckpointInvariants` in `packages/dsh-plugin/src/invariants.ts`.
- **Reproduction.** Any r14 receipt with a non-zero soft count — for example the second
  receipt of make-doom-for-mips arm1, `invariants: {INV-01: 0, INV-02: 0, INV-03: 5, INV-04:
  1, INV-05: 0, INV-06: 0}` — has no field naming a line. Decoding that trial's journal and
  re-running the scanner recovers them: five scopeless instinct lines and one line whose
  boilerplate exceeds its core. That re-run is also what exposed entry 8.
- **Evaluating evidence.** The r14 formal-64k run named above, whose 19 receipts total
  INV-03 = 28 and INV-04 = 38. The evidence is on the desktop evaluation host, outside this
  repository.
- **Impact.** Audit cost only; no compaction decision reads the diagnostics. Entry 8 went
  unseen through the receipt pass of the r14 audit and surfaced only when the scanner was
  re-run over the summaries.
- **Options (decision pending).** (a) Add a capped `invariantDiagnostics` field to the receipt,
  at most ten lines per invariant, in the shape `workingFactsLintDrops` already uses. (b) Leave
  the receipt unchanged and record the re-run as the audit method for soft residuals.

## Verification

- **An entry's reproduction is the check on its claim.** Entry 1's claim is false exactly
  when the reproduction above prints an evidence-side token for either dotted string;
  Entry 2's claim is false exactly when the mutations sweep reports `hit: true` for
  `spine-roots-do-work`; Entry 8's claim is false exactly when `split_instinct_line` returns
  the balanced-strip boilerplate length for each of the three lines in its first table and
  starts the boilerplate at the first labelled clause that closes for each of the two lines
  in its second. An entry is closed only when its reproduction stops showing the defect,
  and the closing line names the commit that made it stop.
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
