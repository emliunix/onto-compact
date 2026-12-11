/**
 * `LlmClient` over DSH's `ctx.llm.stream()`: the authoring transport inside the hook.
 *
 * Routes every request by its `T2`/`T3`/`T4` task category (`classifyLlmPurpose`), forwards the
 * hook's `AbortSignal` into `GenerateOptions.signal`, carries the 64k authoring cap, maps the
 * provider's `max-tokens` finish to the `length` finish reason the orchestrator's truncation
 * telemetry reads, and reports provider `TokenUsage` verbatim globally, per category, and per
 * model — never an estimate (design/13 §2.6, design/14).
 */
import { BlockAssembler, LlmError } from "@deepseek-ai/dsh-llm";
import type { LlmRuntime } from "@deepseek-ai/dsh-llm";
import { classifyLlmPurpose } from "onto-compact";
import type {
  DshMessage,
  DshToolDefinition,
  DshUsage,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmTaskCategory,
  ModelRoute,
} from "onto-compact";

/** The seam of `ctx.llm` the adapter needs: `stream()` over `GenerateOptions`. */
export interface LlmStreamSource {
  stream(options: import("@deepseek-ai/dsh-llm").GenerateOptions): AsyncIterable<import("@deepseek-ai/dsh-llm").StreamChunk>;
}

export interface WarmPrefixInput {
  /** Exact leading conversation messages (system head + shadowed messages) preserved byte-for-byte for KV cache reuse. */
  readonly messages: readonly import("@deepseek-ai/dsh-llm").Message[];
  /** Exact tool schemas from the last routed request, preserved verbatim for KV cache reuse. */
  readonly tools?: readonly import("@deepseek-ai/dsh-llm").ToolSchema[];
  /** Optional session tool history matching the routed request envelope. */
  readonly toolHistory?: import("@deepseek-ai/dsh-llm").GenerateOptions["toolHistory"];
  /** Optional routed reasoningEffort of the live session, matched verbatim to avoid KV-cache invalidation. */
  readonly reasoningEffort?: import("@deepseek-ai/dsh-llm").ReasoningEffortId;
}

export interface HookLlmClientOptions {
  /** Resolved per-category routes (`T2` prefix, `T3` summary, `T4` reasoning). */
  readonly categoryRoutes: Readonly<Record<LlmTaskCategory, ModelRoute>>;
  /** Session identity stamped on every call (DSH uses it for request routing / replay cursors). */
  readonly sessionId?: string;
  /** Output cap for every authoring call. Defaults to the owner-ruled 64k authoring cap. */
  readonly maxTokens?: number;
  /** Reasoning effort to request when the provider accepts one; otherwise omitted. */
  readonly reasoningEffort?: string;
  /** Optional live warm conversation prefix reused verbatim by `T2` (`steering-t2`) calls (design/19). */
  readonly warmPrefix?: WarmPrefixInput;
}

export interface TransportUsage {
  /** Provider-reported usage summed over every authoring call that reported one. */
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** How many authoring calls reported usage. */
  reportedCalls: number;
  /** How many authoring calls were made in total. */
  calls: number;
}

export interface ModelUsageEntry extends TransportUsage {
  provider: string;
  model: string;
}

export type CategoryTransportUsageMap = Partial<Record<LlmTaskCategory, ModelUsageEntry>>;

/**
 * Build the `LlmClient` the orchestrator authors with, plus readers for summed, per-category,
 * and per-model provider-reported usage over all calls made through it.
 */
export function createHookLlmClient(
  llm: LlmStreamSource | LlmRuntime,
  options: HookLlmClientOptions,
): {
  client: LlmClient;
  usage(): TransportUsage;
  usageByCategory(): CategoryTransportUsageMap;
  usageByModel(): ModelUsageEntry[];
} {
  const maxTokens = options.maxTokens ?? 65_536;
  const usage: TransportUsage = zeroUsage();
  const byCategory: CategoryTransportUsageMap = {};
  const byModel: ModelUsageEntry[] = [];

  const getOrCreateCategory = (category: LlmTaskCategory, route: ModelRoute): ModelUsageEntry => {
    const existing = byCategory[category];
    if (existing) return existing;
    const created: ModelUsageEntry = {
      provider: route.provider,
      model: route.model,
      ...zeroUsage(),
    };
    byCategory[category] = created;
    return created;
  };

  const getOrCreateModel = (route: ModelRoute): ModelUsageEntry => {
    const existing = byModel.find(
      (entry) => entry.provider === route.provider && entry.model === route.model,
    );
    if (existing) return existing;
    const created: ModelUsageEntry = {
      provider: route.provider,
      model: route.model,
      ...zeroUsage(),
    };
    byModel.push(created);
    return created;
  };

  const generate = async (request: LlmGenerateRequest): Promise<LlmGenerateResponse> => {
    const category = classifyLlmPurpose(request.purpose);
    const route = options.categoryRoutes[category];
    const catEntry = getOrCreateCategory(category, route);
    const modelEntry = getOrCreateModel(route);

    usage.calls += 1;
    catEntry.calls += 1;
    modelEntry.calls += 1;

    const assembler = new BlockAssembler();
    const effectiveMaxTokens =
      typeof request.maxTokens === "number" && request.maxTokens > 0
        ? Math.min(request.maxTokens, maxTokens)
        : maxTokens;
    const useWarmPrefix =
      category === "T2" &&
      request.purpose === "steering-t2" &&
      options.warmPrefix !== undefined;
    const finalSteeringMsg = request.messages[request.messages.length - 1];
    const messages = useWarmPrefix
      ? [
          ...options.warmPrefix!.messages,
          ...(finalSteeringMsg ? [toRequestMessage(finalSteeringMsg)] : []),
        ]
      : request.messages.map(toRequestMessage);
    const streamOptions = {
      provider: route.provider,
      model: route.model,
      messages,
      ...(!useWarmPrefix && request.system !== undefined && request.system.trim().length > 0
        ? { system: request.system }
        : {}),
      ...(useWarmPrefix
        ? options.warmPrefix!.tools !== undefined
          ? { tools: [...options.warmPrefix!.tools] }
          : {}
        : request.tools !== undefined && request.tools.length > 0
          ? { tools: request.tools.map(toToolSchema) }
          : {}),
      ...(useWarmPrefix && options.warmPrefix!.toolHistory !== undefined
        ? { toolHistory: options.warmPrefix!.toolHistory }
        : {}),
      ...(useWarmPrefix
        ? options.warmPrefix!.reasoningEffort !== undefined
          ? { reasoningEffort: options.warmPrefix!.reasoningEffort }
          : {}
        : request.reasoningEffort !== undefined
          ? { reasoningEffort: request.reasoningEffort as import("@deepseek-ai/dsh-llm").ReasoningEffortId }
          : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      maxTokens: effectiveMaxTokens,
      ...(options.sessionId !== undefined
        ? { sessionId: options.sessionId as unknown as NonNullable<import("@deepseek-ai/dsh-llm").GenerateOptions["sessionId"]> }
        : {}),
      purpose: "compaction" as const,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    };
    for await (const chunk of llm.stream(streamOptions)) assembler.push(chunk);

    const finish = assembler.finish;
    if (finish.kind === "error" || finish.kind === "aborted") {
      throw LlmError.fromFailure(finish.failure);
    }
    const text = assembler
      .blocks()
      .filter((block): block is Extract<import("@deepseek-ai/dsh-llm").ContentBlock, { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    if (text.trim().length === 0) {
      throw new Error(`onto-compact-dsh: authoring call for ${request.purpose} produced no text`);
    }

    const response: LlmGenerateResponse = { text, model: route.model };
    const finishReason = finish.kind === "max-tokens" ? "length" : finish.kind;
    if (finishReason !== "stop") response.finishReason = finishReason;
    const reported = assembler.usage;
    if (reported !== undefined) {
      accumulate(usage, reported);
      accumulate(catEntry, reported);
      accumulate(modelEntry, reported);
      response.usage = toDshUsage(reported);
    }
    return response;
  };

  return {
    client: { generate },
    usage: () => ({ ...usage }),
    usageByCategory: () => {
      const out: CategoryTransportUsageMap = {};
      for (const key of ["T2", "T3", "T4"] as const) {
        const entry = byCategory[key];
        if (entry) out[key] = { ...entry };
      }
      return out;
    },
    usageByModel: () => byModel.map((entry) => ({ ...entry })),
  };
}

function zeroUsage(): TransportUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reportedCalls: 0,
    calls: 0,
  };
}

/** Translate the core's wire-neutral message shape into DSH's `RequestMessage` (text-only authoring). */
function toRequestMessage(message: DshMessage): import("@deepseek-ai/dsh-llm").Message {
  const role = message.role;
  const content = message.content.map((block) => {
    if (block.type === "text") return { type: "text" as const, text: block.text };
    return { type: "text" as const, text: JSON.stringify(block) };
  });
  const base = { role, content };
  if (role === "tool") {
    return { ...base, id: `onto-compact:${Math.random().toString(36).slice(2)}`, toolCallId: message.toolCallId ?? "", source: { kind: "tool" } } as unknown as import("@deepseek-ai/dsh-llm").Message;
  }
  return base as unknown as import("@deepseek-ai/dsh-llm").Message;
}

function toToolSchema(tool: DshToolDefinition): import("@deepseek-ai/dsh-llm").ToolSchema {
  return {
    name: tool.name,
    description: tool.description ?? "",
    parameters: (tool.inputSchema as Record<string, unknown> | undefined) ?? { type: "object" },
  };
}

function accumulate(into: TransportUsage, reported: import("@deepseek-ai/dsh-llm").TokenUsage): void {
  into.reportedCalls += 1;
  into.inputTokens += reported.inputTokens;
  into.outputTokens += reported.outputTokens;
  into.totalTokens += reported.totalTokens ?? (reported.inputTokens + reported.outputTokens);
  into.cacheReadTokens += reported.cacheReadTokens ?? 0;
  into.cacheWriteTokens += reported.cacheWriteTokens ?? 0;
}

function toDshUsage(reported: import("@deepseek-ai/dsh-llm").TokenUsage): DshUsage {
  const out: DshUsage = {
    inputTokens: reported.inputTokens,
    outputTokens: reported.outputTokens,
    totalTokens: reported.totalTokens ?? reported.inputTokens + reported.outputTokens,
  };
  if (reported.cacheReadTokens !== undefined) out.cacheReadTokens = reported.cacheReadTokens;
  if (reported.cacheWriteTokens !== undefined) out.cacheWriteTokens = reported.cacheWriteTokens;
  return out;
}
