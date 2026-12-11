/**
 * P-dsh-12 extension — live-hook regression for the `Hot-cache prefix violated` false positive.
 *
 * DSH's tool-result pruner replaces an earlier `tool/result` with a `tool/result` stub whose
 * `surfaceOp` is an object-form `replace` and whose `sourceEventSeqs` cite the original. The hook
 * projects that surface with `applyPrunesToLiveSurface: true`, so the stub is legitimately marked
 * `pruned: true` and is replayed verbatim by `warmPrefix` on `steering-t2`. `buildHotPrefixRequest`
 * must not reject it; it must reject only a `pruned` node without a DSH replacement record.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Context } from "@deepseek-ai/cordis";
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from "@deepseek-ai/dsh-llm";
import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import { Session, SessionId, SessionSeq } from "@deepseek-ai/dsh-session";
import { TokenMeter } from "@deepseek-ai/dsh-token-meter";
import { describe, expect, it } from "vitest";

import { OntoCompactEngine } from "../../packages/dsh-plugin/src/index.js";
import type { PluginReceipt } from "../../packages/dsh-plugin/src/receipt.js";

function streamFromText(text: string): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "text-delta", index: 0, text };
      yield {
        type: "usage",
        usage: { inputTokens: 1_200, outputTokens: 80, totalTokens: 1_280, cacheReadTokens: 1_100 },
      };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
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
          JSON.stringify({ budgetProfile: "fact-heavy", nextMilestone: "Verify /app/render.ppm" }),
        );
      }
      if (text.includes("Generate a compact JSON compaction ontology")) {
        return streamFromText(
          JSON.stringify({
            episodes: [{ id: "ep-render", title: "Path Tracing", inclusionCriteria: "Render", status: "open" }],
            priorEpisodeUpdates: [],
            instinctGuidance: "Preserve /app/orig constants.",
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
                subject: "/app/orig:sphere_center",
                kind: "value",
                claim: "sphere_center=(0,-0.5,-5)",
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
                id: "INST-SPHERE",
                category: "technical_constraint",
                scope: "session",
                trigger: "Re-deriving sphere center",
                reflex: "Use the evidenced 0x4012a0 constants",
                why: "Inspected /app/orig",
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

function buildSessionWithPruneStub(id: string): { session: Session; assistantSeq: number } {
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
        { type: "text", text: `Build /app/render.ppm against /app/orig. ${"details ".repeat(160)}` },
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
          { type: "text", text: `Inspected /app/orig at 0x4012a0. ${"analysis ".repeat(160)}` },
          { type: "tool-call", id: ToolCallId("c1"), name: "bash", arguments: '{"command":"cat /app/orig"}' },
        ],
        source: { provider: "magpie-lan", model: "zcode/GLM-5.4" },
      }),
      stream: [],
    },
    { surfaceOp: "append" },
  );
  const toolResultEvent = session.append(
    "tool/result",
    {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId("c1"),
        content: [{ type: "text", text: "0x4012a0: mov eax, 1" }],
        isError: false,
      }),
    },
    { surfaceOp: "append" },
  );
  const originalToolMessage = toolResultEvent.data.message;
  session.append("step/end", { turn: 1, step: 1 });
  session.append("turn/end", { turn: 1, reason: { kind: "completed" } });

  const toolResultSeq = Number(toolResultEvent.seq);
  // DSH's tool-result pruner: a `compaction/prune` record immediately followed by the
  // replacement `tool/result` stub that shadows the original.
  session.append("compaction/prune", {
    shadowedRange: { start: SessionSeq(toolResultSeq), end: SessionSeq(toolResultSeq) },
    shadowedSeqs: [SessionSeq(toolResultSeq)],
    shadowedTokenCount: 12,
  });
  session.append(
    "tool/result",
    {
      turn: 1,
      step: 1,
      // A tool-result rewrite may change only the content: reuse the original message identity.
      message: { ...originalToolMessage, content: [{ type: "text", text: "[pruned tool output]" }] },
    },
    {
      surfaceOp: { op: "replace", startSeq: SessionSeq(toolResultSeq), endSeq: SessionSeq(toolResultSeq) },
      sourceEventSeqs: [SessionSeq(toolResultSeq)],
    },
  );

  session.append("turn/start", { turn: 2 });
  session.append(
    "user/message",
    createUserMessage({
      content: [{ type: "text", text: `Continue validating /app/render.ppm. ${"checks ".repeat(160)}` }],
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
        content: [{ type: "text", text: `Proceeding to byte comparison. ${"progress ".repeat(160)}` }],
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

function makeContext(llm: ReturnType<typeof makeStreamResponder>): Context {
  const ctx = new Context();
  new TokenMeter(ctx);
  ctx.provide("llm", llm);
  ctx.provide("sessions", { async flush() { return true; } });
  // 0.2.3-alpha.2's BasicCompactionEngine registers an answered-route projection at
  // construction. The live host provides this service; the detached test context supplies a
  // minimal stand-in (the plugin's summarize() never reads it).
  (ctx as unknown as { provide: (name: string, value: unknown) => void }).provide("sessionProjections", {
    register: () => Promise.resolve({ stateOf: () => undefined }),
  });
  return ctx;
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

describe("dsh-plugin warm steering over a DSH prune-replacement stub", () => {
  it("replays the prune stub verbatim on steering-t2 without a HotPrefixIntegrityError", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "onto-dsh-prune-stub-"));
    const calls: GenerateOptions[] = [];
    const { session, assistantSeq } = buildSessionWithPruneStub("sess-dsh-prune-stub");
    const ctx = makeContext(makeStreamResponder(calls, assistantSeq));

    const engine = new OntoCompactEngine(ctx, {
      diagnosticsDir: dir,
      jev: { mode: "heuristic", apiKeyEnv: "TYPESAFE_API_KEY" },
      workingFacts: true,
    });

    const res = await engine.compactNow(makeAgent(session), new AbortController().signal);
    expect(res).not.toBeNull();

    const steerCall = calls.find((c) => c.maxTokens === 4_096);
    expect(steerCall).toBeDefined();
    const stubMessage = steerCall!.messages.find((m) => {
      if (m.role !== "tool") return false;
      const first = m.content[0];
      return first?.type === "text" && first.text === "[pruned tool output]";
    });
    expect(stubMessage).toBeDefined();

    const receiptLine = readFileSync(path.join(dir, "onto-compact-receipts.jsonl"), "utf8").trim();
    const receipt = JSON.parse(receiptLine) as PluginReceipt;
    expect(receipt.steering?.status).toBe("applied");
  });
});
