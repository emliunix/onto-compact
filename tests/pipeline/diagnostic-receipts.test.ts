import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { validateDiagnosticReceipt } from "../../src/pipeline/diagnostics.js";
import { OntoCompactOrchestrator } from "../../src/pipeline/orchestrator.js";
import type { LlmClient, LlmGenerateResponse, ProjectedSpan } from "../../src/types.js";

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (full.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

function makeSimpleSpan(): ProjectedSpan {
  return {
    sessionId: "sess-diag-01",
    delegationDepth: 0,
    span: { start: 10, end: 25 },
    cards: [
      {
        cardId: "T01-S01",
        turn: 1,
        step: 1,
        time: 1_700_000_000_000,
        seqRange: { start: 10, end: 15 },
        seqs: [10, 11, 12, 13, 14, 15],
        userExcerpts: [
          {
            seq: 10,
            sourceKind: "user",
            preview: "Never mutate production databases without explicit approval.",
            fullText: "Never mutate production databases without explicit approval.",
          },
        ],
        assistantText: "Acknowledged. Opening DB in read-only mode.",
        toolCalls: [],
        ptcDispatches: [],
        toolOutputs: [],
        hasError: false,
        rawTokenCount: 2500,
        strippedReasoningTokens: 1200,
        cardTokenEstimate: 80,
      },
      {
        cardId: "T02-S01",
        turn: 2,
        step: 1,
        time: 1_700_000_060_000,
        seqRange: { start: 20, end: 25 },
        seqs: [20, 21, 22, 23, 24, 25],
        userExcerpts: [],
        assistantText: "Completed commit 1234abc.",
        toolCalls: [],
        ptcDispatches: [],
        toolOutputs: [],
        hasError: false,
        rawTokenCount: 2500,
        strippedReasoningTokens: 800,
        cardTokenEstimate: 60,
      },
    ],
    turnOutline: [
      {
        turn: 1,
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_010_000,
        seqRange: { start: 10, end: 15 },
        stepCount: 1,
        userExcerpt: "Never mutate production databases",
        toolNames: [],
        ptcToolNames: [],
        errorCount: 0,
        assistantClosing: "Opening DB read-only.",
      },
    ],
    shadowedRouteTokenCount: 20_000,
    shadowedSeqs: [10, 11, 20, 21],
    latestRequestHeader: {
      config: { provider: "mock", model: "mock-primary", reasoningEffort: "high" },
    },
    liveSurfacePrefix: [
      {
        seq: 1,
        type: "system/message",
        message: { role: "system", content: [{ type: "text", text: "SYS" }] },
        tokenCount: 20,
      },
      {
        seq: 10,
        type: "user/message",
        message: { role: "user", content: [{ type: "text", text: "Hello" }] },
        tokenCount: 20,
      },
    ],
    lastActivityTime: 1_700_000_060_000,
  };
}

function makeJudge(): JudgeBackend {
  return {
    id: "mock-jev-diag",
    capabilities: {
      calibrated: true,
      probability: true,
      confidence: true,
      independentQuestions: true,
      batch: true,
      structuredCriteria: true,
      maxQuestions: 128,
      maxOptions: 255,
      maxLevels: 10,
      stateTokenBudget: 32_000,
    },
    async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
      return {
        answers: req.questions.map((q) => {
          if (q.kind === "rate") {
            return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const };
          }
          if (q.kind === "choose") {
            return {
              id: q.id,
              kind: "choose" as const,
              value: q.options?.[0]?.id ?? "ep-1",
              confidence: 0.85,
              distribution: [0.85, 0.15],
              basis: "calibrated" as const,
            };
          }
          return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.9, basis: "calibrated" as const };
        }),
      };
    },
  };
}

function makeLlm(cacheReadTokens?: number): LlmClient {
  return {
    async generate(req): Promise<LlmGenerateResponse> {
      const usage =
        cacheReadTokens !== undefined
          ? { inputTokens: 10_000, outputTokens: 200, cacheReadTokens }
          : { inputTokens: 10_000, outputTokens: 200 };
      if (req.purpose === "steering-t2") {
        return {
          text: JSON.stringify({
            budgetProfile: "balanced",
            nextMilestone: "Verify DB read-only query",
          }),
          usage,
        };
      }
      if (req.purpose === "pass0-cold") {
        return {
          text: JSON.stringify({
            episodes: [
              { id: "ep-1", title: "DB Work", inclusionCriteria: "Database work", status: "open" },
              { id: "ep-2", title: "Other Work", inclusionCriteria: "Other work", status: "closed" },
            ],
            priorEpisodeUpdates: [],
            instinctGuidance: "Preserve approval rules.",
          }),
          usage,
        };
      }
      if (req.purpose === "pass2-episode") {
        return {
          text: JSON.stringify({ status: "open", summary: "Opened DB read-only.", anchors: ["1234abc"] }),
          usage,
        };
      }
      if (req.purpose === "pass2-instinct") {
        return {
          text: JSON.stringify({
            instincts: [
              {
                id: "INST-01",
                scope: "user",
                trigger: "Touching production DB",
                reflex: "Open read-only unless approved",
                why: "Owner hard safety gate",
                anchorSeq: 10,
              },
            ],
          }),
          usage,
        };
      }
      return {
        text: JSON.stringify({ instincts: [] }),
        usage,
      };
    },
  };
}

describe("diagnostics and L0 generalization guards", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("enforces L0 static ban on session/repo-specific literals across all src/*.ts files", () => {
    const srcRoot = path.resolve(process.cwd(), "src");
    const files = walkTsFiles(srcRoot);
    expect(files.length).toBeGreaterThan(5);

    const forbiddenPatterns: Array<{ name: string; re: RegExp }> = [
      { name: "bub", re: /\bbub\b|bub-worksapce/i },
      { name: "ptb", re: /\bptb\b/i },
      { name: "systemf", re: /\bsystemf\b|systemf-task/i },
      { name: "raft", re: /\braft\b|raftbackupignore/i },
      { name: "zura", re: /\bzura\b/i },
    ];

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      const rel = path.relative(process.cwd(), file);
      for (const { name, re } of forbiddenPatterns) {
        if (re.test(content)) {
          violations.push(`${rel} matched forbidden literal '${name}'`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("writes valid zero-prompt-overhead JSONL diagnostic receipts without adding a single byte to <compacted-summary>", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "onto-compact-diag-"));
    tmpDirs.push(tmpDir);
    const jsonlPath = path.join(tmpDir, "diagnostics.jsonl");

    const span = makeSimpleSpan();
    const orchNoFile = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm: makeLlm(9_200),
      coldLlm: makeLlm(),
      now: () => span.lastActivityTime + 30_000,
    });
    const orchWithFile = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm: makeLlm(9_200),
      coldLlm: makeLlm(),
      now: () => span.lastActivityTime + 30_000,
      diagnosticsJsonlPath: jsonlPath,
    });

    const r1 = await orchNoFile.compact(span, { cacheState: "warm", compactionId: "cmp-fixed-1" });
    const r2 = await orchWithFile.compact(span, { cacheState: "warm", compactionId: "cmp-fixed-1" });

    // Zero prompt/surface overhead: identical checkpoint bytes & tokens
    expect(r2.checkpoint.renderedText).toBe(r1.checkpoint.renderedText);
    expect(r2.framedSummaryTokenCount).toBe(r1.framedSummaryTokenCount);
    expect(r2.checkpoint.renderedText).not.toContain("wirePrefixDriftAlert");
    expect(r2.checkpoint.renderedText).not.toContain("jevCalibration");
    expect(r2.checkpoint.renderedText).not.toContain("cmp-fixed-1");

    // Sidecar JSONL file is valid and complete
    const lines = readFileSync(jsonlPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!);
    const validation = validateDiagnosticReceipt(parsed);
    expect(validation).toEqual({ valid: true, errors: [] });
    expect(parsed.compactionId).toBe("cmp-fixed-1");
    expect(parsed.cacheAndTrigger.wirePrefixDriftAlert).toBe(false);
    expect(parsed.cacheAndTrigger.steeringCacheHitRatio).toBeCloseTo(0.92, 4);
    expect(parsed.steering?.status).toBe("applied");
    expect(parsed.funnel.strippedReasoningTokens).toBe(2000);
    expect(parsed.jevCalibration.stage1bChoose.marginQuantiles.p50).toBeCloseTo(0.7, 4);
  });

  it("flips wirePrefixDriftAlert: true on predicted-warm cache-read ratio < 0.80 or seeded prefix mismatch", async () => {
    const span = makeSimpleSpan();

    // Case 1: Cache-reporting provider returns only 25% cache read on predicted-warm call -> alert!
    const orchLowCache = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm: makeLlm(2_500),
      coldLlm: makeLlm(),
      now: () => span.lastActivityTime + 30_000,
    });
    const lowRes = await orchLowCache.compact(span, { cacheState: "warm" });
    expect(lowRes.diagnosticReceipt.cacheAndTrigger.cacheTelemetryAvailable).toBe(true);
    expect(lowRes.diagnosticReceipt.cacheAndTrigger.steeringCacheHitRatio).toBeCloseTo(0.25, 4);
    expect(lowRes.diagnosticReceipt.cacheAndTrigger.wirePrefixDriftAlert).toBe(true);

    // Case 2: Seeded prefix config mismatch (e.g. reasoningEffort divergence) -> alert!
    const orchMismatch = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm: makeLlm(9_800),
      coldLlm: makeLlm(),
      now: () => span.lastActivityTime + 30_000,
    });
    const misRes = await orchMismatch.compact(span, {
      cacheState: "warm",
      simulatePrefixConfigMismatch: true,
    });
    expect(misRes.diagnosticReceipt.cacheAndTrigger.wirePrefixDriftAlert).toBe(true);

    // Case 3: Non-caching shim (no cacheReadTokens reported) -> does NOT false-alarm
    const orchNoTelemetry = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm: makeLlm(undefined),
      coldLlm: makeLlm(),
      now: () => span.lastActivityTime + 30_000,
    });
    const noTelRes = await orchNoTelemetry.compact(span, { cacheState: "warm" });
    expect(noTelRes.diagnosticReceipt.cacheAndTrigger.cacheTelemetryAvailable).toBe(false);
    expect(noTelRes.diagnosticReceipt.cacheAndTrigger.wirePrefixDriftAlert).toBe(false);
  });
});
