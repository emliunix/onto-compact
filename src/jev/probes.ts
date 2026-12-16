/**
 * JEV post-scan probes: instinct supersession, extra-notes carry-forward,
 * episode closure verification, and instinct consolidation verification.
 */
import type { JudgeQuestion, JsonValue } from "deepclause-sdk";

import { serializeStepCardForJev } from "../projection/projector.js";
import { boundHeadTail, estimateTextTokens } from "../projection/tokens.js";
import type {
  EpisodeRecord,
  ExtraNoteRecord,
  InstinctRecord,
  JevUsageStats,
  StepCard,
  SupersessionDecision,
  SupersessionVerdict,
  UserSpecConflictDecision,
  UserSpecConflictResult,
  WorkingFactBeliefRevisionResult,
  WorkingFactCandidatePair,
  WorkingFactCluster,
  WorkingFactClusterDecision,
  WorkingFactClusterMember,
  WorkingFactClusterRevisionResult,
  WorkingFactRecord,
  WorkingFactRevisionAction,
  WorkingFactRevisionDecision,
} from "../types.js";
import {
  coarseTokenJaccard,
  heuristicSupersession,
  reflexesLookOpposed,
  sharesScopeKey,
} from "./heuristic.js";
import {
  completeWithTimeout,
  JEV_MAX_STATE_TOKENS,
  usageSpread,
  verifyProb,
  type JevScannerConfig,
} from "./scan.js";

export async function runInstinctSupersessionProbe(
  config: JevScannerConfig,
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
): Promise<{ decisions: SupersessionDecision[]; calls: number; latencyMs: number; usage?: JevUsageStats }> {
  let stateChangeCards: readonly StepCard[] | undefined;
  let signal: AbortSignal | undefined = signalArg;
  let minConfidence = 0.7;
  if (Array.isArray(signalOrOptions)) {
    stateChangeCards = signalOrOptions;
  } else if (signalOrOptions && typeof signalOrOptions === "object") {
    if ("aborted" in signalOrOptions) {
      signal = signalOrOptions as AbortSignal;
    } else {
      const opts = signalOrOptions as {
        stateChangeCards?: readonly StepCard[];
        signal?: AbortSignal;
        minConfidence?: number;
      };
      stateChangeCards = opts.stateChangeCards;
      if (opts.signal !== undefined) signal = opts.signal;
      if (typeof opts.minConfidence === "number") minConfidence = opts.minConfidence;
    }
  }

  if (priorInstincts.length === 0) {
    return { decisions: [], calls: 0, latencyMs: 0 };
  }

  if (!config.judgeBackend) {
    if (config.failClosed) {
      throw new Error("JevScanner: failClosed is enabled but no JEV judgeBackend is configured");
    }
    return {
      decisions: heuristicSupersession(priorInstincts, episodeDeltasSummary),
      calls: 0,
      latencyMs: 0,
    };
  }

  const boundedDelta = boundHeadTail(episodeDeltasSummary, 8_000).text;
  const boundedCards: JsonValue[] = [];
  const seenCardIds = new Set<string>();
  let cardBudget = 12_000;
  for (const c of newInstinctCards) {
    const serialized = serializeStepCardForJev(c);
    const tok = estimateTextTokens(serialized);
    if (cardBudget - tok < 0) break;
    boundedCards.push({
      cardId: c.cardId,
      seqRange: `${c.seqRange.start}..${c.seqRange.end}`,
      content: serialized,
    });
    seenCardIds.add(c.cardId);
    cardBudget -= tok;
  }

  const boundedStateChanges: JsonValue[] = [];
  if (stateChangeCards && stateChangeCards.length > 0) {
    let changeBudget = Math.min(6_000, Math.max(2_000, cardBudget + 4_000));
    for (const c of stateChangeCards) {
      if (seenCardIds.has(c.cardId)) continue;
      const serialized = serializeStepCardForJev(c);
      const tok = estimateTextTokens(serialized);
      if (boundedStateChanges.length > 0 && changeBudget - tok < 0) break;
      boundedStateChanges.push({
        cardId: c.cardId,
        seqRange: `${c.seqRange.start}..${c.seqRange.end}`,
        content: serialized,
      });
      seenCardIds.add(c.cardId);
      changeBudget -= tok;
    }
  }

  const state: JsonValue = {
    priorInstincts: priorInstincts.slice(0, 25).map((inst) => ({
      id: inst.id,
      scope: inst.scope,
      trigger: inst.trigger,
      reflex: inst.reflex,
      why: inst.why,
      // M2: the recorded premise and its release condition drive `narrowed` vs `superseded`.
      appliesWhile: inst.appliesWhile ?? null,
      recheckWhen: inst.recheckWhen ?? null,
      anchorSeq: inst.anchorSeq ?? null,
    })),
    newEpisodeDeltas: boundedDelta,
    newlyFlaggedCards: boundedCards,
    ...(boundedStateChanges.length > 0 ? { stateChangeCards: boundedStateChanges } : {}),
  };

  const questions: JudgeQuestion[] = priorInstincts.slice(0, 25).map((inst) => ({
    id: `sup__${inst.id}`,
    kind: "choose",
    instruction: `Given the new episode deltas and newly flagged cards, what is the current status of prior instinct ${inst.id} ("When ${inst.trigger} -> ${inst.reflex}"${inst.appliesWhile ? `, applies while: ${inst.appliesWhile}` : ""}${inst.recheckWhen ? `, re-check when: ${inst.recheckWhen}` : ""})? If its recorded premise (path / version / host / gate / runtime state) still holds, it is still_valid; if the premise still holds but new exceptions or narrower scope apply, narrowed; if the premise itself changed or the rule was explicitly obsoleted / fixed upstream, superseded.`,
    options: [
      {
        id: "still_valid",
        description: "Remains accurate and applicable as written; its premise still holds and nothing contradicts it.",
      },
      {
        id: "narrowed",
        description:
          "Partially still true, but new conditions, exceptions, or narrower scope now apply (the rule survives in a narrower form).",
      },
      {
        id: "superseded",
        description: "Its premise changed, it was explicitly obsoleted, fixed upstream, or directly contradicted by newer evidence; retire it.",
      },
    ],
  }));

  try {
    const { answers, latencyMs, usage, model } = await completeWithTimeout(
      config.judgeBackend,
      state,
      questions,
      config.timeoutMs,
      signal,
    );
    const ansById = new Map(answers.map((a) => [a.id, a]));
    const decisions: SupersessionDecision[] = priorInstincts.slice(0, 25).map((inst) => {
      const ans = ansById.get(`sup__${inst.id}`);
      const raw = ans?.value;
      const confidence = typeof ans?.confidence === "number" ? ans.confidence : 0.75;
      const verdict: SupersessionVerdict =
        (raw === "narrowed" || raw === "superseded") && confidence >= minConfidence
          ? raw
          : "still_valid";
      return {
        instinctId: inst.id,
        verdict,
        confidence,
      };
    });
    const supUsage: JevUsageStats | undefined = usage
      ? {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
          reportedCalls: 1,
          ...(model !== undefined && model.length > 0 ? { model } : {}),
        }
      : undefined;
    return {
      decisions,
      calls: 1,
      latencyMs,
      ...(supUsage !== undefined ? { usage: supUsage } : {}),
    };
  } catch (error) {
    if (signal?.aborted || config.failClosed) throw error;
    return {
      decisions: heuristicSupersession(priorInstincts, episodeDeltasSummary),
      calls: 0,
      latencyMs: 0,
    };
  }
}

export async function runExtraNotesCarryForwardProbe(
  config: JevScannerConfig,
  priorNotes: readonly ExtraNoteRecord[],
  episodeDeltasSummary: string,
  tailCards: readonly StepCard[],
  signal?: AbortSignal,
): Promise<{ notes: ExtraNoteRecord[]; calls: number; questions: number; latencyMs: number; usage?: JevUsageStats }> {
  if (priorNotes.length === 0) {
    return { notes: [], calls: 0, questions: 0, latencyMs: 0 };
  }
  if (!config.judgeBackend) {
    if (config.failClosed) {
      throw new Error("JevScanner: failClosed is enabled but no JEV judgeBackend is configured");
    }
    return { notes: priorNotes.map((n) => ({ ...n })), calls: 0, questions: 0, latencyMs: 0 };
  }
  const notes = priorNotes.slice(0, config.maxQuestionsPerBatch);
  const boundedCards: JsonValue[] = [];
  let cardBudget = 8_000;
  for (const card of tailCards.slice(-5)) {
    const serialized = boundHeadTail(serializeStepCardForJev(card), 1_200).text;
    const tok = estimateTextTokens(serialized);
    if (boundedCards.length > 0 && cardBudget - tok < 0) break;
    boundedCards.push({ cardId: card.cardId, content: serialized });
    cardBudget -= tok;
  }
  const state: JsonValue = {
    newEpisodeDeltas: boundHeadTail(episodeDeltasSummary, 8_000).text,
    tailCards: boundedCards,
    priorNotes: notes.map((note) => ({
      id: note.id,
      topic: note.topic,
      content: boundHeadTail(note.content, 400).text,
    })),
  };
  const questions: JudgeQuestion[] = notes.map((note) => ({
    id: `note_keep__${note.id}`,
    kind: "verify",
    instruction: `Given the new episode progress, is prior note ${note.id} (${note.topic}: ${boundHeadTail(note.content, 240).text}) still load-bearing and needed for remaining work, or has it been superseded, completed, or fully absorbed?`,
    criteria: {
      true: "The note is still load-bearing for remaining work and is not fully absorbed by the new episode.",
      false: "The note was superseded, completed, or fully absorbed and should be dropped.",
    },
  }));
  try {
    const { answers, latencyMs, usage, model } = await completeWithTimeout(
      config.judgeBackend,
      state,
      questions,
      config.timeoutMs,
      signal,
    );
    const ansById = new Map(answers.map((a) => [a.id, a]));
    const kept = notes.filter((note) => verifyProb(ansById.get(`note_keep__${note.id}`)) >= 0.5);
    return {
      notes: kept.map((n) => ({ ...n })),
      calls: 1,
      questions: questions.length,
      latencyMs,
      ...usageSpread(usage, model),
    };
  } catch (error) {
    if (signal?.aborted || config.failClosed) throw error;
    return { notes: priorNotes.map((n) => ({ ...n })), calls: 0, questions: 0, latencyMs: 0 };
  }
}

export async function runEpisodeClosureVerificationProbe(
  config: JevScannerConfig,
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
  const closing = episodes.filter(
    (ep) => ep.status === "closed" && (episodeBuckets.get(ep.id)?.length ?? 0) > 0,
  );
  if (closing.length === 0) {
    return { decisions: [], calls: 0, questions: 0, latencyMs: 0 };
  }
  if (!config.judgeBackend) {
    if (config.failClosed) {
      throw new Error("JevScanner: failClosed is enabled but no JEV judgeBackend is configured");
    }
    return {
      decisions: closing.map((ep) => ({ id: ep.id, verdict: "verified_complete", confidence: 1 })),
      calls: 0,
      questions: 0,
      latencyMs: 0,
    };
  }

  const CLOSURE_BATCH_TOKEN_BUDGET = 24_000;
  const CLOSURE_CONTENT_CAP_DEFAULT = 900;
  const CLOSURE_CONTENT_CAP_FLOOR = 600;
  const buildEpisodeEntry = (ep: EpisodeRecord, take: number, contentCap: number): JsonValue => {
    const ids = episodeBuckets.get(ep.id) ?? [];
    const cards = ids
      .map((id) => cardsById.get(id))
      .filter((c): c is StepCard => c !== undefined)
      .slice(-take)
      .map((c) => ({
        cardId: c.cardId,
        hasError: c.hasError,
        content: boundHeadTail(serializeStepCardForJev(c), contentCap).text,
      }));
    return { id: ep.id, title: ep.title, summary: boundHeadTail(ep.summary, 600).text, cards };
  };

  const entries = closing.map((ep) => {
    let take = 5;
    let cap = CLOSURE_CONTENT_CAP_DEFAULT;
    let payload = buildEpisodeEntry(ep, take, cap);
    while (
      take > 3 &&
      estimateTextTokens(JSON.stringify({ episodes: [payload] })) > CLOSURE_BATCH_TOKEN_BUDGET
    ) {
      take -= 1;
      payload = buildEpisodeEntry(ep, take, cap);
    }
    if (
      estimateTextTokens(JSON.stringify({ episodes: [payload] })) > CLOSURE_BATCH_TOKEN_BUDGET
    ) {
      cap = CLOSURE_CONTENT_CAP_FLOOR;
      payload = buildEpisodeEntry(ep, take, cap);
    }
    return { ep, payload };
  });

  const batches: Array<Array<{ ep: EpisodeRecord; payload: JsonValue }>> = [];
  let currentBatch: Array<{ ep: EpisodeRecord; payload: JsonValue }> = [];
  for (const item of entries) {
    if (currentBatch.length === 0) {
      currentBatch.push(item);
      continue;
    }
    const nextBatch = [...currentBatch, item];
    const nextTokens = estimateTextTokens(
      JSON.stringify({ episodes: nextBatch.map((b) => b.payload) }),
    );
    if (
      nextBatch.length > config.maxQuestionsPerBatch ||
      nextTokens > CLOSURE_BATCH_TOKEN_BUDGET
    ) {
      batches.push(currentBatch);
      currentBatch = [item];
    } else {
      currentBatch = nextBatch;
    }
  }
  if (currentBatch.length > 0) batches.push(currentBatch);

  const allDecisions: Array<{ id: string; verdict: string; confidence: number }> = [];
  let totalCalls = 0;
  let totalQuestions = 0;
  let totalLatencyMs = 0;
  let aggUsage: JevUsageStats | undefined;

  for (const batch of batches) {
    const state: JsonValue = {
      episodes: batch.map((b) => b.payload),
    };
    const questions: JudgeQuestion[] = batch.map(({ ep }) => ({
      id: `close__${ep.id}`,
      kind: "choose",
      instruction: `Given episode ${ep.id} ("${ep.title}") and its latest cards, is the proposed closure honest?`,
      options: [
        { id: "verified_complete", description: "The episode's deliverable is verified complete." },
        { id: "in_progress_or_failing", description: "Work is still in progress, failing, or unverified." },
        { id: "abandoned_or_superseded", description: "The work was explicitly abandoned or superseded." },
      ],
    }));
    try {
      const { answers, latencyMs, usage, model } = await completeWithTimeout(
        config.judgeBackend,
        state,
        questions,
        config.timeoutMs,
        signal,
      );
      const ansById = new Map(answers.map((a) => [a.id, a]));
      for (const { ep } of batch) {
        const ans = ansById.get(`close__${ep.id}`);
        allDecisions.push({
          id: ep.id,
          verdict: ans?.value ?? "in_progress_or_failing",
          confidence: typeof ans?.confidence === "number" ? ans.confidence : 0,
        });
      }
      totalCalls += 1;
      totalQuestions += questions.length;
      totalLatencyMs += latencyMs;
      if (usage) {
        const batchTotal = usage.totalTokens ?? usage.inputTokens + usage.outputTokens;
        if (!aggUsage) {
          aggUsage = {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: batchTotal,
            reportedCalls: 1,
            ...(model !== undefined && model.length > 0 ? { model } : {}),
          };
        } else {
          aggUsage.inputTokens += usage.inputTokens;
          aggUsage.outputTokens += usage.outputTokens;
          aggUsage.totalTokens += batchTotal;
          aggUsage.reportedCalls += 1;
          if (!aggUsage.model && model !== undefined && model.length > 0) {
            aggUsage.model = model;
          }
        }
      }
    } catch (error) {
      if (signal?.aborted || config.failClosed) throw error;
      for (const { ep } of batch) {
        allDecisions.push({ id: ep.id, verdict: "in_progress_or_failing", confidence: 0 });
      }
    }
  }

  return {
    decisions: allDecisions,
    calls: totalCalls,
    questions: totalQuestions,
    latencyMs: totalLatencyMs,
    ...(aggUsage !== undefined ? { usage: aggUsage } : {}),
  };
}

export async function runInstinctConsolidationProbe(
  config: JevScannerConfig,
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
  let evidenceById: ReadonlyMap<string, string> | undefined;
  let signal: AbortSignal | undefined = signalArg;
  if (evidenceOrSignal !== undefined) {
    if (typeof (evidenceOrSignal as ReadonlyMap<string, string>).get === "function") {
      evidenceById = evidenceOrSignal as ReadonlyMap<string, string>;
    } else if ("aborted" in evidenceOrSignal) {
      signal = evidenceOrSignal as AbortSignal;
    } else {
      const opts = evidenceOrSignal as {
        evidenceById?: ReadonlyMap<string, string>;
        signal?: AbortSignal;
      };
      evidenceById = opts.evidenceById;
      if (opts.signal !== undefined) signal = opts.signal;
    }
  }

  if (!config.judgeBackend) {
    if (config.failClosed) {
      throw new Error("JevScanner: failClosed is enabled but no JEV judgeBackend is configured");
    }
    return { unavailable: true };
  }
  if (candidates.length === 0) {
    return {
      kept: [],
      groups: [],
      premiseProbs: new Map(),
      calls: 0,
      questions: 0,
      latencyMs: 0,
    };
  }

  const stateCandidates = candidates.slice(0, 40);
  const stateCandidateIds = new Set(stateCandidates.map((inst) => inst.id));
  const rawWitness = (inst: InstinctRecord): string | undefined => {
    const txt = evidenceById?.get(inst.id)?.trim();
    return txt && txt.length > 0 ? txt : undefined;
  };

  const protectedId = (inst: InstinctRecord): boolean =>
    inst.scope === "user" || pinnedIds.has(inst.id);
  // Rule J2: never issue a witness-free `learn__` grounding question.
  const learnTargets = candidates.filter(
    (inst) =>
      !protectedId(inst) &&
      stateCandidateIds.has(inst.id) &&
      rawWitness(inst) !== undefined,
  );
  const premiseTargets = candidates.filter((inst) => inst.appliesWhile || inst.recheckWhen);
  const cap = config.maxQuestionsPerBatch;
  const learnAsked = learnTargets.slice(0, cap);
  let room = cap - learnAsked.length;
  const premiseAsked = premiseTargets.slice(0, Math.max(0, room));
  room -= premiseAsked.length;
  const pairPool: Array<{ i: number; j: number; score: number }> = [];
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]!;
      const b = candidates[j]!;
      if (reflexesLookOpposed(a.reflex, b.reflex)) continue;
      const blobA = `${a.trigger} ${a.reflex}`;
      const blobB = `${b.trigger} ${b.reflex}`;
      const jac = coarseTokenJaccard(blobA, blobB);
      const shared = sharesScopeKey(
        `${a.trigger} ${a.appliesWhile ?? ""}`,
        `${b.trigger} ${b.appliesWhile ?? ""}`,
      );
      if (jac >= 0.15 || shared) pairPool.push({ i, j, score: shared ? Math.max(jac, 0.15) : jac });
    }
  }
  pairPool.sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j);
  const pairs = pairPool.slice(0, Math.max(0, room));
  const questions: JudgeQuestion[] = [
    ...learnAsked.map((inst) => ({
      id: `learn__${inst.id}`,
      kind: "verify" as const,
      instruction: `Is instinct ${inst.id} ("When ${inst.trigger} -> ${inst.reflex}") a session-learned operational rule grounded in its attached session evidence, rather than a generic coding platitude or ungrounded filler?`,
      criteria: {
        true: "The rule was learned from this session's evidence and is specific enough to survive compaction.",
        false: "Generic platitude or ungrounded filler with no session-specific lesson.",
      },
    })),
    ...pairs.map((pair) => {
      const a = candidates[pair.i]!;
      const b = candidates[pair.j]!;
      return {
        id: `same__${a.id}__${b.id}`,
        kind: "verify" as const,
        instruction: `Do instincts ${a.id} ("When ${a.trigger} -> ${a.reflex}") and ${b.id} ("When ${b.trigger} -> ${b.reflex}") state the same operational rule? Opposed reflexes (endianness, optimization level, read-only vs mutate, enable vs disable) are NOT the same rule.`,
        criteria: {
          true: "Same situation and a compatible reflex.",
          false: "Different rules, or reflexes that are incompatible or opposed.",
        },
      };
    }),
    ...premiseAsked.map((inst) => ({
      id: `prem__${inst.id}`,
      kind: "verify" as const,
      instruction: `Does the premise of instinct ${inst.id} still match its rule? appliesWhile: ${inst.appliesWhile ?? "(none)"}; recheckWhen: ${inst.recheckWhen ?? "(none)"}; rule: When ${inst.trigger} -> ${inst.reflex}.`,
      criteria: {
        true: "The premise and re-check clause describe the same rule.",
        false: "The premise or re-check clause does not match the rule and should be cleared.",
      },
    })),
  ];

  if (questions.length === 0) {
    return {
      kept: candidates.map((inst) => ({ ...inst })),
      groups: candidates.map((inst) => [inst.id]),
      premiseProbs: new Map(),
      calls: 0,
      questions: 0,
      latencyMs: 0,
    };
  }

  const buildConsolidationState = (evidenceCapTokens: number): JsonValue => ({
    instincts: stateCandidates.map((inst) => {
      const w = rawWitness(inst);
      return {
        id: inst.id,
        scope: inst.scope,
        trigger: inst.trigger,
        reflex: inst.reflex,
        appliesWhile: inst.appliesWhile ?? null,
        recheckWhen: inst.recheckWhen ?? null,
        ...(w !== undefined ? { evidence: boundHeadTail(w, evidenceCapTokens).text } : {}),
      };
    }),
  });
  let state = buildConsolidationState(400);
  if (estimateTextTokens(JSON.stringify(state)) > 24_000) {
    state = buildConsolidationState(200);
  }
  try {
    const { answers, latencyMs, usage, model } = await completeWithTimeout(
      config.judgeBackend,
      state,
      questions,
      config.timeoutMs,
      signal,
    );
    const ansById = new Map(answers.map((a) => [a.id, a]));
    const kept = candidates.filter((inst) => {
      if (protectedId(inst)) return true;
      if (!learnAsked.some((asked) => asked.id === inst.id)) return true;
      return verifyProb(ansById.get(`learn__${inst.id}`)) >= 0.4;
    });
    const keptIds = new Set(kept.map((inst) => inst.id));
    const parent = new Map<string, string>();
    const find = (id: string): string => {
      const p = parent.get(id) ?? id;
      if (p === id) return id;
      const root = find(p);
      parent.set(id, root);
      return root;
    };
    const unite = (a: string, b: string): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };
    for (const inst of kept) parent.set(inst.id, inst.id);
    for (const pair of pairs) {
      const a = candidates[pair.i]!;
      const b = candidates[pair.j]!;
      if (!keptIds.has(a.id) || !keptIds.has(b.id)) continue;
      if (verifyProb(ansById.get(`same__${a.id}__${b.id}`)) >= 0.75) unite(a.id, b.id);
    }
    const components = new Map<string, string[]>();
    for (const inst of kept) {
      const root = find(inst.id);
      const list = components.get(root) ?? [];
      list.push(inst.id);
      components.set(root, list);
    }
    const groups = [...components.values()].map((ids) => [...ids].sort());
    const premiseProbs = new Map<string, number>();
    for (const inst of premiseAsked) {
      if (!keptIds.has(inst.id)) continue;
      premiseProbs.set(inst.id, verifyProb(ansById.get(`prem__${inst.id}`)));
    }
    return {
      kept,
      groups,
      premiseProbs,
      calls: 1,
      questions: questions.length,
      latencyMs,
      ...usageSpread(usage, model),
    };
  } catch (error) {
    if (signal?.aborted || config.failClosed) throw error;
    return {
      kept: candidates.map((inst) => ({ ...inst })),
      groups: candidates.map((inst) => [inst.id]),
      premiseProbs: new Map(),
      calls: 0,
      questions: 0,
      latencyMs: 0,
    };
  }
}

// ---------------------------------------------------------------------------
// Design/18 witness-in-state probes: user-spec conflicts & working-fact belief revision
// ---------------------------------------------------------------------------

/** Drop a non-user candidate that contradicts or tightens a verified user bar at or above this probability. */
const USER_SPEC_CONFLICT_DROP_PROBABILITY = 0.75;
/** Belief-revision labels below this confidence collapse to `independent` (no archive). */
const WORKING_FACT_REVISION_MIN_CONFIDENCE = 0.7;
const WORKING_FACT_REVISION_MAX_PAIRS = 24;
const WORKING_FACT_REVISION_ACTIONS = [
  "supersedes",
  "redundant_duplicate",
  "contradicts",
  "independent",
] as const;

const WORKING_FACT_REVISION_GUIDANCE: Record<WorkingFactRevisionAction, string> = {
  supersedes:
    "Functional update: the newer fact replaces the older fact about the same entity or predicate.",
  redundant_duplicate:
    "Restatement: the newer fact repeats the older fact without a material change.",
  contradicts:
    "Incompatible values: the two facts assign incompatible values to the same entity and cannot both stay active.",
  independent: "Distinct facts: neither updates, restates, nor contradicts the other.",
};

function witnessStateBudget(maxStateTokens: number): number {
  const configured = Number.isFinite(maxStateTokens) ? maxStateTokens : JEV_MAX_STATE_TOKENS;
  return Math.min(Math.max(0, configured), JEV_MAX_STATE_TOKENS);
}

function stateTokenCount(state: JsonValue): number {
  return estimateTextTokens(JSON.stringify(state));
}

function fitJsonState(
  itemCount: number,
  budget: number,
  build: (take: number, textCap: number) => JsonValue,
): { state: JsonValue; take: number } {
  const caps = [400, 200, 120, 60, 32];
  for (const textCap of caps) {
    const state = build(itemCount, textCap);
    if (stateTokenCount(state) <= budget) return { state, take: itemCount };
  }
  let take = itemCount;
  let state = build(take, 32);
  while (take > 1 && stateTokenCount(state) > budget) {
    take -= 1;
    state = build(take, 32);
  }
  return { state, take };
}

function clipWitnessText(text: string, textCap: number): string {
  return boundHeadTail(text, textCap).text;
}

function userConflictQuestionId(id: string): string {
  return `user_conflict__${id}`;
}

function instinctWitness(inst: InstinctRecord, textCap: number, includeScope: boolean): JsonValue {
  const trigger = clipWitnessText(inst.trigger, textCap);
  const reflex = clipWitnessText(inst.reflex, textCap);
  const why = clipWitnessText(inst.why, textCap);
  const anchorSeq = inst.anchorSeq ?? null;
  if (!includeScope) {
    return { id: inst.id, trigger, reflex, why, anchorSeq };
  }
  return { id: inst.id, scope: inst.scope, trigger, reflex, why, anchorSeq };
}

function buildUserConflictState(
  verified: readonly InstinctRecord[],
  candidates: readonly InstinctRecord[],
  textCap: number,
): JsonValue {
  return {
    verifiedUserSpecs: verified.map((inst) => instinctWitness(inst, textCap, false)),
    candidates: candidates.map((inst) => instinctWitness(inst, textCap, true)),
  };
}

function keepAllUserSpecCandidates(candidates: readonly InstinctRecord[]): UserSpecConflictResult {
  return {
    kept: candidates.map((inst) => ({ ...inst })),
    droppedIds: [],
    decisions: [],
    calls: 0,
    questions: 0,
    latencyMs: 0,
  };
}

function rankWorkingFactPairs(
  pairs: readonly WorkingFactCandidatePair[],
): WorkingFactCandidatePair[] {
  return pairs
    .map((pair, index) => ({ pair, index }))
    .sort((a, b) => {
      const aScore = a.pair.overlapScore ?? a.pair.score ?? Number.NEGATIVE_INFINITY;
      const bScore = b.pair.overlapScore ?? b.pair.score ?? Number.NEGATIVE_INFINITY;
      const score = bScore - aScore;
      if (Number.isFinite(score) && score !== 0) return score;
      return a.index - b.index;
    })
    .map((row) => row.pair);
}

function participatingWorkingFacts(
  facts: readonly WorkingFactRecord[],
  pairs: readonly WorkingFactCandidatePair[],
): WorkingFactRecord[] {
  const byId = new Map<string, WorkingFactRecord>();
  for (const fact of facts) {
    if (!byId.has(fact.id)) byId.set(fact.id, fact);
  }
  const seen = new Set<string>();
  const out: WorkingFactRecord[] = [];
  for (const pair of pairs) {
    for (const id of [pair.olderId, pair.newerId]) {
      if (seen.has(id)) continue;
      seen.add(id);
      const fact = byId.get(id);
      if (fact !== undefined) out.push(fact);
    }
  }
  return out;
}

function factWitness(fact: WorkingFactRecord, textCap: number): JsonValue {
  return {
    id: fact.id,
    subject: clipWitnessText(fact.subject, textCap),
    kind: fact.kind,
    claim: clipWitnessText(fact.claim, textCap),
    epistemicStatus: fact.epistemicStatus,
    sourceSeq: fact.sourceSeq,
    location: fact.location !== undefined ? clipWitnessText(fact.location, textCap) : null,
  };
}

function pairWitness(pair: WorkingFactCandidatePair): JsonValue {
  const row: { [key: string]: JsonValue } = {
    olderId: pair.olderId,
    newerId: pair.newerId,
  };
  const overlapScore = pair.overlapScore ?? pair.score;
  if (overlapScore !== undefined && Number.isFinite(overlapScore)) {
    row["overlapScore"] = overlapScore;
  }
  const sharedTokens = pair.sharedTokens ?? pair.sharedFeatures;
  if (sharedTokens !== undefined && sharedTokens.length > 0) {
    row["sharedTokens"] = sharedTokens.slice(0, 12).map((token) => clipWitnessText(token, 16));
  }
  return row;
}

function buildWorkingFactRevisionState(
  facts: readonly WorkingFactRecord[],
  pairs: readonly WorkingFactCandidatePair[],
  textCap: number,
): JsonValue {
  return {
    facts: participatingWorkingFacts(facts, pairs).map((fact) => factWitness(fact, textCap)),
    pairs: pairs.map((pair) => pairWitness(pair)),
  };
}

function workingFactRevisionQuestionId(pair: WorkingFactCandidatePair, index: number): string {
  return `wf_rev__${index}__${pair.olderId}__${pair.newerId}`;
}

function resolveRevisionAction(
  value: string | undefined,
  confidence: number,
): WorkingFactRevisionAction {
  if (!(confidence >= WORKING_FACT_REVISION_MIN_CONFIDENCE)) return "independent";
  switch (value) {
    case "supersedes":
    case "redundant_duplicate":
    case "contradicts":
    case "independent":
      return value;
    default:
      return "independent";
  }
}

function independentBeliefResult(
  pairs: readonly WorkingFactCandidatePair[],
): WorkingFactBeliefRevisionResult {
  return {
    decisions: pairs.map((pair) => ({
      olderId: pair.olderId,
      newerId: pair.newerId,
      action: "independent",
      confidence: 0,
    })),
    calls: 0,
    questions: 0,
    latencyMs: 0,
    pairsConsidered: pairs.length,
  };
}

/**
 * One batched `verify`: does each non-user candidate contradict, override, or tighten an
 * explicit acceptance criterion or numeric threshold already stated by a verified user
 * instinct? Empty either side performs no JEV call. Candidates at probability >= 0.75
 * are dropped; the rest are kept. Inputs are not mutated.
 */
export async function runUserSpecConflictsProbe(
  config: JevScannerConfig,
  verifiedUserInstincts: readonly InstinctRecord[],
  nonUserCandidates: readonly InstinctRecord[],
  signal?: AbortSignal,
): Promise<UserSpecConflictResult> {
  if (verifiedUserInstincts.length === 0 || nonUserCandidates.length === 0) {
    return keepAllUserSpecCandidates(nonUserCandidates);
  }
  if (!config.judgeBackend) {
    if (config.failClosed) {
      throw new Error("JevScanner: failClosed is enabled but no JEV judgeBackend is configured");
    }
    return { unavailable: true, reason: "No JEV judgeBackend configured" };
  }
  if (config.judgeBackend.capabilities.calibrated !== true) {
    return { unavailable: true, reason: "JEV judgeBackend is not calibrated" };
  }

  const asked = nonUserCandidates.slice(0, config.maxQuestionsPerBatch);
  const budget = witnessStateBudget(config.maxStateTokens);
  const fitted = fitJsonState(asked.length, budget, (take, textCap) =>
    buildUserConflictState(verifiedUserInstincts, asked.slice(0, take), textCap),
  );
  if (estimateTextTokens(JSON.stringify(fitted.state)) > budget || fitted.take === 0) {
    return keepAllUserSpecCandidates(nonUserCandidates);
  }
  const judgedInputs = asked.slice(0, fitted.take);
  const questions: JudgeQuestion[] = judgedInputs.map((inst) => ({
    id: userConflictQuestionId(inst.id),
    kind: "verify",
    instruction: `Does candidate ${inst.id} (scope ${inst.scope}; When ${boundHeadTail(inst.trigger, 120).text} -> ${boundHeadTail(inst.reflex, 120).text}) contradict, override, or tighten an explicit acceptance criterion or numeric threshold already stated in verifiedUserSpecs? Demanding byte-for-byte equality when a verified user spec requires a threshold such as normalized L2 >= 0.99 is a conflict. An orthogonal rule that does not change a user acceptance bar is not a conflict.`,
    criteria: {
      true: "The candidate contradicts, overrides, or tightens an explicit user acceptance criterion or numeric threshold in verifiedUserSpecs.",
      false: "The candidate does not contradict, override, or tighten any explicit user acceptance criterion or numeric threshold.",
    },
  }));

  try {
    const { answers, latencyMs, usage, model } = await completeWithTimeout(
      config.judgeBackend,
      fitted.state,
      questions,
      config.timeoutMs,
      signal,
    );
    const ansById = new Map(answers.map((answer) => [answer.id, answer]));
    const decisions: UserSpecConflictDecision[] = judgedInputs.map((inst) => {
      const probability = verifyProb(ansById.get(userConflictQuestionId(inst.id)));
      return {
        id: inst.id,
        probability,
        dropped: probability >= USER_SPEC_CONFLICT_DROP_PROBABILITY,
      };
    });
    const droppedIds = decisions
      .filter((decision) => decision.dropped)
      .map((decision) => decision.id);
    const droppedSet = new Set(droppedIds);
    return {
      kept: nonUserCandidates
        .filter((inst) => !droppedSet.has(inst.id))
        .map((inst) => ({ ...inst })),
      droppedIds,
      decisions,
      calls: 1,
      questions: questions.length,
      latencyMs,
      ...usageSpread(usage, model),
    };
  } catch (error) {
    if (signal?.aborted || config.failClosed) throw error;
    return keepAllUserSpecCandidates(nonUserCandidates);
  }
}

/**
 * One batched `choose` over blocked working-fact pairs (top 24 by overlap). The witness
 * state carries only facts that participate in the sent pairs, and only the fields
 * `id`, `subject`, `kind`, `claim`, `epistemicStatus`, `sourceSeq`, `location`.
 * Confidence below 0.70, or an unrecognized label, becomes `independent`.
 */
export async function runWorkingFactBeliefRevisionProbe(
  config: JevScannerConfig,
  facts: readonly WorkingFactRecord[],
  pairs: readonly WorkingFactCandidatePair[],
  signal?: AbortSignal,
): Promise<WorkingFactBeliefRevisionResult> {
  if (pairs.length === 0) {
    return independentBeliefResult([]);
  }
  const capped = rankWorkingFactPairs(pairs).slice(0, WORKING_FACT_REVISION_MAX_PAIRS);
  if (!config.judgeBackend) {
    if (config.failClosed) {
      throw new Error("JevScanner: failClosed is enabled but no JEV judgeBackend is configured");
    }
    return independentBeliefResult(capped);
  }
  if (config.judgeBackend.capabilities.calibrated !== true) {
    return independentBeliefResult(capped);
  }

  const budget = witnessStateBudget(config.maxStateTokens);
  const fitted = fitJsonState(capped.length, budget, (take, textCap) =>
    buildWorkingFactRevisionState(facts, capped.slice(0, take), textCap),
  );
  if (estimateTextTokens(JSON.stringify(fitted.state)) > budget || fitted.take === 0) {
    return independentBeliefResult(capped);
  }
  const chosen = capped.slice(0, fitted.take);
  const options = WORKING_FACT_REVISION_ACTIONS.map((id) => ({
    id,
    description: WORKING_FACT_REVISION_GUIDANCE[id],
  }));
  const questions: JudgeQuestion[] = chosen.map((pair, index) => ({
    id: workingFactRevisionQuestionId(pair, index),
    kind: "choose",
    instruction: [
      `How does newer working fact ${pair.newerId} relate to older working fact ${pair.olderId}?`,
      "Choose supersedes for a functional update of the same entity or predicate (the newer value replaces the older).",
      "Choose redundant_duplicate when the newer fact only restates the older fact.",
      "Choose contradicts when the two facts give incompatible values for the same entity.",
      "Choose independent when the facts are distinct and none of the other three relations hold.",
    ].join(" "),
    options,
  }));

  try {
    const { answers, latencyMs, usage, model } = await completeWithTimeout(
      config.judgeBackend,
      fitted.state,
      questions,
      config.timeoutMs,
      signal,
    );
    const ansById = new Map(answers.map((answer) => [answer.id, answer]));
    const decisions: WorkingFactRevisionDecision[] = chosen.map((pair, index) => {
      const answer = ansById.get(workingFactRevisionQuestionId(pair, index));
      const raw =
        typeof answer?.confidence === "number" && Number.isFinite(answer.confidence)
          ? answer.confidence
          : 0;
      return {
        olderId: pair.olderId,
        newerId: pair.newerId,
        action: resolveRevisionAction(answer?.value, raw),
        confidence: Math.max(0, Math.min(1, raw)),
      };
    });
    return {
      decisions,
      calls: 1,
      questions: questions.length,
      latencyMs,
      pairsConsidered: chosen.length,
      ...usageSpread(usage, model),
    };
  } catch (error) {
    if (signal?.aborted || config.failClosed) throw error;
    return independentBeliefResult(chosen);
  }
}

const CLUSTER_DEFEAT_REASON_LABELS: Record<string, string> = {
  post_edit_update: "post-edit update",
  newer_verification: "newer verification",
  higher_authority: "higher epistemic authority",
  superseded: "superseded by newer claim",
};

const CLUSTER_EPISTEMIC_PRIORITY: Record<WorkingFactRecord["epistemicStatus"], number> = {
  verified: 5,
  measured: 4,
  derived: 3,
  falsified: 2,
  hypothesis: 1,
};

function sortClusterMembersChronologically(
  members: readonly WorkingFactClusterMember[],
): WorkingFactClusterMember[] {
  return [...members].sort((a, b) => {
    const aSeq = Math.max(a.fact.sourceSeq, a.fact.lastConfirmedSeq ?? 0);
    const bSeq = Math.max(b.fact.sourceSeq, b.fact.lastConfirmedSeq ?? 0);
    return aSeq - bSeq || a.fact.sourceSeq - b.fact.sourceSeq || a.fact.id.localeCompare(b.fact.id);
  });
}

function clusterMemberWitness(member: WorkingFactClusterMember, textCap: number): JsonValue {
  const { fact } = member;
  return {
    id: fact.id,
    subject: clipWitnessText(fact.subject, textCap),
    kind: fact.kind,
    claim: clipWitnessText(fact.claim, textCap),
    epistemicStatus: fact.epistemicStatus,
    sourceSeq: fact.sourceSeq,
    ...(typeof fact.lastConfirmedSeq === "number"
      ? { lastConfirmedSeq: fact.lastConfirmedSeq }
      : {}),
    location: fact.location !== undefined ? clipWitnessText(fact.location, textCap) : null,
    editStale: member.editStale,
    ...(member.staleWitnessSeq !== undefined ? { staleWitnessSeq: member.staleWitnessSeq } : {}),
  };
}

function buildClusterRevisionState(
  clusterId: string,
  members: readonly WorkingFactClusterMember[],
  textCap: number,
): JsonValue {
  return {
    clusterId,
    facts: members.map((member) => clusterMemberWitness(member, textCap)),
  };
}

function orthogonalClusterResult(clusterId: string, clustersConsidered: number): WorkingFactClusterRevisionResult {
  return {
    decisions: [
      {
        clusterId,
        outcome: "orthogonal_siblings",
        confidence: 0,
      },
    ],
    calls: 0,
    questions: 0,
    latencyMs: 0,
    clustersConsidered,
  };
}

function pickFallbackClusterWinner(members: readonly WorkingFactClusterMember[]): WorkingFactClusterMember {
  return [...members].sort((a, b) => {
    const staleDiff = Number(a.editStale) - Number(b.editStale);
    if (staleDiff !== 0) return staleDiff;
    const epDiff =
      (CLUSTER_EPISTEMIC_PRIORITY[b.fact.epistemicStatus] ?? 1) -
      (CLUSTER_EPISTEMIC_PRIORITY[a.fact.epistemicStatus] ?? 1);
    if (epDiff !== 0) return epDiff;
    const aSeq = Math.max(a.fact.sourceSeq, a.fact.lastConfirmedSeq ?? 0);
    const bSeq = Math.max(b.fact.sourceSeq, b.fact.lastConfirmedSeq ?? 0);
    return bSeq - aSeq || a.fact.id.localeCompare(b.fact.id);
  })[0]!;
}

function parseClusterRevisionDecision(
  clusterId: string,
  members: readonly WorkingFactClusterMember[],
  rawValue: string | undefined,
  rawConfidence: number,
): WorkingFactClusterDecision {
  const confidence = Math.max(0, Math.min(1, rawConfidence));
  if (!(confidence >= WORKING_FACT_REVISION_MIN_CONFIDENCE)) {
    return { clusterId, outcome: "orthogonal_siblings", confidence };
  }
  if (rawValue === "unresolved_conflict") {
    return { clusterId, outcome: "unresolved_conflict", confidence };
  }
  if (rawValue === "orthogonal_siblings" || !rawValue) {
    return { clusterId, outcome: "orthogonal_siblings", confidence };
  }
  if (rawValue === "single_winner") {
    const winner = pickFallbackClusterWinner(members);
    return {
      clusterId,
      outcome: "single_winner",
      winnerId: winner.fact.id,
      defeatReason: members.some((m) => m.editStale)
        ? "post-edit update"
        : "higher epistemic priority",
      confidence,
    };
  }
  for (const member of members) {
    const exactPrefix = `single_winner__${member.fact.id}`;
    if (rawValue === exactPrefix || rawValue.startsWith(`${exactPrefix}__`)) {
      const reasonTag =
        rawValue.length > exactPrefix.length + 2
          ? rawValue.slice(exactPrefix.length + 2)
          : "superseded";
      return {
        clusterId,
        outcome: "single_winner",
        winnerId: member.fact.id,
        defeatReason: CLUSTER_DEFEAT_REASON_LABELS[reasonTag] ?? reasonTag.replace(/_/g, " "),
        confidence,
      };
    }
  }
  return { clusterId, outcome: "orthogonal_siblings", confidence };
}

/**
 * Single listwise JEV adjudication call per connected Working-Fact cluster (`design/25`).
 * Sends cluster members sorted chronologically by `seq` alongside `epistemicStatus` and
 * `editStale` witness flags, returning `single_winner` (with causal defeat reason),
 * `unresolved_conflict`, or `orthogonal_siblings`.
 */
export async function runWorkingFactClusterRevisionProbe(
  config: JevScannerConfig,
  cluster: WorkingFactCluster,
  signal?: AbortSignal,
): Promise<WorkingFactClusterRevisionResult> {
  if (cluster.members.length < 2) {
    return {
      decisions: [],
      calls: 0,
      questions: 0,
      latencyMs: 0,
      clustersConsidered: 0,
    };
  }
  if (!config.judgeBackend) {
    if (config.failClosed) {
      throw new Error("JevScanner: failClosed is enabled but no JEV judgeBackend is configured");
    }
    return orthogonalClusterResult(cluster.clusterId, 1);
  }
  if (config.judgeBackend.capabilities.calibrated !== true) {
    return orthogonalClusterResult(cluster.clusterId, 1);
  }

  const sortedMembers = sortClusterMembersChronologically(cluster.members);
  const budget = witnessStateBudget(config.maxStateTokens);
  const fitted = fitJsonState(sortedMembers.length, budget, (take, textCap) =>
    buildClusterRevisionState(cluster.clusterId, sortedMembers.slice(0, take), textCap),
  );
  if (estimateTextTokens(JSON.stringify(fitted.state)) > budget || fitted.take < 2) {
    return orthogonalClusterResult(cluster.clusterId, 1);
  }
  const chosenMembers = sortedMembers.slice(0, fitted.take);
  const maxOptions = config.judgeBackend.capabilities.maxOptions ?? 255;
  const detailedReasons = chosenMembers.length * 3 + 2 <= maxOptions;
  const options = [
    ...chosenMembers.flatMap((member) => {
      const id = member.fact.id;
      if (!detailedReasons) {
        return [
          {
            id: `single_winner__${id}__superseded`,
            description: `${id} wins and supersedes the other cluster claim(s).`,
          },
        ];
      }
      return [
        {
          id: `single_winner__${id}__post_edit_update`,
          description: `${id} wins as a post-edit update/measurement replacing older stale claim(s).`,
        },
        {
          id: `single_winner__${id}__newer_verification`,
          description: `${id} wins as a newer verified/measured observation superseding prior claim(s).`,
        },
        {
          id: `single_winner__${id}__higher_authority`,
          description: `${id} wins on higher epistemic authority (verified/measured over unverified hypothesis/derived).`,
        },
      ];
    }),
    {
      id: "unresolved_conflict",
      description:
        "Mutually incompatible claims with no deciding evidence — retain competing claims marked CONFLICT.",
    },
    {
      id: "orthogonal_siblings",
      description: "Distinct non-conflicting facts — retain all members.",
    },
  ];
  const memberSummary = chosenMembers
    .map(
      (m) =>
        `${m.fact.id} [${m.fact.epistemicStatus}; seq=${m.fact.sourceSeq}${m.editStale ? `; editStale@seq=${m.staleWitnessSeq ?? "?"}` : ""}]`,
    )
    .join(" -> ");
  const questions: JudgeQuestion[] = [
    {
      id: `wf_cluster__${cluster.clusterId}`,
      kind: "choose",
      instruction: [
        `Adjudicate connected Working-Fact cluster ${cluster.clusterId} ordered chronologically: ${memberSummary}.`,
        "Return single_winner (selecting the surviving fact ID and causal defeat reason) when one claim supersedes/updates the rest.",
        "An unverified hypothesis cannot defeat an unedited verified/measured claim unless editStale is true.",
        "Return unresolved_conflict when competing claims are mutually incompatible with no deciding evidence.",
        "Return orthogonal_siblings when the facts describe distinct aspects that should all stay active.",
      ].join(" "),
      options,
    },
  ];

  try {
    const { answers, latencyMs, usage, model } = await completeWithTimeout(
      config.judgeBackend,
      fitted.state,
      questions,
      config.timeoutMs,
      signal,
    );
    const answer = answers.find((a) => a.id === `wf_cluster__${cluster.clusterId}`) ?? answers[0];
    const rawConf =
      typeof answer?.confidence === "number" && Number.isFinite(answer.confidence)
        ? answer.confidence
        : 0;
    const decision = parseClusterRevisionDecision(
      cluster.clusterId,
      chosenMembers,
      answer?.value,
      rawConf,
    );
    return {
      decisions: [decision],
      calls: 1,
      questions: 1,
      latencyMs,
      clustersConsidered: 1,
      ...usageSpread(usage, model),
    };
  } catch (error) {
    if (signal?.aborted || config.failClosed) throw error;
    return orthogonalClusterResult(cluster.clusterId, 1);
  }
}
