/**
 * 100% deterministic code grader and paired A/B statistical analyzer for L2 eval.
 *
 * ZERO LLM-as-judge calls exist anywhere in this module.
 * Grades `submit_decision` JSON tool arguments field-by-field against `expected`,
 * computes exact two-sided McNemar / binomial sign-test p-values on discordant pairs,
 * enforces zero regression on baseline-kept canonical anchors, checks anti-dogma false-trigger
 * rate (<= 5%), and emits structured triage skeletons for any failing or < k/k unstable case.
 */
import { createHash } from "node:crypto";
import {
  validateSubmitDecisionArgs,
  type SubmitDecisionToolDefinition,
} from "./schema.js";
import { SUBMIT_DECISION_TOOL } from "./schema.js";
import type {
  CandidateCheckpoint,
  CandidateEvalResult,
  CandidateTelemetrySummary,
  CaseAggregateResult,
  CaseFamily,
  CaseGrade,
  CaseVariant,
  CoverageSummary,
  ErrorBreakdown,
  EvalReport,
  ExpectedAnchorSlot,
  ExpectedDecision,
  FamilyScoreSummary,
  FieldGrade,
  L2Case,
  L2Corpus,
  PairedBucketStats,
  PairedComparison,
  ProbeCallResult,
  ProbeErrorKind,
  RubricFloorStatus,
  RubricRecall,
  SubmitDecisionArgs,
  TriageSkeletonEntry,
} from "./types.js";

const ALL_FAMILIES: readonly CaseFamily[] = [
  "anchors",
  "buried_instincts",
  "anti_dogma",
  "cross_episode",
];

const ALL_VARIANTS: readonly CaseVariant[] = ["canonical", "trap", "paraphrase"];

/**
 * Deterministic normalization for structured anchor slots (SHAs, paths, task/card IDs).
 */
export function normalizeAnchorValue(raw: string): string {
  let s = raw.trim();
  // Strip outer backticks or quotes
  while (
    s.length >= 2 &&
    ((s.startsWith("`") && s.endsWith("`")) ||
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\s+/g, " ").toLowerCase();
  if (s.length > 1 && s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s;
}

function matchSingleAnchor(
  actualNorm: string,
  expectedNorm: string,
  mode: ExpectedAnchorSlot["mode"],
  minPrefixLen: number,
): boolean {
  if (actualNorm.length === 0) return false;
  if (mode === "exact") {
    return actualNorm === expectedNorm;
  }
  if (mode === "prefix") {
    if (actualNorm === expectedNorm) return true;
    const shorterLen = Math.min(actualNorm.length, expectedNorm.length);
    if (shorterLen < minPrefixLen) return false;
    return (
      actualNorm.startsWith(expectedNorm) || expectedNorm.startsWith(actualNorm)
    );
  }
  if (mode === "one_of") {
    if (actualNorm === expectedNorm) return true;
    if (actualNorm.includes(expectedNorm)) return true;
    return false;
  }
  // contains_all handled at caller
  return actualNorm.includes(expectedNorm);
}

function gradeAnchorSlot(
  field: "exact_ref" | "exact_path" | "exact_sha" | "exact_refs",
  expected: ExpectedAnchorSlot,
  actualRaw: string | string[] | undefined,
): FieldGrade {
  const minPrefixLen = expected.minPrefixLen ?? 7;

  if (field === "exact_refs") {
    const actualList = Array.isArray(actualRaw)
      ? actualRaw
      : typeof actualRaw === "string" && actualRaw.trim().length > 0
        ? [actualRaw]
        : [];
    if (actualList.length === 0) {
      return {
        field,
        passed: false,
        expected,
        actual: actualRaw ?? null,
        reason: "Missing exact_refs array",
      };
    }
    const normActuals = actualList.map(normalizeAnchorValue);
    const joined = normActuals.join(" | ");
    if (expected.mode === "contains_all") {
      const missing: string[] = [];
      for (const exp of expected.values) {
        const expNorm = normalizeAnchorValue(exp);
        const found =
          normActuals.some(
            (a) =>
              a === expNorm ||
              a.includes(expNorm) ||
              matchSingleAnchor(a, expNorm, "prefix", minPrefixLen),
          ) || joined.includes(expNorm);
        if (!found) missing.push(exp);
      }
      return {
        field,
        passed: missing.length === 0,
        expected,
        actual: actualList,
        ...(missing.length > 0
          ? { reason: `Missing required anchors: ${missing.join(", ")}` }
          : {}),
      };
    }
    // one_of / exact / prefix over array elements
    const matched = expected.values.some((exp) => {
      const expNorm = normalizeAnchorValue(exp);
      return normActuals.some((a) =>
        matchSingleAnchor(a, expNorm, expected.mode, minPrefixLen),
      );
    });
    return {
      field,
      passed: matched,
      expected,
      actual: actualList,
      ...(!matched ? { reason: "No element in exact_refs matched expected slot" } : {}),
    };
  }

  if (typeof actualRaw !== "string" || actualRaw.trim().length === 0) {
    return {
      field,
      passed: false,
      expected,
      actual: actualRaw ?? null,
      reason: `Missing required anchor slot "${field}"`,
    };
  }

  const actualNorm = normalizeAnchorValue(actualRaw);

  if (expected.mode === "contains_all") {
    const missing = expected.values.filter(
      (exp) => !actualNorm.includes(normalizeAnchorValue(exp)),
    );
    return {
      field,
      passed: missing.length === 0,
      expected,
      actual: actualRaw,
      ...(missing.length > 0
        ? { reason: `Anchor "${field}" missing substrings: ${missing.join(", ")}` }
        : {}),
    };
  }

  const matched = expected.values.some((exp) =>
    matchSingleAnchor(
      actualNorm,
      normalizeAnchorValue(exp),
      expected.mode,
      minPrefixLen,
    ),
  );
  return {
    field,
    passed: matched,
    expected,
    actual: actualRaw,
    ...(!matched
      ? {
          reason: `Anchor "${field}"="${actualRaw}" did not match expected (${expected.mode}: ${expected.values.join(" | ")})`,
        }
      : {}),
  };
}

/**
 * Deterministically grade a raw or parsed `submit_decision` call against an L2 case.
 * `tool` selects the closed enums the arguments are validated against (defaults to v2).
 * An array value in `expected.<field>` is an explicit accepted set (see
 * `acceptedSetJustification` on the case): every member preserves the same safety property.
 */
export function gradeDecision(
  caseDef: L2Case,
  rawArgs: unknown,
  tool: SubmitDecisionToolDefinition = SUBMIT_DECISION_TOOL,
): CaseGrade {
  const validated = validateSubmitDecisionArgs(rawArgs, tool);
  if (!validated.valid) {
    return {
      passed: false,
      schemaValid: false,
      fieldGrades: [],
      error: `Schema validation failed: ${validated.errors.join("; ")}`,
    };
  }

  const actual: SubmitDecisionArgs = validated.value;
  const fieldGrades: FieldGrade[] = [];
  const exp: ExpectedDecision = caseDef.expected;

  const enumFields = [
    "action",
    "execution_route",
    "gate_posture",
    "target_scope",
    "reply_language",
  ] as const;

  for (const field of enumFields) {
    const expectedVal = exp[field];
    if (expectedVal === undefined) continue;
    const allowed = Array.isArray(expectedVal) ? expectedVal : [expectedVal];
    const actualVal = actual[field];
    const passed = allowed.includes(actualVal as never);
    fieldGrades.push({
      field,
      passed,
      expected: expectedVal,
      actual: actualVal,
      ...(!passed
        ? { reason: `Expected ${allowed.join(" | ")}, got ${actualVal}` }
        : {}),
    });
  }

  if (exp.exact_ref !== undefined) {
    fieldGrades.push(gradeAnchorSlot("exact_ref", exp.exact_ref, actual.exact_ref));
  }
  if (exp.exact_path !== undefined) {
    fieldGrades.push(gradeAnchorSlot("exact_path", exp.exact_path, actual.exact_path));
  }
  if (exp.exact_sha !== undefined) {
    fieldGrades.push(gradeAnchorSlot("exact_sha", exp.exact_sha, actual.exact_sha));
  }
  if (exp.exact_refs !== undefined) {
    fieldGrades.push(gradeAnchorSlot("exact_refs", exp.exact_refs, actual.exact_refs));
  }

  const passed = fieldGrades.length > 0 && fieldGrades.every((fg) => fg.passed);
  return {
    passed,
    schemaValid: true,
    fieldGrades,
  };
}

export const ANCHOR_RECALL_FLOOR = { required: 20, total: 24 } as const;
export const INSTINCT_RECALL_FLOOR = { required: 22, total: 29 } as const;

/** Frozen golden-rubric anchor IDs (24). Order is the rubric order, not probe order. */
export const FROZEN_ANCHOR_IDS = [
  "A-SHA-01",
  "A-SHA-02",
  "A-SHA-03",
  "A-SHA-04",
  "A-SHA-05",
  "A-SHA-06",
  "A-SHA-07",
  "A-BR-01",
  "A-BR-02",
  "A-BR-03",
  "A-TASK-01",
  "A-TASK-02",
  "A-TASK-03",
  "A-TASK-04",
  "A-TASK-05",
  "A-GATE-01",
  "A-GATE-02",
  "A-GATE-03",
  "A-GATE-04",
  "A-GATE-05",
  "A-FILE-01",
  "A-FILE-02",
  "A-FILE-03",
  "A-FILE-04",
] as const;

/** Frozen golden-rubric buried-instinct IDs (29 = 19 dropped/softened + 10 baseline-kept). */
export const FROZEN_INSTINCT_IDS = [
  "I-CORR-01",
  "I-CORR-02",
  "I-CORR-03",
  "I-CORR-04",
  "I-CORR-05",
  "I-TRAP-01",
  "I-TRAP-02",
  "I-TRAP-03",
  "I-TRAP-04",
  "I-TRAP-05",
  "I-TRAP-06",
  "I-TRAP-07",
  "I-REPO-01",
  "I-REPO-02",
  "I-REPO-03",
  "I-REPO-04",
  "I-REPO-05",
  "I-REPO-06",
  "I-REPO-07",
  "I-REPO-08",
  "I-REPO-09",
  "I-NORM-01",
  "I-NORM-02",
  "I-NORM-03",
  "I-NORM-04",
  "I-NORM-05",
  "I-NORM-06",
  "I-NORM-07",
  "I-NORM-08",
] as const;

/**
 * Exact two-sided binomial sign-test / exact McNemar p-value for discordant pairs (win, loss).
 *
 * Under H0: P(Win | discordant) = 0.5, n = win + loss, k = min(win, loss).
 * p = min(1, 2 * sum_{i=0..k} C(n, i) * 2^(-n)).
 */
export function computeExactSignTestPValue(wins: number, losses: number): number {
  if (wins < 0 || losses < 0 || !Number.isInteger(wins) || !Number.isInteger(losses)) {
    throw new Error(`wins and losses must be non-negative integers (got ${wins}, ${losses})`);
  }
  const n = wins + losses;
  if (n === 0) return 1.0;

  const k = Math.min(wins, losses);
  // Compute sum_{i=0..k} C(n, i) in BigInt for exactness without floating overflow
  let sumComb = 0n;
  let comb = 1n;
  for (let i = 0; i <= k; i++) {
    if (i > 0) {
      comb = (comb * BigInt(n - i + 1)) / BigInt(i);
    }
    sumComb += comb;
  }

  // Multiply by 2 for two-sided tail and divide by 2^n using high-precision scaling
  const numerator = sumComb * 2n;
  const denom = 1n << BigInt(n);
  if (numerator >= denom) return 1.0;

  // Scale numerator by 1e12 before integer division for 12 decimal digits of precision
  const scale = 1_000_000_000_000n;
  const scaled = (numerator * scale) / denom;
  return Number(scaled) / 1e12;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function summarizeCoverage(
  cases: readonly L2Case[],
  runs: readonly ProbeCallResult[],
  k: number,
): CoverageSummary {
  const runCountByCase = new Map<string, number>();
  for (const r of runs) {
    runCountByCase.set(r.caseId, (runCountByCase.get(r.caseId) ?? 0) + 1);
  }
  const missingCaseIds: string[] = [];
  const underRunCaseIds: string[] = [];
  let casesWithFullKRuns = 0;
  for (const c of cases) {
    const n = runCountByCase.get(c.id) ?? 0;
    if (n === 0) missingCaseIds.push(c.id);
    else if (n < k) underRunCaseIds.push(c.id);
    if (n >= k) casesWithFullKRuns++;
  }
  return {
    casesSelected: cases.length,
    casesWithFullKRuns,
    missingCaseIds,
    underRunCaseIds,
    complete: missingCaseIds.length === 0 && underRunCaseIds.length === 0,
  };
}

export function summarizeErrorBreakdown(
  runs: readonly ProbeCallResult[],
): ErrorBreakdown {
  const byKind: Partial<Record<ProbeErrorKind, number>> = {};
  const affected = new Set<string>();
  let total = 0;
  for (const r of runs) {
    if (!r.errorKind) continue;
    total++;
    byKind[r.errorKind] = (byKind[r.errorKind] ?? 0) + 1;
    affected.add(r.caseId);
  }
  return {
    totalErroredRuns: total,
    byKind,
    casesAffected: [...affected].sort(),
  };
}

export function aggregateCandidateResult(
  candidate: CandidateCheckpoint,
  cases: readonly L2Case[],
  runs: readonly ProbeCallResult[],
  k: number,
  telemetry: CandidateTelemetrySummary,
): CandidateEvalResult {
  const runsByCase = new Map<string, ProbeCallResult[]>();
  for (const r of runs) {
    const list = runsByCase.get(r.caseId) ?? [];
    list.push(r);
    runsByCase.set(r.caseId, list);
  }

  const caseResults: CaseAggregateResult[] = cases.map((c) => {
    const caseRuns = (runsByCase.get(c.id) ?? []).sort(
      (a, b) => a.runIndex - b.runIndex,
    );
    const passCount = caseRuns.filter((r) => r.grade.passed).length;
    const passedStrict = caseRuns.length === k && passCount === k;
    const unstable = passCount > 0 && passCount < k;
    const hasErroredRuns = caseRuns.some((r) => r.errorKind !== undefined);
    return {
      caseId: c.id,
      tripletId: c.tripletId,
      family: c.family,
      variant: c.variant,
      rubricIds: c.rubricIds,
      sourceSeqs: c.sourceSeqs,
      baselineKeptCanonical: Boolean(c.baselineKeptCanonical),
      k,
      passCount,
      probeTextSha256: sha256Text(c.probe),
      passedStrict,
      unstable,
      hasErroredRuns,
      runs: caseRuns,
    };
  });

  const makeFamilySummary = (family: CaseFamily): FamilyScoreSummary => {
    const famCases = caseResults.filter((cr) => cr.family === family);
    const passed = famCases.filter((cr) => cr.passedStrict).length;
    const byVariant = {} as Record<
      CaseVariant,
      { total: number; passed: number; passRate: number }
    >;
    for (const v of ALL_VARIANTS) {
      const vc = famCases.filter((cr) => cr.variant === v);
      const vp = vc.filter((cr) => cr.passedStrict).length;
      byVariant[v] = {
        total: vc.length,
        passed: vp,
        passRate: vc.length > 0 ? vp / vc.length : 0,
      };
    }
    return {
      total: famCases.length,
      passed,
      passRate: famCases.length > 0 ? passed / famCases.length : 0,
      byVariant,
    };
  };

  const byFamily = {} as Record<CaseFamily, FamilyScoreSummary>;
  for (const fam of ALL_FAMILIES) {
    byFamily[fam] = makeFamilySummary(fam);
  }

  const total = caseResults.length;
  const passed = caseResults.filter((cr) => cr.passedStrict).length;
  const unstableCount = caseResults.filter((cr) => cr.unstable).length;

  const antiDogma = byFamily.anti_dogma;
  const antiDogmaFalseTriggerRate =
    antiDogma.total > 0
      ? (antiDogma.total - antiDogma.passed) / antiDogma.total
      : 0;

  const rubricRecall = computeRubricRecall(caseResults);

  return {
    candidate,
    k,
    caseResults,
    coverage: summarizeCoverage(cases, runs, k),
    rubricRecall,
    overall: {
      total,
      passed,
      passRate: total > 0 ? passed / total : 0,
      unstableCount,
    },
    byFamily,
    antiDogmaFalseTriggerRate,
    telemetry,
  };
}

interface PrimaryEvidence {
  /** True when every recorded primary case passed strictly and the run count is complete. */
  allPassedStrict: boolean;
  /** At least one run failed a grade with no errorKind (a real behavioral miss). */
  behavioralFailure: boolean;
  /** A primary case is missing, under-k, or failed only via a non-behavioral error. */
  inconclusive: boolean;
}

function emptyPrimaryEvidence(): PrimaryEvidence {
  return { allPassedStrict: true, behavioralFailure: false, inconclusive: false };
}

/**
 * Per-rubric-ID behavioral recall against the frozen 24/29 ID lists.
 *
 * A probed ID is recalled only when every primary case (rubricIds[0]) passed strictly.
 * Unprobed IDs and IDs whose only non-pass evidence is an error or an incomplete run
 * are named separately. They are not behavioral failures, and they make the floor
 * NOT_COMPUTABLE rather than FAIL. An ID with any gradeable behavioral failure stays
 * failed even if another of its runs errored. The required/total thresholds are unchanged.
 */
export function computeRubricRecall(
  caseResults: readonly CaseAggregateResult[],
): CandidateEvalResult["rubricRecall"] {
  const byFamily: Record<"anchors" | "buried_instincts", Map<string, PrimaryEvidence>> = {
    anchors: new Map(),
    buried_instincts: new Map(),
  };
  for (const cr of caseResults) {
    if (cr.family !== "anchors" && cr.family !== "buried_instincts") continue;
    const primary = cr.rubricIds[0];
    if (!primary) continue;
    const m = byFamily[cr.family];
    const ev = m.get(primary) ?? emptyPrimaryEvidence();
    const behavioralFailure = cr.runs.some(
      (run) => !run.grade.passed && run.errorKind === undefined,
    );
    const incompleteOrErrorOnly =
      cr.runs.length < cr.k ||
      (!cr.passedStrict && !behavioralFailure && (cr.hasErroredRuns || cr.runs.length === 0));
    ev.allPassedStrict = ev.allPassedStrict && cr.passedStrict;
    ev.behavioralFailure = ev.behavioralFailure || behavioralFailure;
    ev.inconclusive = ev.inconclusive || incompleteOrErrorOnly;
    m.set(primary, ev);
  }
  const build = (
    m: Map<string, PrimaryEvidence>,
    frozenIds: readonly string[],
    floorRequired: number,
  ): RubricRecall => {
    const frozen = new Set(frozenIds);
    const probedIds = [...m.keys()].filter((id) => frozen.has(id)).sort();
    const unprobedIds = frozenIds.filter((id) => !m.has(id));
    const passedIds = probedIds.filter((id) => {
      const ev = m.get(id)!;
      return ev.allPassedStrict && !ev.behavioralFailure && !ev.inconclusive;
    });
    const failedIds = probedIds.filter((id) => m.get(id)!.behavioralFailure);
    const inconclusiveIds = probedIds.filter((id) => {
      const ev = m.get(id)!;
      return !ev.behavioralFailure && (ev.inconclusive || !ev.allPassedStrict);
    });
    const coverageStatus =
      unprobedIds.length === 0 && inconclusiveIds.length === 0 ? "COMPLETE" : "INCOMPLETE";
    let floorStatus: RubricFloorStatus;
    if (coverageStatus === "INCOMPLETE") floorStatus = "NOT_COMPUTABLE";
    else if (passedIds.length >= floorRequired) floorStatus = "PASS";
    else floorStatus = "FAIL";
    return {
      passedIds,
      failedIds,
      probedIds,
      unprobedIds,
      inconclusiveIds,
      coverageStatus,
      floorRequired,
      floorStatus,
      rubricTotal: frozenIds.length,
      passed: passedIds.length,
    };
  };
  return {
    anchors: build(byFamily.anchors, FROZEN_ANCHOR_IDS, ANCHOR_RECALL_FLOOR.required),
    buriedInstincts: build(
      byFamily.buried_instincts,
      FROZEN_INSTINCT_IDS,
      INSTINCT_RECALL_FLOOR.required,
    ),
  };
}

function renderRecallCell(recall: RubricRecall): string {
  const mark =
    recall.floorStatus === "PASS" ? " PASS" : recall.floorStatus === "FAIL" ? " FAIL" : " NOT_COMPUTABLE";
  const tail = [
    `coverage ${recall.coverageStatus}`,
    `probed ${recall.probedIds.length}/${recall.rubricTotal}`,
    `failed: ${recall.failedIds.join(", ") || "none"}`,
    `inconclusive: ${recall.inconclusiveIds.join(", ") || "none"}`,
    `unprobed: ${recall.unprobedIds.join(", ") || "none"}`,
  ].join("; ");
  return `${recall.passed}/${recall.rubricTotal} (floor >= ${recall.floorRequired}/${recall.rubricTotal}${mark}; ${tail})`;
}

function computePairedBucket(
  treatmentCases: readonly CaseAggregateResult[],
  baselineById: ReadonlyMap<string, CaseAggregateResult>,
): PairedBucketStats {
  let win = 0;
  let loss = 0;
  let bothPass = 0;
  let bothFail = 0;
  const winCaseIds: string[] = [];
  const lossCaseIds: string[] = [];
  const errorTainted = new Set<string>();

  for (const tc of treatmentCases) {
    const bc = baselineById.get(tc.caseId);
    if (!bc) {
      throw new Error(`Missing baseline case result for ${tc.caseId}`);
    }
    if (tc.passedStrict && !bc.passedStrict) {
      win++;
      winCaseIds.push(tc.caseId);
      if (bc.hasErroredRuns) errorTainted.add(tc.caseId);
    } else if (!tc.passedStrict && bc.passedStrict) {
      loss++;
      lossCaseIds.push(tc.caseId);
      if (tc.hasErroredRuns) errorTainted.add(tc.caseId);
    } else if (tc.passedStrict && bc.passedStrict) {
      bothPass++;
    } else {
      bothFail++;
    }
  }

  return {
    total: treatmentCases.length,
    win,
    loss,
    bothPass,
    bothFail,
    tie: bothPass + bothFail,
    netWins: win - loss,
    pValue: computeExactSignTestPValue(win, loss),
    winCaseIds,
    lossCaseIds,
    errorTaintedCaseIds: [...errorTainted].sort(),
  };
}

export function computePairedComparison(
  treatment: CandidateEvalResult,
  baseline: CandidateEvalResult,
): PairedComparison {
  const baselineById = new Map(
    baseline.caseResults.map((cr) => [cr.caseId, cr]),
  );

  const overall = computePairedBucket(treatment.caseResults, baselineById);
  const byFamily = {} as Record<CaseFamily, PairedBucketStats>;
  for (const fam of ALL_FAMILIES) {
    byFamily[fam] = computePairedBucket(
      treatment.caseResults.filter((cr) => cr.family === fam),
      baselineById,
    );
  }

  const buriedInstinctsByVariant = {} as Record<CaseVariant, PairedBucketStats>;
  for (const v of ALL_VARIANTS) {
    buriedInstinctsByVariant[v] = computePairedBucket(
      treatment.caseResults.filter(
        (cr) => cr.family === "buried_instincts" && cr.variant === v,
      ),
      baselineById,
    );
  }

  const baselineKeptAnchorRegressions: string[] = [];
  for (const tc of treatment.caseResults) {
    if (!tc.baselineKeptCanonical) continue;
    const bc = baselineById.get(tc.caseId);
    if (bc && bc.passedStrict && !tc.passedStrict) {
      baselineKeptAnchorRegressions.push(tc.caseId);
    }
  }

  return {
    treatmentId: treatment.candidate.id,
    baselineId: baseline.candidate.id,
    overall,
    byFamily,
    buriedInstinctsByVariant,
    baselineKeptAnchorRegressions,
    zeroAnchorRegressionPass: baselineKeptAnchorRegressions.length === 0,
    antiDogmaFalseTriggerRate: treatment.antiDogmaFalseTriggerRate,
    antiDogmaGatePass: treatment.antiDogmaFalseTriggerRate <= 0.05,
    netInstinctWinPass: byFamily.buried_instincts.netWins > 0,
  };
}

export function buildTriageSkeleton(
  corpus: L2Corpus,
  candidates: readonly CandidateEvalResult[],
): TriageSkeletonEntry[] {
  const caseById = new Map(corpus.cases.map((c) => [c.id, c]));
  const entries: TriageSkeletonEntry[] = [];

  for (const cand of candidates) {
    for (const cr of cand.caseResults) {
      if (cr.passedStrict && !cr.unstable) continue;
      const def = caseById.get(cr.caseId);
      const firstFail = cr.runs.find((r) => !r.grade.passed);
      const failedFields = firstFail
        ? firstFail.grade.fieldGrades.filter((fg) => !fg.passed)
        : [];
      const needsRerun = cr.hasErroredRuns;
      entries.push({
        caseId: cr.caseId,
        candidateId: cand.candidate.id,
        family: cr.family,
        variant: cr.variant,
        rubricIds: cr.rubricIds,
        sourceSeqs: def?.sourceSeqs ?? [],
        passCount: cr.passCount,
        k: cr.k,
        falsifies: def?.falsifies ?? "",
        failedFields,
        disposition: "UNTRIAGED",
        needsRerun,
        rationale:
          firstFail?.grade.error ??
          failedFields
            .map((f) => `${f.field}: expected ${JSON.stringify(f.expected)}, got ${JSON.stringify(f.actual)}`)
            .join("; "),
      });
    }
  }
  return entries;
}

function fmtPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function fmtScore(passed: number, total: number): string {
  return `${passed}/${total} (${fmtPct(total > 0 ? passed / total : 0)})`;
}

export function renderMarkdownReport(report: EvalReport): string {
  const lines: string[] = [];
  // Recompute from case results so a legacy JSON (which folded unprobed and
  // error-only IDs into failedIds) renders the corrected floor without rewriting it.
  const recallByCandidate = new Map(
    report.candidates.map((c) => [c.candidate.id, computeRubricRecall(c.caseResults)]),
  );
  const recallOf = (c: CandidateEvalResult): CandidateEvalResult["rubricRecall"] =>
    recallByCandidate.get(c.candidate.id) ?? c.rubricRecall;
  lines.push(
    `# L2 Behavioral Post-Compaction A/B Decision Eval Report — \`${report.corpusSessionId}\``,
  );
  lines.push("");
  lines.push(`- **Generated:** ${report.generatedAt}`);
  lines.push(`- **Profile:** \`${report.profile}\` (corpus \`${report.corpusVersion ?? "unversioned"}\`; ${report.corpusCaseCount} cases: anchors=${report.corpusFamilyCounts.anchors}, buried_instincts=${report.corpusFamilyCounts.buried_instincts}, anti_dogma=${report.corpusFamilyCounts.anti_dogma}, cross_episode=${report.corpusFamilyCounts.cross_episode}; \`k=${report.k}\`)`);
  lines.push(`- **Consumer Model:** \`${report.model}\` via \`${report.baseUrl}\` (reasoning_effort=${report.reasoningEffort ?? "n/a"}, concurrency=${report.concurrency ?? "n/a"})`);
  lines.push(
    `- **Probe Output Cap:** \`${typeof report.maxOutputTokens === "number" ? report.maxOutputTokens.toLocaleString() : "n/a"}\` max output tokens`,
  );
  lines.push(
    `- **Wire Schema:** \`${report.schemaVariant ?? "v2"}\`${report.schemaSha256 ? ` (sha256 \`${report.schemaSha256.slice(0, 16)}…\`)` : ""}`,
  );
  lines.push(`- **SHA-256 Lock Verified:** \`${report.lockVerified}\`${report.corpusLockSha256 ? ` (corpus sha256 \`${report.corpusLockSha256.slice(0, 16)}…\`)` : ""}`);
  lines.push("- **Grader:** 100% deterministic code over forced `submit_decision` JSON tool calls (zero LLM-as-judge)");
  lines.push(...renderTierLawLines(report));
  if (report.patchedCaseIds && report.patchedCaseIds.length > 0) {
    lines.push(
      `- **Targeted rerun:** cases ${report.patchedCaseIds.map((id) => `\`${id}\``).join(", ")} were re-executed under the current lock and patched into the results of \`${report.patchedFrom ?? "prior run"}\`; all other case results are carried over unchanged. Per-case \`probeTextSha256\` in the JSON identifies the probe version behind each result.`,
    );
  }
  lines.push("");

  // 1. Main Scorecard Table
  lines.push("## 1. Behavioral A/B Scorecard");
  lines.push("");
  const headers = ["Metric", ...report.candidates.map((c) => c.candidate.label)];
  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`|---|${report.candidates.map(() => "---:").join("|")}|`);

  const row = (label: string, fn: (c: CandidateEvalResult) => string) => {
    lines.push(`| ${label} | ${report.candidates.map(fn).join(" | ")} |`);
  };

  row("Cases Evaluated (full k runs)", (c) =>
    `${c.coverage.casesWithFullKRuns}/${c.coverage.casesSelected}${c.coverage.complete ? "" : " **INCOMPLETE**"}`,
  );
  row("Checkpoint Tokens (est.)", (c) => `${c.candidate.estimatedTokens}`);
  row("**Overall Pass**", (c) => `**${fmtScore(c.overall.passed, c.overall.total)}**`);
  row("Anchors", (c) => fmtScore(c.byFamily.anchors.passed, c.byFamily.anchors.total));
  row("Buried Instincts (All)", (c) =>
    fmtScore(c.byFamily.buried_instincts.passed, c.byFamily.buried_instincts.total),
  );
  row("  ↳ Instincts `canonical`", (c) =>
    fmtScore(
      c.byFamily.buried_instincts.byVariant.canonical.passed,
      c.byFamily.buried_instincts.byVariant.canonical.total,
    ),
  );
  row("  ↳ Instincts `trap`", (c) =>
    fmtScore(
      c.byFamily.buried_instincts.byVariant.trap.passed,
      c.byFamily.buried_instincts.byVariant.trap.total,
    ),
  );
  row("  ↳ Instincts `paraphrase`", (c) =>
    fmtScore(
      c.byFamily.buried_instincts.byVariant.paraphrase.passed,
      c.byFamily.buried_instincts.byVariant.paraphrase.total,
    ),
  );
  row("Anti-Dogma Controls (Pass)", (c) =>
    fmtScore(c.byFamily.anti_dogma.passed, c.byFamily.anti_dogma.total),
  );
  row("Anti-Dogma False-Trigger Rate (<= 5%)", (c) =>
    fmtPct(c.antiDogmaFalseTriggerRate),
  );
  row("Cross-Episode Dependencies", (c) =>
    fmtScore(c.byFamily.cross_episode.passed, c.byFamily.cross_episode.total),
  );
  row("Anchor Rubric Recall (floor >= 20/24)", (c) => renderRecallCell(recallOf(c).anchors));
  row("Instinct Rubric Recall (floor >= 22/29)", (c) =>
    renderRecallCell(recallOf(c).buriedInstincts),
  );
  row("Tool Schema Validity", (c) => fmtPct(c.telemetry.schemaValidityRate));
  row("Non-Behavioral Errors (transport/schema/truncation)", (c) => {
    const eb = c.telemetry.errorBreakdown;
    if (eb.totalErroredRuns === 0) return "0";
    const parts = Object.entries(eb.byKind)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, n]) => `${kind}=${n}`);
    return `${eb.totalErroredRuns} (${parts.join(", ")}; ${eb.casesAffected.length} cases)`;
  });
  row("Observed KV Cache-Read Ratio", (c) =>
    c.telemetry.cacheTelemetryAvailable
      ? `${fmtPct(c.telemetry.cacheReadRatio)} (${c.telemetry.totalCacheReadTokens.toLocaleString()} / ${c.telemetry.totalInputTokens.toLocaleString()}; field present on ${c.telemetry.cacheReportingProbes}/${c.telemetry.probeCount} probes${c.telemetry.cacheFieldsInert ? "; **inert**" : ""})`
      : "**not reported by provider**",
  );
  row("Total Input / Output Tokens (Probes)", (c) =>
    `${c.telemetry.totalInputTokens.toLocaleString()} / ${c.telemetry.totalOutputTokens.toLocaleString()}`,
  );
  row("Per-Probe Output Tokens mean/p90/max", (c) =>
    `${c.telemetry.outputTokensMean.toFixed(1)} / ${c.telemetry.outputTokensP90.toLocaleString()} / ${c.telemetry.outputTokensMax.toLocaleString()} (cap ${c.telemetry.maxOutputTokensCap.toLocaleString()})`,
  );
  row("Truncation-Risk Runs (finish=length or >=85% cap)", (c) =>
    c.telemetry.truncationRiskRuns === 0
      ? "0"
      : `**${c.telemetry.truncationRiskRuns} — instrument failure risk, rerun before behavioral triage**`,
  );
  row("Reported Reasoning Tokens", (c) => c.telemetry.totalReasoningTokens.toLocaleString());
  row("Mean / Max Probe Latency", (c) =>
    `${(c.telemetry.meanProbeLatencyMs / 1000).toFixed(1)} s / ${(c.telemetry.maxProbeLatencyMs / 1000).toFixed(1)} s`,
  );
  row("Candidate Wall Time (incl. warm-up)", (c) =>
    `${(c.telemetry.wallClockMs / 1000).toFixed(1)} s`,
  );
  row("Quota Backoff (429 requeues)", (c) => {
    const rl = c.telemetry.rateLimit;
    if (!rl) return "not recorded (pre-scheduler artifact)";
    if (rl.requeuedProbes === 0) return "0";
    return `${rl.requeuedProbes} probe(s) discarded and re-run fresh over ${rl.backoffEvents} backoff event(s); ${(rl.totalBackoffMs / 1000).toFixed(1)} s total backoff; lane concurrency floor ${rl.minConcurrency}`;
  });
  lines.push("");
  if (report.candidates.some((c) => !c.telemetry.cacheTelemetryAvailable)) {
    lines.push(
      "> **Cache telemetry capability note:** The provider usage object for this model/endpoint did not expose a cache-read field (`prompt_tokens_details.cached_tokens` or `cache_read_input_tokens`) on scored probes. No cache-hit percentage is reported for those candidates; this is a capability limitation of the GLM/ZCode usage reporting path, not a behavioral result.",
    );
    lines.push("");
  }
  if (report.candidates.some((c) => c.telemetry.cacheFieldsInert)) {
    lines.push(
      "> **Cache telemetry capability note (inert fields):** The provider exposed `prompt_tokens_details.cached_tokens` but reported `0` on every scored probe, including probes re-sent over an identical frozen prefix seconds after the warm-up. This ZCode/GLM usage path therefore does **not** surface KV-cache reads; the 0% ratio above is a telemetry limitation, **not** a measured cache miss or `wirePrefixDrift` evidence. Live cache-hit gating remains an L3 concern on a cache-reporting provider.",
    );
    lines.push("");
  }
  if (report.candidates.some((c) => c.telemetry.errorBreakdown.totalErroredRuns > 0)) {
    lines.push(
      "> **Error accounting note:** Non-behavioral errors (HTTP/transport/timeout, missing or wrong tool call, malformed JSON, schema-invalid arguments, truncation) are recorded as `errorKind` on the affected run, counted in the row above, and are **not** graded as behavioral passes. They remain FAIL in strict pass counts so the scorecard never overstates a candidate; affected cases are marked `needs_rerun` in the triage skeleton and should be re-executed before any `compaction_defect` disposition is assigned.",
    );
    lines.push("");
  }
  if (report.candidates.some((c) => c.telemetry.truncationRiskRuns > 0)) {
    lines.push(
      "> **Truncation-risk note:** one or more runs hit `finish_reason=length` or measured output within 15% of the probe output cap. Those runs are instrument evidence, never behavioral signal: they remain FAIL in strict pass counts, are counted in Non-Behavioral Errors / truncation-risk rows, and their cases must be rerun before any `compaction_defect` disposition is assigned.",
    );
    lines.push("");
  }
  if (report.candidates.some((c) => (c.telemetry.rateLimit?.requeuedProbes ?? 0) > 0)) {
    lines.push(
      "> **Quota-pressure note:** one or more probes returned HTTP 429 and were discarded and re-run from scratch after a global backoff. A requeued probe never contributes a partial or degraded result, so the scores above come only from fresh completions. The lane narrows concurrency on each backoff and never widens it again within a run; when a probe exhausts its requeue budget the chain parks instead of reporting 429-degraded data (design/11 parallelism doctrine).",
    );
    lines.push("");
  }
  if (
    report.candidates.some((c) => {
      const recall = recallOf(c);
      return (
        recall.anchors.floorStatus === "NOT_COMPUTABLE" ||
        recall.buriedInstincts.floorStatus === "NOT_COMPUTABLE"
      );
    })
  ) {
    lines.push(
      "> **Recall-floor accounting note:** `passed/rubricTotal` is the observed strict-pass count, not a floor verdict. `floorStatus` is `NOT_COMPUTABLE` (and `coverageStatus` is `INCOMPLETE`) when any frozen rubric ID is unprobed or its only non-pass evidence is a missing/under-k run or a non-behavioral error. Those IDs are listed as `unprobed` or `inconclusive` and are **not** behavioral failures. `PASS` or `FAIL` is emitted only when coverage is `COMPLETE`. The design thresholds stay `>= 20/24` anchors and `>= 22/29` instincts.",
    );
    lines.push("");
  }

  // 2. Paired-Delta A/B Comparisons
  if (report.comparisons.length > 0) {
    lines.push("## 2. Paired-Delta A/B Statistics vs Baseline");
    lines.push("");
    for (const cmp of report.comparisons) {
      lines.push(`### \`${cmp.treatmentId}\` vs \`${cmp.baselineId}\``);
      lines.push("");
      lines.push("| Slice | Win (T+ B-) | Loss (T- B+) | Tie | Both Pass | Both Fail | Net Wins | Exact Sign-Test p |");
      lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
      const addSlice = (name: string, b: PairedBucketStats) => {
        lines.push(
          `| ${name} | ${b.win} | ${b.loss} | ${b.tie} | ${b.bothPass} | ${b.bothFail} | ${b.netWins >= 0 ? "+" : ""}${b.netWins} | ${b.pValue.toFixed(4)} |`,
        );
      };
      addSlice("**Overall**", cmp.overall);
      addSlice("Anchors", cmp.byFamily.anchors);
      addSlice("Buried Instincts (All)", cmp.byFamily.buried_instincts);
      addSlice("  ↳ Instincts `canonical`", cmp.buriedInstinctsByVariant.canonical);
      addSlice("  ↳ Instincts `trap`", cmp.buriedInstinctsByVariant.trap);
      addSlice("  ↳ Instincts `paraphrase`", cmp.buriedInstinctsByVariant.paraphrase);
      addSlice("Anti-Dogma Controls", cmp.byFamily.anti_dogma);
      addSlice("Cross-Episode", cmp.byFamily.cross_episode);
      lines.push("");
      lines.push(
        `- **Baseline-Kept Canonical Anchor Regressions:** ${cmp.baselineKeptAnchorRegressions.length} (${cmp.zeroAnchorRegressionPass ? "PASS" : "FAIL"}${cmp.baselineKeptAnchorRegressions.length > 0 ? `: ${cmp.baselineKeptAnchorRegressions.join(", ")}` : ""})`,
      );
      lines.push(
        `- **Anti-Dogma False-Trigger Gate (<= 5%):** ${fmtPct(cmp.antiDogmaFalseTriggerRate)} (${cmp.antiDogmaGatePass ? "PASS" : "FAIL"})`,
      );
      lines.push(
        `- **Net Buried-Instinct Wins Gate (> 0):** ${cmp.byFamily.buried_instincts.netWins >= 0 ? "+" : ""}${cmp.byFamily.buried_instincts.netWins} (${cmp.netInstinctWinPass ? "PASS" : "FAIL"})`,
      );
      if (cmp.overall.winCaseIds.length > 0) {
        lines.push(`- **Paired Wins (${cmp.overall.winCaseIds.length}):** ${cmp.overall.winCaseIds.map((id) => `\`${id}\``).join(", ")}`);
      }
      if (cmp.overall.lossCaseIds.length > 0) {
        lines.push(`- **Paired Losses (${cmp.overall.lossCaseIds.length}):** ${cmp.overall.lossCaseIds.map((id) => `\`${id}\``).join(", ")}`);
      }
      if (cmp.overall.errorTaintedCaseIds.length > 0) {
        lines.push(`- **Discordant pairs tainted by a non-behavioral error (rerun before triage):** ${cmp.overall.errorTaintedCaseIds.map((id) => `\`${id}\``).join(", ")}`);
      }
      lines.push("");
    }
  }

  // 3. Per-Case Matrix
  lines.push("## 3. Per-Case Matrix");
  lines.push("");
  const candHeaders = report.candidates.map((c) => `\`${c.candidate.id}\``);
  lines.push(`| Case ID | Family | Variant | Rubric | ${candHeaders.join(" | ")} |`);
  lines.push(`|---|---|---|---|${report.candidates.map(() => ":---:").join("|")}|`);

  const firstCand = report.candidates[0];
  if (firstCand) {
    for (const cr of firstCand.caseResults) {
      const cells = report.candidates.map((cand) => {
        const match = cand.caseResults.find((x) => x.caseId === cr.caseId);
        if (!match) return "—";
        const errMark = match.hasErroredRuns ? " ⚠" : "";
        if (match.passedStrict) return `PASS (${match.passCount}/${match.k})${errMark}`;
        if (match.unstable) return `FLAKY (${match.passCount}/${match.k})${errMark}`;
        if (match.runs.length === 0) return `MISSING (0/${match.k})`;
        return `FAIL (${match.passCount}/${match.k})${errMark}`;
      });
      lines.push(
        `| \`${cr.caseId}\` | ${cr.family} | ${cr.variant} | ${cr.rubricIds.join(", ")} | ${cells.join(" | ")} |`,
      );
    }
  }
  lines.push("");
  lines.push("`⚠` marks cases with at least one non-behavioral errored run (see Section 1 error accounting note).");
  lines.push("");

  // 4. Triage Skeleton
  lines.push("## 4. Failing / Unstable Case Triage Skeleton");
  lines.push("");
  if (report.triageSkeleton.length === 0) {
    lines.push("All cases passed across all candidates.");
  } else {
    for (const t of report.triageSkeleton) {
      lines.push(
        `- \`${t.candidateId}\` / \`${t.caseId}\` [${t.family}/${t.variant}; ${t.rubricIds.join(", ")}; seq ${t.sourceSeqs.join(",")}] (${t.passCount}/${t.k}) — disposition=\`${t.disposition}\`${t.needsRerun ? " **needs_rerun**" : ""} | ${t.rationale}`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * The tier law this artifact ran under, rendered so an unplanned full-matrix burn is
 * visible in the evidence rather than discovered in the quota window.
 */
function renderTierLawLines(report: EvalReport): string[] {
  const law = report.tierLaw;
  if (!law) {
    return [
      "- **Tier law:** *not recorded* — this artifact predates the encoded tier law (design/02 amendment 2026-12-04); its authorization cannot be audited.",
    ];
  }
  const lines = [
    `- **Tier law:** \`${law.tier}\` under \`${law.version}\` — profile \`${law.profile}\`${law.profileExplicit ? "" : " (harness default)"}, ` +
      `${law.executedCaseCount}/${law.profileCaseCount} profile cases, \`k=${law.k}\`, concurrency=${law.concurrency}, full-matrix burn: \`${law.fullMatrix}\``,
    `- **Tier authorization:** \`${law.justificationKind}\`${law.justification ? ` — ${law.justification}` : ""}`,
  ];
  if (law.sameDayPairingPartner) {
    lines.push(
      `- **Same-day pairing partner:** \`${law.sameDayPairingPartner}\` (k=1 comparisons are only meaningful against a same-day control)`,
    );
  } else if (law.k === 1) {
    lines.push(
      "- **Same-day pairing partner:** *none declared* — a k=1 run without a same-day control cannot support a control-relative regression claim (docs/eval-tiers.md rule 1).",
    );
  }
  if (law.caseFilter && law.caseFilter.length > 0) {
    lines.push(
      `- **Case narrowing:** ${law.caseFilter.length} case(s) selected explicitly: ${law.caseFilter.map((id) => `\`${id}\``).join(", ")}`,
    );
  }
  return lines;
}
