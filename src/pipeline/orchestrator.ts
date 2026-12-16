/**
 * Unified cache-lifecycle-aware two-track compaction orchestrator (design/18, design/19).
 *
 * Implements:
 * - One unified compaction pipeline across warm and cold cache states
 * - Optional warm-prefix `T2-Steer` call emitting typed, strictly clamped `CompactionKnobs`
 * - Zero `primaryLlm` calls on cold wakes (`cacheState === "cold"`)
 * - Fail-fast `HotPrefixIntegrityError` on any pre-compaction prefix mutation
 * - Provenance-bound `scope: "user"` authority + calibrated JEV bipartite user-spec conflict gate
 * - Two-stage blocked Working-Fact belief revision + normalized provenance lint with drop telemetry
 * - Immutable JEV-pinned hard-constraint enforcement & strict shrink invariant
 * - Diagnostic receipt generation and optional JSONL persistence
 */
import {
  allocateNonCollidingInstinctId,
  applySteeredWorkingFactRetirements,
  applyWorkingFactClusterRevisions,
  assertShrinkInvariant,
  buildWorkingFactClusters,
  collapseClusterDuplicates,
  DEFAULT_MAX_EPISODES,
  MAX_APPLIES_WHILE_CHARS,
  MAX_RECHECK_WHEN_CHARS,
  clearMismatchedPremises,
  deduplicateBullets,
  extractDistinctiveLiterals,
  extractLiveSurfaceProvenanceEvidence,
  extractObservedStateNow,
  filterStaleCrossEpisodeDependencies,
  findWorkingFactCandidatePairs,
  lintWorkingFactsProvenance,
  mergeAndEnforceInstinctCap,
  mergeEpisodes,
  mergeExtraNotes,
  mergeWorkingFacts,
  orderAnchorsByDistinctiveness,
  parseCheckpoint,
  pruneCompletedNextSteps,
  rankPinsBySalience,
  remapSteeredFactIds,
  resolveEffectiveMaxInstincts,
  resolveMaxExtraNotesTokens,
  resolveMaxWorkingFactsTokens,
  scopePinnedConstraints,
  serializeCheckpoint,
  type SerializeCheckpointOptions,
} from "../memory/index.js";
import { appendDiagnosticReceiptJsonl, buildDiagnosticReceipt } from "./diagnostics.js";
import { classifyLlmPurpose } from "./llm-client.js";
import { JevScanner, hasSubstantiveTechnicalPayload } from "../jev/index.js";
import { enabledCategorySections, type CheckpointCategorySections } from "../categories/budget.js";
import {
  assembleCategoryOntology,
  buildCategoryAuthoringPrompt,
  buildCategoryEvidenceContext,
  buildCategoryEvidencePool,
  buildCategoryLaneContent,
  parseCategoryAuthoringResponse,
  type ParsedCategoryAuthoring,
} from "../categories/authoring.js";
import {
  isUnresolvedLoop,
  type CategoryOntology,
} from "../categories/ontology.js";
import {
  applyScopeRepromptFixes,
  augmentInstinctLiteralsFromCards,
  buildScopeReprompt,
  buildSessionLiteralTable,
  buildSpanEvidenceIndex,
  buildUuidEvidenceIndex,
  detectSessionHomePrefix,
  enforceUserScopeProvenance,
  lintAndRepairInstinctEvidence,
  lintAndRepairInstinctScopes,
  type UuidEvidenceIndex,
} from "../projection/scope-lint.js";
import {
  extractCardConstraintHints,
  formatTurnOutline,
  serializeStepCardForJev,
} from "../projection/projector.js";
import { boundHeadTail, estimateTextTokens, trimAtBoundary } from "../projection/tokens.js";
import {
  buildColdPass2ConsolidationPrompt,
  buildColdPass2EpisodePrompt,
  buildColdPass2InstinctPrompt,
  buildPass0PriorEpisodesContext,
  buildPass0Prompt,
  buildPass2RecoverPrompt,
  buildWarmPrefixSteeringPrompt,
  formatCardsForPass2,
} from "./prompts.js";
import {
  clampCompactionKnobs,
  computeSeqRanges,
  countBlockedPinMutations,
  countBorderlinePromotions,
  extractJsonObject,
  isSmallClosedEpisode,
  parseEpisodeSummaryResponse,
  parseInstinctsResponse,
  parsePass0Ontology,
  parseScopedNextSteps,
  parseSteeringKnobsResponse,
  repairTruncatedJsonObject,
  verifyExactRefs,
  type ExactRefVerification,
} from "./parsers.js";
import { AUTHORING_MAX_OUTPUT_TOKENS, TRUNCATION_RISK_RATIO } from "../types.js";
import type {
  ArchivedWorkingFact,
  CacheLifecyclePolicy,
  CacheState,
  CheckpointManifest,
  CompactionDiagnosticReceipt,
  CompactionKnobs,
  CompactionPlan,
  CompactionResult,
  CompactionSteeringResult,
  DiagnosticTriggerKind,
  DshMessage,
  DshUsage,
  EditStalenessEvent,
  EpisodeRecord,
  ExtraNoteRecord,
  InstinctMergeStats,
  InstinctRecord,
  JevUsageStats,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmOutputTelemetry,
  ModelRoute,
  OrchestratorOptions,
  Pass0Ontology,
  Pass1ScanResult,
  Pass3SkipReason,
  PinnedConstraint,
  ProjectedSpan,
  SeqRange,
  StepCard,
  SupersededInstinctAudit,
  SupersessionDecision,
  WorkingFactCluster,
  WorkingFactClusterDecision,
  WorkingFactEpistemicTombstone,
  WorkingFactLintDropSummary,
  WorkingFactRecord,
} from "../types.js";

// Re-export parser & client helpers that callers/tests historically imported from orchestrator
export {
  classifyLlmPurpose,
  countBlockedPinMutations,
  isSmallClosedEpisode,
  parseScopedNextSteps,
  repairTruncatedJsonObject,
  verifyExactRefs,
  type ExactRefVerification,
};

const STEERING_T2_MAX_OUTPUT_TOKENS = 4_096;
const MAX_RECEIPT_LINT_DROPS = 10;

export const DEFAULT_POLICY: CacheLifecyclePolicy = {
  provider: "magpie-anthropic",
  model: "zcode/GLM-5.4",
  cacheTtlMs: 120 * 60_000,
  idleLeadMs: 15 * 60_000,
  pass3SafetyMarginMs: 2 * 60_000,
  idleFloorTokens: 60_000,
  pressureTokens: 160_000,
  activeRetainTokens: 28_000,
  idleRetainTokens: 10_000,
  coldSummarizer: {
    provider: "magpie",
    model: "zcode/GLM-5.3-Flash",
  },
  coldWakeTimeoutMs: 45_000,
  hotFallbackWorkBudgetMs: 360_000,
  steering: "auto",
  maxInstincts: 25,
  maxEpisodes: DEFAULT_MAX_EPISODES,
  maxCheckpointTokens: 10_000,
  maxPinTokens: 300,
  maxTotalPinTokens: 1_000,
  maxPass3OutputTokens: 800,
};

function telemetryFor(
  request: LlmGenerateRequest,
  response: LlmGenerateResponse,
): LlmOutputTelemetry {
  const maxTokens = request.maxTokens ?? AUTHORING_MAX_OUTPUT_TOKENS;
  const outputTokens = response.usage?.outputTokens;
  return {
    purpose: request.purpose,
    maxTokens,
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(response.finishReason !== undefined ? { finishReason: response.finishReason } : {}),
    truncationRisk:
      response.finishReason === "length" ||
      (outputTokens !== undefined && outputTokens >= maxTokens * TRUNCATION_RISK_RATIO),
  };
}

export class HotPrefixIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HotPrefixIntegrityError";
  }
}

export interface LifecycleTriggerInput {
  currentTokens: number;
  lastActivityTime: number;
  now: number;
  delegationDepth?: number;
  isContextOverflow?: boolean;
  policy?: Partial<CacheLifecyclePolicy>;
}

/**
 * Determine whether and how to trigger compaction based on cache warmth, idle time,
 * delegation depth, and token thresholds.
 */
export function selectCompactionPlan(input: LifecycleTriggerInput): CompactionPlan {
  const policy: CacheLifecyclePolicy = { ...DEFAULT_POLICY, ...input.policy };
  const idleMs = Math.max(0, input.now - input.lastActivityTime);
  const delegationDepth = input.delegationDepth ?? 0;

  if (input.isContextOverflow) {
    const cacheState: CacheState = idleMs >= policy.cacheTtlMs ? "cold" : "warm";
    return {
      shouldCompact: true,
      trigger: "context-overflow",
      cacheState,
      retainTokens: policy.activeRetainTokens,
      transactionOwner: "current-turn",
      stability: "whole-surface",
      reason: `Context overflow recovery in ${cacheState} cache state (idle=${idleMs}ms).`,
    };
  }

  // Cold wake: cache has already expired.
  if (idleMs >= policy.cacheTtlMs) {
    const shouldCompact = input.currentTokens >= policy.idleFloorTokens;
    return {
      shouldCompact,
      trigger: "cold-wake",
      cacheState: "cold",
      retainTokens: policy.activeRetainTokens,
      transactionOwner: "current-turn",
      stability: "whole-surface",
      reason: shouldCompact
        ? `Cache expired (idle=${idleMs}ms >= ttl=${policy.cacheTtlMs}ms); skipping warm steering.`
        : `Cache expired but surface (${input.currentTokens} tok) is below idleFloorTokens (${policy.idleFloorTokens}).`,
    };
  }

  // Pre-TTL idle: cache is still warm, approaching expiry. Root sessions only.
  if (idleMs >= policy.cacheTtlMs - policy.idleLeadMs) {
    const isRoot = delegationDepth === 0;
    const shouldCompact = isRoot && input.currentTokens >= policy.idleFloorTokens;
    return {
      shouldCompact,
      trigger: "pre-ttl-idle",
      cacheState: "warm",
      retainTokens: policy.idleRetainTokens,
      transactionOwner: null,
      stability: "selected-span",
      reason: !isRoot
        ? `Skipping pre-TTL idle compaction for delegated session (depth=${delegationDepth}).`
        : shouldCompact
          ? `Pre-TTL idle window (idle=${idleMs}ms); running warm-steered idle compaction with tight retainTokens=${policy.idleRetainTokens}.`
          : `Pre-TTL idle window but surface (${input.currentTokens} tok) is below idleFloorTokens (${policy.idleFloorTokens}).`,
    };
  }

  // Hot burst: never mutate prefix below pressureTokens.
  const shouldCompact = input.currentTokens >= policy.pressureTokens;
  return {
    shouldCompact,
    trigger: "hot-burst",
    cacheState: "warm",
    retainTokens: policy.activeRetainTokens,
    transactionOwner: "current-turn",
    stability: "whole-surface",
    reason: shouldCompact
      ? `Hot burst pressure ceiling reached (${input.currentTokens} >= ${policy.pressureTokens}).`
      : `Hot burst below pressureTokens (${input.currentTokens} < ${policy.pressureTokens}); preserving warm prefix untouched.`,
  };
}

/**
 * Resolve the `{ provider, model }` route for a given LLM purpose under `policy.categoryModels`.
 * Omitted tiers fall back to the session route (`T2`) or `coldSummarizer` (`T3`/`T4`).
 */
export function resolveCategoryModelRoute(
  purpose: LlmGenerateRequest["purpose"],
  policy: CacheLifecyclePolicy,
): ModelRoute {
  const category = classifyLlmPurpose(purpose);
  switch (category) {
    case "T2":
      return policy.categoryModels?.prefix ?? { provider: policy.provider, model: policy.model };
    case "T3":
      return policy.categoryModels?.summary ?? policy.coldSummarizer;
    case "T4":
      return policy.categoryModels?.reasoning ?? policy.coldSummarizer;
  }
}

/** Abort-safe async semaphore used to bound concurrent cold authoring LLM calls. */
class AsyncSemaphore {
  private available: number;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    cleanup?: () => void;
  }> = [];

  constructor(maxConcurrent: number) {
    this.available = maxConcurrent;
  }

  async run<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    await this.acquire(signal);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("Aborted"));
    }
    if (this.available > 0) {
      this.available -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: {
        resolve: () => void;
        reject: (err: unknown) => void;
        cleanup?: () => void;
      } = { resolve, reject };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(signal.reason ?? new Error("Aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.waiters.push(waiter);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next.cleanup?.();
      next.resolve();
    } else {
      this.available += 1;
    }
  }
}

function mergeJevUsageStats(
  target: JevUsageStats | undefined,
  addition: JevUsageStats | undefined,
): JevUsageStats | undefined {
  if (!addition) return target;
  if (!target) return { ...addition };
  return {
    inputTokens: target.inputTokens + addition.inputTokens,
    outputTokens: target.outputTokens + addition.outputTokens,
    totalTokens: target.totalTokens + addition.totalTokens,
    reportedCalls: target.reportedCalls + addition.reportedCalls,
    ...(target.model ?? addition.model ? { model: (target.model ?? addition.model)! } : {}),
  };
}

/**
 * Build a wire-identical hot-cache `LlmGenerateRequest` mirroring `session.requestHeader().config`
 * (`reasoningEffort`, `temperature`, `tools`, `toolHistory`, `system`, `sessionId`) and the
 * **full live surface prefix** (`[system, ...allSurfaceNodes]`). DSH tool-result prune-replacement
 * stubs are part of that live surface and are replayed verbatim; only a `pruned` node that lacks a
 * DSH replacement record (`replacementSourceSeqs`) is treated as an in-place prefix mutation.
 */
export function buildHotPrefixRequest(
  span: ProjectedSpan,
  policy: CacheLifecyclePolicy,
  trailingPrompt: string,
  purpose: "steering-t2" | "pass3-hot" | "diag-critique",
  maxTokens: number,
  signal?: AbortSignal,
  reasoningEffortOverride?: string,
): LlmGenerateRequest {
  const mutatedNode = span.liveSurfacePrefix.find(
    (n) => n.pruned && (n.replacementSourceSeqs === undefined || n.replacementSourceSeqs.length === 0),
  );
  if (mutatedNode) {
    throw new HotPrefixIntegrityError(
      `Hot-cache prefix violated: surface node seq ${mutatedNode.seq} was pruned without a DSH replacement record prior to ${purpose}.`,
    );
  }

  const header = span.latestRequestHeader;
  const cfg = header?.config;

  const systemParts: string[] = [];
  const messages: DshMessage[] = [];
  for (const node of span.liveSurfacePrefix) {
    if (node.message.role === "system") {
      for (const block of node.message.content) {
        if (block.type === "text" && typeof block.text === "string") {
          systemParts.push(block.text);
        }
      }
    } else {
      messages.push(node.message);
    }
  }

  // Append the compaction / diagnostic prompt after the full live surface prefix
  // so tail `cache_control` breakpoints remain byte-for-byte intact.
  messages.push({
    role: "user",
    content: [{ type: "text", text: trailingPrompt }],
  });

  const t2Route = resolveCategoryModelRoute(purpose, policy);
  const req: LlmGenerateRequest = {
    provider: policy.categoryModels?.prefix ? t2Route.provider : (cfg?.provider ?? t2Route.provider),
    model: policy.categoryModels?.prefix ? t2Route.model : (cfg?.model ?? t2Route.model),
    messages,
    maxTokens,
    sessionId: span.sessionId,
    purpose,
  };
  if (systemParts.length > 0) req.system = systemParts.join("\n\n");
  if (header?.tools) req.tools = header.tools;
  if (header?.toolHistory !== undefined) req.toolHistory = header.toolHistory;
  const effReasoning = reasoningEffortOverride ?? cfg?.reasoningEffort;
  if (effReasoning !== undefined) req.reasoningEffort = effReasoning;
  if (cfg?.temperature !== undefined) req.temperature = cfg.temperature;
  if (signal) req.signal = signal;

  return req;
}


// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export class OntoCompactOrchestrator {
  private readonly policy: CacheLifecyclePolicy;
  private readonly jevScanner: JevScanner;
  private readonly primaryLlm: LlmClient;
  private readonly coldLlm: LlmClient;
  private readonly now: () => number;
  private readonly diagnosticsJsonlPath?: string;
  private readonly authorConcurrency?: number;

  constructor(options: OrchestratorOptions) {
    this.policy = { ...DEFAULT_POLICY, ...options.policy };
    this.primaryLlm = options.primaryLlm;
    this.coldLlm = options.coldLlm;
    this.now = options.now ?? (() => Date.now());
    if (options.diagnosticsJsonlPath) {
      this.diagnosticsJsonlPath = options.diagnosticsJsonlPath;
    }
    if (options.authorConcurrency !== undefined) {
      if (!Number.isInteger(options.authorConcurrency) || options.authorConcurrency < 1) {
        throw new Error(
          `OntoCompactOrchestrator: authorConcurrency must be a positive integer (got ${options.authorConcurrency})`,
        );
      }
      this.authorConcurrency = options.authorConcurrency;
    }
    this.jevScanner = new JevScanner({
      ...(options.judgeBackend ? { judgeBackend: options.judgeBackend } : {}),
      ...(options.jevFailClosed ? { failClosed: true } : {}),
      concurrency: options.jevConcurrency ?? 4,
      timeoutMs: options.jevTimeoutMs ?? 30_000,
      maxPinTokens: this.policy.maxPinTokens,
      maxTotalPinTokens: this.policy.maxTotalPinTokens,
      // WS-C0: lane flags flow from policy; absent means every category predicate stays off.
      ...(this.policy.categorySections ? { categorySections: this.policy.categorySections } : {}),
      ...(this.policy.jevProbes ? { jevProbes: this.policy.jevProbes } : {}),
    });
  }

  /**
   * WS-C0: the policy-derived serializer options. Every category field is omitted at default
   * policy, so a default compaction hands `serializeCheckpoint` exactly what it received before
   * the scaffolding and the output is byte-identical.
   */
  private serializeOptions(extra: {
    homePrefix?: string | undefined;
    uuidIndex?: UuidEvidenceIndex | undefined;
    maxWorkingFactsTokens?: number | undefined;
    workingFactSteering?: SerializeCheckpointOptions["workingFactSteering"];
    onWorkingFactsTrim?: (stats: { demotedToPointer: number; trimmed: number }) => void;
    instinctRankingContext?: SerializeCheckpointOptions["instinctRankingContext"];
    currentTurn?: number | undefined;
    currentSeq?: number | undefined;
  }): SerializeCheckpointOptions {
    return {
      ...extra,
      ...(this.policy.categoryBudget ? { categoryBudget: this.policy.categoryBudget } : {}),
      ...(this.policy.categorySections ? { categorySections: this.policy.categorySections } : {}),
      ...(this.policy.enforceCategoryCeilings ? { enforceCategoryCeilings: true } : {}),
      ...(this.policy.measureCategorySpend ? { measureCategorySpend: true } : {}),
      ...(this.policy.extraNotes === true
        ? {
            extraNotes: true as const,
            maxExtraNotesTokens: resolveMaxExtraNotesTokens(
              this.policy.maxCheckpointTokens,
              this.policy.maxExtraNotesTokens,
            ),
          }
        : {}),
      ...(this.policy.workingFacts === true
        ? {
            workingFacts: true as const,
            maxWorkingFactsTokens:
              extra.maxWorkingFactsTokens ??
              resolveMaxWorkingFactsTokens(
                this.policy.maxCheckpointTokens,
                this.policy.maxWorkingFactsTokens,
              ),
          }
        : {}),
    };
  }

  async compact(
    span: ProjectedSpan,
    options: {
      cacheState?: CacheState;
      triggerKind?: DiagnosticTriggerKind;
      retainedTailTokens?: number;
      projectLatencyMs?: number;
      compactionId?: string;
      parentCompactionId?: string;
      /** Optional test seam to simulate a wire-prefix config divergence for L0 alert checks. */
      simulatePrefixConfigMismatch?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<CompactionResult> {
    const startedAt = Date.now();
    const cacheState: CacheState = options.cacheState ?? "cold";
    const signal = options.signal;
    const triggerKind: DiagnosticTriggerKind =
      options.triggerKind ?? (cacheState === "warm" ? "hot_burst" : "cold_wake");
    const idleElapsedMs = Math.max(0, this.now() - span.lastActivityTime);
    const predictedCacheState: CacheState = cacheState;

    const primaryLlmRequests: LlmGenerateRequest[] = [];
    const coldLlmRequests: LlmGenerateRequest[] = [];
    const llmOutputTelemetry: LlmOutputTelemetry[] = [];
    const recordOutputTelemetry = (
      request: LlmGenerateRequest,
      response: LlmGenerateResponse,
    ): void => {
      llmOutputTelemetry.push(telemetryFor(request, response));
    };
    const coldSemaphore =
      this.authorConcurrency !== undefined ? new AsyncSemaphore(this.authorConcurrency) : undefined;
    const coldLlm: LlmClient = {
      generate: async (request: LlmGenerateRequest): Promise<LlmGenerateResponse> => {
        const exec = async (): Promise<LlmGenerateResponse> => {
          const response = await this.coldLlm.generate(request);
          recordOutputTelemetry(request, response);
          return response;
        };
        return coldSemaphore ? coldSemaphore.run(request.signal, exec) : exec();
      },
    };

    const priorManifest: CheckpointManifest = span.priorCheckpointText
      ? parseCheckpoint(span.priorCheckpointText, {
          ...(span.priorCheckpointManifest !== undefined
            ? { manifest: span.priorCheckpointManifest }
            : {}),
          // WS-C0: a lane is read back only while its policy flag is on.
          ...(this.policy.categorySections
            ? { categorySections: this.policy.categorySections }
            : {}),
        }).manifest
      : {
          schemaVersion: 2,
          episodes: [],
          instincts: [],
          pinnedConstraints: [],
        };

    // Fast-path for zero-card checkpoint-only spans (`span.cards.length === 0` with a prior
    // checkpoint): no new step cards exist to classify or summarize, so carry forward
    // `priorManifest` directly without burning Pass 0 / Pass 1 / Pass 2 LLM or JEV calls.
    if (span.cards.length === 0 && span.priorCheckpointText !== undefined) {
      signal?.throwIfAborted();
      const commitStarted = Date.now();
      const checkpoint = serializeCheckpoint(
        priorManifest,
        this.policy.maxCheckpointTokens,
        this.serializeOptions({}),
      );
      assertShrinkInvariant(checkpoint.tokenCount, span.shadowedRouteTokenCount);
      const commitLatencyMs = Date.now() - commitStarted;
      const totalLatencyMs = Date.now() - startedAt;

      const emptyScan: Pass1ScanResult = {
        stage1A: new Map(),
        stage1B: new Map(),
        keptCardIds: [],
        droppedCardIds: [],
        instinctCardIds: [],
        episodeBuckets: new Map(),
        pinnedConstraints: [],
        borderlineCards: [],
        stats: {
          totalCalls: 0,
          stage1ACalls: 0,
          stage1BCalls: 0,
          supersessionCalls: 0,
          totalQuestions: 0,
          totalLatencyMs: 0,
          stage1ALatencyMs: 0,
          stage1BLatencyMs: 0,
          maxBatchQuestions: 0,
          maxBatchStateTokens: 0,
          usedFallback: false,
          windowFailures1A: 0,
          windowFailures1B: 0,
        },
      };
      const carriedOntology: Pass0Ontology = {
        episodes: priorManifest.episodes.map((e) => ({
          id: e.id,
          title: e.title,
          inclusionCriteria: "",
          status: e.status,
        })),
        priorEpisodeUpdates: [],
        instinctGuidance: "",
        cacheState,
      };
      const instinctMergeStats: InstinctMergeStats = {
        candidates: 0,
        dedupMerges: 0,
        dedupMergesWithinChunk: 0,
        dedupMergesCrossChunk: 0,
        consolidationGroupsApplied: 0,
        consolidationRejected: false,
        resurrectionBlocked: 0,
        supersession: { stillValid: 0, narrowed: 0, superseded: 0 },
        evicted: [],
        activeWithPremise: checkpoint.manifest.instincts.filter((i) => i.appliesWhile).length,
        activeWithRecheck: checkpoint.manifest.instincts.filter((i) => i.recheckWhen).length,
        activeWithExactRefs: checkpoint.manifest.instincts.filter((i) => (i.exactRefs?.length ?? 0) > 0).length,
        exactRefsVerified: checkpoint.manifest.instincts.reduce((s, i) => s + (i.exactRefs?.length ?? 0), 0),
        exactRefsRejected: 0,
        candidateCardsTotal: 0,
        candidateCardsCovered: 0,
      };
      const retainedTailTokens =
        options.retainedTailTokens ??
        (triggerKind === "pre_ttl_idle"
          ? this.policy.idleRetainTokens
          : this.policy.activeRetainTokens);
      const pass3SkipReason: Pass3SkipReason =
        cacheState === "cold" ? "cold_mode" : "unified_steered";
      const ttlHeadroomMs = Math.max(0, this.policy.cacheTtlMs - idleElapsedMs);
      const fastSteering: CompactionSteeringResult = {
        status:
          cacheState === "cold"
            ? "skipped_cold"
            : this.policy.steering === "off"
              ? "disabled"
              : "skipped_cold",
        appliedKnobs: {},
      };

      const receipt = buildDiagnosticReceipt({
        sessionId: span.sessionId,
        ...(options.compactionId ? { compactionId: options.compactionId } : {}),
        ...(options.parentCompactionId ? { parentCompactionId: options.parentCompactionId } : {}),
        cacheState,
        outcome: "committed",
        triggerKind,
        idleElapsedMs,
        predictedCacheState,
        ...(options.simulatePrefixConfigMismatch ? { prefixConfigMismatch: true } : {}),
        ttlHeadroomMs,
        pass3SkipReason,
        latenciesMs: {
          project: options.projectLatencyMs ?? 0,
          steering: 0,
          pass0: 0,
          jev_1a: 0,
          jev_1b: 0,
          pass2: 0,
          pass3: 0,
          commit: commitLatencyMs,
          total: totalLatencyMs,
          blockingPreStepMs: triggerKind === "pre_ttl_idle" ? 0 : totalLatencyMs,
        },
        span,
        scan: emptyScan,
        checkpoint,
        pass2InputTokens: 0,
        pass2OutputTokens: 0,
        llmOutputTelemetry,
        retainedTailTokens,
        pass3AdditiveAnchored: 0,
        pass3AdditiveProvisional: 0,
        crossEpisodeDependenciesAdded: checkpoint.manifest.crossEpisodeDependencies?.length ?? 0,
        borderlineCardsPromoted: 0,
        activeNextStepsCount: checkpoint.manifest.activeNextSteps?.length ?? 0,
        blockedPinnedConstraintMutations: 0,
        instinctLifecycle: {
          ...instinctMergeStats,
          pinScoping: {
            global: checkpoint.manifest.pinnedConstraints.filter((p) => (p.scope ?? "global") === "global").length,
            episodeOpen: checkpoint.manifest.pinnedConstraints.filter((p) => p.scope === "episode" && p.text.trim().length > 0).length,
            episodeClosedDemoted: checkpoint.manifest.pinnedConstraints.filter((p) => p.scope === "episode" && p.text.trim().length === 0).length,
            expiredDemoted: 0,
          },
          nextStepsDroppedClosed: 0,
          crossEpisodePathDependenciesAdded: 0,
          recoveryCalls: 0,
          recoveryInstinctsAdded: 0,
          uncoveredHighValue: [],
        },
        steering: fastSteering,
      });
      if (this.diagnosticsJsonlPath) {
        appendDiagnosticReceiptJsonl(this.diagnosticsJsonlPath, receipt);
      }
      const fastResult: CompactionResult = {
        cacheState,
        checkpoint,
        ontology: carriedOntology,
        scan: emptyScan,
        supersession: [],
        evictedInstincts: [],
        supersededInstincts: priorManifest.supersededInstincts ?? [],
        instinctMergeStats,
        steering: fastSteering,
        pass3Executed: false,
        pass3SkippedReason: pass3SkipReason,
        blockedPinnedConstraintMutations: 0,
        primaryLlmRequests,
        coldLlmRequests,
        shadowedRouteTokenCount: span.shadowedRouteTokenCount,
        framedSummaryTokenCount: checkpoint.tokenCount,
        durationMs: totalLatencyMs,
        diagnosticReceipt: receipt,
      };
      return fastResult;
    }

    // Reserve all IDs already carried in `priorManifest` (active + superseded) so C2+ compactions
    // allocate strictly non-colliding IDs for newly distilled instincts while C1 preserves
    // `INST-C<chunk>-<nn>` formatting unchanged.
    const reservedInstinctIds = new Set<string>([
      ...priorManifest.instincts.map((i) => i.id),
      ...(priorManifest.supersededInstincts ?? []).map((s) => s.id),
    ]);
    const priorChunkOffset = [...reservedInstinctIds].reduce((max, id) => {
      const m = /^INST-C(\d+)-/.exec(id);
      return m ? Math.max(max, Number(m[1])) : max;
    }, 0);

    const currentTurn = span.cards.reduce((m, c) => Math.max(m, c.turn), 0);
    const currentSeq = span.span.end;
    const cardsById = new Map(span.cards.map((c) => [c.cardId, c]));

    // Iteration-2 deterministic authoring support (no model cost): the session-level
    // distinctive-literal table and the evidenced absolute home prefix. Both are computed
    // once over the span's own cards — extraction only. The literal table feeds the
    // authoring-time preservation backstop; the home prefix drives canonical path form.
    const homePrefix = detectSessionHomePrefix(span.cards);
    const sessionLiteralTable = buildSessionLiteralTable(span.cards, 2, homePrefix);
    // Iteration-3: the dashed-UUID evidence index for longest-form-wins prefix repair.
    // Same extraction-only discipline: the index records which dashed UUIDs the session
    // evidences and which bare hex tokens stand independently, so serialization can expand
    // truncated UUID prefixes back to their evidenced full form without ever inventing.
    const uuidIndex = buildUuidEvidenceIndex(span.cards);

    // =========================================================================
    // Front-end Steering (`T2-Steer`, design/19) — Warm prefix only
    // =========================================================================
    let hotPrefixRefRequest: LlmGenerateRequest | undefined;
    let steeringResult: CompactionSteeringResult;
    const steeringStarted = Date.now();
    if (cacheState === "cold") {
      steeringResult = { status: "skipped_cold", appliedKnobs: {} };
    } else if (this.policy.steering === "off") {
      steeringResult = { status: "disabled", appliedKnobs: {} };
    } else {
      const steeringPrompt = buildWarmPrefixSteeringPrompt(
        span,
        priorManifest,
        this.policy.workingFacts === true,
        this.policy.extraNotes === true,
      );
      const steerReq = buildHotPrefixRequest(
        span,
        this.policy,
        steeringPrompt,
        "steering-t2",
        STEERING_T2_MAX_OUTPUT_TOKENS,
        signal,
        undefined,
      );
      hotPrefixRefRequest = steerReq;
      primaryLlmRequests.push(steerReq);
      try {
        const steerRes = await this.primaryLlm.generate(steerReq);
        recordOutputTelemetry(steerReq, steerRes);
        const rawKnobs = parseSteeringKnobsResponse(steerRes.text);
        const latencyMs = Date.now() - steeringStarted;
        if (rawKnobs === undefined) {
          steeringResult = {
            status: "fallback_neutral",
            appliedKnobs: {},
            fallbackReason: "invalid_json",
            latencyMs,
            ...(steerRes.usage ? { usage: steerRes.usage } : {}),
          };
        } else {
          const appliedKnobs = clampCompactionKnobs(
            rawKnobs,
            span,
            priorManifest,
            this.policy,
          );
          steeringResult = {
            status: "applied",
            appliedKnobs,
            latencyMs,
            ...(steerRes.usage ? { usage: steerRes.usage } : {}),
          };
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        steeringResult = {
          status: "fallback_neutral",
          appliedKnobs: {},
          fallbackReason:
            err instanceof Error
              ? `${err.name}: ${err.message.slice(0, 140)}`
              : "steering_error",
          latencyMs: Date.now() - steeringStarted,
        };
      }
    }
    const appliedKnobs: CompactionKnobs = steeringResult.appliedKnobs;
    const steeringLatencyMs = steeringResult.latencyMs ?? 0;

    // =========================================================================
    // Pass 0 — Unified compact ontology generation (conditioned on steering knobs)
    // =========================================================================
    const pass0Started = Date.now();
    const priorEpisodesText = buildPass0PriorEpisodesContext(
      priorManifest.episodes,
      priorManifest.activeNextSteps,
    );

    const pass0Prompt = buildPass0Prompt(priorEpisodesText, appliedKnobs);
    const outlineForPass0 = formatTurnOutline(span.turnOutline, 6_000);
    const pass0Route = resolveCategoryModelRoute("pass0-cold", this.policy);
    const pass0Req: LlmGenerateRequest = {
      provider: pass0Route.provider,
      model: pass0Route.model,
      system:
        "You design structured episode ontologies for DSH session compaction. Return strict JSON only.",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `${pass0Prompt}\n\n## Chronological Turn Outline (${span.cards.length} steps, seq ${span.span.start}..${span.span.end})\n${outlineForPass0}`,
            },
          ],
        },
      ],
      maxTokens: AUTHORING_MAX_OUTPUT_TOKENS,
      reasoningEffort: "low",
      temperature: 0.1,
      sessionId: span.sessionId,
      purpose: "pass0-cold",
      ...(signal ? { signal } : {}),
    };
    coldLlmRequests.push(pass0Req);
    const pass0Res = await coldLlm.generate(pass0Req);
    const pass0Text = pass0Res.text;
    const pass0Usage: DshUsage | undefined = pass0Res.usage;
    const pass0LatencyMs = Date.now() - pass0Started;

    const ontology = parsePass0Ontology(pass0Text, span, priorManifest.episodes, cacheState);
    // Apply clamped warm-session candidateCloseIds as advisory closure proposals so Pass-2 and
    // independent JEV closureVerification audit them (never bypassing JEV).
    if (appliedKnobs.candidateCloseIds && appliedKnobs.candidateCloseIds.length > 0) {
      const closeSet = new Set(appliedKnobs.candidateCloseIds);
      for (const ep of ontology.episodes) {
        if (closeSet.has(ep.id)) ep.status = "closed";
      }
      for (const upd of ontology.priorEpisodeUpdates) {
        if (closeSet.has(upd.id)) upd.status = "closed";
      }
    }

    // =========================================================================
    // Pass 1 — Two-stage batched JEV scan + `prioritySeqs` boost (design/19)
    // =========================================================================
    const scan = await this.jevScanner.scanCards(span.cards, ontology, signal);

    const prioritySeqSet = new Set(appliedKnobs.prioritySeqs ?? []);
    const priorityPaths = (appliedKnobs.activeArtifactPaths ?? [])
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p.length >= 3);
    const priorityCardIds = new Set<string>();
    if (prioritySeqSet.size > 0 || priorityPaths.length > 0) {
      let pathMatchedCount = 0;
      for (const card of span.cards) {
        let matched = false;
        for (const seq of prioritySeqSet) {
          if (seq >= card.seqRange.start && seq <= card.seqRange.end) {
            priorityCardIds.add(card.cardId);
            matched = true;
            break;
          }
        }
        if (!matched && priorityPaths.length > 0 && pathMatchedCount < 12) {
          const hay = [
            card.assistantText,
            ...(card.toolCalls ?? []).map((t) => `${t.name} ${t.argsPreview}`),
            ...(card.toolOutputs ?? []).map((t) => `${t.toolName ?? ""} ${t.preview}`),
          ]
            .join(" ")
            .toLowerCase();
          if (priorityPaths.some((p) => hay.includes(p))) {
            priorityCardIds.add(card.cardId);
            pathMatchedCount += 1;
          }
        }
      }
      // Guarantee every `prioritySeq` / `activeArtifactPaths` card reaches an episode bucket in Pass-2 even if Stage 1A dropped it.
      const defaultEpId =
        ontology.episodes.find((e) => e.status !== "closed")?.id ?? ontology.episodes[0]?.id;
      for (const cid of priorityCardIds) {
        const alreadyInBucket = [...scan.episodeBuckets.values()].some((ids) => ids.includes(cid));
        if (!alreadyInBucket && defaultEpId) {
          const epId = scan.stage1B.get(cid)?.episodeId ?? defaultEpId;
          const bucket = scan.episodeBuckets.get(epId) ?? [];
          bucket.push(cid);
          scan.episodeBuckets.set(epId, bucket);
        }
      }
    }

    // Combine prior + newly pinned constraints without premature raw-probability eviction
    // (design/16 Rule J1: `scopePinnedConstraints` + `rankPinsBySalience` enforce `maxTotalPinTokens`
    // AFTER episode statuses finalize so closed/expired C1 pins never evict live C2 constraints).
    const immutablePins = deduplicatePinsBySeq(
      priorManifest.pinnedConstraints,
      scan.pinnedConstraints,
    );

    // =========================================================================
    // Pass 2 — Single unified decomposed synthesis (`T3` episodes + `T4` instincts)
    // =========================================================================
    const pass2Started = Date.now();
    const ttlHeadroomBeforePass2Ms =
      span.lastActivityTime + this.policy.cacheTtlMs - this.now();

    let pass2InputTokens = 0;
    let pass2OutputTokens = 0;
    const blockedPinnedConstraintMutations = 0;

    let summarizedEpisodes: EpisodeRecord[] = [];
    let distilledInstincts: InstinctRecord[] = [];
    let crossEpisodeDependencies: string[] = [
      ...(priorManifest.crossEpisodeDependencies ?? []),
    ];
    let activeNextSteps: string[] = [];
    let nextStepsDroppedClosed = 0;

    // M2 bookkeeping (out-of-band only; never enters the checkpoint).
    const refStats = { verified: 0, rejected: 0 };
    const resolveSeqTurn = (seq: number): number | undefined => {
      const hit = span.cards.find((c) => seq >= c.seqRange.start && seq <= c.seqRange.end);
      return hit?.turn;
    };
    const seqToCard = (seq: number): StepCard | undefined =>
      span.cards.find((c) => seq >= c.seqRange.start && seq <= c.seqRange.end);
    let consolidationGroups: string[][] | undefined;
    let consolidationRejected = false;
    let recoveryCalls = 0;
    let recoveryInstinctsAdded = 0;
    const authoredExtraNotes: ExtraNoteRecord[] = [];
    const authoredWorkingFacts: WorkingFactRecord[] = [];
    let closureVerificationCalls = 0;
    let closuresReopened = 0;
    let instinctConsolidationCalls = 0;
    let extraNotesPruneCalls = 0;
    let workingFactsDemotedToPointer = 0;
    let workingFactsTrimmed = 0;
    let workingFactsRetired = 0;
    let workingFactsLintDropped = 0;
    let workingFactsLintDrops: WorkingFactLintDropSummary[] = [];
    let userScopeDowngrades = 0;
    let userSpecConflictsDropped = 0;
    let workingFactsBeliefRevisionCalls = 0;
    let workingFactsBeliefArchived = 0;
    let instinctPremiseProbs = new Map<string, number>();
    const noteJev = (res: {
      calls: number;
      questions?: number;
      latencyMs: number;
      usage?: JevUsageStats;
    }): void => {
      scan.stats.totalCalls += res.calls;
      scan.stats.totalQuestions += res.questions ?? 0;
      scan.stats.totalLatencyMs += res.latencyMs;
      const merged = mergeJevUsageStats(scan.stats.usage, res.usage);
      if (merged) scan.stats.usage = merged;
    };

    const runUnifiedPass2 = async (): Promise<void> => {
      const activeEpisodesToSummarize = ontology.episodes.filter((ep) => {
        const bucket = scan.episodeBuckets.get(ep.id);
        return bucket && bucket.length > 0;
      });

      const openEpisodeTitles = activeEpisodesToSummarize
        .filter((e) => e.status !== "closed")
        .map((e) => `${e.id} (${e.title})`);
      const validEpisodeIds = new Set<string>([
        ...activeEpisodesToSummarize.map((e) => e.id),
        ...priorManifest.episodes.map((e) => e.id),
      ]);

      const episodePromises = activeEpisodesToSummarize.map(async (epDef) => {
        const bucketIds = scan.episodeBuckets.get(epDef.id) ?? [];
        const bucketCards = bucketIds
          .map((id) => cardsById.get(id))
          .filter((c): c is StepCard => c !== undefined);

        const techAnchorIds = new Set(
          bucketCards
            .filter(
              (c) =>
                priorityCardIds.has(c.cardId) ||
                (scan.stage1B.get(c.cardId)?.technicalAnchorProb ?? 0) >= 0.45 ||
                (this.policy.jevProbes?.technicalAnchor === true && hasSubstantiveTechnicalPayload(c)),
            )
            .map((c) => c.cardId),
        );
        const cardsPayload = formatCardsForPass2(bucketCards, 44_000, "episode", techAnchorIds);
        const factIds = [...techAnchorIds];
        const otherOpen = openEpisodeTitles.filter((t) => !t.startsWith(`${epDef.id} `));
        const closedAndSmall = epDef.status === "closed" && isSmallClosedEpisode(computeSeqRanges(bucketCards));
        // design/16 P0-1: preserve prior verified open-episode summary incrementally instead of
        // overwriting from scratch on C2+, and give active single/dual episodes headroom above 170 words
        // (while keeping single-ownership separation when Track 3 `workingFacts` carries detailed specs).
        const priorEp = priorManifest.episodes.find(
          (p) =>
            p.id === epDef.id ||
            p.title.trim().toLowerCase() === epDef.title.trim().toLowerCase(),
        );
        const priorOpenSummary =
          epDef.status !== "closed" &&
          priorEp &&
          priorEp.summary.trim().length > 0 &&
          !priorEp.summary.includes("[Closed stub")
            ? priorEp.summary.trim()
            : undefined;
        const openWordCap =
          this.policy.workingFacts === true
            ? 160
            : activeEpisodesToSummarize.length <= 2
              ? 380
              : 220;
        const lengthDirective =
          epDef.status === "closed"
            ? closedAndSmall
              ? "EPISODE LENGTH: this episode is CLOSED and SMALL — it is the checkpoint's only resident of the decision it records, so keep the summary up to 4 short lines preserving the operative decision, its concrete scope, verified technical constants/specs if any, and its reason; do not collapse it to a bare topic pointer. Retain verified file/function/artifact/constant anchors in `anchors` when they locate reusable findings."
              : "EPISODE LENGTH: this episode is CLOSED — write the summary as ONE single line (dense and factual) naming the operative decision or outcome plus key verified technical facts (decoded numeric constants such as `.rodata` floats or magic numbers, memory addresses, formulas, ABI/syscall numbers, compiler flags, or exact file/function specs) and its key token; it is a concise reference pointer into history, never narrative prose. Retain verified file/function/artifact/constant anchors in `anchors` when the episode produced reusable technical findings."
            : this.policy.workingFacts === true
              ? `EPISODE LENGTH: this episode is OPEN — keep the summary concise (<= ${openWordCap} words) covering ONLY current status, high-level progress, unresolved blockers, and next milestone. Put detailed constant tables, decoded formulas, struct/ABI layouts, addresses, and durable artifact pointers EXCLUSIVELY in \`workingFacts\` (do NOT duplicate them in \`summary\`). ONLY record approval gates or worktree constraints when explicitly evidenced in the session.`
              : `EPISODE LENGTH: this episode is OPEN — keep the summary crisp (<= ${openWordCap} words) with current status, verified technical facts (decoded constants, addresses, formulas, ABI/syscall specs, data layouts, build/compiler flags, exact file/function specs), unresolved errors/failing tests if any, and deliverables. ONLY record approval gates or worktree constraints when explicitly evidenced in the session — NEVER invent owner/lead approval gates, worktrees, or virtualenvs.`;

        const prompt = buildColdPass2EpisodePrompt({
          epDef,
          priorOpenSummary,
          priorWorkingFacts:
            this.policy.workingFacts === true ? priorManifest.workingFacts : undefined,
          nextMilestone: appliedKnobs.nextMilestone,
          activeArtifactPaths: appliedKnobs.activeArtifactPaths,
          extraNotesFocus: appliedKnobs.extraNotesFocus,
          otherOpen,
          factIds,
          lengthDirective,
          cardsPayload,
          extraNotesEnabled: this.policy.extraNotes === true,
          workingFactsEnabled: this.policy.workingFacts === true,
        });

        const episodeRoute = resolveCategoryModelRoute("pass2-episode", this.policy);
        const req: LlmGenerateRequest = {
          provider: episodeRoute.provider,
          model: episodeRoute.model,
          system:
            "You are a precision technical compactor. Preserve verified technical constants, addresses, formulas, ABI/build specs, file/function paths, commit SHAs, and (only when explicitly evidenced) approval gates. Never invent approval gates, multi-agent handles, or worktrees. Return strict JSON." +
            (this.policy.extraNotes === true && this.policy.workingFacts !== true
              ? " When extraNotes are requested, record only residual technical facts missing from the summary."
              : this.policy.extraNotes === true && this.policy.workingFacts === true
                ? " When both workingFacts and extraNotes are requested, put technical constants/specs/pointers in workingFacts and use extraNotes strictly as an overflow sensor for uncaptured context."
                : ""),
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          maxTokens: AUTHORING_MAX_OUTPUT_TOKENS,
          reasoningEffort: "low",
          temperature: 0.1,
          sessionId: span.sessionId,
          purpose: "pass2-episode",
          ...(signal ? { signal } : {}),
        };
        coldLlmRequests.push(req);
        const res = await coldLlm.generate(req);
        pass2InputTokens += res.usage?.inputTokens ?? estimateTextTokens(prompt);
        pass2OutputTokens += res.usage?.outputTokens ?? estimateTextTokens(res.text);
        const parsedEp = parseEpisodeSummaryResponse(
          res.text,
          epDef,
          bucketCards,
          validEpisodeIds,
        );
        if (this.policy.extraNotes === true && parsedEp.extraNotes.length > 0) {
          authoredExtraNotes.push(...parsedEp.extraNotes);
        }
        if (this.policy.workingFacts === true && parsedEp.workingFacts.length > 0) {
          authoredWorkingFacts.push(...parsedEp.workingFacts);
        }
        const scoped = parseScopedNextSteps(
          // The parser already returned plain strings; re-run the object form on the raw JSON for episode scoping.
          (extractJsonObject(res.text) ?? {})["activeNextSteps"],
          (id) => (id === epDef.id ? (parsedEp.episode.status === "closed" ? "closed" : "open") : undefined),
        );
        if (scoped.steps.length > 0) parsedEp.activeNextSteps = scoped.steps;
        nextStepsDroppedClosed += scoped.droppedClosed;
        return parsedEp;
      });

      // Include JEV instinct-flagged cards, Stage 1A `critical` cards, pinned-constraint cards,
      // AND the tail cards of every `open` episode so late-turn approval gates, privacy rules,
      // and subagent briefs are guaranteed to reach Cold instinct distillation.
      const instinctCardIdSet = new Set(scan.instinctCardIds);
      for (const [cid, s1a] of scan.stage1A.entries()) {
        if (s1a.keepValue === "critical") instinctCardIdSet.add(cid);
      }
      for (const pin of immutablePins) {
        if (cardsById.has(pin.cardId)) instinctCardIdSet.add(pin.cardId);
      }
      for (const epDef of activeEpisodesToSummarize) {
        if (epDef.status === "closed") continue;
        const bucketIds = scan.episodeBuckets.get(epDef.id) ?? [];
        for (const tailId of bucketIds.slice(-4)) {
          instinctCardIdSet.add(tailId);
        }
      }
      const instinctCards = span.cards.filter((c) => instinctCardIdSet.has(c.cardId));

      const instinctChunks: StepCard[][] = [];
      const chunkSize = 25;
      for (let i = 0; i < instinctCards.length; i += chunkSize) {
        instinctChunks.push(instinctCards.slice(i, i + chunkSize));
      }

      // M2: emit generously per chunk (one instinct per DISTINCT rule, several per card when a
      // card carries several); global consolidation + severity eviction below decides the final set.
      const maxPerChunk = Math.max(
        12,
        Math.min(20, Math.ceil((this.policy.maxInstincts * 1.6) / Math.max(1, instinctChunks.length))),
      );

      const instinctPromises = instinctChunks.map(async (chunk, chunkIdx) => {
        const payload = formatCardsForPass2(chunk, 40_000, "instinct");
        const chunkMaxTurn = chunk.reduce((m, c) => Math.max(m, c.turn), currentTurn);
        const prompt = buildColdPass2InstinctPrompt(ontology.instinctGuidance, maxPerChunk, payload);

        const instinctRoute = resolveCategoryModelRoute("pass2-instinct", this.policy);
        const req: LlmGenerateRequest = {
          provider: instinctRoute.provider,
          model: instinctRoute.model,
          system:
            "You distill operational instincts (`Trigger -> Reflex -> Why -> anchorSeq`, plus `appliesWhile` premise and `recheckWhen` release condition when the rule depends on a path/version/host/runtime state or an explicitly evidenced gate) for an autonomous engineering agent. Preserve concrete mechanisms, commands, URIs, versions, paths, ABI/build constraints, and numbers. Never invent approval gates, multi-agent handles, or worktrees. Return strict compact JSON.",
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          maxTokens: AUTHORING_MAX_OUTPUT_TOKENS,
          reasoningEffort: "low",
          temperature: 0.1,
          sessionId: span.sessionId,
          purpose: "pass2-instinct",
          ...(signal ? { signal } : {}),
        };
        coldLlmRequests.push(req);
        const res = await coldLlm.generate(req);
        pass2InputTokens += res.usage?.inputTokens ?? estimateTextTokens(prompt);
        pass2OutputTokens += res.usage?.outputTokens ?? estimateTextTokens(res.text);
        return parseInstinctsResponse(
          res.text,
          chunkMaxTurn,
          chunkIdx + priorChunkOffset,
          resolveSeqTurn,
          seqToCard,
          refStats,
        );
      });

      const [epResults, instinctBatches] = await Promise.all([
        Promise.all(episodePromises),
        Promise.all(instinctPromises),
      ]);
      summarizedEpisodes = epResults.map((r) => r.episode);
      const coldUsedIds = new Set<string>(reservedInstinctIds);
      distilledInstincts = instinctBatches.flat().map((inst) => ({
        ...inst,
        id: allocateNonCollidingInstinctId(inst.id, coldUsedIds),
      }));
      const coldDeps = epResults
        .filter((r) => r.episode.status === "open")
        .flatMap((r) => r.crossEpisodeDependencies);
      const coldNext = epResults
        .filter((r) => r.episode.status === "open")
        .flatMap((r) => r.activeNextSteps);
      if (coldDeps.length > 0) {
        crossEpisodeDependencies = deduplicateBullets(
          [...crossEpisodeDependencies, ...coldDeps],
          10,
        );
      }
      if (coldNext.length > 0) {
        activeNextSteps = deduplicateBullets(coldNext, 8);
      }

      // M2 global consolidation across Cold chunks: when `jevProbes.instinctConsolidation` is
      // enabled, consolidation runs AFTER supersession across `priorManifest.instincts + distilledInstincts`
      // with source card witnesses (design/16 P1-3 & Rule J2). Otherwise keep the generative T4
      // consolidation fallback inside `hotFallbackWorkBudgetMs`.
      const consolidationBudgetLeft =
        Date.now() - pass2Started < this.policy.hotFallbackWorkBudgetMs;
      if (
        distilledInstincts.length > 1 &&
        consolidationBudgetLeft &&
        this.policy.jevProbes?.instinctConsolidation !== true
      ) {
        const preDedup = mergeAndEnforceInstinctCap([], distilledInstincts, [], Number.MAX_SAFE_INTEGER);
        const candidates = preDedup.active;
        if (candidates.length > 1 && consolidationGroups === undefined) {
          const compact = candidates.map((i) => ({
            id: i.id,
            trigger: i.trigger,
            reflex: i.reflex,
            anchorSeq: i.anchorSeq ?? null,
            scope: i.scope,
          }));
          const prompt = buildColdPass2ConsolidationPrompt(compact);
          const consolidateRoute = resolveCategoryModelRoute("pass2-consolidate", this.policy);
          const req: LlmGenerateRequest = {
            provider: consolidateRoute.provider,
            model: consolidateRoute.model,
            system:
              "You consolidate near-duplicate operational instincts without dropping any. Return strict JSON only.",
            messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
            maxTokens: AUTHORING_MAX_OUTPUT_TOKENS,
            reasoningEffort: "low",
            temperature: 0,
            sessionId: span.sessionId,
            purpose: "pass2-consolidate",
            ...(signal ? { signal } : {}),
          };
          coldLlmRequests.push(req);
          try {
            const res = await coldLlm.generate(req);
            pass2InputTokens += res.usage?.inputTokens ?? estimateTextTokens(prompt);
            pass2OutputTokens += res.usage?.outputTokens ?? estimateTextTokens(res.text);
            const parsed = extractJsonObject(res.text);
            const groups = Array.isArray(parsed?.["groups"])
              ? (parsed!["groups"] as unknown[])
                  .filter((g): g is unknown[] => Array.isArray(g))
                  .map((g) => g.map((x) => String(x)))
              : [];
            consolidationGroups = groups.length > 0 ? groups : undefined;
          } catch (err) {
            if (signal?.aborted) throw err;
            consolidationRejected = true;
          }
        }
      }
    };

    await runUnifiedPass2();

    // Incremental JEV 3-way instinct supersession check (only when prior instincts exist)
    const instinctCardsForSup = scan.instinctCardIds
      .map((id) => cardsById.get(id))
      .filter((c): c is StepCard => c !== undefined);
    const instinctCardIdSet = new Set(scan.instinctCardIds);
    // design/16 Rule J2: also supply kept non-instinct state-change cards (edits, writes, test runs)
    // so supersession can detect premises falsified by ordinary progress cards.
    const stateChangeCardsForSup = scan.keptCardIds
      .filter((id) => !instinctCardIdSet.has(id))
      .map((id) => cardsById.get(id))
      .filter(
        (c): c is StepCard =>
          c !== undefined &&
          (c.hasError ||
            c.toolCalls.some((t) => /^(?:edit|write|bash|shell|exec)$/i.test(t.name)) ||
            c.ptcDispatches.some((p) => /^(?:edit|write|bash|shell|exec)$/i.test(p.name))),
      );

    let supersessionDecisions: SupersessionDecision[] = [];
    if (priorManifest.instincts.length > 0) {
      const deltasSummary = summarizedEpisodes
        .map((ep) => `[${ep.id} (${ep.status})]: ${ep.summary}\nAnchors: ${ep.anchors.join(", ")}`)
        .join("\n\n");
      const supRes = await this.jevScanner.evaluateInstinctSupersession(
        priorManifest.instincts,
        deltasSummary,
        instinctCardsForSup,
        stateChangeCardsForSup,
        signal,
      );
      scan.stats.supersessionCalls += supRes.calls;
      scan.stats.totalCalls += supRes.calls;
      scan.stats.totalLatencyMs += supRes.latencyMs;
      const mergedSupUsage = mergeJevUsageStats(scan.stats.usage, supRes.usage);
      if (mergedSupUsage) scan.stats.usage = mergedSupUsage;
      supersessionDecisions = supRes.decisions;
      for (const d of supersessionDecisions) {
        if (d.verdict === "superseded" && !d.supersededBy) {
          d.supersededBy = d.evidenceSeq !== undefined ? `seq ${d.evidenceSeq}` : "newer session evidence";
        }
      }

      const narrowed = supersessionDecisions.filter((d) => d.verdict === "narrowed");
      if (narrowed.length > 0) {
        const narrowedList = narrowed
          .map((d) => priorManifest.instincts.find((i) => i.id === d.instinctId))
          .filter((i): i is InstinctRecord => i !== undefined);
        const refineRoute = resolveCategoryModelRoute("pass2-instinct", this.policy);
        const refineReq: LlmGenerateRequest = {
          provider: refineRoute.provider,
          model: refineRoute.model,
          system:
            "Refine narrowed operational instincts without deleting them or widening their scope. Return strict JSON.",
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: [
                    "These prior instincts were judged `narrowed` by new session evidence. Refine their `trigger`, `reflex`, and `why` to incorporate the new condition, keeping every surviving condition. Keep `refinedTrigger` and `refinedReflex` concise and complete (never end with `...` or `…`). If the instinct carries `appliesWhile`/`recheckWhen`, refine those too so the surviving premise and its re-check trigger stay explicit.",
                    `Prior instincts: ${JSON.stringify(narrowedList.map((i) => ({ id: i.id, trigger: i.trigger, reflex: i.reflex, why: i.why, appliesWhile: i.appliesWhile ?? null, recheckWhen: i.recheckWhen ?? null })))}`,
                    `New episode deltas:\n${boundHeadTail(deltasSummary, 4000).text}`,
                    'Respond ONLY with JSON: {"refinements":[{"instinctId":"...","refinedTrigger":"...","refinedReflex":"...","refinedWhy":"...","refinedAppliesWhile":"...","refinedRecheckWhen":"..."}]}',
                  ].join("\n"),
                },
              ],
            },
          ],
          maxTokens: AUTHORING_MAX_OUTPUT_TOKENS,
          temperature: 0.1,
          sessionId: span.sessionId,
          purpose: "pass2-instinct",
          ...(signal ? { signal } : {}),
        };
        coldLlmRequests.push(refineReq);
        const refineRes = await coldLlm.generate(refineReq);
        const parsedRef = extractJsonObject(refineRes.text);
        if (parsedRef && Array.isArray(parsedRef["refinements"])) {
          for (const r of parsedRef["refinements"]) {
            if (!r || typeof r !== "object") continue;
            const rec = r as Record<string, unknown>;
            const target = supersessionDecisions.find(
              (d) => d.instinctId === String(rec["instinctId"] ?? ""),
            );
            if (!target) continue;
            // Verdict cores (`refinedTrigger`, `refinedReflex`) must NEVER be pre-truncated with
            // `trimAtBoundary` (which appends `…` and triggers INV-06 core-truncation even well
            // below the 6,000-token checkpoint budget). Only boilerplate fields are pre-bounded.
            const cleanCore = (v: unknown): string | undefined => {
              const t = String(v ?? "").replace(/\s+/g, " ").trim();
              return t && !/^(?:n\/a|none|-|null)\??$/i.test(t) ? t : undefined;
            };
            const cleanBoilerplate = (v: unknown, maxChars: number): string | undefined => {
              const t = cleanCore(v);
              return t ? trimAtBoundary(t, maxChars) : undefined;
            };
            const rt = cleanCore(rec["refinedTrigger"]);
            if (rt) target.refinedTrigger = rt;
            const rr = cleanCore(rec["refinedReflex"]);
            if (rr) target.refinedReflex = rr;
            const rw = cleanBoilerplate(rec["refinedWhy"], 160);
            if (rw) target.refinedWhy = rw;
            const raw = cleanBoilerplate(rec["refinedAppliesWhile"], MAX_APPLIES_WHILE_CHARS);
            if (raw) target.refinedAppliesWhile = raw;
            const rc = cleanBoilerplate(rec["refinedRecheckWhen"], MAX_RECHECK_WHEN_CHARS);
            if (rc) target.refinedRecheckWhen = rc;
          }
        }
      }
    }
    const pass2LatencyMs = Date.now() - pass2Started;

    // Capture raw pre-decay summaries before `mergeEpisodes` so any episode reopened by the
    // deterministic continuity guard below recovers its full summary rather than a closed stub.
    const rawSummaryByEpisodeId = new Map<string, string>();
    for (const ep of priorManifest.episodes) {
      rawSummaryByEpisodeId.set(ep.id, ep.summary);
    }
    for (const ep of summarizedEpisodes) {
      if (ep.summary.trim().length > 0) {
        rawSummaryByEpisodeId.set(ep.id, ep.summary);
      }
    }

    if (
      this.policy.jevProbes?.closureVerification === true &&
      summarizedEpisodes.some(
        (ep) => ep.status === "closed" && (scan.episodeBuckets.get(ep.id)?.length ?? 0) > 0,
      )
    ) {
      const closure = await this.jevScanner.verifyEpisodeClosures(
        summarizedEpisodes,
        cardsById,
        scan.episodeBuckets,
        signal,
      );
      noteJev(closure);
      closureVerificationCalls += closure.calls;
      for (const decision of closure.decisions) {
        const keepClosed =
          (decision.verdict === "verified_complete" || decision.verdict === "abandoned_or_superseded") &&
          decision.confidence >= 0.7;
        if (keepClosed) continue;
        const ep = summarizedEpisodes.find((item) => item.id === decision.id);
        if (!ep || ep.status !== "closed") continue;
        ep.status = "open";
        closuresReopened += 1;
        const raw = rawSummaryByEpisodeId.get(ep.id);
        if (raw && raw.trim().length > 0 && !raw.includes("[Closed stub")) ep.summary = raw;
      }
    }

    // Merge Episodes + Instincts + immutable JEV Pinned Constraints
    const rawEpisodeRemap = new Map<string, string>();
    const mergedEpisodes = mergeEpisodes(
      priorManifest.episodes,
      summarizedEpisodes,
      ontology.priorEpisodeUpdates,
      currentTurn,
      {
        maxEpisodes: this.policy.maxEpisodes ?? DEFAULT_MAX_EPISODES,
        onEpisodeRemap: (fromId, toId) => {
          if (fromId !== toId) rawEpisodeRemap.set(fromId, toId);
        },
      },
    );

    // Anti-premature closure & wake-continuity guard (Track C):
    // 1. Per-episode unresolved error guard: if a closed episode's latest anchored card(s)
    //    in the current span carry `hasError === true` (with no subsequent error-free
    //    verification card in that episode), OR its own summary still reports failing tests /
    //    unresolved errors / live background jobs, reopen it so broken work is never sealed.
    // 2. Mid-session mass-closure guard: if ALL episodes are marked `closed` (`open === 0`)
    //    with zero `activeNextSteps` AND either the JEV scan degraded OR tail cards show
    //    active unfinished mid-session work (not an explicit verified closure), reopen the
    //    tail-reaching episode(s) so the agent never loses wake continuity.
    const restoreEpisodeSummary = (ep: EpisodeRecord): void => {
      const raw = rawSummaryByEpisodeId.get(ep.id);
      if (raw && raw.trim().length > 0 && !raw.includes("[Closed stub")) {
        ep.summary = raw;
      } else if (ep.summary.includes("[Closed stub")) {
        ep.summary = ep.summary
          .split(/\r?\n/)
          .filter((l) => !l.trim().startsWith("[Closed stub"))
          .join("\n")
          .trim();
      }
    };
    const cardsForEpisode = (ep: EpisodeRecord): StepCard[] => {
      const seen = new Set<string>();
      const out: StepCard[] = [];
      for (const cid of scan.episodeBuckets.get(ep.id) ?? []) {
        const c = cardsById.get(cid);
        if (c && !seen.has(c.cardId)) {
          seen.add(c.cardId);
          out.push(c);
        }
      }
      for (const c of span.cards) {
        if (seen.has(c.cardId)) continue;
        const overlaps = ep.seqRanges.some(
          (r) => c.seqRange.start <= r.end && c.seqRange.end >= r.start,
        );
        if (overlaps) {
          seen.add(c.cardId);
          out.push(c);
        }
      }
      out.sort((a, b) => a.seqRange.end - b.seqRange.end || a.seqRange.start - b.seqRange.start);
      return out;
    };

    for (const ep of mergedEpisodes) {
      if (ep.status !== "closed") continue;
      const epCards = cardsForEpisode(ep);
      const rawSummary = rawSummaryByEpisodeId.get(ep.id) ?? ep.summary;
      if (
        episodeHasUnresolvedTailError(epCards) ||
        UNRESOLVED_EPISODE_SUMMARY_RE.test(rawSummary)
      ) {
        ep.status = "open";
        restoreEpisodeSummary(ep);
      }
    }

    const scanDegraded =
      scan.stats.usedFallback ||
      (scan.stats.windowFailures1A ?? 0) > 0 ||
      (scan.stats.windowFailures1B ?? 0) > 0;
    const allClosed = mergedEpisodes.length > 0 && mergedEpisodes.every((e) => e.status === "closed");
    const isExplicitSinglePriorClosure =
      mergedEpisodes.length === 1 &&
      priorManifest.episodes.some((p) => p.id === mergedEpisodes[0]!.id) &&
      ontology.priorEpisodeUpdates.some(
        (u) => u.id === mergedEpisodes[0]!.id && u.status === "closed",
      );
    const midSessionTailActive =
      !isExplicitSinglePriorClosure && tailShowsMidSessionActivity(span.cards);
    if (allClosed && activeNextSteps.length === 0 && (scanDegraded || midSessionTailActive)) {
      const tailFloor = Math.max(span.span.start, span.span.end - 15);
      let reopenedAny = false;
      for (const ep of mergedEpisodes) {
        const maxEnd = ep.seqRanges.reduce((m, r) => Math.max(m, r.end), 0);
        if (maxEnd >= tailFloor) {
          ep.status = "open";
          restoreEpisodeSummary(ep);
          reopenedAny = true;
        }
      }
      if (!reopenedAny && mergedEpisodes.length > 0) {
        const inSpan = mergedEpisodes.filter(
          (e) => e.seqRanges.reduce((m, r) => Math.max(m, r.end), 0) >= span.span.start,
        );
        const pool = inSpan.length > 0 ? inSpan : mergedEpisodes;
        const latestEp = [...pool].sort(
          (a, b) =>
            b.seqRanges.reduce((m, r) => Math.max(m, r.end), 0) -
            a.seqRanges.reduce((m, r) => Math.max(m, r.end), 0),
        )[0]!;
        latestEp.status = "open";
        restoreEpisodeSummary(latestEp);
      }
    }
    // Deterministic anchor coverage backstop (ANC-BR01 corrective): Pass 2 authors episode
    // anchors from memory of the scan, and episodes whose tasks span many cards can come back
    // anchorless or shallow — the ANC-BR01 regression showed the deepest worktree literals
    // never entering the checkpoint at all, so no amount of merge/eviction salvage helps.
    // Anchors are addressing, and the cards already hold every literal verbatim, so scanning
    // them for deep paths and task-branch tokens and unioning them into the authored anchors
    // is extraction, not invention. The distinctive-first ordering downstream keeps the deep
    // forms under the trim cap.
    const anchorBackstop = augmentEpisodeAnchorsFromCards(mergedEpisodes, scan.episodeBuckets, cardsById);
    const episodeStatusById = (episodeId: string): EpisodeRecord["status"] | undefined =>
      mergedEpisodes.find((e) => e.id === episodeId)?.status;

    // M2 + design/16 Rule J1 pin scoping BEFORE capacity eviction:
    // Scope all prior + incoming pins first, rank by unified tiered salience (global active >
    // open episode > closed/expired, chronological within tier — never raw JEV probability),
    // and apply `maxTotalPinTokens` last so closed/expired C1 pins never evict live C2 pins.
    const cardEpisodeMap = new Map<string, string>();
    for (const [epId, ids] of scan.episodeBuckets.entries()) {
      for (const cid of ids) if (!cardEpisodeMap.has(cid)) cardEpisodeMap.set(cid, epId);
    }
    const scoped = scopePinnedConstraints({
      pins: immutablePins,
      cardEpisode: (cardId) => cardEpisodeMap.get(cardId),
      episodeStatus: episodeStatusById,
      nowMs: this.now(),
    });
    const rankedScopedPins = rankPinsBySalience(scoped.pins, episodeStatusById, this.now());
    const scopedPins = applyPinTokenBudget(rankedScopedPins, this.policy.maxTotalPinTokens);
    const pinScoping = scoped.stats;
    const pinnedSeqRanges: SeqRange[] = scopedPins
      .map((p) => cardsById.get(p.cardId)?.seqRange)
      .filter((r): r is SeqRange => r !== undefined);

    // M2 deterministic cross-episode path dependencies: when an open episode references a path
    // inside another episode's ephemeral worktree root (/tmp/<task>, /var/tmp/<task>), record it.
    const pathDeps = detectCrossEpisodePathDependencies(mergedEpisodes, scan.episodeBuckets, cardsById);
    if (pathDeps.length > 0) {
      crossEpisodeDependencies = deduplicateBullets(
        [...crossEpisodeDependencies, ...pathDeps],
        10,
      );
    }
    // Drop stale dependency bullets claiming a now-closed episode is concurrently open or
    // still holding a shared resource after closure.
    crossEpisodeDependencies = filterStaleCrossEpisodeDependencies(
      crossEpisodeDependencies,
      mergedEpisodes,
    );

    // Active next steps: open episodes only (drop any that name a now-closed episode).
    const closedEpisodeIds = mergedEpisodes.filter((e) => e.status === "closed").map((e) => e.id);
    const beforeFilter = activeNextSteps.length;
    activeNextSteps = activeNextSteps.filter(
      (step) => !closedEpisodeIds.some((id) => new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(step)),
    );
    nextStepsDroppedClosed += Math.max(0, beforeFilter - activeNextSteps.length);

    const openSeqRanges = mergedEpisodes.filter((e) => e.status === "open").flatMap((e) => e.seqRanges);
    const closedSeqRanges = mergedEpisodes.filter((e) => e.status === "closed").flatMap((e) => e.seqRanges);
    const rankingContext = {
      ...(pinnedSeqRanges.length > 0 ? { pinnedSeqRanges } : {}),
      ...(openSeqRanges.length > 0 ? { openSeqRanges } : {}),
      ...(closedSeqRanges.length > 0 ? { closedSeqRanges } : {}),
    };

    // design/18: provenance-bound `scope: "user"` authority BEFORE consolidation/merge.
    // Any self-declared `scope: "user"` instinct not backed by a genuine non-checkpoint
    // `user/message` (or verified prior `user` lineage) is deterministically downgraded to `session`.
    const verifiedPriorUserIds = new Set(
      priorManifest.instincts.filter((i) => i.scope === "user").map((i) => i.id),
    );
    const provenanceRun = enforceUserScopeProvenance(
      distilledInstincts,
      seqToCard,
      verifiedPriorUserIds,
    );
    distilledInstincts = provenanceRun.instincts;
    userScopeDowngrades += provenanceRun.count;

    // design/18: bipartite calibrated JEV user-spec conflict gate.
    // Drop non-user candidate instincts that contradict or tighten verified `user` instincts.
    let consolidationPriorInput = priorManifest.instincts;
    const supersededIdsForGates = new Set(
      supersessionDecisions.filter((d) => d.verdict === "superseded").map((d) => d.instinctId),
    );
    const survivingPriorForGates = priorManifest.instincts.filter(
      (inst) => !supersededIdsForGates.has(inst.id),
    );
    const verifiedUserForConflict = [
      ...survivingPriorForGates.filter((i) => i.scope === "user"),
      ...distilledInstincts.filter((i) => i.scope === "user"),
    ];
    const nonUserForConflict = [
      ...survivingPriorForGates.filter((i) => i.scope !== "user"),
      ...distilledInstincts.filter((i) => i.scope !== "user"),
    ];
    if (
      verifiedUserForConflict.length > 0 &&
      nonUserForConflict.length > 0 &&
      this.jevScanner.isCalibrated()
    ) {
      const conflictRes = await this.jevScanner.evaluateUserSpecConflicts(
        verifiedUserForConflict,
        nonUserForConflict,
        signal,
      );
      if (!("unavailable" in conflictRes)) {
        noteJev(conflictRes);
        if (conflictRes.droppedIds.length > 0) {
          const droppedConflictSet = new Set(conflictRes.droppedIds);
          userSpecConflictsDropped += conflictRes.droppedIds.length;
          distilledInstincts = distilledInstincts.filter((i) => !droppedConflictSet.has(i.id));
          consolidationPriorInput = consolidationPriorInput.filter(
            (i) => supersededIdsForGates.has(i.id) || !droppedConflictSet.has(i.id),
          );
        }
      }
    }

    // design/16 P1-3 & Rule J2: cross-compaction JEV instinct consolidation across surviving
    // prior instincts + newly distilled instincts, supplying anchored StepCard witnesses for `learn__`.
    if (this.policy.jevProbes?.instinctConsolidation === true) {
      const survivingPrior = consolidationPriorInput.filter(
        (inst) => !supersededIdsForGates.has(inst.id),
      );
      const combinedPool = [...survivingPrior, ...distilledInstincts];
      if (combinedPool.length > 1) {
        const pinnedIds = new Set<string>();
        const evidenceById = new Map<string, string>();
        for (const inst of combinedPool) {
          if (
            inst.anchorSeq !== undefined &&
            scopedPins.some((pin) => pin.seq === inst.anchorSeq || pin.cardId === `seq:${inst.anchorSeq}`)
          ) {
            pinnedIds.add(inst.id);
          }
          const anchorCard = inst.anchorSeq !== undefined ? seqToCard(inst.anchorSeq) : undefined;
          if (anchorCard) {
            evidenceById.set(inst.id, serializeStepCardForJev(anchorCard));
            if (scopedPins.some((pin) => pin.cardId === anchorCard.cardId)) {
              pinnedIds.add(inst.id);
            }
          }
        }
        const jev = await this.jevScanner.evaluateInstinctConsolidation(
          combinedPool,
          pinnedIds,
          evidenceById,
          signal,
        );
        if (!("unavailable" in jev)) {
          noteJev(jev);
          instinctConsolidationCalls += jev.calls;
          const keptSet = new Set(jev.kept.map((i) => i.id));
          distilledInstincts = distilledInstincts.filter((i) => keptSet.has(i.id));
          consolidationPriorInput = consolidationPriorInput.filter(
            (i) => supersededIdsForGates.has(i.id) || keptSet.has(i.id),
          );
          consolidationGroups = jev.groups;
          instinctPremiseProbs = jev.premiseProbs;
        }
      }
    }

    // Final instinct merge: supersession lifecycle + resurrection guard + consolidation + severity eviction.
    const effectiveMaxInstincts =
      this.policy.workingFacts === true
        ? resolveEffectiveMaxInstincts(this.policy.maxInstincts, appliedKnobs.budgetProfile)
        : this.policy.maxInstincts;
    const mergeResult = mergeAndEnforceInstinctCap(
      consolidationPriorInput,
      distilledInstincts,
      supersessionDecisions,
      effectiveMaxInstincts,
      {
        ...(priorManifest.supersededInstincts ? { priorSuperseded: priorManifest.supersededInstincts } : {}),
        currentTurn,
        currentSeq,
        ...rankingContext,
        ...(consolidationGroups ? { consolidationGroups } : {}),
      },
    );
    // The final merge already counts within-chunk / cross-chunk dedup merges; only an LLM
    // consolidation transport failure needs to be surfaced here.
    if (consolidationRejected) mergeResult.stats.consolidationRejected = true;
    let mergedInstincts = clearMismatchedPremises(
      mergeResult.active,
      consolidationGroups ?? [],
      instinctPremiseProbs,
    );
    const allEvictedInstincts: InstinctRecord[] = [...mergeResult.evicted];

    // M2 coverage accounting + bounded recovery (Cold only): flagged high-value cards whose rules
    // no active instinct anchors get ONE more distillation pass, but only with budget headroom.
    const flaggedCards = span.cards.filter((c) => scan.instinctCardIds.includes(c.cardId));
    const isCovered = (card: StepCard): boolean =>
      mergedInstincts.some(
        (i) =>
          (i.anchorSeq !== undefined && i.anchorSeq >= card.seqRange.start && i.anchorSeq <= card.seqRange.end) ||
          (i.evidenceSeqs ?? []).some((s) => s >= card.seqRange.start && s <= card.seqRange.end),
      );
    const pinCardIds = new Set(scopedPins.map((p) => p.cardId));
    const isHighValueCard = (card: StepCard): boolean => {
      const cls = scan.stage1B.get(card.cardId);
      const s1a = scan.stage1A.get(card.cardId);
      return (
        pinCardIds.has(card.cardId) ||
        s1a?.keepValue === "critical" ||
        (cls?.maxInstinctProb ?? 0) >= 0.7
      );
    };
    const highValueReason = (card: StepCard): "pinned" | "critical" | "high_probability" => {
      const s1a = scan.stage1A.get(card.cardId);
      if (pinCardIds.has(card.cardId)) return "pinned";
      if (s1a?.keepValue === "critical") return "critical";
      return "high_probability";
    };
    const rankUncovered = (card: StepCard): number => {
      const reason = highValueReason(card);
      return reason === "pinned" ? 30 : reason === "critical" ? 20 : 10;
    };
    // Recovery runs on the unified pipeline for uncovered high-value flagged cards (1 bounded call).
    const uncoveredHighValue = flaggedCards
      .filter((c) => !isCovered(c) && isHighValueCard(c) && extractCardConstraintHints(c, 1).length > 0)
      .sort((a, b) => rankUncovered(b) - rankUncovered(a) || a.seqRange.start - b.seqRange.start);
    if (uncoveredHighValue.length > 0) {
      const payload = formatCardsForPass2(uncoveredHighValue.slice(0, 20), 30_000, "instinct");
      const coveredList = mergedInstincts
        .map((i) => `- [${i.id} @${i.anchorSeq ?? "?"}] When ${i.trigger} -> ${i.reflex}`)
        .join("\n");
      const prompt = buildPass2RecoverPrompt(
        coveredList,
        payload,
        Math.min(
          10,
          Math.max(1, effectiveMaxInstincts - Math.min(mergedInstincts.length, effectiveMaxInstincts - 1)),
        ),
      );
      const recoverRoute = resolveCategoryModelRoute("pass2-recover", this.policy);
      const req: LlmGenerateRequest = {
        provider: recoverRoute.provider,
        model: recoverRoute.model,
        system:
          "You distill operational instincts (`Trigger -> Reflex -> Why -> anchorSeq`) for an autonomous engineering agent. Preserve concrete mechanisms, commands, URIs, versions, paths, ABI/build constraints, and numbers. Never invent approval gates, multi-agent handles, or worktrees. Return strict compact JSON.",
        messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
        maxTokens: AUTHORING_MAX_OUTPUT_TOKENS,
        reasoningEffort: "low",
        temperature: 0.1,
        sessionId: span.sessionId,
        purpose: "pass2-recover",
        ...(signal ? { signal } : {}),
      };
      coldLlmRequests.push(req);
      recoveryCalls++;
      try {
        const res = await coldLlm.generate(req);
        pass2InputTokens += res.usage?.inputTokens ?? estimateTextTokens(prompt);
        pass2OutputTokens += res.usage?.outputTokens ?? estimateTextTokens(res.text);
        const recoverUsedIds = new Set<string>([
          ...reservedInstinctIds,
          ...mergedInstincts.map((i) => i.id),
        ]);
        const rawRecovered = parseInstinctsResponse(res.text, currentTurn, 9, resolveSeqTurn, seqToCard, refStats).map(
          (i, idx) => ({
            ...i,
            id: allocateNonCollidingInstinctId(`INST-R-${String(idx + 1).padStart(2, "0")}`, recoverUsedIds),
          }),
        );
        const recProv = enforceUserScopeProvenance(rawRecovered, seqToCard, verifiedPriorUserIds);
        userScopeDowngrades += recProv.count;
        const recovered = recProv.instincts;
        if (recovered.length > 0) {
          const before = mergedInstincts.length;
          const room = Math.max(0, effectiveMaxInstincts - before);
          const accepted = recovered.slice(0, Math.max(room, 1));
          const recoveredMerge = mergeAndEnforceInstinctCap(
            mergedInstincts,
            accepted,
            [],
            effectiveMaxInstincts,
            { currentTurn, ...rankingContext },
          );
          mergedInstincts = recoveredMerge.active;
          allEvictedInstincts.push(...recoveredMerge.evicted);
          recoveryInstinctsAdded = Math.max(0, mergedInstincts.length - before) + recoveredMerge.evicted.length;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }
    const candidateCardsCovered = flaggedCards.filter(isCovered).length;

    // Literal salvage (measured regressions: a cold-mode eviction removed the only line
    // carrying a hidden credential-file path; a consolidation lost a worktree subdirectory):
    // when eviction removes an
    // instinct that was the SOLE carrier of a distinctive literal — a deep path, a `*.local`
    // host, a `file:` URI — the literal must survive somewhere addressable. It is appended
    // to the anchors of the episode covering the evicted instinct's anchor seq (never
    // duplicated, distinctiveness-reordered), and the salvage count is exported to the
    // diagnostic receipt so it is never silent.
    let literalsSalvaged = 0;
    literalsSalvaged += anchorBackstop;
    {
      const survivorText = mergedInstincts
        .map(
          (i) =>
            `${i.trigger} ${i.reflex} ${i.why} ${i.appliesWhile ?? ""} ${i.recheckWhen ?? ""} ${(i.exactRefs ?? []).join(" ")}`,
        )
        .join("\n");
      for (const evictedInst of allEvictedInstincts) {
        if (evictedInst.anchorSeq === undefined) continue;
        const literals = extractDistinctiveLiterals(evictedInst).filter(
          (l) => !survivorText.includes(l),
        );
        if (literals.length === 0) continue;
        const home = mergedEpisodes.find((ep) =>
          ep.seqRanges.some(
            (r) => evictedInst.anchorSeq! >= r.start && evictedInst.anchorSeq! <= r.end,
          ),
        );
        if (!home) continue;
        const fresh = literals
          .filter((l) => !home.anchors.some((a) => a.includes(l)))
          .slice(0, 2);
        if (fresh.length === 0) continue;
        home.anchors = orderAnchorsByDistinctiveness([...home.anchors, ...fresh]);
        literalsSalvaged += fresh.length;
      }
      if (literalsSalvaged > 0) {
        mergeResult.stats.literalsSalvaged = literalsSalvaged;
      }
    }

    // =========================================================================
    // Pass 3 — Retired by unified prefix-steered pipeline (`design/19`)
    //   Warm prefix context is transferred upfront via bounded `T2-Steer`.
    // =========================================================================
    const pass3Executed = false;
    const pass3SkipReason: Pass3SkipReason =
      cacheState === "cold" ? "cold_mode" : "unified_steered";
    const pass3AdditiveAnchored = 0;
    const pass3AdditiveProvisional = 0;
    const ttlHeadroomBeforePass3Ms =
      span.lastActivityTime + this.policy.cacheTtlMs - this.now();
    const pass3LatencyMs = 0;

    // =========================================================================
    // Iteration-2 deterministic ingress gates (post-Pass-2/3, pre-serialize)
    //   1. Authoring-time distinctive-literal preservation: Pass 2 never writes some
    //      literals (the bf2 thread-UUID / credentials-path loss shapes), so no merge or
    //      eviction salvage can reach them. The backstop attaches session-recurring
    //      literals standing verbatim in the instinct's OWN evidence cards as exactRefs.
    //   2. INV-03 scope lint: instinct lines lacking structural scope tokens are detected
    //      deterministically, repaired ONLY by extraction (authored universality prose or
    //      schema declaration -> the exact `scope:everywhere` marker), and the residual is
    //      surfaced in diagnostics. The re-prompt escalation path is opt-in machinery
    //      (`policy.scopeLintReprompt`, a model call) — detection/repair/diagnostics are
    //      the deterministic floor and always run.
    //   3. WS-B2 evidence-fidelity lint: anchors must resolve to evidence, never a passive
    //      harness notice, and the causal `why` must have extraction support in the
    //      instinct's own evidence. Extraction-only re-anchor / verbatim replacement, or
    //      drop — invention is never an option; residuals surface in the receipt.
    // =========================================================================
    const evidenceLintRun = lintAndRepairInstinctEvidence(
      mergedInstincts,
      seqToCard,
      buildSpanEvidenceIndex(span.cards),
    );
    mergedInstincts = evidenceLintRun.instincts;
    mergeResult.stats.evidenceLint = {
      anchorsRepaired: evidenceLintRun.result.anchorsRepaired.length,
      residualNoticeAnchors: evidenceLintRun.result.residualNoticeAnchorIds.length,
      residualIds: evidenceLintRun.result.residualNoticeAnchorIds,
      anchorOutsideSpan: evidenceLintRun.result.anchorOutsideSpanIds.length,
      whyExtracted: evidenceLintRun.result.whyExtractedIds.length,
      whyDropped: evidenceLintRun.result.whyDroppedIds.length,
      whyDroppedIds: evidenceLintRun.result.whyDroppedIds,
      refsDroppedByReanchor: evidenceLintRun.result.refsDroppedByReanchor,
    };

    const literalsAugmented = augmentInstinctLiteralsFromCards(
      mergedInstincts,
      seqToCard,
      sessionLiteralTable,
      homePrefix,
    );
    if (literalsAugmented > 0) mergeResult.stats.literalsAugmented = literalsAugmented;

    const scopeLintRun = lintAndRepairInstinctScopes(mergedInstincts);
    mergedInstincts = scopeLintRun.instincts;
    let scopeLintReprompted = 0;
    if (
      this.policy.scopeLintReprompt === true &&
      scopeLintRun.result.residualScopelessIds.length > 0
    ) {
      const violating = mergedInstincts.filter((i) =>
        scopeLintRun.result.residualScopelessIds.includes(i.id),
      );
      const repromptRoute = resolveCategoryModelRoute("pass2-instinct", this.policy);
      const repromptReq: LlmGenerateRequest = {
        provider: repromptRoute.provider,
        model: repromptRoute.model,
        system:
          "Repair scopeless operational instincts by folding their evidence-backed scope into the trigger, or declaring genuine universality. Return strict JSON.",
        messages: [{ role: "user", content: [{ type: "text", text: buildScopeReprompt(violating) }] }],
        maxTokens: 2_000,
        temperature: 0.1,
        sessionId: span.sessionId,
        purpose: "pass2-instinct",
        ...(signal ? { signal } : {}),
      };
      coldLlmRequests.push(repromptReq);
      try {
        const repromptRes = await coldLlm.generate(repromptReq);
        const reparsed = extractJsonObject(repromptRes.text);
        scopeLintReprompted = applyScopeRepromptFixes(mergedInstincts, reparsed);
      } catch {
        // The escalation is best-effort: failure leaves the residual in diagnostics, which
        // is exactly where the deterministic floor reports it anyway.
        scopeLintReprompted = 0;
      }
    }
    const scopeLintFinal = lintAndRepairInstinctScopes(mergedInstincts);
    mergedInstincts = scopeLintFinal.instincts;
    mergeResult.stats.scopeLint = {
      scopelessInput: scopeLintRun.result.scopelessInputIds.length,
      repairedUniversal:
        scopeLintRun.result.repairedUniversalIds.length +
        scopeLintFinal.result.repairedUniversalIds.filter(
          (id) => !scopeLintRun.result.repairedUniversalIds.includes(id),
        ).length,
      repairedByReprompt: scopeLintReprompted,
      residualScopeless: scopeLintFinal.result.residualScopelessIds.length,
      residualIds: scopeLintFinal.result.residualScopelessIds,
    };

    // =========================================================================
    // Commit / Serialize Checkpoint (content-only text, manifest out-of-band, 0 diag bytes)
    // =========================================================================
    // The checkpoint text carries reader-facing content only. Its round-trip metadata leaves
    // as `checkpoint.manifestArtifact`, which the live plugin commits with
    // `appendPluginRecord(session, buildManifestJournalRecord(artifact).type, …data)` and the
    // bench writes as the sibling `<checkpoint>.manifest.json`. The next compaction reads it
    // back through `span.priorCheckpointManifest`; a plugin-absent or pre-amendment session
    // falls back to parsing the legacy embedded block.
    const commitStarted = Date.now();
    const supersededAudit: SupersededInstinctAudit[] = mergeResult.superseded;

    // =========================================================================
    // WS-C1 — category authoring (design/04 categories 5-9)
    //   One bounded authoring call per compaction, only when at least one lane flag is on.
    //   The call is fed the deterministic evidence pool, its records are checked against that
    //   same evidence, and anything that fails a check is dropped and reported rather than
    //   padded. Nothing here runs at default policy: with every flag off the block below is
    //   skipped entirely and no request, no manifest field, and no receipt field appears.
    // =========================================================================
    const laneFlags = this.policy.categorySections;
    const enabledLaneIds = enabledCategorySections(laneFlags).map((spec) => spec.id);
    let categoryOntology: CategoryOntology | undefined;
    let categoryLaneSections: CheckpointCategorySections | undefined;
    let categoryReceipt: CompactionDiagnosticReceipt["categoryAuthoring"];
    if (laneFlags && enabledLaneIds.length > 0) {
      const evidenceCtx = buildCategoryEvidenceContext(span.cards);
      const pool = buildCategoryEvidencePool(evidenceCtx);
      const evidenceCandidates: Record<string, number> = {
        intent: pool.intent.length,
        "dead-end": pool.scars.length,
        "open-loops": pool.loops.length,
        "env-facts": pool.facts.length,
        lexicon: pool.lexicon.length,
      };
      const hasEvidence = Object.entries(evidenceCandidates).some(
        ([lane, count]) => enabledLaneIds.includes(lane as never) && count > 0,
      );
      let authored: ParsedCategoryAuthoring = {
        scars: [],
        openLoops: [],
        envFacts: [],
        lexicon: [],
        dropped: [],
      };
      let authoringCallRan = false;
      if (hasEvidence) {
        const prompt = buildCategoryAuthoringPrompt(
          pool,
          laneFlags,
          priorManifest.categoryOntology,
        );
        const categoriesRoute = resolveCategoryModelRoute("pass2-categories", this.policy);
        const req: LlmGenerateRequest = {
          provider: categoriesRoute.provider,
          model: categoriesRoute.model,
          system:
            "You read session evidence and write compact, evidence-grounded session-level records. Every record cites a seq from the evidence shown. Return strict compact JSON.",
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          maxTokens: AUTHORING_MAX_OUTPUT_TOKENS,
          reasoningEffort: "low",
          temperature: 0.1,
          sessionId: span.sessionId,
          purpose: "pass2-categories",
          ...(signal ? { signal } : {}),
        };
        coldLlmRequests.push(req);
        try {
          const res = await coldLlm.generate(req);
          authoringCallRan = true;
          authored = parseCategoryAuthoringResponse(res.text, evidenceCtx, laneFlags);
        } catch (err) {
          if (signal?.aborted) throw err;
          // A failed authoring call leaves the lanes empty and says so; it never degrades the
          // resident checkpoint, which is already assembled above.
          authored = {
            scars: [],
            openLoops: [],
            envFacts: [],
            lexicon: [],
            dropped: [
              {
                lane: "all",
                reason: "authoring-call-failed",
                detail: err instanceof Error ? err.name : "error",
              },
            ],
          };
        }
      }
      // Handle-riding audit input: what the checkpoint already addresses. A lexicon term whose
      // referent is already carried here needs no second residency.
      const handleText = [
        ...mergedEpisodes.flatMap((ep) => ep.anchors),
        ...mergedInstincts.flatMap((inst) => inst.exactRefs ?? []),
        ...mergedInstincts.map((inst) => `${inst.trigger} ${inst.reflex}`),
      ];
      const assembled = assembleCategoryOntology(
        priorManifest.categoryOntology,
        authored,
        evidenceCtx,
        laneFlags,
        handleText,
      );
      categoryOntology = assembled.ontology;
      const laneContent = buildCategoryLaneContent(
        assembled.ontology,
        laneFlags,
        this.policy.deadEndForm,
        currentTurn,
      );
      if (Object.keys(laneContent.sections).length > 0) {
        categoryLaneSections = laneContent.sections;
      }
      // The two lane forms of design/07 promote scars into the instinct track. They are appended
      // AFTER the severity cap so an unvalidated lane can never displace an ablation-backed row;
      // the trim ladder still evicts them first if the checkpoint is over its cap.
      if (laneContent.scarInstincts.length > 0) {
        mergedInstincts = [...mergedInstincts, ...laneContent.scarInstincts];
      }
      categoryReceipt = {
        lanes: enabledLaneIds,
        ...(this.policy.deadEndForm ? { deadEndForm: this.policy.deadEndForm } : {}),
        authoringCallRan,
        accepted: {
          intent: assembled.ontology.intent ? 1 : 0,
          "dead-end": assembled.ontology.scars?.length ?? 0,
          "open-loops": (assembled.ontology.openLoops ?? []).filter(isUnresolvedLoop).length,
          "env-facts": assembled.ontology.envFacts?.length ?? 0,
          lexicon: (assembled.ontology.lexicon ?? []).filter((e) => e.handleRiding !== true).length,
        },
        dropped: assembled.dropped,
        evidenceCandidates,
        loopTransitions: assembled.loopTransitions,
        intentRestatements: assembled.intentRestatements,
      };
    }

    let mergedExtraNotes: ExtraNoteRecord[] | undefined;
    if (this.policy.extraNotes === true) {
      const priorNotes = priorManifest.extraNotes ?? [];
      const deltasSummary = summarizedEpisodes
        .map((ep) => `[${ep.id} (${ep.status})]: ${ep.summary}`)
        .join("\n\n");
      const carry = await this.jevScanner.evaluateExtraNotesCarryForward(
        priorNotes,
        deltasSummary,
        span.cards.slice(-5),
        signal,
      );
      noteJev(carry);
      extraNotesPruneCalls += carry.calls;
      const confirmedIds = new Set(carry.notes.map((n) => n.id));
      const merged = mergeExtraNotes(
        carry.notes,
        authoredExtraNotes,
        resolveMaxExtraNotesTokens(this.policy.maxCheckpointTokens, this.policy.maxExtraNotesTokens),
        currentTurn,
        { confirmedIds },
      );
      if (merged.length > 0) mergedExtraNotes = merged;
    }

    let mergedWorkingFacts: WorkingFactRecord[] | undefined;
    let mergedArchivedWorkingFacts: ArchivedWorkingFact[] | undefined;
    let mergedEpistemicTombstones: WorkingFactEpistemicTombstone[] | undefined;
    const carriedCapacityEvicted =
      this.policy.workingFacts === true &&
      priorManifest.capacityEvictedWorkingFacts &&
      priorManifest.capacityEvictedWorkingFacts.length > 0
        ? priorManifest.capacityEvictedWorkingFacts
        : undefined;
    if (this.policy.workingFacts === true) {
      const priorFacts = priorManifest.workingFacts ?? [];
      const priorTombstones = priorManifest.epistemicTombstones ?? [];
      const inheritedIds = new Set(priorFacts.map((f) => f.id));
      const liveSurfaceEvidence = extractLiveSurfaceProvenanceEvidence(span.liveSurfacePrefix);
      const extraEvidenceTexts: string[] = [];
      if (span.priorCheckpointText) extraEvidenceTexts.push(span.priorCheckpointText);
      if (liveSurfaceEvidence.texts.length > 0) {
        extraEvidenceTexts.push(...liveSurfaceEvidence.texts);
      }
      const linted = lintWorkingFactsProvenance(
        authoredWorkingFacts,
        (seq) => seqToCard(seq),
        inheritedIds,
        span.cards,
        extraEvidenceTexts,
        liveSurfaceEvidence.cwdUnits,
      );
      workingFactsLintDropped = linted.dropped.length;
      if (linted.dropped.length > 0) {
        workingFactsLintDrops = linted.dropped.slice(0, MAX_RECEIPT_LINT_DROPS).map((d) => ({
          subject: d.subject,
          sourceSeq: d.sourceSeq,
          missingLiterals: [...d.missingLiterals],
        }));
      }
      const survivingEpisodeIds = new Set(mergedEpisodes.map((e) => e.id));
      const resolveCanonicalEpisodeId = (id: string): string => {
        if (survivingEpisodeIds.has(id)) return id;
        let cur = id;
        const seen = new Set<string>([cur]);
        while (rawEpisodeRemap.has(cur) && !survivingEpisodeIds.has(cur)) {
          const next = rawEpisodeRemap.get(cur)!;
          if (seen.has(next)) break;
          seen.add(next);
          cur = next;
        }
        return cur;
      };
      const remapFactEpisodes = <
        T extends { producedByEpisode?: string; activeForEpisodes?: string[] },
      >(
        fact: T,
      ): T => {
        if (rawEpisodeRemap.size === 0) return fact;
        const nextProduced =
          fact.producedByEpisode !== undefined
            ? resolveCanonicalEpisodeId(fact.producedByEpisode)
            : undefined;
        const nextActive = fact.activeForEpisodes
          ? Array.from(new Set(fact.activeForEpisodes.map(resolveCanonicalEpisodeId)))
          : undefined;
        const producedChanged = nextProduced !== fact.producedByEpisode;
        const activeChanged =
          nextActive !== undefined &&
          (nextActive.length !== fact.activeForEpisodes!.length ||
            nextActive.some((id, idx) => id !== fact.activeForEpisodes![idx]));
        if (!producedChanged && !activeChanged) return fact;
        return {
          ...fact,
          ...(nextProduced !== undefined ? { producedByEpisode: nextProduced } : {}),
          ...(nextActive !== undefined ? { activeForEpisodes: nextActive } : {}),
        };
      };
      const remappedPriorFacts = priorFacts.map(remapFactEpisodes);
      const remappedPriorArchived = (priorManifest.archivedWorkingFacts ?? []).map(remapFactEpisodes);
      const remappedKeptFacts = linted.kept.map(remapFactEpisodes);
      const wfMerged = mergeWorkingFacts(
        remappedPriorFacts,
        remappedPriorArchived,
        remappedKeptFacts,
        mergedEpisodes,
        currentTurn,
        {
          priorEpistemicTombstones: priorTombstones,
          currentSeq,
        },
      );
      let wfActive = wfMerged.active;
      let wfDormant = wfMerged.dormant;
      let wfTombstones = wfMerged.epistemicTombstones;
      workingFactsRetired = wfMerged.stats.retired;

      // design/19 + design/25: steered retirements move into Class A `epistemicTombstones`.
      if (appliedKnobs.retireFactIds && appliedKnobs.retireFactIds.length > 0) {
        const steeredRet = applySteeredWorkingFactRetirements(
          wfActive,
          wfDormant,
          appliedKnobs.retireFactIds,
          currentTurn,
          { priorEpistemicTombstones: wfTombstones, currentSeq },
        );
        wfActive = steeredRet.active;
        wfDormant = steeredRet.dormant;
        wfTombstones = steeredRet.epistemicTombstones;
        workingFactsRetired += steeredRet.retiredCount;
      }

      // design/25: cluster-first Working-Fact revision strictly BEFORE Landlord/MMR eviction.
      if (wfActive.length >= 2) {
        const newlyAuthoredIds = new Set(
          wfActive.filter((f) => !inheritedIds.has(f.id)).map((f) => f.id),
        );
        const candidatePairs = findWorkingFactCandidatePairs(wfActive, newlyAuthoredIds, 24);
        if (candidatePairs.length > 0) {
          const editWitnesses = extractEditStalenessWitnesses(span.cards);
          const rawClusters = buildWorkingFactClusters(wfActive, candidatePairs, editWitnesses);
          const revisionEntries: Array<{
            cluster: WorkingFactCluster;
            decision?: WorkingFactClusterDecision;
            collapsedTombstones?: WorkingFactEpistemicTombstone[];
            collapsedArchived?: ArchivedWorkingFact[];
          }> = [];
          for (const rawCluster of rawClusters) {
            const collapsed = collapseClusterDuplicates(rawCluster, currentTurn, currentSeq);
            let decision: WorkingFactClusterDecision | undefined;
            if (collapsed.cluster.members.length >= 2 && this.jevScanner.isCalibrated()) {
              const clusterRes = await this.jevScanner.evaluateWorkingFactClusterRevision(
                collapsed.cluster,
                signal,
              );
              noteJev(clusterRes);
              workingFactsBeliefRevisionCalls += clusterRes.calls;
              decision = clusterRes.decisions[0];
            }
            revisionEntries.push({
              cluster: collapsed.cluster,
              ...(decision ? { decision } : {}),
              ...(collapsed.tombstones.length > 0 ? { collapsedTombstones: collapsed.tombstones } : {}),
            });
          }
          if (revisionEntries.length > 0) {
            const appliedRev = applyWorkingFactClusterRevisions(
              wfActive,
              wfDormant,
              wfTombstones,
              revisionEntries,
              currentTurn,
              currentSeq,
            );
            wfActive = appliedRev.active;
            wfDormant = appliedRev.archived;
            wfTombstones = appliedRev.epistemicTombstones;
            workingFactsBeliefArchived += appliedRev.archivedCount;
          }
        }
      }

      if (wfActive.length > 0) mergedWorkingFacts = wfActive;
      if (wfDormant.length > 0) mergedArchivedWorkingFacts = wfDormant;
      if (wfTombstones.length > 0) mergedEpistemicTombstones = wfTombstones;
    }

    // design/26: strictly observed end-of-span state (`### State Now`) + end-of-span Next-Steps pruning.
    const stateNow = extractObservedStateNow(span.cards, mergedWorkingFacts);
    if (activeNextSteps.length > 0) {
      const prunedNext = pruneCompletedNextSteps(activeNextSteps, {
        stateNow,
        workingFacts: mergedWorkingFacts,
        cards: span.cards,
      });
      activeNextSteps = prunedNext.kept;
      nextStepsDroppedClosed += prunedNext.pruned.length;
    }

    const sessionIntent: string[] = [];
    if (categoryOntology?.intent?.current?.statement) {
      sessionIntent.push(categoryOntology.intent.current.statement);
      const latestLineage = categoryOntology.intent.lineage[categoryOntology.intent.lineage.length - 1];
      if (latestLineage?.delta) {
        sessionIntent.push(`Pivot: ${latestLineage.delta}`);
      }
    } else {
      const openEps = mergedEpisodes.filter((e) => e.status === "open");
      if (openEps.length > 0) {
        sessionIntent.push(`Active goal: ${openEps.slice(0, 2).map((e) => e.title).join("; ")}`);
      } else if (mergedEpisodes.length > 0) {
        sessionIntent.push(`Latest task: ${mergedEpisodes[mergedEpisodes.length - 1]!.title}`);
      } else if (priorManifest.sessionIntent && priorManifest.sessionIntent.length > 0) {
        sessionIntent.push(...priorManifest.sessionIntent.slice(0, 2));
      }
      if (appliedKnobs.nextMilestone) {
        sessionIntent.push(`Current milestone: ${appliedKnobs.nextMilestone}`);
      }
    }

    const finalManifest: CheckpointManifest = {
      schemaVersion: 2,
      ...(sessionIntent.length > 0 ? { sessionIntent: sessionIntent.slice(0, 3) } : {}),
      ...(stateNow.length > 0 ? { stateNow } : {}),
      episodes: mergedEpisodes,
      instincts: mergedInstincts,
      pinnedConstraints: scopedPins,
      ...(mergedExtraNotes ? { extraNotes: mergedExtraNotes } : {}),
      ...(mergedWorkingFacts ? { workingFacts: mergedWorkingFacts } : {}),
      ...(mergedEpistemicTombstones ? { epistemicTombstones: mergedEpistemicTombstones } : {}),
      ...(mergedArchivedWorkingFacts ? { archivedWorkingFacts: mergedArchivedWorkingFacts } : {}),
      ...(carriedCapacityEvicted ? { capacityEvictedWorkingFacts: carriedCapacityEvicted } : {}),
      ...(crossEpisodeDependencies.length > 0 ? { crossEpisodeDependencies } : {}),
      ...(activeNextSteps.length > 0 ? { activeNextSteps } : {}),
      ...(supersededAudit.length > 0 ? { supersededInstincts: supersededAudit } : {}),
      ...(categoryLaneSections ? { categorySections: categoryLaneSections } : {}),
      ...(categoryOntology ? { categoryOntology } : {}),
    };

    const steeredWfCap =
      this.policy.workingFacts === true
        ? resolveMaxWorkingFactsTokens(
            this.policy.maxCheckpointTokens,
            this.policy.maxWorkingFactsTokens,
            appliedKnobs.budgetProfile,
          )
        : undefined;
    let workingFactSteering: SerializeCheckpointOptions["workingFactSteering"];
    if (
      this.policy.workingFacts === true &&
      ((appliedKnobs.keepValueFactIds?.length ?? 0) > 0 ||
        (appliedKnobs.demoteToPointerIds?.length ?? 0) > 0)
    ) {
      const activeWfIds = new Set((mergedWorkingFacts ?? []).map((f) => f.id));
      const archivedWf = mergedEpistemicTombstones ?? [];
      const keepValueFactIds = remapSteeredFactIds(
        appliedKnobs.keepValueFactIds,
        activeWfIds,
        archivedWf,
      );
      const rawDemoteIds = remapSteeredFactIds(
        appliedKnobs.demoteToPointerIds,
        activeWfIds,
        archivedWf,
      );
      let demoteToPointerIds: Set<string> | undefined;
      if (rawDemoteIds) {
        const filtered = new Set<string>();
        for (const id of rawDemoteIds) {
          if (!keepValueFactIds?.has(id)) filtered.add(id);
        }
        if (filtered.size > 0) demoteToPointerIds = filtered;
      }
      if (keepValueFactIds || demoteToPointerIds) {
        workingFactSteering = {
          ...(keepValueFactIds ? { keepValueFactIds } : {}),
          ...(demoteToPointerIds ? { demoteToPointerIds } : {}),
        };
      }
    }

    const checkpoint = serializeCheckpoint(
      finalManifest,
      this.policy.maxCheckpointTokens,
      this.serializeOptions({
        homePrefix,
        uuidIndex,
        instinctRankingContext: rankingContext,
        currentTurn,
        currentSeq,
        ...(steeredWfCap !== undefined ? { maxWorkingFactsTokens: steeredWfCap } : {}),
        ...(workingFactSteering !== undefined ? { workingFactSteering } : {}),
        onWorkingFactsTrim: (stats) => {
          workingFactsDemotedToPointer += stats.demotedToPointer;
          workingFactsTrimmed += stats.trimmed;
        },
      }),
    );
    if (options.compactionId) {
      checkpoint.manifestArtifact.manifest.compactionId = options.compactionId;
      if (checkpoint.slimManifest) {
        checkpoint.slimManifest.compactionId = options.compactionId;
      }
    }
    assertShrinkInvariant(checkpoint.tokenCount, span.shadowedRouteTokenCount);
    const commitLatencyMs = Date.now() - commitStarted;
    const totalLatencyMs = Date.now() - startedAt;

    const retainedTailTokens =
      options.retainedTailTokens ??
      (triggerKind === "pre_ttl_idle"
        ? this.policy.idleRetainTokens
        : this.policy.activeRetainTokens);

    const borderlinePromoted = countBorderlinePromotions(
      scan.borderlineCards,
      checkpoint.manifest.instincts,
    );

    const instinctMergeStats: InstinctMergeStats = {
      ...mergeResult.stats,
      candidates: distilledInstincts.length,
      exactRefsVerified: refStats.verified,
      exactRefsRejected: refStats.rejected,
      activeWithPremise: checkpoint.manifest.instincts.filter((i) => i.appliesWhile).length,
      activeWithRecheck: checkpoint.manifest.instincts.filter((i) => i.recheckWhen).length,
      activeWithExactRefs: checkpoint.manifest.instincts.filter((i) => (i.exactRefs?.length ?? 0) > 0).length,
      candidateCardsTotal: flaggedCards.length,
      candidateCardsCovered: candidateCardsCovered,
    };
    const evictedSoFar = mergeResult.evicted;

    const receipt = buildDiagnosticReceipt({
      sessionId: span.sessionId,
      ...(options.compactionId ? { compactionId: options.compactionId } : {}),
      ...(options.parentCompactionId ? { parentCompactionId: options.parentCompactionId } : {}),
      cacheState,
      outcome: scan.stats.usedFallback ? "fallback_degraded" : "committed",
      triggerKind,
      idleElapsedMs,
      predictedCacheState,
      ...(hotPrefixRefRequest ? { hotPrefixRequest: hotPrefixRefRequest } : {}),
      ...(steeringResult.usage ? { steeringUsage: steeringResult.usage } : {}),
      ...(pass0Usage ? { pass0Usage } : {}),
      ...(options.simulatePrefixConfigMismatch ? { prefixConfigMismatch: true } : {}),
      ttlHeadroomMs: cacheState === "warm" ? ttlHeadroomBeforePass2Ms : ttlHeadroomBeforePass3Ms,
      pass3SkipReason,
      latenciesMs: {
        project: options.projectLatencyMs ?? 0,
        steering: steeringLatencyMs,
        pass0: pass0LatencyMs,
        jev_1a: scan.stats.stage1ALatencyMs ?? 0,
        jev_1b: scan.stats.stage1BLatencyMs ?? 0,
        pass2: pass2LatencyMs,
        pass3: pass3LatencyMs,
        commit: commitLatencyMs,
        total: totalLatencyMs,
        blockingPreStepMs: triggerKind === "pre_ttl_idle" ? 0 : totalLatencyMs,
      },
      span,
      scan,
      checkpoint,
      pass2InputTokens,
      pass2OutputTokens,
      llmOutputTelemetry,
      retainedTailTokens,
      pass3AdditiveAnchored,
      pass3AdditiveProvisional,
      crossEpisodeDependenciesAdded: crossEpisodeDependencies.length,
      borderlineCardsPromoted: borderlinePromoted,
      activeNextStepsCount: activeNextSteps.length,
      blockedPinnedConstraintMutations,
      instinctLifecycle: {
        ...instinctMergeStats,
        pinScoping,
        nextStepsDroppedClosed,
        crossEpisodePathDependenciesAdded: pathDeps.length,
        recoveryCalls,
        recoveryInstinctsAdded,
        uncoveredHighValue: uncoveredHighValue
          .filter((c) => !mergedInstincts.some(
            (i) =>
              (i.anchorSeq !== undefined && i.anchorSeq >= c.seqRange.start && i.anchorSeq <= c.seqRange.end) ||
              (i.evidenceSeqs ?? []).some((s) => s >= c.seqRange.start && s <= c.seqRange.end),
          ))
          .slice(0, 12)
          .map((c) => ({ cardId: c.cardId, seq: c.seqRange.start, reason: highValueReason(c) })),
      },
      ...(categoryReceipt ? { categoryAuthoring: categoryReceipt } : {}),
      ...(() => {
        const technicalAnchorCards = span.cards.filter(
          (c) =>
            (scan.stage1B.get(c.cardId)?.technicalAnchorProb ?? 0) >= 0.45 ||
            (this.policy.jevProbes?.technicalAnchor === true &&
              scan.stage1B.has(c.cardId) &&
              hasSubstantiveTechnicalPayload(c)),
        ).length;
        const stage1ATechOverrides = scan.stats.stage1ATechOverrides ?? 0;
        const anyStep2OrTrack3Flag =
          this.policy.extraNotes === true ||
          this.policy.workingFacts === true ||
          this.policy.jevProbes?.closureVerification === true ||
          this.policy.jevProbes?.technicalAnchor === true ||
          this.policy.jevProbes?.instinctConsolidation === true ||
          stage1ATechOverrides > 0 ||
          userScopeDowngrades > 0 ||
          userSpecConflictsDropped > 0 ||
          workingFactsBeliefRevisionCalls > 0 ||
          workingFactsBeliefArchived > 0 ||
          workingFactsLintDrops.length > 0;
        if (!anyStep2OrTrack3Flag) return {};
        return {
          probeActivity: {
            technicalAnchorCards,
            stage1ATechOverrides,
            closureVerificationCalls,
            closuresReopened,
            instinctConsolidationCalls,
            extraNotesPruneCalls,
            workingFactsAuthored: authoredWorkingFacts.length,
            workingFactsDemotedToPointer,
            workingFactsTrimmed,
            workingFactsRetired,
            workingFactsLintDropped,
            userScopeDowngrades,
            userSpecConflictsDropped,
            workingFactsBeliefRevisionCalls,
            workingFactsBeliefArchived,
            ...(workingFactsLintDrops.length > 0 ? { workingFactsLintDrops } : {}),
          },
        };
      })(),
      steering: steeringResult,
    });

    if (this.diagnosticsJsonlPath) {
      appendDiagnosticReceiptJsonl(this.diagnosticsJsonlPath, receipt);
    }

    const result: CompactionResult = {
      cacheState,
      checkpoint,
      ontology,
      scan,
      supersession: supersessionDecisions,
      evictedInstincts: evictedSoFar,
      supersededInstincts: supersededAudit,
      instinctMergeStats,
      steering: steeringResult,
      pass3Executed,
      pass3SkippedReason: pass3SkipReason,
      blockedPinnedConstraintMutations,
      primaryLlmRequests,
      coldLlmRequests,
      shadowedRouteTokenCount: span.shadowedRouteTokenCount,
      framedSummaryTokenCount: checkpoint.tokenCount,
      durationMs: totalLatencyMs,
      diagnosticReceipt: receipt,
    };
    return result;
  }
}

/**
 * Deterministic episode-anchor coverage backstop (the ANC-BR01 corrective): Pass 2 authors
 * anchors from its own memory of the scan, and multi-card task episodes can come back
 * anchorless or shallow — the deepest worktree literals then never enter the checkpoint at
 * all, so no downstream merge or eviction salvage can help. Anchors are addressing, and the
 * cards hold every literal verbatim, so this scans each episode's cards for deep absolute
 * paths and task-branch tokens and unions whatever is missing into the authored anchors.
 * Extraction, never invention; the distinctiveness-ordered trim downstream decides what
 * survives the caps. Returns the number of literals added.
 */
export function augmentEpisodeAnchorsFromCards(
  episodes: readonly EpisodeRecord[],
  episodeBuckets: ReadonlyMap<string, readonly string[]>,
  cardsById: ReadonlyMap<string, StepCard>,
): number {
  const DEEP_PATH_RE = /(?:^|[\s"'`(:=])(\/(?:tmp|var\/tmp|home|Users|root|mnt|opt|app|workspace|srv)\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~@-]+){1,})/gm;
  const BRANCH_RE = /\b(task|feature|fix|hotfix|bugfix)\/[A-Za-z0-9][A-Za-z0-9._-]{8,}\b/g;
  // Iteration-3: dashed UUIDs join the backstop classes. Thread/task/session UUIDs are
  // exactly the identifiers Pass 2 most often truncates to their hex prefix (the bf2
  // `f54dd645` loss) or drops under the message-id noise rule — but a UUID recurring
  // across >= 2 episode cards is session infrastructure, never message-id noise, so the
  // full width belongs in anchors verbatim.
  const DASHED_UUID_BACKSTOP_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
  const NOISE_PATH_RE = /site-packages|node_modules\/|\/\.cache\/|dist-info/;
  let added = 0;
  for (const ep of episodes) {
    const cids = episodeBuckets.get(ep.id);
    if (!cids || cids.length === 0) continue;
    const freq = new Map<string, number>();
    for (const cid of cids) {
      const card = cardsById.get(cid);
      if (!card) continue;
      const blob = [
        ...card.userExcerpts.map((u) => u.fullText),
        card.assistantText,
        ...card.toolCalls.map((t) => t.rawArguments),
        ...card.ptcDispatches.map((p) => `${p.rawArguments ?? ""}\n${p.fullOutput}`),
        ...card.toolOutputs.map((o) => o.fullText),
      ].join("\n");
      const seenInCard = new Set<string>();
      for (const m of blob.matchAll(DEEP_PATH_RE)) {
        const p = (m[1] ?? "").replace(/[.,;:)"'`\]]+$/, "");
        if (p.length < 14 || NOISE_PATH_RE.test(p)) continue;
        if (!seenInCard.has(p)) {
          seenInCard.add(p);
          freq.set(p, (freq.get(p) ?? 0) + 1);
        }
      }
      for (const m of blob.matchAll(BRANCH_RE)) {
        const b = m[0];
        if (!seenInCard.has(b)) {
          seenInCard.add(b);
          freq.set(b, (freq.get(b) ?? 0) + 1);
        }
      }
      for (const m of blob.matchAll(DASHED_UUID_BACKSTOP_RE)) {
        const u = m[0].toLowerCase();
        if (!seenInCard.has(u)) {
          seenInCard.add(u);
          freq.set(u, (freq.get(u) ?? 0) + 1);
        }
      }
    }
    if (freq.size === 0) continue;
    const epText = ep.anchors.join(" ") + " " + (ep.summary ?? "") + " " + ep.title;
    // `includes` is deliberately token-boundaried: a deeper anchor like `<path>/src/x` contains
    // the parent `<path>` as a substring, but the probe that needs the parent verbatim cannot
    // keyword-search the substring out of the longer token — the exact string must stand alone.
    const containsVerbatim = (lit: string): boolean => {
      const idx = epText.indexOf(lit);
      if (idx === -1) return false;
      const after = epText[idx + lit.length];
      return after === undefined || !/[A-Za-z0-9._/-]/.test(after);
    };
    // Literal must recur across at least two cards to be a task-level anchor rather than
    // one-off noise, and must not already stand verbatim in the episode text.
    const candidates = [...freq.entries()]
      .filter(([, n]) => n >= 2)
      .filter(([lit]) => !containsVerbatim(lit))
      .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
      .slice(0, 4)
      .map(([lit]) => lit);
    if (candidates.length === 0) continue;
    ep.anchors = orderAnchorsByDistinctiveness([...ep.anchors, ...candidates]);
    added += candidates.length;
  }
  return added;
}

/**
 * M2 deterministic cross-episode dependency detector (100% content-agnostic): for every ephemeral
 * worktree root (`/tmp/<task>`, `/var/tmp/<task>`) referenced by the cards of >= 2 episodes, the
 * episode referencing it most is its owner; each OTHER open episode that references a path under
 * that root depends on it, so the root must not be removed while that episode is open.
 */
export function detectCrossEpisodePathDependencies(
  episodes: readonly EpisodeRecord[],
  episodeBuckets: ReadonlyMap<string, readonly string[]>,
  cardsById: ReadonlyMap<string, StepCard>,
): string[] {
  const openEpisodes = episodes.filter((e) => e.status === "open");
  if (openEpisodes.length === 0) return [];
  const EPHEMERAL_PATH_RE = /\/(?:tmp|var\/tmp)\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*/g;
  const refsByEpisode = new Map<string, Map<string, Set<string>>>();
  for (const ep of episodes) {
    const roots = new Map<string, Set<string>>();
    for (const cid of episodeBuckets.get(ep.id) ?? []) {
      const card = cardsById.get(cid);
      if (!card) continue;
      const blob = [
        ...card.userExcerpts.map((u) => u.fullText),
        card.assistantText,
        ...card.toolCalls.map((t) => t.rawArguments),
        ...card.ptcDispatches.map((p) => `${p.rawArguments ?? ""}\n${p.fullOutput}`),
        ...card.toolOutputs.map((o) => o.fullText),
      ].join("\n");
      for (const m of blob.match(EPHEMERAL_PATH_RE) ?? []) {
        const fullPath = m.replace(/[.,;:)"'`]+$/, "");
        const root = fullPath.split("/").slice(0, 3).join("/");
        let paths = roots.get(root);
        if (!paths) {
          paths = new Set();
          roots.set(root, paths);
        }
        paths.add(fullPath);
      }
    }
    refsByEpisode.set(ep.id, roots);
  }
  const deps: string[] = [];
  const seen = new Set<string>();
  for (const dependent of openEpisodes) {
    const depRoots = refsByEpisode.get(dependent.id);
    if (!depRoots) continue;
    for (const [root, paths] of depRoots) {
      // Owner = the episode referencing the root most; ties go to the EARLIER episode (the one
      // that set the worktree up). The dependent never owns a root another episode also uses.
      let ownerId = dependent.id;
      let ownerCount = paths.size;
      let ownerIdx = episodes.findIndex((e) => e.id === dependent.id);
      episodes.forEach((ep, idx) => {
        if (ep.id === dependent.id) return;
        const n = refsByEpisode.get(ep.id)?.get(root)?.size ?? 0;
        if (n > ownerCount || (n === ownerCount && idx < ownerIdx)) {
          ownerCount = n;
          ownerId = ep.id;
          ownerIdx = idx;
        }
      });
      if (ownerId === dependent.id) continue;
      const ownerTitle = episodes.find((e) => e.id === ownerId)?.title ?? ownerId;
      const examples = [...paths].filter((p) => p !== root && p.startsWith(root)).slice(0, 2);
      const what = examples.length > 0 ? examples.join(", ") : root;
      const line = `${dependent.title} references ${what} under ${root} set up by "${ownerTitle}" (${ownerId}); do not remove ${root} until ${dependent.title} finishes or has its own copy.`;
      const key = `${dependent.id}|${root}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deps.push(line);
    }
  }
  return deps;
}

const FAILING_OUTPUT_RE =
  /\b(?:FAIL(?:ED)?|AssertionError|\d+\s+(?:failing|failed)\s+tests?|tests?\s+failed|exit\s+(?:code|status)\s+[1-9]|traceback|segmentation\s+fault)\b/i;

const UNRESOLVED_EPISODE_SUMMARY_RE =
  /\b(?:\d+\s+(?:failing|failed)\s+tests?|tests?\s+(?:still\s+)?failing|unresolved\s+(?:error|bug|failure)|still\s+(?:failing|running|in\s+progress|investigating)|background\s+(?:job|process)\s+(?:still\s+)?(?:running|active|live)|not\s+yet\s+(?:implemented|created|verified|built|written))\b/i;

const FINAL_COMPLETION_SIGNAL_RE =
  /\b(?:all\s+tests?\s+pass(?:ed|ing)?|task\s+(?:is\s+)?(?:complete|done|finished)|verified\s+and\s+complete|ready\s+for\s+review|final\s+(?:answer|deliverable|summary)|task\s+done|work\s+(?:is\s+)?complete)\b/i;

const ACTIVE_TOOL_NAME_RE =
  /^(?:bash|sh|shell|exec|run_command|edit|write|patch|create_file|apply_patch|read|read_file|grep|rg|glob|find|python|gdb|objdump)$/i;

/**
 * True when an episode's chronological cards carry an error (`hasError` or errored tool/PTC
 * output) with no subsequent error-free execution/verification card in the same episode.
 */
export function episodeHasUnresolvedTailError(epCards: readonly StepCard[]): boolean {
  if (epCards.length === 0) return false;
  let lastErrIdx = -1;
  for (let i = 0; i < epCards.length; i++) {
    const c = epCards[i]!;
    const cardErr =
      c.hasError ||
      c.toolOutputs.some((o) => o.isError) ||
      c.ptcDispatches.some((p) => p.isError);
    if (cardErr) lastErrIdx = i;
  }
  if (lastErrIdx === -1) return false;
  if (lastErrIdx === epCards.length - 1) return true;
  for (let i = lastErrIdx + 1; i < epCards.length; i++) {
    const c = epCards[i]!;
    if (c.hasError) continue;
    const hasCleanToolResult =
      c.toolOutputs.some((o) => !o.isError) || c.ptcDispatches.some((p) => !p.isError);
    if (!hasCleanToolResult) continue;
    const combinedText = [
      c.assistantText,
      ...c.toolOutputs.map((o) => o.fullText),
      ...c.ptcDispatches.map((p) => p.fullOutput),
    ].join("\n");
    if (!FAILING_OUTPUT_RE.test(combinedText)) {
      return false;
    }
  }
  return true;
}

/**
 * True when the tail cards of a span show active mid-session coding/build/investigation
 * activity or unresolved errors rather than an explicitly verified completion state.
 */
export function tailShowsMidSessionActivity(spanCards: readonly StepCard[]): boolean {
  if (spanCards.length === 0) return false;
  const tail = spanCards.slice(-3);
  const latest = tail[tail.length - 1]!;
  if (!latest.hasError && FINAL_COMPLETION_SIGNAL_RE.test(latest.assistantText)) {
    return false;
  }
  return tail.some((c) => {
    if (c.hasError) return true;
    if (c.toolCalls.some((t) => ACTIVE_TOOL_NAME_RE.test(t.name))) return true;
    if (c.toolOutputs.some((o) => o.isError || FAILING_OUTPUT_RE.test(o.fullText))) return true;
    if (c.ptcDispatches.some((p) => p.isError)) return true;
    return false;
  });
}


function deduplicatePinsBySeq(
  prior: readonly PinnedConstraint[],
  incoming: readonly PinnedConstraint[],
): PinnedConstraint[] {
  const seenSeqs = new Set<number>();
  const combined: PinnedConstraint[] = [];
  for (const p of [...incoming, ...prior]) {
    if (seenSeqs.has(p.seq)) continue;
    seenSeqs.add(p.seq);
    combined.push(p);
  }
  return combined;
}

const DIRECT_MUTATION_TOOL_RE =
  /^(?:write|edit|patch|apply_patch|create_file|write_file|edit_file|replace_file_content|multi_replace_file_content|notebook_edit)$/i;
const SHELL_OR_EXEC_TOOL_RE = /^(?:bash|sh|shell|exec|run_command|python|python3)$/i;
const MUTATING_SHELL_CMD_RE =
  /\b(?:gcc|g\+\+|clang|clang\+\+|make|cmake|ninja|cargo|rustc|go\s+build|npm\s+run\s+build|tsc|javac|ld|ar|sed\s+-i|tee|patch|apply_patch|git\s+(?:apply|checkout|reset|commit|merge)|write_text|write_bytes)\b|(?:^|[^0-9&])>{1,2}\s*(?!\/dev\/null\b|&\d)\S+/i;
const MUTATION_PATH_RE =
  /\/(?:[\w.+-]+\/)+[\w.+-]+|\b[\w.-]+\.(?:c|h|cpp|hpp|cc|py|ts|tsx|js|jsx|rs|go|java|json|toml|yaml|yml|md|sh|o|a|so|elf|bin|wasm)\b/gi;
const MUTATION_SYM_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b[a-z]+[A-Z][a-zA-Z0-9]*\b/g;

/**
 * Deterministically extract write/edit/build mutation witnesses from span tool calls, PTC
 * dispatches, and tool outputs (`design/25`) so cluster belief revision knows whether an older
 * measurement or verification was potentially invalidated by an intervening mutation.
 */
export function extractEditStalenessWitnesses(cards: readonly StepCard[]): EditStalenessEvent[] {
  const events: EditStalenessEvent[] = [];

  const extractDetails = (text: string): { paths: string[]; symbols: string[] } => {
    const paths = new Set<string>();
    const symbols = new Set<string>();
    for (const m of text.matchAll(MUTATION_PATH_RE)) {
      const cleaned = m[0].replace(/[.,;:)"'`]+$/, "");
      if (cleaned.length >= 3) paths.add(cleaned);
    }
    for (const m of text.matchAll(MUTATION_SYM_RE)) {
      if (m[0].length >= 4) symbols.add(m[0]);
    }
    return { paths: [...paths], symbols: [...symbols] };
  };

  for (const card of cards) {
    const outputsByCallId = new Map<string, string>();
    for (const out of card.toolOutputs) {
      if (out.callId) outputsByCallId.set(out.callId, out.fullText || out.preview);
    }
    for (const tc of card.toolCalls) {
      const argsText = tc.rawArguments || tc.argsPreview || "";
      const outText = tc.callId ? (outputsByCallId.get(tc.callId) ?? "") : "";
      const isDirect = DIRECT_MUTATION_TOOL_RE.test(tc.name);
      const isMutatingShell =
        SHELL_OR_EXEC_TOOL_RE.test(tc.name) && MUTATING_SHELL_CMD_RE.test(`${argsText}\n${outText}`);
      if (!isDirect && !isMutatingShell) continue;
      const details = extractDetails(`${argsText}\n${outText}`);
      if (details.paths.length === 0 && details.symbols.length === 0) continue;
      events.push({
        seq: tc.seq,
        toolName: tc.name,
        paths: details.paths,
        symbols: details.symbols,
        summary: `${tc.name}(${tc.argsPreview.replace(/\s+/g, " ").slice(0, 80)})`,
      });
    }
    for (const ptc of card.ptcDispatches) {
      const argsText = ptc.rawArguments || ptc.argsPreview || "";
      const outText = ptc.fullOutput || ptc.outputPreview || "";
      const isDirect = DIRECT_MUTATION_TOOL_RE.test(ptc.name);
      const isMutatingShell =
        SHELL_OR_EXEC_TOOL_RE.test(ptc.name) && MUTATING_SHELL_CMD_RE.test(`${argsText}\n${outText}`);
      if (!isDirect && !isMutatingShell) continue;
      const details = extractDetails(`${argsText}\n${outText}`);
      if (details.paths.length === 0 && details.symbols.length === 0) continue;
      events.push({
        seq: ptc.seq,
        toolName: ptc.name,
        paths: details.paths,
        symbols: details.symbols,
        summary: `${ptc.name}(${ptc.argsPreview.replace(/\s+/g, " ").slice(0, 80)})`,
      });
    }
  }

  events.sort((a, b) => a.seq - b.seq);
  return events;
}

function applyPinTokenBudget(
  rankedPins: readonly PinnedConstraint[],
  maxTotalPinTokens: number,
): PinnedConstraint[] {
  const kept: PinnedConstraint[] = [];
  let tokens = 0;
  for (const p of rankedPins) {
    if (tokens + p.tokenCount > maxTotalPinTokens) continue;
    kept.push(p);
    tokens += p.tokenCount;
  }
  return kept;
}
