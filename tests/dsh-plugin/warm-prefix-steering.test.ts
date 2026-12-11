/**
 * DSH plugin tests for `design/19` verbatim warm-prefix KV-cache reuse (`llm-adapter.ts`)
 * and `design/18` + `design/19` receipt propagation through `OntoCompactEngine.summarize()`.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Context } from "@deepseek-ai/cordis";
import { createAssistantMessage, createSystemMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import type { GenerateOptions, Message, StreamChunk, ToolSchema } from "@deepseek-ai/dsh-llm";
import { Session, SessionId } from "@deepseek-ai/dsh-session";
import { TokenMeter } from "@deepseek-ai/dsh-token-meter";
import { describe, expect, it } from "vitest";

import { OntoCompactEngine } from "../../packages/dsh-plugin/src/index.js";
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
    const session = Session.create(SessionId(id));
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
        workingFactsRetired: 0,
        workingFactsLintDropped: 14,
        userScopeDowngrades: 2,
        userSpecConflictsDropped: 1,
        workingFactsBeliefRevisionCalls: 1,
        workingFactsBeliefArchived: 3,
        workingFactsLintDrops: drops,
      },
    });
    expect(receipt.probeActivity?.userScopeDowngrades).toBe(2);
    expect(receipt.probeActivity?.userSpecConflictsDropped).toBe(1);
    expect(receipt.probeActivity?.workingFactsBeliefRevisionCalls).toBe(1);
    expect(receipt.probeActivity?.workingFactsBeliefArchived).toBe(3);
    expect(receipt.probeActivity?.workingFactsLintDrops).toHaveLength(10);
    expect(receipt.probeActivity?.workingFactsLintDrops?.[0]).toEqual(drops[0]);
    expect(receipt.probeActivity?.workingFactsLintDrops?.[9]).toEqual(drops[9]);
  });
});
