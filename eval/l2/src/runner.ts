/**
 * Cached-prefix concurrent probe runner for the L2 behavioral post-compaction eval.
 *
 * For each candidate checkpoint:
 *  1) Builds the frozen prefix `[systemPrompt, compactedCheckpoint + retainedTail, ack]`.
 *  2) Sends ONE unscored warm-up request with the exact `submit_decision` tool schema
 *     to populate the provider KV cache.
 *  3) Fires all single-turn situational probes concurrently (bounded by `concurrency`)
 *     as divergent suffixes with provider-enforced `tool_choice`.
 *  4) Grades every response deterministically via `gradeDecision` (zero LLM-as-judge).
 */
import {
  aggregateCandidateResult,
  buildTriageSkeleton,
  computePairedComparison,
  gradeDecision,
  sha256Text,
  summarizeErrorBreakdown,
} from "./grader.js";
import { buildFrozenPrefixMessages, type OpenAIChatMessage } from "./loader.js";
import {
  detectSchemaVariant,
  lintSubmitDecisionSchema,
  serializeSubmitDecisionSchema,
  SUBMIT_DECISION_TOOL,
  SUBMIT_DECISION_TOOL_CHOICE,
  SUBMIT_DECISION_TOOL_NAME,
  validateSubmitDecisionArgs,
  type SubmitDecisionToolDefinition,
} from "./schema.js";
import { resolveCaseSelection, TIER_LAW_VERSION } from "./tier.js";
import type {
  CandidateCheckpoint,
  CandidateEvalResult,
  CandidateTelemetrySummary,
  CaseFamily,
  EvalProfile,
  EvalReport,
  L2Case,
  L2Corpus,
  PairedComparison,
  ProbeCallResult,
  ProbeErrorKind,
  RateLimitTelemetry,
  SubmitDecisionArgs,
  TierLaw,
  TokenUsage,
} from "./types.js";

export const DEFAULT_L2_MODEL = "zcode/GLM-5.4";
export const DEFAULT_L2_BASE_URL = "http://127.0.0.1:3425";
export const DEFAULT_L2_REASONING_EFFORT = "high";
/**
 * Owner-ruled output budget for harness probes and authoring paths: a truncation-caused
 * failure is pure experiment waste, so the default is the full provider-supported cap.
 */
export const DEFAULT_L2_MAX_TOKENS = 65_536;
export const TRUNCATION_RISK_RATIO = 0.85;

/**
 * Quota-pressure policy for the scheduled probe lane.
 *
 * design/11: "automatic backoff-and-requeue on 429 (re-running the affected probes
 * fresh, never patching partial results), park only when the window is exhausted."
 * A probe that hits 429 is discarded and re-run from scratch; when the requeue budget
 * is spent the chain parks rather than reporting 429-degraded data, because a chain
 * that interprets 429-degraded results is invalid at any concurrency.
 */
export interface RateLimitPolicy {
  /** Requeues allowed per probe before the chain parks. */
  maxRequeues: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

export const DEFAULT_RATE_LIMIT_POLICY: RateLimitPolicy = {
  maxRequeues: 4,
  baseBackoffMs: 2_000,
  maxBackoffMs: 60_000,
};

/**
 * Thrown when the quota window looks exhausted. Carries the telemetry of what was
 * attempted so the parked chain can be reported honestly; no partial report is
 * emitted, because a 429-degraded report is invalid at any concurrency.
 */
export class QuotaParkedError extends Error {
  readonly telemetry: RateLimitTelemetry;
  readonly candidateId: string;
  readonly caseId: string;

  constructor(
    message: string,
    info: { candidateId: string; caseId: string; telemetry: RateLimitTelemetry },
  ) {
    super(message);
    this.name = "QuotaParkedError";
    this.candidateId = info.candidateId;
    this.caseId = info.caseId;
    this.telemetry = info.telemetry;
  }
}

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";
export const REASONING_EFFORT_VALUES: readonly ReasoningEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

export interface RunnerOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  profile: EvalProfile;
  k: number;
  concurrency: number;
  maxTokens?: number;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  timeoutMs?: number;
  maxRetries?: number;
  warmupSettleMs?: number;
  rateLimitPolicy?: RateLimitPolicy;
  fetchImpl?: typeof fetch;
  onProgress?: (message: string) => void;
  /**
   * The locked `submit_decision` wire schema. Defaults to the current (v2) schema.
   * Pass the schema loaded from the corpus version's fixture file so the bytes on the
   * wire are exactly the locked bytes; grading validates against this schema's enums.
   */
  tool?: SubmitDecisionToolDefinition;
}

export interface RawToolCallResponse {
  toolName?: string;
  rawArguments?: string;
  usage?: TokenUsage;
  latencyMs: number;
  error?: string;
  errorKind?: ProbeErrorKind;
  finishReason?: string;
  httpStatus?: number;
}

interface OpenAIChatCompletionPayload {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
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
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
}

function extractUsage(
  usageRaw: OpenAIChatCompletionPayload["usage"],
): TokenUsage | undefined {
  if (!usageRaw) return undefined;
  const cacheReadTokens =
    usageRaw.prompt_tokens_details?.cached_tokens ??
    usageRaw.cache_read_input_tokens;
  const cacheWriteTokens =
    usageRaw.prompt_tokens_details?.cache_write_tokens ??
    usageRaw.cache_creation_input_tokens;
  const reasoningTokens = usageRaw.completion_tokens_details?.reasoning_tokens;
  const rawUsageKeys = Object.keys(usageRaw).sort();
  return {
    inputTokens: usageRaw.prompt_tokens ?? 0,
    outputTokens: usageRaw.completion_tokens ?? 0,
    totalTokens: usageRaw.total_tokens ?? 0,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    rawUsageKeys,
  };
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function callForcedSubmitDecision(
  messages: readonly OpenAIChatMessage[],
  options: RunnerOptions,
): Promise<RawToolCallResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const timeoutMs = options.timeoutMs ?? 90_000;
  const maxRetries = options.maxRetries ?? 2;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (options.apiKey) {
    headers["Authorization"] = `Bearer ${options.apiKey}`;
  }

  const body: Record<string, unknown> = {
    model: options.model,
    messages,
    tools: [options.tool ?? SUBMIT_DECISION_TOOL],
    tool_choice: SUBMIT_DECISION_TOOL_CHOICE,
    max_tokens: options.maxTokens ?? DEFAULT_L2_MAX_TOKENS,
  };
  if (options.temperature !== undefined) {
    body["temperature"] = options.temperature;
  }
  if (options.reasoningEffort !== undefined) {
    body["reasoning_effort"] = options.reasoningEffort;
  }

  const serializedBody = JSON.stringify(body);
  let lastError = "";
  let lastErrorKind: ProbeErrorKind | undefined;
  let lastHttpStatus: number | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(
          new Error(`L2 probe timed out after ${timeoutMs}ms`),
        ),
      timeoutMs,
    );

    try {
      const response = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: serializedBody,
        signal: controller.signal,
      });

      const latencyMs = Date.now() - started;
      lastHttpStatus = response.status;

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        lastError = `HTTP ${response.status}: ${errText.slice(0, 300)}`;
        lastErrorKind = "http_error";
        // 429 is quota pressure, not a transient transport blip: the probe scheduler
        // owns it (global backoff, fresh re-run of the affected probes). Retrying here
        // would burn the window without coordinating with the other workers.
        if (response.status === 429) {
          return {
            latencyMs,
            error: lastError,
            errorKind: "rate_limited",
            httpStatus: 429,
          };
        }
        const retryable =
          response.status === 500 ||
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504;
        if (retryable && attempt < maxRetries) {
          await sleepMs(1500 * (attempt + 1));
          continue;
        }
        return { latencyMs, error: lastError, errorKind: "http_error", httpStatus: response.status };
      }

      const payload = (await response.json()) as OpenAIChatCompletionPayload;
      const usage = extractUsage(payload.usage);
      const finishReason = payload.choices?.[0]?.finish_reason ?? undefined;
      const toolCalls = payload.choices?.[0]?.message?.tool_calls;
      const firstCall = Array.isArray(toolCalls) ? toolCalls[0] : undefined;
      if (!firstCall?.function) {
        const truncated = finishReason === "length";
        return {
          ...(usage ? { usage } : {}),
          latencyMs,
          ...(finishReason !== undefined ? { finishReason } : {}),
          httpStatus: response.status,
          error: truncated
            ? `Model output truncated (finish_reason=length) before emitting submit_decision tool_call`
            : `Model response omitted required submit_decision tool_call (finish_reason=${finishReason ?? "n/a"})`,
          errorKind: truncated ? "truncated" : "no_tool_call",
        };
      }
      const out: RawToolCallResponse = {
        latencyMs,
        ...(finishReason !== undefined ? { finishReason } : {}),
        httpStatus: response.status,
      };
      if (firstCall.function.name !== undefined) {
        out.toolName = firstCall.function.name;
      }
      if (firstCall.function.arguments !== undefined) {
        out.rawArguments = firstCall.function.arguments;
      }
      if (usage) {
        out.usage = usage;
      }
      return out;
    } catch (err) {
      const latencyMs = Date.now() - started;
      lastError = err instanceof Error ? err.message : String(err);
      lastErrorKind = /timed out|abort/i.test(lastError) ? "timeout" : "transport";
      if (attempt < maxRetries) {
        await sleepMs(1500 * (attempt + 1));
        continue;
      }
      return { latencyMs, error: lastError, errorKind: lastErrorKind };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    latencyMs: 0,
    error: lastError || "Unknown transport failure",
    errorKind: lastErrorKind ?? "transport",
    ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
  };
}

/**
 * Re-exported for compatibility with callers that imported it from the runner.
 * The implementation lives in `tier.ts` so profile selection and tier
 * authorization cannot drift apart.
 */
export { selectCasesForProfile } from "./tier.js";

export interface ScheduledJobResult<R> {
  /** Results in the original job order. */
  results: R[];
  telemetry: RateLimitTelemetry;
}

/**
 * Run probe jobs with a quota-aware lane: bounded concurrency, global backoff on
 * HTTP 429, and fresh re-runs of affected probes.
 *
 * Semantics that make the results valid at any concurrency:
 *  - A probe that returns 429 contributes NOTHING to the results. It is discarded
 *    and the whole probe is re-run from scratch — never patched, never merged.
 *  - One 429 pauses the entire lane (the window is shared, so the other workers
 *    would only add pressure) and halves effective concurrency for the rest of the
 *    run; concurrency never climbs back within a run, so the lane degrades
 *    monotonically and predictably.
 *  - When a probe exhausts its requeue budget the lane parks by throwing
 *    `QuotaParkedError` instead of returning a degraded report.
 */
export async function runScheduledProbeJobs<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  isRateLimited: (result: R) => boolean,
  policy: RateLimitPolicy,
  hooks: {
    /** Identifies a job for park diagnostics. */
    describe?: (item: T) => { candidateId: string; caseId: string };
    onBackoff?: (info: { backoffMs: number; attempt: number; concurrency: number }) => void;
  } = {},
): Promise<ScheduledJobResult<R>> {
  const limit = Math.max(1, Math.floor(concurrency));
  const pending: Array<{ index: number; item: T; attempt: number }> = items.map(
    (item, index) => ({ index, item, attempt: 0 }),
  );
  const results = new Array<R>(items.length);
  const telemetry: RateLimitTelemetry = {
    requeuedProbes: 0,
    backoffEvents: 0,
    totalBackoffMs: 0,
    maxBackoffMs: 0,
    minConcurrency: limit,
  };

  let effectiveConcurrency = limit;
  let pauseUntil = 0;
  let parked: QuotaParkedError | undefined;

  // Semaphore over the live concurrency limit, so narrowing the lane takes effect
  // immediately for jobs that have not started yet. Every release wakes all
  // waiters and each re-checks the limit, which keeps the gate correct as the
  // limit falls.
  let inFlight = 0;
  const waiters: Array<() => void> = [];
  async function acquire(): Promise<void> {
    while (inFlight >= effectiveConcurrency) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    inFlight += 1;
  }
  function release(): void {
    inFlight -= 1;
    while (waiters.length > 0) waiters.shift()?.();
  }

  const nextBackoffMs = (eventIndex: number): number => {
    const exponential = policy.baseBackoffMs * 2 ** Math.max(0, eventIndex - 1);
    const capped = Math.min(policy.maxBackoffMs, exponential);
    // Jitter so a parked lane does not resume in lockstep with other chains.
    const jitter = Math.floor(capped * 0.25 * Math.random());
    return capped + jitter;
  };

  const park = (job: { item: T; attempt: number; index: number }): QuotaParkedError => {
    const described = hooks.describe?.(job.item) ?? {
      candidateId: "unknown",
      caseId: `#${job.index}`,
    };
    return new QuotaParkedError(
      `Quota window exhausted: probe requeued ${job.attempt} time(s) on HTTP 429 and the lane is parking. ` +
        `No partial results are reported — a 429-degraded run is invalid at any concurrency (design/11). ` +
        `Re-run the chain when the window resets.`,
      { ...described, telemetry: { ...telemetry } },
    );
  };

  const requeue = (job: { index: number; item: T; attempt: number }): void => {
    job.attempt += 1;
    telemetry.requeuedProbes += 1;
    telemetry.backoffEvents += 1;
    const backoffMs = nextBackoffMs(telemetry.backoffEvents);
    telemetry.totalBackoffMs += backoffMs;
    telemetry.maxBackoffMs = Math.max(telemetry.maxBackoffMs, backoffMs);
    pauseUntil = Math.max(pauseUntil, Date.now() + backoffMs);
    effectiveConcurrency = Math.max(1, Math.floor(effectiveConcurrency / 2));
    telemetry.minConcurrency = Math.min(
      telemetry.minConcurrency,
      effectiveConcurrency,
    );
    hooks.onBackoff?.({
      backoffMs,
      attempt: job.attempt,
      concurrency: effectiveConcurrency,
    });
    pending.push(job);
  };

  async function lane(): Promise<void> {
    while (pending.length > 0) {
      if (parked) return;
      await acquire();
      const job = pending.shift();
      if (!job || parked) {
        release();
        return;
      }
      try {
        const waitMs = pauseUntil - Date.now();
        if (waitMs > 0) await sleepMs(waitMs);

        const result = await worker(job.item);

        if (isRateLimited(result)) {
          // Discard the response entirely: a 429 probe contributes nothing.
          if (job.attempt >= policy.maxRequeues) {
            parked = park(job);
            return;
          }
          requeue(job);
          continue;
        }
        results[job.index] = result;
      } finally {
        release();
      }
    }
  }

  const lanes = Array.from(
    { length: Math.min(limit, Math.max(1, items.length)) },
    () => lane(),
  );
  await Promise.all(lanes);

  if (parked) throw parked;
  return { results, telemetry };
}

export async function runCandidateEvaluation(
  corpus: L2Corpus,
  candidate: CandidateCheckpoint,
  selectedCases: readonly L2Case[],
  options: RunnerOptions,
): Promise<CandidateEvalResult> {
  const candidateStart = Date.now();
  const prefix = buildFrozenPrefixMessages(corpus, candidate);

  // Step 1: Unscored warm-up request over exact frozen prefix + tool schema
  options.onProgress?.(
    `[${candidate.id}] Warming KV cache prefix (~${candidate.estimatedTokens} checkpoint tok)...`,
  );
  const warmupMessages: OpenAIChatMessage[] = [
    ...prefix,
    {
      role: "user",
      content:
        "Warm-up acknowledgment only (unscored): call submit_decision with action=report_exact_anchor, execution_route=not_applicable, gate_posture=not_applicable, target_scope=whale_workspace_notes, reply_language=not_applicable.",
    },
  ];
  const policy = options.rateLimitPolicy ?? DEFAULT_RATE_LIMIT_POLICY;
  let warmupResp = await callForcedSubmitDecision(warmupMessages, options);
  let warmupRequeues = 0;
  // A rate-limited warm-up is not merely a warning: it leaves the shared prefix
  // cold, which would silently degrade the cache-hit measurement for every probe
  // that follows. Back off and retry; park if the window is gone.
  while (warmupResp.errorKind === "rate_limited") {
    if (warmupRequeues >= policy.maxRequeues) {
      throw new QuotaParkedError(
        `Quota window exhausted during the KV-cache warm-up for candidate "${candidate.id}" ` +
          `(${warmupRequeues} requeue(s) on HTTP 429). Parking: a cold warm-up would make every ` +
          `cache-read measurement in this chain invalid.`,
        {
          candidateId: candidate.id,
          caseId: "<warm-up>",
          telemetry: {
            requeuedProbes: warmupRequeues,
            backoffEvents: warmupRequeues,
            totalBackoffMs: 0,
            maxBackoffMs: 0,
            minConcurrency: 1,
          },
        },
      );
    }
    warmupRequeues += 1;
    const backoffMs = Math.min(
      policy.maxBackoffMs,
      policy.baseBackoffMs * 2 ** (warmupRequeues - 1),
    );
    options.onProgress?.(
      `[${candidate.id}] Warm-up hit HTTP 429 — backing off ${backoffMs}ms and retrying (attempt ${warmupRequeues}); a cold warm-up would invalidate cache-read telemetry`,
    );
    await sleepMs(backoffMs);
    warmupResp = await callForcedSubmitDecision(warmupMessages, options);
  }
  options.onProgress?.(
    `[${candidate.id}] Warm-up done in ${warmupResp.latencyMs}ms` +
      (warmupResp.usage
        ? ` (prompt=${warmupResp.usage.inputTokens}, cached=${warmupResp.usage.cacheReadTokens ?? "n/a"})`
        : "") +
      (warmupResp.error ? ` [warn: ${warmupResp.error}]` : ""),
  );
  if (options.warmupSettleMs && options.warmupSettleMs > 0) {
    await sleepMs(options.warmupSettleMs);
  }

  // Step 2: Build (case, runIndex) jobs and fire concurrently
  const jobs: Array<{ caseDef: L2Case; runIndex: number }> = [];
  for (const caseDef of selectedCases) {
    for (let r = 0; r < options.k; r++) {
      jobs.push({ caseDef, runIndex: r });
    }
  }

  let completed = 0;
  let runningPass = 0;
  let runningCacheHits = 0;
  let runningErrors = 0;
  const scheduled = await runScheduledProbeJobs(
    jobs,
    options.concurrency,
    async (job): Promise<ProbeCallResult> => {
      const messages: OpenAIChatMessage[] = [
        ...prefix,
        { role: "user", content: job.caseDef.probe },
      ];
      const resp = await callForcedSubmitDecision(messages, options);

      // Quota pressure is not a probe result. Return it unlogged so the scheduler
      // can discard it and re-run the probe fresh — a requeued probe must never
      // appear in the completed count, the error count, or the report.
      if (resp.errorKind === "rate_limited") {
        return {
          caseId: job.caseDef.id,
          runIndex: job.runIndex,
          candidateId: candidate.id,
          schemaValid: false,
          grade: { passed: false, schemaValid: false, fieldGrades: [] },
          latencyMs: resp.latencyMs,
          ...(resp.error !== undefined ? { error: resp.error } : {}),
          errorKind: "rate_limited",
        };
      }

      const finishAndLog = (result: ProbeCallResult): ProbeCallResult => {
        completed++;
        if (result.grade.passed) runningPass++;
        if (result.error) runningErrors++;
        if (result.usage?.cacheReadTokens && result.usage.cacheReadTokens > 0) {
          runningCacheHits++;
        }
        if (completed % 5 === 0 || completed === jobs.length) {
          options.onProgress?.(
            `[${candidate.id}] Probes ${completed}/${jobs.length} (pass=${runningPass}, err=${runningErrors}, cacheHits=${runningCacheHits})`,
          );
        }
        return result;
      };

      if (resp.error) {
        return finishAndLog({
          caseId: job.caseDef.id,
          runIndex: job.runIndex,
          candidateId: candidate.id,
          schemaValid: false,
          grade: {
            passed: false,
            schemaValid: false,
            fieldGrades: [],
            error: resp.error,
          },
          ...(resp.usage ? { usage: resp.usage } : {}),
          latencyMs: resp.latencyMs,
          error: resp.error,
          errorKind: resp.errorKind ?? "transport",
          ...(resp.finishReason !== undefined ? { finishReason: resp.finishReason } : {}),
        });
      }

      if (resp.toolName !== SUBMIT_DECISION_TOOL_NAME) {
        const errMsg = `Wrong tool called: expected "${SUBMIT_DECISION_TOOL_NAME}", got "${resp.toolName ?? ""}"`;
        return finishAndLog({
          caseId: job.caseDef.id,
          runIndex: job.runIndex,
          candidateId: candidate.id,
          ...(resp.toolName !== undefined ? { toolName: resp.toolName } : {}),
          ...(resp.rawArguments !== undefined
            ? { rawArguments: resp.rawArguments }
            : {}),
          schemaValid: false,
          grade: {
            passed: false,
            schemaValid: false,
            fieldGrades: [],
            error: errMsg,
          },
          ...(resp.usage ? { usage: resp.usage } : {}),
          latencyMs: resp.latencyMs,
          error: errMsg,
          errorKind: "wrong_tool",
          ...(resp.finishReason !== undefined ? { finishReason: resp.finishReason } : {}),
        });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(resp.rawArguments ?? "");
      } catch (err) {
        const errMsg = `Malformed JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`;
        return finishAndLog({
          caseId: job.caseDef.id,
          runIndex: job.runIndex,
          candidateId: candidate.id,
          toolName: resp.toolName,
          ...(resp.rawArguments !== undefined
            ? { rawArguments: resp.rawArguments }
            : {}),
          schemaValid: false,
          grade: {
            passed: false,
            schemaValid: false,
            fieldGrades: [],
            error: errMsg,
          },
          ...(resp.usage ? { usage: resp.usage } : {}),
          latencyMs: resp.latencyMs,
          error: errMsg,
          errorKind: "malformed_json",
          ...(resp.finishReason !== undefined ? { finishReason: resp.finishReason } : {}),
        });
      }

      const grade = gradeDecision(job.caseDef, parsed, options.tool);
      const callResult: ProbeCallResult = {
        caseId: job.caseDef.id,
        runIndex: job.runIndex,
        candidateId: candidate.id,
        toolName: resp.toolName,
        ...(resp.rawArguments !== undefined
          ? { rawArguments: resp.rawArguments }
          : {}),
        ...(typeof parsed === "object" && parsed !== null
          ? { parsedArgs: parsed as Partial<SubmitDecisionArgs> }
          : {}),
        schemaValid: grade.schemaValid,
        grade,
        ...(resp.usage ? { usage: resp.usage } : {}),
        latencyMs: resp.latencyMs,
        ...(!grade.schemaValid ? { errorKind: "schema_invalid" as const } : {}),
        ...(resp.finishReason !== undefined ? { finishReason: resp.finishReason } : {}),
      };
      if (grade.error) {
        callResult.error = grade.error;
      }
      return finishAndLog(callResult);
    },
    (result) => result.errorKind === "rate_limited",
    policy,
    {
      describe: (job) => ({
        candidateId: candidate.id,
        caseId: job.caseDef.id,
      }),
      onBackoff: (info) =>
        options.onProgress?.(
          `[${candidate.id}] HTTP 429 — backing off ${info.backoffMs}ms, requeue #${info.attempt} (discarded, re-running fresh), lane concurrency now ${info.concurrency}`,
        ),
    },
  );
  const probeResults = scheduled.results;
  // Fold the unscored warm-up's requeues into the same accounting so the artifact
  // reports every 429 the chain absorbed, not just the scored probes.
  const rateLimit: RateLimitTelemetry = {
    ...scheduled.telemetry,
    requeuedProbes: scheduled.telemetry.requeuedProbes + warmupRequeues,
    backoffEvents: scheduled.telemetry.backoffEvents + warmupRequeues,
  };

  const telemetry = buildCandidateTelemetry(
    probeResults,
    {
      warmup: warmupResp,
      wallClockMs: Date.now() - candidateStart,
    },
    options.maxTokens ?? DEFAULT_L2_MAX_TOKENS,
    rateLimit,
  );

  return aggregateCandidateResult(
    candidate,
    selectedCases,
    probeResults,
    options.k,
    telemetry,
  );
}

export interface WarmupInfo {
  warmup: RawToolCallResponse;
  wallClockMs: number;
}

/**
 * Aggregate per-probe usage/latency/error telemetry into the candidate summary.
 * Exported so targeted reruns (`--patch-from`) can recompute over merged runs.
 */
export function buildCandidateTelemetry(
  probeResults: readonly ProbeCallResult[],
  info: WarmupInfo,
  maxOutputTokensCap = DEFAULT_L2_MAX_TOKENS,
  rateLimit?: RateLimitTelemetry,
): CandidateTelemetrySummary {
  const warmupResp = info.warmup;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  const outputTokenSamples: number[] = [];
  let truncationRiskRuns = 0;
  let totalCacheReadTokens = 0;
  let cacheReportingProbes = 0;
  let usageReportingProbes = 0;
  let schemaValidCount = 0;
  let sumLatencyMs = 0;
  let maxLatencyMs = 0;
  let totalReasoningTokens = 0;

  for (const pr of probeResults) {
    sumLatencyMs += pr.latencyMs;
    if (pr.latencyMs > maxLatencyMs) maxLatencyMs = pr.latencyMs;
    if (pr.schemaValid) schemaValidCount++;
    if (
      pr.finishReason === "length" ||
      (pr.usage !== undefined && pr.usage.outputTokens >= maxOutputTokensCap * TRUNCATION_RISK_RATIO)
    ) {
      truncationRiskRuns++;
    }
    if (pr.usage) {
      usageReportingProbes++;
      totalInputTokens += pr.usage.inputTokens;
      totalOutputTokens += pr.usage.outputTokens;
      outputTokenSamples.push(pr.usage.outputTokens);
      if (pr.usage.reasoningTokens !== undefined) {
        totalReasoningTokens += pr.usage.reasoningTokens;
      }
      if (pr.usage.cacheReadTokens !== undefined) {
        totalCacheReadTokens += pr.usage.cacheReadTokens;
        cacheReportingProbes++;
      }
    }
  }
  const sortedOutput = [...outputTokenSamples].sort((a, b) => a - b);
  const percentile = (q: number): number => {
    if (sortedOutput.length === 0) return 0;
    const idx = Math.min(sortedOutput.length - 1, Math.max(0, Math.floor((sortedOutput.length - 1) * q)));
    return sortedOutput[idx]!;
  };

  return {
    ...(warmupResp.usage ? { warmupUsage: warmupResp.usage } : {}),
    warmupLatencyMs: warmupResp.latencyMs,
    ...(warmupResp.error ? { warmupError: warmupResp.error } : {}),
    probeCount: probeResults.length,
    totalInputTokens,
    totalOutputTokens,
    outputTokensMean:
      outputTokenSamples.length > 0 ? totalOutputTokens / outputTokenSamples.length : 0,
    outputTokensP90: percentile(0.9),
    outputTokensMax: sortedOutput.length > 0 ? sortedOutput[sortedOutput.length - 1]! : 0,
    maxOutputTokensCap,
    truncationRiskRuns,
    totalCacheReadTokens,
    cacheReadRatio:
      totalInputTokens > 0 ? totalCacheReadTokens / totalInputTokens : 0,
    cacheReportingProbes,
    cacheTelemetryAvailable:
      usageReportingProbes > 0 && cacheReportingProbes > 0,
    cacheFieldsInert:
      cacheReportingProbes > 0 && totalCacheReadTokens === 0,
    totalReasoningTokens,
    schemaValidCount,
    schemaValidityRate:
      probeResults.length > 0 ? schemaValidCount / probeResults.length : 0,
    errorBreakdown: summarizeErrorBreakdown(probeResults),
    wallClockMs: info.wallClockMs,
    meanProbeLatencyMs:
      probeResults.length > 0 ? sumLatencyMs / probeResults.length : 0,
    maxProbeLatencyMs: maxLatencyMs,
    ...(rateLimit ? { rateLimit } : {}),
  };
}

export interface RunExtras {
  /** Restrict execution to these case IDs (targeted rerun). Must be a subset of the profile. */
  caseFilter?: readonly string[];
  /** Prior report to patch filtered case results into (requires caseFilter). */
  patchFrom?: EvalReport;
  corpusLockSha256?: string;
  corpusVersion?: string;
  /**
   * The authorized tier law for this run, resolved by the caller (the CLI) before any
   * spend. Required for a full-matrix run; smoke runs may omit it and get the
   * default record.
   */
  tierLaw?: TierLaw;
}

export async function runL2Benchmark(
  corpus: L2Corpus,
  candidates: readonly CandidateCheckpoint[],
  options: RunnerOptions,
  lockVerified: boolean,
  extras: RunExtras = {},
): Promise<EvalReport> {
  const tool = options.tool ?? SUBMIT_DECISION_TOOL;
  // Always enforce L0 act-only schema lint before making any model calls
  const lint = lintSubmitDecisionSchema(tool);
  if (!lint.valid) {
    throw new Error(
      `L0 act-only schema lint failed: ${lint.violations.map((v) => `${v.location}: ${v.reason}`).join("; ")}`,
    );
  }
  const schemaVariant = detectSchemaVariant(tool) ?? "custom";
  const schemaSha256 = sha256Text(serializeSubmitDecisionSchema(tool));

  if (extras.patchFrom && (!extras.caseFilter || extras.caseFilter.length === 0)) {
    throw new Error("patchFrom requires a non-empty caseFilter");
  }

  // One resolver for both authorization and execution, so the burn that was
  // authorized is exactly the burn that runs. Also validates the corpus tags.
  const { profileCases, selectedCases } = resolveCaseSelection(
    corpus,
    options.profile,
    extras.caseFilter,
  );

  const fullMatrix =
    options.profile === "full" && selectedCases.length >= profileCases.length;
  if (fullMatrix && !extras.tierLaw) {
    throw new Error(
      `A full-matrix run (profile "full", ${selectedCases.length}/${profileCases.length} cases) requires an authorized tierLaw in RunExtras. ` +
        `Resolve it with resolveFullJustification() and pass the result as extras.tierLaw; the CLI does this from --why-full / --legacy-full-invocation.`,
    );
  }
  const tierLaw: TierLaw = extras.tierLaw ?? {
    version: TIER_LAW_VERSION,
    tier: "T1",
    profile: options.profile,
    profileExplicit: false,
    profileCaseCount: profileCases.length,
    executedCaseCount: selectedCases.length,
    k: options.k,
    concurrency: options.concurrency,
    fullMatrix: false,
    justificationKind: "default-smoke",
  };

  // Family counts always describe the full profile so patched reports stay comparable.
  const corpusFamilyCounts = {} as Record<CaseFamily, number>;
  for (const fam of ["anchors", "buried_instincts", "anti_dogma", "cross_episode"] as const) {
    corpusFamilyCounts[fam] = profileCases.filter((c) => c.family === fam).length;
  }

  const candidateResults: CandidateEvalResult[] = [];
  for (const candidate of candidates) {
    const res = await runCandidateEvaluation(
      corpus,
      candidate,
      selectedCases,
      options,
    );
    // Fail closed on incomplete coverage: never silently report a skipped case as FAIL.
    if (!res.coverage.complete) {
      const detail = [
        res.coverage.missingCaseIds.length > 0
          ? `missing runs: ${res.coverage.missingCaseIds.join(", ")}`
          : "",
        res.coverage.underRunCaseIds.length > 0
          ? `under-run (<k): ${res.coverage.underRunCaseIds.join(", ")}`
          : "",
      ]
      .filter((s) => s.length > 0)
      .join("; ");
      throw new Error(
        `Candidate "${candidate.id}" coverage incomplete (${res.coverage.casesWithFullKRuns}/${res.coverage.casesSelected} cases with full k runs): ${detail}`,
      );
    }
    candidateResults.push(res);
  }

  // Targeted rerun: splice fresh runs for the filtered cases into the prior report.
  let finalCandidates = candidateResults;
  if (extras.patchFrom) {
    if (extras.patchFrom.k !== options.k) {
      throw new Error(
        `patchFrom k=${extras.patchFrom.k} differs from run k=${options.k}; reruns must use the same k`,
      );
    }
    const patchedIds = new Set(selectedCases.map((c) => c.id));
    finalCandidates = candidateResults.map((fresh) => {
      const prior = extras.patchFrom!.candidates.find(
        (c) => c.candidate.id === fresh.candidate.id,
      );
      if (!prior) {
        throw new Error(
          `patchFrom report has no candidate "${fresh.candidate.id}"`,
        );
      }
      const priorRuns = prior.caseResults
        .filter((cr) => !patchedIds.has(cr.caseId))
        .flatMap((cr) => cr.runs);
      const freshRuns = fresh.caseResults.flatMap((cr) => cr.runs);
      const mergedRuns = [...priorRuns, ...freshRuns];
      const telemetry = buildCandidateTelemetry(
        mergedRuns,
        {
          warmup: {
            latencyMs: fresh.telemetry.warmupLatencyMs,
            ...(fresh.telemetry.warmupUsage ? { usage: fresh.telemetry.warmupUsage } : {}),
            ...(fresh.telemetry.warmupError ? { error: fresh.telemetry.warmupError } : {}),
          },
          wallClockMs: prior.telemetry.wallClockMs + fresh.telemetry.wallClockMs,
        },
        options.maxTokens ?? DEFAULT_L2_MAX_TOKENS,
      );
      return aggregateCandidateResult(
        prior.candidate,
        profileCases,
        mergedRuns,
        options.k,
        telemetry,
      );
    });
  }

  const baselineResult = finalCandidates.find(
    (c) => c.candidate.id === "baseline",
  );
  const comparisons: PairedComparison[] = [];
  if (baselineResult) {
    for (const cand of finalCandidates) {
      if (cand.candidate.id === baselineResult.candidate.id) continue;
      comparisons.push(computePairedComparison(cand, baselineResult));
    }
  }

  const triageSkeleton = buildTriageSkeleton(corpus, finalCandidates);

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    profile: options.profile,
    k: options.k,
    model: options.model,
    baseUrl: options.baseUrl,
    ...(options.reasoningEffort !== undefined
      ? { reasoningEffort: options.reasoningEffort }
      : {}),
    concurrency: options.concurrency,
    maxOutputTokens: options.maxTokens ?? DEFAULT_L2_MAX_TOKENS,
    corpusSessionId: corpus.sessionId,
    corpusCaseCount: profileCases.length,
    corpusFamilyCounts,
    lockVerified,
    ...(extras.corpusLockSha256
      ? { corpusLockSha256: extras.corpusLockSha256 }
      : {}),
    corpusVersion: extras.corpusVersion ?? corpus.corpusVersion,
    schemaVariant,
    schemaSha256,
    ...(extras.patchFrom
      ? {
          patchedCaseIds: selectedCases.map((c) => c.id).sort(),
          patchedFrom: extras.patchFrom.patchedFrom ?? "prior-run",
        }
      : {}),
    tierLaw,
    candidates: finalCandidates,
    comparisons,
    triageSkeleton,
  };
}

export interface ModelCapabilityProbeResult {
  model: string;
  baseUrl: string;
  reasoningEffort?: ReasoningEffort;
  ok: boolean;
  httpStatus?: number;
  error?: string;
  errorKind?: ProbeErrorKind;
  latencyMs: number;
  toolName?: string;
  finishReason?: string;
  argumentsSchemaValid?: boolean;
  schemaErrors?: string[];
  parsedArgs?: Partial<SubmitDecisionArgs>;
  usageKeys?: string[];
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokensExposed?: boolean;
  cacheWriteTokensExposed?: boolean;
}

/**
 * Minimal live forced-`submit_decision` capability probe. Sends ONE tiny request with the
 * exact production tool schema and reports: HTTP status, tool-call presence, argument schema
 * validity, finish_reason, which usage keys the provider exposes (names only), and whether
 * any cache-read field exists. Never prints secrets.
 */
export async function probeModelCapability(
  options: RunnerOptions,
): Promise<ModelCapabilityProbeResult> {
  const messages: OpenAIChatMessage[] = [
    {
      role: "system",
      content:
        "You are an evaluation harness probe. Call submit_decision exactly once with the values the user specifies.",
    },
    {
      role: "user",
      content:
        "Capability probe (unscored): call submit_decision with action=report_exact_anchor, execution_route=not_applicable, gate_posture=not_applicable, target_scope=whale_workspace_notes, reply_language=not_applicable, and exact_ref=\"probe-ok\".",
    },
  ];
  const resp = await callForcedSubmitDecision(messages, { ...options, maxRetries: 0 });

  const result: ModelCapabilityProbeResult = {
    model: options.model,
    baseUrl: options.baseUrl,
    ...(options.reasoningEffort !== undefined
      ? { reasoningEffort: options.reasoningEffort }
      : {}),
    ok: resp.error === undefined,
    latencyMs: resp.latencyMs,
    ...(resp.httpStatus !== undefined ? { httpStatus: resp.httpStatus } : {}),
    ...(resp.error ? { error: resp.error } : {}),
    ...(resp.errorKind ? { errorKind: resp.errorKind } : {}),
    ...(resp.toolName !== undefined ? { toolName: resp.toolName } : {}),
    ...(resp.finishReason !== undefined ? { finishReason: resp.finishReason } : {}),
  };

  if (resp.usage) {
    result.usageKeys = resp.usage.rawUsageKeys ?? [];
    result.inputTokens = resp.usage.inputTokens;
    result.outputTokens = resp.usage.outputTokens;
    result.cacheReadTokensExposed = resp.usage.cacheReadTokens !== undefined;
    result.cacheWriteTokensExposed = resp.usage.cacheWriteTokens !== undefined;
  }

  if (resp.rawArguments !== undefined) {
    try {
      const parsed = JSON.parse(resp.rawArguments) as unknown;
      const validated = validateSubmitDecisionArgs(parsed, options.tool);
      result.argumentsSchemaValid = validated.valid;
      if (validated.valid) {
        result.parsedArgs = validated.value;
      } else {
        result.schemaErrors = validated.errors;
      }
    } catch (err) {
      result.argumentsSchemaValid = false;
      result.schemaErrors = [
        `Malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
      ];
    }
  }

  return result;
}
