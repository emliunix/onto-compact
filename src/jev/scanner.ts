/**
 * JevScanner facade combining Stage 1A/1B scanning, post-scan probes, and heuristic fallback.
 */
import { enabledCategoryPredicates } from "../categories/predicates.js";
import { registerCategoryPredicates } from "../categories/detection.js";
import { isPassiveNotificationBanner } from "../projection/scope-lint.js";
import type {
  EpisodeRecord,
  ExtraNoteRecord,
  InstinctRecord,
  JevUsageStats,
  Pass0Ontology,
  Pass1ScanResult,
  StepCard,
  SupersessionDecision,
  UserSpecConflictResult,
  WorkingFactBeliefRevisionResult,
  WorkingFactCandidatePair,
  WorkingFactCluster,
  WorkingFactClusterRevisionResult,
  WorkingFactRecord,
} from "../types.js";
import {
  JEV_DEFAULT_TIMEOUT_MS,
  JEV_HARD_MAX_QUESTIONS,
  JEV_HARD_STATE_TOKEN_BUDGET,
  JEV_SAFE_STATE_TOKEN_BUDGET,
  runJevCardScan,
  type JevScannerConfig,
  type JevScannerOptions,
} from "./scan.js";
import {
  runEpisodeClosureVerificationProbe,
  runExtraNotesCarryForwardProbe,
  runInstinctConsolidationProbe,
  runInstinctSupersessionProbe,
  runUserSpecConflictsProbe,
  runWorkingFactBeliefRevisionProbe,
  runWorkingFactClusterRevisionProbe,
} from "./probes.js";

export { isPassiveNotificationBanner };

export class JevScanner {
  private readonly config: JevScannerConfig;

  constructor(options: JevScannerOptions = {}) {
    // WS-C1: the category predicates register here, idempotently. Registration alone is inert —
    // a predicate reaches the wire only while its lane flag is on, so a scanner built without
    // flags asks exactly the resident questions.
    registerCategoryPredicates();
    const capState =
      options.judgeBackend?.capabilities.stateTokenBudget ?? JEV_HARD_STATE_TOKEN_BUDGET;
    const capQ = options.judgeBackend?.capabilities.maxQuestions ?? JEV_HARD_MAX_QUESTIONS;
    this.config = {
      ...(options.judgeBackend ? { judgeBackend: options.judgeBackend } : {}),
      failClosed: options.failClosed === true,
      concurrency: options.concurrency ?? 4,
      timeoutMs: options.timeoutMs ?? JEV_DEFAULT_TIMEOUT_MS,
      maxStateTokens: Math.min(options.maxStateTokens ?? JEV_SAFE_STATE_TOKEN_BUDGET, capState),
      maxQuestionsPerBatch: Math.min(
        options.maxQuestionsPerBatch ?? JEV_HARD_MAX_QUESTIONS,
        capQ,
      ),
      maxPinTokens: options.maxPinTokens ?? 300,
      maxTotalPinTokens: options.maxTotalPinTokens ?? 1_000,
      instinctOverrideThreshold: options.instinctOverrideThreshold ?? 0.42,
      instinctSelectionThreshold: options.instinctSelectionThreshold ?? 0.48,
      pinProbabilityThreshold: options.pinProbabilityThreshold ?? 0.85,
      categoryPredicates: enabledCategoryPredicates(options.categorySections),
      jevProbes: options.jevProbes ?? {},
    };
  }

  async scanCards(
    cards: readonly StepCard[],
    ontology: Pass0Ontology,
    signal?: AbortSignal,
  ): Promise<Pass1ScanResult> {
    return runJevCardScan(this.config, cards, ontology, signal);
  }

  async evaluateInstinctSupersession(
    priorInstincts: readonly InstinctRecord[],
    episodeDeltasSummary: string,
    newInstinctCards: readonly StepCard[],
    signalOrOptions?:
      | AbortSignal
      | readonly StepCard[]
      | {
          stateChangeCards?: readonly StepCard[];
          signal?: AbortSignal;
          minConfidence?: number;
        },
    signalArg?: AbortSignal,
  ): Promise<{
    decisions: SupersessionDecision[];
    calls: number;
    latencyMs: number;
    usage?: JevUsageStats;
  }> {
    return runInstinctSupersessionProbe(
      this.config,
      priorInstincts,
      episodeDeltasSummary,
      newInstinctCards,
      signalOrOptions,
      signalArg,
    );
  }

  async evaluateExtraNotesCarryForward(
    priorNotes: readonly ExtraNoteRecord[],
    episodeDeltasSummary: string,
    tailCards: readonly StepCard[],
    signal?: AbortSignal,
  ): Promise<{
    notes: ExtraNoteRecord[];
    calls: number;
    questions: number;
    latencyMs: number;
    usage?: JevUsageStats;
  }> {
    return runExtraNotesCarryForwardProbe(
      this.config,
      priorNotes,
      episodeDeltasSummary,
      tailCards,
      signal,
    );
  }

  async verifyEpisodeClosures(
    episodes: readonly EpisodeRecord[],
    cardsById: ReadonlyMap<string, StepCard>,
    episodeBuckets: ReadonlyMap<string, readonly string[]>,
    signal?: AbortSignal,
  ): Promise<{
    decisions: Array<{ id: string; verdict: string; confidence: number }>;
    calls: number;
    questions: number;
    latencyMs: number;
    usage?: JevUsageStats;
  }> {
    return runEpisodeClosureVerificationProbe(
      this.config,
      episodes,
      cardsById,
      episodeBuckets,
      signal,
    );
  }

  async evaluateInstinctConsolidation(
    candidates: readonly InstinctRecord[],
    pinnedIds: ReadonlySet<string>,
    evidenceOrSignal?:
      | ReadonlyMap<string, string>
      | AbortSignal
      | { evidenceById?: ReadonlyMap<string, string>; signal?: AbortSignal },
    signalArg?: AbortSignal,
  ): Promise<
    | { unavailable: true }
    | {
        unavailable?: false;
        kept: InstinctRecord[];
        groups: string[][];
        premiseProbs: Map<string, number>;
        calls: number;
        questions: number;
        latencyMs: number;
        usage?: JevUsageStats;
      }
  > {
    return runInstinctConsolidationProbe(
      this.config,
      candidates,
      pinnedIds,
      evidenceOrSignal,
      signalArg,
    );
  }

  /** True when a calibrated JEV judge backend is attached. */
  isCalibrated(): boolean {
    return this.config.judgeBackend?.capabilities.calibrated === true;
  }

  async evaluateUserSpecConflicts(
    verifiedUserInstincts: readonly InstinctRecord[],
    nonUserCandidates: readonly InstinctRecord[],
    signal?: AbortSignal,
  ): Promise<UserSpecConflictResult> {
    return runUserSpecConflictsProbe(
      this.config,
      verifiedUserInstincts,
      nonUserCandidates,
      signal,
    );
  }

  async evaluateWorkingFactBeliefRevision(
    facts: readonly WorkingFactRecord[],
    pairs: readonly WorkingFactCandidatePair[],
    signal?: AbortSignal,
  ): Promise<WorkingFactBeliefRevisionResult> {
    return runWorkingFactBeliefRevisionProbe(this.config, facts, pairs, signal);
  }

  async evaluateWorkingFactClusterRevision(
    cluster: WorkingFactCluster,
    signal?: AbortSignal,
  ): Promise<WorkingFactClusterRevisionResult> {
    return runWorkingFactClusterRevisionProbe(this.config, cluster, signal);
  }
}
