import type { JudgeBackend } from "deepclause-sdk";

import type {
  CategoryBudgetOverrides,
  CategorySectionFlags,
  CategorySpendMeasurement,
  CheckpointCategorySections,
} from "./category-budget.js";
import type { CategoryOntology } from "./category-ontology.js";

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

/**
 * Owner-ruled output budget for all Pass 0 / Pass 2 authoring calls and the
 * offline replay floor. A truncation-caused failure is pure experiment waste, so
 * authoring paths use the full provider-supported cap instead of a token-saving cap.
 * `maxPass3OutputTokens` is intentionally exempt: Pass 3 is a bounded additive delta.
 */
export const AUTHORING_MAX_OUTPUT_TOKENS = 65_536;

/** Fraction of a request output cap at which measured usage is truncation-risk. */
export const TRUNCATION_RISK_RATIO = 0.85;

/** One measured authoring response, exported only to the out-of-band receipt. */
export interface LlmOutputTelemetry {
  purpose: LlmGenerateRequest["purpose"];
  maxTokens: number;
  outputTokens?: number;
  finishReason?: string;
  /** True when `finishReason` is `length` or measured output reaches 85% of the cap. */
  truncationRisk: boolean;
}

/**
 * How a surface event entered the ordered surface. A recorded DSH v4 log writes `replace` as the
 * object `{ op: "replace", startSeq, endSeq }` (`SurfaceOp` in `@deepseek-ai/dsh-session`);
 * earlier bench fixtures used the bare string. Both are accepted.
 */
export type DshSurfaceOp = "append" | "replace" | { op: "append" } | { op: "replace"; startSeq: number; endSeq: number };

export interface DshEvent {
  type: string;
  seq: number;
  time: number;
  surfaceOp?: DshSurfaceOp;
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
  /**
   * The prior checkpoint's out-of-band manifest: the `data` of the newest
   * `plugin:onto-compact/manifest` journal record (or a bench-side artifact). Absent for a
   * plugin-absent / pre-amendment session, where the embedded-block fallback parses instead.
   */
  priorCheckpointManifest?: unknown;
  /** Seq of the shadowed prior checkpoint summary event / user message, when present (design/16 P0-4). */
  priorCheckpointSeq?: number;
  /** Compaction ID associated with the prior checkpoint summary, when evidenced in the log (design/16 P0-4). */
  priorCheckpointCompactionId?: string;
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
  /**
   * Opt-in `jevProbes.technicalAnchor` probability. Present ONLY when that probe is enabled.
   * It never feeds `isInstinctBearing` or `isHardConstraintPin`.
   */
  technicalAnchorProb?: number;
  /**
   * WS-C0: answers from registered category predicates, keyed by predicate id. Absent unless a
   * category lane flag put at least one predicate on the wire, so a resident scan's
   * classification shape is unchanged.
   *
   * WS-C1 widens the value: a `verify` predicate answers with a probability (always a number —
   * `0` means no evidence seen), a `choose` predicate answers with the selected option id and
   * contributes no key at all when neither the judge nor the deterministic read saw one.
   */
  categoryPredicates?: Record<string, number | string>;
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

export type TaskCategory = "T0" | "T1" | "T2" | "T3" | "T4";
export type LlmTaskCategory = "T2" | "T3" | "T4";

export interface ModelRoute {
  readonly provider: string;
  readonly model: string;
}

/**
 * Per-category LLM routing policy (design/14). Omitted categories fall back to the
 * active session route (`T2`) or `coldSummarizer` (`T3`/`T4`).
 */
export interface CategoryModelPolicy {
  /** T2: prefix-reusing full-context synthesis (`pass0-hot`, `pass2-hot`, `pass3-hot`, `diag-critique`). */
  readonly prefix?: ModelRoute;
  /** T3: prefix-free compact summarization (`pass2-episode`, `pass2-categories`). */
  readonly summary?: ModelRoute;
  /** T4: prefix-free compact structural reasoning (`pass0-cold`, `pass2-instinct`, `pass2-consolidate`, `pass2-recover`). */
  readonly reasoning?: ModelRoute;
}

export interface JevUsageStats {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reportedCalls: number;
  model?: string;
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
  /** Provider-reported JEV token usage accumulated across Stage 1A, Stage 1B, and supersession. */
  usage?: JevUsageStats;
  /**
   * Per-window partial degradation: count of stage-1A / stage-1B windows whose request failed
   * (e.g. the JEV provider's `max_tokens_exceeded`) and whose cards were classified by the
   * deterministic heuristic instead — never silently zero, always exported to diagnostics.
   */
  windowFailures1A?: number;
  windowFailures1B?: number;
  /** First window-failure error message (bounded), so the cause is never silent. */
  windowFailureDetail?: string;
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
  /**
   * Iteration-2 scope lint: the authored JSON `scope` field declared universality
   * (`"everywhere"`/`"universal"`), which the ingress lint folds into the sentence as the
   * exact `scope:everywhere` marker. Carried on the record so a later re-lint after merge
   * still knows the universality was authored, never inferred.
   */
  scopeUniversalDeclared?: boolean;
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

/** Open-world residual fact that fits neither an episode stub nor an instinct. */
export interface ExtraNoteRecord {
  id: string;
  topic: string;
  content: string;
  anchorSeq?: number;
  lastConfirmedTurn: number;
}

/** Metadata-only extra-note row. Prose stays in the Markdown body. */
export interface SlimExtraNoteMeta {
  id: string;
  anchorSeq?: number;
  lastConfirmedTurn: number;
}

export type WorkingFactKind = "value" | "pointer";

export type WorkingFactEpistemicStatus =
  | "verified"
  | "measured"
  | "derived"
  | "falsified"
  | "hypothesis";

export type ReDerivationTier = "high" | "medium" | "low";

/**
 * Track 3 semantic memory record (design/17): declarative technical facts, environment facts
 * (with optional `verifyHandle`), empirical falsifications, hypotheses, and experience pointers.
 */
export interface WorkingFactRecord {
  id: string;
  /** Canonical Entity/Handle key enabling subject-keyed dedup and supersession. */
  subject: string;
  /** Projection form: inline `value` vs transactive-memory experience `pointer`. */
  kind: WorkingFactKind;
  /** Concise verified claim, constant/table/formula, or gloss of what lives at `location`. */
  claim: string;
  /** Dereference address (file path + range, artifact, URI, or `seq` range). Required for `pointer`. */
  location?: string;
  epistemicStatus: WorkingFactEpistemicStatus;
  /** Executable probe/command to re-check mutable external state (subsumes design/10 envFacts). */
  verifyHandle?: string;
  /** Lossless provenance seq anchored to a StepCard or inherited from prior manifest. */
  sourceSeq: number;
  producedByEpisode?: string;
  activeForEpisodes?: string[];
  supersededBy?: string;
  reDerivationTier?: ReDerivationTier;
  lastConfirmedTurn: number;
}

export interface SlimWorkingFactMeta {
  id: string;
  subject: string;
  kind: WorkingFactKind;
  location?: string;
  epistemicStatus: WorkingFactEpistemicStatus;
  verifyHandle?: string;
  sourceSeq: number;
  producedByEpisode?: string;
  activeForEpisodes?: string[];
  supersededBy?: string;
  reDerivationTier?: ReDerivationTier;
  lastConfirmedTurn: number;
}

/** Out-of-band archived Working Fact (superseded or retired on consumer closure); never rendered unless reopened. */
export interface ArchivedWorkingFact {
  id: string;
  subject: string;
  claim: string;
  location?: string;
  epistemicStatus: WorkingFactEpistemicStatus;
  sourceSeq: number;
  producedByEpisode?: string;
  activeForEpisodes?: string[];
  state: "superseded" | "retired";
  supersededBy?: string;
  archivedAtTurn: number;
}

/**
 * Opt-in JEV probes. Every flag defaults off so a resident compaction's wire, prompts, and
 * checkpoint bytes stay unchanged.
 */
export interface JevProbeFlags {
  /** Post-Pass-2 JEV verification of episodes proposed as closed. */
  closureVerification?: boolean;
  /** Stage 1B verify predicate flagging cards carrying verified technical constants/ABIs/formulas. */
  technicalAnchor?: boolean;
  /** Replace generative T4 pass2-consolidate with 1 JEV batch (same_rule + is_session_learned + mutated premise_matches_rule). */
  instinctConsolidation?: boolean;
}

export interface CheckpointManifest {
  schemaVersion: 1 | 2;
  episodes: EpisodeRecord[];
  instincts: InstinctRecord[];
  pinnedConstraints: PinnedConstraint[];
  crossEpisodeDependencies?: string[];
  activeNextSteps?: string[];
  /** M2: superseded instincts retained for audit outside the active list. */
  supersededInstincts?: SupersededInstinctAudit[];
  /**
   * WS-C0: content for the design/04 experiment lanes. A lane is rendered and parsed only
   * while its feature flag is on; with every flag off this field is inert — never rendered,
   * never carried into the serialized manifest.
   */
  categorySections?: CheckpointCategorySections;
  /**
   * WS-C1: the structure behind the lanes — intent supersession edges, scar tuples, the
   * open-loop state machine, env-fact observed-at seqs and conflict edges, the lexicon alias
   * map. Manifest-grade bookkeeping: it rides the out-of-band artifact and never renders, so
   * the checkpoint text carries prose only. Absent at default policy.
   */
  categoryOntology?: CategoryOntology;
  /**
   * Opt-in residual notes (`policy.extraNotes`). Omitted when empty so a default manifest is
   * byte-identical.
   */
  extraNotes?: ExtraNoteRecord[];
  /**
   * Track 3 active Working Facts & Experience Pointers (`policy.workingFacts`, design/17).
   * Omitted when empty so a default manifest is byte-identical.
   */
  workingFacts?: WorkingFactRecord[];
  /** Out-of-band archived (superseded/retired) Working Facts for audit and reopen re-materialization. */
  archivedWorkingFacts?: ArchivedWorkingFact[];
}

export interface SlimEpisodeMeta {
  id: string;
  status: EpisodeStatus;
  /**
   * Optional: the episode header line in the Markdown body already carries title and
   * `seqRanges` verbatim, so the serializer omits both from the slim manifest (zero
   * duplication) and the parser reads them back from the header. Older manifests that
   * still carry them parse unchanged.
   */
  title?: string;
  seqRanges?: SeqRange[];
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
  /** Optional compaction identifier for exact prior-manifest identity binding (design/16 P0-4). */
  compactionId?: string;
  episodes: SlimEpisodeMeta[];
  instincts: SlimInstinctMeta[];
  pinnedConstraints: SlimPinnedConstraintMeta[];
  /** M2: audit-only retired instincts (bounded); never rendered in the active instinct list. */
  supersededInstincts?: SupersededInstinctAudit[];
  /**
   * WS-C1: the category ontology, carried out-of-band. Absent when no lane is enabled, so a
   * pre-WS-C1 artifact parses unchanged.
   */
  categoryOntology?: CategoryOntology;
  /** Metadata for `## Extra Notes`. Omitted when there are no notes. */
  extraNotes?: SlimExtraNoteMeta[];
  /** Metadata for `## Working Facts` (design/17). Omitted when empty. */
  workingFacts?: SlimWorkingFactMeta[];
  /** Out-of-band archived Working Facts for audit and zero-LLM reopen re-materialization. */
  archivedWorkingFacts?: ArchivedWorkingFact[];
}

/**
 * Journal record type the live plugin commits through `appendPluginRecord(session, type, data)`.
 * Plugin records carry no `surfaceOp`, never project into model-visible messages, and stay
 * lossless and seq-addressable in the `session.v4` journal — the seam the manifest needs.
 */
export const MANIFEST_JOURNAL_RECORD_TYPE = "plugin:onto-compact/manifest";

/**
 * The out-of-band manifest payload: exactly what a `MANIFEST_JOURNAL_RECORD_TYPE` journal
 * record's `data` carries and exactly what the offline bench writes as the sibling
 * `<checkpoint>.manifest.json`. It is bookkeeping, never model-visible budget.
 */
export interface CheckpointManifestArtifact {
  schemaVersion: 2;
  manifest: SlimCheckpointManifest;
}

/** A `plugin:onto-compact/manifest` journal record: the `appendPluginRecord` arguments. */
export interface ManifestJournalRecord {
  type: typeof MANIFEST_JOURNAL_RECORD_TYPE;
  data: CheckpointManifestArtifact;
}

export interface CheckpointTokenBreakdown {
  total: number;
  instincts: number;
  pinnedConstraints: number;
  openEpisodes: number;
  closedStubs: number;
  /**
   * Estimated tokens of the OUT-OF-BAND manifest artifact. The manifest no longer lives in
   * the checkpoint text, so this is never part of `total` and never spends the cap.
   */
  manifest: number;
  other: number;
}

export interface CompactedCheckpoint {
  /** Reader-facing content only: no machine-readable manifest block. */
  renderedText: string;
  manifest: CheckpointManifest;
  slimManifest?: SlimCheckpointManifest;
  /** The sibling-file / journal-record payload carrying the round-trip metadata. */
  manifestArtifact: CheckpointManifestArtifact;
  tokenCount: number;
  tokenBreakdown?: CheckpointTokenBreakdown;
  /**
   * WS-C0: per-category spend against the resolved budget table. Attached only when the caller
   * asks for it (`measureCategorySpend` / `enforceCategoryCeilings`), so a default compaction
   * carries no new field.
   */
  categorySpend?: CategorySpendMeasurement;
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
  /**
   * Distinctive literals (deep paths, `*.local` hosts, `file:` URIs) carried ONLY by an
   * evicted instinct that were salvaged into its home episode's anchors rather than lost
   * outright. Exported to the diagnostic receipt so salvage is never silent.
   */
  literalsSalvaged?: number;
  /**
   * Iteration-2 authoring-time literal preservation: distinctive literals (UUIDs, deep
   * absolute paths, env-var names, `*.local` hosts, `file:` URIs) attached to instincts
   * from their own evidence cards because Pass 2 never authored them — extraction, never
   * invention. `literalsAugmented` counts refs attached by the backstop.
   */
  literalsAugmented?: number;
  /**
   * Iteration-2 deterministic INV-03 ingress lint accounting: scopeless instinct lines
   * detected at post-Pass-2 ingress, how many were repaired by extraction (authored
   * universality prose or schema declaration folded into the exact marker), how many
   * were repaired by the re-prompt escalation when enabled, and the residual ids.
   */
  scopeLint?: {
    scopelessInput: number;
    repairedUniversal: number;
    repairedByReprompt: number;
    residualScopeless: number;
    residualIds: string[];
  };
  /**
   * Evidence-fidelity lint accounting (goals/03 WS-B2 corrective): anchors re-anchored
   * from a passive notice or incidental event onto the evidence the session carries,
   * residual notice anchors never silently rewritten, anchors outside the span (prior
   * lineage, diagnostic only), causal clauses replaced by verbatim extraction or dropped
   * as ungrounded, and anchored-card refs invalidated by a re-anchor.
   */
  evidenceLint?: {
    anchorsRepaired: number;
    residualNoticeAnchors: number;
    residualIds: string[];
    anchorOutsideSpan: number;
    whyExtracted: number;
    whyDropped: number;
    whyDroppedIds: string[];
    refsDroppedByReanchor: number;
  };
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
  /**
   * Abort Hot Pass 2 once real work exceeds this bound, then fall back to Cold. The logical
   * compaction clock does not observe this; only elapsed wall time does.
   */
  hotPass2TimeoutMs: number;
  /**
   * Real elapsed Pass 2 work past which optional Pass 3 / consolidation is skipped. Essential
   * Cold synthesis, JEV, recovery, pins, and the shrink check are never skipped for this budget.
   */
  hotFallbackWorkBudgetMs: number;
  maxInstincts: number;
  /** Maximum retained episodes across multi-compaction merges (default 8). */
  maxEpisodes?: number;
  maxCheckpointTokens: number;
  maxPinTokens: number;
  maxTotalPinTokens: number;
  maxPass3OutputTokens: number;
  /**
   * WS-C0: per-category ceiling overrides over the design/05 v2 distribution table. Absent
   * means the table's own values; the table is data, never literals in the serializer.
   */
  categoryBudget?: CategoryBudgetOverrides;
  /**
   * WS-C0: per-lane feature flags for the design/04 experiment categories. Every lane is off
   * by default: an unvalidated category never renders, never parses, and never spends budget.
   */
  categorySections?: CategorySectionFlags;
  /**
   * WS-C0: enforce per-category ceilings in the trim ladder. Off by default — design/05 bars
   * allocation enforcement before the category experiments produce ablation data.
   */
  enforceCategoryCeilings?: boolean;
  /**
   * WS-C0: attach the per-category spend measurement to each checkpoint. Off by default so a
   * default compaction's result shape is unchanged.
   */
  measureCategorySpend?: boolean;
  /**
   * WS-C1: which of design/07's three dead-end FORMS the pipeline authors. The form question is
   * decided by experiment, so all three ship and none is pre-selected:
   *
   * - `scar-section` — a dedicated scar-tuple section (design/07 form 1).
   * - `instinct-lane` — the cheap second lane of the instinct track: scar-tuple rendering with
   *   no lifecycle boilerplate, admitted on one occurrence (form 2).
   * - `relaxed-recurrence` — no new lane: standard instinct shape with the premise pair, so the
   *   content pays the measured boilerplate tax (form 3).
   *
   * Absent means the dead-end lane is not authored at all, whatever its section flag says.
   */
  deadEndForm?: "scar-section" | "instinct-lane" | "relaxed-recurrence";
  /**
   * Iteration-2 INV-03 escalation path: when true and residual scopeless instinct lines
   * survive the deterministic lint, fire ONE corrective re-prompt feeding the violating
   * lines back (a model call). Default false — detection, deterministic repair, and
   * diagnostics run regardless; the re-prompt is opt-in machinery.
   */
  scopeLintReprompt?: boolean;
  /**
   * Optional per-category LLM route overrides (design/14: T2 prefix, T3 summary, T4 reasoning).
   * Omitted tiers default to `provider`/`model` (T2) or `coldSummarizer` (T3/T4).
   */
  categoryModels?: CategoryModelPolicy;
  /**
   * Opt-in open-world `## Extra Notes` residual section. Default false: prompts, manifests, and
   * rendered checkpoints stay byte-identical.
   */
  extraNotes?: boolean;
  /**
   * Token cap for `extraNotes`. Default `min(1080, floor(maxCheckpointTokens * 0.18))` when unset.
   */
  maxExtraNotesTokens?: number;
  /** Opt-in JEV probes. Every sub-flag defaults off. */
  jevProbes?: JevProbeFlags;
  /**
   * Opt-in Track 3 `## Working Facts` semantic memory layer (design/17). Default false so
   * default compactions stay byte-identical.
   */
  workingFacts?: boolean;
  /**
   * Token ceiling for Track 3 `## Working Facts`. Default `min(1800, floor(maxCheckpointTokens * 0.30))`.
   */
  maxWorkingFactsTokens?: number;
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
    /** WS-C1: the single bounded category-authoring call; never made at default policy. */
    | "pass2-categories"
    | "pass3-hot"
    | "diag-critique";
}

export interface LlmGenerateResponse {
  text: string;
  usage?: DshUsage;
  model?: string;
  latencyMs?: number;
  finishReason?: string;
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
  /**
   * Optional positive integer bounding concurrent cold authoring LLM requests (`T3`/`T4`).
   * Prevents burst 429s on strict rate-limited providers while honoring `AbortSignal`.
   */
  authorConcurrency?: number;
  /**
   * When true, JEV Stage 1A/1B and supersession fail closed on any error or missing backend
   * instead of degrading to deterministic heuristics. Required by the live plugin in `typesafe`
   * mode so each setup runs one deterministic algorithm per step.
   */
  jevFailClosed?: boolean;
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
  | "timeout"
  | "error";

export type Pass3SkipReason =
  | "none"
  | "cold_mode"
  | "subsumed_by_hot_pass2"
  | "ttl_margin_exhausted"
  | "wake_aborted"
  | "work_budget_exhausted"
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
      /** Hot Pass 2 wall time before success or fallback. Absent on a pure Cold run. */
      pass2Hot?: number;
      /** Cold distillation wall time after a Hot Pass 2 fallback. Absent when Hot Pass 2 ran. */
      pass2ColdFallback?: number;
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
    /** Per-authoring-call output telemetry; truncation risk is instrument evidence, never noise. */
    llmOutputTelemetry?: LlmOutputTelemetry[];
    truncationRiskCount?: number;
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
    /** Per-window partial degradation counts (stage-1A / stage-1B) — zero means no degradation. */
    windowFailures1A?: number;
    windowFailures1B?: number;
    /** First window-failure cause (bounded), exported so degradation is never silent. */
    windowFailureDetail?: string;
    /** Provider-reported JEV token usage accumulated across Stage 1A, Stage 1B, and supersession. */
    usage?: JevUsageStats;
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
    /**
     * High-value flagged cards (pinned / critical / high instinct probability) that no active
     * instinct anchors after recovery. Value-ranked, highest first, and bounded.
     */
    uncoveredHighValue?: Array<{
      cardId: string;
      seq: number;
      reason: "pinned" | "critical" | "high_probability";
    }>;
    /** Error name or timeout note when Hot Pass 2 fell back. Never a payload or secret. */
    hotPass2Detail?: string;
  };
  /**
   * WS-C1 out-of-band category-authoring telemetry. Optional, and absent whenever no lane flag
   * is on, so a default compaction's receipt is unchanged. The residual list is the point: a
   * record that could not be grounded in evidence is DROPPED, and the drop is reported here
   * rather than being padded into the checkpoint.
   */
  categoryAuthoring?: {
    /** Lanes whose flag was on for this compaction. */
    lanes: string[];
    /** The dead-end form in force, when the dead-end lane ran. */
    deadEndForm?: "scar-section" | "instinct-lane" | "relaxed-recurrence";
    /** Authoring call ran (true) or was skipped for want of evidence (false). */
    authoringCallRan: boolean;
    /** Records accepted per lane, after the evidence checks. */
    accepted: Record<string, number>;
    /** Records dropped per lane, with the reason. Never silent. */
    dropped: Array<{ lane: string; reason: string; detail: string }>;
    /** Deterministic candidates the authoring pass was shown, per lane. */
    evidenceCandidates: Record<string, number>;
    /** Open loops whose state moved this compaction. */
    loopTransitions: Array<{ id: string; from: string; to: string; seq?: number }>;
    /** Intent restatements folded into the lineage this compaction. */
    intentRestatements: number;
  };
  /**
   * Fail-loud policy-flag and probe/Track-3 activity telemetry (design/16 P1-4, design/17).
   * Optional so default/legacy receipts stay compatible.
   */
  probeActivity?: {
    technicalAnchorCards: number;
    stage1ATechOverrides: number;
    closureVerificationCalls: number;
    closuresReopened: number;
    instinctConsolidationCalls: number;
    extraNotesPruneCalls: number;
    workingFactsAuthored: number;
    workingFactsDemotedToPointer: number;
    workingFactsRetired: number;
    workingFactsLintDropped: number;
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
