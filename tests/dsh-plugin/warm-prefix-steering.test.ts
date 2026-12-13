/**
 * DSH plugin tests for `design/19` verbatim warm-prefix KV-cache reuse (`llm-adapter.ts`)
 * and `design/18` + `design/19` receipt propagation through `OntoCompactEngine.summarize()`.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Context } from "@deepseek-ai/cordis";
import { CompactionId } from "@deepseek-ai/dsh-compaction";
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from "@deepseek-ai/dsh-llm";
import type { GenerateOptions, Message, StreamChunk, ToolSchema } from "@deepseek-ai/dsh-llm";
import { SessionSeq } from "@deepseek-ai/dsh-session";
import type { Session } from "@deepseek-ai/dsh-session-store";
import { detachedSession, provideAnsweredRouteProjection } from "./detached-session.js";
import { TokenMeter } from "@deepseek-ai/dsh-token-meter";
import { describe, expect, it } from "vitest";

import { buildWarmPrefixMessages, OntoCompactEngine } from "../../packages/dsh-plugin/src/index.js";
import { createHookLlmClient } from "../../packages/dsh-plugin/src/llm-adapter.js";
import { buildPluginReceipt } from "../../packages/dsh-plugin/src/receipt.js";
import type { PluginReceipt } from "../../packages/dsh-plugin/src/receipt.js";

function streamFromText(text: string): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "text-delta", index: 0, text };
      yield {
        type: "usage",
        usage: {
          inputTokens: 1_200,
          outputTokens: 80,
          totalTokens: 1_280,
          cacheReadTokens: 1_100,
        },
      };
      yield {
        type: "finish",
        reason: { kind: "stop" },
      };
    },
  };
}

describe("dsh-plugin warmPrefix KV-cache reuse (llm-adapter)", () => {
  it("replays warmPrefix.messages and warmPrefix.tools verbatim on steering-t2 and respects bounded maxTokens", async () => {
    const captured: GenerateOptions[] = [];
    const warmMessages: Message[] = [
      createSystemMessage("LIVE_SYSTEM_PROMPT"),
      createUserMessage({
        content: [{ type: "text", text: "Decode /app/orig" }],
        source: { kind: "user" },
      }),
      {
        id: "a-1",
        role: "assistant",
        content: [
          { type: "reasoning", text: "inspecting binary" },
          { type: "tool-call", id: "call_1", name: "bash", arguments: '{"command":"objdump -d /app/orig"}' },
        ],
      } as unknown as Message,
      {
        id: "t-1",
        role: "tool",
        toolCallId: "call_1",
        content: [{ type: "text", text: "0x4012a0: mov eax, 1" }],
      } as unknown as Message,
    ];
    const warmTools: ToolSchema[] = [
      {
        name: "bash",
        description: "Run shell commands",
        parameters: { type: "object", properties: { command: { type: "string" } } },
      },
    ];
    const warmToolHistory = { mode: "standard" } as unknown as GenerateOptions["toolHistory"];

    const transport = createHookLlmClient(
      {
        stream(opts: GenerateOptions) {
          captured.push(opts);
          return streamFromText('{"budgetProfile":"fact-heavy"}');
        },
      },
      {
        categoryRoutes: {
          T2: { provider: "p-t2", model: "m-t2" },
          T3: { provider: "p-t3", model: "m-t3" },
          T4: { provider: "p-t4", model: "m-t4" },
        },
        sessionId: "sess-warm",
        maxTokens: 65_536,
        warmPrefix: {
          messages: warmMessages,
          tools: warmTools,
          toolHistory: warmToolHistory,
        },
      },
    );

    // 1. T2 steering-t2 call preserves warmPrefix verbatim and bounds maxTokens to 1500
    await transport.client.generate({
      provider: "p-t2",
      model: "m-t2",
      system: "SHOULD_NOT_OVERRIDE_WARM_SYSTEM",
      messages: [
        { role: "user", content: [{ type: "text", text: "flattened old turn" }] },
        { role: "user", content: [{ type: "text", text: "STEERING_DIRECTIVE" }] },
      ],
      maxTokens: 1_500,
      reasoningEffort: "low",
      purpose: "steering-t2",
    });

    expect(captured).toHaveLength(1);
    const t2Call = captured[0]!;
    expect(t2Call.provider).toBe("p-t2");
    expect(t2Call.model).toBe("m-t2");
    expect(t2Call.maxTokens).toBe(1_500);
    expect(t2Call.system).toBeUndefined();
    expect(t2Call.tools).toEqual(warmTools);
    expect(t2Call.toolHistory).toBe(warmToolHistory);
    // Leading messages are exact references / byte-for-byte identical to warmPrefix.messages
    expect(t2Call.messages.slice(0, warmMessages.length)).toEqual(warmMessages);
    expect(t2Call.messages).toHaveLength(warmMessages.length + 1);
    const lastBlock = t2Call.messages[t2Call.messages.length - 1]!.content[0];
    expect(lastBlock).toEqual({ type: "text", text: "STEERING_DIRECTIVE" });

    // 2. T3 pass2-episode call does NOT attach warmPrefix and keeps its own system/messages
    await transport.client.generate({
      provider: "p-t3",
      model: "m-t3",
      system: "EPISODE_SYSTEM",
      messages: [{ role: "user", content: [{ type: "text", text: "EPISODE_PROMPT" }] }],
      maxTokens: 65_536,
      purpose: "pass2-episode",
    });
    expect(captured).toHaveLength(2);
    const t3Call = captured[1]!;
    expect(t3Call.system).toBe("EPISODE_SYSTEM");
    expect(t3Call.messages).toHaveLength(1);
    expect(t3Call.tools).toBeUndefined();
    expect(t3Call.maxTokens).toBe(65_536);
  });
});

describe("OntoCompactEngine warm/cold steering & design/18 receipt propagation", () => {
  function buildLiveSession(id: string): { session: Session; assistantSeq: number } {
    const session = detachedSession(id);
    session.append("turn/start", { turn: 1 });
    session.append(
      "system/message",
      { turn: 1, step: 1, message: createSystemMessage("You are an autonomous reverse-engineering agent.") },
      { surfaceOp: "append" },
    );
    session.append(
      "user/message",
      createUserMessage({
        content: [
          {
            type: "text",
            text:
              "Build /app/render.ppm with normalized L2 >= 0.99 against /app/orig. " +
              "details ".repeat(140),
          },
        ],
        source: { kind: "user" },
      }),
      { surfaceOp: "append" },
    );
    session.append("step/start", { turn: 1, step: 1 });
    const assistantEvent = session.append(
      "assistant/message",
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [
            {
              type: "text",
              text:
                "Inspected /app/orig at 0x4012a0 and verified sphere_center=(0,-0.5,-5). " +
                "analysis ".repeat(160),
            },
          ],
          source: { provider: "magpie-lan", model: "zcode/GLM-5.4" },
        }),
        stream: [],
      },
      { surfaceOp: "append" },
    );
    session.append("step/end", { turn: 1, step: 1 });
    session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
    // Second turn ensures turn 1's assistantEvent is inside the compacted prefix (not the preserved tail).
    session.append("turn/start", { turn: 2 });
    session.append(
      "user/message",
      createUserMessage({
        content: [{ type: "text", text: "Continue validating /app/render.ppm against /app/orig." }],
        source: { kind: "user" },
      }),
      { surfaceOp: "append" },
    );
    session.append("step/start", { turn: 2, step: 1 });
    session.append(
      "assistant/message",
      {
        turn: 2,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: "text", text: "Proceeding to next render pass." }],
          source: { provider: "magpie-lan", model: "zcode/GLM-5.4" },
        }),
        stream: [],
      },
      { surfaceOp: "append" },
    );
    session.append("step/end", { turn: 2, step: 1 });
    session.append("turn/end", { turn: 2, reason: { kind: "completed" } });
    return { session, assistantSeq: Number(assistantEvent.seq) };
  }

  function makeStreamResponder(calls: GenerateOptions[], assistantSeq: number) {
    return {
      stream(opts: GenerateOptions): AsyncIterable<StreamChunk> {
        calls.push(opts);
        const last = opts.messages[opts.messages.length - 1];
        const text = (last?.content ?? [])
          .map((b) => (b.type === "text" ? b.text : ""))
          .join("\n");

        if (text.includes("CompactionKnobs")) {
          return streamFromText(
            JSON.stringify({
              budgetProfile: "fact-heavy",
              nextMilestone: "Verify L2 >= 0.99 render",
            }),
          );
        }
        if (text.includes("Generate a compact JSON compaction ontology")) {
          return streamFromText(
            JSON.stringify({
              episodes: [
                { id: "ep-render", title: "Path Tracing", inclusionCriteria: "Render", status: "open" },
              ],
              priorEpisodeUpdates: [],
              instinctGuidance: "Preserve L2 spec.",
            }),
          );
        }
        if (text.includes("Summarize episode")) {
          return streamFromText(
            JSON.stringify({
              title: "Path Tracing",
              status: "open",
              summary: "Verified /app/orig constants.",
              anchors: ["/app/orig", "/app/render.ppm"],
              workingFacts: [
                {
                  subject: "/app/orig:bad_fact",
                  kind: "value",
                  claim: "fabricated_const=0xdeadbeef",
                  epistemicStatus: "derived",
                  sourceSeq: assistantSeq,
                  producedByEpisode: "ep-render",
                },
              ],
            }),
          );
        }
        if (text.includes("Distill reusable")) {
          return streamFromText(
            JSON.stringify({
              instincts: [
                {
                  id: "INST-FORGED",
                  category: "user_correction_or_pushback",
                  scope: "user",
                  trigger: "Comparing /app/render.ppm",
                  reflex: "Demand byte-for-byte equality",
                  why: "Inspected /app/orig at 0x4012a0",
                  anchorSeq: assistantSeq,
                },
              ],
            }),
          );
        }
        return streamFromText(JSON.stringify({ groups: [], instincts: [] }));
      },
      async resolveModelInfo() {
        return { context: { contextWindow: 4_000 }, defaultMaxTokens: 65_536 };
      },
    };
  }

  function makeAgent(session: Session): Parameters<OntoCompactEngine["compactNow"]>[0] {
    return {
      session,
      options: { provider: "magpie-lan", model: "zcode/GLM-5.4" },
      runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
        return task(new AbortController().signal);
      },
    } as unknown as Parameters<OntoCompactEngine["compactNow"]>[0];
  }

  it("runs warm T2-Steer by default on live hook and propagates steering + design/18 probeActivity onto PluginReceipt", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "onto-dsh-steer-warm-"));
    const calls: GenerateOptions[] = [];
    const { session, assistantSeq } = buildLiveSession("sess-dsh-steer-warm");
    const ctx = new Context();
    new TokenMeter(ctx);
    provideAnsweredRouteProjection(ctx);
    ctx.provide("llm", makeStreamResponder(calls, assistantSeq));
    ctx.provide("sessions", { async flush() { return true; } });

    const engine = new OntoCompactEngine(ctx, {
      diagnosticsDir: dir,
      jev: { mode: "heuristic", apiKeyEnv: "TYPESAFE_API_KEY" },
      workingFacts: true,
    });

    const res = await engine.compactNow(makeAgent(session), new AbortController().signal);
    expect(res).not.toBeNull();

    // First call was bounded T2-Steer (maxTokens === 4096) with warmPrefix messages verbatim
    const steerCall = calls.find((c) => c.maxTokens === 4_096);
    expect(steerCall).toBeDefined();
    expect(steerCall!.messages.length).toBeGreaterThanOrEqual(2);

    const receiptLine = readFileSync(path.join(dir, "onto-compact-receipts.jsonl"), "utf8").trim();
    const receipt = JSON.parse(receiptLine) as PluginReceipt;
    expect(receipt.steering?.status).toBe("applied");
    expect(receipt.steering?.appliedKnobs.budgetProfile).toBe("fact-heavy");
    expect(receipt.steering?.appliedKnobs.nextMilestone).toBe("Verify L2 >= 0.99 render");
    expect(receipt.probeActivity?.workingFactsLintDropped).toBe(1);
    expect(receipt.probeActivity?.workingFactsLintDrops).toEqual([
      {
        subject: "/app/orig:bad_fact",
        sourceSeq: assistantSeq,
        missingLiterals: ["0xdeadbeef"],
      },
    ]);
    expect(receipt.probeActivity?.userScopeDowngrades).toBe(1);
  });

  it("skips T2-Steer completely when steering is set to off", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "onto-dsh-steer-off-"));
    const calls: GenerateOptions[] = [];
    const { session, assistantSeq } = buildLiveSession("sess-dsh-steer-off");
    const ctx = new Context();
    new TokenMeter(ctx);
    provideAnsweredRouteProjection(ctx);
    ctx.provide("llm", makeStreamResponder(calls, assistantSeq));
    ctx.provide("sessions", { async flush() { return true; } });

    const engine = new OntoCompactEngine(ctx, {
      diagnosticsDir: dir,
      jev: { mode: "heuristic", apiKeyEnv: "TYPESAFE_API_KEY" },
      steering: "off",
    });

    const res = await engine.compactNow(makeAgent(session), new AbortController().signal);
    expect(res).not.toBeNull();
    expect(calls.some((c) => c.maxTokens === 4_096)).toBe(false);

    const receiptLine = readFileSync(path.join(dir, "onto-compact-receipts.jsonl"), "utf8").trim();
    const receipt = JSON.parse(receiptLine) as PluginReceipt;
    expect(receipt.steering?.status).toBe("disabled");
  });

  it("propagates all design/18 probeActivity counters and bounds workingFactsLintDrops to 10 entries", () => {
    const drops = Array.from({ length: 14 }, (_, i) => ({
      subject: `/app/mod${i}.c:const`,
      sourceSeq: 100 + i,
      missingLiterals: [`0xdead${i}`],
    }));
    const route = { provider: "magpie-lan", model: "zcode/GLM-5.4" };
    const emptyPred = {
      count: 0,
      quantiles: { p10: 0, p50: 0, p90: 0 },
      bands: { lt_0_35: 0, b_0_35_0_70: 0, b_0_70_0_85: 0, gte_0_85: 0 },
    };
    const receipt = buildPluginReceipt({
      compactionId: "cmp-18",
      sessionId: "sess-18",
      outcome: "committed",
      alignedSeqRange: { start: 1, end: 200 },
      shadowedSeqCount: 50,
      cards: 10,
      jev: {
        path: "typesafe",
        stats: {
          predicates: {
            stage1a_instinct: emptyPred,
            userCorrectionOrPushback: emptyPred,
            expectationViolationOrTrap: emptyPred,
            conditionalTradeoffHeuristic: emptyPred,
            collaborationOrTasteSignal: emptyPred,
          },
          stage1bChoose: {
            count: 0,
            marginQuantiles: { p10: 0, p50: 0, p90: 0 },
            normalizedEntropyQuantiles: { p10: 0, p50: 0, p90: 0 },
          },
          batchCount: 2,
          stage1ACalls: 1,
          stage1BCalls: 1,
          supersessionCalls: 0,
          peakStateTokenBudgetUtilization: 0.2,
          retries: 0,
          timeouts: 0,
          usedFallback: false,
        },
      },
      sessionRoute: route,
      categoryRoutes: { T2: route, T3: route, T4: route },
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0, reportedCalls: 1, calls: 1 },
      usageByCategory: {},
      usageByModel: [],
      estimates: { checkpointTokens: 200, shadowedRouteTokens: 2000, framedSummaryTokens: 220, truncationRiskCount: 0 },
      categoryFlags: {},
      invariants: { "INV-01": 0, "INV-02": 0, "INV-03": 0, "INV-04": 0, "INV-05": 0, "INV-06": 0 },
      durationMs: 100,
      probeActivity: {
        technicalAnchorCards: 1,
        stage1ATechOverrides: 0,
        closureVerificationCalls: 0,
        closuresReopened: 0,
        instinctConsolidationCalls: 0,
        extraNotesPruneCalls: 0,
        workingFactsAuthored: 4,
        workingFactsDemotedToPointer: 1,
        workingFactsTrimmed: 5,
        workingFactsRetired: 0,
        workingFactsLintDropped: 14,
        userScopeDowngrades: 2,
        userSpecConflictsDropped: 1,
        workingFactsBeliefRevisionCalls: 1,
        workingFactsBeliefArchived: 3,
        workingFactsLintDrops: drops,
      },
    });
    expect(receipt.probeActivity?.workingFactsTrimmed).toBe(5);
    expect(receipt.probeActivity?.userScopeDowngrades).toBe(2);
    expect(receipt.probeActivity?.userSpecConflictsDropped).toBe(1);
    expect(receipt.probeActivity?.workingFactsBeliefRevisionCalls).toBe(1);
    expect(receipt.probeActivity?.workingFactsBeliefArchived).toBe(3);
    expect(receipt.probeActivity?.workingFactsLintDrops).toHaveLength(10);
    expect(receipt.probeActivity?.workingFactsLintDrops?.[0]).toEqual(drops[0]);
    expect(receipt.probeActivity?.workingFactsLintDrops?.[9]).toEqual(drops[9]);
  });

  it("buildWarmPrefixMessages preserves the full live surface (including kept tail) and undoes post-assistant compaction/prune while keeping pre-assistant prunes (r8 P1-2)", () => {
    const session = detachedSession("sess-warm-prefix-p1-2");
    session.append("turn/start", { turn: 1 });
    session.append(
      "system/message",
      { turn: 1, step: 1, message: createSystemMessage("SYSTEM_PROMPT_EXACT") },
      { surfaceOp: "append" },
    );
    session.append(
      "user/message",
      createUserMessage({ content: [{ type: "text", text: "USER_TURN_1" }], source: { kind: "user" } }),
      { surfaceOp: "append" },
    );
    session.append(
      "assistant/message",
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [
            { type: "text", text: "ASSISTANT_1" },
            { type: "tool-call", id: ToolCallId("c1"), name: "bash", arguments: '{"command":"ls"}' },
          ],
          source: { provider: "magpie-lan", model: "zcode/GLM-5.4" },
        }),
        stream: [],
      },
      { surfaceOp: "append" },
    );
    const tool1 = session.append(
      "tool/result",
      {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: ToolCallId("c1"),
          content: [{ type: "text", text: "TOOL_1_ORIGINAL_OUTPUT" }],
          isError: false,
        }),
      },
      { surfaceOp: "append" },
    );
    const tool1Seq = Number(tool1.seq);

    // Pre-assistant prune of tool1 (happened BEFORE turn 2 assistant call, so the provider's KV
    // cache ALREADY saw "[pruned tool1]" on turn 2!).
    session.append("compaction/prune", {
      shadowedRange: { start: SessionSeq(tool1Seq), end: SessionSeq(tool1Seq) },
      shadowedSeqs: [SessionSeq(tool1Seq)],
      shadowedTokenCount: 20,
    });
    session.append(
      "tool/result",
      {
        turn: 1,
        step: 1,
        message: { ...tool1.data.message, content: [{ type: "text", text: "[pruned tool1]" }] },
      },
      {
        surfaceOp: { op: "replace", startSeq: SessionSeq(tool1Seq), endSeq: SessionSeq(tool1Seq) },
        sourceEventSeqs: [SessionSeq(tool1Seq)],
      },
    );

    session.append(
      "assistant/message",
      {
        turn: 1,
        step: 2,
        message: createAssistantMessage({
          content: [
            { type: "text", text: "ASSISTANT_2" },
            { type: "tool-call", id: ToolCallId("c2"), name: "bash", arguments: '{"command":"objdump -s /app/orig"}' },
          ],
          source: { provider: "magpie-lan", model: "zcode/GLM-5.4" },
        }),
        stream: [],
      },
      { surfaceOp: "append" },
    );
    const tool2 = session.append(
      "tool/result",
      {
        turn: 1,
        step: 2,
        message: createToolResultMessage({
          callId: ToolCallId("c2"),
          content: [{ type: "text", text: "TOOL_2_FULL_RODATA_DUMP" }],
          isError: false,
        }),
      },
      { surfaceOp: "append" },
    );
    const tool2Seq = Number(tool2.seq);

    // Turn 2 assistant call (this is lastAssistantSeq; the provider cached everything up to here:
    // SYSTEM_PROMPT_EXACT, USER_TURN_1, ASSISTANT_1, [pruned tool1], ASSISTANT_2, TOOL_2_FULL_RODATA_DUMP, ASSISTANT_3).
    session.append(
      "assistant/message",
      {
        turn: 1,
        step: 3,
        message: createAssistantMessage({
          content: [
            { type: "text", text: "ASSISTANT_3_KEPT_TAIL" },
            { type: "tool-call", id: ToolCallId("c3"), name: "bash", arguments: '{"command":"gcc image.c"}' },
          ],
          source: { provider: "magpie-lan", model: "zcode/GLM-5.4" },
        }),
        stream: [],
      },
      { surfaceOp: "append" },
    );
    // Post-assistant tool result for c3 (kept tail)
    const tool3 = session.append(
      "tool/result",
      {
        turn: 1,
        step: 3,
        message: createToolResultMessage({
          callId: ToolCallId("c3"),
          content: [{ type: "text", text: "TOOL_3_KEPT_TAIL_OUTPUT" }],
          isError: false,
        }),
      },
      { surfaceOp: "append" },
    );

    // Case A: BEFORE any post-assistant prune, buildWarmPrefixMessages returns the full live surface
    // (including the kept tail ASSISTANT_3 + TOOL_3), NOT the truncated fallbackMessages!
    const truncatedFallback = session.deriveMessages().slice(0, 4);
    const eventsBeforePrune = session.snapshotEvents() as unknown as readonly import("onto-compact").DshEvent[];
    const warmBeforePrune = buildWarmPrefixMessages(
      session,
      eventsBeforePrune,
      session.seq,
      truncatedFallback,
    );
    const textsBeforePrune = warmBeforePrune.map((m) =>
      m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
    );
    expect(textsBeforePrune).toEqual([
      "SYSTEM_PROMPT_EXACT",
      "USER_TURN_1",
      "ASSISTANT_1",
      "[pruned tool1]",
      "ASSISTANT_2",
      "TOOL_2_FULL_RODATA_DUMP",
      "ASSISTANT_3_KEPT_TAIL",
      "TOOL_3_KEPT_TAIL_OUTPUT",
    ]);

    // Case B: Now simulate DSH compactPressure() running pruneSession() AFTER lastAssistantSeq,
    // replacing tool2 with a prune stub BEFORE calling summarize().
    session.append("compaction/prune", {
      shadowedRange: { start: SessionSeq(tool2Seq), end: SessionSeq(tool2Seq) },
      shadowedSeqs: [SessionSeq(tool2Seq)],
      shadowedTokenCount: 200,
    });
    session.append(
      "tool/result",
      {
        turn: 1,
        step: 2,
        message: { ...tool2.data.message, content: [{ type: "text", text: "[pruned tool2]" }] },
      },
      {
        surfaceOp: { op: "replace", startSeq: SessionSeq(tool2Seq), endSeq: SessionSeq(tool2Seq) },
        sourceEventSeqs: [SessionSeq(tool2Seq)],
      },
    );

    // Verify session.deriveMessages() now has the mutated "[pruned tool2]" stub...
    const liveAfterPruneTexts = session
      .deriveMessages()
      .map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join(""));
    expect(liveAfterPruneTexts).toContain("[pruned tool2]");

    // ...while buildWarmPrefixMessages restores TOOL_2_FULL_RODATA_DUMP (matching provider KV cache),
    // keeps the pre-assistant "[pruned tool1]" stub, AND preserves the post-assistant kept tail!
    const eventsAfterPrune = session.snapshotEvents() as unknown as readonly import("onto-compact").DshEvent[];
    const warmAfterPrune = buildWarmPrefixMessages(
      session,
      eventsAfterPrune,
      session.seq,
      truncatedFallback,
    );
    const textsAfterPrune = warmAfterPrune.map((m) =>
      m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
    );
    expect(textsAfterPrune).toEqual([
      "SYSTEM_PROMPT_EXACT",
      "USER_TURN_1",
      "ASSISTANT_1",
      "[pruned tool1]",
      "ASSISTANT_2",
      "TOOL_2_FULL_RODATA_DUMP",
      "ASSISTANT_3_KEPT_TAIL",
      "TOOL_3_KEPT_TAIL_OUTPUT",
    ]);

    // Case C (#01 P1-2-F1): A post-assistant prune targeting a post-assistant tool result
    // (seq > lastAssistantSeq, e.g. tool3) MUST be preserved rather than dropped, while
    // the post-assistant prune targeting seq <= lastAssistantSeq (tool2) stays rolled back.
    const tool3Seq = Number(tool3.seq);
    session.append("compaction/prune", {
      shadowedRange: { start: SessionSeq(tool3Seq), end: SessionSeq(tool3Seq) },
      shadowedSeqs: [SessionSeq(tool3Seq)],
      shadowedTokenCount: 100,
    });
    session.append(
      "tool/result",
      {
        turn: 1,
        step: 3,
        message: { ...tool3.data.message, content: [{ type: "text", text: "[pruned tool3]" }] },
      },
      {
        surfaceOp: { op: "replace", startSeq: SessionSeq(tool3Seq), endSeq: SessionSeq(tool3Seq) },
        sourceEventSeqs: [SessionSeq(tool3Seq)],
      },
    );
    const eventsAfterPostAssistantTailPrune = session.snapshotEvents() as unknown as readonly import("onto-compact").DshEvent[];
    const warmAfterTailPrune = buildWarmPrefixMessages(
      session,
      eventsAfterPostAssistantTailPrune,
      session.seq,
      truncatedFallback,
    );
    const textsAfterTailPrune = warmAfterTailPrune.map((m) =>
      m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
    );
    expect(textsAfterTailPrune).toEqual([
      "SYSTEM_PROMPT_EXACT",
      "USER_TURN_1",
      "ASSISTANT_1",
      "[pruned tool1]",
      "ASSISTANT_2",
      "TOOL_2_FULL_RODATA_DUMP",
      "ASSISTANT_3_KEPT_TAIL",
      "[pruned tool3]",
    ]);

    // Case D (#02 P1-2-F2): Normal branch (no post-assistant prefix prunes) with liveUpToSeq < session.seq
    // MUST truncate at liveUpToSeq instead of returning later events from session.deriveMessages().
    const truncSeq = Number(tool2.seq);
    const warmTruncated = buildWarmPrefixMessages(
      session,
      eventsBeforePrune,
      truncSeq,
      truncatedFallback,
    );
    const textsTruncated = warmTruncated.map((m) =>
      m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
    );
    expect(textsTruncated).toEqual([
      "SYSTEM_PROMPT_EXACT",
      "USER_TURN_1",
      "ASSISTANT_1",
      "[pruned tool1]",
      "ASSISTANT_2",
      "TOOL_2_FULL_RODATA_DUMP",
    ]);
  });

  it("skips warm-prefix steering and sets cacheState cold when models.prefix routes to a different model (#03 P1-2-F3)", async () => {
    const diagnosticsDir = mkdtempSync(path.join(tmpdir(), "onto-compact-dsh-mismatch-"));
    const { session, assistantSeq } = buildLiveSession("sess-dsh-mismatch");
    const calls: GenerateOptions[] = [];

    const ctx = new Context();
    new TokenMeter(ctx);
    provideAnsweredRouteProjection(ctx);
    ctx.provide("llm", makeStreamResponder(calls, assistantSeq));
    ctx.provide("sessions", { async flush() { return true; } });

    const engine = new OntoCompactEngine(ctx, {
      diagnosticsDir,
      steering: "auto",
      workingFacts: true,
      jev: { mode: "heuristic", apiKeyEnv: "TYPESAFE_API_KEY" },
      // Route T2 prefix explicitly to a DIFFERENT model than the session's zcode/GLM-5.4.
      models: {
        prefix: { provider: "magpie-lan", model: "zcode/GLM-5.3-Flash" },
      },
    });

    const agent = {
      session,
      options: {
        provider: "magpie-lan",
        model: "zcode/GLM-5.4",
        reasoningEffort: "high",
      },
      runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
        return task(new AbortController().signal);
      },
    } as unknown as Parameters<OntoCompactEngine["compactNow"]>[0];

    const result = await engine.compactNow(agent, new AbortController().signal);
    expect(result).not.toBeNull();

    // No steering call should have been sent to the mismatched prefix model.
    const steerCalls = calls.filter((c) =>
      c.messages.some((m) =>
        m.content.some((b) => b.type === "text" && b.text.includes("CompactionKnobs")),
      ),
    );
    expect(steerCalls).toHaveLength(0);

    const receiptPath = path.join(diagnosticsDir, "onto-compact-receipts.jsonl");
    const lines = readFileSync(receiptPath, "utf8").trim().split("\n");
    const receipt = JSON.parse(lines[lines.length - 1]!) as PluginReceipt;
    expect(receipt.steering?.status).toBe("skipped_cold");
    expect(receipt.categoryRoutes.T2).toEqual({
      provider: "magpie-lan",
      model: "zcode/GLM-5.3-Flash",
    });
  });

  it("buildWarmPrefixMessages does not split compaction/prune or compaction/summary from paired replacement nodes at liveUpToSeq (warm-prefix-truncation-boundary)", () => {
    const session = detachedSession("sess-trunc-boundary");
    session.append("turn/start", { turn: 1 });
    session.append(
      "system/message",
      { turn: 1, step: 1, message: createSystemMessage("SYS") },
      { surfaceOp: "append" },
    );
    session.append(
      "user/message",
      createUserMessage({ content: [{ type: "text", text: "U1" }], source: { kind: "user" } }),
      { surfaceOp: "append" },
    );
    session.append(
      "assistant/message",
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [
            { type: "text", text: "A1" },
            { type: "tool-call", id: ToolCallId("c1"), name: "bash", arguments: '{"command":"ls"}' },
          ],
          source: { provider: "magpie-lan", model: "zcode/GLM-5.4" },
        }),
        stream: [],
      },
      { surfaceOp: "append" },
    );
    const t1 = session.append(
      "tool/result",
      {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: ToolCallId("c1"),
          content: [{ type: "text", text: "T1_ORIG" }],
          isError: false,
        }),
      },
      { surfaceOp: "append" },
    );
    const t1Seq = Number(t1.seq);
    const pruneEv = session.append("compaction/prune", {
      shadowedRange: { start: SessionSeq(t1Seq), end: SessionSeq(t1Seq) },
      shadowedSeqs: [SessionSeq(t1Seq)],
      shadowedTokenCount: 10,
    });
    session.append(
      "tool/result",
      {
        turn: 1,
        step: 1,
        message: { ...t1.data.message, content: [{ type: "text", text: "[pruned T1]" }] },
      },
      {
        surfaceOp: { op: "replace", startSeq: SessionSeq(t1Seq), endSeq: SessionSeq(t1Seq) },
        sourceEventSeqs: [SessionSeq(t1Seq)],
      },
    );
    const summaryEv = session.append("compaction/summary", {
      compactionId: CompactionId("cmp-trunc-1"),
      provider: "magpie-lan",
      model: "zcode/GLM-5.4",
      shadowedRange: { start: SessionSeq(2), end: SessionSeq(Number(pruneEv.seq) + 1) },
      shadowedSeqs: [SessionSeq(2), SessionSeq(3), SessionSeq(Number(pruneEv.seq) + 1)],
      shadowedTokenCount: 100,
      summary: [{ type: "text", text: "<compacted-summary>CKPT</compacted-summary>" }],
    });
    session.append(
      "user/message",
      createUserMessage({
        content: [{ type: "text", text: "<compacted-summary>CKPT</compacted-summary>" }],
        source: { kind: "compact-checkpoint", compactionId: CompactionId("cmp-trunc-1") },
      }),
      {
        surfaceOp: {
          op: "replace",
          startSeq: SessionSeq(2),
          endSeq: SessionSeq(Number(pruneEv.seq) + 1),
        },
        sourceEventSeqs: [SessionSeq(2), SessionSeq(3), SessionSeq(Number(pruneEv.seq) + 1)],
      },
    );

    const allEvents = session.snapshotEvents() as unknown as readonly import("onto-compact").DshEvent[];
    const fallback = [createSystemMessage("FALLBACK")];

    // Cut directly on compaction/prune (before its replacement tool/result stub at pruneEv.seq + 1)
    const atPrune = buildWarmPrefixMessages(session, allEvents, Number(pruneEv.seq), fallback);
    const atPruneTexts = atPrune.map((m) =>
      m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
    );
    expect(atPruneTexts).toEqual(["SYS", "U1", "A1", "T1_ORIG"]);

    // Cut directly on compaction/summary (before its checkpoint user/message at summaryEv.seq + 1)
    const atSummary = buildWarmPrefixMessages(session, allEvents, Number(summaryEv.seq), fallback);
    const atSummaryTexts = atSummary.map((m) =>
      m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
    );
    expect(atSummaryTexts).toEqual(["SYS", "U1", "A1", "[pruned T1]"]);
  });
});
