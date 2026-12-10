/**
 * Zero-prompt-overhead out-of-band JSONL diagnostic receipt builder, schema validator,
 * and file writer (`design/02-eval-methodology.md`).
 *
 * Strictly out-of-band: NEVER written into `<compacted-summary>`, DSH surface events,
 * or ACP notifications.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import { JEV_HARD_STATE_TOKEN_BUDGET } from "./jev-scanner.js";
import type {
  CheckpointTokenBreakdown,
  CompactedCheckpoint,
  CompactionDiagnosticReceipt,
  CompactionMode,
  DiagnosticTriggerKind,
  DshUsage,
  HotPass2FallbackReason,
  LlmGenerateRequest,
  Pass1ScanResult,
  Pass3SkipReason,
  PredicateCalibrationStats,
  ProjectedSpan,
  QuantileSummary,
  ThresholdBandHistogram,
} from "./types.js";

export const WIRE_PREFIX_CACHE_ALERT_THRESHOLD = 0.8;

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function computeQuantiles(values: readonly number[]): QuantileSummary {
  if (values.length === 0) {
    return { p10: 0, p50: 0, p90: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
    return round4(sorted[idx]!);
  };
  return {
    p10: pick(0.1),
    p50: pick(0.5),
    p90: pick(0.9),
  };
}

export function computeThresholdBands(values: readonly number[]): ThresholdBandHistogram {
  const bands: ThresholdBandHistogram = {
    lt_0_35: 0,
    b_0_35_0_70: 0,
    b_0_70_0_85: 0,
    gte_0_85: 0,
  };
  for (const v of values) {
    if (v < 0.35) bands.lt_0_35++;
    else if (v < 0.7) bands.b_0_35_0_70++;
    else if (v < 0.85) bands.b_0_70_0_85++;
    else bands.gte_0_85++;
  }
  return bands;
}

function buildPredicateStats(values: readonly number[]): PredicateCalibrationStats {
  return {
    count: values.length,
    quantiles: computeQuantiles(values),
    bands: computeThresholdBands(values),
  };
}

/**
 * Compute a deterministic SHA-256 digest over the wire-level hot-cache prefix
 * (`provider`, `model`, `reasoningEffort`, `temperature`, `system`, `tools`, `toolHistory`,
 * and all prefix messages excluding the appended compaction prompt).
 */
export function computePrefixDigest(request: LlmGenerateRequest | undefined): string {
  if (!request) return "cold-no-prefix";
  const prefixMessages = request.messages.slice(0, Math.max(0, request.messages.length - 1));
  const payload = JSON.stringify({
    provider: request.provider,
    model: request.model,
    reasoningEffort: request.reasoningEffort ?? null,
    temperature: request.temperature ?? null,
    system: request.system ?? null,
    tools: request.tools ?? null,
    toolHistory: request.toolHistory ?? null,
    prefixMessages,
  });
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Extract observed `cacheReadTokens / totalInputTokens` from provider usage telemetry.
 * Returns `null` when the provider/shim does not expose cache-read telemetry.
 */
export function computeCacheHitRatio(usage: DshUsage | undefined): number | null {
  if (!usage || typeof usage.cacheReadTokens !== "number") {
    return null;
  }
  const input =
    typeof usage.inputTokens === "number" && usage.inputTokens > 0
      ? usage.inputTokens
      : typeof usage.totalTokens === "number" && usage.totalTokens > 0
        ? usage.totalTokens
        : 0;
  if (input <= 0) return null;
  return round4(Math.max(0, Math.min(1, usage.cacheReadTokens / input)));
}

export interface BuildDiagnosticReceiptInput {
  sessionId: string;
  compactionId?: string;
  parentCompactionId?: string;
  mode: CompactionMode;
  outcome: "committed" | "fallback_degraded" | "wake_aborted";
  triggerKind: DiagnosticTriggerKind;
  idleElapsedMs: number;
  predictedCacheState: "warm" | "cold";
  hotPrefixRequest?: LlmGenerateRequest;
  pass0Usage?: DshUsage;
  pass2HotUsage?: DshUsage;
  pass3Usage?: DshUsage;
  /** Optional explicit mismatch signal (e.g., seeded wire-prefix config divergence). */
  prefixConfigMismatch?: boolean;
  ttlHeadroomMs: number;
  hotPass2Executed: boolean;
  hotPass2FallbackReason: HotPass2FallbackReason;
  pass3SkipReason: Pass3SkipReason;
  latenciesMs: CompactionDiagnosticReceipt["cacheAndTrigger"]["latenciesMs"];
  span: ProjectedSpan;
  scan: Pass1ScanResult;
  checkpoint: CompactedCheckpoint;
  pass2InputTokens: number;
  pass2OutputTokens: number;
  llmOutputTelemetry?: CompactionDiagnosticReceipt["funnel"]["llmOutputTelemetry"];
  retainedTailTokens: number;
  pass3AdditiveAnchored: number;
  pass3AdditiveProvisional: number;
  crossEpisodeDependenciesAdded: number;
  borderlineCardsPromoted: number;
  activeNextStepsCount: number;
  blockedPinnedConstraintMutations: number;
  instinctSelectionThreshold?: number;
  /** M2 out-of-band lifecycle / consolidation / pin-scoping telemetry (optional for older callers). */
  instinctLifecycle?: CompactionDiagnosticReceipt["instinctLifecycle"];
  /** WS-C1: category-authoring telemetry; absent whenever no lane flag is on. */
  categoryAuthoring?: CompactionDiagnosticReceipt["categoryAuthoring"];
  probeActivity?: CompactionDiagnosticReceipt["probeActivity"];
}

export function buildDiagnosticReceipt(
  input: BuildDiagnosticReceiptInput,
): CompactionDiagnosticReceipt {
  const compactionId = input.compactionId ?? `cmp-${randomUUID().slice(0, 12)}`;
  const pass0Ratio = computeCacheHitRatio(input.pass0Usage);
  const pass2HotRatio = computeCacheHitRatio(input.pass2HotUsage);
  const pass3Ratio = computeCacheHitRatio(input.pass3Usage);

  const observedWarmRatios = [pass0Ratio, pass2HotRatio, pass3Ratio].filter(
    (r): r is number => r !== null,
  );
  const cacheTelemetryAvailable = observedWarmRatios.length > 0;
  const lowCacheReadObserved =
    input.predictedCacheState === "warm" &&
    observedWarmRatios.some((r) => r < WIRE_PREFIX_CACHE_ALERT_THRESHOLD);
  const wirePrefixDriftAlert = Boolean(input.prefixConfigMismatch) || lowCacheReadObserved;

  const stepCardTokens = input.span.cards.reduce((sum, c) => sum + c.cardTokenEstimate, 0);
  const strippedReasoningTokens = input.span.cards.reduce(
    (sum, c) => sum + (c.strippedReasoningTokens ?? 0),
    0,
  );

  let stage1aInstinctOverrideCards = 0;
  const s1aInstinctProbs: number[] = [];
  for (const s of input.scan.stage1A.values()) {
    s1aInstinctProbs.push(s.instinctOrConstraintProb);
    if (s.overrideNoiseByInstinct) stage1aInstinctOverrideCards++;
  }

  const stage1bPerEpisodeCards: Record<string, number> = {};
  for (const [epId, cardIds] of input.scan.episodeBuckets.entries()) {
    stage1bPerEpisodeCards[epId] = cardIds.length;
  }

  const selThreshold = input.instinctSelectionThreshold ?? 0.48;
  const corrProbs: number[] = [];
  const trapProbs: number[] = [];
  const tradeProbs: number[] = [];
  const collabProbs: number[] = [];
  const chooseMargins: number[] = [];
  const chooseEntropies: number[] = [];
  const predFlagCounts = {
    userCorrectionOrPushback: 0,
    expectationViolationOrTrap: 0,
    conditionalTradeoffHeuristic: 0,
    collaborationOrTasteSignal: 0,
  };

  for (const cls of input.scan.stage1B.values()) {
    corrProbs.push(cls.predicates.userCorrectionOrPushback);
    trapProbs.push(cls.predicates.expectationViolationOrTrap);
    tradeProbs.push(cls.predicates.conditionalTradeoffHeuristic);
    collabProbs.push(cls.predicates.collaborationOrTasteSignal);
    if (cls.predicates.userCorrectionOrPushback >= selThreshold) {
      predFlagCounts.userCorrectionOrPushback++;
    }
    if (cls.predicates.expectationViolationOrTrap >= selThreshold) {
      predFlagCounts.expectationViolationOrTrap++;
    }
    if (cls.predicates.conditionalTradeoffHeuristic >= selThreshold) {
      predFlagCounts.conditionalTradeoffHeuristic++;
    }
    if (cls.predicates.collaborationOrTasteSignal >= selThreshold) {
      predFlagCounts.collaborationOrTasteSignal++;
    }
    if (typeof cls.episodeMargin === "number") {
      chooseMargins.push(cls.episodeMargin);
    }
    if (typeof cls.episodeNormalizedEntropy === "number") {
      chooseEntropies.push(cls.episodeNormalizedEntropy);
    }
  }

  const verbatimPinTokens = input.checkpoint.manifest.pinnedConstraints.reduce(
    (sum, p) => sum + p.tokenCount,
    0,
  );
  const breakdown: CheckpointTokenBreakdown = input.checkpoint.tokenBreakdown ?? {
    total: input.checkpoint.tokenCount,
    instincts: 0,
    pinnedConstraints: verbatimPinTokens,
    openEpisodes: 0,
    closedStubs: 0,
    manifest: 0,
    other: input.checkpoint.tokenCount,
  };

  const totalSurfaceTokens = breakdown.total + input.retainedTailTokens;
  const shrinkRatio =
    input.span.shadowedRouteTokenCount > 0
      ? round4(breakdown.total / input.span.shadowedRouteTokenCount)
      : 0;

  const borderlineCount = input.scan.borderlineCards.length;
  const promoted = Math.min(borderlineCount, Math.max(0, input.borderlineCardsPromoted));

  return {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    sessionId: input.sessionId,
    compactionId,
    ...(input.parentCompactionId ? { parentCompactionId: input.parentCompactionId } : {}),
    mode: input.mode,
    outcome: input.outcome,
    cacheAndTrigger: {
      triggerKind: input.triggerKind,
      idleElapsedMs: input.idleElapsedMs,
      predictedCacheState: input.predictedCacheState,
      prefixDigest: computePrefixDigest(input.hotPrefixRequest),
      pass0CacheHitRatio: pass0Ratio,
      pass2HotCacheHitRatio: pass2HotRatio,
      pass3CacheHitRatio: pass3Ratio,
      cacheTelemetryAvailable,
      wirePrefixDriftAlert,
      ttlHeadroomMs: input.ttlHeadroomMs,
      hotPass2Executed: input.hotPass2Executed,
      hotPass2FallbackReason: input.hotPass2FallbackReason,
      pass3SkipReason: input.pass3SkipReason,
      latenciesMs: { ...input.latenciesMs },
    },
    funnel: {
      rawEvents: input.span.shadowedSeqs.length,
      rawTokens: input.span.shadowedRouteTokenCount,
      stepCards: input.span.cards.length,
      stepCardTokens,
      strippedReasoningTokens,
      stage1aKeptCards: input.scan.keptCardIds.length,
      stage1aDroppedHousekeepingCards: input.scan.droppedCardIds.length,
      stage1aInstinctOverrideCards,
      stage1bPerEpisodeCards,
      stage1bPerPredicateInstinctFlags: predFlagCounts,
      stage1bInstinctCardCount: input.scan.instinctCardIds.length,
      verbatimPinCount: input.checkpoint.manifest.pinnedConstraints.length,
      verbatimPinTokens,
      pinCapTruncations: input.scan.stats.pinCapTruncations ?? { perPin: 0, totalCap: 0 },
      borderlineCardCount: borderlineCount,
      pass2InputTokens: input.pass2InputTokens,
      pass2OutputTokens: input.pass2OutputTokens,
      llmOutputTelemetry: input.llmOutputTelemetry ?? [],
      truncationRiskCount: (input.llmOutputTelemetry ?? []).filter((t) => t.truncationRisk).length,
      checkpointTokens: breakdown,
      retainedTailTokens: input.retainedTailTokens,
      totalSurfaceTokens,
      shrinkRatio,
    },
    jevCalibration: {
      predicates: {
        stage1a_instinct: buildPredicateStats(s1aInstinctProbs),
        userCorrectionOrPushback: buildPredicateStats(corrProbs),
        expectationViolationOrTrap: buildPredicateStats(trapProbs),
        conditionalTradeoffHeuristic: buildPredicateStats(tradeProbs),
        collaborationOrTasteSignal: buildPredicateStats(collabProbs),
      },
      stage1bChoose: {
        count: chooseMargins.length,
        marginQuantiles: computeQuantiles(chooseMargins),
        normalizedEntropyQuantiles: computeQuantiles(chooseEntropies),
      },
      batchCount: input.scan.stats.totalCalls,
      stage1ACalls: input.scan.stats.stage1ACalls,
      stage1BCalls: input.scan.stats.stage1BCalls,
      supersessionCalls: input.scan.stats.supersessionCalls,
      peakStateTokenBudgetUtilization: round4(
        input.scan.stats.maxBatchStateTokens / JEV_HARD_STATE_TOKEN_BUDGET,
      ),
      retries: input.scan.stats.retries ?? 0,
      timeouts: input.scan.stats.timeouts ?? 0,
      usedFallback: input.scan.stats.usedFallback,
      ...(input.scan.stats.fallbackReason
        ? { fallbackReason: input.scan.stats.fallbackReason }
        : {}),
      windowFailures1A: input.scan.stats.windowFailures1A ?? 0,
      windowFailures1B: input.scan.stats.windowFailures1B ?? 0,
      ...(input.scan.stats.windowFailureDetail
        ? { windowFailureDetail: input.scan.stats.windowFailureDetail }
        : {}),
      ...(input.scan.stats.usage ? { usage: { ...input.scan.stats.usage } } : {}),
    },
    guardrails: {
      pass3AdditiveInstincts: {
        anchored: input.pass3AdditiveAnchored,
        provisional: input.pass3AdditiveProvisional,
      },
      crossEpisodeDependenciesAdded: input.crossEpisodeDependenciesAdded,
      borderlineCardsPromoted: promoted,
      borderlineCardsIgnored: Math.max(0, borderlineCount - promoted),
      activeNextStepsCount: input.activeNextStepsCount,
      blockedPinnedConstraintMutations: input.blockedPinnedConstraintMutations,
    },
    ...(input.instinctLifecycle ? { instinctLifecycle: input.instinctLifecycle } : {}),
    ...(input.categoryAuthoring ? { categoryAuthoring: input.categoryAuthoring } : {}),
    ...(input.probeActivity ? { probeActivity: input.probeActivity } : {}),
  };
}

/**
 * Append a single JSONL diagnostic receipt to an out-of-band sidecar file.
 */
export function appendDiagnosticReceiptJsonl(
  filePath: string,
  receipt: CompactionDiagnosticReceipt,
): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(receipt)}\n`, "utf8");
}

/**
 * Runtime schema validator for `CompactionDiagnosticReceipt` (`design/02` L0 check).
 */
export function validateDiagnosticReceipt(receipt: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (!receipt || typeof receipt !== "object") {
    return { valid: false, errors: ["Receipt must be a non-null object."] };
  }
  const r = receipt as Partial<CompactionDiagnosticReceipt>;
  if (r.schemaVersion !== 1) errors.push("schemaVersion must be 1");
  if (!r.sessionId || typeof r.sessionId !== "string") errors.push("Missing sessionId");
  if (!r.compactionId || typeof r.compactionId !== "string") errors.push("Missing compactionId");
  if (r.mode !== "hot" && r.mode !== "cold") errors.push("Invalid mode");

  const ct = r.cacheAndTrigger;
  if (!ct) {
    errors.push("Missing cacheAndTrigger");
  } else {
    if (typeof ct.idleElapsedMs !== "number") errors.push("Missing cacheAndTrigger.idleElapsedMs");
    if (typeof ct.wirePrefixDriftAlert !== "boolean") {
      errors.push("Missing cacheAndTrigger.wirePrefixDriftAlert");
    }
    if (typeof ct.ttlHeadroomMs !== "number") errors.push("Missing cacheAndTrigger.ttlHeadroomMs");
    const lat = ct.latenciesMs;
    if (!lat) {
      errors.push("Missing cacheAndTrigger.latenciesMs");
    } else {
      for (const k of ["project", "pass0", "jev_1a", "jev_1b", "pass2", "pass3", "commit"] as const) {
        if (typeof lat[k] !== "number") errors.push(`Missing latenciesMs.${k}`);
      }
    }
  }

  const f = r.funnel;
  if (!f) {
    errors.push("Missing funnel");
  } else {
    for (const k of [
      "rawEvents",
      "rawTokens",
      "stepCards",
      "stepCardTokens",
      "stage1aKeptCards",
      "stage1aDroppedHousekeepingCards",
      "stage1aInstinctOverrideCards",
      "verbatimPinCount",
      "borderlineCardCount",
      "retainedTailTokens",
      "totalSurfaceTokens",
      "shrinkRatio",
    ] as const) {
      if (typeof f[k] !== "number") errors.push(`Missing funnel.${k}`);
    }
    if (!f.checkpointTokens || typeof f.checkpointTokens.total !== "number") {
      errors.push("Missing funnel.checkpointTokens.total");
    }
  }

  const j = r.jevCalibration;
  if (!j) {
    errors.push("Missing jevCalibration");
  } else {
    if (!j.predicates?.stage1a_instinct?.quantiles) {
      errors.push("Missing jevCalibration.predicates.stage1a_instinct.quantiles");
    }
    if (!j.stage1bChoose?.marginQuantiles || !j.stage1bChoose?.normalizedEntropyQuantiles) {
      errors.push("Missing jevCalibration.stage1bChoose margin/entropy quantiles");
    }
    if (typeof j.peakStateTokenBudgetUtilization !== "number") {
      errors.push("Missing jevCalibration.peakStateTokenBudgetUtilization");
    }
  }

  const g = r.guardrails;
  if (!g) {
    errors.push("Missing guardrails");
  } else if (typeof g.blockedPinnedConstraintMutations !== "number") {
    errors.push("Missing guardrails.blockedPinnedConstraintMutations");
  }

  return { valid: errors.length === 0, errors };
}
