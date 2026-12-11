/**
 * Two-stage batched JEV Stage 1A / Stage 1B card scanning, overlapping windowing,
 * timeout/concurrency control, usage accumulation, and choose-distribution metrics.
 */
import type {
  JudgeAnswer,
  JudgeBackend,
  JudgeQuestion,
  JudgeUsage,
  JsonValue,
} from "deepclause-sdk";

import { serializeStepCardForJev } from "../projection/projector.js";
import { estimateTextTokens } from "../projection/tokens.js";
import type { CategorySectionFlags } from "../types.js";
import {
  buildCategoryPredicateQuestion,
  readCategoryPredicateAnswer,
  type CategoryPredicateDefinition,
} from "../categories/predicates.js";
import type {
  BorderlineCard,
  InstinctPredicates,
  JevProbeFlags,
  JevScanStats,
  JevUsageStats,
  KeepValueLevel,
  Pass0Ontology,
  Pass1ScanResult,
  Stage1AScore,
  Stage1BClassification,
  StepCard,
} from "../types.js";
import {
  buildPinnedConstraints,
  computeChooseDistributionMetrics,
  hasSubstantiveTechnicalPayload,
  heuristicClassifyCardStage1A,
  heuristicClassifyCardStage1B,
  runDeterministicFallbackScan,
  sanitizeEpisodeMenu,
} from "./heuristic.js";

export interface JevScannerConfig {
  readonly judgeBackend?: JudgeBackend;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly maxStateTokens: number;
  readonly maxQuestionsPerBatch: number;
  readonly maxPinTokens: number;
  readonly maxTotalPinTokens: number;
  readonly instinctOverrideThreshold: number;
  readonly instinctSelectionThreshold: number;
  readonly pinProbabilityThreshold: number;
  readonly failClosed: boolean;
  readonly categoryPredicates: readonly CategoryPredicateDefinition[];
  readonly jevProbes: JevProbeFlags;
}

export const JEV_HARD_MAX_QUESTIONS = 128;
export const JEV_HARD_STATE_TOKEN_BUDGET = 32_000;
export const JEV_SAFE_STATE_TOKEN_BUDGET = 26_000;
/** Upper bound for design/18 witness-in-state batches. Operational batches also honor `maxStateTokens`. */
export const JEV_MAX_STATE_TOKENS = JEV_HARD_STATE_TOKEN_BUDGET;
export const JEV_DEFAULT_TIMEOUT_MS = 30_000;
export const WINDOW_OVERLAP_CARDS = 2;

const KEEP_LEVELS: readonly KeepValueLevel[] = [
  "noise",
  "low",
  "medium",
  "high",
  "critical",
] as const;

const KEEP_LEVEL_DESCRIPTIONS: JsonValue[] = [
  {
    what: "noise",
    criteria:
      "Empty polls, redundant status pings, trivial acknowledgments, or (when present) passive unread-message/inbox alerts and dismissed reminders with no new facts or lessons.",
  },
  {
    what: "low",
    criteria:
      "Routine read-only inspection (listing directories, reading files/logs/docs, routine git status/diff checks) that produced no error, surprise, decision, concrete artifact anchor, or operational rule.",
  },
  {
    what: "medium",
    criteria:
      "Substantive investigation, planning, design analysis, or intermediate progress that narrows down a problem or establishes working context for an active task.",
  },
  {
    what: "high",
    criteria:
      "Concrete state change or durable technical finding: code/config edit, build/test/lint result, decoded constants/ABI/layout specs, commit/tree hash, binary/package artifact, branch/workspace setup, issue ID, or verified root-cause finding.",
  },
  {
    what: "critical",
    criteria:
      "Explicit user requirement or directive, verified blocker or irreversible constraint, critical runtime/ABI/environment trap, final deliverable, or (when explicitly evidenced) mandatory approval or safety gate that must survive compaction.",
  },
];

export interface JevScannerOptions {
  judgeBackend?: JudgeBackend;
  concurrency?: number;
  timeoutMs?: number;
  maxStateTokens?: number;
  maxQuestionsPerBatch?: number;
  maxPinTokens?: number;
  maxTotalPinTokens?: number;
  /** Threshold for Stage 1A instinct/constraint override of noise/low cards (default 0.42). */
  instinctOverrideThreshold?: number;
  /** Threshold for Stage 1B instinct-bearing card selection (default 0.48). */
  instinctSelectionThreshold?: number;
  /** Threshold for high-confidence verbatim hard-constraint pinning (default 0.85). */
  pinProbabilityThreshold?: number;
  /**
   * When true, fail closed on any missing backend or JEV Stage 1A/1B/supersession error
   * instead of falling back to deterministic heuristics.
   */
  failClosed?: boolean;
  /**
   * WS-C0: the per-lane feature flags. A registered category predicate reaches the wire only
   * while its lane flag is on; with no flags the scanner asks exactly the resident questions.
   */
  categorySections?: CategorySectionFlags | undefined;
  /** Opt-in probes. Every flag defaults off so the resident Stage 1B wire stays byte-identical. */
  jevProbes?: JevProbeFlags | undefined;
  signal?: AbortSignal;
}

export interface CardWindow {
  contextCards: StepCard[];
  targetCards: StepCard[];
  estimatedStateTokens: number;
}

/**
 * Pack step cards into overlapping windows (2-card overlap) bounded strictly by both
 * `maxQuestionsPerBatch` (`<= 128`) and `maxStateTokens` (`<= 32_000`).
 *
 * Per-card size accounts for JSON-serialization inflation: `cardTokenEstimate` measures
 * the plain-text card body, but the wire `state` JSON-escapes newlines/quotes and wraps each
 * card in envelope keys (`cardId`, `role`, `seqRange`, ...) — measured overhead ~15% + 40
 * tokens. Undercounting here is what let instinct-dense sessions blow the provider's request
 * cap (`max_tokens_exceeded`); the floor-1 rule stays so one oversized card never deadlocks
 * packing (it degrades per-window instead of zeroing the scan).
 */
export function buildOverlappingWindows(
  cards: readonly StepCard[],
  questionsPerCard: number,
  ontologyHeaderTokens: number,
  maxQuestionsPerBatch = JEV_HARD_MAX_QUESTIONS,
  maxStateTokens = JEV_SAFE_STATE_TOKEN_BUDGET,
): CardWindow[] {
  const effectiveMaxQuestions = Number.isFinite(maxQuestionsPerBatch)
    ? Math.min(maxQuestionsPerBatch, JEV_HARD_MAX_QUESTIONS)
    : JEV_HARD_MAX_QUESTIONS;
  const effectiveQuestionsPerCard = Number.isFinite(questionsPerCard)
    ? Math.max(1, questionsPerCard)
    : 1;
  const effectiveStateBudget = Number.isFinite(maxStateTokens)
    ? Math.min(maxStateTokens, JEV_HARD_STATE_TOKEN_BUDGET - 2_000)
    : JEV_SAFE_STATE_TOKEN_BUDGET;
  const maxTargetCardsByQuestions = Math.max(
    1,
    Math.floor(effectiveMaxQuestions / effectiveQuestionsPerCard),
  );
  const cardWindowTokens = (c: StepCard): number => Math.ceil(c.cardTokenEstimate * 1.15) + 40;

  const windows: CardWindow[] = [];
  let cursor = 0;

  while (cursor < cards.length) {
    const contextStart = Math.max(0, cursor - WINDOW_OVERLAP_CARDS);
    const contextCards = cards.slice(contextStart, cursor);
    let stateTokens =
      ontologyHeaderTokens +
      contextCards.reduce((sum, c) => sum + cardWindowTokens(c), 0) +
      200;

    const targetCards: StepCard[] = [];
    while (
      cursor < cards.length &&
      targetCards.length < maxTargetCardsByQuestions
    ) {
      const next = cards[cursor]!;
      const nextTokens = cardWindowTokens(next);
      if (targetCards.length > 0 && stateTokens + nextTokens > effectiveStateBudget) {
        break;
      }
      targetCards.push(next);
      stateTokens += nextTokens;
      cursor++;
    }

    windows.push({
      contextCards,
      targetCards,
      estimatedStateTokens: stateTokens,
    });
  }

  return windows;
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));

  async function loop(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]!, idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => loop()));
  return results;
}

function parseKeepValue(answer: JudgeAnswer | undefined): {
  level: KeepValueLevel;
  score: number;
} {
  if (!answer) return { level: "medium", score: 0.5 };
  if (answer.distribution && answer.distribution.length === KEEP_LEVELS.length) {
    let expected = 0;
    let totalWeight = 0;
    let bestIdx = 0;
    for (let i = 0; i < KEEP_LEVELS.length; i++) {
      const p = answer.distribution[i] ?? 0;
      expected += i * p;
      totalWeight += p;
      if (p > (answer.distribution[bestIdx] ?? 0)) bestIdx = i;
    }
    const normScore = totalWeight > 0 ? expected / (4 * totalWeight) : bestIdx / 4;
    return { level: KEEP_LEVELS[bestIdx]!, score: normScore };
  }
  const idx = KEEP_LEVELS.indexOf((answer.value ?? "medium") as KeepValueLevel);
  if (idx >= 0) {
    return { level: KEEP_LEVELS[idx]!, score: idx / 4 };
  }
  return { level: "medium", score: 0.5 };
}

export function verifyProb(answer: JudgeAnswer | undefined): number {
  if (!answer) return 0;
  if (typeof answer.probability === "number" && Number.isFinite(answer.probability)) {
    return Math.max(0, Math.min(1, answer.probability));
  }
  if (answer.value === "yes") return 0.75;
  return 0.1;
}

function cardToWindowJson(card: StepCard, role: "context" | "target"): JsonValue {
  return {
    cardId: card.cardId,
    role,
    turn: card.turn,
    step: card.step,
    seqRange: `${card.seqRange.start}..${card.seqRange.end}`,
    hasError: card.hasError,
    content: serializeStepCardForJev(card),
  };
}

export function accumulateJevUsage(
  stats: JevScanStats,
  usage: JudgeUsage | undefined,
  model: string | undefined,
): void {
  if (!usage) return;
  const total = usage.totalTokens ?? usage.inputTokens + usage.outputTokens;
  if (!stats.usage) {
    stats.usage = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: total,
      reportedCalls: 1,
      ...(model !== undefined && model.length > 0 ? { model } : {}),
    };
    return;
  }
  stats.usage.inputTokens += usage.inputTokens;
  stats.usage.outputTokens += usage.outputTokens;
  stats.usage.totalTokens += total;
  stats.usage.reportedCalls += 1;
  if (!stats.usage.model && model !== undefined && model.length > 0) {
    stats.usage.model = model;
  }
}

/**
 * Run a JEV request with a hard timeout guard (never hanging past `timeoutMs`).
 */
export async function completeWithTimeout(
  backend: JudgeBackend,
  state: JsonValue,
  questions: JudgeQuestion[],
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<{ answers: JudgeAnswer[]; latencyMs: number; usage?: JudgeUsage; model?: string }> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`JEV batch timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  try {
    const response = await backend.complete({
      state,
      questions,
      signal: controller.signal,
    });
    return {
      answers: response.answers,
      latencyMs: Date.now() - started,
      ...(response.usage !== undefined ? { usage: response.usage } : {}),
      ...(response.model !== undefined ? { model: response.model } : {}),
    };
  } finally {
    clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}


export function usageSpread(
  usage: { inputTokens: number; outputTokens: number; totalTokens?: number } | undefined,
  model: string | undefined,
): { usage?: JevUsageStats } {
  if (!usage) return {};
  return {
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
      reportedCalls: 1,
      ...(model !== undefined && model.length > 0 ? { model } : {}),
    },
  };
}


export async function runJevCardScan(
  config: JevScannerConfig,
  cards: readonly StepCard[],
  ontology: Pass0Ontology,
  signal?: AbortSignal,
): Promise<Pass1ScanResult> {
  if (!config.judgeBackend) {
    if (config.failClosed) {
      throw new Error("JevScanner: failClosed is enabled but no JEV judgeBackend is configured");
    }
    return runDeterministicFallbackScan(cards, ontology, {
      maxPinTokens: config.maxPinTokens,
      maxTotalPinTokens: config.maxTotalPinTokens,
      pinProbabilityThreshold: config.pinProbabilityThreshold,
      fallbackReason: "No JEV judgeBackend configured",
      categoryPredicates: config.categoryPredicates,
      ...(config.jevProbes.technicalAnchor === true ? { technicalAnchor: true } : {}),
    });
  }

  const episodes = sanitizeEpisodeMenu(ontology.episodes);
  const cardsById = new Map(cards.map((c) => [c.cardId, c]));
  const stats: JevScanStats = {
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
    retries: 0,
    timeouts: 0,
    pinCapTruncations: { perPin: 0, totalCap: 0 },
    usedFallback: false,
  };

  try {
    // -----------------------------------------------------------------------
    // Stage 1A: Coarse gate (2 questions/card: rate(keep_value) + verify(has_instinct_or_hard_constraint))
    // -----------------------------------------------------------------------
    const s1aStarted = Date.now();
    const ontologySummary: JsonValue = {
      episodes: episodes.map((e) => ({
        id: e.id,
        title: e.title,
        criteria: e.inclusionCriteria,
      })),
      instinctGuidance: ontology.instinctGuidance,
    };
    const ontologyTokens = estimateTextTokens(JSON.stringify(ontologySummary)) + 150;
    const stage1AWindows = buildOverlappingWindows(
      cards,
      2,
      ontologyTokens,
      config.maxQuestionsPerBatch,
      config.maxStateTokens,
    );
    if (cards.length > 0 && stage1AWindows.length === 0) {
      throw new Error(
        `JevScanner: buildOverlappingWindows produced 0 Stage 1A windows for ${cards.length} cards`,
      );
    }

    const stage1A = new Map<string, Stage1AScore>();
    let stage1ATechOverrides = 0;

    await runWithConcurrency(stage1AWindows, config.concurrency, async (win) => {
      const state: JsonValue = {
        ontology: ontologySummary,
        windowContext: win.contextCards.map((c) => cardToWindowJson(c, "context")),
        cards: win.targetCards.map((c) => cardToWindowJson(c, "target")),
      };
      const stateTokens = estimateTextTokens(JSON.stringify(state));

      const questions: JudgeQuestion[] = [];
      for (const card of win.targetCards) {
        questions.push({
          id: `s1a_keep__${card.cardId}`,
          kind: "rate",
          instruction: `Rate the compaction retention value (keep_value) of step card ${card.cardId}. Empty/redundant status pings, passive notification banners, and routine read-only inspections with no error, decision, or concrete technical finding belong in noise/low.`,
          levels: KEEP_LEVEL_DESCRIPTIONS,
        });
        questions.push({
          id: `s1a_instinct__${card.cardId}`,
          kind: "verify",
          instruction: `Does step card ${card.cardId} establish a durable operational lesson (explicit user requirement or correction, surprising runtime/build/tool/ABI/environment trap, reusable conditional tradeoff, or — only if present — an explicit collaboration/approval constraint) that must survive compaction?`,
          criteria: {
            true: "Explicitly teaches a reusable operational rule, build/runtime/ABI trap, or hard user/safety constraint (including an explicit approval gate only when actually stated in the card).",
            false:
              "Routine file/log reads, ordinary task execution or passing tests, passive notification banners, or housekeeping pings without a durable rule.",
          },
        });
      }

      let answers: JudgeAnswer[] | undefined;
      try {
        const res = await completeWithTimeout(
          config.judgeBackend!,
          state,
          questions,
          config.timeoutMs,
          signal,
        );
        answers = res.answers;
        stats.totalCalls++;
        stats.stage1ACalls++;
        stats.totalQuestions += questions.length;
        stats.totalLatencyMs += res.latencyMs;
        stats.maxBatchQuestions = Math.max(stats.maxBatchQuestions, questions.length);
        stats.maxBatchStateTokens = Math.max(stats.maxBatchStateTokens, stateTokens);
        accumulateJevUsage(stats, res.usage, res.model);
      } catch (error) {
        // Per-window degradation (never silent, never whole-scan fatal): one oversized or
        // rejected window — e.g. the JEV provider's `max_tokens_exceeded` on instinct-dense
        // sessions — must not zero the entire stage. Only this window's cards degrade to
        // the deterministic heuristic; the failure is counted and its cause recorded for
        // the diagnostic receipt. When `failClosed` is enabled, rethrow immediately.
        if (signal?.aborted || config.failClosed) throw error;
        stats.windowFailures1A = (stats.windowFailures1A ?? 0) + 1;
        if (!stats.windowFailureDetail) {
          stats.windowFailureDetail = `stage1A: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`;
        }
      }

      if (answers !== undefined) {
        const ansById = new Map(answers.map((a) => [a.id, a]));
        for (const card of win.targetCards) {
          const keep = parseKeepValue(ansById.get(`s1a_keep__${card.cardId}`));
          const instinctProb = verifyProb(ansById.get(`s1a_instinct__${card.cardId}`));
          const isLowOrNoise =
            keep.level === "noise" || keep.level === "low" || keep.score < 0.38;
          // Precedence rule: instinct/hard-constraint strictly overrides noise/low drop.
          const overrideNoiseByInstinct =
            isLowOrNoise && instinctProb >= config.instinctOverrideThreshold;
          // P1-1 (design/16): when technicalAnchor is enabled, protect read-only cards carrying
          // substantive technical payloads from being dropped by Stage 1A before Stage 1B sees them.
          const overrideLowByTechPayload =
            !overrideNoiseByInstinct &&
            isLowOrNoise &&
            config.jevProbes.technicalAnchor === true &&
            hasSubstantiveTechnicalPayload(card);
          if (overrideLowByTechPayload) stage1ATechOverrides += 1;
          const survivedStage1A =
            !isLowOrNoise || overrideNoiseByInstinct || overrideLowByTechPayload;

          stage1A.set(card.cardId, {
            cardId: card.cardId,
            keepValue: keep.level,
            keepScore: keep.score,
            instinctOrConstraintProb: instinctProb,
            survivedStage1A,
            overrideNoiseByInstinct,
          });
        }
      } else {
        for (const card of win.targetCards) {
          const h = heuristicClassifyCardStage1A(card);
          const overrideLowByTechPayload =
            !h.survivedStage1A &&
            config.jevProbes.technicalAnchor === true &&
            hasSubstantiveTechnicalPayload(card);
          if (overrideLowByTechPayload) stage1ATechOverrides += 1;
          stage1A.set(card.cardId, {
            cardId: card.cardId,
            keepValue: h.keepValue,
            keepScore: h.keepScore,
            instinctOrConstraintProb: h.instinctProb,
            survivedStage1A: h.survivedStage1A || overrideLowByTechPayload,
            overrideNoiseByInstinct: h.overrideNoiseByInstinct,
          });
        }
      }
    });
    stats.stage1ALatencyMs = Date.now() - s1aStarted;
    if (stage1ATechOverrides > 0) {
      stats.stage1ATechOverrides = stage1ATechOverrides;
    }

    const survivingCards: StepCard[] = [];
    const droppedCardIds: string[] = [];
    for (const card of cards) {
      const s1a = stage1A.get(card.cardId);
      if (s1a?.survivedStage1A) {
        survivingCards.push(card);
      } else {
        droppedCardIds.push(card.cardId);
      }
    }

    // -----------------------------------------------------------------------
    // Stage 1B: Fine routing (5 questions/card: choose(episode_id) + 4 orthogonal verify() predicates)
    // -----------------------------------------------------------------------
    const s1bStarted = Date.now();
    const episodeOptions = episodes.map((ep) => ({
      id: ep.id,
      description: `${ep.title}: ${ep.inclusionCriteria}`,
    }));
    // WS-C0: a flagged category predicate adds exactly one question per card; with none
    // enabled this stays 5 and the windows pack byte-identically.
    const technicalAnchorOn = config.jevProbes.technicalAnchor === true;
    const stage1BQuestionsPerCard = 5 + config.categoryPredicates.length + (technicalAnchorOn ? 1 : 0);
    const stage1BWindows = buildOverlappingWindows(
      survivingCards,
      stage1BQuestionsPerCard,
      ontologyTokens,
      config.maxQuestionsPerBatch,
      config.maxStateTokens,
    );
    if (survivingCards.length > 0 && stage1BWindows.length === 0) {
      throw new Error(
        `JevScanner: buildOverlappingWindows produced 0 Stage 1B windows for ${survivingCards.length} surviving cards`,
      );
    }

    const stage1B = new Map<string, Stage1BClassification>();
    const episodeBuckets = new Map<string, string[]>(episodes.map((e) => [e.id, []]));
    const keptCardIds: string[] = [];
    const instinctCardIds: string[] = [];
    const pinCandidates: Array<{ cardId: string; probability: number }> = [];
    const borderlineCards: BorderlineCard[] = [];

    await runWithConcurrency(stage1BWindows, config.concurrency, async (win) => {
      const state: JsonValue = {
        ontology: ontologySummary,
        windowContext: win.contextCards.map((c) => cardToWindowJson(c, "context")),
        cards: win.targetCards.map((c) => cardToWindowJson(c, "target")),
      };
      const stateTokens = estimateTextTokens(JSON.stringify(state));

      const questions: JudgeQuestion[] = [];
      for (const card of win.targetCards) {
        questions.push({
          id: `s1b_ep__${card.cardId}`,
          kind: "choose",
          instruction: `Which episode does step card ${card.cardId} primarily belong to? Choose the closest matching episode from the list.`,
          options: episodeOptions,
        });
        questions.push({
          id: `s1b_corr__${card.cardId}`,
          kind: "verify",
          instruction: `In card ${card.cardId}, is there an explicit user/reviewer directive, specification constraint, correction, pushback, preference, or explicitly stated safety/approval gate telling the agent what to do or never do?`,
          criteria: {
            true: "States an explicit user/reviewer requirement, correction, preference, refusal, safety constraint, or explicitly stated approval gate (do not infer an approval gate unless the card explicitly states one).",
            false:
              "Routine mechanical execution, ordinary code comments or guards, or passive notification/reminder banners with no explicit user directive or constraint.",
          },
        });
        questions.push({
          id: `s1b_trap__${card.cardId}`,
          kind: "verify",
          instruction: `In card ${card.cardId}, does the agent uncover an unexpected failure, non-obvious runtime/build/ABI/tool/environment/dependency trap, silent misbehavior, or subtle root-cause bug that would bite again if forgotten?`,
          criteria: {
            true: "Reveals a non-obvious tool, compiler, runtime, ABI, dependency, harness, or environment pitfall, misleading metric, or subtle workaround.",
            false: "Ordinary expected command output, routine passing edits/tests, or simple status reads.",
          },
        });
        questions.push({
          id: `s1b_trade__${card.cardId}`,
          kind: "verify",
          instruction: `In card ${card.cardId}, is a reusable conditional tradeoff heuristic or operational boundary established ('when condition X holds, do Y instead of Z', read-only/isolation rule, timeout/budget limit)?`,
          criteria: {
            true: "Establishes a reusable conditional heuristic, scope boundary, or explicit tradeoff.",
            false: "One-off factual progress or linear execution without a reusable conditional rule.",
          },
        });
        questions.push({
          id: `s1b_collab__${card.cardId}`,
          kind: "verify",
          instruction: `In card ${card.cardId}, is a durable operational boundary or hygiene rule established (environment/host/hardware/resource boundary, artifact/cleanup hygiene, verification discipline, or — when multi-agent coordination is present — collaboration/handoff norm)?`,
          criteria: {
            true: "Defines a durable environment/hardware boundary, verification or cleanup hygiene rule, or (when explicitly present) a collaboration/handoff norm.",
            false: "Routine mechanical step, ordinary status output, or passive notification with no durable boundary or hygiene rule.",
          },
        });
        if (technicalAnchorOn) {
          questions.push({
            id: `s1b_tech__${card.cardId}`,
            kind: "verify",
            instruction: `Does card ${card.cardId} establish a concrete verified technical fact, numeric/hex constant, formula, ABI/memory/data layout, compiler/runtime contract, or measurement that later steps must not recompute or guess?`,
            criteria: {
              true: "The card states a concrete constant, formula, ABI, layout, contract, or measurement later steps must keep.",
              false: "No such verified technical fact; narrative progress or a rule without a constant.",
            },
          });
        }
        // WS-C0: category predicates ride after the resident four, in registration order.
        for (const def of config.categoryPredicates) {
          questions.push(buildCategoryPredicateQuestion(def, card.cardId));
        }
      }

      let answers: JudgeAnswer[] | undefined;
      try {
        const res = await completeWithTimeout(
          config.judgeBackend!,
          state,
          questions,
          config.timeoutMs,
          signal,
        );
        answers = res.answers;
        stats.totalCalls++;
        stats.stage1BCalls++;
        stats.totalQuestions += questions.length;
        stats.totalLatencyMs += res.latencyMs;
        stats.maxBatchQuestions = Math.max(stats.maxBatchQuestions, questions.length);
        stats.maxBatchStateTokens = Math.max(stats.maxBatchStateTokens, stateTokens);
        accumulateJevUsage(stats, res.usage, res.model);
      } catch (error) {
        // Per-window degradation: see the stage-1A comment. One failing window degrades
        // only its own cards to the deterministic heuristic instead of aborting the scan.
        // When `failClosed` is enabled, rethrow immediately.
        if (signal?.aborted || config.failClosed) throw error;
        stats.windowFailures1B = (stats.windowFailures1B ?? 0) + 1;
        if (!stats.windowFailureDetail) {
          stats.windowFailureDetail = `stage1B: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`;
        }
      }

      const ansById = new Map((answers ?? []).map((a) => [a.id, a]));
      for (const card of win.targetCards) {
        if (answers === undefined) {
          const h = heuristicClassifyCardStage1B(
            card,
            episodes,
            stage1A.get(card.cardId)?.instinctOrConstraintProb ?? 0,
            config.pinProbabilityThreshold,
            config.categoryPredicates,
            technicalAnchorOn,
          );
          stage1B.set(card.cardId, h.classification);
          continue;
        }
        const epAns = ansById.get(`s1b_ep__${card.cardId}`);
        const rawEp = epAns?.value ?? episodes[0]!.id;
        const episodeId = episodeBuckets.has(rawEp) ? rawEp : episodes[0]!.id;
        const episodeConfidence =
          typeof epAns?.confidence === "number"
            ? epAns.confidence
            : epAns?.distribution
              ? Math.max(...epAns.distribution)
              : 0.7;

        const chooseMetrics = computeChooseDistributionMetrics(
          epAns?.distribution,
          episodes.length,
          episodeConfidence,
        );

        const predicates: InstinctPredicates = {
          userCorrectionOrPushback: verifyProb(ansById.get(`s1b_corr__${card.cardId}`)),
          expectationViolationOrTrap: verifyProb(ansById.get(`s1b_trap__${card.cardId}`)),
          conditionalTradeoffHeuristic: verifyProb(ansById.get(`s1b_trade__${card.cardId}`)),
          collaborationOrTasteSignal: verifyProb(ansById.get(`s1b_collab__${card.cardId}`)),
        };
        // WS-C0: only a flagged predicate produces a key, so a resident scan's classification
        // shape is unchanged.
        const categoryAnswers: Record<string, number | string> | undefined =
          config.categoryPredicates.length > 0
            ? Object.fromEntries(
                config.categoryPredicates
                  .map((def) => {
                    // WS-C1: `readCategoryPredicateAnswer` keeps the `verify` shape (always a
                    // number) and adds the `choose` shape (a selected option id, or no key).
                    const value = readCategoryPredicateAnswer(
                      def,
                      ansById.get(`${def.questionIdPrefix}__${card.cardId}`),
                    );
                    return value === undefined ? undefined : ([def.id, value] as const);
                  })
                  .filter((entry): entry is readonly [string, number | string] => entry !== undefined),
              )
            : undefined;

        const s1a = stage1A.get(card.cardId);
        const s1aProb = s1a?.instinctOrConstraintProb ?? 0;
        const maxPred = Math.max(
          predicates.userCorrectionOrPushback,
          predicates.expectationViolationOrTrap,
          predicates.conditionalTradeoffHeuristic,
          predicates.collaborationOrTasteSignal,
        );
        const maxInstinctProb = Math.max(s1aProb, maxPred);
        const isInstinctBearing =
          maxPred >= config.instinctSelectionThreshold || s1aProb >= 0.72;
        // Pin high-confidence explicit owner/reviewer directives, approval gates, and
        // non-negotiable safety/privacy constraints verbatim; `extractPinText` strictly
        // excludes passive notification banners and routine tool tracebacks.
        const isHardConstraintPin =
          Math.max(s1aProb, predicates.userCorrectionOrPushback) >=
            config.pinProbabilityThreshold ||
          predicates.userCorrectionOrPushback >= 0.62 ||
          (predicates.collaborationOrTasteSignal >= 0.7 &&
            predicates.userCorrectionOrPushback >= 0.42);
        const isBorderline =
          (maxInstinctProb > 0.35 && maxInstinctProb < config.instinctSelectionThreshold) ||
          episodeConfidence < 0.65;

        const technicalAnchorProb = technicalAnchorOn
          ? verifyProb(ansById.get(`s1b_tech__${card.cardId}`))
          : undefined;
        const classification: Stage1BClassification = {
          cardId: card.cardId,
          episodeId,
          episodeConfidence,
          episodeMargin: chooseMetrics.margin,
          episodeNormalizedEntropy: chooseMetrics.normalizedEntropy,
          predicates,
          maxInstinctProb,
          isInstinctBearing,
          isHardConstraintPin,
          isBorderline,
          ...(technicalAnchorProb !== undefined ? { technicalAnchorProb } : {}),
          ...(categoryAnswers ? { categoryPredicates: categoryAnswers } : {}),
        };
        if (epAns?.distribution) classification.episodeDistribution = epAns.distribution;
        stage1B.set(card.cardId, classification);
      }
    });
    stats.stage1BLatencyMs = Date.now() - s1bStarted;

    // Assemble deterministic ordered outputs across surviving cards.
    for (const card of survivingCards) {
      const cls = stage1B.get(card.cardId);
      if (!cls) continue;
      keptCardIds.push(card.cardId);
      episodeBuckets.get(cls.episodeId)!.push(card.cardId);
      if (cls.isInstinctBearing) instinctCardIds.push(card.cardId);
      if (cls.isHardConstraintPin) {
        pinCandidates.push({
          cardId: card.cardId,
          probability: Math.max(
            stage1A.get(card.cardId)?.instinctOrConstraintProb ?? 0,
            cls.predicates.userCorrectionOrPushback,
          ),
        });
      }
      if (cls.isBorderline) {
        borderlineCards.push({
          cardId: card.cardId,
          seqRange: card.seqRange,
          reason:
            cls.episodeConfidence < 0.65
              ? "split_episode_confidence"
              : "borderline_instinct_probability",
          instinctProb: cls.maxInstinctProb,
          episodeId: cls.episodeId,
          episodeConfidence: cls.episodeConfidence,
          summary: serializeStepCardForJev(card).slice(0, 220),
        });
      }
    }

    const pinBuilt = buildPinnedConstraints(
      cardsById,
      pinCandidates,
      config.maxPinTokens,
      config.maxTotalPinTokens,
    );
    stats.pinCapTruncations = pinBuilt.truncations;

    // Fully-degraded scan equivalence: when JEV windows were scheduled (non-empty card
    // scan) and zero JEV requests succeeded, the scan output is entirely the deterministic
    // heuristic even though it "completed" — that is the documented fallback outcome, so it
    // is reported exactly like one (429 / timeout / max_tokens_exceeded all ride
    // `windowFailureDetail`). Conversely, a legitimate zero-card scan schedules zero windows
    // and fails zero requests; it is a clean no-op, not a degraded fallback.
    const scheduledWindows = stage1AWindows.length + stage1BWindows.length;
    if ((cards.length > 0 || scheduledWindows > 0) && stats.totalCalls === 0) {
      stats.usedFallback = true;
      stats.fallbackReason =
        stats.windowFailureDetail ?? "All JEV window requests failed; deterministic scan";
    }

    return {
      stage1A,
      stage1B,
      keptCardIds,
      droppedCardIds,
      instinctCardIds,
      episodeBuckets,
      pinnedConstraints: pinBuilt.pins,
      borderlineCards,
      stats,
    };
  } catch (error) {
    if (signal?.aborted || config.failClosed) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return runDeterministicFallbackScan(cards, ontology, {
      maxPinTokens: config.maxPinTokens,
      maxTotalPinTokens: config.maxTotalPinTokens,
      pinProbabilityThreshold: config.pinProbabilityThreshold,
      fallbackReason: message,
      partialStats: stats,
      ...(config.jevProbes.technicalAnchor === true ? { technicalAnchor: true } : {}),
    });
  }
}
