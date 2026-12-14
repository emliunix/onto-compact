/**
 * P-dsh-01, P-dsh-03, P-dsh-04, P-dsh-05, P-dsh-06, P-dsh-09, P-dsh-13.
 *
 * Detached DSH Session + cordis Context. The authoring transport is a scripted
 * `ctx.llm.stream()` and JEV is the deterministic heuristic. No model spend, no network.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Context } from "@deepseek-ai/cordis";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { createAssistantMessage, createSystemMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import type { Message } from "@deepseek-ai/dsh-llm";
import { SessionSeq, adoptSessionEvent } from "@deepseek-ai/dsh-session";
import { pluginRecordOf } from "@deepseek-ai/dsh-session-store";
import type { Session } from "@deepseek-ai/dsh-session-store";
import { detachedSession, provideAnsweredRouteProjection } from "./detached-session.js";
import { TokenMeter } from "@deepseek-ai/dsh-token-meter";
import { describe, expect, it } from "vitest";

import { OntoCompactEngine } from "../../packages/dsh-plugin/src/index.js";
import type { HookResult } from "../../packages/dsh-plugin/src/index.js";
import {
  parseOnto,
  scanCheckpointInvariants,
  invariantsClean,
  structuralInvariantsClean,
} from "../../packages/dsh-plugin/src/invariants.js";
import type { InvariantScan } from "../../packages/dsh-plugin/src/invariants.js";
import { buildPluginReceipt } from "../../packages/dsh-plugin/src/receipt.js";
import type { PluginReceipt } from "../../packages/dsh-plugin/src/receipt.js";
import { assertShrinkInvariant, estimateTextTokens, loadDshSessionFile, parseCheckpoint, projectLiveSurface } from "../../src/index.js";
import type { DshEvent } from "../../src/types.js";

const SESSION_ROUTE = { provider: "magpie-lan", model: "zcode/GLM-5.3-Flash" };
const HIGH_INTEL_ROUTE = { provider: "magpie-lan", model: "zcode/GLM-5.4" };
const FROZEN_LOG =
  "worklog/evidence/ac193334/session.v4.jsonl.zstd";

function receiptForInvariantScan(scan: InvariantScan): PluginReceipt {
  const emptyPred = {
    count: 0,
    quantiles: { p10: 0, p50: 0, p90: 0 },
    bands: { lt_0_35: 0, b_0_35_0_70: 0, b_0_70_0_85: 0, gte_0_85: 0 },
  };
  return buildPluginReceipt({
    compactionId: "cmp-inv-diagnostics",
    sessionId: "sess-inv-diagnostics",
    outcome: "committed",
    alignedSeqRange: { start: 1, end: 2 },
    shadowedSeqCount: 2,
    cards: 1,
    jev: {
      path: "heuristic",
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
        batchCount: 0,
        stage1ACalls: 0,
        stage1BCalls: 0,
        supersessionCalls: 0,
        peakStateTokenBudgetUtilization: 0,
        retries: 0,
        timeouts: 0,
        usedFallback: false,
      },
    },
    sessionRoute: SESSION_ROUTE,
    categoryRoutes: { T2: SESSION_ROUTE, T3: SESSION_ROUTE, T4: SESSION_ROUTE },
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reportedCalls: 0, calls: 0 },
    usageByCategory: {},
    usageByModel: [],
    estimates: { checkpointTokens: 1, shadowedRouteTokens: 2, framedSummaryTokens: 1, truncationRiskCount: 0 },
    categoryFlags: {},
    invariants: scan.counts,
    invariantDiagnostics: scan.diagnostics,
    durationMs: 1,
    now: () => 0,
  });
}

interface StreamOptions {
  provider?: string;
  model?: string;
  messages?: ReadonlyArray<{ content?: ReadonlyArray<{ type?: string; text?: string } | string> }>;
  signal?: AbortSignal;
}

function scriptedText(options: StreamOptions): string {
  const messages = options.messages ?? [];
  const last = messages[messages.length - 1];
  const text = (last?.content ?? [])
    .map((block) => (typeof block === "string" ? block : block.text ?? ""))
    .join("\n");
  if (text.includes("Generate a compact JSON compaction ontology")) {
    return JSON.stringify({
      episodes: [
        {
          id: "ep-probe",
          title: "Probe task",
          inclusionCriteria: "Messages in the span.",
          status: "open",
        },
      ],
      priorEpisodeUpdates: [],
      instinctGuidance: "Keep /opt/probe/work in the reflex.",
    });
  }
  if (text.includes("Summarize episode")) {
    return JSON.stringify({
      title: "Probe task",
      status: "open",
      summary: "Probe carries this span under /opt/probe/work.",
      anchors: ["/opt/probe/work", "scope:everywhere", "task: probe", "#probe:1"],
    });
  }
  if (text.includes("Distill reusable")) {
    const seqMatch = text.match(/seq=(\d+)/);
    const seq = seqMatch ? Number(seqMatch[1]) : 2;
    return JSON.stringify({
      instincts: [
        {
          id: "INST-01",
          category: "repo_harness_trap",
          scope: "repo/env",
          trigger: "Editing the probe tree",
          reflex: "Read /opt/probe/work before editing",
          why: "the tree is the only copy",
          anchorSeq: seq,
        },
      ],
    });
  }
  if (text.includes("Partition these operational instincts")) {
    return JSON.stringify({ groups: [] });
  }
  return JSON.stringify({ instincts: [], crossEpisodeDependencies: [], activeNextSteps: [] });
}

function scriptedLlm(options?: { abortOnCall?: AbortController; responder?: (req: StreamOptions) => string; delayMs?: number }) {
  const prompts: string[] = [];
  const calls: Array<{ provider?: string; model?: string; prompt: string }> = [];
  let inFlight = 0;
  let peakInFlight = 0;
  return {
    prompts,
    calls,
    peakInFlight: () => peakInFlight,
    llm: {
      async *stream(request: StreamOptions) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          const messages = request.messages ?? [];
          const last = messages[messages.length - 1];
          const text = (last?.content ?? [])
            .map((block) => (typeof block === "string" ? block : block.text ?? ""))
            .join("\n");
          prompts.push(text);
          calls.push({
            ...(request.provider !== undefined ? { provider: request.provider } : {}),
            ...(request.model !== undefined ? { model: request.model } : {}),
            prompt: text,
          });
          if (options?.delayMs) {
            await new Promise((r) => setTimeout(r, options.delayMs));
          }
          if (options?.abortOnCall) {
            options.abortOnCall.abort(new Error("stop authoring"));
          }
          if (request.signal?.aborted) {
            yield {
              type: "finish" as const,
              reason: {
                kind: "aborted" as const,
                failure: { message: "stop authoring", code: "ABORTED" },
              },
            };
            return;
          }
          yield { type: "text-delta" as const, index: 0, text: (options?.responder ?? scriptedText)(request) };
          yield {
            type: "usage" as const,
            usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
          };
          yield { type: "finish" as const, reason: { kind: "stop" as const } };
        } finally {
          inFlight -= 1;
        }
      },
      async resolveModelInfo() {
        return { context: { contextWindow: 4_000 }, defaultMaxTokens: 65_536 };
      },
    },
  };
}

function harness(dir: string, llm: ReturnType<typeof scriptedLlm>["llm"], config: Record<string, unknown> = {}) {
  const ctx = new Context();
  new TokenMeter(ctx);
  provideAnsweredRouteProjection(ctx);
  ctx.provide("llm", llm);
  ctx.provide("sessions", { async flush() { return true; } });
  const engine = new OntoCompactEngine(ctx, {
    diagnosticsDir: dir,
    jev: { mode: "heuristic", apiKeyEnv: "TYPESAFE_API_KEY" },
    ...config,
  });
  return { ctx, engine };
}

function agentFor(session: Session): Parameters<OntoCompactEngine["compactRegion"]>[2] {
  return {
    session,
    options: { provider: "magpie-lan" as const, model: "zcode/GLM-5.3-Flash" as const },
    runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return task(new AbortController().signal);
    },
  } as unknown as Parameters<OntoCompactEngine["compactRegion"]>[2];
}

function seedSynthetic(id: string): Session {
  const session = detachedSession(id);
  session.append("turn/start", { turn: 1 });
  session.append(
    "system/message",
    { turn: 1, step: 1, message: createSystemMessage("You are a probe.") },
    { surfaceOp: "append" },
  );
  const body = "alpha beta gamma delta epsilon ".repeat(40);
  for (let i = 0; i < 3; i += 1) {
    session.append(
      "user/message",
      createUserMessage({
        content: [{ type: "text", text: `${body} message ${i} under /opt/probe/work` }],
        source: { kind: "user" },
      }),
      { surfaceOp: "append" },
    );
  }
  session.append("step/start", { turn: 1, step: 1 });
  session.append(
    "assistant/message",
    {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: "text", text: "Carrying the probe notes for /opt/probe/work." }],
        source: { provider: "magpie-lan", model: "zcode/GLM-5.3-Flash" },
      }),
      stream: [],
    },
    { surfaceOp: "append" },
  );
  return session;
}

function manifestRecords(session: Session) {
  return session.snapshotEvents().flatMap((event) => {
    const record = pluginRecordOf(event);
    return record?.type === "plugin:onto-compact/manifest" ? [record] : [];
  });
}

function receiptLines(dir: string): string[] {
  const file = path.join(dir, "onto-compact-receipts.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0);
}

async function summarizeOf(
  engine: OntoCompactEngine,
  input: { messages: Message[] },
  session: Session,
  signal?: AbortSignal,
): Promise<HookResult> {
  const summarize = (engine as unknown as {
    summarize: (input: { messages: Message[] }, agent: ReturnType<typeof agentFor>, signal?: AbortSignal) => Promise<HookResult>;
  }).summarize.bind(engine);
  return summarize(input, agentFor(session), signal);
}

describe("P-dsh-01 / P-dsh-09 engine seam", () => {
  it("overrides exactly the four members and each wrapper returns super()'s value", async () => {
    const baseNames = new Set(Object.getOwnPropertyNames(BasicCompactionEngine.prototype));
    const own = Object.getOwnPropertyNames(OntoCompactEngine.prototype).filter((name) => name !== "constructor");
    expect(own.filter((name) => baseNames.has(name)).sort()).toEqual([
      "compactIfNeeded",
      "compactNow",
      "compactRegion",
      "summarize",
    ]);
    expect(own.filter((name) => !baseNames.has(name))).toEqual([]);

    const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-seam-"));
    const { engine } = harness(dir, scriptedLlm().llm);
    const session = detachedSession("seam-null");
    session.append(
      "system/message",
      { turn: 1, step: 1, message: createSystemMessage("system only") },
      { surfaceOp: "append" },
    );
    const agent = agentFor(session);

    const originalIf = BasicCompactionEngine.prototype.compactIfNeeded;
    const originalNow = BasicCompactionEngine.prototype.compactNow;
    let seenIf: unknown = Symbol("unset");
    let seenNow: unknown = Symbol("unset");
    BasicCompactionEngine.prototype.compactIfNeeded = async function (this: BasicCompactionEngine, ...args) {
      const result = await originalIf.apply(this, args);
      seenIf = result;
      return result;
    };
    BasicCompactionEngine.prototype.compactNow = async function (this: BasicCompactionEngine, ...args) {
      const result = await originalNow.apply(this, args);
      seenNow = result;
      return result;
    };
    try {
      const ifResult = await engine.compactIfNeeded(agent, "pressure", new AbortController().signal);
      expect(ifResult).toBeNull();
      expect(ifResult).toBe(seenIf);
      const nowResult = await engine.compactNow(agent, new AbortController().signal);
      expect(nowResult).toBeNull();
      expect(nowResult).toBe(seenNow);
      expect(manifestRecords(session)).toHaveLength(0);
    } finally {
      BasicCompactionEngine.prototype.compactIfNeeded = originalIf;
      BasicCompactionEngine.prototype.compactNow = originalNow;
    }
  });

  it("one auto engine registers the base listener set once and no listener of its own", () => {
    const names = (ctx: Context): string[] => {
      const hooks = (ctx.events as unknown as { _hooks?: Record<string, unknown[]> })._hooks ?? {};
      return Object.entries(hooks)
        .filter(([name, list]) => (name.startsWith("agent/") || name.startsWith("session/")) && Array.isArray(list))
        .map(([name, list]) => {
          expect(list).toHaveLength(1);
          return name;
        })
        .sort();
    };
    const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-listen-"));
    const baseCtx = new Context();
    provideAnsweredRouteProjection(baseCtx);
    new BasicCompactionEngine(baseCtx, { auto: true });
    const pluginCtx = new Context();
    provideAnsweredRouteProjection(pluginCtx);
    new OntoCompactEngine(pluginCtx, { auto: true, diagnosticsDir: dir });
    expect(names(pluginCtx)).toEqual(names(baseCtx));
    expect(names(pluginCtx)).toEqual([
      "agent/pre-step",
      "agent/request-error",
      "agent/status",
      "session/event",
    ]);
  });
});

describe("P-dsh-03 / P-dsh-04 / P-dsh-05 hook output and the manifest record", () => {
  it("compactRegion commits one ignorable manifest and the hook result is a safe summary", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-region-"));
    const script = scriptedLlm();
    const { engine } = harness(dir, script.llm, { maxContentTokens: 6000 });
    const session = seedSynthetic("region-1");
    const agent = agentFor(session);
    const nodes = session.surface.nodes;
    const original = BasicCompactionEngine.prototype.compactRegion;
    let seen: unknown = Symbol("unset");
    BasicCompactionEngine.prototype.compactRegion = async function (this: BasicCompactionEngine, ...args) {
      const result = await original.apply(this, args);
      seen = result;
      return result;
    };
    try {
      const result = await engine.compactRegion(nodes[1]!, nodes[nodes.length - 1]!, agent);
      expect(result).toBe(seen);
      expect(result.compactionId).toBeTruthy();
      const records = manifestRecords(session);
      expect(records).toHaveLength(1);
      expect(String(records[0]!.data && (records[0]!.data as { schemaVersion?: number }).schemaVersion)).toBe("2");
      const recordEvent = session.snapshotEvents().find((event) => (event.type as string) === "plugin:onto-compact/manifest");
      expect((recordEvent as { surfaceOp?: unknown } | undefined)?.surfaceOp).toBeUndefined();
      expect(session.surface.nodes.map(Number)).not.toContain(Number(records[0]!.seq));

      const text = result.summary.map((block) => ("text" in block ? block.text : "")).join("\n");
      const parsed = parseCheckpoint(text, { manifest: records[0]!.data });
      expect(parsed.manifestSource).toBe("journal");
      expect(parsed.isLegacyFallback).toBe(false);
      expect(parsed.manifestCorrupt).toBeFalsy();
      const scan = scanCheckpointInvariants(text);
      expect(invariantsClean(scan), JSON.stringify(scan.diagnostics)).toBe(true);
      assertShrinkInvariant(estimateTextTokens(text), result.shadowedTokenCount);

      const lines = receiptLines(dir);
      expect(lines).toHaveLength(1);
      const receipt = JSON.parse(lines[0]!) as { compactionId: string; estimates: { estimated: boolean }; jev: { path: string } };
      expect(receipt.compactionId).toBe(String(result.compactionId));
      expect(receipt.estimates.estimated).toBe(true);
      expect(receipt.jev.path).toBe("heuristic");

      // The next compaction's authoring prompt names the prior episode, which the span
      // only has because projectLiveSurface lifted this record.
      session.append("step/end", { turn: 1, step: 1 });
      session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
      session.append("turn/start", { turn: 2 });
      session.append(
        "user/message",
        createUserMessage({
          content: [{ type: "text", text: `${"zeta ".repeat(80)} follow-up under /opt/probe/work` }],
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
            content: [{ type: "text", text: "Follow-up note for /opt/probe/work." }],
            source: { provider: "magpie-lan", model: "zcode/GLM-5.3-Flash" },
          }),
          stream: [],
        },
        { surfaceOp: "append" },
      );
      session.append("step/end", { turn: 2, step: 1 });
      session.append("turn/end", { turn: 2, reason: { kind: "completed" } });
      // Add a trailing turn 3 user message so compactNow's retained-tail boundary compacts
      // turn 2's step card (`cards.length === 1`) instead of a 0-card span.
      session.append("turn/start", { turn: 3 });
      session.append(
        "user/message",
        createUserMessage({
          content: [{ type: "text", text: "Continue checking /opt/probe/work." }],
          source: { kind: "user" },
        }),
        { surfaceOp: "append" },
      );
      session.append("turn/end", { turn: 3, reason: { kind: "completed" } });
      const live = projectLiveSurface(session.snapshotEvents() as unknown as readonly DshEvent[], session.seq, {
        applyPrunes: true,
      });
      expect(live.priorCheckpointManifest).toEqual(records[0]!.data);
      const before = script.prompts.length;
      const again = await engine.compactNow(agent, new AbortController().signal);
      expect(again).not.toBeNull();
      expect(script.prompts.slice(before).some((prompt) => prompt.includes("ep-probe"))).toBe(true);
      expect(manifestRecords(session)).toHaveLength(2);
      const ids = manifestRecords(session).map((record) => JSON.stringify(record.data).slice(0, 40));
      expect(new Set(manifestRecords(session).map((record) => Number(record.seq))).size).toBe(2);
      expect(ids).toHaveLength(2);
    } finally {
      BasicCompactionEngine.prototype.compactRegion = original;
    }
  });

  it("summarize() returns safe text, the author route, the authoring cap, and summed usage", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-sum-"));
    const { engine } = harness(dir, scriptedLlm().llm, { maxContentTokens: 800 });
    const session = seedSynthetic("sum-1");
    const nodes = session.surface.nodes;
    const messages: Message[] = [];
    const head = session.eventAt(nodes[0]!);
    const system = session.deriveEventMessage(head!);
    if (system) messages.push(system);
    for (const seq of nodes.slice(1)) {
      const derived = session.deriveEventMessage(session.eventAt(seq)!);
      if (derived) messages.push(derived);
    }
    const result = await summarizeOf(engine, { messages }, session);
    expect(result.llmStreamCall).toBeUndefined();
    expect(result.provider).toBe(SESSION_ROUTE.provider);
    expect(result.model).toBe(SESSION_ROUTE.model);
    expect(result.maxTokens).toBe(65_536);
    expect(result.summary.every((block) => block.type === "text")).toBe(true);
    expect(result.usage?.inputTokens).toBeGreaterThan(0);
    expect(result.usage!.inputTokens % 11).toBe(0);
    expect(result.usage!.outputTokens % 7).toBe(0);
    const text = result.summary.map((block) => (block.type === "text" ? block.text : "")).join("\n");
    expect(text).toContain("<compacted-summary>");
    expect(text).toContain("ep-probe");
    const scan = scanCheckpointInvariants(text);
    expect(invariantsClean(scan), JSON.stringify(scan.diagnostics)).toBe(true);
    expect(manifestRecords(session)).toHaveLength(0);
    expect(receiptLines(dir)).toHaveLength(0);
  });

  it.skipIf(!existsSync(FROZEN_LOG))(
    "a scripted summarize() of frozen session ac193334 passes round-trip, shrink, and the INV scan",
    async () => {
      const parsedLog = loadDshSessionFile(FROZEN_LOG);
      const summary = parsedLog.events.find((event) => event.type === "compaction/summary");
      const recorded = summary?.data?.["shadowedSeqs"] as number[];
      const upTo = 4546;
      const seed = parsedLog.events
        .filter((event) => event.seq <= upTo)
        .map((event) => adoptSessionEvent(event as unknown as Parameters<typeof adoptSessionEvent>[0]));
      const session = detachedSession(parsedLog.header.id, seed, {
        createdAt: parsedLog.header.createdAt,
        ...(parsedLog.header.cwd ? { cwd: parsedLog.header.cwd } : {}),
        isSeeded: false,
      });
      const shadowed = session.surface.nodes.slice(1, 1 + recorded.length);
      expect(shadowed.map(Number)).toEqual(recorded);
      const head = session.eventAt(session.surface.nodes[0]!);
      const system = session.deriveEventMessage(head!);
      const region = shadowed
        .map((seq) => session.deriveEventMessage(session.eventAt(SessionSeq(Number(seq)))!))
        .filter((message): message is Message => message !== null);
      const messages = system ? [system, ...region] : region;
      const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-frozen-"));
      const { engine } = harness(dir, scriptedLlm().llm);
      const result = await summarizeOf(engine, { messages }, session);
      const text = result.summary.map((block) => (block.type === "text" ? block.text : "")).join("\n");
      expect(text).toContain("<compacted-summary>");
      expect(text).toContain("ep-probe");
      const scan = scanCheckpointInvariants(text);
      expect(invariantsClean(scan), JSON.stringify(scan.diagnostics)).toBe(true);
      const meterCtx = new Context();
      const meter = new TokenMeter(meterCtx);
      const measurement = meter.measure(session);
      const selected = measurement.nodes.filter((node) => recorded.includes(Number(node.seq)));
      const shadowedTokens = selected.reduce((total, node) => total + node.tokens, 0);
      assertShrinkInvariant(estimateTextTokens(text), shadowedTokens);
      const expectedProvider = session.requestHeader()?.config.provider ?? SESSION_ROUTE.provider;
      expect(result.provider).toBe(expectedProvider);
      expect(result.llmStreamCall).toBeUndefined();
    },
    60_000,
  );

  it("commits live checkpoints with soft INV-02/03/04 residuals recorded in receipt while neutralizing INV-01 digests", async () => {
    const sha64 = "c3c4f5a6b7d8e9f0123456789abcdef0123456789abcdef0123456789abcdef0";
    const session = detachedSession("soft-inv-1");
    session.append("turn/start", { turn: 1 });
    session.append(
      "system/message",
      { turn: 1, step: 1, message: createSystemMessage("You are a probe.") },
      { surfaceOp: "append" },
    );
    const pad = "alpha beta gamma delta epsilon ".repeat(40);
    session.append(
      "user/message",
      createUserMessage({
        content: [
          {
            type: "text",
            text: `${pad} RULE: NEVER overwrite recover.json during /app pilot steps; preserve sha256:${sha64}.`,
          },
        ],
        source: { kind: "user" },
      }),
      { surfaceOp: "append" },
    );
    session.append("step/start", { turn: 1, step: 1 });
    session.append(
      "assistant/message",
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: "text", text: `Inspected /app/trunc.db naked leaf b-tree page; sha256:${sha64}.` }],
          source: { provider: "magpie-lan", model: "zcode/GLM-5.3-Flash" },
        }),
        stream: [],
      },
      { surfaceOp: "append" },
    );
    session.append("step/end", { turn: 1, step: 1 });
    session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
    session.append("turn/start", { turn: 2 });
    session.append(
      "user/message",
      createUserMessage({
        content: [{ type: "text", text: `${pad} Continue verification notes under /app/notes.` }],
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
          content: [{ type: "text", text: "Continuing /app/notes verification." }],
          source: { provider: "magpie-lan", model: "zcode/GLM-5.3-Flash" },
        }),
        stream: [],
      },
      { surfaceOp: "append" },
    );

    const responder = (request: StreamOptions): string => {
      const last = request.messages?.[request.messages.length - 1];
      const text = (last?.content ?? [])
        .map((block) => (typeof block === "string" ? block : block.text ?? ""))
        .join("\n");
      if (text.includes("Generate a compact JSON compaction ontology")) {
        return JSON.stringify({
          episodes: [
            {
              id: "ep-triage",
              title: "Container triage",
              inclusionCriteria: "Turn 1 trunc.db inspection.",
              status: "closed",
            },
            {
              id: "ep-notes",
              title: "Verification notes",
              inclusionCriteria: "Turn 2 /app/notes verification.",
              status: "open",
            },
          ],
          priorEpisodeUpdates: [],
          instinctGuidance: "Preserve recovery files.",
        });
      }
      if (text.includes("Summarize episode")) {
        if (text.includes("ep-triage")) {
          return JSON.stringify({
            title: "Container triage",
            status: "closed",
            // Deliberately omits VERDICT_TOKEN_RE verbs -> soft INV-02=1.
            summary: "Inspected the naked leaf b-tree page and extracted 351 rows.",
            anchors: ["/app/trunc.db"],
          });
        }
        return JSON.stringify({
          title: "Verification notes",
          status: "open",
          summary: "Continuing verification notes under /app/notes.",
          anchors: ["/app/notes"],
        });
      }
      if (text.includes("Distill reusable")) {
        const seqMatch = text.match(/seq=(\d+)/);
        const seq = seqMatch ? Number(seqMatch[1]) : 2;
        return JSON.stringify({
          instincts: [
            {
              id: "INST-SOFT-01",
              category: "session_constraint",
              scope: "session",
              // Single-segment /app lacks two-slash SCOPE_RE -> soft INV-03=1;
              // verbose boilerplate exceeds concise core -> soft INV-04=1;
              // 64-hex sha256 must be shortened by serializeCheckpoint -> hard INV-01=0.
              trigger: "running /app pilot steps",
              reflex: `Keep recover.json sha256:${sha64} intact`,
              why: "the baseline file must stay byte-identical across resume steps in the pilot harness",
              appliesWhile: "the resume workload is executing inside the pilot container session",
              recheckWhen: "the pilot session finishes and verifier runs",
              anchorSeq: seq,
            },
          ],
        });
      }
      if (text.includes("Partition these operational instincts")) {
        return JSON.stringify({ groups: [] });
      }
      return JSON.stringify({ instincts: [], crossEpisodeDependencies: [], activeNextSteps: [] });
    };

    const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-soft-inv-"));
    const { engine } = harness(dir, scriptedLlm({ responder }).llm);
    const nodes = session.surface.nodes;
    const result = await engine.compactRegion(nodes[1]!, nodes[nodes.length - 1]!, agentFor(session));
    expect(result.compactionId).toBeTruthy();

    const text = result.summary.map((block) => ("text" in block ? block.text : "")).join("\n");
    expect(text).not.toContain(sha64);
    expect(text).toContain("c3c4f5a6b7d8");

    const records = manifestRecords(session);
    expect(records).toHaveLength(1);
    const lines = receiptLines(dir);
    expect(lines).toHaveLength(1);
    const receipt = JSON.parse(lines[0]!) as PluginReceipt;
    expect(receipt.schemaVersion).toBe(2);
    expect(receipt.invariants["INV-01"]).toBe(0);
    expect(receipt.invariants["INV-05"]).toBe(0);
    expect(receipt.invariants["INV-06"]).toBe(0);
    expect(receipt.invariants["INV-02"]).toBe(1);
    expect(receipt.invariants["INV-03"]).toBe(1);
    expect(receipt.invariants["INV-04"]).toBe(1);
    const scan = scanCheckpointInvariants(text);
    for (const id of ["INV-02", "INV-03", "INV-04"] as const) {
      expect(receipt.invariantDiagnostics?.[id]).toEqual(scan.diagnostics[id]?.slice(0, 10));
      expect(receipt.invariantDiagnostics?.[id]).toHaveLength(receipt.invariants[id]);
    }
  });

  it("structuralInvariantsClean fails closed on INV-01, INV-05, and INV-06", () => {
    const sha64 = "c3c4f5a6b7d8e9f0123456789abcdef0123456789abcdef0123456789abcdef0";
    const inv01 = scanCheckpointInvariants(
      `<compacted-summary>\n## Active Instincts & Constraints\n- INST-1 [session; seq 1]: When editing /app/a -> Keep sha256:${sha64}\n## Episodes & Active State\n- (no episodes)\n</compacted-summary>`,
    );
    expect(inv01.counts["INV-01"]).toBe(1);
    expect(structuralInvariantsClean(inv01)).toBe(false);

    const inv05 = scanCheckpointInvariants(
      `<compacted-summary>\n## Active Instincts & Constraints\n- (none)\n## Episodes & Active State\n- (no episodes)\n\`\`\`json onto-compact-manifest\n{"schemaVersion":2}\n\`\`\`\n</compacted-summary>`,
    );
    expect(inv05.counts["INV-05"]).toBe(1);
    expect(structuralInvariantsClean(inv05)).toBe(false);

    const inv06 = scanCheckpointInvariants(
      `<compacted-summary>\n## Active Instincts & Constraints\n- INST-1 [session; seq 1]: When editing /app/a -> truncated core...\n## Episodes & Active State\n- (no episodes)\n</compacted-summary>`,
    );
    expect(inv06.counts["INV-06"]).toBe(1);
    expect(structuralInvariantsClean(inv06)).toBe(false);
  });
});

describe("P-dsh-13 receipt invariant diagnostics", () => {
  it("keeps counts uncapped while retaining only the first ten scanner strings in scan order", () => {
    const instincts = Array.from(
      { length: 12 },
      (_, index) => `- INST-CAP-${index} [user; seq ${index + 1}]: When pilot -> keep rule ${index + 1}`,
    );
    const scan = scanCheckpointInvariants([
      "<compacted-summary>",
      "## Active Instincts & Constraints",
      ...instincts,
      "## Episodes & Active State",
      "- (no episodes)",
      "</compacted-summary>",
    ].join("\n"));
    expect(scan.counts["INV-03"]).toBe(12);
    expect(scan.diagnostics["INV-03"]).toHaveLength(12);

    const receipt = receiptForInvariantScan(scan);
    expect(receipt.schemaVersion).toBe(2);
    expect(receipt.invariants["INV-03"]).toBe(12);
    expect(receipt.invariantDiagnostics?.["INV-03"]).toEqual(scan.diagnostics["INV-03"]!.slice(0, 10));
    expect(receipt.invariantDiagnostics?.["INV-03"]).toHaveLength(10);
    expect(receipt.invariantDiagnostics?.["INV-03"]?.[0]).toBe(scan.diagnostics["INV-03"]![0]);
    expect(receipt.invariantDiagnostics?.["INV-03"]?.[9]).toBe(scan.diagnostics["INV-03"]![9]);
    expect(Object.keys(receipt.invariantDiagnostics ?? {})).toEqual(["INV-03"]);
  });

  it("omits the field for an all-zero scan", () => {
    const scan = scanCheckpointInvariants([
      "<compacted-summary>",
      "## Active Instincts & Constraints",
      "- INST-CLEAN [repo; seq 1]: When editing /app/a/b -> keep the rule",
      "## Episodes & Active State",
      "- (no episodes)",
      "</compacted-summary>",
    ].join("\n"));
    expect(invariantsClean(scan)).toBe(true);
    const receipt = receiptForInvariantScan(scan);
    expect(receipt.schemaVersion).toBe(2);
    expect("invariantDiagnostics" in receipt).toBe(false);
  });
});

describe("P-dsh-06 cancellation", () => {
  it("an aborted signal rejects summarize() and writes no manifest and no receipt", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-abort-"));
    const controller = new AbortController();
    const { engine } = harness(dir, scriptedLlm({ abortOnCall: controller }).llm);
    const session = seedSynthetic("abort-1");
    const nodes = session.surface.nodes;
    const before = session.seq;
    await expect(
      engine.compactRegion(nodes[1]!, nodes[nodes.length - 1]!, agentFor(session), controller.signal),
    ).rejects.toThrow(/stop authoring|aborted|ABORTED/i);
    expect(manifestRecords(session)).toHaveLength(0);
    expect(receiptLines(dir)).toHaveLength(0);
    expect(session.snapshotEvents().some((event) => (event.type as string) === "plugin:onto-compact/manifest")).toBe(false);
    expect(session.seq).toBeGreaterThan(before);
    expect(session.snapshotEvents().some((event) => event.type === "compaction/end")).toBe(true);
  });

  it("jev.mode typesafe fails closed on runtime JEV error without falling back to heuristic", async () => {
    const envVar = "ONTO_COMPACT_TEST_FAKE_JEV_KEY";
    process.env[envVar] = "fake-test-key";
    try {
      const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-jev-failclosed-"));
      const { engine } = harness(dir, scriptedLlm().llm, {
        jev: { mode: "typesafe", apiKeyEnv: envVar },
      });
      // Replace the resolved SDK backend with a failing stub so no network call is made.
      (engine as unknown as { judgeBackend: unknown }).judgeBackend = {
        id: "failing-jev-stub",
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
        async complete() {
          throw new Error("simulated JEV 503 outage");
        },
      };
      const session = seedSynthetic("jev-failclosed-1");
      const nodes = session.surface.nodes;
      await expect(
        engine.compactRegion(nodes[1]!, nodes[nodes.length - 1]!, agentFor(session)),
      ).rejects.toThrow(/simulated JEV 503 outage/);
      expect(manifestRecords(session)).toHaveLength(0);
      expect(receiptLines(dir)).toHaveLength(0);
    } finally {
      delete process.env[envVar];
    }
  });
});

describe("P-dsh-10 category routing, authorConcurrency, and v2 cost ledger", () => {
  it("defaults all LLM calls to the active session model when models is omitted and fails closed if no session route exists", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-default-route-"));
    const script = scriptedLlm({ delayMs: 5 });
    const { engine } = harness(dir, script.llm);
    const session = seedSynthetic("default-route-1");
    const nodes = session.surface.nodes;
    await engine.compactRegion(nodes[1]!, nodes[nodes.length - 1]!, agentFor(session));

    expect(script.calls.length).toBeGreaterThanOrEqual(2);
    expect(script.calls.every((c) => c.provider === SESSION_ROUTE.provider && c.model === SESSION_ROUTE.model)).toBe(true);
    expect(script.peakInFlight()).toBe(1);

    const lines = receiptLines(dir);
    expect(lines).toHaveLength(1);
    const receipt = JSON.parse(lines[0]!) as {
      schemaVersion: number;
      sessionRoute: { provider: string; model: string };
      categoryRoutes: Record<"T2" | "T3" | "T4", { provider: string; model: string }>;
      usageByCategory: Record<string, { provider: string; model: string; calls: number; inputTokens: number }>;
      usageByModel: Array<{ provider: string; model: string; calls: number; inputTokens: number }>;
    };
    expect(receipt.schemaVersion).toBe(2);
    expect(receipt.sessionRoute).toEqual(SESSION_ROUTE);
    expect(receipt.categoryRoutes).toEqual({
      T2: SESSION_ROUTE,
      T3: SESSION_ROUTE,
      T4: SESSION_ROUTE,
    });
    expect(receipt.usageByCategory["T3"]?.model).toBe(SESSION_ROUTE.model);
    expect(receipt.usageByCategory["T4"]?.model).toBe(SESSION_ROUTE.model);
    expect(receipt.usageByModel).toHaveLength(1);
    expect(receipt.usageByModel[0]?.model).toBe(SESSION_ROUTE.model);

    // Fail closed if neither requestHeader nor agent.options provides a session route
    const noRouteAgent = {
      session: seedSynthetic("no-route-1"),
      options: {},
      runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
        return task(new AbortController().signal);
      },
    } as unknown as Parameters<OntoCompactEngine["compactRegion"]>[2];
    const noRouteNodes = noRouteAgent.session.surface.nodes;
    await expect(
      engine.compactRegion(noRouteNodes[1]!, noRouteNodes[noRouteNodes.length - 1]!, noRouteAgent),
    ).rejects.toThrow(/no active session provider\/model/i);
  });

  it("opt-in models.reasoning routes T4 to high-intel while keeping T3 on session model and records T1 JEV usage in v2 receipt", async () => {
    const envVar = "ONTO_COMPACT_TEST_JEV_USAGE_KEY";
    process.env[envVar] = "fake-test-key";
    try {
      const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-hybrid-t4-"));
      const script = scriptedLlm({ delayMs: 5 });
      const { engine } = harness(dir, script.llm, {
        jev: { mode: "typesafe", apiKeyEnv: envVar },
        models: { reasoning: HIGH_INTEL_ROUTE },
        authorConcurrency: 1,
      });
      // Replace the resolved SDK backend with a stub that reports JudgeUsage
      (engine as unknown as { judgeBackend: unknown }).judgeBackend = {
        id: "stub-jev-usage",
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
        async complete(req: { questions: Array<{ id: string; kind: string; options?: Array<{ id: string }> }> }) {
          const answers = req.questions.map((q) => {
            if (q.kind === "rate") return { id: q.id, kind: "rate", value: "high", score: 0.9, confidence: 0.9 };
            if (q.kind === "choose") {
              return { id: q.id, kind: "choose", value: q.options?.[0]?.id ?? "ep-probe", confidence: 0.9, distribution: [0.9, 0.1] };
            }
            return { id: q.id, kind: "verify", value: "yes", probability: 0.9, confidence: 0.9 };
          });
          return {
            answers,
            model: "jev-1.13.0",
            usage: { inputTokens: 250, outputTokens: 20, totalTokens: 270 },
          };
        },
      };

      const session = seedSynthetic("hybrid-t4-1");
      const nodes = session.surface.nodes;
      await engine.compactRegion(nodes[1]!, nodes[nodes.length - 1]!, agentFor(session));

      expect(script.peakInFlight()).toBe(1);
      const t3Calls = script.calls.filter((c) => c.prompt.includes("Summarize episode"));
      const t4Calls = script.calls.filter(
        (c) =>
          c.prompt.includes("Generate a compact JSON compaction ontology") ||
          c.prompt.includes("Distill reusable"),
      );
      expect(t3Calls.length).toBeGreaterThanOrEqual(1);
      expect(t4Calls.length).toBeGreaterThanOrEqual(2);
      expect(t3Calls.every((c) => c.model === SESSION_ROUTE.model)).toBe(true);
      expect(t4Calls.every((c) => c.model === HIGH_INTEL_ROUTE.model)).toBe(true);

      const lines = receiptLines(dir);
      expect(lines).toHaveLength(1);
      const receipt = JSON.parse(lines[0]!) as {
        schemaVersion: number;
        sessionRoute: { provider: string; model: string };
        categoryRoutes: Record<"T2" | "T3" | "T4", { provider: string; model: string }>;
        jev: { path: string; usage?: { inputTokens: number; outputTokens: number; totalTokens: number; reportedCalls: number; model?: string } };
        usageByCategory: Record<string, { provider: string; model: string; inputTokens: number; outputTokens: number; calls: number }>;
        usageByModel: Array<{ provider: string; model: string; inputTokens: number; outputTokens: number; calls: number }>;
      };
      expect(receipt.schemaVersion).toBe(2);
      expect(receipt.sessionRoute).toEqual(SESSION_ROUTE);
      expect(receipt.categoryRoutes.T2).toEqual(SESSION_ROUTE);
      expect(receipt.categoryRoutes.T3).toEqual(SESSION_ROUTE);
      expect(receipt.categoryRoutes.T4).toEqual(HIGH_INTEL_ROUTE);
      expect(receipt.jev.path).toBe("typesafe");
      expect(receipt.jev.usage).toEqual({
        inputTokens: 500,
        outputTokens: 40,
        totalTokens: 540,
        reportedCalls: 2,
        model: "jev-1.13.0",
      });
      expect(receipt.usageByCategory["T1"]?.model).toBe("jev-1.13.0");
      expect(receipt.usageByCategory["T1"]?.inputTokens).toBe(500);
      expect(receipt.usageByCategory["T3"]?.model).toBe(SESSION_ROUTE.model);
      expect(receipt.usageByCategory["T4"]?.model).toBe(HIGH_INTEL_ROUTE.model);
      const models = receipt.usageByModel.map((m) => m.model).sort();
      expect(models).toEqual(["jev-1.13.0", SESSION_ROUTE.model, HIGH_INTEL_ROUTE.model].sort());
    } finally {
      delete process.env[envVar];
    }
  });

  it("commits a typesafe compaction cleanly when shadowed span contains only user/checkpoint messages (zero delta step cards)", async () => {
    const envVar = "ONTO_COMPACT_TEST_JEV_ZERO_CARDS_KEY";
    process.env[envVar] = "fake-test-key";
    try {
      const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-zero-cards-"));
      const script = scriptedLlm();
      const { engine } = harness(dir, script.llm, {
        jev: { mode: "typesafe", apiKeyEnv: envVar },
      });

      let stage1Calls = 0;
      (engine as unknown as { judgeBackend: unknown }).judgeBackend = {
        id: "stub-jev-zero-cards",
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
        async complete(req: { questions: Array<{ id: string; kind: string; options?: Array<{ id: string }> }> }) {
          if (req.questions.some((q) => q.id.startsWith("s1a_") || q.id.startsWith("s1b_"))) {
            stage1Calls += 1;
          }
          const answers = req.questions.map((q) => {
            if (q.kind === "rate") return { id: q.id, kind: "rate", value: "high", score: 0.9, confidence: 0.9 };
            if (q.kind === "choose") {
              return { id: q.id, kind: "choose", value: q.options?.[0]?.id ?? "still_valid", confidence: 0.9, distribution: [0.9, 0.1] };
            }
            return { id: q.id, kind: "verify", value: "yes", probability: 0.9, confidence: 0.9 };
          });
          return {
            answers,
            model: "jev-1.13.0",
            usage: { inputTokens: 80, outputTokens: 10, totalTokens: 90 },
          };
        },
      };

      // C1 commits cleanly and replaces the early messages with a single user/message checkpoint.
      const session = seedSynthetic("zero-cards-1");
      const nodes1 = session.surface.nodes;
      await engine.compactRegion(nodes1[1]!, nodes1[nodes1.length - 1]!, agentFor(session));
      expect(stage1Calls).toBeGreaterThanOrEqual(2);

      // Append a verbose user-only runtime-context message (no assistant/tool step card) so the
      // shadowed set [priorCheckpoint, runtimeContext] shrinks strictly while projecting 0 delta cards.
      session.append(
        "user/message",
        createUserMessage({
          content: [{ type: "text", text: `Runtime context snapshot: ${"padding context line ".repeat(60)}` }],
          source: { kind: "user" },
        }),
        { surfaceOp: "append" },
      );

      stage1Calls = 0;
      const promptsBeforeZeroCard = script.prompts.length;
      const nodes2 = session.surface.nodes;
      // Compact the user-only region [checkpointUserMsg, runtimeContextUserMsg] — 0 step cards.
      await engine.compactRegion(nodes2[1]!, nodes2[nodes2.length - 1]!, agentFor(session));
      expect(stage1Calls).toBe(0);
      // Fast-path: 0 LLM calls burned on a zero-card span carrying a prior checkpoint.
      expect(script.prompts.length).toBe(promptsBeforeZeroCard);

      const lines = receiptLines(dir);
      expect(lines).toHaveLength(2);
      const secondReceipt = JSON.parse(lines[1]!) as {
        outcome: string;
        cards: number;
        jev: {
          path: string;
          fallbackReason?: string;
          stage1ACalls: number;
          stage1BCalls: number;
          windowFailures1A: number;
          windowFailures1B: number;
        };
      };
      expect(secondReceipt.outcome).toBe("committed");
      expect(secondReceipt.cards).toBe(0);
      expect(secondReceipt.jev.path).toBe("typesafe");
      expect(secondReceipt.jev.fallbackReason).toBeUndefined();
      expect(secondReceipt.jev.stage1ACalls).toBe(0);
      expect(secondReceipt.jev.stage1BCalls).toBe(0);
      expect(secondReceipt.jev.windowFailures1A).toBe(0);
      expect(secondReceipt.jev.windowFailures1B).toBe(0);

      // Boundary case (make-doom-for-mips Arm 1 seq 241/248/257): shadowing ONLY the single
      // prior checkpoint node (`[checkpointUserMsg]`, 0 cards) cannot strictly shrink once
      // re-framed. It must fail closed with 0 LLM calls, 0 JEV calls, and write no extra
      // manifest record (P-dsh-05) or receipt.
      const promptsBeforeSingleCkpt = script.prompts.length;
      const manifestsBeforeSingleCkpt = manifestRecords(session).length;
      const nodes3 = session.surface.nodes;
      await expect(
        engine.compactRegion(nodes3[1]!, nodes3[1]!, agentFor(session)),
      ).rejects.toThrow(/Shrink invariant violated|not smaller/i);
      expect(stage1Calls).toBe(0);
      expect(script.prompts.length).toBe(promptsBeforeSingleCkpt);
      expect(manifestRecords(session)).toHaveLength(manifestsBeforeSingleCkpt);
      expect(receiptLines(dir)).toHaveLength(2);
    } finally {
      delete process.env[envVar];
    }
  });

  it("still aborts fail-closed in typesafe mode when non-empty step cards fail all Stage 1 JEV requests", async () => {
    const envVar = "ONTO_COMPACT_TEST_JEV_FAIL_CLOSED_KEY";
    process.env[envVar] = "fake-test-key";
    try {
      const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-fail-closed-"));
      const script = scriptedLlm();
      const { engine } = harness(dir, script.llm, {
        jev: { mode: "typesafe", apiKeyEnv: envVar },
      });

      (engine as unknown as { judgeBackend: unknown }).judgeBackend = {
        id: "dead-jev-typesafe",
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
        async complete() {
          throw new Error("JEV 429 rate limited");
        },
      };

      const session = seedSynthetic("fail-closed-1");
      const nodes = session.surface.nodes;
      await expect(
        engine.compactRegion(nodes[1]!, nodes[nodes.length - 1]!, agentFor(session)),
      ).rejects.toThrow(/JEV 429 rate limited/);
      expect(receiptLines(dir)).toHaveLength(0);
    } finally {
      delete process.env[envVar];
    }
  });

  it("emits policyFlags in PluginReceipt, startup config file, and recognizes ## Working Facts without INV-02/03/04 hits (P-dsh-11)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-p-dsh-11-"));
    const script = scriptedLlm();
    const { engine } = harness(dir, script.llm, {
      extraNotes: true,
      workingFacts: true,
      maxWorkingFactsTokens: 900,
      jevProbes: {
        closureVerification: true,
        technicalAnchor: true,
        instinctConsolidation: false,
      },
    });

    const cfgPath = path.join(dir, "onto-compact-config.json");
    expect(existsSync(cfgPath)).toBe(true);
    const startupCfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      extraNotes: boolean;
      workingFacts: boolean;
      maxWorkingFactsTokens: number;
      jevProbes: {
        closureVerification: boolean;
        technicalAnchor: boolean;
        instinctConsolidation: boolean;
      };
    };
    expect(startupCfg.extraNotes).toBe(true);
    expect(startupCfg.workingFacts).toBe(true);
    expect(startupCfg.maxWorkingFactsTokens).toBe(900);
    expect(startupCfg.jevProbes).toEqual({
      closureVerification: true,
      technicalAnchor: true,
      instinctConsolidation: false,
    });

    const session = seedSynthetic("p-dsh-11-session");
    const nodes = session.surface.nodes;
    await engine.compactRegion(nodes[1]!, nodes[nodes.length - 1]!, agentFor(session));

    const lines = receiptLines(dir);
    expect(lines).toHaveLength(1);
    const receipt = JSON.parse(lines[0]!) as {
      policyFlags: {
        extraNotes: boolean;
        workingFacts: boolean;
        jevProbes: {
          closureVerification: boolean;
          technicalAnchor: boolean;
          instinctConsolidation: boolean;
        };
      };
    };
    expect(receipt.policyFlags).toEqual({
      extraNotes: true,
      workingFacts: true,
      jevProbes: {
        closureVerification: true,
        technicalAnchor: true,
        instinctConsolidation: false,
      },
    });

    // Invariant scanner must classify ## Working Facts lines under "working-facts" so they never
    // trigger INV-02, INV-03, or INV-04.
    const checkpointWithWorkingFacts = [
      "<compacted-summary>",
      "## Active Instincts",
      "- When editing /opt/probe/work -> run unit tests first (Why: avoids silent drift; seq 10)",
      "",
      "## Working Facts",
      "- [WF-01] (verified; seq 12) rodata.gamma: 2.20, fov=45.0, stride=64 (Why: decoded without scope or boilerplate ratio)",
      "- [WF-02] (pointer; seq 14) binary.layout -> /app/decode_notes.txt:1-40 (verified layout table)",
      "",
      "## Episodes",
      "### ep-probe — Probe task (open; seq 1..20)",
      "Active work in /opt/probe/work.",
      "</compacted-summary>",
    ].join("\n");

    const parsedUnits = parseOnto(checkpointWithWorkingFacts);
    const wfLines = parsedUnits.filter(([unit]) => unit === "working-facts");
    expect(wfLines).toHaveLength(2);

    const invScan = scanCheckpointInvariants(checkpointWithWorkingFacts);
    expect(invScan.counts["INV-02"]).toBe(0);
    expect(invScan.counts["INV-03"]).toBe(0);
    expect(invScan.counts["INV-04"]).toBe(0);
    expect(invariantsClean(invScan)).toBe(true);
  });
});

