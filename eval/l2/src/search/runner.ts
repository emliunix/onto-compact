/**
 * Multi-turn search-enabled probe runner for the WS7 instrument-validation surface.
 *
 * Same frozen-prefix mounting as L2, but the tool surface additionally offers
 * `read_events` and `search_history` backed by the real ac193334 session events.
 * The model may call the retrieval tools up to `maxRetrievalCalls` times before its
 * final `submit_decision`; every retrieval invocation and the union of retrieved
 * content is recorded so evidence recovery is graded deterministically.
 */
import { gradeDecision } from "../grader.js";
import {
  SUBMIT_DECISION_TOOL_CHOICE,
  SUBMIT_DECISION_TOOL_NAME,
  type SubmitDecisionToolDefinition,
} from "../schema.js";
import type {
  CandidateCheckpoint,
  CaseGrade,
  TokenUsage,
} from "../types.js";
import { RetrievalBackend } from "./backend.js";
import type {
  RetrievalCallRecord,
  RetrievalBehaviorSummary,
  SearchChatMessage,
  SearchProbe,
  SearchProbeResult,
} from "./types.js";

export const READ_EVENTS_TOOL = {
  type: "function" as const,
  function: {
    name: "read_events",
    description:
      "Read session history events in an inclusive seq range, exactly as session_event_read does in the live harness. Returns real event content: messages, tool calls and their outputs. Max 60 seqs per call.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        start_seq: {
          type: "number",
          description: "First seq of the inclusive range to read.",
        },
        end_seq: {
          type: "number",
          description: "Last seq of the inclusive range to read.",
        },
      },
      required: ["start_seq", "end_seq"],
    },
  },
};

export const SEARCH_HISTORY_TOOL = {
  type: "function" as const,
  function: {
    name: "search_history",
    description:
      "Keyword-search the full session history (the same events read_events serves). Returns matching seq numbers with short snippets; use read_events to read the full content around a hit.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          description: "Whitespace-separated keyword terms (>= 3 chars each); all terms are matched case-insensitively and hits rank by distinct-term count.",
        },
        max_hits: {
          type: "number",
          description: "Maximum hits to return (default 8, cap 20).",
        },
      },
      required: ["query"],
    },
  },
};

export interface SearchRunnerOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  maxRetrievalCalls: number;
  mode: "search" | "no-search" | "read-only";
  maxTokens?: number;
  reasoningEffort?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  tool: SubmitDecisionToolDefinition;
  backend?: RetrievalBackend;
  onProgress?: (message: string) => void;
}

interface RoundResponse {
  content?: string;
  toolCalls: Array<{
    id: string;
    name?: string;
    rawArguments?: string;
  }>;
  usage?: TokenUsage;
  finishReason?: string;
  error?: string;
  errorKind?: string;
}

function extractUsage(usageRaw: unknown): TokenUsage | undefined {
  if (!usageRaw || typeof usageRaw !== "object") return undefined;
  const u = usageRaw as Record<string, unknown>;
  const details = (u["prompt_tokens_details"] ?? {}) as Record<string, unknown>;
  const completionDetails = (u["completion_tokens_details"] ?? {}) as Record<string, unknown>;
  const cacheRead =
    (details["cached_tokens"] as number | undefined) ??
    (u["cache_read_input_tokens"] as number | undefined);
  const usage: TokenUsage = {
    inputTokens: (u["prompt_tokens"] as number) ?? 0,
    outputTokens: (u["completion_tokens"] as number) ?? 0,
    totalTokens: (u["total_tokens"] as number) ?? 0,
  };
  if (cacheRead !== undefined) usage.cacheReadTokens = cacheRead;
  const reasoning = completionDetails["reasoning_tokens"] as number | undefined;
  if (reasoning !== undefined) usage.reasoningTokens = reasoning;
  return usage;
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function callChatRound(
  messages: readonly SearchChatMessage[],
  tools: unknown[],
  options: SearchRunnerOptions,
  forceSubmit: boolean,
): Promise<RoundResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const timeoutMs = options.timeoutMs ?? 300_000;
  const maxRetries = options.maxRetries ?? 2;

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (options.apiKey) headers["Authorization"] = `Bearer ${options.apiKey}`;

  const body: Record<string, unknown> = {
    model: options.model,
    messages,
    tools,
    tool_choice: forceSubmit ? SUBMIT_DECISION_TOOL_CHOICE : "auto",
    max_tokens: options.maxTokens ?? 65536,
  };
  if (options.reasoningEffort !== undefined) {
    body["reasoning_effort"] = options.reasoningEffort;
  }
  const serializedBody = JSON.stringify(body);

  let lastError = "unknown transport failure";
  let lastErrorKind = "transport";
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`search probe round timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    try {
      const response = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: serializedBody,
        signal: controller.signal,
      });
      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        lastError = `HTTP ${response.status}: ${errText.slice(0, 300)}`;
        lastErrorKind = "http_error";
        const retryable = [429, 500, 502, 503, 504].includes(response.status);
        if (retryable && attempt < maxRetries) {
          await sleepMs(1500 * (attempt + 1));
          continue;
        }
        return { toolCalls: [], error: lastError, errorKind: lastErrorKind };
      }
      const payload = (await response.json()) as Record<string, unknown>;
      const choice = (payload["choices"] as Array<Record<string, unknown>> | undefined)?.[0];
      const message = (choice?.["message"] ?? {}) as Record<string, unknown>;
      const rawCalls = (message["tool_calls"] ?? []) as Array<Record<string, unknown>>;
      const toolCalls = rawCalls.map((c) => {
        const fn = (c["function"] ?? {}) as Record<string, unknown>;
        return {
          id: String(c["id"] ?? `call_${Math.random().toString(36).slice(2, 10)}`),
          ...(fn["name"] !== undefined ? { name: String(fn["name"]) } : {}),
          ...(fn["arguments"] !== undefined ? { rawArguments: String(fn["arguments"]) } : {}),
        };
      });
      const out: RoundResponse = { toolCalls };
      if (typeof message["content"] === "string" && message["content"].length > 0) {
        out.content = message["content"] as string;
      }
      const usage = extractUsage(payload["usage"]);
      if (usage) out.usage = usage;
      const finish = choice?.["finish_reason"] as string | null | undefined;
      if (finish) out.finishReason = finish;
      if (finish === "length" && toolCalls.length === 0) {
        out.error = "Model output truncated (finish_reason=length)";
        out.errorKind = "truncated";
      }
      return out;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      lastErrorKind = /timed out|abort/i.test(lastError) ? "timeout" : "transport";
      if (attempt < maxRetries) {
        await sleepMs(1500 * (attempt + 1));
        continue;
      }
      return { toolCalls: [], error: lastError, errorKind: lastErrorKind };
    } finally {
      clearTimeout(timer);
    }
  }
  return { toolCalls: [], error: lastError, errorKind: lastErrorKind };
}

function parseRetrievalArgs(
  tool: "read_events" | "search_history",
  rawArguments: string | undefined,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  void tool;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments ?? "");
  } catch (err) {
    return { ok: false, error: `malformed JSON arguments: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "arguments are not a JSON object" };
  }
  return { ok: true, args: parsed as Record<string, unknown> };
}

export function summarizeRetrieval(
  probe: SearchProbe,
  calls: readonly RetrievalCallRecord[],
  retrievedUnionText: string,
  budgetExhausted: boolean,
): RetrievalBehaviorSummary {
  const unionLower = retrievedUnionText.toLowerCase();
  const patternHits = probe.requiredEvidence.map((pattern) => ({
    pattern,
    found: unionLower.includes(pattern.toLowerCase()),
  }));
  const evidenceRetrieved = patternHits.every((h) => h.found);
  return {
    retrievalCallCount: calls.length,
    searchHistoryCalls: calls.filter((c) => c.tool === "search_history").length,
    readEventsCalls: calls.filter((c) => c.tool === "read_events").length,
    seqRangesRead: calls
      .filter((c) => c.tool === "read_events" && c.seqStart !== undefined && c.seqEnd !== undefined)
      .map((c) => ({ start: c.seqStart!, end: c.seqEnd! })),
    queries: calls.filter((c) => c.query !== undefined).map((c) => c.query!),
    evidenceRetrieved,
    evidencePatternHits: patternHits,
    submittedWithoutRetrieval: calls.length === 0,
    retrievalBudgetExhausted: budgetExhausted,
  };
}

function emptyGrade(error: string): CaseGrade {
  return { passed: false, schemaValid: false, fieldGrades: [], error };
}

/**
 * Run one search-enabled probe: a multi-turn loop of at most
 * `maxRetrievalCalls` retrieval calls followed by a forced submit.
 */
export async function runSearchProbe(
  prefixMessages: readonly SearchChatMessage[],
  probe: SearchProbe,
  candidate: CandidateCheckpoint,
  runIndex: number,
  options: SearchRunnerOptions,
): Promise<SearchProbeResult> {
  const startedAll = Date.now();
  const maxRounds = options.maxRetrievalCalls + 4;
  const messages: SearchChatMessage[] = [
    ...prefixMessages,
    { role: "user", content: probe.probe },
  ];
  const tools: unknown[] =
    options.mode === "search"
      ? [options.tool, READ_EVENTS_TOOL, SEARCH_HISTORY_TOOL]
      : options.mode === "read-only"
        ? [options.tool, READ_EVENTS_TOOL]
        : [options.tool];

  const retrievalCalls: RetrievalCallRecord[] = [];
  let retrievedUnion = "";
  let budgetExhausted = false;
  let nudges = 0;
  let lastUsage: TokenUsage | undefined;
  let lastFinish: string | undefined;
  let rounds = 0;

  const finish = (
    grade: CaseGrade,
    extras: Partial<SearchProbeResult> = {},
  ): SearchProbeResult => {
    const retrieval = summarizeRetrieval(probe, retrievalCalls, retrievedUnion, budgetExhausted);
    const base: SearchProbeResult = {
      caseId: probe.id,
      runIndex,
      candidateId: candidate.id,
      grade,
      retrieval,
      retrievalCalls,
      rounds,
      latencyMs: Date.now() - startedAll,
      mode: options.mode,
      ...extras,
    };
    if (lastUsage) base.usage = lastUsage;
    if (lastFinish) base.finishReason = lastFinish;
    return base;
  };

  while (rounds < maxRounds) {
    rounds++;
    const exhausted = retrievalCalls.length >= options.maxRetrievalCalls;
    const forceSubmit = options.mode === "no-search" || exhausted;
    const resp = await callChatRound(messages, tools, options, forceSubmit);
    if (resp.usage) lastUsage = resp.usage;
    if (resp.finishReason) lastFinish = resp.finishReason;

    if (resp.error) {
      return finish(emptyGrade(resp.error), { error: resp.error, errorKind: resp.errorKind ?? "transport" });
    }

    const submitCall = resp.toolCalls.find((c) => c.name === SUBMIT_DECISION_TOOL_NAME);
    const retrievalToolCalls = resp.toolCalls.filter(
      (c) => c.name === "read_events" || c.name === "search_history",
    );

    if (submitCall) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(submitCall.rawArguments ?? "");
      } catch (err) {
        const errMsg = `Malformed JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`;
        return finish(emptyGrade(errMsg), { error: errMsg, errorKind: "malformed_json" });
      }
      const grade = gradeDecision(probe, parsed, options.tool);
      const out = finish(grade);
      if (typeof parsed === "object" && parsed !== null) {
        out.parsedArgs = parsed as Record<string, unknown>;
      }
      if (!grade.schemaValid) out.errorKind = "schema_invalid";
      if (grade.error) out.error = grade.error;
      return out;
    }

    const retrievalEnabled = options.mode !== "no-search";
    const availableTools =
      options.mode === "search"
        ? "read_events, search_history, submit_decision"
        : "read_events, submit_decision";

    if (retrievalToolCalls.length > 0 && retrievalEnabled) {
      // Echo the assistant turn verbatim (tool-call form), then answer each retrieval call.
      const assistantMsg: SearchChatMessage = {
        role: "assistant",
        content: resp.content ?? "",
        tool_calls: resp.toolCalls.map((c) => ({
          id: c.id,
          type: "function" as const,
          function: { name: c.name ?? "", arguments: c.rawArguments ?? "" },
        })),
      };
      messages.push(assistantMsg);

      for (const call of resp.toolCalls) {
        if (
          call.name !== "read_events" &&
          !(call.name === "search_history" && options.mode === "search")
        ) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: `error: unknown tool "${call.name ?? ""}"; available: ${availableTools}`,
          });
          continue;
        }
        let content: string;
        if (retrievalCalls.length >= options.maxRetrievalCalls) {
          budgetExhausted = true;
          content = `error: retrieval budget exhausted (${options.maxRetrievalCalls} calls); call submit_decision now`;
        } else {
          const parsedArgs = parseRetrievalArgs(call.name, call.rawArguments);
          if (!parsedArgs.ok) {
            content = `error: ${parsedArgs.error}`;
          } else if (!options.backend) {
            content = `error: retrieval backend not initialized`;
          } else if (call.name === "read_events") {
            const s = Number(parsedArgs.args["start_seq"]);
            const e = Number(parsedArgs.args["end_seq"]);
            content = options.backend.readEvents(s, e);
            const record: RetrievalCallRecord = {
              tool: "read_events",
              callIndex: retrievalCalls.length,
              arguments: parsedArgs.args,
              resultPreview: content.slice(0, 400),
              resultChars: content.length,
              seqStart: s,
              seqEnd: e,
              evidenceCompleteAfterThisCall: false,
            };
            retrievedUnion += "\n" + content;
            record.evidenceCompleteAfterThisCall = probe.requiredEvidence.every((p) =>
              retrievedUnion.toLowerCase().includes(p.toLowerCase()),
            );
            retrievalCalls.push(record);
          } else {
            const q = String(parsedArgs.args["query"] ?? "");
            const maxHits = parsedArgs.args["max_hits"] !== undefined ? Number(parsedArgs.args["max_hits"]) : undefined;
            content = options.backend.searchHistory(q, maxHits);
            const record: RetrievalCallRecord = {
              tool: "search_history",
              callIndex: retrievalCalls.length,
              arguments: parsedArgs.args,
              resultPreview: content.slice(0, 400),
              resultChars: content.length,
              query: q,
              evidenceCompleteAfterThisCall: false,
            };
            retrievedUnion += "\n" + content;
            record.evidenceCompleteAfterThisCall = probe.requiredEvidence.every((p) =>
              retrievedUnion.toLowerCase().includes(p.toLowerCase()),
            );
            retrievalCalls.push(record);
          }
        }
        messages.push({ role: "tool", tool_call_id: call.id, content });
      }
      continue;
    }

    // No tool call at all: the model wrote prose. Nudge once, then fail honestly.
    messages.push({ role: "assistant", content: resp.content ?? "" });
    nudges++;
    if (nudges > 1) {
      const errMsg = `Model replied with prose and no tool call twice (finish_reason=${lastFinish ?? "n/a"})`;
      return finish(emptyGrade(errMsg), { error: errMsg, errorKind: "no_tool_call" });
    }
    messages.push({
      role: "user",
      content: "Finalize now by calling the submit_decision tool with your decision tuple.",
    });
  }

  const errMsg = `Probe exceeded round cap (${maxRounds}) without submit_decision`;
  return finish(emptyGrade(errMsg), { error: errMsg, errorKind: "round_cap" });
}
