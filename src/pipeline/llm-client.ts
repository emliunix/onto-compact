/**
 * LLM client abstraction + OpenAI-compatible HTTP client (e.g. local Magpie gateway).
 */
import type {
  DshMessage,
  DshUsage,
  LlmCallPurpose,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmTaskCategory,
} from "../types.js";
import { AUTHORING_MAX_OUTPUT_TOKENS } from "../types.js";

/**
 * Exhaustive classification of every LLM request purpose into the formal task taxonomy (design/14, design/19):
 * - T2: prefix-reusing full-context steering & diagnostics (defaults to active session model)
 * - T3: prefix-free compact summarization (defaults to session/cold model)
 * - T4: prefix-free compact structural reasoning (defaults to session/cold model; high-intel eligible)
 */
export function classifyLlmPurpose(purpose: LlmCallPurpose): LlmTaskCategory {
  switch (purpose) {
    case "steering-t2":
    case "pass3-hot":
    case "diag-critique":
      return "T2";
    case "pass2-episode":
    case "pass2-categories":
      return "T3";
    case "pass0-cold":
    case "pass2-instinct":
    case "pass2-consolidate":
    case "pass2-recover":
      return "T4";
    default: {
      const _exhaustive: never = purpose;
      throw new Error(`onto-compact: unclassified LLM purpose: ${String(_exhaustive)}`);
    }
  }
}

export interface OpenAICompatibleClientOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
}

function toOpenAIMessages(request: LlmGenerateRequest): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  if (request.system && request.system.trim().length > 0) {
    out.push({ role: "system", content: request.system });
  }
  for (const msg of request.messages) {
    const role: OpenAIMessage["role"] =
      msg.role === "developer" ? "system" : msg.role;
    const text = flattenMessageContent(msg);
    const entry: OpenAIMessage = { role, content: text };
    if (role === "tool" && msg.toolCallId) {
      entry.tool_call_id = msg.toolCallId;
    }
    out.push(entry);
  }
  return out;
}

function flattenMessageContent(msg: DshMessage): string {
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "tool-call") {
      parts.push(`[tool-call ${block.name}(${block.arguments})]`);
    } else if (block.type !== "reasoning") {
      parts.push(JSON.stringify(block));
    }
  }
  return parts.join("\n");
}

export class OpenAICompatibleLlmClient implements LlmClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatibleClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    if (options.apiKey !== undefined) {
      this.apiKey = options.apiKey;
    }
    this.timeoutMs = options.timeoutMs ?? 90_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`LLM request timed out after ${this.timeoutMs}ms`)),
      this.timeoutMs,
    );
    const onAbort = () => controller.abort(request.signal?.reason);
    if (request.signal) {
      if (request.signal.aborted) {
        controller.abort(request.signal.reason);
      } else {
        request.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    try {
      const body: Record<string, unknown> = {
        model: request.model,
        messages: toOpenAIMessages(request),
        max_tokens: request.maxTokens ?? AUTHORING_MAX_OUTPUT_TOKENS,
      };
      if (request.temperature !== undefined) {
        body["temperature"] = request.temperature;
      }
      if (request.reasoningEffort !== undefined) {
        body["reasoning_effort"] = request.reasoningEffort;
      }

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.apiKey) {
        headers["Authorization"] = `Bearer ${this.apiKey}`;
      }

      const response = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new Error(
          `LLM request failed (${response.status}) for ${request.model}: ${errText.slice(0, 300)}`,
        );
      }

      const payload = (await response.json()) as {
        model?: string;
        choices?: Array<{
          finish_reason?: string | null;
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
          prompt_tokens_details?: {
            cached_tokens?: number;
            cache_write_tokens?: number;
          };
        };
      };

      const msg = payload.choices?.[0]?.message;
      const text =
        (typeof msg?.content === "string" && msg.content.length > 0
          ? msg.content
          : typeof msg?.reasoning_content === "string"
            ? msg.reasoning_content
            : "") ?? "";

      const cacheReadTokens =
        payload.usage?.prompt_tokens_details?.cached_tokens ??
        payload.usage?.cache_read_input_tokens;
      const cacheWriteTokens =
        payload.usage?.prompt_tokens_details?.cache_write_tokens ??
        payload.usage?.cache_creation_input_tokens;

      const usage: DshUsage | undefined = payload.usage
        ? {
            inputTokens: payload.usage.prompt_tokens ?? 0,
            outputTokens: payload.usage.completion_tokens ?? 0,
            totalTokens: payload.usage.total_tokens ?? 0,
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          }
        : undefined;

      const out: LlmGenerateResponse = {
        text,
        latencyMs: Date.now() - started,
      };
      const finishReason = payload.choices?.[0]?.finish_reason;
      if (finishReason !== null && finishReason !== undefined) {
        out.finishReason = finishReason;
      }
      if (usage) out.usage = usage;
      if (payload.model) out.model = payload.model;
      return out;
    } finally {
      clearTimeout(timer);
      if (request.signal) {
        request.signal.removeEventListener("abort", onAbort);
      }
    }
  }
}
