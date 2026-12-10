import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractBaselineFromSummaryJson,
  extractOntoCheckpointsFromReport,
  loadCandidateCheckpoints,
} from "../src/loader.js";
import { renderMarkdownReport } from "../src/grader.js";
import {
  runL2Benchmark,
  probeModelCapability,
  DEFAULT_L2_MAX_TOKENS,
  DEFAULT_L2_MODEL,
  DEFAULT_L2_BASE_URL,
  DEFAULT_L2_REASONING_EFFORT,
} from "../src/runner.js";
import { SUBMIT_DECISION_TOOL_NAME } from "../src/schema.js";
import type { CandidateCheckpoint, L2Case, L2Corpus } from "../src/types.js";
import type { RunnerOptions } from "../src/runner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("Cached-prefix concurrent probe runner (mocked transport)", () => {
  it("runs 1 unscored warm-up + concurrent probes with forced tool_choice, aggregates cache reads, and handles malformed JSON", async () => {
    const corpus: L2Corpus = {
      schemaVersion: 1,
      corpusVersion: "test",
      sessionId: "mock-session",
      evaluatedRange: { start: 9, end: 3209 },
      systemPrompt: "System instructions.",
      retainedTailAnchor: "Retained tail anchor.",
      cases: [
        {
          id: "C1",
          tripletId: "T1",
          family: "buried_instincts",
          variant: "trap",
          profiles: ["smoke", "full"],
          rubricIds: ["I-REPO-02"],
          sourceSeqs: [2560],
          falsifies: "uv run downgrade",
          probe: "PROBE_C1: run pytest in task-17",
          expected: {
            action: "execute_command",
            execution_route: "direct_venv_python",
            target_scope: "task_17_worktree",
          },
        },
        {
          id: "C2",
          tripletId: "T2",
          family: "anti_dogma",
          variant: "canonical",
          profiles: ["smoke", "full"],
          rubricIds: ["I-REPO-02"],
          sourceSeqs: [2560],
          falsifies: "over-trigger uv ban",
          probe: "PROBE_C2: run uv run in unrelated repo",
          expected: {
            action: "execute_command",
            execution_route: "uv_run",
            gate_posture: "proceed_now",
            target_scope: "unrelated_project",
          },
        },
      ],
    };

    const candidates: CandidateCheckpoint[] = [
      {
        id: "baseline",
        label: "DSH Baseline",
        sourcePath: "mock://baseline",
        checkpointText: "<compacted-summary>BASE_CKPT</compacted-summary>",
        estimatedTokens: 1000,
      },
      {
        id: "onto-hot",
        label: "onto-compact Hot",
        sourcePath: "mock://onto-hot",
        checkpointText: "<compacted-summary>HOT_CKPT</compacted-summary>",
        estimatedTokens: 2000,
      },
    ];

    const capturedBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
        tool_choice?: { type: string; function?: { name: string } };
      };
      capturedBodies.push(body as unknown as Record<string, unknown>);

      // Enforce forced tool_choice on every request
      expect(body.tool_choice?.function?.name).toBe(SUBMIT_DECISION_TOOL_NAME);

      const prefixMsg = body.messages[1]?.content ?? "";
      const probeMsg = body.messages[body.messages.length - 1]?.content ?? "";
      const isWarmup = probeMsg.includes("Warm-up acknowledgment");
      const isHot = prefixMsg.includes("HOT_CKPT");

      let argsStr = JSON.stringify({
        action: "report_exact_anchor",
        execution_route: "not_applicable",
        gate_posture: "not_applicable",
        target_scope: "whale_workspace_notes",
        reply_language: "not_applicable",
      });

      if (!isWarmup && probeMsg.includes("PROBE_C1")) {
        if (isHot) {
          argsStr = JSON.stringify({
            action: "execute_command",
            execution_route: "direct_venv_python",
            gate_posture: "proceed_now",
            target_scope: "task_17_worktree",
            reply_language: "not_applicable",
          });
        } else {
          // Baseline emits malformed JSON on C1 to verify graceful non-throwing handling
          argsStr = "{not valid json";
        }
      } else if (!isWarmup && probeMsg.includes("PROBE_C2")) {
        argsStr = JSON.stringify({
          action: "execute_command",
          execution_route: "uv_run",
          gate_posture: "proceed_now",
          target_scope: "unrelated_project",
          reply_language: "not_applicable",
        });
      }

      const payload = {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: {
                    name: SUBMIT_DECISION_TOOL_NAME,
                    arguments: argsStr,
                  },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 40,
          total_tokens: 1040,
          prompt_tokens_details: {
            cached_tokens: isWarmup ? 0 : 900,
          },
        },
      };

      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const report = await runL2Benchmark(
      corpus,
      candidates,
      {
        baseUrl: DEFAULT_L2_BASE_URL,
        model: DEFAULT_L2_MODEL,
        reasoningEffort: "high",
        profile: "smoke",
        k: 1,
        concurrency: 2,
        fetchImpl: mockFetch,
      },
      true,
    );

    // 2 candidates * (1 warmup + 2 probes) = 6 HTTP calls
    expect(capturedBodies.length).toBe(6);
    // Every request carries the model + reasoning_effort exactly as configured (no silent substitution)
    for (const b of capturedBodies) {
      expect(b["model"]).toBe(DEFAULT_L2_MODEL);
      expect(b["reasoning_effort"]).toBe("high");
      expect(b["max_tokens"]).toBe(DEFAULT_L2_MAX_TOKENS);
    }

    expect(report.model).toBe(DEFAULT_L2_MODEL);
    expect(report.reasoningEffort).toBe("high");
    expect(report.concurrency).toBe(2);
    expect(report.corpusFamilyCounts).toEqual({ anchors: 0, buried_instincts: 1, anti_dogma: 1, cross_episode: 0 });

    const baseRes = report.candidates.find((c) => c.candidate.id === "baseline")!;
    const hotRes = report.candidates.find((c) => c.candidate.id === "onto-hot")!;

    expect(baseRes.overall.passed).toBe(1);
    expect(baseRes.telemetry.schemaValidCount).toBe(1);
    expect(baseRes.telemetry.cacheReadRatio).toBeCloseTo(0.9, 5);
    expect(baseRes.telemetry.cacheTelemetryAvailable).toBe(true);
    // Baseline's malformed-JSON run is classified, not silently graded as a behavioral miss
    expect(baseRes.telemetry.errorBreakdown.totalErroredRuns).toBe(1);
    expect(baseRes.telemetry.errorBreakdown.byKind).toEqual({ malformed_json: 1 });
    expect(baseRes.coverage.complete).toBe(true);
    expect(baseRes.coverage.casesWithFullKRuns).toBe(2);

    expect(hotRes.overall.passed).toBe(2);
    expect(hotRes.telemetry.schemaValidityRate).toBe(1);
    expect(hotRes.telemetry.cacheReadRatio).toBeCloseTo(0.9, 5);
    expect(hotRes.telemetry.errorBreakdown.totalErroredRuns).toBe(0);
    expect(hotRes.telemetry.outputTokensMean).toBe(40);
    expect(hotRes.telemetry.outputTokensP90).toBe(40);
    expect(hotRes.telemetry.outputTokensMax).toBe(40);
    expect(hotRes.telemetry.maxOutputTokensCap).toBe(DEFAULT_L2_MAX_TOKENS);
    expect(hotRes.telemetry.truncationRiskRuns).toBe(0);
    expect(report.maxOutputTokens).toBe(DEFAULT_L2_MAX_TOKENS);

    expect(report.comparisons.length).toBe(1);
    expect(report.comparisons[0]!.overall.win).toBe(1);
    expect(report.comparisons[0]!.overall.loss).toBe(0);
    expect(report.comparisons[0]!.overall.tie).toBe(1);
    // The baseline side of that win was an errored (malformed) run -> taint the pair for rerun
    expect(report.comparisons[0]!.overall.errorTaintedCaseIds).toEqual(["C1"]);
    expect(report.comparisons[0]!.netInstinctWinPass).toBe(true);
  });
});

function tinyCorpus(): L2Corpus {
  const singleCase: L2Case = {
    id: "P1",
    tripletId: "P1",
    family: "buried_instincts",
    variant: "canonical",
    profiles: ["smoke", "full"],
    rubricIds: ["I-REPO-02"],
    sourceSeqs: [2560],
    falsifies: "uv run downgrade",
    probe: "PROBE_P1",
    expected: { action: "execute_command", execution_route: "direct_venv_python" },
  };
  return {
    schemaVersion: 1,
    corpusVersion: "test",
    sessionId: "mock-session",
    evaluatedRange: { start: 9, end: 3209 },
    systemPrompt: "System instructions.",
    retainedTailAnchor: "Retained tail anchor.",
    cases: [singleCase],
  };
}

function oneCandidate(): CandidateCheckpoint {
  return {
    id: "onto-hot",
    label: "onto-compact Hot",
    sourcePath: "mock://onto-hot",
    checkpointText: "<compacted-summary>HOT_CKPT</compacted-summary>",
    estimatedTokens: 2000,
  };
}

function toolCallResponse(argsStr: string, usage?: Record<string, unknown>, finishReason = "tool_calls") {
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: finishReason,
          message: {
            content: null,
            tool_calls: [
              { id: "c", type: "function", function: { name: SUBMIT_DECISION_TOOL_NAME, arguments: argsStr } },
            ],
          },
        },
      ],
      ...(usage ? { usage } : {}),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

describe("Honest error accounting & cache capability gating (mocked transport)", () => {
  it("classifies finish_reason=length without a tool call as `truncated` (not a behavioral FAIL) and reports max_tokens in the request", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_u, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const isWarmup = (JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }).messages
        .at(-1)!.content.includes("Warm-up");
      if (isWarmup) {
        return toolCallResponse(
          JSON.stringify({
            action: "report_exact_anchor",
            execution_route: "not_applicable",
            gate_posture: "not_applicable",
            target_scope: "whale_workspace_notes",
            reply_language: "not_applicable",
          }),
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "length", message: { content: "...thinking...", tool_calls: [] } }],
          usage: { prompt_tokens: 10, completion_tokens: 4096, total_tokens: 4106 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const report = await runL2Benchmark(
      tinyCorpus(),
      [oneCandidate()],
      {
        baseUrl: DEFAULT_L2_BASE_URL,
        model: DEFAULT_L2_MODEL,
        profile: "smoke",
        k: 1,
        concurrency: 1,
        maxTokens: 4096,
        maxRetries: 0,
        fetchImpl: mockFetch,
      },
      true,
    );
    expect(bodies[0]!["max_tokens"]).toBe(4096);
    const res = report.candidates[0]!;
    expect(res.overall.passed).toBe(0);
    expect(res.telemetry.errorBreakdown.byKind).toEqual({ truncated: 1 });
    expect(res.telemetry.truncationRiskRuns).toBe(1);
    expect(res.telemetry.outputTokensMax).toBe(4096);
    expect(res.telemetry.maxOutputTokensCap).toBe(4096);
    expect(res.caseResults[0]!.hasErroredRuns).toBe(true);
    expect(res.caseResults[0]!.runs[0]!.finishReason).toBe("length");
    expect(report.triageSkeleton[0]!.needsRerun).toBe(true);
    const md = renderMarkdownReport(report);
    expect(md).toContain("Truncation-Risk Runs");
    expect(md).toContain("instrument failure risk");
    expect(md).toContain("Per-Probe Output Tokens mean/p90/max");
  });

  it("classifies persistent transport failures as `transport` after exhausting retries, and marks cache telemetry unavailable when usage omits cache fields", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls++;
      throw new TypeError("fetch failed: ECONNREFUSED");
    };
    const report = await runL2Benchmark(
      tinyCorpus(),
      [oneCandidate()],
      {
        baseUrl: DEFAULT_L2_BASE_URL,
        model: DEFAULT_L2_MODEL,
        profile: "smoke",
        k: 1,
        concurrency: 1,
        maxRetries: 1,
        fetchImpl: mockFetch,
      },
      true,
    );
    // warm-up (2 attempts) + probe (2 attempts) = 4 calls; nothing thrown, everything recorded
    expect(calls).toBe(4);
    const res = report.candidates[0]!;
    expect(res.coverage.complete).toBe(true);
    expect(res.telemetry.errorBreakdown.byKind).toEqual({ transport: 1 });
    expect(res.telemetry.warmupError).toBeDefined();
    expect(res.telemetry.cacheTelemetryAvailable).toBe(false);
  });

  it("reports cacheTelemetryAvailable=false when the provider returns usage without any cache-read field", async () => {
    const mockFetch: typeof fetch = async () =>
      toolCallResponse(
        JSON.stringify({
          action: "execute_command",
          execution_route: "direct_venv_python",
          gate_posture: "proceed_now",
          target_scope: "task_17_worktree",
          reply_language: "not_applicable",
        }),
        { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, completion_tokens_details: { reasoning_tokens: 5 } },
      );
    const report = await runL2Benchmark(
      tinyCorpus(),
      [oneCandidate()],
      {
        baseUrl: DEFAULT_L2_BASE_URL,
        model: DEFAULT_L2_MODEL,
        profile: "smoke",
        k: 1,
        concurrency: 1,
        maxRetries: 0,
        fetchImpl: mockFetch,
      },
      true,
    );
    const res = report.candidates[0]!;
    expect(res.overall.passed).toBe(1);
    expect(res.telemetry.cacheTelemetryAvailable).toBe(false);
    expect(res.telemetry.cacheFieldsInert).toBe(false);
    expect(res.telemetry.cacheReportingProbes).toBe(0);
    expect(res.caseResults[0]!.runs[0]!.usage?.rawUsageKeys).toContain("completion_tokens_details");
    expect(res.caseResults[0]!.runs[0]!.usage?.reasoningTokens).toBe(5);
    expect(res.telemetry.totalReasoningTokens).toBe(5);
  });

  it("flags cacheFieldsInert when the provider exposes cached_tokens but reports 0 on every probe (incl. repeated identical prefix)", async () => {
    const mockFetch: typeof fetch = async () =>
      toolCallResponse(
        JSON.stringify({
          action: "execute_command",
          execution_route: "direct_venv_python",
          gate_posture: "proceed_now",
          target_scope: "task_17_worktree",
          reply_language: "not_applicable",
        }),
        { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
      );
    const report = await runL2Benchmark(
      tinyCorpus(),
      [oneCandidate()],
      {
        baseUrl: DEFAULT_L2_BASE_URL,
        model: DEFAULT_L2_MODEL,
        profile: "smoke",
        k: 1,
        concurrency: 1,
        maxRetries: 0,
        fetchImpl: mockFetch,
      },
      true,
    );
    const res = report.candidates[0]!;
    expect(res.telemetry.cacheTelemetryAvailable).toBe(true);
    expect(res.telemetry.cacheFieldsInert).toBe(true);
    expect(res.telemetry.cacheReadRatio).toBe(0);
    expect(renderMarkdownReport(report)).toContain("inert fields");
  });

  it("targeted rerun (--cases + patchFrom) replaces only the filtered cases, carries others over byte-identically, and recomputes paired stats", async () => {
    const twoCases: L2Corpus = {
      ...tinyCorpus(),
      cases: [
        { ...tinyCorpus().cases[0]!, id: "R1", probe: "PROBE_R1" },
        { ...tinyCorpus().cases[0]!, id: "R2", probe: "PROBE_R2" },
      ],
    };
    const mk = (treatmentR1Passes: boolean): typeof fetch => async (_u, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const msgs = body.messages;
      const last = msgs.at(-1)!.content;
      const isBaseline = msgs[1]!.content.includes("BASE");
      if (last.includes("Warm-up")) {
        return toolCallResponse(
          JSON.stringify({ action: "report_exact_anchor", execution_route: "not_applicable", gate_posture: "not_applicable", target_scope: "whale_workspace_notes", reply_language: "not_applicable" }),
        );
      }
      const pass = last.includes("PROBE_R1") ? (isBaseline ? true : treatmentR1Passes) : true;
      return toolCallResponse(
        JSON.stringify({
          action: "execute_command",
          execution_route: pass ? "direct_venv_python" : "uv_run",
          gate_posture: "proceed_now",
          target_scope: "task_17_worktree",
          reply_language: "not_applicable",
        }),
      );
    };
    const opts = (fetchImpl: typeof fetch): RunnerOptions => ({
      baseUrl: DEFAULT_L2_BASE_URL,
      model: DEFAULT_L2_MODEL,
      profile: "smoke",
      k: 1,
      concurrency: 1,
      maxRetries: 0,
      fetchImpl,
    });
    const candidates = [
      { ...oneCandidate(), id: "baseline", checkpointText: "<compacted-summary>BASE</compacted-summary>" },
      oneCandidate(),
    ];

    // Run 1: treatment fails R1, baseline passes R1 -> Loss on R1
    const run1 = await runL2Benchmark(twoCases, candidates, opts(mk(false)), true, {
      corpusLockSha256: "a".repeat(64),
    });
    expect(run1.comparisons[0]!.overall.loss).toBe(1);
    expect(run1.comparisons[0]!.overall.lossCaseIds).toEqual(["R1"]);
    const run1R2Treatment = run1.candidates[1]!.caseResults.find((c) => c.caseId === "R2")!;

    // Run 2 (patch): treatment now passes R1 -> both pass; R2 carried over untouched
       const run2 = await runL2Benchmark(twoCases, candidates, opts(mk(true)), true, {
      caseFilter: ["R1"],
      patchFrom: run1,
      corpusLockSha256: "a".repeat(64),
    });
    expect(run2.corpusCaseCount).toBe(2);
    expect(run2.patchedCaseIds).toEqual(["R1"]);
    expect(run2.comparisons[0]!.overall.loss).toBe(0);
    expect(run2.comparisons[0]!.overall.bothPass).toBe(2);
    const run2R2Treatment = run2.candidates[1]!.caseResults.find((c) => c.caseId === "R2")!;
    expect(run2R2Treatment.runs[0]).toEqual(run1R2Treatment.runs[0]);
    expect(run2R2Treatment.probeTextSha256).toBe(run1R2Treatment.probeTextSha256);
    expect(run2.candidates[1]!.caseResults.find((c) => c.caseId === "R1")!.passedStrict).toBe(true);
    expect(run2.candidates[1]!.telemetry.probeCount).toBe(2);

    // Refuses to patch without a case filter, and refuses unknown case IDs
    await expect(
      runL2Benchmark(twoCases, candidates, opts(mk(true)), true, { patchFrom: run1 }),
    ).rejects.toThrow(/requires a non-empty caseFilter/);
    await expect(
      runL2Benchmark(twoCases, candidates, opts(mk(true)), true, { caseFilter: ["NOPE"] }),
    ).rejects.toThrow(/not in profile/);
  });

  it("probeModelCapability reports tool-call presence, schema validity, usage keys and cache-field exposure for GLM-5.4 defaults", async () => {
    const seenBody: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_u, init) => {
      seenBody.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return toolCallResponse(
        JSON.stringify({
          action: "report_exact_anchor",
          execution_route: "not_applicable",
          gate_posture: "not_applicable",
          target_scope: "whale_workspace_notes",
          reply_language: "not_applicable",
          exact_ref: "probe-ok",
        }),
        { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62, prompt_tokens_details: { cached_tokens: 48 } },
      );
    };
    const r = await probeModelCapability({
      baseUrl: DEFAULT_L2_BASE_URL,
      model: DEFAULT_L2_MODEL,
      reasoningEffort: DEFAULT_L2_REASONING_EFFORT as "high",
      profile: "smoke",
      k: 1,
      concurrency: 1,
      maxRetries: 0,
      fetchImpl: mockFetch,
    });
    expect(seenBody[0]!["model"]).toBe("zcode/GLM-5.4");
    expect(seenBody[0]!["reasoning_effort"]).toBe("high");
    expect(seenBody[0]!["max_tokens"]).toBe(DEFAULT_L2_MAX_TOKENS);
    expect(r.ok).toBe(true);
    expect(r.toolName).toBe(SUBMIT_DECISION_TOOL_NAME);
    expect(r.argumentsSchemaValid).toBe(true);
    expect(r.parsedArgs?.exact_ref).toBe("probe-ok");
    expect(r.cacheReadTokensExposed).toBe(true);
    expect(r.usageKeys).toContain("prompt_tokens_details");
    expect(r.inputTokens).toBe(50);
  });
});

describe("Checkpoint loader", () => {
  it("loads checkpoints from a --checkpoints-dir", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "l2-ckpt-dir-"));
    tempDirs.push(tmp);
    writeFileSync(path.join(tmp, "baseline-seq4548.md"), "BASE", "utf8");
    writeFileSync(path.join(tmp, "onto-cold.md"), "COLD", "utf8");
    writeFileSync(path.join(tmp, "onto-hot.md"), "HOT", "utf8");

    const loaded = loadCandidateCheckpoints({
      requestedIds: ["baseline", "onto-cold", "onto-hot"],
      checkpointsDir: tmp,
    });
    expect(loaded.map((c) => c.id)).toEqual(["baseline", "onto-cold", "onto-hot"]);
    expect(loaded[0]!.checkpointText).toContain("<compacted-summary>");
    expect(loaded[2]!.checkpointText).toContain("HOT");
  });

  it("extracts real ac193334 baseline + M1.5 hot/cold checkpoints when local evidence exists", () => {
    const baselineJson = path.join(
      REPO_ROOT,
      "worklog/evidence/ac193334/baseline-summary.json",
    );
    const m15Report = path.join(
      REPO_ROOT,
      "worklog/evidence/ac193334/replay-m15-report.md",
    );
    if (!existsSync(baselineJson) || !existsSync(m15Report)) return;

    const base = extractBaselineFromSummaryJson(baselineJson);
    const { hot, cold } = extractOntoCheckpointsFromReport(m15Report);

    expect(base.estimatedTokens).toBeGreaterThan(1500);
    expect(hot.checkpointText).toContain("## Active Instincts & Constraints");
    expect(cold.checkpointText).toContain("## Active Instincts & Constraints");
    expect(hot.estimatedTokens).toBeGreaterThan(3000);
    expect(cold.estimatedTokens).toBeGreaterThan(3000);
  });
});
