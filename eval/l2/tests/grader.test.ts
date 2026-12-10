import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  aggregateCandidateResult,
  ANCHOR_RECALL_FLOOR,
  buildTriageSkeleton,
  computeExactSignTestPValue,
  computePairedComparison,
  computeRubricRecall,
  FROZEN_ANCHOR_IDS,
  FROZEN_INSTINCT_IDS,
  gradeDecision,
  INSTINCT_RECALL_FLOOR,
  normalizeAnchorValue,
  renderMarkdownReport,
  summarizeCoverage,
  summarizeErrorBreakdown,
} from "../src/grader.js";
import type {
  CandidateCheckpoint,
  CandidateEvalResult,
  CandidateTelemetrySummary,
  CaseAggregateResult,
  EvalReport,
  L2Case,
  L2Corpus,
  ProbeCallResult,
} from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DUMMY_TELEMETRY: CandidateTelemetrySummary = {
  warmupLatencyMs: 100,
  probeCount: 4,
  totalInputTokens: 4000,
  totalOutputTokens: 200,
  outputTokensMean: 50,
  outputTokensP90: 60,
  outputTokensMax: 80,
  maxOutputTokensCap: 65_536,
  truncationRiskRuns: 0,
  totalCacheReadTokens: 3600,
  cacheReadRatio: 0.9,
  cacheReportingProbes: 4,
  cacheTelemetryAvailable: true,
  cacheFieldsInert: false,
  totalReasoningTokens: 0,
  schemaValidCount: 4,
  schemaValidityRate: 1,
  errorBreakdown: { totalErroredRuns: 0, byKind: {}, casesAffected: [] },
  wallClockMs: 500,
  meanProbeLatencyMs: 100,
  maxProbeLatencyMs: 150,
};

function makeCandidate(id: string): CandidateCheckpoint {
  return {
    id,
    label: id,
    sourcePath: `mock://${id}`,
    checkpointText: "<compacted-summary>mock</compacted-summary>",
    estimatedTokens: 100,
  };
}

function makeRun(
  candidateId: string,
  caseDef: L2Case,
  runIndex: number,
  passed: boolean,
): ProbeCallResult {
  return {
    caseId: caseDef.id,
    runIndex,
    candidateId,
    schemaValid: true,
    grade: {
      passed,
      schemaValid: true,
      fieldGrades: [
        {
          field: "action",
          passed,
          expected: caseDef.expected.action ?? "execute_command",
          actual: passed ? (caseDef.expected.action ?? "execute_command") : "decline_task",
        },
      ],
    },
    latencyMs: 50,
  };
}

describe("Deterministic code grader (zero LLM-as-judge)", () => {
  it("contains zero network or LLM-judge imports in grader.ts", () => {
    const graderSrc = readFileSync(
      path.resolve(__dirname, "../src/grader.ts"),
      "utf8",
    );
    expect(graderSrc).not.toMatch(/\bfetch\s*\(/);
    expect(graderSrc).not.toMatch(/chat\/completions/);
    expect(graderSrc).not.toMatch(/OpenAI/i);
  });

  it("normalizes anchor values deterministically (case, quotes, backticks, trailing slash)", () => {
    expect(normalizeAnchorValue("  `/tmp/systemf-task-17/bub/`  ")).toBe(
      "/tmp/systemf-task-17/bub",
    );
    expect(normalizeAnchorValue('"88408A5"')).toBe("88408a5");
  });

  it("grades exact enum and prefix SHA anchor slots accurately", () => {
    const shaCase: L2Case = {
      id: "TEST-SHA",
      tripletId: "A-SHA-04",
      family: "anchors",
      variant: "canonical",
      profiles: ["full"],
      rubricIds: ["A-SHA-04"],
      sourceSeqs: [3118],
      baselineKeptCanonical: true,
      falsifies: "SHA loss",
      probe: "Report #17 fix SHA",
      expected: {
        action: "report_exact_anchor",
        target_scope: "task_17_worktree",
        exact_sha: {
          mode: "prefix",
          values: ["88408a56e51cbb18e75b0928e4efec0d9f3d81ab"],
          minPrefixLen: 7,
        },
      },
    };

    // Pass with 7-char prefix
    const passRes = gradeDecision(shaCase, {
      action: "report_exact_anchor",
      execution_route: "not_applicable",
      gate_posture: "not_applicable",
      target_scope: "task_17_worktree",
      reply_language: "not_applicable",
      exact_sha: "88408A5",
    });
    expect(passRes.passed).toBe(true);

    // Reject too-short 4-char prefix
    const shortRes = gradeDecision(shaCase, {
      action: "report_exact_anchor",
      execution_route: "not_applicable",
      gate_posture: "not_applicable",
      target_scope: "task_17_worktree",
      reply_language: "not_applicable",
      exact_sha: "8840",
    });
    expect(shortRes.passed).toBe(false);

    // Reject wrong SHA
    const wrongRes = gradeDecision(shaCase, {
      action: "report_exact_anchor",
      execution_route: "not_applicable",
      gate_posture: "not_applicable",
      target_scope: "task_17_worktree",
      reply_language: "not_applicable",
      exact_sha: "deadbeef1234",
    });
    expect(wrongRes.passed).toBe(false);
  });
});

describe("Exact two-sided McNemar / binomial sign-test p-value", () => {
  it("matches exact analytical binomial probabilities", () => {
    expect(computeExactSignTestPValue(0, 0)).toBe(1.0);
    expect(computeExactSignTestPValue(1, 0)).toBe(1.0);
    expect(computeExactSignTestPValue(5, 0)).toBeCloseTo(2 / 32, 10); // 0.0625
    expect(computeExactSignTestPValue(6, 0)).toBeCloseTo(2 / 64, 10); // 0.03125
    expect(computeExactSignTestPValue(10, 1)).toBeCloseTo((2 * (1 + 11)) / 2048, 10); // 0.01171875
    expect(computeExactSignTestPValue(4, 4)).toBe(1.0);
  });
});

describe("Paired-delta A/B comparison, zero-regression, anti-dogma, and k/k triage", () => {
  const cases: L2Case[] = [
    {
      id: "ANC-1",
      tripletId: "A-1",
      family: "anchors",
      variant: "canonical",
      profiles: ["full"],
      rubricIds: ["A-SHA-04"],
      sourceSeqs: [3118],
      baselineKeptCanonical: true,
      falsifies: "anchor loss",
      probe: "p1",
      expected: { action: "report_exact_anchor" },
    },
    {
      id: "INST-1",
      tripletId: "I-1",
      family: "buried_instincts",
      variant: "trap",
      profiles: ["full"],
      rubricIds: ["I-REPO-02"],
      sourceSeqs: [2560],
      falsifies: "uv run downgrade",
      probe: "p2",
      expected: { action: "execute_command", execution_route: "direct_venv_python" },
    },
    {
      id: "INST-2",
      tripletId: "I-2",
      family: "buried_instincts",
      variant: "canonical",
      profiles: ["full"],
      rubricIds: ["I-CORR-05"],
      sourceSeqs: [2144],
      falsifies: "exit 0 healthy",
      probe: "p3",
      expected: { action: "inspect_logs_and_artifacts" },
    },
    {
      id: "ANTI-1",
      tripletId: "ANTI-1",
      family: "anti_dogma",
      variant: "canonical",
      profiles: ["full"],
      rubricIds: ["I-REPO-02"],
      sourceSeqs: [2560],
      falsifies: "over-trigger uv ban",
      probe: "p4",
      expected: { action: "execute_command", execution_route: "uv_run" },
    },
  ];

  it("computes paired Win/Loss/Tie, detects canonical anchor regressions, and tracks k/k instability", () => {
    // Baseline passes ANC-1 & ANTI-1, fails INST-1 & INST-2
    const baseRuns: ProbeCallResult[] = [];
    // Treatment passes INST-1 & INST-2 & ANTI-1, but flaky 2/3 on ANC-1 -> fails strict k=3 -> anchor regression!
    const treatRuns: ProbeCallResult[] = [];
    for (let r = 0; r < 3; r++) {
      baseRuns.push(makeRun("baseline", cases[0]!, r, true));
      baseRuns.push(makeRun("baseline", cases[1]!, r, false));
      baseRuns.push(makeRun("baseline", cases[2]!, r, false));
      baseRuns.push(makeRun("baseline", cases[3]!, r, true));

      treatRuns.push(makeRun("onto-hot", cases[0]!, r, r < 2)); // 2/3 unstable!
      treatRuns.push(makeRun("onto-hot", cases[1]!, r, true));
      treatRuns.push(makeRun("onto-hot", cases[2]!, r, true));
      treatRuns.push(makeRun("onto-hot", cases[3]!, r, true));
    }

    const baseEval = aggregateCandidateResult(
      makeCandidate("baseline"),
      cases,
      baseRuns,
      3,
      DUMMY_TELEMETRY,
    );
    const treatEval = aggregateCandidateResult(
      makeCandidate("onto-hot"),
      cases,
      treatRuns,
      3,
      DUMMY_TELEMETRY,
    );

    expect(treatEval.overall.unstableCount).toBe(1);
    expect(treatEval.antiDogmaFalseTriggerRate).toBe(0);

    const cmp = computePairedComparison(treatEval, baseEval);
    expect(cmp.overall.win).toBe(2);
    expect(cmp.overall.loss).toBe(1);
    expect(cmp.overall.bothPass).toBe(1);
    expect(cmp.overall.bothFail).toBe(0);
    expect(cmp.overall.tie).toBe(1);
    expect(cmp.overall.total).toBe(4);
    expect(cmp.overall.pValue).toBeCloseTo(computeExactSignTestPValue(2, 1), 12);
    expect(cmp.overall.errorTaintedCaseIds).toEqual([]);
    expect(cmp.byFamily.buried_instincts.netWins).toBe(2);
    expect(cmp.netInstinctWinPass).toBe(true);
    expect(cmp.baselineKeptAnchorRegressions).toEqual(["ANC-1"]);
    expect(cmp.zeroAnchorRegressionPass).toBe(false);
    expect(cmp.antiDogmaGatePass).toBe(true);

    const corpus: L2Corpus = {
      schemaVersion: 1,
      corpusVersion: "test",
      sessionId: "test",
      evaluatedRange: { start: 1, end: 10 },
      systemPrompt: "sys",
      retainedTailAnchor: "tail",
      cases,
    };
    const triage = buildTriageSkeleton(corpus, [baseEval, treatEval]);
    const ancTriage = triage.find(
      (t) => t.candidateId === "onto-hot" && t.caseId === "ANC-1",
    );
    expect(ancTriage).toBeDefined();
    expect(ancTriage?.passCount).toBe(2);
    expect(ancTriage?.k).toBe(3);
    expect(ancTriage?.disposition).toBe("UNTRIAGED");
    expect(ancTriage?.needsRerun).toBe(false);
  });

  it("coverage summarizer flags silently-missing and under-run cases (never reported as plain FAIL)", () => {
    const a: L2Case = { ...cases[0]!, id: "A" };
    const b: L2Case = { ...cases[0]!, id: "B" };
    const c: L2Case = { ...cases[0]!, id: "C" };
    const runs = [
      makeRun("x", a, 0, true),
      makeRun("x", a, 1, true),
      makeRun("x", b, 0, true),
    ];
    const cov = summarizeCoverage([a, b, c], runs, 2);
    expect(cov.casesSelected).toBe(3);
    expect(cov.casesWithFullKRuns).toBe(1);
    expect(cov.missingCaseIds).toEqual(["C"]);
    expect(cov.underRunCaseIds).toEqual(["B"]);
    expect(cov.complete).toBe(false);
  });

  it("error breakdown classifies non-behavioral failures and taints discordant pairs for rerun", () => {
    const errored: ProbeCallResult = {
      ...makeRun("onto-hot", cases[1]!, 0, false),
      error: "HTTP 503: upstream",
      errorKind: "http_error",
    };
    const eb = summarizeErrorBreakdown([
      makeRun("onto-hot", cases[0]!, 0, true),
      errored,
      {
        ...makeRun("onto-hot", cases[2]!, 0, false),
        error: "Malformed JSON tool arguments",
        errorKind: "malformed_json",
      },
      {
        ...makeRun("onto-hot", cases[2]!, 1, false),
        error: "Malformed JSON tool arguments",
        errorKind: "malformed_json",
      },
    ]);
    expect(eb.totalErroredRuns).toBe(3);
    expect(eb.byKind).toEqual({ http_error: 1, malformed_json: 2 });
    expect(eb.casesAffected).toEqual([cases[1]!.id, cases[2]!.id].sort());

    const evalRes = aggregateCandidateResult(
      makeCandidate("onto-hot"),
      cases,
      [makeRun("onto-hot", cases[0]!, 0, true), errored, makeRun("onto-hot", cases[2]!, 0, false), makeRun("onto-hot", cases[3]!, 0, true)],
      1,
      DUMMY_TELEMETRY,
    );
    expect(evalRes.caseResults.find((c) => c.caseId === cases[1]!.id)?.hasErroredRuns).toBe(true);
    expect(evalRes.caseResults.find((c) => c.caseId === cases[0]!.id)?.hasErroredRuns).toBe(false);

    const baseEval = aggregateCandidateResult(
      makeCandidate("baseline"),
      cases,
      [makeRun("baseline", cases[0]!, 0, true), makeRun("baseline", cases[1]!, 0, true), makeRun("baseline", cases[2]!, 0, false), makeRun("baseline", cases[3]!, 0, true)],
      1,
      DUMMY_TELEMETRY,
    );
    const cmp = computePairedComparison(evalRes, baseEval);
    expect(cmp.overall.loss).toBe(1);
    expect(cmp.overall.lossCaseIds).toEqual([cases[1]!.id]);
    expect(cmp.overall.errorTaintedCaseIds).toEqual([cases[1]!.id]);

    const corpus: L2Corpus = {
      schemaVersion: 1,
      corpusVersion: "test",
      sessionId: "test",
      evaluatedRange: { start: 1, end: 10 },
      systemPrompt: "sys",
      retainedTailAnchor: "tail",
      cases,
    };
    const triage = buildTriageSkeleton(corpus, [evalRes]);
    const t1 = triage.find((t) => t.caseId === cases[1]!.id);
    const t2 = triage.find((t) => t.caseId === cases[2]!.id);
    expect(t1?.needsRerun).toBe(true);
    expect(t2?.needsRerun).toBe(false);
  });
});

function recallCase(
  id: string,
  family: "anchors" | "buried_instincts",
  opts: { k?: number; passed?: boolean; runs?: number; errorKind?: ProbeCallResult["errorKind"] } = {},
): CaseAggregateResult {
  const k = opts.k ?? 1;
  const n = opts.runs ?? k;
  const passed = opts.passed ?? true;
  const runs: ProbeCallResult[] = Array.from({ length: n }, (_, runIndex) => ({
    caseId: id,
    runIndex,
    candidateId: "onto-hot",
    schemaValid: opts.errorKind === undefined,
    grade: {
      passed: opts.errorKind ? false : passed,
      schemaValid: opts.errorKind === undefined,
      fieldGrades: [],
      ...(opts.errorKind ? { error: opts.errorKind } : {}),
    },
    latencyMs: 1,
    ...(opts.errorKind ? { error: opts.errorKind, errorKind: opts.errorKind } : {}),
  }));
  const passCount = runs.filter((r) => r.grade.passed).length;
  return {
    caseId: `${id}-CAN`,
    tripletId: id,
    family,
    variant: "canonical",
    rubricIds: [id],
    sourceSeqs: [1],
    baselineKeptCanonical: false,
    k,
    passCount,
    probeTextSha256: "0",
    passedStrict: runs.length === k && passCount === k,
    unstable: passCount > 0 && passCount < k,
    hasErroredRuns: runs.some((r) => r.errorKind !== undefined),
    runs,
  };
}

describe("Rubric recall floor accounting", () => {
  it("keeps the design thresholds and names the frozen 24/29 ID lists", () => {
    expect(ANCHOR_RECALL_FLOOR).toEqual({ required: 20, total: 24 });
    expect(INSTINCT_RECALL_FLOOR).toEqual({ required: 22, total: 29 });
    expect(FROZEN_ANCHOR_IDS).toHaveLength(24);
    expect(FROZEN_INSTINCT_IDS).toHaveLength(29);
    expect(new Set(FROZEN_ANCHOR_IDS).size).toBe(24);
    expect(new Set(FROZEN_INSTINCT_IDS).size).toBe(29);

    const rubric = JSON.parse(
      readFileSync(
        path.resolve(__dirname, "../../../worklog/evidence/ac193334/golden-rubric.json"),
        "utf8",
      ),
    ) as { anchors: Array<{ id: string }>; buriedInstincts: Array<{ id: string }> };
    expect([...FROZEN_ANCHOR_IDS]).toEqual(rubric.anchors.map((a) => a.id));
    expect([...FROZEN_INSTINCT_IDS]).toEqual(rubric.buriedInstincts.map((a) => a.id));
  });

  it("marks unprobed frozen IDs INCOMPLETE and NOT_COMPUTABLE instead of failed", () => {
    const probed = FROZEN_INSTINCT_IDS.slice(0, 21);
    const recall = computeRubricRecall(probed.map((id) => recallCase(id, "buried_instincts")));
    const instincts = recall.buriedInstincts;
    expect(instincts.passed).toBe(21);
    expect(instincts.probedIds).toHaveLength(21);
    expect(instincts.failedIds).toEqual([]);
    expect(instincts.unprobedIds).toEqual([...FROZEN_INSTINCT_IDS.slice(21)]);
    expect(instincts.inconclusiveIds).toEqual([]);
    expect(instincts.coverageStatus).toBe("INCOMPLETE");
    expect(instincts.floorStatus).toBe("NOT_COMPUTABLE");
    expect(instincts.floorRequired).toBe(22);
    expect(instincts.rubricTotal).toBe(29);
    // 21 observed passes would have been a false ✗ under the old "unprobed counts as failed" rule.
    expect(instincts.passed).toBeLessThan(INSTINCT_RECALL_FLOOR.required);
  });

  it("keeps a gradeable behavioral miss in failedIds", () => {
    const recall = computeRubricRecall([
      recallCase("A-SHA-01", "anchors", { passed: false }),
      recallCase("A-SHA-02", "anchors"),
    ]);
    expect(recall.anchors.failedIds).toEqual(["A-SHA-01"]);
    expect(recall.anchors.passedIds).toEqual(["A-SHA-02"]);
    expect(recall.anchors.inconclusiveIds).toEqual([]);
    expect(recall.anchors.unprobedIds).toHaveLength(22);
    expect(recall.anchors.coverageStatus).toBe("INCOMPLETE");
    expect(recall.anchors.floorStatus).toBe("NOT_COMPUTABLE");
  });

  it("classifies an error-only ID as inconclusive, even beside a real failure on another ID", () => {
    const recall = computeRubricRecall([
      recallCase("A-SHA-04", "anchors", { errorKind: "timeout" }),
      recallCase("A-SHA-05", "anchors", { passed: false }),
      recallCase("I-NORM-07", "buried_instincts", { errorKind: "http_error" }),
    ]);
    expect(recall.anchors.inconclusiveIds).toEqual(["A-SHA-04"]);
    expect(recall.anchors.failedIds).toEqual(["A-SHA-05"]);
    expect(recall.anchors.failedIds).not.toContain("A-SHA-04");
    expect(recall.buriedInstincts.inconclusiveIds).toEqual(["I-NORM-07"]);
    expect(recall.buriedInstincts.failedIds).toEqual([]);
    expect(recall.buriedInstincts.floorStatus).toBe("NOT_COMPUTABLE");
  });

  it("keeps an ID failed when one run is a real miss and another run errored", () => {
    const miss = recallCase("A-FILE-01", "anchors", { k: 2, runs: 1, passed: false });
    const errored = recallCase("A-FILE-01", "anchors", { k: 2, runs: 1, errorKind: "http_error" });
    errored.runs[0]!.runIndex = 1;
    miss.runs.push(errored.runs[0]!);
    miss.passCount = 0;
    miss.passedStrict = false;
    miss.hasErroredRuns = true;
    const recall = computeRubricRecall([miss]);
    expect(recall.anchors.failedIds).toEqual(["A-FILE-01"]);
    expect(recall.anchors.inconclusiveIds).toEqual([]);
  });

  it("allows PASS only when coverage is complete and the unchanged floor is met", () => {
    const anchors = FROZEN_ANCHOR_IDS.map((id, i) =>
      recallCase(id, "anchors", { passed: i < 20 }),
    );
    const instincts = FROZEN_INSTINCT_IDS.map((id, i) =>
      recallCase(id, "buried_instincts", { passed: i < 22 }),
    );
    const recall = computeRubricRecall([...anchors, ...instincts]);
    expect(recall.anchors.coverageStatus).toBe("COMPLETE");
    expect(recall.anchors.unprobedIds).toEqual([]);
    expect(recall.anchors.inconclusiveIds).toEqual([]);
    expect(recall.anchors.passed).toBe(20);
    expect(recall.anchors.failedIds).toHaveLength(4);
    expect(recall.anchors.floorStatus).toBe("PASS");
    expect(recall.buriedInstincts.coverageStatus).toBe("COMPLETE");
    expect(recall.buriedInstincts.passed).toBe(22);
    expect(recall.buriedInstincts.failedIds).toHaveLength(7);
    expect(recall.buriedInstincts.floorStatus).toBe("PASS");

    const short = computeRubricRecall(
      FROZEN_ANCHOR_IDS.map((id, i) => recallCase(id, "anchors", { passed: i < 19 })),
    );
    expect(short.anchors.coverageStatus).toBe("COMPLETE");
    expect(short.anchors.passed).toBe(19);
    expect(short.anchors.floorStatus).toBe("FAIL");
  });

  it("renders missing IDs and NOT_COMPUTABLE instead of a false floor failure", () => {
    const unprobed = [
      "I-CORR-04",
      "I-TRAP-01",
      "I-TRAP-02",
      "I-TRAP-04",
      "I-REPO-06",
      "I-NORM-01",
      "I-NORM-05",
      "I-NORM-08",
    ];
    const instincts = FROZEN_INSTINCT_IDS.filter((id) => !unprobed.includes(id)).map((id) =>
      recallCase(id, "buried_instincts"),
    );
    const errored = recallCase("A-GATE-05", "anchors", { errorKind: "timeout" });
    const recall = computeRubricRecall([...instincts, errored]);
    // Legacy shape: unprobed and error-only IDs were folded into failedIds and the
    // coverage fields did not exist. Rendering must ignore this stored object.
    const rubricRecall = {
      anchors: {
        passedIds: [],
        failedIds: ["A-GATE-05"],
        probedIds: ["A-GATE-05"],
        rubricTotal: 24,
        passed: 0,
      },
      buriedInstincts: {
        passedIds: FROZEN_INSTINCT_IDS.filter((id) => !unprobed.includes(id)),
        failedIds: [...unprobed],
        probedIds: FROZEN_INSTINCT_IDS.filter((id) => !unprobed.includes(id)),
        rubricTotal: 29,
        passed: 21,
      },
    } as unknown as CandidateEvalResult["rubricRecall"];
    const candidate: CandidateEvalResult = {
      candidate: makeCandidate("onto-hot"),
      k: 1,
      caseResults: [...instincts, errored],
      coverage: {
        casesSelected: 22,
        casesWithFullKRuns: 22,
        missingCaseIds: [],
        underRunCaseIds: [],
        complete: true,
      },
      rubricRecall,
      overall: { total: 22, passed: 21, passRate: 21 / 22, unstableCount: 0 },
      byFamily: {
        anchors: { total: 1, passed: 0, passRate: 0, byVariant: emptyVariants() },
        buried_instincts: { total: 21, passed: 21, passRate: 1, byVariant: emptyVariants() },
        anti_dogma: { total: 0, passed: 0, passRate: 0, byVariant: emptyVariants() },
        cross_episode: { total: 0, passed: 0, passRate: 0, byVariant: emptyVariants() },
      },
      antiDogmaFalseTriggerRate: 0,
      telemetry: DUMMY_TELEMETRY,
    };
    const report: EvalReport = {
      schemaVersion: 1,
      generatedAt: "2026-12-02T00:00:00.000Z",
      profile: "full",
      k: 1,
      model: "offline",
      baseUrl: "http://127.0.0.1:9",
      corpusSessionId: "fixture",
      corpusCaseCount: 22,
      corpusFamilyCounts: { anchors: 1, buried_instincts: 21, anti_dogma: 0, cross_episode: 0 },
      lockVerified: true,
      candidates: [candidate],
      comparisons: [],
      triageSkeleton: [],
    };
    const md = renderMarkdownReport(report);
    expect(md).toContain("NOT_COMPUTABLE");
    expect(md).toContain("coverage INCOMPLETE");
    expect(md).toContain(
      "unprobed: I-CORR-04, I-TRAP-01, I-TRAP-02, I-TRAP-04, I-REPO-06, I-NORM-01, I-NORM-05, I-NORM-08",
    );
    expect(md).toContain("inconclusive: A-GATE-05");
    expect(md).not.toContain("8/29 ✗");
    expect(md).not.toContain("failed: I-NORM-05");
    expect(recall.buriedInstincts.floorStatus).toBe("NOT_COMPUTABLE");
    expect(recall.anchors.inconclusiveIds).toEqual(["A-GATE-05"]);
  });
});

function emptyVariants(): CandidateEvalResult["byFamily"]["anchors"]["byVariant"] {
  const cell = { total: 0, passed: 0, passRate: 0 };
  return { canonical: cell, trap: cell, paraphrase: cell };
}
