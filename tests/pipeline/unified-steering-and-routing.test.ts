import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildHotPrefixRequest,
  classifyLlmPurpose,
  DEFAULT_POLICY,
  HotPrefixIntegrityError,
  isSmallClosedEpisode,
  OntoCompactOrchestrator,
  resolveCategoryModelRoute,
  selectCompactionPlan,
} from "../../src/pipeline/orchestrator.js";
import {
  clampCompactionKnobs,
  countBlockedPinMutations,
  parseEpisodeSummaryResponse,
  parsePass0Ontology,
  parseSteeringKnobsResponse,
  parseWorkingFactItems,
} from "../../src/pipeline/parsers.js";
import {
  buildColdPass2EpisodePrompt,
  buildPass0PriorEpisodesContext,
  buildWarmPrefixSteeringPrompt,
} from "../../src/pipeline/prompts.js";
import {
  mergeEpisodes,
  parseCheckpoint,
  resolveMaxWorkingFactsTokens,
  serializeCheckpoint,
  ShrinkInvariantError,
} from "../../src/memory/index.js";
import { validateDiagnosticReceipt } from "../../src/pipeline/diagnostics.js";
import { projectSessionSpan } from "../../src/projection/projector.js";
import { AUTHORING_MAX_OUTPUT_TOKENS } from "../../src/types.js";
import type {
  CheckpointManifest,
  DshEvent,
  DshSessionHeader,
  EpisodeRecord,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  ProjectedSpan,
  StepCard,
} from "../../src/types.js";

/**
 * A real DSH surface after the tool-result pruner ran: the original `tool/result` at seq 8 is
 * shadowed by a `compaction/prune` event and replaced, in place, by a `tool/result` stub at
 * seq 12 whose `surfaceOp` is the object-form `replace` with `sourceEventSeqs: [8]`.
 */
function buildPrunedSession(): { header: DshSessionHeader; events: DshEvent[] } {
  const longUser = `Investigate /app/orig binary and rebuild /app/render.ppm. ${"details ".repeat(90)}`;
  const longAssistant = `Inspected /app/orig at 0x4012a0 and verified sphere_center. ${"analysis ".repeat(90)}`;
  const longUser2 = `Continue validating /app/render.ppm against /app/orig. ${"checks ".repeat(90)}`;
  const longAssistant2 = `Proceeding to the next render pass and byte comparison. ${"progress ".repeat(90)}`;
  const header: DshSessionHeader = {
    type: "session",
    version: 4,
    id: "sess-prune-stub",
    createdAt: 1_700_000_000_000,
    cwd: "/app",
  };
  const events: DshEvent[] = [
    { type: "turn/start", seq: 1, time: 1_700_000_001_000, data: { turn: 1 } },
    {
      type: "request/header",
      seq: 2,
      time: 1_700_000_002_000,
      data: {
        header: {
          config: { provider: "magpie-anthropic", model: "zcode/GLM-5.4", reasoningEffort: "high", temperature: 0.2 },
          tools: [{ name: "bash", description: "Run shell commands", inputSchema: { type: "object" } }],
        },
      },
    },
    {
      type: "system/message",
      seq: 3,
      time: 1_700_000_003_000,
      surfaceOp: "append",
      data: { turn: 1, step: 1, message: { role: "system", content: [{ type: "text", text: "LIVE_SYSTEM_PROMPT" }] } },
    },
    {
      type: "user/message",
      seq: 4,
      time: 1_700_000_004_000,
      surfaceOp: "append",
      data: { content: [{ type: "text", text: longUser }], source: { kind: "user" } },
    },
    { type: "step/start", seq: 5, time: 1_700_000_005_000, data: { turn: 1, step: 1 } },
    {
      type: "assistant/message",
      seq: 6,
      time: 1_700_000_006_000,
      surfaceOp: "append",
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: longAssistant },
            { type: "tool-call", id: "c1", callId: "c1", name: "bash", arguments: '{"command":"cat /app/orig"}' },
          ],
        },
      },
    },
    { type: "tool/call", seq: 7, time: 1_700_000_007_000, data: { turn: 1, step: 1, callId: "c1", name: "bash", arguments: '{"command":"cat /app/orig"}' } },
    {
      type: "tool/result",
      seq: 8,
      time: 1_700_000_008_000,
      surfaceOp: "append",
      data: { turn: 1, step: 1, message: { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "ORIGINAL_TOOL_OUTPUT" }] } },
    },
    { type: "step/end", seq: 9, time: 1_700_000_009_000, data: { turn: 1, step: 1 } },
    { type: "turn/end", seq: 10, time: 1_700_000_010_000, data: { turn: 1, reason: { kind: "completed" } } },
    {
      type: "compaction/prune",
      seq: 11,
      time: 1_700_000_011_000,
      data: { shadowedRange: { start: 8, end: 8 }, shadowedSeqs: [8], shadowedTokenCount: 12 },
    },
    {
      type: "tool/result",
      seq: 12,
      time: 1_700_000_012_000,
      surfaceOp: { op: "replace", startSeq: 8, endSeq: 8 },
      sourceEventSeqs: [8],
      data: { turn: 1, step: 1, message: { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "[pruned tool output]" }] } },
    },
    { type: "turn/start", seq: 13, time: 1_700_000_013_000, data: { turn: 2 } },
    {
      type: "user/message",
      seq: 14,
      time: 1_700_000_014_000,
      surfaceOp: "append",
      data: { content: [{ type: "text", text: longUser2 }], source: { kind: "user" } },
    },
    { type: "step/start", seq: 15, time: 1_700_000_015_000, data: { turn: 2, step: 1 } },
    {
      type: "assistant/message",
      seq: 16,
      time: 1_700_000_016_000,
      surfaceOp: "append",
      data: { turn: 2, step: 1, message: { role: "assistant", content: [{ type: "text", text: longAssistant2 }] } },
    },
    { type: "step/end", seq: 17, time: 1_700_000_017_000, data: { turn: 2, step: 1 } },
    { type: "turn/end", seq: 18, time: 1_700_000_018_000, data: { turn: 2, reason: { kind: "completed" } } },
  ];
  return { header, events };
}

function buildFixtureSpan(overrides: Partial<ProjectedSpan> = {}): ProjectedSpan {
  const cards: StepCard[] = [
    {
      cardId: "T01-S01",
      turn: 1,
      step: 1,
      time: 1_700_000_000_000,
      seqRange: { start: 10, end: 14 },
      seqs: [10, 11, 12, 13, 14],
      userExcerpts: [
        {
          seq: 10,
          sourceKind: "user",
          preview: "Never push without explicit approval; use worktree /tmp/systemf-task-17.",
          fullText: "Never push without explicit approval; use worktree /tmp/systemf-task-17.",
        },
      ],
      assistantText: "Confirmed. Working on commit 88408a5 in /tmp/systemf-task-17.",
      toolCalls: [{ seq: 12, callId: "c1", name: "bash", argsPreview: "git status", rawArguments: "{}" }],
      ptcDispatches: [],
      toolOutputs: [{ seq: 14, callId: "c1", toolName: "bash", isError: false, preview: "clean", fullText: "clean", tokenCount: 20 }],
      hasError: false,
      rawTokenCount: 2500,
      cardTokenEstimate: 90,
    },
    {
      cardId: "T02-S01",
      turn: 2,
      step: 1,
      time: 1_700_000_060_000,
      seqRange: { start: 20, end: 24 },
      seqs: [20, 21, 22, 23, 24],
      userExcerpts: [
        {
          seq: 20,
          sourceKind: "user",
          preview: "Reopen ep-legacy and fix the API v1 bug (old sleep workaround is now obsolete).",
          fullText: "Reopen ep-legacy and fix the API v1 bug (old sleep workaround is now obsolete).",
        },
      ],
      assistantText: "Fixed API v1 rate limit directly; sleep workaround superseded.",
      toolCalls: [],
      ptcDispatches: [],
      toolOutputs: [],
      hasError: false,
      rawTokenCount: 2500,
      cardTokenEstimate: 85,
    },
  ];

  return {
    sessionId: "sess-wire-parity",
    delegationDepth: 0,
    span: { start: 10, end: 24 },
    cards,
    turnOutline: [
      {
        turn: 1,
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_010_000,
        seqRange: { start: 10, end: 14 },
        stepCount: 1,
        userExcerpt: "Never push without explicit approval",
        toolNames: ["bash"],
        ptcToolNames: [],
        errorCount: 0,
        assistantClosing: "Confirmed.",
      },
      {
        turn: 2,
        startTime: 1_700_000_060_000,
        endTime: 1_700_000_070_000,
        seqRange: { start: 20, end: 24 },
        stepCount: 1,
        userExcerpt: "Reopen ep-legacy",
        toolNames: [],
        ptcToolNames: [],
        errorCount: 0,
        assistantClosing: "Fixed API v1.",
      },
    ],
    shadowedRouteTokenCount: 25_000,
    shadowedSeqs: [10, 11, 14, 20, 21],
    latestRequestHeader: {
      config: {
        provider: "magpie-anthropic",
        model: "zcode/GLM-5.4",
        reasoningEffort: "high",
        temperature: 0.2,
      },
      tools: [{ name: "run_code", description: "PTC runner" }],
      toolHistory: { mode: "ptc" },
    },
    liveSurfacePrefix: [
      {
        seq: 8,
        type: "system/message",
        message: { role: "system", content: [{ type: "text", text: "LIVE_SYSTEM_PROMPT" }] },
        tokenCount: 100,
      },
      {
        seq: 10,
        type: "user/message",
        message: { role: "user", content: [{ type: "text", text: "Turn 1 user" }] },
        tokenCount: 50,
      },
      {
        seq: 11,
        type: "assistant/message",
        message: { role: "assistant", content: [{ type: "text", text: "Turn 1 assistant" }] },
        tokenCount: 50,
      },
      // Retained tail node BEYOND shadowedSeqs (must stay in full live prefix!)
      {
        seq: 99,
        type: "user/message",
        message: { role: "user", content: [{ type: "text", text: "RETAINED_TAIL_TURN" }] },
        tokenCount: 50,
      },
    ],
    lastActivityTime: 1_700_000_060_000,
    ...overrides,
  };
}

function makeMockJudge(verdictMap?: Record<string, "still_valid" | "narrowed" | "superseded">): JudgeBackend {
  return {
    id: "mock-jev",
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
      const answers = req.questions.map((q) => {
        if (q.id.startsWith("sup__")) {
          const instId = q.id.slice("sup__".length);
          const verdict = verdictMap?.[instId] ?? "still_valid";
          return { id: q.id, kind: "choose" as const, value: verdict, confidence: 0.92, basis: "calibrated" as const };
        }
        if (q.kind === "rate") {
          return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const };
        }
        if (q.kind === "choose") {
          return { id: q.id, kind: "choose" as const, value: q.options?.[0]?.id ?? "ep-17", confidence: 0.85, basis: "calibrated" as const };
        }
        if (q.id.startsWith("user_conflict__")) {
          return { id: q.id, kind: "verify" as const, value: "no", probability: 0.08, basis: "calibrated" as const };
        }
        return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.9, basis: "calibrated" as const };
      });
      return { answers };
    },
  };
}

function makeStubLlms() {
  const primaryCalls: LlmGenerateRequest[] = [];
  const coldCalls: LlmGenerateRequest[] = [];

  const primaryLlm: LlmClient = {
    async generate(req): Promise<LlmGenerateResponse> {
      primaryCalls.push(req);
      if (req.purpose === "steering-t2") {
        return {
          text: JSON.stringify({
            budgetProfile: "balanced",
            nextMilestone: "Wait for owner approval on #17",
            prioritySeqs: [10],
          }),
          usage: { inputTokens: 10_000, outputTokens: 180, cacheReadTokens: 9_500 },
        };
      }
      return {
        text: JSON.stringify({
          emergentInstincts: [],
          crossEpisodeDependencies: [],
          activeNextSteps: [],
        }),
        usage: { inputTokens: 11_000, outputTokens: 120, cacheReadTokens: 10_100 },
      };
    },
  };

  const coldLlm: LlmClient = {
    async generate(req): Promise<LlmGenerateResponse> {
      coldCalls.push(req);
      if (req.purpose === "pass0-cold") {
        return {
          text: JSON.stringify({
            episodes: [
              { id: "ep-17", title: "Task #17", inclusionCriteria: "Worktree #17", status: "open" },
              { id: "ep-legacy", title: "Legacy API Fix", inclusionCriteria: "API v1 fix", status: "reopened" },
            ],
            priorEpisodeUpdates: [{ id: "ep-legacy", status: "reopened" }],
            instinctGuidance: "Preserve approval gates.",
          }),
        };
      }
      if (req.purpose === "pass2-episode") {
        return {
          text: JSON.stringify({
            status: "open",
            summary: "Completed patch on commit 88408a5.",
            anchors: ["88408a5", "/tmp/systemf-task-17"],
          }),
        };
      }
      // pass2-instinct (including refinement requests)
      const firstBlock = req.messages[0]?.content[0];
      const prompt = firstBlock && firstBlock.type === "text" && typeof firstBlock.text === "string" ? firstBlock.text : "";
      if (prompt.includes("refinements")) {
        return {
          text: JSON.stringify({
            refinements: [
              {
                instinctId: "I-NARROW",
                refinedTrigger: "Only when modifying systemf/bub worktree",
                refinedReflex: "Use .git/modules/bub worktree add instead of submodule update",
                refinedWhy: "Local tape_exp commits are not on origin",
              },
            ],
          }),
        };
      }
      return {
        text: JSON.stringify({
          instincts: [
            {
              id: "INST-01",
              scope: "user",
              trigger: "Before pushing commits",
              reflex: "Wait for explicit owner approval",
              why: "Owner hard gate",
              anchorSeq: 10,
            },
          ],
        }),
      };
    },
  };

  return { primaryLlm, coldLlm, primaryCalls, coldCalls };
}

describe("orchestrator", () => {
  it("selects cache-lifecycle triggers accurately across hot-burst, pre-ttl-idle, and cold-wake", () => {
    const t0 = 1_700_000_000_000;

    // Hot burst below pressureTokens -> no compaction
    const hotLow = selectCompactionPlan({ currentTokens: 90_000, lastActivityTime: t0, now: t0 + 10 * 60_000 });
    expect(hotLow.trigger).toBe("hot-burst");
    expect(hotLow.shouldCompact).toBe(false);

    // Hot burst above pressureTokens -> warm cacheState, activeRetainTokens, current-turn owner
    const hotHigh = selectCompactionPlan({ currentTokens: 170_000, lastActivityTime: t0, now: t0 + 10 * 60_000 });
    expect(hotHigh.trigger).toBe("hot-burst");
    expect(hotHigh.shouldCompact).toBe(true);
    expect(hotHigh.cacheState).toBe("warm");
    expect(hotHigh.retainTokens).toBe(DEFAULT_POLICY.activeRetainTokens);
    expect(hotHigh.transactionOwner).toBe("current-turn");

    // Pre-TTL idle on root session -> warm cacheState, idleRetainTokens, owner null
    const idleRoot = selectCompactionPlan({
      currentTokens: 80_000,
      lastActivityTime: t0,
      now: t0 + DEFAULT_POLICY.cacheTtlMs - 5 * 60_000,
      delegationDepth: 0,
    });
    expect(idleRoot.trigger).toBe("pre-ttl-idle");
    expect(idleRoot.shouldCompact).toBe(true);
    expect(idleRoot.cacheState).toBe("warm");
    expect(idleRoot.retainTokens).toBe(DEFAULT_POLICY.idleRetainTokens);
    expect(idleRoot.transactionOwner).toBeNull();

    // Pre-TTL idle on delegated subagent session -> skipped
    const idleSub = selectCompactionPlan({
      currentTokens: 80_000,
      lastActivityTime: t0,
      now: t0 + DEFAULT_POLICY.cacheTtlMs - 5 * 60_000,
      delegationDepth: 1,
    });
    expect(idleSub.trigger).toBe("pre-ttl-idle");
    expect(idleSub.shouldCompact).toBe(false);

    // Cold wake -> cold cacheState
    const cold = selectCompactionPlan({
      currentTokens: 80_000,
      lastActivityTime: t0,
      now: t0 + DEFAULT_POLICY.cacheTtlMs + 60_000,
    });
    expect(cold.trigger).toBe("cold-wake");
    expect(cold.shouldCompact).toBe(true);
    expect(cold.cacheState).toBe("cold");
  });

  it("enforces warm-prefix wire parity on T2-Steer, runs unified downstream Pass-2, and distinguishes DSH prune stubs from prefix mutations", async () => {
    const span = buildFixtureSpan();
    const { primaryLlm, coldLlm, primaryCalls, coldCalls } = makeStubLlms();

    const orchestrator = new OntoCompactOrchestrator({
      judgeBackend: makeMockJudge(),
      primaryLlm,
      coldLlm,
      // Well within cache TTL
      now: () => span.lastActivityTime + 60_000,
    });

    const result = await orchestrator.compact(span, { cacheState: "warm" });
    expect(result.cacheState).toBe("warm");
    expect(result.steering.status).toBe("applied");
    expect(result.pass3Executed).toBe(false);
    expect(result.pass3SkippedReason).toBe("unified_steered");
    expect(primaryCalls).toHaveLength(1); // Exactly 1 bounded T2-Steer call
    expect(primaryCalls.map((c) => c.purpose)).toEqual(["steering-t2"]);
    expect(coldCalls.length).toBeGreaterThanOrEqual(2);

    const steerReq = primaryCalls[0]!;
    expect(steerReq.provider).toBe("magpie-anthropic");
    expect(steerReq.model).toBe("zcode/GLM-5.4");
    expect(steerReq.reasoningEffort).toBe("high");
    expect(steerReq.temperature).toBe(0.2);
    expect(steerReq.maxTokens).toBe(4_096);
    expect(steerReq.tools).toEqual([{ name: "run_code", description: "PTC runner" }]);
    expect(steerReq.system).toBe("LIVE_SYSTEM_PROMPT");
    expect(steerReq.sessionId).toBe("sess-wire-parity");
    // Full live surface prefix (including retained tail node seq 99) + trailing steering prompt
    expect(steerReq.messages).toHaveLength(4);
    expect(steerReq.messages[2]!.content[0]).toEqual({ type: "text", text: "RETAINED_TAIL_TURN" });

    // JEV-pinned constraints remain intact
    expect(result.checkpoint.manifest.pinnedConstraints.length).toBeGreaterThan(0);

    // Output observability: T2-Steer is metered at maxTokens=4096 and Pass-2 at 64k
    const telemetry = result.diagnosticReceipt.funnel.llmOutputTelemetry ?? [];
    expect(telemetry.some((t) => t.purpose === "steering-t2" && t.maxTokens === 4_096)).toBe(true);
    expect(telemetry.every((t) => !t.truncationRisk)).toBe(true);
    expect(result.diagnosticReceipt.funnel.truncationRiskCount).toBe(0);

    // A `pruned` node WITHOUT a DSH replacement record is an in-place mutation of a previously
    // hot prefix and MUST throw HotPrefixIntegrityError.
    const mutatedSpan = buildFixtureSpan({
      liveSurfacePrefix: [
        ...span.liveSurfacePrefix,
        {
          seq: 14,
          type: "tool/result",
          message: { role: "tool", content: [{ type: "text", text: "[pruned]" }] },
          tokenCount: 10,
          pruned: true,
        },
      ],
    });
    expect(() =>
      buildHotPrefixRequest(mutatedSpan, DEFAULT_POLICY, "steer", "steering-t2", 1_500),
    ).toThrow(HotPrefixIntegrityError);

    // A DSH tool-result prune-replacement stub (with `replacementSourceSeqs`) is the live surface
    // itself and is replayed verbatim, never rejected.
    const stubSpan = buildFixtureSpan({
      liveSurfacePrefix: [
        ...span.liveSurfacePrefix,
        {
          seq: 14,
          type: "tool/result",
          message: { role: "tool", content: [{ type: "text", text: "[pruned]" }] },
          tokenCount: 10,
          pruned: true,
          replacementSourceSeqs: [13],
        },
      ],
    });
    const stubReq = buildHotPrefixRequest(stubSpan, DEFAULT_POLICY, "steer", "steering-t2", 1_500);
    expect(stubReq.messages.some((m) => m.content[0]?.type === "text" && m.content[0].text === "[pruned]")).toBe(true);
  });

  it("replays real DSH prune-replacement stubs on warm steering-t2 without a prefix-integrity failure", async () => {
    const parsed = buildPrunedSession();
    const shadowedSeqs = [4, 6, 12, 14, 16];
    const span = projectSessionSpan(parsed, {
      startSeq: Math.min(...shadowedSeqs),
      endSeq: Math.max(...shadowedSeqs),
      liveUpToSeq: 18,
      shadowedSeqs,
      applyPrunesToLiveSurface: true,
    });

    // The live surface carries the stub in place of the original, and the stub records its source.
    expect(span.liveSurfacePrefix.some((n) => n.seq === 8)).toBe(false);
    const stub = span.liveSurfacePrefix.find((n) => n.seq === 12);
    expect(stub?.pruned).toBe(true);
    expect(stub?.replacementSourceSeqs).toEqual([8]);
    expect(stub?.message.content[0]).toEqual({ type: "text", text: "[pruned tool output]" });

    const { primaryLlm, coldLlm, primaryCalls } = makeStubLlms();
    const orchestrator = new OntoCompactOrchestrator({
      judgeBackend: makeMockJudge(),
      primaryLlm,
      coldLlm,
      now: () => span.lastActivityTime + 60_000,
    });

    const result = await orchestrator.compact(span, { cacheState: "warm" });
    expect(result.steering.status).toBe("applied");
    expect(primaryCalls).toHaveLength(1);
    expect(primaryCalls[0]!.purpose).toBe("steering-t2");
    // The steering request carries the stub verbatim as part of the live prefix (not a failure).
    expect(
      primaryCalls[0]!.messages.some(
        (m) => m.content[0]?.type === "text" && m.content[0].text === "[pruned tool output]",
      ),
    ).toBe(true);
  });

  it("never calls primaryLlm in cold cacheState or when steering is off, and runs identical unified downstream Pass-2", async () => {
    const span = buildFixtureSpan();

    // 1. steering: "off" skips T2-Steer even when cacheState === "warm"
    const disabledStubs = makeStubLlms();
    const disabledOrch = new OntoCompactOrchestrator({
      policy: { steering: "off" },
      judgeBackend: makeMockJudge(),
      primaryLlm: disabledStubs.primaryLlm,
      coldLlm: disabledStubs.coldLlm,
      now: () => span.lastActivityTime + 60_000,
    });
    const disabledRes = await disabledOrch.compact(span, { cacheState: "warm" });
    expect(disabledRes.steering.status).toBe("disabled");
    expect(disabledStubs.primaryCalls).toHaveLength(0);
    expect(disabledStubs.coldCalls.length).toBeGreaterThanOrEqual(2);

    // 2. Cold cacheState must NEVER invoke primaryLlm
    const coldStubs = makeStubLlms();
    const coldOrch = new OntoCompactOrchestrator({
      judgeBackend: makeMockJudge(),
      primaryLlm: coldStubs.primaryLlm,
      coldLlm: coldStubs.coldLlm,
      now: () => span.lastActivityTime + DEFAULT_POLICY.cacheTtlMs + 5000,
    });
    const coldRes = await coldOrch.compact(span, { cacheState: "cold" });
    expect(coldRes.steering.status).toBe("skipped_cold");
    expect(coldRes.pass3Executed).toBe(false);
    expect(coldRes.pass3SkippedReason).toBe("cold_mode");
    expect(coldStubs.primaryCalls).toHaveLength(0);
    expect(coldRes.primaryLlmRequests).toHaveLength(0);
    expect(coldStubs.coldCalls.length).toBeGreaterThanOrEqual(2);
    expect(coldStubs.coldCalls.every((req) => req.maxTokens === AUTHORING_MAX_OUTPUT_TOKENS)).toBe(true);
  });

  it("keeps the measured zcode pair as DEFAULT_POLICY defaults with the gemini pair only an explicit override", () => {
    expect(DEFAULT_POLICY.model).toBe("zcode/GLM-5.4");
    expect(DEFAULT_POLICY.coldSummarizer.model).toBe("zcode/GLM-5.3-Flash");
    expect(DEFAULT_POLICY.steering).toBe("auto");
    expect(DEFAULT_POLICY.maxPass3OutputTokens).toBe(800);
    const geminiPolicy = {
      ...DEFAULT_POLICY,
      model: "auto/gemini-4-neon",
      coldSummarizer: { provider: "magpie", model: "auto/gemini-4-hydrogen" },
    };
    expect(geminiPolicy.model).toBe("auto/gemini-4-neon");
    expect(geminiPolicy.coldSummarizer.model).toBe("auto/gemini-4-hydrogen");

    // Owner ruling on the replay driver: zcode is the silent default, gemini only an
    // explicit flag override, and the hot floor is the full 64k authoring cap.
    const replaySrc = readFileSync(new URL("../../src/pipeline/replay.ts", import.meta.url), "utf8");
    expect(replaySrc).toContain('getArg("--cold-model") ?? "zcode/GLM-5.3-Flash"');
    expect(replaySrc).toContain('getArg("--primary-model") ?? "zcode/GLM-5.4"');
    expect(replaySrc).not.toContain('getArg("--cold-model") ?? "auto/gemini-4-hydrogen"');
    expect(replaySrc).not.toContain('getArg("--primary-model") ?? "auto/gemini-4-neon"');
    expect(replaySrc).toContain('getArg("--hot-max-tokens-floor") ?? String(AUTHORING_MAX_OUTPUT_TOKENS)');
  });

  it("preserves immutable JEV-pinned hard constraints and counts attempted pin mutations via countBlockedPinMutations", async () => {
    const span = buildFixtureSpan();
    const { coldLlm } = makeStubLlms();
    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeMockJudge(),
      primaryLlm: { async generate() { return { text: JSON.stringify({ budgetProfile: "balanced" }) }; } },
      coldLlm,
      now: () => span.lastActivityTime + 30_000,
    });
    const res = await orch.compact(span, { cacheState: "warm" });
    const pin1 = res.checkpoint.manifest.pinnedConstraints.find((p) => p.id === "PIN-01");
    expect(pin1?.text).toContain("Never push without explicit approval");

    const blocked = countBlockedPinMutations(
      {
        dropPinnedConstraintIds: ["PIN-01"],
        pinnedConstraints: [{ id: "PIN-01", text: "Softened tampered rule" }],
      },
      res.checkpoint.manifest.pinnedConstraints,
    );
    expect(blocked).toBeGreaterThanOrEqual(2);
  });

  it("executes multi-compaction round-trip with supersession, narrowing, and closed->reopened episode merge", async () => {
    const priorCheckpoint = `<compacted-summary>
## Active Instincts & Constraints
- **I-OBS** [session; seq 2]: old workaround
- **I-NARROW** [repo/env; seq 3]: broad submodule rule

## Episodes & Active State
### ep-legacy — Legacy API Fix (closed; seq 1..5)
Initial API workaround done.
[Closed stub — drill-down seqs: 1..5]

\`\`\`json onto-compact-manifest
${JSON.stringify({
  schemaVersion: 1,
  episodes: [
    {
      id: "ep-legacy",
      title: "Legacy API Fix",
      status: "closed",
      summary: "Initial API workaround done.\n[Closed stub — drill-down seqs: 1..5]",
      anchors: ["old-sha-111"],
      seqRanges: [{ start: 1, end: 5 }],
      lastUpdatedTurn: 1,
    },
  ],
  instincts: [
    {
      id: "I-OBS",
      trigger: "Calling API v1",
      reflex: "Sleep 5 seconds",
      why: "Old rate limit bug",
      scope: "session",
      anchorSeq: 2,
      lastConfirmedTurn: 1,
    },
    {
      id: "I-NARROW",
      trigger: "Running git submodule update",
      reflex: "Never run submodule update",
      why: "Missing local commits",
      scope: "repo/env",
      anchorSeq: 3,
      lastConfirmedTurn: 1,
    },
  ],
  pinnedConstraints: [],
})}
\`\`\`
</compacted-summary>`;

    const span = buildFixtureSpan({ priorCheckpointText: priorCheckpoint });
    const { primaryLlm, coldLlm } = makeStubLlms();
    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeMockJudge({ "I-OBS": "superseded", "I-NARROW": "narrowed" }),
      primaryLlm,
      coldLlm,
    });

    const result = await orch.compact(span, { cacheState: "cold" });
    const parsed = parseCheckpoint(result.checkpoint.renderedText, {
      manifest: result.checkpoint.manifestArtifact,
    });
    expect(parsed.isLegacyFallback).toBe(false);
    expect(parsed.manifestSource).toBe("journal");

    // Obsoleted instinct removed
    expect(parsed.manifest.instincts.some((i) => i.id === "I-OBS")).toBe(false);
    // Narrowed instinct refined in place rather than dropped
    const narrowed = parsed.manifest.instincts.find((i) => i.id === "I-NARROW");
    expect(narrowed).toBeDefined();
    expect(narrowed!.reflex).toContain(".git/modules/bub");
    // Closed episode reopened cleanly with merged anchors & seqRanges
    const reopened = parsed.manifest.episodes.find((e) => e.id === "ep-legacy");
    expect(reopened?.status).toBe("open");
    expect(reopened?.anchors).toContain("old-sha-111");
  });

  it("namespaces newly distilled instincts per parallel chunk so LLM example IDs never collide", async () => {
    const manyCards: StepCard[] = Array.from({ length: 50 }, (_, idx) => ({
      cardId: `T01-S${String(idx + 1).padStart(2, "0")}`,
      turn: 1,
      step: idx + 1,
      time: 1_700_000_000_000 + idx * 1000,
      seqRange: { start: 10 + idx * 4, end: 13 + idx * 4 },
      seqs: [10 + idx * 4, 11 + idx * 4],
      userExcerpts: [],
      assistantText: `Step ${idx + 1} lesson`,
      toolCalls: [],
      ptcDispatches: [],
      toolOutputs: [],
      hasError: false,
      rawTokenCount: 400,
      cardTokenEstimate: 40,
    }));

    const span = buildFixtureSpan({ cards: manyCards, shadowedRouteTokenCount: 50_000 });
    let instinctCallCount = 0;
    const purposesSeen: string[] = [];
    const coldLlm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        purposesSeen.push(req.purpose);
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-1", title: "Main", inclusionCriteria: "All", status: "open" }],
              priorEpisodeUpdates: [],
              instinctGuidance: "Extract all.",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          return { text: JSON.stringify({ status: "open", summary: "Done", anchors: [] }) };
        }
        // M2 global consolidation: an exact singleton partition (no merges) keeps every rule.
        if (req.purpose === "pass2-consolidate") {
          const promptText = req.messages[0]!.content
            .map((b) => (b.type === "text" ? b.text : ""))
            .join("\n");
          const listMatch = /^(\[.*\])$/m.exec(promptText);
          const ids2: string[] = listMatch ? (JSON.parse(listMatch[1]!) as Array<{ id: string }>).map((x) => x.id) : [];
          return { text: JSON.stringify({ groups: ids2.map((id) => [id]) }) };
        }
        if (req.purpose === "pass2-recover") {
          return { text: JSON.stringify({ instincts: [] }) };
        }
        // Both parallel chunks deliberately emit the same LLM example ID "INST-01"!
        instinctCallCount++;
        const n = instinctCallCount;
        return {
          text: JSON.stringify({
            instincts: [
              {
                id: "INST-01",
                scope: "repo/env",
                trigger: n === 1 ? "Using tools.edit on files" : "Running uv sync on worktree",
                reflex: n === 1 ? "Re-read exact lines first" : "Use venv python directly",
                why: n === 1 ? "old_string must match verbatim" : "uv downgrades ptb 22.8 to 22.7",
                anchorSeq: n * 100,
              },
            ],
          }),
        };
      },
    };

    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeMockJudge(),
      primaryLlm: coldLlm,
      coldLlm,
    });
    const res = await orch.compact(span, { cacheState: "cold" });
    expect(instinctCallCount).toBe(2);
    expect(purposesSeen).toContain("pass2-consolidate");
    expect(res.checkpoint.manifest.instincts).toHaveLength(2);
    const triggers = res.checkpoint.manifest.instincts.map((i) => i.trigger);
    expect(triggers).toContain("Using tools.edit on files");
    expect(triggers).toContain("Running uv sync on worktree");
  });

  describe("WS8a rollback: small decision-carrying closed episodes are exempt from one-line collapse", () => {
    const mkCard = (idx: number, start: number, end: number): StepCard => ({
      cardId: `T01-S${String(idx).padStart(2, "0")}`,
      turn: 1,
      step: idx,
      time: 1_700_000_000_000 + idx * 1000,
      seqRange: { start, end },
      seqs: [start, end],
      userExcerpts: [],
      assistantText: `Step ${idx} content`,
      toolCalls: [],
      ptcDispatches: [],
      toolOutputs: [],
      hasError: false,
      rawTokenCount: 300,
      cardTokenEstimate: 40,
    });

    // Route the decline-episode cards (seq >= 100) to the second episode option, everything
    // else to the first.
    const routingJudge = (smallCardId: string): JudgeBackend => ({
      id: "mock-jev-route",
      capabilities: {
        calibrated: true, probability: true, confidence: true, independentQuestions: true,
        batch: true, structuredCriteria: true, maxQuestions: 128, maxOptions: 255, maxLevels: 10, stateTokenBudget: 32_000,
      },
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        const answers = req.questions.map((q) => {
          if (q.kind === "rate") {
            return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const };
          }
          if (q.kind === "choose") {
            const routed = q.id === `s1b_ep__${smallCardId}`;
            const idx = routed ? 1 : 0;
            return { id: q.id, kind: "choose" as const, value: q.options?.[idx]?.id ?? q.options?.[0]?.id ?? "ep-main", confidence: 0.85, basis: "calibrated" as const };
          }
          return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.9, basis: "calibrated" as const };
        });
        return { answers };
      },
    });

    const coldEpisodeHarness = (_smallEnd: number, episodes: Array<Record<string, unknown>>) => {
      const prompts: string[] = [];
      const coldLlm: LlmClient = {
        async generate(req): Promise<LlmGenerateResponse> {
          const promptText = req.messages
            .map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join(""))
            .join("\n");
          if (req.purpose === "pass0-cold") {
            return {
              text: JSON.stringify({
                episodes,
                priorEpisodeUpdates: [],
                instinctGuidance: "Capture everything.",
              }),
            };
          }
          if (req.purpose === "pass2-episode") {
            prompts.push(promptText);
            return { text: JSON.stringify({ status: "closed", summary: "Closed out.", anchors: [] }) };
          }
          if (req.purpose === "pass2-instinct" || req.purpose === "pass2-recover") {
            return { text: JSON.stringify({ instincts: [] }) };
          }
          if (req.purpose === "pass2-consolidate") {
            return { text: JSON.stringify({ groups: [] }) };
          }
          return { text: "{}" };
        },
      };
      return { coldLlm, prompts };
    };

    it("isSmallClosedEpisode: <= 2 ranges covering <= 12 seqs is small", () => {
      expect(isSmallClosedEpisode([{ start: 110, end: 114 }])).toBe(true);
      expect(isSmallClosedEpisode([{ start: 110, end: 112 }, { start: 120, end: 121 }])).toBe(true);
      expect(isSmallClosedEpisode([{ start: 10, end: 100 }])).toBe(false);
      expect(
        isSmallClosedEpisode([
          { start: 10, end: 12 },
          { start: 20, end: 22 },
          { start: 30, end: 32 },
        ]),
      ).toBe(false);
    });

    it("cold Pass 2 writes the multi-line decision directive for a small closed episode but the one-line decision directive for a long one", async () => {
      // ep-02-decline-609 shape: one card covering seq 110..114 (5 seqs).
      const smallCard = mkCard(2, 110, 114);
      const mainCard = mkCard(1, 10, 14);
      const span = buildFixtureSpan({
        cards: [mainCard, smallCard],
        span: { start: 10, end: 114 },
        shadowedRouteTokenCount: 30_000,
      });
      const episodes = [
        { id: "ep-main", title: "Main work", inclusionCriteria: "Main thread", status: "open" },
        { id: "ep-decline", title: "Decline of offered lane work", inclusionCriteria: "Lane decline decision", status: "closed" },
      ];
      const { coldLlm, prompts } = coldEpisodeHarness(114, episodes);
      const orch = new OntoCompactOrchestrator({
        judgeBackend: routingJudge(smallCard.cardId),
        primaryLlm: coldLlm,
        coldLlm,
      });
      await orch.compact(span, { cacheState: "cold" });
      const smallPrompt = prompts.find((p) => p.includes('Summarize episode "ep-decline"'))!;
      expect(smallPrompt).toContain("CLOSED and SMALL");
      expect(smallPrompt).toContain("preserving the operative decision");
      const openPrompt = prompts.find((p) => p.includes('Summarize episode "ep-main"'))!;
      expect(openPrompt).toContain("this episode is OPEN");

      // A long closed episode (91 seqs) gets the one-line directive — which must still name
      // the operative decision, not just the topic.
      const bigCard = mkCard(2, 110, 200);
      const spanBig = buildFixtureSpan({
        cards: [mainCard, bigCard],
        span: { start: 10, end: 200 },
        shadowedRouteTokenCount: 30_000,
      });
      const big = coldEpisodeHarness(200, episodes);
      const orchBig = new OntoCompactOrchestrator({
        judgeBackend: routingJudge(bigCard.cardId),
        primaryLlm: big.coldLlm,
        coldLlm: big.coldLlm,
      });
      await orchBig.compact(spanBig, { cacheState: "cold" });
      const bigPrompt = big.prompts.find((p) => p.includes('Summarize episode "ep-decline"'))!;
      expect(bigPrompt).toContain("ONE single line");
      expect(bigPrompt).toContain("naming the operative decision or outcome");
      expect(bigPrompt).not.toContain("CLOSED and SMALL");
    });

    it("warm-steered unified Pass-2 applies SMALL-CLOSED exemption identically to cold", async () => {
      const smallCard = mkCard(2, 110, 114);
      const mainCard = mkCard(1, 10, 14);
      const span = buildFixtureSpan({
        cards: [mainCard, smallCard],
        span: { start: 10, end: 114 },
        shadowedRouteTokenCount: 30_000,
      });
      const episodePrompts: string[] = [];
      const primaryLlm: LlmClient = {
        async generate(): Promise<LlmGenerateResponse> {
          return { text: JSON.stringify({ budgetProfile: "balanced" }), usage: { inputTokens: 100, outputTokens: 20 } };
        },
      };
      const coldLlm: LlmClient = {
        async generate(req): Promise<LlmGenerateResponse> {
          if (req.purpose === "pass0-cold") {
            return {
              text: JSON.stringify({
                episodes: [
                  { id: "ep-main", title: "Main work", inclusionCriteria: "Main thread", status: "open" },
                  { id: "ep-decline", title: "Decline of offered lane work", inclusionCriteria: "Lane decline decision", status: "closed" },
                ],
                priorEpisodeUpdates: [],
                instinctGuidance: "Capture everything.",
              }),
              usage: { inputTokens: 100, outputTokens: 50 },
            };
          }
          if (req.purpose === "pass2-episode") {
            episodePrompts.push(
              req.messages.map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join("")).join("\n"),
            );
            return { text: JSON.stringify({ status: "closed", summary: "Declined lane.", anchors: [] }) };
          }
          return { text: JSON.stringify({ instincts: [] }) };
        },
      };
      const orch = new OntoCompactOrchestrator({
        judgeBackend: routingJudge(smallCard.cardId),
        primaryLlm,
        coldLlm,
        now: () => span.lastActivityTime + 30_000,
      });
      await orch.compact(span, { cacheState: "warm" });
      const smallPrompt = episodePrompts.find((p) => p.includes('Summarize episode "ep-decline"'))!;
      expect(smallPrompt).toContain("CLOSED and SMALL");
      expect(smallPrompt).toContain("up to 4 short lines");
    });
  });

  describe("P-core-52 task taxonomy, category routing, authorConcurrency, and JEV usage", () => {
    it("classifies every LlmGenerateRequest purpose into T2 / T3 / T4 exhaustively", () => {
      const expected: Record<LlmGenerateRequest["purpose"], "T2" | "T3" | "T4"> = {
        "steering-t2": "T2",
        "pass3-hot": "T2",
        "diag-critique": "T2",
        "pass2-episode": "T3",
        "pass2-categories": "T3",
        "pass0-cold": "T4",
        "pass2-instinct": "T4",
        "pass2-consolidate": "T4",
        "pass2-recover": "T4",
      };
      for (const [purpose, category] of Object.entries(expected)) {
        expect(classifyLlmPurpose(purpose as LlmGenerateRequest["purpose"])).toBe(category);
      }
      const policy = {
        ...DEFAULT_POLICY,
        provider: "sess-p",
        model: "sess-m",
        coldSummarizer: { provider: "cold-p", model: "cold-m" },
        categoryModels: {
          reasoning: { provider: "hi-p", model: "hi-m" },
        },
      };
      expect(resolveCategoryModelRoute("steering-t2", policy)).toEqual({ provider: "sess-p", model: "sess-m" });
      expect(resolveCategoryModelRoute("pass2-episode", policy)).toEqual({ provider: "cold-p", model: "cold-m" });
      expect(resolveCategoryModelRoute("pass2-categories", policy)).toEqual({ provider: "cold-p", model: "cold-m" });
      expect(resolveCategoryModelRoute("pass0-cold", policy)).toEqual({ provider: "hi-p", model: "hi-m" });
      expect(resolveCategoryModelRoute("pass2-instinct", policy)).toEqual({ provider: "hi-p", model: "hi-m" });
      expect(resolveCategoryModelRoute("pass2-consolidate", policy)).toEqual({ provider: "hi-p", model: "hi-m" });
      expect(resolveCategoryModelRoute("pass2-recover", policy)).toEqual({ provider: "hi-p", model: "hi-m" });
    });

    it("routes T3 vs T4 independently, bounds peak concurrency via authorConcurrency, and exports JEV usage", async () => {
      const span = buildFixtureSpan();
      const recordedRoutes: Array<{ purpose: LlmGenerateRequest["purpose"]; provider: string; model: string }> = [];
      let inFlight = 0;
      let peakInFlight = 0;

      const { primaryLlm, coldLlm: baseCold } = makeStubLlms();
      const trackingCold: LlmClient = {
        async generate(req) {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          recordedRoutes.push({ purpose: req.purpose, provider: req.provider, model: req.model });
          try {
            await new Promise((r) => setTimeout(r, 10));
            return await baseCold.generate(req);
          } finally {
            inFlight -= 1;
          }
        },
      };

      const baseJudge = makeMockJudge();
      const usageJudge: JudgeBackend = {
        ...baseJudge,
        async complete(req) {
          const res = await baseJudge.complete(req);
          return {
            ...res,
            model: "jev-1.13.0",
            usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
          };
        },
      };

      const orch = new OntoCompactOrchestrator({
        policy: {
          provider: "magpie-lan",
          model: "zcode/GLM-5.3-Flash",
          coldSummarizer: { provider: "magpie-lan", model: "zcode/GLM-5.3-Flash" },
          categoryModels: {
            reasoning: { provider: "magpie-lan", model: "zcode/GLM-5.4" },
          },
        },
        authorConcurrency: 1,
        judgeBackend: usageJudge,
        primaryLlm,
        coldLlm: trackingCold,
        now: () => span.lastActivityTime + DEFAULT_POLICY.cacheTtlMs + 5000,
      });

      const res = await orch.compact(span, { cacheState: "cold" });
      expect(peakInFlight).toBe(1);
      const t3Calls = recordedRoutes.filter((r) => classifyLlmPurpose(r.purpose) === "T3");
      const t4Calls = recordedRoutes.filter((r) => classifyLlmPurpose(r.purpose) === "T4");
      expect(t3Calls.length).toBeGreaterThanOrEqual(1);
      expect(t4Calls.length).toBeGreaterThanOrEqual(2);
      expect(t3Calls.every((r) => r.model === "zcode/GLM-5.3-Flash")).toBe(true);
      expect(t4Calls.every((r) => r.model === "zcode/GLM-5.4")).toBe(true);
      expect(res.diagnosticReceipt.jevCalibration.usage).toEqual({
        inputTokens: res.diagnosticReceipt.jevCalibration.batchCount * 100,
        outputTokens: res.diagnosticReceipt.jevCalibration.batchCount * 10,
        totalTokens: res.diagnosticReceipt.jevCalibration.batchCount * 110,
        reportedCalls: res.diagnosticReceipt.jevCalibration.batchCount,
        model: "jev-1.13.0",
      });
    });

    it("rejects non-positive authorConcurrency and aborts queued cold calls cleanly", async () => {
      const { primaryLlm, coldLlm } = makeStubLlms();
      expect(
        () =>
          new OntoCompactOrchestrator({
            primaryLlm,
            coldLlm,
            authorConcurrency: 0,
          }),
      ).toThrow(/authorConcurrency/);
    });

    it("never pre-truncates narrowed instinct refinedTrigger/refinedReflex with ellipsis (INV-06)", async () => {
      const longTrigger =
        "Running multi-phase structural verification over /app/trunc.db and /app/recover.json while parser-recovery and engine-verification episodes remain open across checkpoints and pending final validation checks";
      const longReflex =
        "Keep parser-recovery closed by step 45, track engine-verification as a distinct episode from step 46 onward, preserve /app/recover.json unchanged with verified byte parity, and confirm every table row and checksum before declaring final completion";
      expect(longTrigger.length).toBeGreaterThan(200);
      expect(longReflex.length).toBeGreaterThan(220);

      const priorCheckpoint = [
        "<compacted-summary>",
        "## Active Instincts & Constraints",
        "- INST-C1-04 [user; seq 10]: When running phases on /app/trunc.db -> keep /app/recover.json unchanged. (Why: phase contract)",
        "## Episodes & Active State",
        "### ep-17 — Task #17 (open; seq 1..10)",
        "Initial work.",
        "</compacted-summary>",
      ].join("\n");

      const span = buildFixtureSpan({
        priorCheckpointText: priorCheckpoint,
        priorCheckpointManifest: {
          schemaVersion: 2,
          episodes: [
            {
              id: "ep-17",
              status: "open",
              lastUpdatedTurn: 1,
            },
          ],
          instincts: [
            {
              id: "INST-C1-04",
              scope: "user",
              anchorSeq: 10,
              lastConfirmedTurn: 1,
            },
          ],
          pinnedConstraints: [],
        },
      });
      const { primaryLlm, coldLlm: baseCold } = makeStubLlms();
      const coldLlm: LlmClient = {
        async generate(req) {
          const firstBlock = req.messages[0]?.content[0];
          const prompt =
            firstBlock && firstBlock.type === "text" && typeof firstBlock.text === "string"
              ? firstBlock.text
              : "";
          if (req.purpose === "pass2-instinct" && prompt.includes("refinements")) {
            return {
              text: JSON.stringify({
                refinements: [
                  {
                    instinctId: "INST-C1-04",
                    refinedTrigger: longTrigger,
                    refinedReflex: longReflex,
                    refinedWhy: "Phase contract verified across checkpoints",
                  },
                ],
              }),
            };
          }
          return baseCold.generate(req);
        },
      };

      const baseJudge = makeMockJudge();
      const narrowingJudge: JudgeBackend = {
        ...baseJudge,
        async complete(req) {
          const res = await baseJudge.complete(req);
          const answers = res.answers.map((a) =>
            a.id === "sup__INST-C1-04"
              ? { ...a, value: "narrowed" as const }
              : a,
          );
          return { ...res, answers };
        },
      };

      const orch = new OntoCompactOrchestrator({
        judgeBackend: narrowingJudge,
        primaryLlm,
        coldLlm,
        now: () => span.lastActivityTime + DEFAULT_POLICY.cacheTtlMs + 5000,
      });
      const res = await orch.compact(span, { cacheState: "cold" });
      const inst = res.checkpoint.manifest.instincts.find((i) => i.id === "INST-C1-04");
      expect(inst).toBeDefined();
      expect(inst!.trigger).toBe(longTrigger);
      expect(inst!.reflex).toBe(longReflex);
      expect(inst!.trigger).not.toMatch(/(…|\.\.\.)\s*$/);
      expect(inst!.reflex).not.toMatch(/(…|\.\.\.)\s*$/);

      const renderedLine = res.checkpoint.renderedText
        .split("\n")
        .find((line) => line.includes("INST-C1-04"));
      expect(renderedLine).toBeDefined();
      expect(renderedLine).toContain(longReflex);
      expect(renderedLine).not.toContain(`${longReflex.slice(0, 100)}…`);
    });

    it("commits cleanly with usedFallback=false when zero delta step cards reach compaction under jevFailClosed", async () => {
      const priorCheckpoint = [
        "<compacted-summary>",
        "## Active Instincts & Constraints",
        "- INST-C1-01 [repo/env; seq 10]: When building /app/doom -> pass MIPS_CC=mips-linux-gnu-gcc. (Why: native gcc targets x86_64)",
        "## Episodes & Active State",
        "### ep-1 — Build MIPS binary (open; seq 1..10)",
        "Cross-compiling /app/doom for mips.",
        "</compacted-summary>",
      ].join("\n");

      const baseSpan = buildFixtureSpan({
        priorCheckpointText: priorCheckpoint,
        priorCheckpointManifest: {
          schemaVersion: 2,
          episodes: [{ id: "ep-1", status: "open", lastUpdatedTurn: 1 }],
          instincts: [{ id: "INST-C1-01", scope: "repo/env", anchorSeq: 10, lastConfirmedTurn: 1 }],
          pinnedConstraints: [],
        },
      });
      const zeroCardSpan: ProjectedSpan = {
        ...baseSpan,
        cards: [],
        turnOutline: [],
        shadowedSeqs: [225],
        shadowedRouteTokenCount: 2_500,
      };

      const { primaryLlm, coldLlm } = makeStubLlms();
      let llmCalls = 0;
      const countingColdLlm: LlmClient = {
        async generate(req) {
          llmCalls += 1;
          return coldLlm.generate(req);
        },
      };
      const countingPrimaryLlm: LlmClient = {
        async generate(req) {
          llmCalls += 1;
          return primaryLlm.generate(req);
        },
      };
      let stage1Requests = 0;
      const baseJudge = makeMockJudge();
      const trackingJudge: JudgeBackend = {
        ...baseJudge,
        async complete(req) {
          if (req.questions.some((q) => q.id.startsWith("s1a_") || q.id.startsWith("s1b_"))) {
            stage1Requests += 1;
          }
          return baseJudge.complete(req);
        },
      };

      const orch = new OntoCompactOrchestrator({
        judgeBackend: trackingJudge,
        jevFailClosed: true,
        primaryLlm: countingPrimaryLlm,
        coldLlm: countingColdLlm,
        now: () => zeroCardSpan.lastActivityTime + DEFAULT_POLICY.cacheTtlMs + 5000,
      });

      const res = await orch.compact(zeroCardSpan, { cacheState: "cold" });
      expect(llmCalls).toBe(0);
      expect(res.primaryLlmRequests).toHaveLength(0);
      expect(res.coldLlmRequests).toHaveLength(0);
      expect(stage1Requests).toBe(0);
      expect(res.diagnosticReceipt.outcome).toBe("committed");
      expect(res.diagnosticReceipt.jevCalibration.usedFallback).toBe(false);
      expect(res.diagnosticReceipt.jevCalibration.fallbackReason).toBeUndefined();
      expect(res.diagnosticReceipt.jevCalibration.stage1ACalls).toBe(0);
      expect(res.diagnosticReceipt.jevCalibration.stage1BCalls).toBe(0);
      expect(res.diagnosticReceipt.jevCalibration.windowFailures1A).toBe(0);
      expect(res.diagnosticReceipt.jevCalibration.windowFailures1B).toBe(0);
      expect(validateDiagnosticReceipt(res.diagnosticReceipt).valid).toBe(true);
      expect(res.checkpoint.manifest.episodes.some((e) => e.id === "ep-1")).toBe(true);
      expect(res.checkpoint.manifest.instincts.some((i) => i.id === "INST-C1-01")).toBe(true);

      // When a zero-card checkpoint-only span cannot strictly shrink (e.g. shadowedRouteTokenCount <= checkpoint),
      // the fast-path fails closed with ShrinkInvariantError without burning LLM or JEV calls.
      const nonShrinkingSpan: ProjectedSpan = {
        ...zeroCardSpan,
        shadowedRouteTokenCount: res.checkpoint.tokenCount,
      };
      await expect(orch.compact(nonShrinkingSpan, { cacheState: "cold" })).rejects.toThrow(ShrinkInvariantError);
      expect(llmCalls).toBe(0);
      expect(stage1Requests).toBe(0);
    });

    it("allocates strictly non-colliding C2+ instinct IDs so prior [user] rules are never overwritten", async () => {
      const priorCheckpoint = [
        "<compacted-summary>",
        "## Active Instincts & Constraints",
        "- INST-C1-01 [user; seq 10]: When building /app/doom/doomgeneric_mips -> compile with mips-linux-gnu-gcc -mips1 -msoft-float. (Why: MIPS1 VM has no FPU) (Applies while: targeting /app/doom/doomgeneric_mips on MIPS1 without FPU)",
        "## Episodes & Active State",
        "### ep-1 — Build MIPS binary (open; seq 1..10)",
        "Cross-compiling /app/doom for mips1.",
        "</compacted-summary>",
      ].join("\n");

      const c2Span = buildFixtureSpan({
        priorCheckpointText: priorCheckpoint,
        priorCheckpointManifest: {
          schemaVersion: 2,
          episodes: [{ id: "ep-1", status: "open", lastUpdatedTurn: 1 }],
          instincts: [
            {
              id: "INST-C1-01",
              scope: "user",
              anchorSeq: 10,
              lastConfirmedTurn: 1,
              appliesWhile: "targeting /app/doom/doomgeneric_mips on MIPS1 without FPU",
            },
          ],
          pinnedConstraints: [],
        },
      });

      const coldLlm: LlmClient = {
        async generate(req) {
          if (req.purpose === "pass0-cold") {
            return {
              text: JSON.stringify({
                episodes: [
                  {
                    id: "ep-1",
                    title: "Build MIPS binary",
                    inclusionCriteria: "MIPS build and test",
                    status: "open",
                  },
                ],
                priorEpisodeUpdates: [],
                instinctGuidance: "Preserve compiler and runtime rules.",
              }),
            };
          }
          if (req.purpose === "pass2-episode") {
            return {
              text: JSON.stringify({
                title: "Build MIPS binary",
                status: "open",
                summary: "Continuing /app/doom build and verification.",
                anchors: ["/app/doom/doomgeneric_mips"],
                crossEpisodeDependencies: [],
                activeNextSteps: [],
              }),
            };
          }
          if (req.purpose === "pass2-instinct") {
            // Model emits the default example id "INST-01" (which previously became INST-C1-01 and overwrote prior!)
            return {
              text: JSON.stringify({
                instincts: [
                  {
                    id: "INST-01",
                    scope: "session",
                    trigger: "Running pytest inside /tmp/repo-wt",
                    reflex: "Invoke /tmp/repo-wt/.venv/bin/python -m pytest directly",
                    why: "uv run downgrades the venv",
                    anchorSeq: 105,
                  },
                ],
              }),
            };
          }
          return { text: "{}" };
        },
      };

      const orch = new OntoCompactOrchestrator({
        judgeBackend: makeMockJudge(),
        primaryLlm: coldLlm,
        coldLlm,
        now: () => c2Span.lastActivityTime + DEFAULT_POLICY.cacheTtlMs + 5000,
      });

      const res = await orch.compact(c2Span, { cacheState: "cold" });
      const ids = res.checkpoint.manifest.instincts.map((i) => i.id);
      // Every instinct has a unique ID
      expect(new Set(ids).size).toBe(ids.length);
      // C1's [user] instinct survives intact with its original ID and premise
      const c1 = res.checkpoint.manifest.instincts.find((i) => i.id === "INST-C1-01")!;
      expect(c1).toBeDefined();
      expect(c1.scope).toBe("user");
      expect(c1.reflex).toContain("mips-linux-gnu-gcc");
      expect(c1.appliesWhile).toContain("MIPS1 without FPU");
      // C2's newly distilled instinct gets a non-colliding ID (>= INST-C2-01) and does NOT inherit C1's premise
      const c2 = res.checkpoint.manifest.instincts.find((i) => i.id !== "INST-C1-01")!;
      expect(c2).toBeDefined();
      expect(c2.id).toMatch(/^INST-C2-/);
      expect(c2.reflex).toContain("/tmp/repo-wt/.venv/bin/python");
      expect(c2.appliesWhile).toBeUndefined();
    });
  });

  describe("Track B & C: de-hardcoded prompts, anti-premature closure guard, and stale dep filtering", () => {
    it("emits no hardcoded dm:@lead, dm:@owner-handle, #eng-lane, or shared-worktree/venv priors across Cold and Hot prompts", async () => {
      const capturedPrompts: Array<{ purpose: string; text: string }> = [];
      const captureLlm = (purposeFallback: string): LlmClient => ({
        async generate(req): Promise<LlmGenerateResponse> {
          const text = [
            req.system ?? "",
            ...req.messages.map((m) =>
              m.content.map((b) => (b.type === "text" ? b.text : "")).join("\n"),
            ),
          ].join("\n");
          capturedPrompts.push({ purpose: req.purpose ?? purposeFallback, text });
          if (req.purpose === "steering-t2") {
            return { text: JSON.stringify({ budgetProfile: "balanced" }) };
          }
          if (req.purpose === "pass0-cold") {
            return {
              text: JSON.stringify({
                episodes: [
                  { id: "ep-1", title: "Parser implementation", inclusionCriteria: "C parser", status: "open" },
                  { id: "ep-2", title: "Test harness", inclusionCriteria: "unit tests", status: "open" },
                ],
                priorEpisodeUpdates: [],
                instinctGuidance: "Preserve compiler/ABI constraints.",
              }),
            };
          }
          if (req.purpose === "pass2-episode") {
            return {
              text: JSON.stringify({
                title: "Parser implementation",
                status: "open",
                summary: "Implemented /app/src/parser.c.",
                anchors: ["/app/src/parser.c"],
                crossEpisodeDependencies: [],
                activeNextSteps: [{ episodeId: "ep-1", step: "Run make test in /app" }],
              }),
            };
          }
          if (req.purpose === "pass2-consolidate") return { text: JSON.stringify({ groups: [] }) };
          return { text: JSON.stringify({ instincts: [] }) };
        },
      });

      const singleAgentSpan = buildFixtureSpan({
        cards: [
          {
            cardId: "T01-S01",
            turn: 1,
            step: 1,
            time: 1_700_000_001_000,
            seqRange: { start: 1, end: 5 },
            seqs: [1, 2, 3, 4, 5],
            userExcerpts: [
              {
                seq: 1,
                sourceKind: "user",
                preview: "Fix integer overflow in /app/src/parser.c and pass make test.",
                fullText: "Fix integer overflow in /app/src/parser.c and pass make test.",
              },
            ],
            assistantText: "Compiled /app/src/parser.c with -O2 -Wall.",
            toolCalls: [{ seq: 2, callId: "c1", name: "bash", argsPreview: "make test", rawArguments: '{"command":"make test"}' }],
            ptcDispatches: [],
            toolOutputs: [{ seq: 3, callId: "c1", toolName: "bash", isError: false, preview: "PASS", fullText: "PASS", tokenCount: 5 }],
            hasError: false,
            rawTokenCount: 2000,
            cardTokenEstimate: 120,
          },
        ],
        span: { start: 1, end: 5 },
        shadowedRouteTokenCount: 12_000,
      });

      const coldOrch = new OntoCompactOrchestrator({
        judgeBackend: makeMockJudge(),
        primaryLlm: captureLlm("primary"),
        coldLlm: captureLlm("cold"),
        now: () => singleAgentSpan.lastActivityTime + DEFAULT_POLICY.cacheTtlMs + 5000,
      });
      await coldOrch.compact(singleAgentSpan, { cacheState: "cold" });

      const hotOrch = new OntoCompactOrchestrator({
        judgeBackend: makeMockJudge(),
        primaryLlm: captureLlm("primary"),
        coldLlm: captureLlm("cold"),
        now: () => singleAgentSpan.lastActivityTime + 30_000,
      });
      await hotOrch.compact(singleAgentSpan, { cacheState: "warm" });

      expect(capturedPrompts.length).toBeGreaterThanOrEqual(4);
      const bannedHardcodes = [
        "dm:@lead",
        "dm:@owner-handle",
        "dm:@jane-doe",
        "#eng-lane",
        "#channel:#A",
        "/tmp/worktree-42",
        "shared-worktree/venv",
        "shared worktree/venv",
        "reply-language preference",
        "REPLY-LANGUAGE preference",
        "channel mute state",
        "rehearsal cleanup",
        "who approves",
      ];
      for (const { purpose, text } of capturedPrompts) {
        for (const banned of bannedHardcodes) {
          expect(text, `${purpose} must not carry hardcoded prior "${banned}"`).not.toContain(banned);
        }
      }
      // General engineering scope examples + evidence-gated guardrail are present.
      const combined = capturedPrompts.map((p) => p.text).join("\n");
      expect(combined).toContain("/app/src/parser.c");
      expect(combined).toContain("scope:everywhere");
      expect(combined).toContain("NEVER invent");
    });

    it("reopens an episode marked closed when its latest anchored card carries an unresolved error, while allowing verified completed episodes to close", async () => {
      const failingCard: StepCard = {
        cardId: "T02-S01",
        turn: 2,
        step: 1,
        time: 1_700_000_002_000,
        seqRange: { start: 20, end: 25 },
        seqs: [20, 21, 22, 23, 24, 25],
        userExcerpts: [],
        assistantText: "3 tests still failing in /app/tests/eval.test.py.",
        toolCalls: [{ seq: 21, callId: "c2", name: "bash", argsPreview: "pytest", rawArguments: '{"command":"pytest"}' }],
        ptcDispatches: [],
        toolOutputs: [{ seq: 22, callId: "c2", toolName: "bash", isError: true, preview: "3 failed", fullText: "FAILED tests/eval.test.py - 3 failed", tokenCount: 10 }],
        hasError: true,
        rawTokenCount: 3000,
        cardTokenEstimate: 120,
      };
      const cleanClosedCard: StepCard = {
        cardId: "T01-S01",
        turn: 1,
        step: 1,
        time: 1_700_000_001_000,
        seqRange: { start: 1, end: 10 },
        seqs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        userExcerpts: [],
        assistantText: "All lexer tests passed; lexer implementation verified and complete.",
        toolCalls: [{ seq: 2, callId: "c1", name: "bash", argsPreview: "pytest lexer", rawArguments: '{"command":"pytest lexer"}' }],
        ptcDispatches: [],
        toolOutputs: [{ seq: 3, callId: "c1", toolName: "bash", isError: false, preview: "12 passed", fullText: "12 passed in 0.1s", tokenCount: 8 }],
        hasError: false,
        rawTokenCount: 3000,
        cardTokenEstimate: 120,
      };

      const span = buildFixtureSpan({
        cards: [cleanClosedCard, failingCard],
        span: { start: 1, end: 25 },
        shadowedRouteTokenCount: 15_000,
      });

      const routeJudge: JudgeBackend = {
        id: "route-judge",
        capabilities: { calibrated: true, probability: true, confidence: true, independentQuestions: true, batch: true, structuredCriteria: true, maxQuestions: 128, maxOptions: 255, maxLevels: 10, stateTokenBudget: 32_000 },
        async complete(req) {
          return {
            answers: req.questions.map((q) => {
              if (q.kind === "rate") return { id: q.id, kind: "rate" as const, value: "high", confidence: 0.9, basis: "calibrated" as const };
              if (q.kind === "choose") {
                const isEp2 = q.id.includes("T02-S01");
                return { id: q.id, kind: "choose" as const, value: isEp2 ? "ep-eval" : "ep-lexer", confidence: 0.9, basis: "calibrated" as const };
              }
              return { id: q.id, kind: "verify" as const, value: "no", probability: 0.1, confidence: 0.9, basis: "calibrated" as const };
            }),
          };
        },
      };

      const coldLlm: LlmClient = {
        async generate(req): Promise<LlmGenerateResponse> {
          if (req.purpose === "pass0-cold") {
            return {
              text: JSON.stringify({
                episodes: [
                  { id: "ep-lexer", title: "Lexer implementation", inclusionCriteria: "lexer", status: "closed" },
                  { id: "ep-eval", title: "Evaluator fixes", inclusionCriteria: "eval tests", status: "closed" },
                ],
                priorEpisodeUpdates: [],
                instinctGuidance: "Preserve test failures.",
              }),
            };
          }
          if (req.purpose === "pass2-episode") {
            const prompt = req.messages[0]!.content.map((b) => (b.type === "text" ? b.text : "")).join("");
            if (prompt.includes('"ep-lexer"')) {
              return { text: JSON.stringify({ title: "Lexer implementation", status: "closed", summary: "Lexer verified with 12/12 passing tests.", anchors: ["/app/lexer.py"] }) };
            }
            return { text: JSON.stringify({ title: "Evaluator fixes", status: "closed", summary: "Updated evaluator; 3 failing tests remain in /app/tests/eval.test.py.", anchors: ["/app/tests/eval.test.py"] }) };
          }
          if (req.purpose === "pass2-consolidate") return { text: JSON.stringify({ groups: [] }) };
          return { text: JSON.stringify({ instincts: [] }) };
        },
      };

      const orch = new OntoCompactOrchestrator({
        judgeBackend: routeJudge,
        primaryLlm: coldLlm,
        coldLlm,
        now: () => span.lastActivityTime + DEFAULT_POLICY.cacheTtlMs + 5000,
      });

      const res = await orch.compact(span, { cacheState: "cold" });
      const epLexer = res.checkpoint.manifest.episodes.find((e) => e.id === "ep-lexer")!;
      const epEval = res.checkpoint.manifest.episodes.find((e) => e.id === "ep-eval")!;
      expect(epLexer.status).toBe("closed");
      expect(epEval.status).toBe("open");
      expect(epEval.summary).toContain("3 failing tests");
    });

    it("prevents mid-session mass closure when all episodes are marked closed while tail cards show active coding work, and drops stale closed-episode dependencies", async () => {
      const priorCheckpoint = [
        "<compacted-summary>",
        "## Active Instincts & Constraints",
        "- (none)",
        "",
        "## Episodes & Active State",
        "### ep-7 — Disassemble binary (closed; seq 1..15)",
        "Decoded .rodata constants 0x402010=0.5.",
        "",
        "### Cross-Episode Dependencies",
        "- ep-7 is concurrently open and sharing /tmp/rt/orig.asm",
        "</compacted-summary>",
      ].join("\n");

      const midSessionCard: StepCard = {
        cardId: "T03-S01",
        turn: 3,
        step: 1,
        time: 1_700_000_003_000,
        seqRange: { start: 16, end: 22 },
        seqs: [16, 17, 18, 19, 20, 21, 22],
        userExcerpts: [],
        assistantText: "Inspecting intersection loop in /tmp/rt/orig.asm next.",
        toolCalls: [{ seq: 18, callId: "c3", name: "edit", argsPreview: "/app/image.c", rawArguments: '{"path":"/app/image.c"}' }],
        ptcDispatches: [],
        toolOutputs: [{ seq: 19, callId: "c3", toolName: "edit", isError: false, preview: "ok", fullText: "ok", tokenCount: 4 }],
        hasError: false,
        rawTokenCount: 4000,
        cardTokenEstimate: 120,
      };

      const span = buildFixtureSpan({
        priorCheckpointText: priorCheckpoint,
        priorCheckpointManifest: {
          schemaVersion: 2,
          episodes: [{ id: "ep-7", status: "closed", lastUpdatedTurn: 1 }],
          instincts: [],
          pinnedConstraints: [],
        },
        cards: [midSessionCard],
        span: { start: 16, end: 22 },
        shadowedRouteTokenCount: 12_000,
      });

      const coldLlm: LlmClient = {
        async generate(req): Promise<LlmGenerateResponse> {
          if (req.purpose === "pass0-cold") {
            return {
              text: JSON.stringify({
                episodes: [
                  { id: "ep-image", title: "Write /app/image.c", inclusionCriteria: "image.c", status: "closed" },
                ],
                priorEpisodeUpdates: [{ id: "ep-7", status: "closed" }],
                instinctGuidance: "Preserve decoded constants.",
              }),
            };
          }
          if (req.purpose === "pass2-episode") {
            return {
              text: JSON.stringify({
                title: "Write /app/image.c",
                status: "closed",
                summary: "Started editing /app/image.c based on /tmp/rt/orig.asm.",
                anchors: ["/app/image.c"],
                crossEpisodeDependencies: ["ep-7 is concurrently open and sharing /tmp/rt/orig.asm"],
                activeNextSteps: [],
              }),
            };
          }
          if (req.purpose === "pass2-consolidate") return { text: JSON.stringify({ groups: [] }) };
          return { text: JSON.stringify({ instincts: [] }) };
        },
      };

      const orch = new OntoCompactOrchestrator({
        judgeBackend: makeMockJudge(),
        primaryLlm: coldLlm,
        coldLlm,
        now: () => span.lastActivityTime + DEFAULT_POLICY.cacheTtlMs + 5000,
      });

      const res = await orch.compact(span, { cacheState: "cold" });
      expect(res.scan.stats.usedFallback).toBe(false);
      // Mid-session tail episode must stay open even without JEV degradation.
      const epImage = res.checkpoint.manifest.episodes.find((e) => e.id === "ep-image")!;
      expect(epImage.status).toBe("open");
      // Prior closed ep-7 stays closed, and stale "ep-7 is concurrently open" dependency is dropped.
      const ep7 = res.checkpoint.manifest.episodes.find((e) => e.id === "ep-7")!;
      expect(ep7.status).toBe("closed");
      expect(res.checkpoint.manifest.crossEpisodeDependencies ?? []).toEqual([]);
    });
  });

  describe("Unified prefix-steered compaction strategy (design/19)", () => {
    it("clampCompactionKnobs deterministically clamps seqs, IDs, disjoint precedence, budgetProfile, and text bounds", () => {
      const priorManifest: Pick<CheckpointManifest, "episodes" | "workingFacts"> = {
        episodes: [
          { id: "ep-1", title: "Scene", status: "open", summary: "Open.", anchors: [], seqRanges: [{ start: 1, end: 5 }], lastUpdatedTurn: 1 },
          { id: "ep-2", title: "Loader", status: "open", summary: "Open.", anchors: [], seqRanges: [{ start: 6, end: 10 }], lastUpdatedTurn: 1 },
        ],
        workingFacts: [
          { id: "FACT-01", subject: "s1", kind: "value", claim: "c1", epistemicStatus: "verified", sourceSeq: 2, lastConfirmedTurn: 1 },
          { id: "FACT-02", subject: "s2", kind: "value", claim: "c2", epistemicStatus: "verified", sourceSeq: 4, lastConfirmedTurn: 1 },
          { id: "FACT-03", subject: "s3", kind: "value", claim: "c3", epistemicStatus: "verified", sourceSeq: 6, lastConfirmedTurn: 1 },
        ],
      };
      const shadowedSeqs = Array.from({ length: 20 }, (_, i) => i + 1);
      const raw = {
        openEpisodeIds: ["ep-1", "ep-unknown", "ep-1"],
        candidateCloseIds: ["ep-1", "ep-2", "ep-ghost"], // ep-1 clashes with open -> open wins
        nextMilestone: "A".repeat(220),
        prioritySeqs: [999, 1, 2, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, -1],
        activeArtifactPaths: [
          "/app/scene.c",
          "/app/scene.c",
          "",
          "/" + "x".repeat(250),
          ...Array.from({ length: 15 }, (_, i) => `/app/f${i}.c`),
        ],
        budgetProfile: "fact-heavy" as const,
        keepValueFactIds: ["FACT-01", "FACT-UNKNOWN"],
        demoteToPointerIds: ["FACT-01", "FACT-02", "FACT-NOPE"], // FACT-01 stays in keepValue
        retireFactIds: ["FACT-01", "FACT-02", "FACT-03", "FACT-99"], // only FACT-03 remains
        extraNotesFocus: "B".repeat(210),
      };

      const clamped = clampCompactionKnobs(raw, { shadowedSeqs }, priorManifest, DEFAULT_POLICY);
      expect(clamped.openEpisodeIds).toEqual(["ep-1"]);
      expect(clamped.candidateCloseIds).toEqual(["ep-2"]);
      expect(clamped.nextMilestone).toHaveLength(160);
      expect(clamped.extraNotesFocus).toHaveLength(160);
      expect(clamped.prioritySeqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      expect(clamped.activeArtifactPaths).toHaveLength(12);
      expect(clamped.activeArtifactPaths?.every((p) => p.length <= 200)).toBe(true);
      expect(clamped.budgetProfile).toBe("fact-heavy");
      expect(clamped.keepValueFactIds).toEqual(["FACT-01"]);
      expect(clamped.demoteToPointerIds).toEqual(["FACT-02"]);
      expect(clamped.retireFactIds).toEqual(["FACT-03"]);

      // Invalid budgetProfile is rejected by parser and clamp
      expect(parseSteeringKnobsResponse('{"budgetProfile":"unlimited"}')?.budgetProfile).toBeUndefined();
      expect(
        clampCompactionKnobs(
          { budgetProfile: "invalid" as unknown as "balanced" },
          { shadowedSeqs },
          priorManifest,
        ).budgetProfile,
      ).toBeUndefined();
    });

    it("warm T2-Steer boosts prioritySeqs, retires steered facts, honors budgetProfile, and still runs independent JEV closureVerification on candidateCloseIds", async () => {
      const priorManifest: CheckpointManifest = {
        schemaVersion: 2,
        episodes: [
          { id: "ep-17", title: "Task #17", status: "open", summary: "Working on #17.", anchors: ["/app/scene.c"], seqRanges: [{ start: 1, end: 8 }], lastUpdatedTurn: 1 },
        ],
        instincts: [],
        pinnedConstraints: [],
        workingFacts: [
          {
            id: "FACT-01",
            subject: "/app/old_const",
            kind: "value",
            claim: "old_val=0x1111",
            epistemicStatus: "verified",
            sourceSeq: 2,
            producedByEpisode: "ep-17",
            activeForEpisodes: ["ep-17"],
            lastConfirmedTurn: 1,
          },
          {
            id: "FACT-02",
            subject: "/app/orig:sphere",
            kind: "value",
            claim: "sphere_center=(0,-0.5,-5) radius=1.2500",
            epistemicStatus: "verified",
            sourceSeq: 5,
            producedByEpisode: "ep-17",
            activeForEpisodes: ["ep-17"],
            reDerivationTier: "high",
            lastConfirmedTurn: 1,
          },
        ],
      };

      const span = buildFixtureSpan({
        priorCheckpointText: "<compacted-summary>\nprior\n</compacted-summary>",
        priorCheckpointManifest: {
          schemaVersion: 2,
          manifest: {
            schemaVersion: 2,
            episodes: priorManifest.episodes.map((e) => ({ id: e.id, status: e.status, lastUpdatedTurn: e.lastUpdatedTurn })),
            instincts: [],
            pinnedConstraints: [],
            workingFacts: priorManifest.workingFacts!.map((f) => ({ ...f })),
          },
        },
      });
      // Inject a clean prior checkpoint text via serializeCheckpoint so parseCheckpoint round-trips FACT-01 & FACT-02.
      const priorCkpt = (await import("../../src/memory/index.js")).serializeCheckpoint(priorManifest, 6_000, { workingFacts: true });
      span.priorCheckpointText = priorCkpt.renderedText;
      span.priorCheckpointManifest = priorCkpt.manifestArtifact;

      const closureQuestions: string[] = [];
      const jevBackend: JudgeBackend = {
        id: "design19-jev",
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
              if (q.id.startsWith("close__")) {
                closureQuestions.push(q.id);
                // Independently REJECT premature closure proposed by candidateCloseIds!
                return { id: q.id, kind: "choose" as const, value: "unresolved_work", confidence: 0.91, basis: "calibrated" as const };
              }
              if (q.kind === "rate") {
                return { id: q.id, kind: "rate" as const, value: "high", levelIndex: 3, score: 0.75, confidence: 0.9, basis: "calibrated" as const };
              }
              if (q.kind === "choose") {
                return { id: q.id, kind: "choose" as const, value: "ep-17", confidence: 0.9, basis: "calibrated" as const };
              }
              return { id: q.id, kind: "verify" as const, probability: 0.2, confidence: 0.85, basis: "calibrated" as const };
            }),
          };
        },
      };

      const episodePrompts: string[] = [];
      const primaryCalls: LlmGenerateRequest[] = [];
      const orch = new OntoCompactOrchestrator({
        policy: {
          workingFacts: true,
          jevProbes: { closureVerification: true, technicalAnchor: false, instinctConsolidation: false },
        },
        judgeBackend: jevBackend,
        primaryLlm: {
          async generate(req): Promise<LlmGenerateResponse> {
            primaryCalls.push(req);
            return {
              text: JSON.stringify({
                candidateCloseIds: ["ep-17"],
                prioritySeqs: [20],
                activeArtifactPaths: ["/app/scene.c"],
                budgetProfile: "fact-heavy",
                retireFactIds: ["FACT-01"],
                keepValueFactIds: ["FACT-02"],
                nextMilestone: "Verify L2 >= 0.99 render",
              }),
              usage: { inputTokens: 8_000, outputTokens: 160, cacheReadTokens: 7_600 },
            };
          },
        },
        coldLlm: {
          async generate(req): Promise<LlmGenerateResponse> {
            if (req.purpose === "pass0-cold") {
              return {
                text: JSON.stringify({
                  episodes: [{ id: "ep-17", title: "Task #17", inclusionCriteria: "Scene work", status: "closed" }],
                  priorEpisodeUpdates: [{ id: "ep-17", status: "closed" }],
                  instinctGuidance: "Keep rules.",
                }),
              };
            }
            if (req.purpose === "pass2-episode") {
              episodePrompts.push(req.messages[0]!.content.map((b) => (b.type === "text" ? b.text : "")).join(""));
              return {
                text: JSON.stringify({
                  title: "Task #17",
                  status: "closed",
                  summary: "Attempted closure.",
                  anchors: ["/app/scene.c"],
                  workingFacts: [],
                }),
              };
            }
            return { text: JSON.stringify({ instincts: [] }) };
          },
        },
        now: () => span.lastActivityTime + 30_000,
      });

      const res = await orch.compact(span, { cacheState: "warm" });
      expect(primaryCalls.map((c) => c.purpose)).toEqual(["steering-t2"]);
      expect(res.steering.status).toBe("applied");
      expect(res.steering.appliedKnobs.prioritySeqs).toEqual([20]);
      expect(res.steering.appliedKnobs.retireFactIds).toEqual(["FACT-01"]);
      expect(res.steering.appliedKnobs.keepValueFactIds).toEqual(["FACT-02"]);
      // Priority seq 12 boosted as TECH-ANCHOR in Pass-2 prompt + milestone/artifact forwarded
      expect(episodePrompts[0]).toContain("TECH-ANCHOR");
      expect(episodePrompts[0]).toContain("Verify L2 >= 0.99 render");
      expect(episodePrompts[0]).toContain("/app/scene.c");
      // Independent JEV closureVerification STILL audited ep-17 and reopened it!
      expect(closureQuestions).toContain("close__ep-17");
      expect(res.checkpoint.manifest.episodes.find((e) => e.id === "ep-17")?.status).toBe("open");
      expect(res.diagnosticReceipt.probeActivity?.closuresReopened).toBe(1);
      // FACT-01 retired with steered_retire into Class A epistemicTombstones (never in Class B reopen cache); FACT-02 preserved active
      expect(res.checkpoint.manifest.workingFacts?.map((f) => f.id)).toEqual(["FACT-02"]);
      const tombstonedF1 = res.checkpoint.manifest.epistemicTombstones?.find((f) => f.id === "FACT-01");
      expect(tombstonedF1?.reason).toBe("steered_retire");
      expect(res.checkpoint.manifest.archivedWorkingFacts?.some((f) => f.id === "FACT-01")).toBeFalsy();
    });

    it("contains zero legacy monolithic Hot Pass-2 symbols anywhere under src/", () => {
      const banned = /\b(?:runHotPass2|buildHotPass2SpotlightPrompt|parseHotPass2Response|HotPass2FallbackReason)\b/;
      const hits: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir)) {
          const full = path.join(dir, entry);
          if (statSync(full).isDirectory()) walk(full);
          else if (entry.endsWith(".ts")) {
            const text = readFileSync(full, "utf8");
            if (banned.test(text)) hits.push(path.relative(process.cwd(), full));
          }
        }
      };
      walk(path.resolve(process.cwd(), "src"));
      expect(hits).toEqual([]);
    });

    it("trims long nextMilestone and extraNotesFocus at word boundaries without mid-word slices", () => {
      const longMilestone =
        "Finish decoding sphere_intersect oc=origin-center and verify reconstructed.ppm against /app/image.ppm with cmp against reference checksum and pixel tolerance check";
      const longFocus =
        "Capture subtle viewport y-axis sign flip and shadow-acne epsilon interaction notes without duplicating the verified rodata float table entries, build commands, or checksum targets";
      const clamped = clampCompactionKnobs(
        { nextMilestone: longMilestone, extraNotesFocus: longFocus },
        { shadowedSeqs: [1] },
      );
      expect(clamped.nextMilestone).toBeDefined();
      expect(clamped.nextMilestone!.length).toBeLessThanOrEqual(160);
      expect(longMilestone.startsWith(`${clamped.nextMilestone!} `)).toBe(true);
      expect(clamped.extraNotesFocus).toBeDefined();
      expect(clamped.extraNotesFocus!.length).toBeLessThanOrEqual(160);
      expect(longFocus.startsWith(`${clamped.extraNotesFocus!} `)).toBe(true);
    });

    it("honors steered fact-heavy maxWorkingFactsTokens (2400 tok) without overwriting it to 1800 tok and reports workingFactsTrimmed accurately (r8 P0-1)", async () => {
      // Build 36 distinct verified Working Facts (~2,100 tokens total):
      // > 1,800 tok default cap (balanced), < 2,400 tok steered cap (fact-heavy).
      const priorFacts: NonNullable<CheckpointManifest["workingFacts"]> = Array.from(
        { length: 36 },
        (_, i) => {
          const idx = String(i + 1).padStart(2, "0");
          const hex = `0x${(0x3100 + i * 16).toString(16)}`;
          return {
            id: `FACT-${idx}`,
            subject: `/app/orig:rodata_const_${idx}`,
            kind: "value" as const,
            claim: `Address ${hex} holds IEEE-754 float table entry ${idx} for scene geometry lighting, surface normal reflection, shadow bias attenuation, and material reflectance calibration`,
            location: `/app/orig@${hex}`,
            epistemicStatus: "verified" as const,
            sourceSeq: 5,
            producedByEpisode: "E1",
            activeForEpisodes: ["E1"],
            reDerivationTier: "high" as const,
            lastConfirmedTurn: 1,
          };
        },
      );
      const priorManifest: CheckpointManifest = {
        schemaVersion: 2,
        episodes: [
          {
            id: "E1",
            title: "Reverse-engineer /app/orig",
            status: "open",
            summary: "Decoding /app/orig .rodata constants.",
            anchors: ["/app/orig"],
            seqRanges: [{ start: 1, end: 8 }],
            lastUpdatedTurn: 1,
          },
        ],
        instincts: [],
        pinnedConstraints: [],
        workingFacts: priorFacts,
      };
      // Serialize prior checkpoint with generous cap so all 32 facts round-trip into priorManifest.
      const priorCkpt = (await import("../../src/memory/index.js")).serializeCheckpoint(
        priorManifest,
        12_000,
        { workingFacts: true, maxWorkingFactsTokens: 4_000 },
      );
      expect(priorCkpt.manifest.workingFacts).toHaveLength(36);

      const runWithProfile = async (budgetProfile: "fact-heavy" | "balanced") => {
        const span = buildFixtureSpan({
          priorCheckpointText: priorCkpt.renderedText,
          priorCheckpointManifest: priorCkpt.manifestArtifact,
          shadowedRouteTokenCount: 20_000,
        });
        const orch = new OntoCompactOrchestrator({
          policy: {
            workingFacts: true,
            maxCheckpointTokens: 6_000,
          },
          primaryLlm: {
            async generate(): Promise<LlmGenerateResponse> {
              return {
                text: JSON.stringify({
                  budgetProfile,
                  nextMilestone: "Verify /app/render.ppm",
                }),
                usage: { inputTokens: 8_000, outputTokens: 80, cacheReadTokens: 7_500 },
              };
            },
          },
          coldLlm: {
            async generate(req): Promise<LlmGenerateResponse> {
              if (req.purpose === "pass0-cold") {
                return {
                  text: JSON.stringify({
                    episodes: [
                      { id: "E1", title: "Reverse-engineer /app/orig", inclusionCriteria: "Decode", status: "open" },
                    ],
                    priorEpisodeUpdates: [],
                    instinctGuidance: "Preserve /app/orig constants.",
                  }),
                };
              }
              if (req.purpose === "pass2-episode") {
                return {
                  text: JSON.stringify({
                    title: "Reverse-engineer /app/orig",
                    status: "open",
                    summary: "Continuing /app/orig decode.",
                    anchors: ["/app/orig"],
                    workingFacts: [],
                  }),
                };
              }
              return { text: JSON.stringify({ instincts: [] }) };
            },
          },
          now: () => span.lastActivityTime + 30_000,
        });
        return orch.compact(span, { cacheState: "warm" });
      };

      const factHeavyRes = await runWithProfile("fact-heavy");
      const balancedRes = await runWithProfile("balanced");

      // Under balanced (1,800 tok cap), trimming MUST occur and workingFactsTrimmed MUST match the evicted count.
      const balancedCount = balancedRes.checkpoint.manifest.workingFacts?.length ?? 0;
      expect(balancedCount).toBeLessThan(36);
      expect(balancedRes.diagnosticReceipt.probeActivity?.workingFactsTrimmed).toBe(36 - balancedCount);

      // Under fact-heavy (2,400 tok steered cap), ALL 36 facts fit
      // and workingFactsTrimmed accurately reflects 0 trimmed.
      const factHeavyCount = factHeavyRes.checkpoint.manifest.workingFacts?.length ?? 0;
      expect(factHeavyCount).toBe(36);
      expect(factHeavyRes.diagnosticReceipt.probeActivity?.workingFactsTrimmed).toBe(0);
    });

    it("uses epDef.id in Pass-2 prompt schema and canonicalizes hallucinated producedByEpisode/activeForEpisodes IDs (r8 P0-2)", () => {
      const prompt = buildColdPass2EpisodePrompt({
        epDef: { id: "E1", title: "Decode binary", inclusionCriteria: "Decode", status: "open" },
        otherOpen: [],
        factIds: [],
        lengthDirective: "Keep concise.",
        cardsPayload: "T01-S01 card",
        extraNotesEnabled: false,
        workingFactsEnabled: true,
      });
      expect(prompt).toContain('"producedByEpisode":"E1","activeForEpisodes":["E1"]');
      expect(prompt).not.toContain('"producedByEpisode":"ep-1"');
      expect(prompt).not.toContain('"activeForEpisodes":["ep-1"]');

      const parsed = parseEpisodeSummaryResponse(
        JSON.stringify({
          title: "Decode binary",
          status: "open",
          summary: "Decoded constants.",
          anchors: ["/app/orig"],
          workingFacts: [
            {
              subject: "/app/orig:eps",
              kind: "value",
              claim: "eps=0x38d1b717",
              epistemicStatus: "verified",
              sourceSeq: 12,
              producedByEpisode: "ep-1",
              activeForEpisodes: ["ep-1", "E2", "ghost-ep", "E2"],
            },
          ],
        }),
        { id: "E1", title: "Decode binary", inclusionCriteria: "Decode", status: "open" },
        [],
        new Set(["E1", "E2"]),
      );
      expect(parsed.workingFacts).toHaveLength(1);
      expect(parsed.workingFacts![0]!.producedByEpisode).toBe("E1");
      expect(parsed.workingFacts![0]!.activeForEpisodes).toEqual(["E2"]);

      // When ALL activeForEpisodes are hallucinated (e.g. ["ep-1"]), falls back to [defaultEpisodeId] ("E1")
      const parsedAllGhost = parseEpisodeSummaryResponse(
        JSON.stringify({
          title: "Decode binary",
          status: "open",
          summary: "Decoded constants.",
          anchors: ["/app/orig"],
          workingFacts: [
            {
              subject: "/app/orig:scale",
              kind: "value",
              claim: "scale=0x437ffd71",
              epistemicStatus: "verified",
              sourceSeq: 14,
              producedByEpisode: "ep-1",
              activeForEpisodes: ["ep-1"],
            },
          ],
        }),
        { id: "E1", title: "Decode binary", inclusionCriteria: "Decode", status: "open" },
        [],
        new Set(["E1"]),
      );
      expect(parsedAllGhost.workingFacts![0]!.producedByEpisode).toBe("E1");
      expect(parsedAllGhost.workingFacts![0]!.activeForEpisodes).toEqual(["E1"]);
    });

    it("honors explicit policy.maxWorkingFactsTokens over steered budgetProfile (#04 P0-1-A)", () => {
      // resolveMaxWorkingFactsTokens: explicit positive finite configured cap MUST beat budgetProfile.
      expect(resolveMaxWorkingFactsTokens(6_000, 900, "fact-heavy")).toBe(900);
      expect(resolveMaxWorkingFactsTokens(6_000, undefined, "fact-heavy")).toBe(2_400);
      expect(resolveMaxWorkingFactsTokens(6_000, 0, "fact-heavy")).toBe(2_400);

      // clampCompactionKnobs: when policy.maxWorkingFactsTokens is an explicit positive finite number,
      // clamped knobs omit budgetProfile so receipt appliedKnobs stays truthful.
      const span = buildFixtureSpan();
      const clampedExplicit = clampCompactionKnobs(
        { budgetProfile: "fact-heavy", nextMilestone: "Check /app/orig" },
        span,
        undefined,
        { maxCheckpointTokens: 6_000, maxWorkingFactsTokens: 900 },
      );
      expect(clampedExplicit.budgetProfile).toBeUndefined();
      expect(clampedExplicit.nextMilestone).toBe("Check /app/orig");

      const clampedDefault = clampCompactionKnobs(
        { budgetProfile: "fact-heavy", nextMilestone: "Check /app/orig" },
        span,
        undefined,
        { maxCheckpointTokens: 6_000 },
      );
      expect(clampedDefault.budgetProfile).toBe("fact-heavy");
    });

    it("remaps Working Fact episode IDs across mergeEpisodes consolidation/cap compaction and excludes zero-card ontology episodes (#05 P0-2-A)", async () => {
      // 1. Direct mergeEpisodes unit check: overlap consolidation AND cap compaction fire onEpisodeRemap.
      const remaps: Array<[string, string]> = [];
      const merged = mergeEpisodes(
        [
          {
            id: "EP-OLD",
            title: "Decode ray tracer binary",
            status: "open",
            summary: "Started decoding /app/orig",
            anchors: ["/app/orig", "/app/render.ppm"],
            seqRanges: [{ start: 1, end: 10 }],
            lastUpdatedTurn: 1,
          },
          {
            id: "EP-CLOSED-1",
            title: "Setup toolchain",
            status: "closed",
            summary: "Installed gcc",
            anchors: ["/usr/bin/gcc"],
            seqRanges: [{ start: 11, end: 15 }],
            lastUpdatedTurn: 1,
          },
          {
            id: "EP-CLOSED-2",
            title: "Verify sandbox",
            status: "closed",
            summary: "Checked disk space",
            anchors: ["/tmp/check"],
            seqRanges: [{ start: 16, end: 20 }],
            lastUpdatedTurn: 1,
          },
        ],
        [
          {
            id: "EP-NEW-DUP",
            title: "Decode ray tracer binary",
            status: "open",
            summary: "Decoded sphere constants in /app/orig",
            anchors: ["/app/orig", "/app/render.ppm"],
            seqRanges: [{ start: 21, end: 30 }],
            lastUpdatedTurn: 2,
          },
        ],
        [],
        2,
        {
          maxEpisodes: 2, // Force cap compaction of the two closed episodes
          onEpisodeRemap: (fromId, toId) => remaps.push([fromId, toId]),
        },
      );
      expect(remaps.some(([from, to]) => from === "EP-NEW-DUP" && to === "EP-OLD")).toBe(true);
      expect(remaps.some(([from, to]) => from === "EP-CLOSED-1" && to === "EP-CLOSED-2")).toBe(true);
      expect(merged.map((e) => e.id)).toEqual(["EP-OLD", "EP-CLOSED-2"]);

      // 2. End-to-end orchestrator check:
      // - Pass-0 proposes a zero-card ghost episode ("EP-EMPTY") alongside an active overlapping episode ("EP-NEW-DUP")
      // - Pass-2 fact cites "EP-EMPTY" in activeForEpisodes (must be rejected because zero-card)
      // - mergeEpisodes consolidates "EP-NEW-DUP" -> "EP-PRIOR" and remaps the fact's producedByEpisode & activeForEpisodes
      const priorManifest: CheckpointManifest = {
        schemaVersion: 1,
        episodes: [
          {
            id: "EP-PRIOR",
            title: "Reverse-engineer /app/orig",
            status: "open",
            summary: "Started inspecting /app/orig.",
            anchors: ["/app/orig"],
            seqRanges: [{ start: 1, end: 5 }],
            lastUpdatedTurn: 1,
          },
        ],
        instincts: [],
        pinnedConstraints: [],
        workingFacts: [],
      };
      const priorCkpt = (await import("../../src/memory/index.js")).serializeCheckpoint(
        priorManifest,
        6_000,
        { workingFacts: true },
      );
      const span = buildFixtureSpan({
        priorCheckpointText: priorCkpt.renderedText,
        priorCheckpointManifest: priorCkpt.manifestArtifact,
      });

      const orch = new OntoCompactOrchestrator({
        policy: { workingFacts: true, maxCheckpointTokens: 6_000, steering: "off" },
        primaryLlm: {
          async generate(): Promise<LlmGenerateResponse> {
            throw new Error("primaryLlm must not be called when steering is off");
          },
        },
        coldLlm: {
          async generate(req): Promise<LlmGenerateResponse> {
            if (req.purpose === "pass0-cold") {
              return {
                text: JSON.stringify({
                  episodes: [
                    { id: "EP-NEW-DUP", title: "Reverse-engineer /app/orig", inclusionCriteria: "Decode /app/orig", status: "open" },
                    { id: "EP-EMPTY", title: "Unrelated packaging task", inclusionCriteria: "Only zip archive packaging", status: "open" },
                  ],
                  priorEpisodeUpdates: [],
                  instinctGuidance: "",
                }),
              };
            }
            if (req.purpose === "pass2-episode") {
              return {
                text: JSON.stringify({
                  title: "Reverse-engineer /app/orig",
                  status: "open",
                  summary: "Verified /app/orig constants.",
                  anchors: ["/app/orig"],
                  workingFacts: [
                    {
                      subject: "/app/orig:eps",
                      kind: "value",
                      claim: "Inspected /app/orig binary",
                      epistemicStatus: "verified",
                      sourceSeq: span.cards[0]!.seqRange.start,
                      producedByEpisode: "EP-NEW-DUP",
                      activeForEpisodes: ["EP-NEW-DUP", "EP-EMPTY"],
                    },
                  ],
                }),
              };
            }
            return { text: JSON.stringify({ instincts: [] }) };
          },
        },
        now: () => span.lastActivityTime + 30_000,
      });

      const res = await orch.compact(span, { cacheState: "cold" });
      const finalEpIds = new Set(res.checkpoint.manifest.episodes.map((e) => e.id));
      expect(finalEpIds.has("EP-PRIOR")).toBe(true);
      expect(finalEpIds.has("EP-NEW-DUP")).toBe(false);
      expect(finalEpIds.has("EP-EMPTY")).toBe(false);

      const facts = res.checkpoint.manifest.workingFacts ?? [];
      expect(facts).toHaveLength(1);
      expect(facts[0]!.producedByEpisode).toBe("EP-PRIOR");
      // EP-EMPTY was excluded from Pass-2 validEpisodeIds, and EP-NEW-DUP remapped to EP-PRIOR
      expect(facts[0]!.activeForEpisodes).toEqual(["EP-PRIOR"]);
    });

    it("preserves explicit activeForEpisodes: [] as HEAD semantics and enforces explicit empty validEpisodeIds (#06 P0-2-B, #07 P0-2-C)", () => {
      // Explicit empty activeForEpisodes: [] means HEAD semantics (`undefined`), NOT `[defaultEpisodeId]`.
      const parsedEmptyActive = parseWorkingFactItems(
        [
          {
            subject: "/app/orig:head_fact",
            kind: "value",
            claim: "eps=0x38d1b717",
            epistemicStatus: "verified",
            sourceSeq: 12,
            producedByEpisode: "E1",
            activeForEpisodes: [],
          },
        ],
        "E1",
        12,
        1,
        new Set(["E1", "E2"]),
      );
      expect(parsedEmptyActive).toHaveLength(1);
      expect(parsedEmptyActive[0]!.activeForEpisodes).toBeUndefined();

      // Explicit empty validEpisodeIds (`new Set()`) MUST still enforce membership (falling back to defaultEpisodeId).
      const parsedEmptyValidSet = parseWorkingFactItems(
        [
          {
            subject: "/app/orig:ghost_fact",
            kind: "value",
            claim: "eps=0x38d1b717",
            epistemicStatus: "verified",
            sourceSeq: 12,
            producedByEpisode: "ep-ghost",
            activeForEpisodes: ["ep-ghost"],
          },
        ],
        "E1",
        12,
        1,
        new Set(),
      );
      expect(parsedEmptyValidSet).toHaveLength(1);
      expect(parsedEmptyValidSet[0]!.producedByEpisode).toBe("E1");
      expect(parsedEmptyValidSet[0]!.activeForEpisodes).toEqual(["E1"]);

      // parseEpisodeSummaryResponse guarantees def.id is valid even when validEpisodeIds is omitted or empty.
      const parsedSummary = parseEpisodeSummaryResponse(
        JSON.stringify({
          title: "Decode",
          status: "open",
          summary: "Done.",
          anchors: ["/app/orig"],
          workingFacts: [
            {
              subject: "/app/orig:k",
              kind: "value",
              claim: "k=1",
              epistemicStatus: "verified",
              sourceSeq: 12,
              producedByEpisode: "ep-1",
              activeForEpisodes: ["ep-1"],
            },
          ],
        }),
        { id: "E1", title: "Decode", inclusionCriteria: "Decode", status: "open" },
        [],
        new Set(),
      );
      expect(parsedSummary.workingFacts![0]!.producedByEpisode).toBe("E1");
      expect(parsedSummary.workingFacts![0]!.activeForEpisodes).toEqual(["E1"]);
    });

    it("deduplicates duplicate Pass-0 episode IDs and prevents stale or cyclic episode remaps (OC-01)", () => {
      const span = buildFixtureSpan();
      const ontology = parsePass0Ontology(
        JSON.stringify({
          episodes: [
            {
              id: "ep-dup",
              title: "Audio Engine Setup",
              inclusionCriteria: "audio mixer config",
              status: "closed",
            },
            {
              id: "ep-dup",
              title: "Shader Pipeline Rewrite",
              inclusionCriteria: "fragment shader compilation",
              status: "open",
            },
          ],
        }),
        span,
        [],
        "cold",
      );
      expect(ontology.episodes).toHaveLength(1);
      expect(ontology.episodes[0]!.id).toBe("ep-dup");
      expect(ontology.episodes[0]!.status).toBe("open");
      expect(ontology.episodes[0]!.inclusionCriteria).toContain("fragment shader compilation");

      // Even if mergeEpisodes is called directly with duplicate IDs in newEpisodes where the
      // first consolidates into prior "ep-prior" and the second survives as "ep-dup",
      // onEpisodeRemap must never emit a stale remap for a surviving ID or a 2-cycle.
      const remaps = new Map<string, string>();
      const merged = mergeEpisodes(
        [
          {
            id: "ep-prior",
            title: "Audio Engine Setup",
            status: "closed",
            summary: "Configured audio engine.",
            anchors: ["/app/audio.c"],
            seqRanges: [{ start: 1, end: 5 }],
            lastUpdatedTurn: 1,
          },
        ],
        [
          {
            id: "ep-dup",
            title: "Audio Engine Setup",
            status: "closed",
            summary: "Tweaked audio engine.",
            anchors: ["/app/audio.c"],
            seqRanges: [{ start: 6, end: 8 }],
            lastUpdatedTurn: 2,
          },
          {
            id: "ep-dup",
            title: "Completely Unrelated Quantum Solver",
            status: "open",
            summary: "Implemented solver.",
            anchors: ["/app/solver.py"],
            seqRanges: [{ start: 9, end: 12 }],
            lastUpdatedTurn: 3,
          },
        ],
        [],
        3,
        {
          maxEpisodes: 1,
          onEpisodeRemap: (fromId, toId) => remaps.set(fromId, toId),
        },
      );
      expect(merged.map((e) => e.id)).toEqual(["ep-dup"]);
      // Surviving "ep-dup" must NOT appear as a remap source; only dropped "ep-prior" -> "ep-dup".
      expect(remaps.has("ep-dup")).toBe(false);
      expect(remaps.get("ep-prior")).toBe("ep-dup");
    });

    it("prompts warn against re-emitting preserved facts and bare-hex demotion, and orchestrator remaps steered fact IDs across supersession (r10 regression)", async () => {
      // 1. Prompt assertions
      const priorFact: CheckpointManifest["workingFacts"] = [
        {
          id: "FACT-01",
          subject: "/app/orig:.rodata",
          kind: "value",
          claim: "eps=1e-4, fov=0.785398, spheres=3, width=640, height=480",
          location: "/app/orig:.rodata",
          epistemicStatus: "verified",
          reDerivationTier: "high",
          sourceSeq: 1,
          producedByEpisode: "EP-1",
          activeForEpisodes: ["EP-1"],
          lastConfirmedTurn: 1,
          lastConfirmedSeq: 1,
        },
        {
          id: "FACT-02",
          subject: "sphere_intersect math",
          kind: "value",
          claim:
            "sphere_intersect computes ray origin minus sphere center dot product discriminant b*b - 4*a*c and returns closest positive root along normalized direction vector",
          location: "0x16c4",
          epistemicStatus: "verified",
          reDerivationTier: "medium",
          sourceSeq: 2,
          producedByEpisode: "EP-1",
          activeForEpisodes: ["EP-1"],
          lastConfirmedTurn: 1,
          lastConfirmedSeq: 2,
        },
        {
          id: "FACT-03",
          subject: "/app/scene.h config",
          kind: "value",
          claim:
            "Scene config macros MAX_DEPTH=8 SAMPLES=64 GAMMA=2.2 FOV_DEG=45 WIDTH=640 HEIGHT=480 TILE_SIZE=16 THREADS=4 defined in header file",
          location: "/app/scene.h:1-40",
          epistemicStatus: "verified",
          reDerivationTier: "low",
          sourceSeq: 3,
          producedByEpisode: "EP-1",
          activeForEpisodes: ["EP-1"],
          lastConfirmedTurn: 1,
          lastConfirmedSeq: 3,
        },
        {
          id: "FACT-04",
          subject: "/app/scene.h helper",
          kind: "value",
          claim:
            "Scene helper utility declarations for /app/scene.h including vector normalization dot product cross product clamping bounding box intersection helpers Fresnel reflectance schlick approximation attenuation curve tone mapping and sRGB gamma conversion routines",
          location: "/app/scene.h:41-90",
          epistemicStatus: "verified",
          reDerivationTier: "low",
          sourceSeq: 50,
          producedByEpisode: "EP-1",
          activeForEpisodes: ["EP-1"],
          lastConfirmedTurn: 1,
          lastConfirmedSeq: 50,
        },
      ];

      const steerPrompt = buildWarmPrefixSteeringPrompt(
        { span: { start: 1, end: 5 }, shadowedSeqs: [1, 2, 3] },
        { episodes: [], workingFacts: priorFact },
        true,
        false,
      );
      expect(steerPrompt).toContain("readable source/text file path");
      expect(steerPrompt).toContain("never hex addresses");

      const pass2Prompt = buildColdPass2EpisodePrompt({
        epDef: { id: "EP-1", title: "Decode /app/orig", inclusionCriteria: "Decode binary", status: "open" },
        otherOpen: [],
        factIds: [],
        lengthDirective: "concise",
        cardsPayload: "",
        extraNotesEnabled: false,
        workingFactsEnabled: true,
        priorWorkingFacts: priorFact,
      });
      expect(pass2Prompt).toContain("ALREADY PRESERVED AUTOMATICALLY");
      expect(pass2Prompt).toContain("do NOT re-emit unchanged");

      // 2. End-to-end orchestrator check:
      // - T2-Steer requests keepValueFactIds: ["FACT-01"] and demoteToPointerIds: ["FACT-02", "FACT-03"]
      // - Pass 2 genuinely supersedes FACT-01 via supersedesId -> FACT-05 (cheap source path + long claim)
      //   AND supersedes FACT-03 via supersedesId -> FACT-06 (cheap source path + long claim)
      // - FACT-02 (`location: "0x16c4"`) MUST NOT demote to pointer despite being in demoteToPointerIds
      // - FACT-06 (remapped from FACT-03 in demoteToPointerIds) MUST demote to pointer
      // - Under tight `maxWorkingFactsTokens`, unsteered FACT-04 MUST demote BEFORE remapped
      //   keepValueFactIds target FACT-05, keeping FACT-05 as `value`!
      const priorManifest: CheckpointManifest = {
        schemaVersion: 2,
        episodes: [
          {
            id: "EP-1",
            title: "Decode /app/orig",
            status: "open",
            summary: "Started inspecting /app/orig.",
            anchors: ["/app/orig", "/app/scene.h"],
            seqRanges: [{ start: 1, end: 5 }],
            lastUpdatedTurn: 1,
          },
        ],
        instincts: [],
        pinnedConstraints: [],
        workingFacts: priorFact,
      };
      const priorCkpt = (await import("../../src/memory/index.js")).serializeCheckpoint(
        priorManifest,
        6_000,
        { workingFacts: true },
      );
      const span = buildFixtureSpan({
        priorCheckpointText: priorCkpt.renderedText,
        priorCheckpointManifest: priorCkpt.manifestArtifact,
      });

      const longReplacedKeepClaim =
        "Updated scene geometry parameters for /app/orig verified directly against /app/scene.h including camera basis vectors reflection bounce depth and shading normal orientation";
      const longReplacedDemoteClaim =
        "Updated header layout macros in /app/scene.h describing render dimensions tile grid partitioning thread scheduling and output gamma curve parameters";

      const orch = new OntoCompactOrchestrator({
        policy: {
          workingFacts: true,
          maxCheckpointTokens: 6_000,
          maxWorkingFactsTokens: 215,
          steering: "auto",
        },
        primaryLlm: {
          async generate(req): Promise<LlmGenerateResponse> {
            expect(req.purpose).toBe("steering-t2");
            return {
              text: JSON.stringify({
                keepValueFactIds: ["FACT-01"],
                demoteToPointerIds: ["FACT-02", "FACT-03"],
                openEpisodeIds: ["EP-1"],
              }),
            };
          },
        },
        coldLlm: {
          async generate(req): Promise<LlmGenerateResponse> {
            if (req.purpose === "pass0-cold") {
              return {
                text: JSON.stringify({
                  episodes: [
                    { id: "EP-1", title: "Decode /app/orig", inclusionCriteria: "Decode /app/orig", status: "open" },
                  ],
                  priorEpisodeUpdates: [],
                  instinctGuidance: "",
                }),
              };
            }
            if (req.purpose === "pass2-episode") {
              return {
                text: JSON.stringify({
                  title: "Decode /app/orig",
                  status: "open",
                  summary: "Updated /app/orig constants.",
                  anchors: ["/app/orig", "/app/scene.h"],
                  workingFacts: [
                    {
                      subject: "/app/orig:.rodata",
                      kind: "value",
                      claim: longReplacedKeepClaim,
                      location: "/app/scene.h:1-20",
                      epistemicStatus: "verified",
                      reDerivationTier: "low",
                      supersedesId: "FACT-01",
                      sourceSeq: span.cards[0]!.seqRange.start,
                      producedByEpisode: "EP-1",
                      activeForEpisodes: ["EP-1"],
                    },
                    {
                      subject: "/app/scene.h config",
                      kind: "value",
                      claim: longReplacedDemoteClaim,
                      location: "/app/scene.h:1-40",
                      epistemicStatus: "verified",
                      reDerivationTier: "low",
                      supersedesId: "FACT-03",
                      sourceSeq: span.cards[0]!.seqRange.start,
                      producedByEpisode: "EP-1",
                      activeForEpisodes: ["EP-1"],
                    },
                  ],
                }),
              };
            }
            return { text: JSON.stringify({ instincts: [] }) };
          },
        },
        now: () => span.lastActivityTime + 1_000,
      });

      const res = await orch.compact(span, {
        cacheState: "warm",
      });
      const finalFacts = res.checkpoint.manifest.workingFacts ?? [];
      const f05 = finalFacts.find((f) => f.id === "FACT-05");
      const f04 = finalFacts.find((f) => f.id === "FACT-04");
      const f02 = finalFacts.find((f) => f.id === "FACT-02");
      const f06 = finalFacts.find((f) => f.id === "FACT-06");

      // FACT-01 superseded -> FACT-05 and protected by remapped keepValueFactIds ahead of unsteered FACT-04
      expect(f05?.kind).toBe("value");
      expect(f05?.claim).toBe(longReplacedKeepClaim);
      expect(f04?.kind).toBe("pointer");
      // FACT-02 bare-hex location refused pointer demotion
      expect(f02?.kind).toBe("value");
      expect(f02?.claim).toContain("discriminant");
      // FACT-03 superseded -> FACT-06 and demoted cleanly via remapped demoteToPointerIds
      expect(f06?.kind).toBe("pointer");
      expect(f06?.location).toBe("/app/scene.h:1-40");
      expect(res.checkpoint.renderedText).toContain("-> /app/scene.h:1-40");
      expect(res.checkpoint.renderedText).not.toContain("-> 0x16c4");
    });

    it("couples budgetProfile='fact-heavy' to effective maxInstincts and widens provenance lint with liveSurfacePrefix (r11 Fix 1 & Fix 2A)", async () => {
      // Build a span whose liveSurfacePrefix carries a retained tool call with `cd /app && node vm_trace3.js`
      // (stdout omits filename) and a retained assistant message stating `0x16c4`, plus a reasoning-only
      // hex literal `0xdeadbeef` and a toolCall callId UUID that MUST NOT ground working facts.
      const baseSpan = buildFixtureSpan();
      const span: ProjectedSpan = {
        ...baseSpan,
        liveSurfacePrefix: [
          ...baseSpan.liveSurfacePrefix,
          {
            seq: 50,
            type: "assistant/message",
            tokenCount: 40,
            message: {
              role: "assistant",
              content: [
                { type: "reasoning", text: "Internal guess only: 0xdeadbeef" },
                { type: "text", text: "Verified jump table offset 0x16c4 in live trace." },
                {
                  type: "tool-call",
                  id: "call-0xfeedcafe",
                  callId: "call-0xfeedcafe",
                  name: "bash",
                  arguments: JSON.stringify({
                    command: "cd /app && node vm_trace3.js",
                  }),
                },
              ],
            },
          },
          {
            seq: 51,
            type: "tool/result",
            tokenCount: 10,
            message: {
              role: "tool",
              toolCallId: "call-0xfeedcafe",
              content: [{ type: "text", text: "OK frames=120\n" }],
            },
          },
        ],
      };

      const distinctDomains = [
        "alpha_shader", "bravo_lexer", "charlie_parser", "delta_linker", "echo_raster",
        "foxtrot_audio", "golf_network", "hotel_crypto", "india_storage", "juliet_cache",
        "kilo_scheduler", "lima_allocator", "mike_decoder", "november_encoder", "oscar_blit",
        "papa_physics", "quebec_camera", "romeo_input", "sierra_font", "tango_atlas",
        "uniform_scene", "victor_profiler",
      ];
      const twentyTwoInstincts = distinctDomains.map((domain, i) => ({
        scope: "session" as const,
        trigger: `modifying ${domain} subsystem in /app/${domain}.c`,
        reflex: `validate ${domain} checksum table_${i + 1} explicitly`,
        why: `${domain} corrupts frame output when unchecked`,
        anchorSeq: span.cards[0]!.seqRange.start,
      }));

      const makeOrch = (budgetProfile: "fact-heavy" | "balanced") =>
        new OntoCompactOrchestrator({
          policy: {
            workingFacts: true,
            maxCheckpointTokens: 6_000,
            maxInstincts: 25,
            steering: "auto",
          },
          primaryLlm: {
            async generate(req): Promise<LlmGenerateResponse> {
              expect(req.purpose).toBe("steering-t2");
              return {
                text: JSON.stringify({
                  budgetProfile,
                  openEpisodeIds: ["EP-1"],
                }),
              };
            },
          },
          coldLlm: {
            async generate(req): Promise<LlmGenerateResponse> {
              if (req.purpose === "pass0-cold") {
                return {
                  text: JSON.stringify({
                    episodes: [
                      {
                        id: "EP-1",
                        title: "Trace VM",
                        inclusionCriteria: "Trace VM execution",
                        status: "open",
                      },
                    ],
                    priorEpisodeUpdates: [],
                    instinctGuidance: "",
                  }),
                };
              }
              if (req.purpose === "pass2-episode") {
                return {
                  text: JSON.stringify({
                    title: "Trace VM",
                    status: "open",
                    summary: "Traced VM execution.",
                    anchors: ["/app/vm_trace3.js"],
                    workingFacts: [
                      {
                        subject: "vm_trace3.js",
                        kind: "value",
                        claim: "Trace runner /app/vm_trace3.js verified jump table offset 0x16c4.",
                        location: "/app/vm_trace3.js",
                        epistemicStatus: "verified",
                        reDerivationTier: "high",
                        sourceSeq: span.cards[0]!.seqRange.start,
                        producedByEpisode: "EP-1",
                        activeForEpisodes: ["EP-1"],
                      },
                      {
                        subject: "hallucinated reasoning literal",
                        kind: "value",
                        claim: "Unverified offset 0xdeadbeef from reasoning block.",
                        epistemicStatus: "verified",
                        reDerivationTier: "high",
                        sourceSeq: span.cards[0]!.seqRange.start,
                        producedByEpisode: "EP-1",
                        activeForEpisodes: ["EP-1"],
                      },
                      {
                        subject: "callId leak",
                        kind: "value",
                        claim: "Invocation 0xfeedcafe completed.",
                        epistemicStatus: "verified",
                        reDerivationTier: "high",
                        sourceSeq: span.cards[0]!.seqRange.start,
                        producedByEpisode: "EP-1",
                        activeForEpisodes: ["EP-1"],
                      },
                    ],
                  }),
                };
              }
              if (req.purpose === "pass2-instinct") {
                return { text: JSON.stringify({ instincts: twentyTwoInstincts }) };
              }
              return { text: JSON.stringify({ instincts: [] }) };
            },
          },
          now: () => span.lastActivityTime + 1_000,
        });

      const factHeavyRes = await makeOrch("fact-heavy").compact(span, { cacheState: "warm" });
      // Fix 2A: budgetProfile='fact-heavy' caps effective maxInstincts to 15 (25 * 0.6)
      expect(factHeavyRes.checkpoint.manifest.instincts.length).toBeLessThanOrEqual(15);
      expect(factHeavyRes.checkpoint.manifest.instincts.length).toBe(15);
      // Fix 1: liveSurfacePrefix grounded `/app/vm_trace3.js` + `0x16c4`, while rejecting reasoning `0xdeadbeef` and callId UUID
      const survivingFacts = factHeavyRes.checkpoint.manifest.workingFacts ?? [];
      expect(survivingFacts.map((f) => f.subject)).toEqual(["vm_trace3.js"]);
      expect(factHeavyRes.diagnosticReceipt.probeActivity?.workingFactsLintDropped).toBe(2);

      // Contrast: budgetProfile='balanced' keeps configured maxInstincts (25) -> all 22 survive
      const balancedRes = await makeOrch("balanced").compact(span, { cacheState: "warm" });
      expect(balancedRes.checkpoint.manifest.instincts.length).toBe(22);
    });
  });

  it("orders uncovered high-value cards strictly by priority tier and monotonic seqRange.start across JEV windows (Rule J1)", async () => {
    const mkCard = (
      cardId: string,
      turn: number,
      start: number,
      end: number,
      text: string,
    ): StepCard => ({
      cardId,
      turn,
      step: 1,
      time: 1_700_000_000_000 + start * 1_000,
      seqRange: { start, end },
      seqs: [start, end],
      userExcerpts: [{ seq: start, sourceKind: "user", preview: text, fullText: text }],
      assistantText: text,
      toolCalls: [],
      ptcDispatches: [],
      toolOutputs: [],
      hasError: false,
      rawTokenCount: 200,
      cardTokenEstimate: 45,
    });

    const cards: StepCard[] = [
      mkCard("T01-S01", 1, 10, 14, "Never invoke uv sync directly; always use .venv/bin/python."),
      mkCard("T02-S01", 2, 20, 24, "Routine file check completed."),
      mkCard("T03-S01", 3, 35, 39, "Routine status update."),
      mkCard("T04-S01", 4, 50, 54, "Never downgrade libfoo below 2.4; pinned by ABI check."),
    ];
    const span = buildFixtureSpan({
      cards,
      span: { start: 10, end: 54 },
      shadowedSeqs: [10, 14, 20, 24, 35, 39, 50, 54],
      shadowedRouteTokenCount: 30_000,
    });

    const stage1BWindows: string[][] = [];
    const judgeBackend: JudgeBackend = {
      id: "mock-jev-windows",
      capabilities: {
        calibrated: true,
        probability: true,
        confidence: true,
        independentQuestions: true,
        batch: true,
        structuredCriteria: true,
        // 5 Stage-1B questions per card => maxQuestions: 10 places 2 cards per JEV window.
        maxQuestions: 10,
        maxOptions: 255,
        maxLevels: 10,
        stateTokenBudget: 32_000,
      },
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        const s1bIds = req.questions
          .filter((q) => q.id.startsWith("s1b_ep__"))
          .map((q) => q.id.slice("s1b_ep__".length));
        if (s1bIds.length > 0) {
          stage1BWindows.push(s1bIds);
        }

        const answers = req.questions.map((q) => {
          if (q.id.startsWith("s1a_keep__")) {
            return {
              id: q.id,
              kind: "rate" as const,
              value: "high",
              distribution: [0, 0, 0.1, 0.85, 0.05],
              basis: "calibrated" as const,
            };
          }
          if (q.id.startsWith("s1a_instinct__")) {
            return { id: q.id, kind: "verify" as const, value: "no", probability: 0.1, basis: "calibrated" as const };
          }
          if (q.id.startsWith("s1b_ep__")) {
            return { id: q.id, kind: "choose" as const, value: "ep-1", confidence: 0.9, basis: "calibrated" as const };
          }
          if (q.id.startsWith("s1b_trap__")) {
            const cardId = q.id.slice("s1b_trap__".length);
            const probability = cardId === "T01-S01" ? 0.72 : cardId === "T04-S01" ? 0.95 : 0.1;
            return {
              id: q.id,
              kind: "verify" as const,
              value: probability >= 0.5 ? "yes" : "no",
              probability,
              basis: "calibrated" as const,
            };
          }
          return { id: q.id, kind: "verify" as const, value: "no", probability: 0.1, basis: "calibrated" as const };
        });
        return { answers };
      },
    };

    let recoverPrompt = "";
    const coldLlm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-1", title: "Window Order", inclusionCriteria: "All", status: "open" }],
              priorEpisodeUpdates: [],
              instinctGuidance: "",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          return { text: JSON.stringify({ status: "open", summary: "Working.", anchors: [] }) };
        }
        if (req.purpose === "pass2-recover") {
          recoverPrompt = req.messages[0]!.content
            .map((b) => (b.type === "text" ? b.text : ""))
            .join("\n");
          return { text: JSON.stringify({ instincts: [] }) };
        }
        return { text: JSON.stringify({ instincts: [] }) };
      },
    };

    const orchestrator = new OntoCompactOrchestrator({
      judgeBackend,
      primaryLlm: coldLlm,
      coldLlm,
    });
    const res = await orchestrator.compact(span, { cacheState: "cold" });

    // Confirm T01-S01 and T04-S01 were classified in separate Stage 1B JEV windows.
    expect(stage1BWindows.length).toBeGreaterThanOrEqual(2);
    const t01WinIdx = stage1BWindows.findIndex((ids) => ids.includes("T01-S01"));
    const t04WinIdx = stage1BWindows.findIndex((ids) => ids.includes("T04-S01"));
    expect(t01WinIdx).toBeGreaterThanOrEqual(0);
    expect(t04WinIdx).toBeGreaterThanOrEqual(0);
    expect(t01WinIdx).not.toBe(t04WinIdx);

    // Earlier seqRange.start (10, prob 0.72) must precede later seqRange.start (50, prob 0.95) within the same tier.
    expect(res.diagnosticReceipt.instinctLifecycle?.uncoveredHighValue).toEqual([
      { cardId: "T01-S01", seq: 10, reason: "high_probability" },
      { cardId: "T04-S01", seq: 50, reason: "high_probability" },
    ]);
    expect(recoverPrompt.indexOf("T01-S01")).toBeGreaterThanOrEqual(0);
    expect(recoverPrompt.indexOf("T01-S01")).toBeLessThan(recoverPrompt.indexOf("T04-S01"));
  });

  it("grounds Pass-0 prompts with ongoing context strictly for open prior episodes while keeping closed stubs minimal (design/25)", async () => {
    const priorEpisodes: EpisodeRecord[] = [
      {
        id: "ep-closed-1",
        title: "Bootstrap setup",
        status: "closed",
        summary: "SECRET_CLOSED_NARRATIVE installed toolchain and verified build.",
        anchors: ["/app/closed-only.sh"],
        seqRanges: [{ start: 1, end: 10 }],
        lastUpdatedTurn: 1,
      },
      {
        id: "ep-open-2",
        title: "Investigate task",
        status: "open",
        summary: "Decoding .rodata float table in /app/orig and fixing ray_hit in /app/render.c.",
        anchors: ["/app/render.c", "/app/orig"],
        seqRanges: [{ start: 11, end: 30 }],
        lastUpdatedTurn: 2,
      },
    ];
    const nextSteps = [
      "ep-open-2: verify normalized L2 >= 0.99 on /app/render.c",
      "ep-closed-1: archived historical step",
    ];

    // Direct helper check: open episode gets ongoing-work grounding; closed episode omits it.
    const parsedCtx = JSON.parse(
      buildPass0PriorEpisodesContext(priorEpisodes, nextSteps),
    ) as Array<Record<string, unknown>>;
    expect(parsedCtx).toHaveLength(2);
    expect(parsedCtx[0]).toEqual({
      id: "ep-closed-1",
      title: "Bootstrap setup",
      status: "closed",
      seqRanges: [{ start: 1, end: 10 }],
    });
    expect(parsedCtx[1]).toMatchObject({
      id: "ep-open-2",
      title: "Investigate task",
      status: "open",
      seqRanges: [{ start: 11, end: 30 }],
      activeAnchors: ["/app/render.c", "/app/orig"],
      activeNextSteps: ["ep-open-2: verify normalized L2 >= 0.99 on /app/render.c"],
    });
    expect(String(parsedCtx[1]!["activeSummaryExcerpt"])).toContain("ray_hit in /app/render.c");

    // Falsifier: marking the episode closed omits ongoing-work grounding completely.
    const closedCopyCtx = JSON.parse(
      buildPass0PriorEpisodesContext([{ ...priorEpisodes[1]!, status: "closed" }], nextSteps),
    ) as Array<Record<string, unknown>>;
    expect(closedCopyCtx[0]).toEqual({
      id: "ep-open-2",
      title: "Investigate task",
      status: "closed",
      seqRanges: [{ start: 11, end: 30 }],
    });

    // End-to-end Pass-0 prompt verification through OntoCompactOrchestrator
    const priorCkpt = serializeCheckpoint(
      {
        schemaVersion: 2,
        episodes: priorEpisodes,
        instincts: [],
        pinnedConstraints: [],
        activeNextSteps: nextSteps,
      },
      6_000,
    );
    const span: ProjectedSpan = {
      sessionId: "sess-pass0-grounding",
      delegationDepth: 0,
      span: { start: 31, end: 40 },
      shadowedSeqs: [31, 32, 40],
      shadowedRouteTokenCount: 20_000,
      cards: [
        {
          cardId: "T03-S01",
          turn: 3,
          step: 1,
          time: 1_700_000_000_000,
          seqRange: { start: 31, end: 40 },
          seqs: [31, 32, 40],
          userExcerpts: [],
          assistantText: "Continuing ray_hit fixes in /app/render.c.",
          toolCalls: [],
          ptcDispatches: [],
          toolOutputs: [],
          hasError: false,
          rawTokenCount: 2_000,
          cardTokenEstimate: 80,
        },
      ],
      turnOutline: [
        {
          turn: 3,
          startTime: 1_700_000_000_000,
          endTime: 1_700_000_010_000,
          seqRange: { start: 31, end: 40 },
          stepCount: 1,
          userExcerpt: "",
          toolNames: [],
          ptcToolNames: [],
          errorCount: 0,
          assistantClosing: "Continuing ray_hit fixes in /app/render.c.",
        },
      ],
      priorCheckpointText: priorCkpt.renderedText,
      priorCheckpointManifest: priorCkpt.manifestArtifact,
      liveSurfacePrefix: [],
      lastActivityTime: 1_700_000_010_000,
    };

    let pass0Prompt = "";
    const llm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        if (req.purpose === "pass0-cold") {
          pass0Prompt = req.messages[0]!.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-open-2", title: "Investigate task", inclusionCriteria: "render", status: "open" }],
              priorEpisodeUpdates: [],
              instinctGuidance: "",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          return {
            text: JSON.stringify({
              title: "Investigate task",
              status: "open",
              summary: "Updated ray_hit in /app/render.c.",
              anchors: ["/app/render.c"],
            }),
          };
        }
        return { text: JSON.stringify({ instincts: [] }) };
      },
    };
    const orch = new OntoCompactOrchestrator({ primaryLlm: llm, coldLlm: llm });
    await orch.compact(span, { cacheState: "cold" });

    expect(pass0Prompt).toContain("activeSummaryExcerpt");
    expect(pass0Prompt).toContain("/app/render.c");
    expect(pass0Prompt).toContain("verify normalized L2 >= 0.99");
    expect(pass0Prompt).not.toContain("SECRET_CLOSED_NARRATIVE");
    expect(pass0Prompt).not.toContain("/app/closed-only.sh");
  });

  it("unifies DEFAULT_POLICY to 10k/300/1000, surfaces observed-only State Now, and prunes completed Next Steps end-to-end (design/26)", async () => {
    expect(DEFAULT_POLICY.maxCheckpointTokens).toBe(10_000);
    expect(DEFAULT_POLICY.maxPinTokens).toBe(300);
    expect(DEFAULT_POLICY.maxTotalPinTokens).toBe(1_000);

    const span = buildFixtureSpan({
      cards: [
        {
          cardId: "T01-S01",
          turn: 1,
          step: 1,
          time: 1_700_000_001_000,
          seqRange: { start: 1, end: 10 },
          seqs: [1, 2, 3],
          userExcerpts: [{ seq: 1, sourceKind: "user", preview: "Build and install tarball", fullText: "Build and install tarball" }],
          assistantText: "Starting build and install.",
          toolCalls: [],
          ptcDispatches: [],
          toolOutputs: [],
          hasError: false,
          rawTokenCount: 200,
          cardTokenEstimate: 80,
        },
        {
          cardId: "T02-S01",
          turn: 2,
          step: 1,
          time: 1_700_000_005_000,
          seqRange: { start: 11, end: 20 },
          seqs: [11, 12, 13],
          userExcerpts: [],
          assistantText: "Tarball built and installed.",
          toolCalls: [
            {
              seq: 11,
              callId: "call_pack",
              name: "bash",
              argsPreview: "npm pack && npm install",
              rawArguments: '{"command":"npm run build && npm pack && npm install ./onto-compact-0.1.0.tgz"}',
            },
          ],
          ptcDispatches: [],
          toolOutputs: [
            {
              seq: 12,
              callId: "call_pack",
              toolName: "bash",
              isError: false,
              preview: "onto-compact-0.1.0.tgz installed",
              fullText: "packed onto-compact-0.1.0.tgz and installed cleanly",
              tokenCount: 15,
            },
          ],
          hasError: false,
          rawTokenCount: 250,
          cardTokenEstimate: 90,
        },
      ],
      turnOutline: [
        {
          turn: 1,
          startTime: 1_700_000_001_000,
          endTime: 1_700_000_002_000,
          seqRange: { start: 1, end: 10 },
          stepCount: 1,
          userExcerpt: "Build and install tarball",
          toolNames: [],
          ptcToolNames: [],
          errorCount: 0,
          assistantClosing: "Starting build and install.",
        },
        {
          turn: 2,
          startTime: 1_700_000_005_000,
          endTime: 1_700_000_006_000,
          seqRange: { start: 11, end: 20 },
          stepCount: 1,
          userExcerpt: "",
          toolNames: ["bash"],
          ptcToolNames: [],
          errorCount: 0,
          assistantClosing: "Tarball built and installed.",
        },
      ],
    });

    const llm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-tarball", title: "Release tarball", inclusionCriteria: "build tarball", status: "open" }],
              priorEpisodeUpdates: [],
              instinctGuidance: "",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          return {
            text: JSON.stringify({
              title: "Release tarball",
              status: "open",
              summary: "Built and installed tarball.",
              anchors: ["/app/onto-compact-0.1.0.tgz"],
              activeNextSteps: [
                "rebuild and reinstall tarball",
                "Wait for independent review on PR",
              ],
              workingFacts: [
                {
                  subject: "tarball",
                  kind: "value",
                  claim: "built and installed onto-compact-0.1.0.tgz",
                  epistemicStatus: "verified",
                  sourceSeq: 12,
                  producedByEpisode: "ep-tarball",
                  activeForEpisodes: ["ep-tarball"],
                },
              ],
            }),
          };
        }
        return { text: JSON.stringify({ instincts: [] }) };
      },
    };

    const orch = new OntoCompactOrchestrator({
      policy: { workingFacts: true },
      primaryLlm: llm,
      coldLlm: llm,
    });
    const res = await orch.compact(span, { cacheState: "cold" });
    const text = res.checkpoint.renderedText;

    // 4-section macro-frame in exact order
    const i1 = text.indexOf("## Session Intent");
    const i2 = text.indexOf("## Standing Constraints");
    const i3 = text.indexOf("## Current State");
    const i4 = text.indexOf("## Next Steps");
    expect(i1).toBeGreaterThan(-1);
    expect(i1).toBeLessThan(i2);
    expect(i2).toBeLessThan(i3);
    expect(i3).toBeLessThan(i4);

    // State Now surfaces verified build/install and omits unattested Repo/Process fields
    expect(text).toContain("### State Now");
    expect(text).toContain("Build/Install:");
    expect(text).not.toContain("Repo:");
    expect(text).not.toContain("Process:");

    // Completed step pruned from Next Steps while pending review step survives
    expect(text).not.toContain("rebuild and reinstall tarball");
    expect(text).toContain("Wait for independent review on PR");
  });
});
