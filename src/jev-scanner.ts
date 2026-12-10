/**
 * Two-stage batched JEV Pass 1 classifier and instinct supersession evaluator.
 *
 * Enforces `deepclause-sdk` JEV hard limits (`maxQuestions: 128`, `stateTokenBudget: 32_000`,
 * `timeoutMs: 30_000`), 2-card overlapping windows with explicit `cardId` addressing,
 * Stage 1A -> Stage 1B routing with `noise` omitted from `choose` menus,
 * instinct/hard-constraint override precedence, verbatim pin caps (`<= 300` / `<= 2,000` tok),
 * passive notification banner exclusion from hard-constraint pins, choose margin/entropy
 * instrumentation, and deterministic heuristic fallback on timeout/429/error.
 */
import type {
  JudgeAnswer,
  JudgeBackend,
  JudgeQuestion,
  JudgeUsage,
  JsonValue,
} from "deepclause-sdk";

import { serializeStepCardForJev } from "./projector.js";
import { boundHeadTail, estimateTextTokens, trimAtBoundary } from "./tokens.js";
import type { CategorySectionFlags } from "./category-budget.js";
import {
  buildCategoryPredicateQuestion,
  enabledCategoryPredicates,
  readCategoryPredicateAnswer,
  type CategoryPredicateDefinition,
} from "./category-predicates.js";
import { registerCategoryPredicates } from "./category-detection.js";
import type {
  BorderlineCard,
  EpisodeDefinition,
  EpisodeRecord,
  ExtraNoteRecord,
  InstinctPredicates,
  InstinctRecord,
  JevProbeFlags,
  JevScanStats,
  JevUsageStats,
  KeepValueLevel,
  Pass0Ontology,
  Pass1ScanResult,
  PinnedConstraint,
  Stage1AScore,
  Stage1BClassification,
  StepCard,
  SupersessionDecision,
  SupersessionVerdict,
} from "./types.js";

declare module "./types.js" {
  interface JevScanStats {
    /** Count of Stage 1A low/noise cards protected by `technicalAnchor` payload detection (design/16 P1-1). */
    stage1ATechOverrides?: number;
  }
}

export const JEV_HARD_MAX_QUESTIONS = 128;
export const JEV_HARD_STATE_TOKEN_BUDGET = 32_000;
export const JEV_SAFE_STATE_TOKEN_BUDGET = 26_000;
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

async function runWithConcurrency<T, R>(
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

function verifyProb(answer: JudgeAnswer | undefined): number {
  if (!answer) return 0;
  if (typeof answer.probability === "number" && Number.isFinite(answer.probability)) {
    return Math.max(0, Math.min(1, answer.probability));
  }
  if (answer.value === "yes") return 0.75;
  return 0.1;
}

/**
 * Compute top-1 minus top-2 probability margin (`p1 - p2`) and normalized Shannon entropy
 * (`H / ln(K)`) for Stage 1B `choose(episode_id)` calibration telemetry.
 */
export function computeChooseDistributionMetrics(
  distribution: readonly number[] | undefined,
  optionCount: number,
  fallbackConfidence: number,
): { margin: number; normalizedEntropy: number } {
  const k = Math.max(1, optionCount);
  if (k === 1) {
    return { margin: 1, normalizedEntropy: 0 };
  }

  let probs: number[];
  if (distribution && distribution.length >= 2) {
    const sum = distribution.reduce((s, v) => s + Math.max(0, v), 0);
    probs =
      sum > 0
        ? distribution.map((v) => Math.max(0, v) / sum)
        : Array.from({ length: k }, () => 1 / k);
  } else {
    const top1 = Math.max(1 / k, Math.min(1, fallbackConfidence));
    const rem = Math.max(0, 1 - top1) / (k - 1);
    probs = [top1, ...Array.from({ length: k - 1 }, () => rem)];
  }

  const sorted = [...probs].sort((a, b) => b - a);
  const top1 = sorted[0] ?? 0;
  const top2 = sorted[1] ?? 0;
  const margin = Math.max(0, Math.min(1, top1 - top2));

  let entropy = 0;
  for (const p of probs) {
    if (p > 1e-12) {
      entropy -= p * Math.log(p);
    }
  }
  const maxEntropy = Math.log(probs.length);
  const normalizedEntropy =
    maxEntropy > 0 ? Math.max(0, Math.min(1, entropy / maxEntropy)) : 0;

  return { margin, normalizedEntropy };
}

/**
 * Detect automated passive notification / unread-inbox alert envelopes that merely preview
 * an unread item or housekeeping reminder rather than stating an actual rule or constraint.
 */
export function isPassiveNotificationBanner(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (/^\[[^\]]*\binbox\s+notice\b/i.test(trimmed)) return true;
  if (/\binbox\s+update:\s*\d+\s+message/i.test(trimmed) && /\b(?:read|dismiss):/i.test(trimmed)) {
    return true;
  }
  if (/^\[(?:notification|reminder|alert|heartbeat)\b/i.test(trimmed) && trimmed.length < 400) {
    return true;
  }
  return false;
}

const HARD_CONSTRAINT_LINE_RE =
  /\b(never|must not|do not|don't|only when|explicit approval|question card|approval|approve|forbidden|read-only|mode=ro|private message|do not leak|never print|secret|token|credential|force-push|amend|landing target|no live|stays untouched|untouched|strictly isolated|do not touch|do not push|do not merge|do not install|do not restart|never commit|never run|no message text)\b/i;

const NOISY_TRACEBACK_LINE_RE =
  /^(?:Traceback \(most recent call last\)|File "|at \S+ \(|Error: code run failed|ToolCallError:|AssertionError:|import |from \S+ import |const \w+\s*=|let \w+\s*=|function \w+\(|\|.*\||The following workspace instructions may be relevant|More specific instructions take precedence|They do not override system)/i;

function extractConstraintExcerpt(rawText: string, maxChars: number): string | undefined {
  const cleaned = rawText
    .replace(/<\/?system-reminder>/gi, "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!cleaned || isPassiveNotificationBanner(cleaned)) return undefined;

  const rawLines = cleaned.split("\n");
  const matched: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of rawLines) {
    const line = rawLine.trim().replace(/^[-*•]\s+/, "");
    if (line.length < 20) continue;
    if (isPassiveNotificationBanner(line) || NOISY_TRACEBACK_LINE_RE.test(line)) continue;
    if (!HARD_CONSTRAINT_LINE_RE.test(line)) continue;
    // Skip lines that look like minified code dumps rather than natural-language rules
    if (/^\{".*":/.test(line) && !line.includes(" ")) continue;

    if (line.length > 220) {
      const sentences = line.split(/(?<=[.!?])\s+/);
      for (const s of sentences) {
        const st = s.trim();
        if (st.length >= 20 && HARD_CONSTRAINT_LINE_RE.test(st)) {
          const key = st.toLowerCase().slice(0, 80);
          if (!seen.has(key)) {
            seen.add(key);
            matched.push(trimAtBoundary(st, 200));
          }
        }
      }
    } else {
      const key = line.toLowerCase().slice(0, 80);
      if (!seen.has(key)) {
        seen.add(key);
        matched.push(line);
      }
    }
    if (matched.length >= 2 || matched.join(" ; ").length >= Math.min(maxChars, 360)) break;
  }

  if (matched.length === 0) return undefined;
  return trimAtBoundary(matched.join(" ; "), Math.min(maxChars, 380));
}

/**
 * Extract verbatim hard-constraint text from a JEV-flagged card across direct user/reviewer
 * excerpts, assistant confirmations, AND Code-Mode PTC/tool payloads (e.g. reading a task
 * card, DM, or workspace instructions, or recording an approval/privacy gate).
 * Strictly rejects passive inbox/reminder notification banners and routine tracebacks.
 */
export function extractPinText(
  card: StepCard,
  maxPinTokens = 240,
): { text: string; seq: number; excerpted?: boolean } | undefined {
  const maxChars = Math.max(160, maxPinTokens * 4);
  const parts: string[] = [];
  let seq = card.seqRange.start;
  let hasSubstantiveUserConstraint = false;
  let excerpted = false;

  for (const u of card.userExcerpts) {
    const body = u.fullText.trim();
    if (body.length === 0) continue;
    if (isPassiveNotificationBanner(body)) continue;
    if (
      u.sourceKind === "user" ||
      u.sourceKind === "agent-message" ||
      u.sourceKind === "agent-instructions"
    ) {
      const cleaned = body.replace(/<\/?system-reminder>/gi, "").trim();
      if (cleaned.length <= maxChars || u.sourceKind === "user") {
        // Keep direct user directives verbatim so `buildPinnedConstraints` applies `boundHeadTail`
        // with an explicit `truncated: true` flag and `see seq <N>` pointer when over cap.
        seq = u.seq;
        hasSubstantiveUserConstraint = true;
        parts.push(`[${u.sourceKind} seq ${u.seq}] ${cleaned}`);
      } else {
        const excerpt = extractConstraintExcerpt(cleaned, maxChars);
        if (excerpt) {
          seq = u.seq;
          hasSubstantiveUserConstraint = true;
          excerpted = true;
          parts.push(`[${u.sourceKind} seq ${u.seq}] ${excerpt}`);
        }
      }
    }
  }

  // Include assistant confirmation context when we have a real non-banner user/reviewer excerpt
  // OR when the assistant explicitly records an owner/reviewer directive or approval gate.
  if (card.assistantText.trim().length > 0) {
    if (hasSubstantiveUserConstraint || HARD_CONSTRAINT_LINE_RE.test(card.assistantText)) {
      if (card.assistantText.length <= maxChars) {
        parts.push(`[assistant] ${card.assistantText.trim()}`);
      } else {
        const asstExcerpt = extractConstraintExcerpt(card.assistantText, maxChars);
        if (asstExcerpt) {
          excerpted = true;
          parts.push(`[assistant] ${asstExcerpt}`);
        } else {
          parts.push(`[assistant] ${card.assistantText.trim()}`);
        }
      }
    }
  }

  // Code-Mode / PTC fallback: in tool-driven sessions, owner directives, task constraints,
  // and approval/privacy gates frequently arrive via tool/PTC reads or are recorded in
  // handoff/subagent/gate-ledger PTC arguments.
  if (parts.length === 0) {
    for (const p of card.ptcDispatches) {
      const argExcerpt = p.rawArguments
        ? extractConstraintExcerpt(p.rawArguments, maxChars)
        : undefined;
      const outExcerpt = p.fullOutput
        ? extractConstraintExcerpt(p.fullOutput, maxChars)
        : undefined;
      const picked =
        argExcerpt && outExcerpt
          ? trimAtBoundary(`${argExcerpt} ; ${outExcerpt}`, maxChars)
          : (argExcerpt ?? outExcerpt);
      if (picked) {
        seq = p.seq;
        excerpted = true;
        parts.push(`[ptc:${p.name} seq ${p.seq}] ${picked}`);
        break;
      }
    }
  }

  if (parts.length === 0) {
    for (const o of card.toolOutputs) {
      if (o.isError && NOISY_TRACEBACK_LINE_RE.test(o.fullText.trim())) continue;
      const outExcerpt = extractConstraintExcerpt(o.fullText, maxChars);
      if (outExcerpt) {
        seq = o.seq;
        excerpted = true;
        parts.push(`[tool:${o.toolName ?? "out"} seq ${o.seq}] ${outExcerpt}`);
        break;
      }
    }
  }

  if (parts.length === 0) {
    return undefined;
  }
  return { text: parts.join(" | "), seq, ...(excerpted ? { excerpted: true } : {}) };
}

function pinTextSimilarity(a: string, b: string): number {
  const tok = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9_/.:-]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 4),
    );
  const sa = tok(a);
  const sb = tok(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) {
    if (sb.has(w)) inter++;
  }
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function buildPinnedConstraints(
  cardsById: ReadonlyMap<string, StepCard>,
  candidates: Array<{ cardId: string; probability: number }>,
  maxPinTokens: number,
  maxTotalPinTokens: number,
): {
  pins: PinnedConstraint[];
  truncations: { perPin: number; totalCap: number };
} {
  // Rule J1 (design/16): preserve deterministic chronological `seq` order rather than sorting
  // by raw cross-window `max(s1a, s1b)` probability (`probability` remains diagnostic metadata).
  const sorted = [...candidates].sort((a, b) => {
    const seqA = cardsById.get(a.cardId)?.seqRange.start ?? 0;
    const seqB = cardsById.get(b.cardId)?.seqRange.start ?? 0;
    return seqA - seqB || a.cardId.localeCompare(b.cardId);
  });
  const pins: PinnedConstraint[] = [];
  let totalTokens = 0;
  let perPinTruncations = 0;
  let totalCapTruncations = 0;

  for (const cand of sorted) {
    const card = cardsById.get(cand.cardId);
    if (!card) continue;
    const raw = extractPinText(card, maxPinTokens);
    if (!raw) continue;

    // Deduplicate near-identical verbatim constraints (e.g. re-reading or re-editing the same rule block).
    if (pins.some((existing) => pinTextSimilarity(existing.text, raw.text) >= 0.65)) {
      continue;
    }

    const remainingBudget = maxTotalPinTokens - totalTokens;
    if (remainingBudget < 24) {
      totalCapTruncations++;
      continue;
    }

    const perPinBudget = Math.min(maxPinTokens, remainingBudget);
    const rawTokens = estimateTextTokens(raw.text);
    const bounded = boundHeadTail(raw.text, perPinBudget, raw.seq);
    if (bounded.truncated) {
      if (rawTokens > maxPinTokens) perPinTruncations++;
      if (maxPinTokens > remainingBudget) totalCapTruncations++;
    }
    if (totalTokens + bounded.tokenCount > maxTotalPinTokens) {
      totalCapTruncations++;
      continue;
    }

    pins.push({
      id: `PIN-${String(pins.length + 1).padStart(2, "0")}`,
      cardId: card.cardId,
      seq: raw.seq,
      probability: cand.probability,
      text: bounded.text,
      tokenCount: bounded.tokenCount,
      truncated: bounded.truncated,
    });
    totalTokens += bounded.tokenCount;
  }

  return {
    pins,
    truncations: {
      perPin: perPinTruncations,
      totalCap: totalCapTruncations,
    },
  };
}

/**
 * Filter Pass 0 episodes to ensure `noise` is NEVER present as a Stage 1B `choose` option.
 */
export function sanitizeEpisodeMenu(
  episodes: readonly EpisodeDefinition[],
): EpisodeDefinition[] {
  const filtered = episodes.filter(
    (ep) => ep.id.trim().toLowerCase() !== "noise" && ep.title.trim().toLowerCase() !== "noise",
  );
  if (filtered.length > 0) return filtered.slice(0, 8);
  return [
    {
      id: "ep-general",
      title: "General Session Work",
      inclusionCriteria: "All substantive session work, decisions, tool runs, and artifacts.",
      status: "open",
    },
  ];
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

function accumulateJevUsage(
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
async function completeWithTimeout(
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

// ---------------------------------------------------------------------------
// Deterministic Heuristic Fallback (100% session- and repo-agnostic)
// ---------------------------------------------------------------------------

const NOISE_PATTERNS = [
  /inbox\s+notice/i,
  /inbox\s+update:\s*\d+\s+message/i,
  /dismiss(?:ed)?\s+reminder/i,
  /no new messages/i,
  /inbox is empty/i,
  /\bheartbeat\b/i,
  /\bcleaner\b.*\bdismiss\b/i,
];

const INSTINCT_CORRECTION_RE =
  /\b(never|do not|don't|must not|always|instead of|prefer|wrong|incorrect|actually|correction|remember|approval|permission|forbidden|decline|refuse|mute|muted|read-only|\?mode=ro)\b/i;

const INSTINCT_TRAP_RE =
  /\b(old_string was not found|syntaxerror|trap|bug|failed|downgrade|silently ignored|timeout|workaround|unexpected|misleading|code mode|heredoc|credential|worktree|submodule|proxy|rehearsal|cutoff|permission denied)\b/i;

const ANCHOR_RE =
  /\b([0-9a-f]{7,40}|sha256|commit|tree [0-9a-f]{7,}|#[0-9]+|task\/[a-z0-9._-]+)\b/i;

const TECH_PAYLOAD_DISASM_RE =
  /\.(?:rodata|data|text|bss)\b|\b(?:objdump|readelf|hexdump|xxd|gdb|nm\s+-|strings\s+)\b/i;
const TECH_PAYLOAD_STRUCT_RE =
  /\b(?:struct|typedef|sizeof|offset|stride|abi|syscall|endian|float32|float64|xmm\d+|ymm\d+|formula|parity)\b/i;
const TECH_PAYLOAD_KEY_NUM_RE =
  /\b[A-Za-z_][\w.-]*\s*(?:=|:)\s*-?(?:0x[0-9a-f]{2,}|\d+\.\d+)\b/gi;

/**
 * True when a card carries substantive non-banner technical payload (decoded hex/float tables,
 * `.rodata` / `objdump` / `readelf` output, or `[facts:` hints) that Stage 1A must not drop
 * before Stage 1B `technicalAnchor` evaluates it (design/16 P1-1).
 */
export function hasSubstantiveTechnicalPayload(card: StepCard): boolean {
  const isBannerOnly =
    card.userExcerpts.length > 0 &&
    card.userExcerpts.every((u) => isPassiveNotificationBanner(u.fullText)) &&
    card.assistantText.trim().length < 40 &&
    card.toolOutputs.length === 0 &&
    card.ptcDispatches.length === 0;
  if (isBannerOnly) return false;

  if (serializeStepCardForJev(card).includes("[facts:")) return true;

  const surfaces: string[] = [];
  if (card.assistantText.length > 0) surfaces.push(card.assistantText);
  for (const o of card.toolOutputs) {
    if (o.fullText.length > 0) surfaces.push(o.fullText);
  }
  for (const p of card.ptcDispatches) {
    if (p.fullOutput.length > 0) surfaces.push(p.fullOutput);
  }
  for (const tc of card.toolCalls) {
    if (tc.rawArguments.length > 0) surfaces.push(tc.rawArguments);
  }
  if (surfaces.length === 0) return false;

  const blob = surfaces.join("\n");
  if (TECH_PAYLOAD_DISASM_RE.test(blob)) return true;

  const hexMatches = new Set(
    (blob.match(/\b0x[0-9a-f]{2,}\b/gi) ?? []).map((m) => m.toLowerCase()),
  );
  if (hexMatches.size >= 3) return true;

  const floatMatches = new Set(blob.match(/(?<![.\w])\d+\.\d+(?:e[+-]?\d+)?\b/gi) ?? []);
  if (floatMatches.size >= 3) return true;

  if (TECH_PAYLOAD_STRUCT_RE.test(blob) && (hexMatches.size >= 1 || floatMatches.size >= 1)) {
    return true;
  }

  const keyNumMatches = blob.match(TECH_PAYLOAD_KEY_NUM_RE);
  if (keyNumMatches && keyNumMatches.length >= 2) return true;

  return false;
}

function heuristicEpisodeMatch(
  card: StepCard,
  episodes: readonly EpisodeDefinition[],
): {
  episodeId: string;
  confidence: number;
} {
  const text = serializeStepCardForJev(card).toLowerCase();
  let bestId = episodes[0]!.id;
  let bestScore = -1;
  let secondScore = -1;

  for (const ep of episodes) {
    const keywords = `${ep.id} ${ep.title} ${ep.inclusionCriteria}`
      .toLowerCase()
      .replace(/[^a-z0-9_#/-]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3);
    let hits = 0;
    for (const kw of new Set(keywords)) {
      if (text.includes(kw)) hits++;
    }
    if (hits > bestScore) {
      secondScore = bestScore;
      bestScore = hits;
      bestId = ep.id;
    } else if (hits > secondScore) {
      secondScore = hits;
    }
  }

  const confidence =
    bestScore <= 0
      ? 0.45
      : secondScore < 0 || bestScore > secondScore + 1
        ? 0.8
        : 0.58;
  return { episodeId: bestId, confidence };
}

/**
 * Deterministic heuristic Stage 1A classification for one card, shared by the full-scan
 * fallback AND per-window degradation: when a single JEV window request fails (e.g. the
 * provider's `max_tokens_exceeded`), only that window's cards degrade heuristically instead
 * of silently zeroing the entire stage.
 */
export function heuristicClassifyCardStage1A(card: StepCard): {
  keepValue: KeepValueLevel;
  keepScore: number;
  instinctProb: number;
  survivedStage1A: boolean;
  overrideNoiseByInstinct: boolean;
} {
  const text = serializeStepCardForJev(card);
  const substantiveUser = card.userExcerpts.some(
    (u) =>
      !isPassiveNotificationBanner(u.fullText) &&
      (u.sourceKind === "user" ||
        u.sourceKind === "agent-message" ||
        u.sourceKind === "subagent-settled"),
  );
  const hasEditOrWrite =
    card.toolCalls.some((t) => t.name === "edit" || t.name === "write") ||
    card.ptcDispatches.some((p) => p.name === "edit" || p.name === "write");
  const hasAnchor = ANCHOR_RE.test(text);
  const hasCorrection = INSTINCT_CORRECTION_RE.test(text);
  const hasTrap = card.hasError || INSTINCT_TRAP_RE.test(text);
  const isBannerOnly =
    card.userExcerpts.length > 0 &&
    card.userExcerpts.every((u) => isPassiveNotificationBanner(u.fullText)) &&
    card.assistantText.trim().length < 40 &&
    !hasEditOrWrite;
  const looksNoise =
    isBannerOnly ||
    (!substantiveUser &&
      !hasEditOrWrite &&
      !hasAnchor &&
      !hasCorrection &&
      !card.hasError &&
      (NOISE_PATTERNS.some((re) => re.test(text)) ||
        (card.assistantText.length === 0 &&
          card.toolOutputs.every((o) => o.fullText.trim().length < 80))));

  const instinctProb = isBannerOnly
    ? 0.08
    : hasCorrection && hasTrap
      ? 0.88
      : hasCorrection && substantiveUser
        ? 0.86
        : hasCorrection || hasTrap
          ? 0.65
          : 0.15;

  let keepValue: KeepValueLevel;
  let keepScore: number;
  if (substantiveUser && (hasCorrection || hasAnchor)) {
    keepValue = "critical";
    keepScore = 0.95;
  } else if (hasEditOrWrite || hasAnchor || card.hasError) {
    keepValue = "high";
    keepScore = 0.78;
  } else if (substantiveUser || card.assistantText.length > 60) {
    keepValue = "medium";
    keepScore = 0.55;
  } else if (looksNoise) {
    keepValue = "noise";
    keepScore = 0.08;
  } else {
    keepValue = "low";
    keepScore = 0.28;
  }

  const isLowOrNoise = keepValue === "noise" || keepValue === "low";
  const overrideNoiseByInstinct = isLowOrNoise && instinctProb >= 0.55;
  const survivedStage1A = !isLowOrNoise || overrideNoiseByInstinct;
  return { keepValue, keepScore, instinctProb, survivedStage1A, overrideNoiseByInstinct };
}

/**
 * Deterministic heuristic Stage 1B classification for one card (episode routing, instinct
 * predicates, pin/borderline flags), shared by the full-scan fallback AND per-window degradation.
 */
export function heuristicClassifyCardStage1B(
  card: StepCard,
  episodes: readonly EpisodeDefinition[],
  s1aInstinctProb: number,
  pinProbabilityThreshold: number,
  categoryPredicates: readonly CategoryPredicateDefinition[] = [],
  technicalAnchor = false,
): {
  classification: Stage1BClassification;
  pinProbability: number;
} {
  const text = serializeStepCardForJev(card);
  const substantiveUser = card.userExcerpts.some(
    (u) =>
      !isPassiveNotificationBanner(u.fullText) &&
      (u.sourceKind === "user" ||
        u.sourceKind === "agent-message" ||
        u.sourceKind === "subagent-settled"),
  );
  const hasCorrection = INSTINCT_CORRECTION_RE.test(text);
  const hasTrap = card.hasError || INSTINCT_TRAP_RE.test(text);
  const isBannerOnly =
    card.userExcerpts.length > 0 &&
    card.userExcerpts.every((u) => isPassiveNotificationBanner(u.fullText)) &&
    card.assistantText.trim().length < 40;

  const epMatch = heuristicEpisodeMatch(card, episodes);
  const predicates: InstinctPredicates = {
    userCorrectionOrPushback:
      substantiveUser && hasCorrection ? 0.88 : hasCorrection && !isBannerOnly ? 0.58 : 0.1,
    expectationViolationOrTrap: hasTrap ? 0.78 : 0.12,
    conditionalTradeoffHeuristic:
      /\b(instead of|only when|unless|rather than|if .* then|boundary|timeout)\b/i.test(text)
        ? 0.72
        : 0.12,
    collaborationOrTasteSignal:
      /\b(review|handoff|approval|mute|safety|read-only|clean up|cleanup|worktree)\b/i.test(text)
        ? 0.7
        : 0.12,
  };

  const maxInstinctProb = Math.max(
    s1aInstinctProb,
    predicates.userCorrectionOrPushback,
    predicates.expectationViolationOrTrap,
    predicates.conditionalTradeoffHeuristic,
    predicates.collaborationOrTasteSignal,
  );
  const isInstinctBearing = maxInstinctProb >= 0.7;
  const isHardConstraintPin =
    predicates.userCorrectionOrPushback >= pinProbabilityThreshold;
  const isBorderline =
    (maxInstinctProb > 0.35 && maxInstinctProb < 0.7) || epMatch.confidence < 0.65;
  const chooseMetrics = computeChooseDistributionMetrics(
    undefined,
    episodes.length,
    epMatch.confidence,
  );

  // WS-C0: a degraded window still answers its category predicates deterministically, and an
  // unregistered/unflagged lane contributes nothing — no key, no question, no behavior.
  const categoryAnswers =
    categoryPredicates.length > 0
      ? Object.fromEntries(
          categoryPredicates
            .map((def) => {
              // WS-C1: a `choose` predicate answers with a selected option id on the degraded
              // path too — and contributes NO key when the deterministic read cannot see one,
              // because a degraded window never guesses a selection.
              if (def.kind === "choose") {
                return [def.id, def.heuristicChoice?.(card)] as const;
              }
              return [def.id, def.heuristicProbability?.(card) ?? 0] as const;
            })
            .filter(([, value]) => value !== undefined),
        )
      : undefined;

  return {
    classification: {
      cardId: card.cardId,
      episodeId: epMatch.episodeId,
      episodeConfidence: epMatch.confidence,
      episodeMargin: chooseMetrics.margin,
      episodeNormalizedEntropy: chooseMetrics.normalizedEntropy,
      predicates,
      maxInstinctProb,
      isInstinctBearing,
      isHardConstraintPin,
      isBorderline,
      ...(technicalAnchor
        ? {
            technicalAnchorProb:
              /0x[0-9a-f]{2,}|\b\d+\.\d+\b|\b(?:abi|syscall|formula|layout|rodata)\b/i.test(text)
                ? 0.8
                : 0.1,
          }
        : {}),
      ...(categoryAnswers ? { categoryPredicates: categoryAnswers } : {}),
    },
    pinProbability: predicates.userCorrectionOrPushback,
  };
}

export function runDeterministicFallbackScan(
  cards: readonly StepCard[],
  ontology: Pass0Ontology,
  options: {
    maxPinTokens: number;
    maxTotalPinTokens: number;
    pinProbabilityThreshold: number;
    fallbackReason: string;
    partialStats?: Partial<JevScanStats>;
    /** WS-C0: the enabled category predicates; empty by default. */
    categoryPredicates?: readonly CategoryPredicateDefinition[];
    /** Opt-in technical-anchor probe. Off leaves the classification shape unchanged. */
    technicalAnchor?: boolean;
  },
): Pass1ScanResult {
  const episodes = sanitizeEpisodeMenu(ontology.episodes);
  const cardsById = new Map(cards.map((c) => [c.cardId, c]));
  const stage1A = new Map<string, Stage1AScore>();
  const stage1B = new Map<string, Stage1BClassification>();
  const episodeBuckets = new Map<string, string[]>(episodes.map((e) => [e.id, []]));
  const keptCardIds: string[] = [];
  const droppedCardIds: string[] = [];
  const instinctCardIds: string[] = [];
  const pinCandidates: Array<{ cardId: string; probability: number }> = [];
  const borderlineCards: BorderlineCard[] = [];
  let stage1ATechOverrides = 0;

  for (const card of cards) {
    const s1a = heuristicClassifyCardStage1A(card);
    const overrideByTech =
      !s1a.survivedStage1A &&
      options.technicalAnchor === true &&
      hasSubstantiveTechnicalPayload(card);
    if (overrideByTech) stage1ATechOverrides += 1;
    const survivedStage1A = s1a.survivedStage1A || overrideByTech;
    stage1A.set(card.cardId, {
      cardId: card.cardId,
      keepValue: s1a.keepValue,
      keepScore: s1a.keepScore,
      instinctOrConstraintProb: s1a.instinctProb,
      survivedStage1A,
      overrideNoiseByInstinct: s1a.overrideNoiseByInstinct,
    });

    if (!survivedStage1A) {
      droppedCardIds.push(card.cardId);
      continue;
    }

    keptCardIds.push(card.cardId);
    const s1b = heuristicClassifyCardStage1B(
      card,
      episodes,
      s1a.instinctProb,
      options.pinProbabilityThreshold,
      options.categoryPredicates ?? [],
      options.technicalAnchor === true,
    );
    episodeBuckets.get(s1b.classification.episodeId)!.push(card.cardId);
    stage1B.set(card.cardId, s1b.classification);

    if (s1b.classification.isInstinctBearing) instinctCardIds.push(card.cardId);
    if (s1b.classification.isHardConstraintPin) {
      pinCandidates.push({
        cardId: card.cardId,
        probability: s1b.pinProbability,
      });
    }
    if (s1b.classification.isBorderline) {
      borderlineCards.push({
        cardId: card.cardId,
        seqRange: card.seqRange,
        reason:
          s1b.classification.episodeConfidence < 0.65
            ? "split_episode_confidence"
            : "borderline_instinct",
        instinctProb: s1b.classification.maxInstinctProb,
        episodeId: s1b.classification.episodeId,
        episodeConfidence: s1b.classification.episodeConfidence,
        summary: serializeStepCardForJev(card).slice(0, 220),
      });
    }
  }

  const pinBuilt = buildPinnedConstraints(
    cardsById,
    pinCandidates,
    options.maxPinTokens,
    options.maxTotalPinTokens,
  );

  return {
    stage1A,
    stage1B,
    keptCardIds,
    droppedCardIds,
    instinctCardIds,
    episodeBuckets,
    pinnedConstraints: pinBuilt.pins,
    borderlineCards,
    stats: {
      totalCalls: options.partialStats?.totalCalls ?? 0,
      stage1ACalls: options.partialStats?.stage1ACalls ?? 0,
      stage1BCalls: options.partialStats?.stage1BCalls ?? 0,
      supersessionCalls: options.partialStats?.supersessionCalls ?? 0,
      totalQuestions: options.partialStats?.totalQuestions ?? 0,
      totalLatencyMs: options.partialStats?.totalLatencyMs ?? 0,
      stage1ALatencyMs: options.partialStats?.stage1ALatencyMs ?? 0,
      stage1BLatencyMs: options.partialStats?.stage1BLatencyMs ?? 0,
      maxBatchQuestions: options.partialStats?.maxBatchQuestions ?? 0,
      maxBatchStateTokens: options.partialStats?.maxBatchStateTokens ?? 0,
      retries: options.partialStats?.retries ?? 0,
      timeouts:
        (options.partialStats?.timeouts ?? 0) +
        (/timed?\s*out/i.test(options.fallbackReason) ? 1 : 0),
      pinCapTruncations: pinBuilt.truncations,
      usedFallback: true,
      fallbackReason: options.fallbackReason,
      ...(stage1ATechOverrides > 0 ? { stage1ATechOverrides } : {}),
      ...(options.partialStats?.usage ? { usage: { ...options.partialStats.usage } } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Two-Stage JEV Scanner
// ---------------------------------------------------------------------------

export class JevScanner {
  private readonly judgeBackend?: JudgeBackend;
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private readonly maxStateTokens: number;
  private readonly maxQuestionsPerBatch: number;
  private readonly maxPinTokens: number;
  private readonly maxTotalPinTokens: number;
  private readonly instinctOverrideThreshold: number;
  private readonly instinctSelectionThreshold: number;
  private readonly pinProbabilityThreshold: number;
  private readonly failClosed: boolean;
  /** WS-C0: the category predicates this scanner puts on the wire (empty unless flagged on). */
  private readonly categoryPredicates: readonly CategoryPredicateDefinition[];
  private readonly jevProbes: JevProbeFlags;

  constructor(options: JevScannerOptions = {}) {
    // WS-C1: the category predicates register here, idempotently. Registration alone is inert —
    // a predicate reaches the wire only while its lane flag is on, so a scanner built without
    // flags asks exactly the resident questions.
    registerCategoryPredicates();
    if (options.judgeBackend) this.judgeBackend = options.judgeBackend;
    this.failClosed = options.failClosed === true;
    this.concurrency = options.concurrency ?? 4;
    this.timeoutMs = options.timeoutMs ?? JEV_DEFAULT_TIMEOUT_MS;
    const capState =
      options.judgeBackend?.capabilities.stateTokenBudget ?? JEV_HARD_STATE_TOKEN_BUDGET;
    const capQ = options.judgeBackend?.capabilities.maxQuestions ?? JEV_HARD_MAX_QUESTIONS;
    this.maxStateTokens = Math.min(options.maxStateTokens ?? JEV_SAFE_STATE_TOKEN_BUDGET, capState);
    this.maxQuestionsPerBatch = Math.min(
      options.maxQuestionsPerBatch ?? JEV_HARD_MAX_QUESTIONS,
      capQ,
    );
    this.maxPinTokens = options.maxPinTokens ?? 300;
    this.maxTotalPinTokens = options.maxTotalPinTokens ?? 2_000;
    this.instinctOverrideThreshold = options.instinctOverrideThreshold ?? 0.42;
    this.instinctSelectionThreshold = options.instinctSelectionThreshold ?? 0.48;
    this.pinProbabilityThreshold = options.pinProbabilityThreshold ?? 0.85;
    this.categoryPredicates = enabledCategoryPredicates(options.categorySections);
    this.jevProbes = options.jevProbes ?? {};
  }

  async scanCards(
    cards: readonly StepCard[],
    ontology: Pass0Ontology,
    signal?: AbortSignal,
  ): Promise<Pass1ScanResult> {
    if (!this.judgeBackend) {
      if (this.failClosed) {
        throw new Error("JevScanner: failClosed is enabled but no JEV judgeBackend is configured");
      }
      return runDeterministicFallbackScan(cards, ontology, {
        maxPinTokens: this.maxPinTokens,
        maxTotalPinTokens: this.maxTotalPinTokens,
        pinProbabilityThreshold: this.pinProbabilityThreshold,
        fallbackReason: "No JEV judgeBackend configured",
        categoryPredicates: this.categoryPredicates,
        ...(this.jevProbes.technicalAnchor === true ? { technicalAnchor: true } : {}),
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
        this.maxQuestionsPerBatch,
        this.maxStateTokens,
      );
      if (cards.length > 0 && stage1AWindows.length === 0) {
        throw new Error(
          `JevScanner: buildOverlappingWindows produced 0 Stage 1A windows for ${cards.length} cards`,
        );
      }

      const stage1A = new Map<string, Stage1AScore>();
      let stage1ATechOverrides = 0;

      await runWithConcurrency(stage1AWindows, this.concurrency, async (win) => {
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
            this.judgeBackend!,
            state,
            questions,
            this.timeoutMs,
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
          if (signal?.aborted || this.failClosed) throw error;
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
              isLowOrNoise && instinctProb >= this.instinctOverrideThreshold;
            // P1-1 (design/16): when technicalAnchor is enabled, protect read-only cards carrying
            // substantive technical payloads from being dropped by Stage 1A before Stage 1B sees them.
            const overrideLowByTechPayload =
              !overrideNoiseByInstinct &&
              isLowOrNoise &&
              this.jevProbes.technicalAnchor === true &&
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
              this.jevProbes.technicalAnchor === true &&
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
      const technicalAnchorOn = this.jevProbes.technicalAnchor === true;
      const stage1BQuestionsPerCard = 5 + this.categoryPredicates.length + (technicalAnchorOn ? 1 : 0);
      const stage1BWindows = buildOverlappingWindows(
        survivingCards,
        stage1BQuestionsPerCard,
        ontologyTokens,
        this.maxQuestionsPerBatch,
        this.maxStateTokens,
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

      await runWithConcurrency(stage1BWindows, this.concurrency, async (win) => {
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
          for (const def of this.categoryPredicates) {
            questions.push(buildCategoryPredicateQuestion(def, card.cardId));
          }
        }

        let answers: JudgeAnswer[] | undefined;
        try {
          const res = await completeWithTimeout(
            this.judgeBackend!,
            state,
            questions,
            this.timeoutMs,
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
          if (signal?.aborted || this.failClosed) throw error;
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
              this.pinProbabilityThreshold,
              this.categoryPredicates,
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
            this.categoryPredicates.length > 0
              ? Object.fromEntries(
                  this.categoryPredicates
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
            maxPred >= this.instinctSelectionThreshold || s1aProb >= 0.72;
          // Pin high-confidence explicit owner/reviewer directives, approval gates, and
          // non-negotiable safety/privacy constraints verbatim; `extractPinText` strictly
          // excludes passive notification banners and routine tool tracebacks.
          const isHardConstraintPin =
            Math.max(s1aProb, predicates.userCorrectionOrPushback) >=
              this.pinProbabilityThreshold ||
            predicates.userCorrectionOrPushback >= 0.62 ||
            (predicates.collaborationOrTasteSignal >= 0.7 &&
              predicates.userCorrectionOrPushback >= 0.42);
          const isBorderline =
            (maxInstinctProb > 0.35 && maxInstinctProb < this.instinctSelectionThreshold) ||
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
        this.maxPinTokens,
        this.maxTotalPinTokens,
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
      if (signal?.aborted || this.failClosed) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      return runDeterministicFallbackScan(cards, ontology, {
        maxPinTokens: this.maxPinTokens,
        maxTotalPinTokens: this.maxTotalPinTokens,
        pinProbabilityThreshold: this.pinProbabilityThreshold,
        fallbackReason: message,
        partialStats: stats,
        ...(this.jevProbes.technicalAnchor === true ? { technicalAnchor: true } : {}),
      });
    }
  }

  /**
   * 3-way JEV instinct supersession evaluation (`still_valid | narrowed | superseded`)
   * packed into one `<= 32_000`-token batch against compact Pass 2 episode deltas, new instinct
   * cards, and optional non-instinct state-change (edit/test) cards.
   *
   * Rule J2 (design/16): `narrowed` / `superseded` verdicts require `confidence >= 0.70`
   * (falling back to `still_valid` below threshold; undefined confidence defaults to `0.75`).
   */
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

    if (!this.judgeBackend) {
      if (this.failClosed) {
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
        this.judgeBackend,
        state,
        questions,
        this.timeoutMs,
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
      if (signal?.aborted || this.failClosed) throw error;
      return {
        decisions: heuristicSupersession(priorInstincts, episodeDeltasSummary),
        calls: 0,
        latencyMs: 0,
      };
    }
  }

  /**
   * One verify batch: keep a prior extra note when it is still load-bearing (`p >= 0.50`).
   * An empty prior list returns immediately. Heuristic mode (no backend) keeps every note.
   */
  async evaluateExtraNotesCarryForward(
    priorNotes: readonly ExtraNoteRecord[],
    episodeDeltasSummary: string,
    tailCards: readonly StepCard[],
    signal?: AbortSignal,
  ): Promise<{ notes: ExtraNoteRecord[]; calls: number; questions: number; latencyMs: number; usage?: JevUsageStats }> {
    if (priorNotes.length === 0) {
      return { notes: [], calls: 0, questions: 0, latencyMs: 0 };
    }
    if (!this.judgeBackend) {
      if (this.failClosed) {
        throw new Error("JevScanner: failClosed is enabled but no JEV judgeBackend is configured");
      }
      return { notes: priorNotes.map((n) => ({ ...n })), calls: 0, questions: 0, latencyMs: 0 };
    }
    const notes = priorNotes.slice(0, this.maxQuestionsPerBatch);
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
        this.judgeBackend,
        state,
        questions,
        this.timeoutMs,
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
      if (signal?.aborted || this.failClosed) throw error;
      return { notes: priorNotes.map((n) => ({ ...n })), calls: 0, questions: 0, latencyMs: 0 };
    }
  }

  /**
   * Batched choose verification over episodes proposed closed. Chunks episodes across JEV batches
   * so each batch stays `<= 24_000` tokens while preserving a `>= 600`-token per-card verification
   * floor (design/16 Rule J2), instead of silently crushing `contentCap` down to 280.
   * The caller reopens anything that is not `verified_complete` or `abandoned_or_superseded` at
   * confidence >= 0.70.
   */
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
    const closing = episodes.filter(
      (ep) => ep.status === "closed" && (episodeBuckets.get(ep.id)?.length ?? 0) > 0,
    );
    if (closing.length === 0) {
      return { decisions: [], calls: 0, questions: 0, latencyMs: 0 };
    }
    if (!this.judgeBackend) {
      if (this.failClosed) {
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
        nextBatch.length > this.maxQuestionsPerBatch ||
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
          this.judgeBackend,
          state,
          questions,
          this.timeoutMs,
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
        if (signal?.aborted || this.failClosed) throw error;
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

  /**
   * One batch replacing generative T4 consolidation: session-learned filter, same-rule pairs,
   * and premise alignment. Returns `unavailable` when no judge is configured so the caller can
   * keep the generative path.
   *
   * Rule J2 (design/16): `learn__` grounding questions are issued ONLY for instincts that carry
   * non-empty witness evidence in `evidenceById` (attached to `state`); unwitnessed instincts
   * skip `learn__` (kept by default) while still participating in `same__` and `prem__` checks.
   */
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

    if (!this.judgeBackend) {
      if (this.failClosed) {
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
    const cap = this.maxQuestionsPerBatch;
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
        this.judgeBackend,
        state,
        questions,
        this.timeoutMs,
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
      if (signal?.aborted || this.failClosed) throw error;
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
}

const OPPOSED_REFLEX_PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/\blittle-endian\b/i, /\bbig-endian\b/i],
  [/(?:^|[\s"'\x60])-O0\b/i, /(?:^|[\s"'\x60])-O[23s]\b/i],
  [/\bread-only\b/i, /\b(?:write|modify|mutate)\b/i],
  [/\benable\b/i, /\bdisable\b/i],
  [/\bcommits?\b/i, /\b(?:push|merge|install|restart)\b/i],
];

function reflexesLookOpposed(a: string, b: string): boolean {
  for (const [left, right] of OPPOSED_REFLEX_PAIRS) {
    const opposed =
      (left.test(a) && right.test(b) && !right.test(a)) ||
      (left.test(b) && right.test(a) && !right.test(b));
    if (opposed) return true;
  }
  return false;
}

function coarseTokenJaccard(a: string, b: string): number {
  const tok = (text: string): Set<string> =>
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3),
    );
  const left = tok(a);
  const right = tok(b);
  if (left.size === 0 || right.size === 0) return 0;
  let inter = 0;
  for (const t of left) if (right.has(t)) inter++;
  const union = left.size + right.size - inter;
  return union === 0 ? 0 : inter / union;
}

function sharesScopeKey(a: string, b: string): boolean {
  const keys = (text: string): Set<string> =>
    new Set(
      [...text.matchAll(/(?:\/[\w.-]+){2,}|[\w.-]+\.local\b|#[\w-]+/g)].map((m) => m[0].toLowerCase()),
    );
  const left = keys(a);
  if (left.size === 0) return false;
  for (const key of keys(b)) if (left.has(key)) return true;
  return false;
}

function usageSpread(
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

function heuristicSupersession(
  priorInstincts: readonly InstinctRecord[],
  deltaText: string,
): SupersessionDecision[] {
  const lower = deltaText.toLowerCase();
  return priorInstincts.map((inst) => {
    const idLower = inst.id.toLowerCase();
    if (
      lower.includes(`supersede ${idLower}`) ||
      lower.includes(`obsolete ${idLower}`) ||
      lower.includes(`${idLower} is obsolete`) ||
      lower.includes(`${idLower} superseded`)
    ) {
      return { instinctId: inst.id, verdict: "superseded", confidence: 0.8 };
    }
    if (lower.includes(`narrow ${idLower}`) || lower.includes(`${idLower} narrowed`)) {
      return { instinctId: inst.id, verdict: "narrowed", confidence: 0.75 };
    }
    return { instinctId: inst.id, verdict: "still_valid", confidence: 0.85 };
  });
}
