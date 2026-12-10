import type { JudgeBackend } from "deepclause-sdk";

// ---------------------------------------------------------------------------
// DSH Session v4 Event Types
// ---------------------------------------------------------------------------

export interface DshSessionHeader {
  type: "session";
  version: number;
  id: string;
  createdAt: number;
  cwd: string;
  isSeeded?: boolean;
  delegationDepth?: number;
}

export type DshContentBlock =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool-call"; callId?: string; id?: string; name: string; arguments: string }
  | { type: "image"; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

export interface DshMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content: DshContentBlock[];
  id?: string;
  source?: {
    kind?: string;
    [key: string]: unknown;
  };
  toolCallId?: string;
}

export interface DshRequestConfig {
  provider: string;
  model: string;
  reasoningEffort?: string;
  temperature?: number;
  maxTokens?: number;
  [key: string]: unknown;
}

export interface DshToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
  [key: string]: unknown;
}

export interface DshRequestHeader {
  config: DshRequestConfig;
  adapterDefaults?: Record<string, unknown>;
  tools?: DshToolDefinition[];
  toolHistory?: unknown;
  [key: string]: unknown;
}

export interface DshUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  [key: string]: unknown;
}

export interface DshEvent {
  type: string;
  seq: number;
  time: number;
  surfaceOp?: "append" | "replace";
  sourceEventSeqs?: number[];
  data?: Record<string, unknown>;
}

export interface ParsedDshSession {
  header: DshSessionHeader;
  events: DshEvent[];
}

// ---------------------------------------------------------------------------
// Step-Card & Turn-Outline Projection
// ---------------------------------------------------------------------------

export interface SeqRange {
  start: number;
  end: number;
}

export interface UserExcerpt {
  seq: number;
  sourceKind: string;
  preview: string;
  fullText: string;
}

export interface StepToolCall {
  seq: number;
  callId: string;
  name: string;
  argsPreview: string;
  rawArguments: string;
}

export interface StepPtcDispatch {
  seq: number;
  rootCallId: string;
  subCallId: string;
  name: string;
  argsPreview: string;
  /** Full readable arguments payload (bounded safely) for Cold Pass 2 & verbatim pin extraction. */
  rawArguments?: string;
  isError: boolean;
  outputPreview: string;
  fullOutput: string;
}

export interface StepToolOutput {
  seq: number;
  callId: string;
  toolName?: string;
  isError: boolean;
  preview: string;
  fullText: string;
  tokenCount: number;
}

export interface StepCard {
  cardId: string;
  turn: number;
  step: number;
  time: number;
  seqRange: SeqRange;
  seqs: number[];
  userExcerpts: UserExcerpt[];
  /** Assistant text blocks only — raw reasoning blocks are explicitly excluded. */
  assistantText: string;
  toolCalls: StepToolCall[];
  ptcDispatches: StepPtcDispatch[];
  toolOutputs: StepToolOutput[];
  hasError: boolean;
  /** Raw pre-compaction surface tokens belonging to this step (including reasoning). */
  rawTokenCount: number;
  /** Tokens in assistant `reasoning` blocks excluded from classifier StepCards. */
  strippedReasoningTokens?: number;
  /** Compact classifier card token estimate (excluding raw reasoning). */
  cardTokenEstimate: number;
}

export interface TurnOutlineSegment {
  segmentIndex: number;
  segmentCount: number;
  startTime: number;
  endTime: number;
  seqRange: SeqRange;
  stepCount: number;
  userExcerpt: string;
  toolNames: string[];
  ptcToolNames: string[];
  errorCount: number;
  assistantClosing: string;
  /** Distinct generic topic anchors (task/thread refs, branches, worktrees, subagents) in this segment. */
  topicAnchors: string[];
  /** Compact chronological summary of notable tool/PTC actions in this segment. */
  notableActions: string[];
}

export interface TurnOutlineEntry {
  turn: number;
  startTime: number;
  endTime: number;
  seqRange: SeqRange;
  stepCount: number;
  userExcerpt: string;
  toolNames: string[];
  ptcToolNames: string[];
  errorCount: number;
  assistantClosing: string;
  /** Distinct generic topic anchors observed in this turn. */
  topicAnchors?: string[];
  /** Compact chronological summary of notable tool/PTC actions in this turn. */
  notableActions?: string[];
  /** Intra-turn segments emitted when a turn is long or switches tasks/topics mid-turn. */
  segments?: TurnOutlineSegment[];
}

export interface SurfaceNode {
  seq: number;
  type: string;
  message: DshMessage;
  tokenCount: number;
  pruned?: boolean;
}

export interface ProjectedSpan {
  sessionId: string;
  delegationDepth: number;
  span: SeqRange;
  cards: StepCard[];
  turnOutline: TurnOutlineEntry[];
  priorCheckpointText?: string;
  shadowedRouteTokenCount: number;
  shadowedSeqs: number[];
  latestRequestHeader?: DshRequestHeader;
  liveSurfacePrefix: SurfaceNode[];
  lastActivityTime: number;
}

// ---------------------------------------------------------------------------
// Pass 0 Ontology
// ---------------------------------------------------------------------------

export type EpisodeStatus = "open" | "closed";
export type EpisodeTransition = "open" | "closed" | "reopened";

export interface EpisodeDefinition {
  id: string;
  title: string;
  inclusionCriteria: string;
  status: EpisodeTransition;
}

export interface PriorEpisodeUpdate {
  id: string;
  status: EpisodeTransition;
  reason?: string;
}

export interface Pass0Ontology {
  episodes: EpisodeDefinition[];
  priorEpisodeUpdates: PriorEpisodeUpdate[];
  instinctGuidance: string;
  mode: CompactionMode;
}

// ---------------------------------------------------------------------------
// Pass 1 JEV Scan
// ---------------------------------------------------------------------------

export type KeepValueLevel = "noise" | "low" | "medium" | "high" | "critical";

export interface Stage1AScore {
  cardId: string;
  keepValue: KeepValueLevel;
  keepScore: number; // 0..1 normalized
  instinctOrConstraintProb: number;
  survivedStage1A: boolean;
  overrideNoiseByInstinct: boolean;
}

export interface InstinctPredicates {
  userCorrectionOrPushback: number;
  expectationViolationOrTrap: number;
  conditionalTradeoffHeuristic: number;
  collaborationOrTasteSignal: number;
}

export interface Stage1BClassification {
  cardId: string;
  episodeId: string;
  episodeConfidence: number;
  episodeDistribution?: number[];
  /** Top-1 minus top-2 probability margin (`p1 - p2`) for Stage 1B `choose(episode_id)`. */
  episodeMargin?: number;
  /** Normalized Shannon entropy (`H / ln(K)`) in `[0, 1]` for Stage 1B `choose(episode_id)`. */
  episodeNormalizedEntropy?: number;
  predicates: InstinctPredicates;
  maxInstinctProb: number;
  isInstinctBearing: boolean;
  isHardConstraintPin: boolean;
  isBorderline: boolean;
}

export interface PinnedConstraint {
  id: string;
  cardId: string;
  seq: number;
  probability: number;
  text: string;
  tokenCount: number;
  truncated: boolean;
  /**
   * M2 pin scoping: `global` = durable owner/privacy/safety rule rendered verbatim as an active
   * constraint; `episode` = task-scoped (e.g. an approval card or subagent brief) that renders only
   * while its episode is open and is demoted to manifest-only audit once the episode closes.
   * Absent is treated as `global` for backward compatibility.
   */
  scope?: PinnedConstraintScope;
  episodeId?: string;
  /** M2: extracted time bound (e.g. question-card expiry) when the pin is not permanent. */
  expiresAt?: string;
}

export interface BorderlineCard {
  cardId: string;
  seqRange: SeqRange;
  reason: string;
  instinctProb: number;
  episodeId?: string;
  episodeConfidence?: number;
  summary: string;
}

export interface JevScanStats {
  totalCalls: number;
  stage1ACalls: number;
  stage1BCalls: number;
  supersessionCalls: number;
  totalQuestions: number;
  totalLatencyMs: number;
  stage1ALatencyMs?: number;
  stage1BLatencyMs?: number;
  maxBatchQuestions: number;
  maxBatchStateTokens: number;
  retries?: number;
  timeouts?: number;
  pinCapTruncations?: {
    perPin: number;
    totalCap: number;
  };
  usedFallback: boolean;
  fallbackReason?: string;
}

export interface Pass1ScanResult {
  stage1A: Map<string, Stage1AScore>;
  stage1B: Map<string, Stage1BClassification>;
  keptCardIds: string[];
  droppedCardIds: string[];
  instinctCardIds: string[];
  episodeBuckets: Map<string, string[]>;
  pinnedConstraints: PinnedConstraint[];
  borderlineCards: BorderlineCard[];
  stats: JevScanStats;
}

// ---------------------------------------------------------------------------
// Two-Track Checkpoint & Supersession
// ---------------------------------------------------------------------------

export type InstinctScope = "session" | "repo/env" | "user";

export interface EpisodeRecord {
  id: string;
  title: string;
  status: EpisodeStatus;
  summary: string;
  anchors: string[];
  seqRanges: SeqRange[];
  lastUpdatedTurn: number;
}

export interface InstinctRecord {
  id: string;
  trigger: string;
  reflex: string;
  why: string;
  scope: InstinctScope;
  anchorSeq?: number;
  provisional?: boolean;
  lastConfirmedTurn: number;
  category?: string;
  /**
   * M2 anti-dogma: applicability precondition / scope boundary. The recorded premise the
   * rule depends on (path, dependency version, owner gate, host, runtime state) stated as
   * "what must currently hold for this reflex to apply". Absent means the rule is unscoped.
   */
  appliesWhile?: string;
  /**
   * M2 anti-dogma: explicit supersession / narrowing condition. Tells the future agent when
   * to re-check `appliesWhile` and when the rule no longer applies as written.
   */
  recheckWhen?: string;
  /**
   * M2 mechanism fidelity: verbatim commands / URIs / paths / versions copied from the
   * anchored card and verified to exist in that card's payload (never model-invented).
   */
  exactRefs?: string[];
  /** M2 lifecycle: how many times this instinct has been narrowed (absent = never). */
  narrowedCount?: number;
  /** M2 lifecycle: additional card seqs that taught or re-confirmed this rule (bounded). */
  evidenceSeqs?: number[];
}

/**
 * M2 lifecycle audit entry for a superseded instinct: kept outside the model-visible active
 * instinct list (slim manifest only) so the retirement remains auditable by `seq`.
 */
export interface SupersededInstinctAudit {
  id: string;
  /** Bounded trigger excerpt (never the full rule) so the retired rule stays recognizable. */
  trigger: string;
  /** The retired instinct's own anchor seq (used to block re-distilling the same obsolete card). */
  anchorSeq?: number;
  /** Evidence that retired the rule: an instinct id, or `seq <N>` of the contradicting card. */
  supersededBy?: string;
  evidenceSeq?: number;
  supersededAtTurn: number;
}

export type PinnedConstraintScope = "global" | "episode";

export interface CheckpointManifest {
  schemaVersion: 1 | 2;
  episodes: EpisodeRecord[];
  instincts: InstinctRecord[];
  pinnedConstraints: PinnedConstraint[];
  crossEpisodeDependencies?: string[];
  activeNextSteps?: string[];
  /** M2: superseded instincts retained for audit outside the active list. */
  supersededInstincts?: SupersededInstinctAudit[];
}

export interface SlimEpisodeMeta {
  id: string;
  status: EpisodeStatus;
  title: string;
  seqRanges: SeqRange[];
  lastUpdatedTurn?: number;
}

export interface SlimInstinctMeta {
  id: string;
  scope: InstinctScope;
  anchorSeq?: number;
  provisional?: boolean;
  lastConfirmedTurn: number;
  category?: string;
  /** M2 metadata-only lifecycle fields (prose lives solely in the Markdown body). */
  narrowedCount?: number;
  evidenceSeqs?: number[];
}

export interface SlimPinnedConstraintMeta {
  id: string;
  cardId: string;
  seq: number;
  probability: number;
  tokenCount?: number;
  truncated: boolean;
  scope?: PinnedConstraintScope;
  episodeId?: string;
  expiresAt?: string;
}

/**
 * Single-sourced slim metadata-only JSON manifest (`schemaVersion: 2`).
 * Never duplicates narrative prose, full instinct text, or verbatim pin bodies.
 */
export interface SlimCheckpointManifest {
  schemaVersion: 2;
  episodes: SlimEpisodeMeta[];
  instincts: SlimInstinctMeta[];
  pinnedConstraints: SlimPinnedConstraintMeta[];
  /** M2: audit-only retired instincts (bounded); never rendered in the active instinct list. */
  supersededInstincts?: SupersededInstinctAudit[];
}

export interface CheckpointTokenBreakdown {
  total: number;
  instincts: number;
  pinnedConstraints: number;
  openEpisodes: number;
  closedStubs: number;
  manifest: number;
  other: number;
}

export interface CompactedCheckpoint {
  renderedText: string;
  manifest: CheckpointManifest;
  slimManifest?: SlimCheckpointManifest;
  tokenCount: number;
  tokenBreakdown?: CheckpointTokenBreakdown;
}

export type SupersessionVerdict = "still_valid" | "narrowed" | "superseded";

export interface SupersessionDecision {
  instinctId: string;
  verdict: SupersessionVerdict;
  confidence: number;
  refinedTrigger?: string;
  refinedReflex?: string;
  refinedWhy?: string;
  /** M2: narrowed premise / release condition refinements (applied only on `narrowed`). */
  refinedAppliesWhile?: string;
  refinedRecheckWhen?: string;
  evidenceSeq?: number;
  /** M2: what retired the rule on `superseded` (an instinct id or `seq <N>`); defaults to `evidenceSeq`. */
  supersededBy?: string;
}

/** Reason an instinct left the active set during capacity enforcement (M2 telemetry). */
export type InstinctEvictionReason =
  | "provisional_first"
  | "low_severity_session_scope"
  | "over_cap";

export interface InstinctMergeStats {
  /** Distinct-rule candidates after per-chunk distillation, before consolidation. */
  candidates: number;
  /** Near-duplicate merges performed (within-chunk + cross-chunk). */
  dedupMerges: number;
  dedupMergesWithinChunk: number;
  dedupMergesCrossChunk: number;
  /** LLM-proposed consolidation groups applied (Cold only; 0 when skipped/rejected). */
  consolidationGroupsApplied: number;
  consolidationRejected: boolean;
  /** New candidates blocked from resurrecting an already-superseded rule. */
  resurrectionBlocked: number;
  supersession: { stillValid: number; narrowed: number; superseded: number };
  evicted: Array<{ id: string; reason: InstinctEvictionReason }>;
  activeWithPremise: number;
  activeWithRecheck: number;
  activeWithExactRefs: number;
  exactRefsVerified: number;
  exactRefsRejected: number;
  /** Instinct-flagged cards whose seq range is anchored by >= 1 active instinct. */
  candidateCardsTotal: number;
  candidateCardsCovered: number;
}

// ---------------------------------------------------------------------------
// Policy, Lifecycle, LLM Wire Parity & Orchestrator
// ---------------------------------------------------------------------------

export type CompactionMode = "hot" | "cold";
export type CompactionTrigger =
  | "hot-burst"
  | "pre-ttl-idle"
  | "cold-wake"
  | "context-overflow";

export interface CacheLifecyclePolicy {
  provider: string;
  model: string;
  cacheTtlMs: number;
  idleLeadMs: number;
  /** Safety margin before cache TTL expiry for Hot Pass 2 prefix-reusing synthesis. */
  hotPass2SafetyMarginMs: number;
  pass3SafetyMarginMs: number;
  idleFloorTokens: number;
  pressureTokens: number;
  activeRetainTokens: number;
  idleRetainTokens: number;
  coldSummarizer: {
    provider: string;
    model: string;
  };
  coldWakeTimeoutMs: number;
  maxInstincts: number;
  maxCheckpointTokens: number;
  maxPinTokens: number;
  maxTotalPinTokens: number;
  maxPass3OutputTokens: number;
}

export interface CompactionPlan {
  shouldCompact: boolean;
  trigger: CompactionTrigger;
  mode: CompactionMode;
  retainTokens: number;
  transactionOwner: "current-turn" | null;
  stability: "whole-surface" | "selected-span";
  reason: string;
}

export interface LlmGenerateRequest {
  provider: string;
  model: string;
  system?: string;
  messages: DshMessage[];
  tools?: DshToolDefinition[];
  toolHistory?: unknown;
  reasoningEffort?: string;
  temperature?: number;
  maxTokens?: number;
  sessionId?: string;
  signal?: AbortSignal;
  /** Metadata tag for telemetry / wire-parity auditing. */
  purpose:
    | "pass0-hot"
    | "pass0-cold"
    | "pass2-hot"
    | "pass2-episode"
    | "pass2-instinct"
    | "pass2-consolidate"
    | "pass2-recover"
    | "pass3-hot"
    | "diag-critique";
}

export interface LlmGenerateResponse {
  text: string;
  usage?: DshUsage;
  model?: string;
  latencyMs?: number;
}

export interface LlmClient {
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
}

export interface Pass3Delta {
  emergentInstincts: Array<{
    trigger: string;
    reflex: string;
    why: string;
    scope?: InstinctScope;
    anchorSeq?: number;
    provisional?: boolean;
    appliesWhile?: string;
    recheckWhen?: string;
  }>;
  crossEpisodeDependencies: string[];
  activeNextSteps: string[];
}

export interface OrchestratorOptions {
  policy?: Partial<CacheLifecyclePolicy>;
  judgeBackend?: JudgeBackend;
  primaryLlm: LlmClient;
  coldLlm: LlmClient;
  now?: () => number;
  jevConcurrency?: number;
  jevTimeoutMs?: number;
  /** Optional path to append out-of-band JSONL diagnostic receipts (never enters prompt/surface). */
  diagnosticsJsonlPath?: string;
}

export type DiagnosticTriggerKind =
  | "hot_burst"
  | "pre_ttl_idle"
  | "cold_wake"
  | "manual"
  | "overflow_fallback";

export type HotPass2FallbackReason =
  | "none"
  | "cold_mode"
  | "ttl_margin_exhausted"
  | "wake_aborted"
  | "error";

export type Pass3SkipReason =
  | "none"
  | "cold_mode"
  | "subsumed_by_hot_pass2"
  | "ttl_margin_exhausted"
  | "wake_aborted"
  | "budget_capped";

export interface QuantileSummary {
  p10: number;
  p50: number;
  p90: number;
}

export interface ThresholdBandHistogram {
  lt_0_35: number;
  b_0_35_0_70: number;
  b_0_70_0_85: number;
  gte_0_85: number;
}

export interface PredicateCalibrationStats {
  count: number;
  quantiles: QuantileSummary;
  bands: ThresholdBandHistogram;
}

/**
 * Zero-prompt-overhead out-of-band per-compaction JSONL diagnostic receipt (`design/02`).
 * NEVER written into `<compacted-summary>`, DSH surface events, or ACP notifications.
 */
export interface CompactionDiagnosticReceipt {
  schemaVersion: 1;
  timestamp: string;
  sessionId: string;
  compactionId: string;
  parentCompactionId?: string;
  mode: CompactionMode;
  outcome: "committed" | "fallback_degraded" | "wake_aborted";
  cacheAndTrigger: {
    triggerKind: DiagnosticTriggerKind;
    idleElapsedMs: number;
    predictedCacheState: "warm" | "cold";
    prefixDigest: string;
    pass0CacheHitRatio: number | null;
    pass2HotCacheHitRatio: number | null;
    pass3CacheHitRatio: number | null;
    cacheTelemetryAvailable: boolean;
    wirePrefixDriftAlert: boolean;
    ttlHeadroomMs: number;
    hotPass2Executed: boolean;
    hotPass2FallbackReason: HotPass2FallbackReason;
    pass3SkipReason: Pass3SkipReason;
    latenciesMs: {
      project: number;
      pass0: number;
      jev_1a: number;
      jev_1b: number;
      pass2: number;
      pass3: number;
      commit: number;
      total: number;
      blockingPreStepMs: number;
    };
  };
  funnel: {
    rawEvents: number;
    rawTokens: number;
    stepCards: number;
    stepCardTokens: number;
    strippedReasoningTokens: number;
    stage1aKeptCards: number;
    stage1aDroppedHousekeepingCards: number;
    stage1aInstinctOverrideCards: number;
    stage1bPerEpisodeCards: Record<string, number>;
    stage1bPerPredicateInstinctFlags: {
      userCorrectionOrPushback: number;
      expectationViolationOrTrap: number;
      conditionalTradeoffHeuristic: number;
      collaborationOrTasteSignal: number;
    };
    stage1bInstinctCardCount: number;
    verbatimPinCount: number;
    verbatimPinTokens: number;
    pinCapTruncations: {
      perPin: number;
      totalCap: number;
    };
    borderlineCardCount: number;
    pass2InputTokens: number;
    pass2OutputTokens: number;
    checkpointTokens: CheckpointTokenBreakdown;
    retainedTailTokens: number;
    totalSurfaceTokens: number;
    shrinkRatio: number;
  };
  jevCalibration: {
    predicates: {
      stage1a_instinct: PredicateCalibrationStats;
      userCorrectionOrPushback: PredicateCalibrationStats;
      expectationViolationOrTrap: PredicateCalibrationStats;
      conditionalTradeoffHeuristic: PredicateCalibrationStats;
      collaborationOrTasteSignal: PredicateCalibrationStats;
    };
    stage1bChoose: {
      count: number;
      marginQuantiles: QuantileSummary;
      normalizedEntropyQuantiles: QuantileSummary;
    };
    batchCount: number;
    stage1ACalls: number;
    stage1BCalls: number;
    supersessionCalls: number;
    peakStateTokenBudgetUtilization: number;
    retries: number;
    timeouts: number;
    usedFallback: boolean;
    fallbackReason?: string;
  };
  guardrails: {
    pass3AdditiveInstincts: {
      anchored: number;
      provisional: number;
    };
    crossEpisodeDependenciesAdded: number;
    borderlineCardsPromoted: number;
    borderlineCardsIgnored: number;
    activeNextStepsCount: number;
    blockedPinnedConstraintMutations: number;
  };
  /**
   * M2 out-of-band lifecycle / consolidation / pin-scoping telemetry. Optional so `schemaVersion: 1`
   * receipts written by older builds still validate.
   */
  instinctLifecycle?: InstinctMergeStats & {
    pinScoping: {
      global: number;
      episodeOpen: number;
      episodeClosedDemoted: number;
      expiredDemoted: number;
    };
    nextStepsDroppedClosed: number;
    crossEpisodePathDependenciesAdded: number;
    /** Bounded Cold recovery passes run for uncovered high-value flagged cards. */
    recoveryCalls: number;
    recoveryInstinctsAdded: number;
  };
}

export interface CompactionResult {
  mode: CompactionMode;
  checkpoint: CompactedCheckpoint;
  ontology: Pass0Ontology;
  scan: Pass1ScanResult;
  supersession: SupersessionDecision[];
  /** M2: instincts that left the active set (capacity eviction) with reasons. */
  evictedInstincts: InstinctRecord[];
  /** M2: superseded instincts retained as audit entries outside the active list. */
  supersededInstincts: SupersededInstinctAudit[];
  instinctMergeStats: InstinctMergeStats;
  hotPass2Executed: boolean;
  hotPass2FallbackReason?: HotPass2FallbackReason;
  pass3Executed: boolean;
  pass3SkippedReason?: string;
  pass3Delta?: Pass3Delta;
  blockedPinnedConstraintMutations: number;
  primaryLlmRequests: LlmGenerateRequest[];
  coldLlmRequests: LlmGenerateRequest[];
  shadowedRouteTokenCount: number;
  framedSummaryTokenCount: number;
  durationMs: number;
  diagnosticReceipt: CompactionDiagnosticReceipt;
}
