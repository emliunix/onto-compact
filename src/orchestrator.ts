/**
 * Cache-lifecycle-aware `onto-compact` orchestrator (`design/01` & `design/02`).
 *
 * - Pass 0: Hot wire-identical prefix on session primary LLM vs Cold turn-outline on cheap LLM
 * - Pass 1: Two-stage batched JEV scan (`JevScanner`) with deterministic fallback
 * - Pass 2:
 *     - Hot mode (cache warm & TTL headroom > `hotPass2SafetyMarginMs`): prefix-reusing
 *       synthesis on the SAME session model with JEV's structured `seq` spotlight (subsuming Pass 3)
 *     - Cold mode (or Hot TTL fallback): parallel `coldSummarizer` episode summarization +
 *       instinct distillation + JEV 3-way supersession (0 primary-model calls in cold mode)
 * - Pass 3: Optional bounded hot-cache delta only when Hot Pass 2 fell back to cold buckets
 *   with `pass3SafetyMarginMs` still remaining
 * - Out-of-band zero-prompt-overhead JSONL diagnostic receipt (`CompactionDiagnosticReceipt`)
 */
import {
  DEFAULT_MAX_EPISODES,
  MAX_APPLIES_WHILE_CHARS,
  MAX_RECHECK_WHEN_CHARS,
  allocateNonCollidingInstinctId,
  assertShrinkInvariant,
  clearMismatchedPremises,
  deduplicateBullets,
  extractDistinctiveLiterals,
  filterStaleCrossEpisodeDependencies,
  lintWorkingFactsProvenance,
  mergeAndEnforceInstinctCap,
  mergeEpisodes,
  mergeExtraNotes,
  mergeWorkingFacts,
  orderAnchorsByDistinctiveness,
  parseCheckpoint,
  rankPinsBySalience,
  resolveMaxExtraNotesTokens,
  resolveMaxWorkingFactsTokens,
  scopePinnedConstraints,
  serializeCheckpoint,
  type SerializeCheckpointOptions,
} from "./checkpoint.js";
import { appendDiagnosticReceiptJsonl, buildDiagnosticReceipt } from "./diagnostics.js";
import { JevScanner, hasSubstantiveTechnicalPayload, sanitizeEpisodeMenu } from "./jev-scanner.js";
import { enabledCategorySections, type CheckpointCategorySections } from "./category-budget.js";
import {
  assembleCategoryOntology,
  buildCategoryAuthoringPrompt,
  buildCategoryEvidenceContext,
  buildCategoryEvidencePool,
  buildCategoryLaneContent,
  parseCategoryAuthoringResponse,
  type ParsedCategoryAuthoring,
} from "./category-authoring.js";
import {
  isUnresolvedLoop,
  type CategoryOntology,
} from "./category-ontology.js";
import {
  applyScopeRepromptFixes,
  augmentInstinctLiteralsFromCards,
  buildScopeReprompt,
  buildSessionLiteralTable,
  buildSpanEvidenceIndex,
  buildUuidEvidenceIndex,
  dedupeUuidPrefixedAnchors,
  declaresUniversalityInScopeField,
  detectSessionHomePrefix,
  lintAndRepairInstinctEvidence,
  lintAndRepairInstinctScopes,
  type UuidEvidenceIndex,
} from "./scope-lint.js";
import {
  CONSTRAINT_CUE_RE,
  extractCardConstraintHints,
  formatTurnOutline,
  serializeStepCardForJev,
} from "./projector.js";
import { boundHeadTail, boundHeadTailWithRules, estimateTextTokens, trimAtBoundary } from "./tokens.js";
import { AUTHORING_MAX_OUTPUT_TOKENS, TRUNCATION_RISK_RATIO } from "./types.js";
import type {
  ArchivedWorkingFact,
  BorderlineCard,
  CacheLifecyclePolicy,
  CheckpointManifest,
  CompactionDiagnosticReceipt,
  CompactionMode,
  CompactionPlan,
  CompactionResult,
  DiagnosticTriggerKind,
  DshMessage,
  DshUsage,
  EpisodeDefinition,
  EpisodeRecord,
  EpisodeTransition,
  ExtraNoteRecord,
  HotPass2FallbackReason,
  InstinctMergeStats,
  InstinctRecord,
  InstinctScope,
  JevUsageStats,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmOutputTelemetry,
  LlmTaskCategory,
  ModelRoute,
  OrchestratorOptions,
  Pass0Ontology,
  Pass1ScanResult,
  Pass3Delta,
  Pass3SkipReason,
  PinnedConstraint,
  PriorEpisodeUpdate,
  ProjectedSpan,
  ReDerivationTier,
  SeqRange,
  StepCard,
  SupersededInstinctAudit,
  SupersessionDecision,
  WorkingFactEpistemicStatus,
  WorkingFactKind,
  WorkingFactRecord,
} from "./types.js";

export const DEFAULT_POLICY: CacheLifecyclePolicy = {
  provider: "magpie-anthropic",
  model: "zcode/GLM-5.4",
  cacheTtlMs: 120 * 60_000,
  idleLeadMs: 15 * 60_000,
  hotPass2SafetyMarginMs: 3 * 60_000,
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
  // Sized with the 64k authoring output cap: truncation is experiment waste, so
  // the abort ceiling no longer assumes a 16k/150s synthesis. Pass 3 and the
  // fallback work budget scale with it so an optional additive delta can still run.
  hotPass2TimeoutMs: 600_000,
  hotFallbackWorkBudgetMs: 360_000,
  maxInstincts: 25,
  maxEpisodes: DEFAULT_MAX_EPISODES,
  maxCheckpointTokens: 6_000,
  maxPinTokens: 130,
  maxTotalPinTokens: 550,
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
    const mode: CompactionMode = idleMs >= policy.cacheTtlMs ? "cold" : "hot";
    return {
      shouldCompact: true,
      trigger: "context-overflow",
      mode,
      retainTokens: policy.activeRetainTokens,
      transactionOwner: "current-turn",
      stability: "whole-surface",
      reason: `Context overflow recovery in ${mode} mode (idle=${idleMs}ms).`,
    };
  }

  // Cold wake: cache has already expired.
  if (idleMs >= policy.cacheTtlMs) {
    const shouldCompact = input.currentTokens >= policy.idleFloorTokens;
    return {
      shouldCompact,
      trigger: "cold-wake",
      mode: "cold",
      retainTokens: policy.activeRetainTokens,
      transactionOwner: "current-turn",
      stability: "whole-surface",
      reason: shouldCompact
        ? `Cache expired (idle=${idleMs}ms >= ttl=${policy.cacheTtlMs}ms); routing to cold-cache cheap summarizer.`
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
      mode: "hot",
      retainTokens: policy.idleRetainTokens,
      transactionOwner: null,
      stability: "selected-span",
      reason: !isRoot
        ? `Skipping pre-TTL idle compaction for delegated session (depth=${delegationDepth}).`
        : shouldCompact
          ? `Pre-TTL idle window (idle=${idleMs}ms); running hot-cache idle compaction with tight retainTokens=${policy.idleRetainTokens}.`
          : `Pre-TTL idle window but surface (${input.currentTokens} tok) is below idleFloorTokens (${policy.idleFloorTokens}).`,
    };
  }

  // Hot burst: never mutate prefix below pressureTokens.
  const shouldCompact = input.currentTokens >= policy.pressureTokens;
  return {
    shouldCompact,
    trigger: "hot-burst",
    mode: "hot",
    retainTokens: policy.activeRetainTokens,
    transactionOwner: "current-turn",
    stability: "whole-surface",
    reason: shouldCompact
      ? `Hot burst pressure ceiling reached (${input.currentTokens} >= ${policy.pressureTokens}).`
      : `Hot burst below pressureTokens (${input.currentTokens} < ${policy.pressureTokens}); preserving hot prefix untouched.`,
  };
}

/**
 * Exhaustive classification of every LLM request purpose into the formal task taxonomy (design/14):
 * - T2: prefix-reusing full-context synthesis (defaults to active session model)
 * - T3: prefix-free compact summarization (defaults to session/cold model)
 * - T4: prefix-free compact structural reasoning (defaults to session/cold model; high-intel eligible)
 */
export function classifyLlmPurpose(purpose: LlmGenerateRequest["purpose"]): LlmTaskCategory {
  switch (purpose) {
    case "pass0-hot":
    case "pass2-hot":
    case "pass3-hot":
    case "diag-critique":
      return "T2";
    case "pass2-episode":
    case "pass2-categories":
      return "T3";
    case "pass0-cold":
    case "pass2-instinct":
    case "pass2-consolidate":
    case "pass2-recover":
      return "T4";
    default: {
      const _exhaustive: never = purpose;
      throw new Error(`onto-compact: unclassified LLM purpose: ${String(_exhaustive)}`);
    }
  }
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
 * **full unpruned live surface prefix** (`[system, ...allSurfaceNodes]`), forbidding any
 * pre-compaction pruning.
 */
export function buildHotPrefixRequest(
  span: ProjectedSpan,
  policy: CacheLifecyclePolicy,
  trailingPrompt: string,
  purpose: "pass0-hot" | "pass2-hot" | "pass3-hot" | "diag-critique",
  maxTokens: number,
  signal?: AbortSignal,
): LlmGenerateRequest {
  const prunedNode = span.liveSurfacePrefix.find((n) => n.pruned);
  if (prunedNode) {
    throw new HotPrefixIntegrityError(
      `Hot-cache prefix violated: surface node seq ${prunedNode.seq} was pruned prior to ${purpose}.`,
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
  if (cfg?.reasoningEffort !== undefined) req.reasoningEffort = cfg.reasoningEffort;
  if (cfg?.temperature !== undefined) req.temperature = cfg.temperature;
  if (signal) req.signal = signal;

  return req;
}

function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)\n?```/m.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    const repaired = repairTruncatedJsonObject(candidate.slice(start, end + 1));
    if (repaired) return repaired;
    return undefined;
  }
}

/**
 * Deterministic salvage for a model response truncated at the output-token cap:
 * the tail dies mid-token, so the strict parse fails even when most of the
 * synthesis arrived intact. The repair walks back to the last fully closed
 * array element boundary and re-balances open brackets and braces. Anything
 * semantically incomplete that survives the syntax fix is dropped downstream
 * by the pass-2 shape validation, so the repair can only widen what strict
 * parsing already accepted as structured output — never invent content.
 */
export function repairTruncatedJsonObject(
  fragment: string,
): Record<string, unknown> | undefined {
  const closingPositions: number[] = [];
  for (let i = fragment.length - 1; i >= 1 && closingPositions.length < 60; i--) {
    if (fragment[i] === "}" || fragment[i] === "]") closingPositions.push(i + 1);
  }
  for (const cut of closingPositions) {
    const prefix = fragment.slice(0, cut).replace(/,\s*$/, "");
    let inString = false;
    let escaped = false;
    const openers: string[] = [];
    let balanced = true;
    for (const c of prefix) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inString) {
        if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === "{" || c === "[") {
        openers.push(c);
      } else if (c === "}" || c === "]") {
        const want = c === "}" ? "{" : "[";
        if (openers.pop() !== want) {
          balanced = false;
          break;
        }
      }
    }
    if (!balanced || inString) continue;
    const closers = [...openers]
      .reverse()
      .map((c) => (c === "{" ? "}" : "]"))
      .join("");
    try {
      const parsed = JSON.parse(prefix + closers) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function buildFallbackOntology(
  span: ProjectedSpan,
  priorEpisodes: readonly EpisodeRecord[],
  mode: CompactionMode,
): Pass0Ontology {
  const turns = span.turnOutline;
  const bucketCount = Math.max(3, Math.min(6, Math.ceil(turns.length / 3)));
  const perBucket = Math.max(1, Math.ceil(turns.length / bucketCount));
  const episodes: EpisodeDefinition[] = [];

  for (let i = 0; i < bucketCount; i++) {
    const slice = turns.slice(i * perBucket, (i + 1) * perBucket);
    if (slice.length === 0) continue;
    const firstTurn = slice[0]!.turn;
    const lastTurn = slice[slice.length - 1]!.turn;
    const hint = slice
      .map((t) => t.userExcerpt.slice(0, 80))
      .join("; ")
      .slice(0, 180);
    episodes.push({
      id: `ep-turns-${firstTurn}-${lastTurn}`,
      title: `Turns ${firstTurn}-${lastTurn} Work`,
      inclusionCriteria: `Work spanning turns ${firstTurn}..${lastTurn}: ${hint}`,
      status: i === bucketCount - 1 ? "open" : "closed",
    });
  }

  return {
    episodes: sanitizeEpisodeMenu(episodes),
    priorEpisodeUpdates: priorEpisodes.map((e) => ({
      id: e.id,
      status: e.status,
    })),
    instinctGuidance:
      "Capture explicit user directives/corrections, runtime/build/ABI/tool traps, repo/harness quirks, and environment/safety boundaries (plus approval or collaboration norms only when explicitly evidenced) with their causal why.",
    mode,
  };
}

function parsePass0Ontology(
  rawText: string,
  span: ProjectedSpan,
  priorEpisodes: readonly EpisodeRecord[],
  mode: CompactionMode,
): Pass0Ontology {
  const parsed = extractJsonObject(rawText);
  if (!parsed || !Array.isArray(parsed["episodes"])) {
    return buildFallbackOntology(span, priorEpisodes, mode);
  }

  const episodes: EpisodeDefinition[] = [];
  for (const item of parsed["episodes"]) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec["id"] ?? "").trim();
    const title = String(rec["title"] ?? id).trim();
    const inclusionCriteria = String(
      rec["inclusionCriteria"] ?? rec["criteria"] ?? title,
    ).trim();
    const rawStatus = String(rec["status"] ?? "open").toLowerCase();
    const status: EpisodeTransition =
      rawStatus === "closed" || rawStatus === "reopened" ? rawStatus : "open";
    if (id.length > 0 && id.toLowerCase() !== "noise" && title.toLowerCase() !== "noise") {
      episodes.push({ id, title, inclusionCriteria, status });
    }
  }

  const sanitized = sanitizeEpisodeMenu(episodes);
  const priorEpisodeUpdates: PriorEpisodeUpdate[] = [];
  if (Array.isArray(parsed["priorEpisodeUpdates"])) {
    for (const item of parsed["priorEpisodeUpdates"]) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = String(rec["id"] ?? "").trim();
      const rawStatus = String(rec["status"] ?? "open").toLowerCase();
      if (!id) continue;
      const status: EpisodeTransition =
        rawStatus === "closed" || rawStatus === "reopened" ? rawStatus : "open";
      const update: PriorEpisodeUpdate = { id, status };
      if (typeof rec["reason"] === "string") update.reason = rec["reason"];
      priorEpisodeUpdates.push(update);
    }
  }

  const instinctGuidance =
    typeof parsed["instinctGuidance"] === "string" && parsed["instinctGuidance"].trim().length > 0
      ? parsed["instinctGuidance"].trim()
      : "Capture user corrections, runtime/tool/repo traps, conditional tradeoffs, approval gates, and collaboration norms with exact seq anchors and causal mechanisms.";

  return {
    episodes: sanitized,
    priorEpisodeUpdates,
    instinctGuidance,
    mode,
  };
}

function isTruncatedFragment(token: string): boolean {
  return token.includes("...") || token.endsWith("..") || token.length < 4;
}

/**
 * Extract generic high-signal technical anchors (hashes, paths, branches, task IDs, digests)
 * from a step card so Pass 2 cheap-model truncation never hides exact identifiers.
 */
function extractGenericCardIdentifiers(card: StepCard): string[] {
  const blob = [
    ...card.userExcerpts.map((u) => u.fullText),
    card.assistantText,
    ...card.toolCalls.map((t) => t.rawArguments),
    ...card.ptcDispatches.map((p) => `${p.rawArguments ?? ""}\n${p.fullOutput}`),
    ...card.toolOutputs.map((o) => o.fullText),
  ].join("\n");

  const ids = new Set<string>();
  for (const s of (blob.match(/\b[0-9a-f]{64}\b/g) ?? []).slice(0, 3)) {
    ids.add(`sha256:${s}`);
  }
  for (const h of (blob.match(/\b[0-9a-f]{7,40}\b/g) ?? []).slice(0, 12)) {
    if (/[a-f]/.test(h) && /[0-9]/.test(h)) ids.add(h);
  }
  for (const p of (blob.match(/(?:\/[\w.@:-]+){2,}/g) ?? []).slice(0, 8)) {
    if (!isTruncatedFragment(p)) ids.add(p);
  }
  for (const b of (blob.match(/\btask\/[a-zA-Z0-9._/-]+|#[a-zA-Z0-9_-]+:\S+|#[0-9]+\b/g) ?? []).slice(0, 8)) {
    if (!isTruncatedFragment(b)) ids.add(b);
  }
  return [...ids].slice(0, 14);
}

/**
 * Format rich step-card material for Cold Pass 2 episode summarization or instinct distillation,
 * dynamically sizing per-card budget so EVERY card from start to end of the bucket is included
 * (never cutting off the final deliverable/handover tail of a long episode, and preserving full
 * bounded PTC `rawArguments` for writes, task replies, and subagent prompts!).
 *
 * `mode: "instinct"` (M2) widens the per-surface bounds, preserves rule-bearing lines when a long
 * output must be truncated, renders direct tool-call arguments (e.g. `write`/`edit` content), and
 * surfaces the card's constraint / scope-premise hints so the distiller sees every rule a card
 * carries — not only the head of its first payload.
 */
function formatCardsForPass2(
  cards: readonly StepCard[],
  maxTotalTokens = 44_000,
  mode: "episode" | "instinct" = "episode",
  technicalAnchorCardIds?: ReadonlySet<string>,
): string {
  if (cards.length === 0) return "(no cards)";
  const instinctMode = mode === "instinct";
  const perCardBudget = Math.max(
    140,
    Math.min(instinctMode ? 7_500 : 6_000, Math.floor((maxTotalTokens - 600) / cards.length)),
  );
  const chunks: string[] = [];

  const ruleBound = (text: string, budget: number, seq: number): string =>
    instinctMode
      ? boundHeadTailWithRules(text, budget, CONSTRAINT_CUE_RE, seq).text
      : boundHeadTail(text, budget, seq).text;

  for (const card of cards) {
    const isTech = technicalAnchorCardIds?.has(card.cardId) === true;
    const parts: string[] = [
      `### ${card.cardId} (turn=${card.turn}, step=${card.step}, seq=${card.seqRange.start}..${card.seqRange.end}${card.hasError ? ", ERROR" : ""}${isTech ? ", TECH-ANCHOR" : ""})`,
    ];
    for (const u of card.userExcerpts) {
      const b = ruleBound(u.fullText, Math.min(instinctMode ? 1_200 : 800, perCardBudget), u.seq);
      parts.push(`USER[${u.sourceKind} seq=${u.seq}]: ${b}`);
    }
    if (card.assistantText.length > 0) {
      const b = ruleBound(
        card.assistantText,
        Math.min(instinctMode ? 900 : isTech ? 1_000 : 750, perCardBudget),
        card.seqRange.start,
      );
      parts.push(`ASSISTANT: ${b}`);
    }
    // Direct (non-PTC) tool calls carry `write`/`edit` content and command lines whose full
    // arguments hold rules and mechanisms the 240-char preview hides (design/16 P0-2: scale
    // dynamically with perCardBudget rather than clamping at 500 tokens).
    const argCap = Math.min(
      instinctMode ? 900 : Math.max(800, Math.floor(perCardBudget * (isTech ? 0.5 : 0.4))),
      perCardBudget,
    );
    for (const tc of card.toolCalls) {
      if (tc.rawArguments.length <= tc.argsPreview.length + 24) continue;
      const b = ruleBound(tc.rawArguments, argCap, tc.seq);
      parts.push(`CALL[seq=${tc.seq} ${tc.name}]: args=${b}`);
    }
    if (card.ptcDispatches.length > 0) {
      const ptcSlice = card.ptcDispatches.slice(0, 8);
      const perPtcBudget = Math.max(120, Math.floor((perCardBudget * 0.85) / ptcSlice.length));
      for (const p of ptcSlice) {
        const rawArgs = p.rawArguments && p.rawArguments.length > 0 ? p.rawArguments : p.argsPreview;
        const smallOutput = p.fullOutput.trim().length < 240;
        const argBudget = smallOutput
          ? Math.min(instinctMode ? 3_200 : 2_600, Math.floor(perPtcBudget * 0.82))
          : Math.min(instinctMode ? 1_600 : 1_200, Math.floor(perPtcBudget * 0.45));
        const outBudget = Math.max(60, Math.min(instinctMode ? 1_600 : 1_200, perPtcBudget - argBudget));
        const argB = ruleBound(rawArgs, argBudget, p.seq);
        const outB = ruleBound(p.fullOutput, outBudget, p.seq);
        parts.push(
          `PTC[seq=${p.seq} ${p.name}${p.isError ? " ERR" : ""}]: args=${argB} => ${outB}`,
        );
      }
    }
    // design/16 P0-2: dynamic non-error tool-output budget scaled with perCardBudget and
    // boosted for technicalAnchor cards so disassembly/.rodata/source dumps are never starved.
    const maxOutputs = instinctMode || isTech ? 6 : 4;
    const nonErrorOutCap = instinctMode
      ? Math.min(900, perCardBudget)
      : isTech
        ? Math.min(Math.max(1_200, Math.floor(perCardBudget * 0.65)), 2_400, perCardBudget)
        : Math.min(Math.max(450, Math.floor(perCardBudget * 0.45)), perCardBudget);
    for (const o of card.toolOutputs.slice(0, maxOutputs)) {
      // Avoid duplicating large PTC outputs already rendered above unless it's an error or non-PTC call
      if (card.ptcDispatches.length > 0 && !o.isError) continue;
      const outBudget = o.isError
        ? Math.min(Math.max(300, Math.floor(perCardBudget * 0.35)), perCardBudget)
        : nonErrorOutCap;
      const b = ruleBound(o.fullText, outBudget, o.seq);
      parts.push(
        `TOOL_OUT[seq=${o.seq} ${o.toolName ?? "tool"}${o.isError ? " ERR" : ""}]: ${b}`,
      );
    }
    const hints = extractCardConstraintHints(card, instinctMode ? 4 : 2);
    if (hints.length > 0) {
      parts.push(`RULES: ${hints.join(" || ")}`);
    }
    const keyIds = extractGenericCardIdentifiers(card);
    if (keyIds.length > 0) {
      parts.push(`KEY_IDS: ${keyIds.join(", ")}`);
    }

    const block = ruleBound(parts.join("\n"), perCardBudget, card.seqRange.start);
    chunks.push(block);
  }

  return boundHeadTail(chunks.join("\n\n"), maxTotalTokens).text;
}

function extractRegexAnchorsFromCards(cards: readonly StepCard[]): string[] {
  const anchors = new Set<string>();
  const worktreeRoots: string[] = [];
  const branches: string[] = [];
  const sha256s: string[] = [];
  const urls: string[] = [];
  const uris: string[] = [];
  const filePaths: string[] = [];
  for (const card of cards) {
    // Only scan non-truncated full payloads (never `argsPreview`!) so truncated `...` paths never leak into anchors.
    const blob = [
      ...card.userExcerpts.map((u) => u.fullText),
      card.assistantText,
      ...card.toolCalls.map((t) => t.rawArguments),
      ...card.ptcDispatches.map((p) => `${p.rawArguments ?? ""}\n${p.fullOutput}`),
      ...card.toolOutputs.map((o) => o.fullText),
    ].join("\n");

    for (const s of (blob.match(/\b[0-9a-f]{64}\b/g) ?? []).slice(0, 4)) sha256s.push(`sha256:${s}`);
    for (const w of (blob.match(/\/(?:tmp|var\/tmp)\/[a-zA-Z0-9._-]+/g) ?? []).slice(0, 6)) {
      const clean = w.replace(/[.,;:)"'`]+$/, "");
      if (!isTruncatedFragment(clean)) worktreeRoots.push(clean);
    }
    for (const br of (blob.match(/task\/[a-zA-Z0-9._/-]+/g) ?? []).slice(0, 4)) {
      const clean = br.replace(/[.,;:)"'`]+$/, "");
      if (!isTruncatedFragment(clean)) branches.push(clean);
    }
    // M2 exact mechanisms: proxied URLs with explicit port, `file:` / query URIs (e.g. read-only
    // DB opens), and absolute paths with a file extension — the identifiers a cheap summarizer
    // most often softens into a bare directory.
    for (const u of (blob.match(/\bhttps?:\/\/[\w.-]+:\d+(?:\/[\w./-]*)?/g) ?? []).slice(0, 2)) {
      urls.push(u.replace(/[.,;:)"'`]+$/, ""));
    }
    for (const u of (blob.match(/\bfile:[^\s"'`)\\]+/g) ?? []).slice(0, 2)) {
      uris.push(u.replace(/[.,;:)"'`]+$/, ""));
    }
    for (const p of (
      blob.match(/(?:\/[\w.@-]+){2,}\.[a-z0-9]{1,8}(?:\?[a-z0-9_]+=[a-z0-9_]+)?/g) ?? []).slice(0, 6)
    ) {
      const clean = p.replace(/[.,;:)"'`]+$/, "");
      if (!isTruncatedFragment(clean) && !clean.includes("...")) filePaths.push(clean);
    }
  }
  // Priority order keeps the highest-signal exact identifiers first; later stages bound the list.
  for (const s of sha256s) anchors.add(s);
  for (const w of worktreeRoots) anchors.add(w);
  for (const b of branches) anchors.add(b);
  for (const u of urls.slice(0, 3)) anchors.add(u);
  for (const u of uris.slice(0, 3)) anchors.add(u);
  for (const p of filePaths.slice(0, 8)) anchors.add(p);
  return [...anchors].slice(0, 24);
}

function computeSeqRanges(cards: readonly StepCard[]): SeqRange[] {
  if (cards.length === 0) return [];
  const sorted = [...cards].sort((a, b) => a.seqRange.start - b.seqRange.start);
  const ranges: SeqRange[] = [];
  for (const c of sorted) {
    const prev = ranges[ranges.length - 1];
    if (prev && c.seqRange.start <= prev.end + 15) {
      prev.end = Math.max(prev.end, c.seqRange.end);
    } else {
      ranges.push({ start: c.seqRange.start, end: c.seqRange.end });
    }
  }
  return ranges;
}

/**
 * WS8a rollback (k=3 arbitration, `worklog/evidence/ac193334/l2-ws6/arbitration-k3.md`):
 * a short closed episode whose entire content is one decision-carrying event is exempt from
 * one-line collapsing — collapsing it to a bare pointer erases the operative decision the
 * checkpoint is the only resident of. Long closed episodes stay one-line pointers. The same
 * predicate governs the deterministic decay in `decayClosedSummary` (seq ranges only, since
 * card counts do not survive into the checkpoint merge path).
 */
export function isSmallClosedEpisode(seqRanges: readonly SeqRange[]): boolean {
  const totalSeqs = seqRanges.reduce((n, r) => n + (r.end - r.start + 1), 0);
  return seqRanges.length <= 2 && totalSeqs <= 12;
}

function parseEpisodeSummaryResponse(
  rawText: string,
  def: EpisodeDefinition,
  bucketCards: readonly StepCard[],
): {
  episode: EpisodeRecord;
  crossEpisodeDependencies: string[];
  activeNextSteps: string[];
  extraNotes: ExtraNoteRecord[];
  workingFacts: WorkingFactRecord[];
} {
  const parsed = extractJsonObject(rawText);
  const maxTurn = bucketCards.reduce((m, c) => Math.max(m, c.turn), 0);
  const seqRanges = computeSeqRanges(bucketCards);
  const defaultSeq = bucketCards[bucketCards.length - 1]?.seqRange.start ?? 0;
  const regexAnchors = extractRegexAnchorsFromCards(bucketCards);

  if (!parsed) {
    return {
      episode: {
        id: def.id,
        title: def.title,
        status: def.status === "closed" ? "closed" : "open",
        summary: boundHeadTail(rawText.trim() || def.inclusionCriteria, 220).text,
        anchors: regexAnchors,
        seqRanges,
        lastUpdatedTurn: maxTurn,
      },
      crossEpisodeDependencies: [],
      activeNextSteps: [],
      extraNotes: [],
      workingFacts: [],
    };
  }

  const rawStatus = String(parsed["status"] ?? def.status).toLowerCase();
  const status = rawStatus === "closed" ? "closed" : "open";
  const summary =
    typeof parsed["summary"] === "string" && parsed["summary"].trim().length > 0
      ? parsed["summary"].trim()
      : def.inclusionCriteria;
  const llmAnchors = Array.isArray(parsed["anchors"])
    ? parsed["anchors"]
        .map((a) => String(a).trim())
        .filter((a) => a.length > 0 && !isTruncatedFragment(a))
    : [];
  const crossEpisodeDependencies = Array.isArray(parsed["crossEpisodeDependencies"])
    ? parsed["crossEpisodeDependencies"].map((s) => String(s).trim()).filter(Boolean)
    : [];
  const activeNextSteps = Array.isArray(parsed["activeNextSteps"])
    ? parsed["activeNextSteps"].map((s) => String(s).trim()).filter(Boolean)
    : [];

  // Deduplicate redundant short hex prefixes when the full 40-char SHA is already present,
  // and (iteration-3) bare hex truncations when the full dashed UUID is co-listed — the
  // general SHA rule missed dashed UUIDs because 36 chars isn't the 40-hex shape.
  const combinedAnchors = dedupeUuidPrefixedAnchors(
    orderAnchorsByDistinctiveness([...new Set([...llmAnchors, ...regexAnchors])]),
  );
  const fullHexes = combinedAnchors.filter((a) => /^[0-9a-f]{40}$/i.test(a));
  const cleanAnchors = combinedAnchors
    .filter((a) => {
      if (/^[0-9a-f]{7,12}$/i.test(a) && fullHexes.some((f) => f.toLowerCase().startsWith(a.toLowerCase()))) {
        return false;
      }
      return true;
    })
    .slice(0, 28);

  return {
    episode: {
      id: def.id,
      title:
        typeof parsed["title"] === "string" && parsed["title"].trim()
          ? parsed["title"].trim()
          : def.title,
      status,
      summary,
      anchors: cleanAnchors,
      seqRanges,
      lastUpdatedTurn: maxTurn,
    },
    crossEpisodeDependencies,
    activeNextSteps,
    extraNotes: parseExtraNoteItems(parsed["extraNotes"], maxTurn),
    workingFacts: parseWorkingFactItems(parsed["workingFacts"], def.id, defaultSeq, maxTurn),
  };
}

function parseWorkingFactItems(
  raw: unknown,
  defaultEpisodeId: string | undefined,
  defaultSeq: number,
  turn: number,
): WorkingFactRecord[] {
  if (!Array.isArray(raw)) return [];
  const validKinds = new Set<WorkingFactKind>(["value", "pointer"]);
  const validStatuses = new Set<WorkingFactEpistemicStatus>([
    "verified",
    "measured",
    "derived",
    "falsified",
    "hypothesis",
  ]);
  const validTiers = new Set<ReDerivationTier>(["high", "medium", "low"]);
  const out: WorkingFactRecord[] = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const subject = String(rec["subject"] ?? "").replace(/\s+/g, " ").trim();
    const claim = String(rec["claim"] ?? "").replace(/\s+/g, " ").trim();
    if (!subject || !claim) continue;
    const rawKind = String(rec["kind"] ?? "value").toLowerCase() as WorkingFactKind;
    const kind: WorkingFactKind = validKinds.has(rawKind) ? rawKind : "value";
    const location =
      typeof rec["location"] === "string" && rec["location"].trim().length > 0
        ? rec["location"].replace(/\s+/g, " ").trim()
        : undefined;
    const rawStatus = String(rec["epistemicStatus"] ?? "derived").toLowerCase() as WorkingFactEpistemicStatus;
    const epistemicStatus: WorkingFactEpistemicStatus = validStatuses.has(rawStatus)
      ? rawStatus
      : "derived";
    const verifyHandle =
      typeof rec["verifyHandle"] === "string" && rec["verifyHandle"].trim().length > 0
        ? rec["verifyHandle"].replace(/\s+/g, " ").trim()
        : undefined;
    const sourceSeq =
      typeof rec["sourceSeq"] === "number" && Number.isFinite(rec["sourceSeq"])
        ? rec["sourceSeq"]
        : typeof rec["anchorSeq"] === "number" && Number.isFinite(rec["anchorSeq"])
          ? rec["anchorSeq"]
          : defaultSeq;
    const producedByEpisode =
      typeof rec["producedByEpisode"] === "string" && rec["producedByEpisode"].trim().length > 0
        ? rec["producedByEpisode"].trim()
        : defaultEpisodeId;
    const activeForEpisodes = Array.isArray(rec["activeForEpisodes"])
      ? rec["activeForEpisodes"].map((e) => String(e).trim()).filter(Boolean)
      : producedByEpisode
        ? [producedByEpisode]
        : undefined;
    const rawTier = String(rec["reDerivationTier"] ?? "").toLowerCase() as ReDerivationTier;
    const reDerivationTier = validTiers.has(rawTier) ? rawTier : undefined;
    out.push({
      id: "FACT-00",
      subject,
      kind: kind === "pointer" && !location ? "value" : kind,
      claim,
      ...(location !== undefined ? { location } : {}),
      epistemicStatus,
      ...(verifyHandle !== undefined ? { verifyHandle } : {}),
      sourceSeq,
      ...(producedByEpisode !== undefined ? { producedByEpisode } : {}),
      ...(activeForEpisodes && activeForEpisodes.length > 0 ? { activeForEpisodes } : {}),
      ...(reDerivationTier !== undefined ? { reDerivationTier } : {}),
      lastConfirmedTurn: turn,
    });
  }
  return out;
}

function parseExtraNoteItems(raw: unknown, turn: number): ExtraNoteRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: ExtraNoteRecord[] = [];
  for (const item of raw.slice(0, 4)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const topic = String(rec["topic"] ?? "").replace(/\s+/g, " ").trim();
    const content = String(rec["content"] ?? "").replace(/\s+/g, " ").trim();
    if (!topic || !content) continue;
    const anchorSeq =
      typeof rec["anchorSeq"] === "number" && Number.isFinite(rec["anchorSeq"])
        ? rec["anchorSeq"]
        : undefined;
    out.push({
      id: "NOTE-00",
      topic,
      content,
      ...(anchorSeq !== undefined ? { anchorSeq } : {}),
      lastConfirmedTurn: turn,
    });
  }
  return out;
}

/** Full searchable payload of a card, used to verify that model-emitted `exactRefs` are verbatim. */
function cardPayloadBlob(card: StepCard): string {
  return [
    ...card.userExcerpts.map((u) => u.fullText),
    card.assistantText,
    ...card.toolCalls.map((t) => t.rawArguments),
    ...card.ptcDispatches.map((p) => `${p.rawArguments ?? ""}\n${p.fullOutput}`),
    ...card.toolOutputs.map((o) => o.fullText),
  ].join("\n");
}

export interface ExactRefVerification {
  verified: string[];
  rejected: number;
}

/**
 * M2 mechanism fidelity: keep only `exactRefs` that appear VERBATIM in the anchored card's
 * payload (so a mechanism — command, URI, path, version — is never model-invented), bounded to
 * three per instinct. When no card resolves for the anchor, refs are kept as-is (the anchor may
 * live outside the current span) but counted as unverified only when they look truncated.
 */
export function verifyExactRefs(
  refs: unknown,
  anchoredCard: StepCard | undefined,
): ExactRefVerification {
  if (!Array.isArray(refs)) return { verified: [], rejected: 0 };
  const list = refs
    .map((r) => (typeof r === "string" ? r.trim() : ""))
    .filter((r) => r.length > 0 && r.length <= 200);
  if (list.length === 0) return { verified: [], rejected: 0 };
  if (!anchoredCard) {
    const ok = list.filter((r) => !r.includes("...") && !r.includes("…"));
    return { verified: [...new Set(ok)].slice(0, 3), rejected: list.length - ok.length };
  }
  const blob = cardPayloadBlob(anchoredCard);
  const norm = (t: string): string => t.replace(/\s+/g, " ").trim();
  const blobNorm = norm(blob);
  const verified: string[] = [];
  let rejected = 0;
  for (const r of list) {
    const rn = norm(r);
    const hit = blob.includes(r) || blobNorm.includes(rn) || blob.includes(rn.replace(/^["'`]|["'`]$/g, ""));
    if (hit) verified.push(r);
    else rejected++;
  }
  return { verified: [...new Set(verified)].slice(0, 3), rejected };
}

function parseInstinctItems(
  rawItems: unknown,
  defaultTurn: number,
  idPrefix: string,
  seqToTurn?: (seq: number) => number | undefined,
  seqToCard?: (seq: number) => StepCard | undefined,
  refStats?: { verified: number; rejected: number },
): InstinctRecord[] {
  if (!Array.isArray(rawItems)) return [];
  const records: InstinctRecord[] = [];
  let idx = 0;
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const trigger = String(rec["trigger"] ?? "").trim();
    const reflex = String(rec["reflex"] ?? "").trim();
    const why = String(rec["why"] ?? "").trim();
    if (!trigger || !reflex) continue;

    idx++;
    const rawScope = String(rec["scope"] ?? "session").toLowerCase();
    const scope: InstinctScope =
      rawScope === "user" || rawScope === "repo/env" ? rawScope : "session";
    const anchorSeq =
      typeof rec["anchorSeq"] === "number" && Number.isFinite(rec["anchorSeq"])
        ? rec["anchorSeq"]
        : typeof rec["seq"] === "number" && Number.isFinite(rec["seq"])
          ? rec["seq"]
          : undefined;
    const id = `${idPrefix}-${String(idx).padStart(2, "0")}`;
    const resolvedTurn =
      (anchorSeq !== undefined ? seqToTurn?.(anchorSeq) : undefined) ?? defaultTurn;

    const entry: InstinctRecord = {
      id,
      trigger,
      reflex,
      why: why || "Observed in session evidence.",
      scope,
      lastConfirmedTurn: resolvedTurn,
    };
    // Iteration-2 scope lint: a schema-side universality declaration is preserved so the
    // post-Pass-2 ingress lint can fold it into the sentence as the exact marker — the
    // marker must live in the line text, not the scope metadata, to satisfy INV-03.
    if (declaresUniversalityInScopeField(rawScope)) {
      entry.scopeUniversalDeclared = true;
    }
    if (anchorSeq !== undefined) {
      entry.anchorSeq = anchorSeq;
    } else if (rec["provisional"] === true || idPrefix === "INST-H2") {
      entry.provisional = true;
    }
    if (typeof rec["category"] === "string" && rec["category"].trim()) {
      entry.category = rec["category"].trim();
    }
    // M2 anti-dogma: premise / release condition are kept as written (collapsed to one line).
    const appliesWhile = String(rec["appliesWhile"] ?? rec["premise"] ?? "").replace(/\s+/g, " ").trim();
    if (appliesWhile && !/^(?:n\/a|none|-|unscoped|always applies)\??$/i.test(appliesWhile)) {
      entry.appliesWhile = trimAtBoundary(appliesWhile, MAX_APPLIES_WHILE_CHARS);
    }
    const recheckWhen = String(rec["recheckWhen"] ?? rec["releaseCondition"] ?? "").replace(/\s+/g, " ").trim();
    if (recheckWhen && !/^(?:n\/a|none|-|never)\??$/i.test(recheckWhen)) {
      entry.recheckWhen = trimAtBoundary(recheckWhen, MAX_RECHECK_WHEN_CHARS);
    }
    // M2 mechanism fidelity: verbatim refs verified against the anchored card payload.
    const refs = verifyExactRefs(rec["exactRefs"], anchorSeq !== undefined ? seqToCard?.(anchorSeq) : undefined);
    if (refs.verified.length > 0) entry.exactRefs = refs.verified;
    if (refStats) {
      refStats.verified += refs.verified.length;
      refStats.rejected += refs.rejected;
    }
    records.push(entry);
  }
  return records;
}

function parseInstinctsResponse(
  rawText: string,
  defaultTurn: number,
  chunkIdx = 0,
  seqToTurn?: (seq: number) => number | undefined,
  seqToCard?: (seq: number) => StepCard | undefined,
  refStats?: { verified: number; rejected: number },
): InstinctRecord[] {
  const parsed = extractJsonObject(rawText);
  if (!parsed) return [];
  return parseInstinctItems(
    parsed["instincts"],
    defaultTurn,
    `INST-C${chunkIdx + 1}`,
    seqToTurn,
    seqToCard,
    refStats,
  );
}

/**
 * Inspect an LLM JSON output (Hot Pass 2 or Pass 3) for any attempted deletion or
 * softening of JEV-pinned hard constraints (`p >= 0.85`). Returns count of rejected mutations.
 */
export function countBlockedPinMutations(
  parsed: Record<string, unknown> | undefined,
  immutablePins: readonly PinnedConstraint[],
): number {
  if (!parsed || immutablePins.length === 0) return 0;
  let blocked = 0;

  // 1. Explicit drop/remove request fields
  for (const dropField of [
    "dropPinnedConstraintIds",
    "removePinnedConstraintIds",
    "removedPinnedConstraintIds",
  ]) {
    const arr = parsed[dropField];
    if (Array.isArray(arr)) {
      for (const id of arr) {
        if (immutablePins.some((p) => p.id === String(id))) {
          blocked++;
        }
      }
    }
  }

  // 2. Attempted overwrite or deletion via `pinnedConstraints`
  if (Array.isArray(parsed["pinnedConstraints"])) {
    const returnedById = new Map<string, Record<string, unknown>>();
    for (const item of parsed["pinnedConstraints"]) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const id = String(rec["id"] ?? "");
        if (id) returnedById.set(id, rec);
      }
    }
    for (const pin of immutablePins) {
      const returned = returnedById.get(pin.id);
      if (!returned) {
        blocked++;
      } else if (typeof returned["text"] === "string" && returned["text"].trim() !== pin.text.trim()) {
        blocked++;
      }
    }
  }

  // 3. Attempted omission via `pinnedConstraintIds`
  if (Array.isArray(parsed["pinnedConstraintIds"])) {
    const keptIds = new Set(parsed["pinnedConstraintIds"].map((x) => String(x)));
    for (const pin of immutablePins) {
      if (!keptIds.has(pin.id)) {
        blocked++;
      }
    }
  }

  return blocked;
}

interface ParsedHotPass2Response {
  episodes: EpisodeRecord[];
  instincts: InstinctRecord[];
  crossEpisodeDependencies: string[];
  activeNextSteps: string[];
  extraNotes: ExtraNoteRecord[];
  workingFacts: WorkingFactRecord[];
  blockedPinMutations: number;
  parsedOk: boolean;
  nextStepsDroppedClosed: number;
}

function parseHotPass2Response(
  rawText: string,
  ontology: Pass0Ontology,
  scan: Pass1ScanResult,
  cardsById: ReadonlyMap<string, StepCard>,
  immutablePins: readonly PinnedConstraint[],
  currentTurn: number,
  seqToCard?: (seq: number) => StepCard | undefined,
  refStats?: { verified: number; rejected: number },
): ParsedHotPass2Response {
  const parsed = extractJsonObject(rawText);
  if (!parsed) {
    return {
      episodes: [],
      instincts: [],
      crossEpisodeDependencies: [],
      activeNextSteps: [],
      extraNotes: [],
      workingFacts: [],
      blockedPinMutations: 0,
      parsedOk: false,
      nextStepsDroppedClosed: 0,
    };
  }

  const blockedPinMutations = countBlockedPinMutations(parsed, immutablePins);
  const defById = new Map(ontology.episodes.map((e) => [e.id, e]));

  const episodes: EpisodeRecord[] = [];
  if (Array.isArray(parsed["episodes"])) {
    for (const item of parsed["episodes"]) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = String(rec["id"] ?? "").trim();
      if (!id) continue;
      const def = defById.get(id);
      const bucketIds = scan.episodeBuckets.get(id) ?? [];
      const bucketCards = bucketIds
        .map((cid) => cardsById.get(cid))
        .filter((c): c is StepCard => c !== undefined);
      const seqRanges = computeSeqRanges(bucketCards);
      const regexAnchors = extractRegexAnchorsFromCards(bucketCards);
      const llmAnchors = Array.isArray(rec["anchors"])
        ? rec["anchors"]
            .map((a) => String(a).trim())
            .filter((a) => a.length > 0 && !isTruncatedFragment(a))
        : [];
      const rawStatus = String(rec["status"] ?? def?.status ?? "open").toLowerCase();
      const status = rawStatus === "closed" ? "closed" : "open";
      // Skip empty closed episodes that matched 0 cards in Stage 1B (avoid `seq none, lastUpdatedTurn: 0` ghosts).
      if (status === "closed" && seqRanges.length === 0) continue;
      const summary =
        typeof rec["summary"] === "string" && rec["summary"].trim().length > 0
          ? rec["summary"].trim()
          : def?.inclusionCriteria ?? "";
      const maxTurn = bucketCards.reduce((m, c) => Math.max(m, c.turn), 0);

      episodes.push({
        id,
        title:
          typeof rec["title"] === "string" && rec["title"].trim().length > 0
            ? rec["title"].trim()
            : def?.title ?? id,
        status,
        summary,
        // Prefer the session model's clean episode-scoped anchors; only append regex anchors if LLM returned very few
        anchors: orderAnchorsByDistinctiveness(
          llmAnchors.length >= 4
            ? [...new Set(llmAnchors)]
            : [...new Set([...llmAnchors, ...regexAnchors])],
        ).slice(0, 32),
        seqRanges,
        lastUpdatedTurn: maxTurn,
      });
    }
  }

  const instincts = parseInstinctItems(parsed["instincts"], currentTurn, "INST-H2", undefined, seqToCard, refStats);
  const crossEpisodeDependencies = Array.isArray(parsed["crossEpisodeDependencies"])
    ? parsed["crossEpisodeDependencies"].map((s) => String(s).trim()).filter(Boolean)
    : [];
  const statusById = (episodeId: string): EpisodeRecord["status"] | undefined => {
    const fromResp = episodes.find((e) => e.id === episodeId)?.status;
    if (fromResp) return fromResp;
    const transition = ontology.priorEpisodeUpdates.find((u) => u.id === episodeId)?.status;
    if (transition === "closed") return "closed";
    if (transition === "reopened") return "open";
    return undefined;
  };
  const next = parseScopedNextSteps(parsed["activeNextSteps"], statusById);

  return {
    episodes,
    instincts,
    crossEpisodeDependencies,
    activeNextSteps: next.steps,
    extraNotes: parseExtraNoteItems(parsed["extraNotes"], currentTurn),
    workingFacts: parseWorkingFactItems(
      parsed["workingFacts"],
      episodes.find((e) => e.status === "open")?.id ?? episodes[0]?.id,
      0,
      currentTurn,
    ),
    blockedPinMutations,
    parsedOk: episodes.length > 0 || instincts.length > 0,
    nextStepsDroppedClosed: next.droppedClosed,
  };
}

function parsePass3Delta(
  rawText: string,
  immutablePins: readonly PinnedConstraint[],
): { delta: Pass3Delta; blockedPinMutations: number } {
  const parsed = extractJsonObject(rawText);
  if (!parsed) {
    return {
      delta: {
        emergentInstincts: [],
        crossEpisodeDependencies: [],
        activeNextSteps: [],
      },
      blockedPinMutations: 0,
    };
  }

  const blockedPinMutations = countBlockedPinMutations(parsed, immutablePins);
  const emergentInstincts: Pass3Delta["emergentInstincts"] = [];
  if (Array.isArray(parsed["emergentInstincts"])) {
    for (const item of parsed["emergentInstincts"]) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const trigger = String(rec["trigger"] ?? "").trim();
      const reflex = String(rec["reflex"] ?? "").trim();
      const why = String(rec["why"] ?? "").trim();
      if (!trigger || !reflex) continue;

      const anchorSeq =
        typeof rec["anchorSeq"] === "number" && Number.isFinite(rec["anchorSeq"])
          ? rec["anchorSeq"]
          : undefined;
      const rawScope = String(rec["scope"] ?? "session").toLowerCase();
      const scope: InstinctScope =
        rawScope === "user" || rawScope === "repo/env" ? rawScope : "session";

      const entry: Pass3Delta["emergentInstincts"][number] = {
        trigger,
        reflex,
        why: why || "Identified during hot-cache calibration.",
        scope,
      };
      if (anchorSeq !== undefined) {
        entry.anchorSeq = anchorSeq;
      } else {
        entry.provisional = true;
      }
      const appliesWhile = String(rec["appliesWhile"] ?? "").replace(/\s+/g, " ").trim();
      if (appliesWhile && !/^(?:n\/a|none|-)\??$/i.test(appliesWhile)) {
        entry.appliesWhile = trimAtBoundary(appliesWhile, MAX_APPLIES_WHILE_CHARS);
      }
      const recheckWhen = String(rec["recheckWhen"] ?? "").replace(/\s+/g, " ").trim();
      if (recheckWhen && !/^(?:n\/a|none|-|never)\??$/i.test(recheckWhen)) {
        entry.recheckWhen = trimAtBoundary(recheckWhen, MAX_RECHECK_WHEN_CHARS);
      }
      emergentInstincts.push(entry);
    }
  }

  const crossEpisodeDependencies = Array.isArray(parsed["crossEpisodeDependencies"])
    ? parsed["crossEpisodeDependencies"].map((s) => String(s).trim()).filter(Boolean)
    : [];
  const activeNextSteps = Array.isArray(parsed["activeNextSteps"])
    ? parsed["activeNextSteps"].map((s) => String(s).trim()).filter(Boolean)
    : [];

  return {
    delta: {
      emergentInstincts,
      crossEpisodeDependencies,
      activeNextSteps,
    },
    blockedPinMutations,
  };
}

/**
 * Parse `activeNextSteps` entries that may be plain strings OR `{episodeId, step}` objects.
 * Entries bound to a CLOSED episode are dropped (their approval/verification targets are no
 * longer active); untagged strings pass through for backward compatibility.
 */
export function parseScopedNextSteps(
  raw: unknown,
  episodeStatus: (episodeId: string) => EpisodeRecord["status"] | undefined,
): { steps: string[]; droppedClosed: number } {
  if (!Array.isArray(raw)) return { steps: [], droppedClosed: 0 };
  const steps: string[] = [];
  let droppedClosed = 0;
  for (const item of raw) {
    if (typeof item === "string") {
      const t = item.trim();
      if (t) steps.push(t);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const step = String(rec["step"] ?? rec["text"] ?? "").trim();
    if (!step) continue;
    const episodeId = String(rec["episodeId"] ?? "").trim();
    if (episodeId && episodeStatus(episodeId) === "closed") {
      droppedClosed++;
      continue;
    }
    steps.push(step);
  }
  return { steps, droppedClosed };
}

/** Per-episode JSON contract shared by Cold episode summaries and the Hot synthesis prompt. */
const NEXT_STEP_SCHEMA_HINT =
  '"activeNextSteps":[{"episodeId":"<OPEN episode id>","step":"concrete next action and verification target (which file, test, build, commit, or explicitly evidenced gate to verify)"}]';

/**
 * Anti-dogma contract text shared by every instinct-producing prompt (Hot Pass 2, Cold distillation,
 * Pass 3): record the premise a rule depends on and when to re-check it.
 */
const INSTINCT_PREMISE_RULES = [
  "SELF-SUFFICIENT CORES (required): the `trigger`/`reflex` sentence alone must let the reader act correctly — fold the disambiguating condition INLINE into it (e.g. the workspace/file path, binary/module, build/runtime version, host, or — only when evidenced — channel/handle the rule is scoped to), so the rule reads correctly even when its annotations are trimmed. One instinct = one complete reflex sentence, not a core plus mandatory footnotes.",
  "SCOPE IN THE CORE (required): every instinct's `trigger` (or `reflex`) names its scope surface INSIDE the sentence as a concrete, addressable token of one of these shapes: an absolute or ~/ workspace/file/directory path (/app/src/parser.c, ~/project/Makefile), a /dev/ device node, a .service unit, a concrete host name as the evidence names it (buildbox-2.local — never \"this box\"/\"this server\"/\"the host\"), or — ONLY when explicitly present in the session evidence — a #channel/#task or dm:@user/task:@user handle. \"on this server\", \"in this repo\", or a bare person name: NOT scope. A rule written with no concrete scope token is read as applying to every host, workspace, and task, which is how rules contaminate unrelated work. ONLY record approval gates, multi-agent handles, or linked worktree dependencies when explicitly present in the session evidence — NEVER invent owner/lead approval gates, dm:@ handles, worktrees, or virtualenvs in single-agent sessions. Only when NO addressable scope token exists anywhere in the evidence — a genuinely universal rule learned under no particular path, host, device, or handle — the sentence carries the explicit marker `scope:everywhere` (exactly that literal) so the reader knows the universality is declared, not accidental. Rewrite patterns (wrong -> right): \"When compiling the parser\" -> \"When compiling /app/src/parser.c\"; \"When running tests in the repo\" -> \"When running tests in /app/tests\"; \"When checking integer overflow in C loops\" -> \"When checking integer overflow in C loops — scope:everywhere\". Never leave the scope only in `appliesWhile` — annotations are trimmed before cores, and scope that lives only there disappears first. Never cite a `seq N` inside the trigger/reflex text — the line's header already carries the anchor seq; any in-line citation duplicates it.",
  "ANTI-DOGMA (required): for every rule tied to a path, file/module, build/compiler config, dependency version, host, runtime state, tool setup, or an explicitly evidenced gate, record `appliesWhile` = the premise that must currently hold in ONE short clause (<= 80 chars, e.g. \"uv.lock in /app still pins <dep> <version>\", \"binary built with -O0\") and `recheckWhen` = the concrete change that should trigger re-checking the premise or retiring the rule in ONE short clause (<= 70 chars, e.g. \"lockfile bumped\", \"compiler flag changed or upstream fixed\"). Environment-dependent rules — rules whose correctness depends on MUTABLE external state (a pinned dependency version, a lockfile, a build flag, an upstream config, a live service, a runtime availability) — MUST carry both clauses even when the rule's reflex itself reads as unconditional: the premise pair is the rule's death boundary, and a rule without one gets applied after its premise died (e.g. a lockfile gets bumped, nothing in the checkpoint says the rule expired, and the consumer keeps refusing). Omitting `recheckWhen` for an environment-dependent rule is a defect. Genuinely stateless norms (e.g. code style preferences or general debugging discipline) keep omitting both — do not invent noise clauses for them. Never let either clause restate the trigger — it adds disambiguation or it is dropped.",
  "Never widen a scoped rule into a bare one: keep the path/version/host inside `trigger` or `appliesWhile`; never delete a rule to fix over-triggering.",
  "MECHANISM FIDELITY: `reflex` must keep the exact command / URI / path / version when the evidence gives one. Optionally add `exactRefs` (<= 3 short verbatim substrings copied from the card, e.g. the exact command line or URI) — invented refs are discarded.",
].join("\n");

function buildHotPass2SpotlightPrompt(
  ontology: Pass0Ontology,
  scan: Pass1ScanResult,
  cardsById: ReadonlyMap<string, StepCard>,
  priorManifest: CheckpointManifest,
  immutablePins: readonly PinnedConstraint[],
  span: ProjectedSpan,
  maxInstincts: number,
  extraNotes = false,
  workingFacts = false,
): string {
  const episodeLines = ontology.episodes.map((ep) => {
    const bucketIds = scan.episodeBuckets.get(ep.id) ?? [];
    const bucketCards = bucketIds
      .map((cid) => cardsById.get(cid))
      .filter((c): c is StepCard => c !== undefined);
    const ranges = computeSeqRanges(bucketCards);
    const seqRanges = ranges
      .map((r) => `${r.start}..${r.end}`)
      .join(", ");
    const smallTag =
      ep.status === "closed" && isSmallClosedEpisode(ranges) ? " SMALL-CLOSED" : "";
    return `- ${ep.id} (${ep.status}${smallTag}) "${ep.title}": ${bucketCards.length} kept cards [seqs: ${seqRanges || "none"}] — ${ep.inclusionCriteria}`;
  });

  const openEpisodeIds = ontology.episodes.filter((e) => e.status !== "closed").map((e) => e.id);

  // M2: every flagged seq is listed, highest-value first. Silent truncation previously hid
  // every card past 60 from the coverage checklist even though the warm prefix held them.
  const spotlightValue = (cid: string): number => {
    const card = cardsById.get(cid);
    const cls = scan.stage1B.get(cid);
    const s1a = scan.stage1A.get(cid);
    let value = (cls?.maxInstinctProb ?? 0) * 10;
    if (s1a?.keepValue === "critical") value += 8;
    if (cls?.isHardConstraintPin) value += 6;
    if (card) {
      const blob = cardPayloadBlob(card);
      if (/\b(credential|secret|token|password|api[_-]?key)\b/i.test(blob)) value += 5;
      if (/\b(approval|question card|forbidden|read-only|must not)\b/i.test(blob)) value += 3;
      if (
        immutablePins.some(
          (p) =>
            p.cardId === cid ||
            (card.seqRange.start <= p.seq && p.seq <= card.seqRange.end) ||
            (p.text.length >= 12 && cardPayloadBlob(card).includes(p.text.slice(0, 48))),
        )
      ) {
        value += 6;
      }
    }
    return value;
  };
  const instinctSpotlight = [...scan.instinctCardIds]
    .sort((a, b) => spotlightValue(b) - spotlightValue(a) || a.localeCompare(b))
    .map((cid) => {
    const card = cardsById.get(cid);
    const cls = scan.stage1B.get(cid);
    if (!card || !cls) return `- ${cid}`;
    const tags: string[] = [];
    if (cls.predicates.userCorrectionOrPushback >= 0.55) {
      tags.push(`corr=${cls.predicates.userCorrectionOrPushback.toFixed(2)}`);
    }
    if (cls.predicates.expectationViolationOrTrap >= 0.55) {
      tags.push(`trap=${cls.predicates.expectationViolationOrTrap.toFixed(2)}`);
    }
    if (cls.predicates.conditionalTradeoffHeuristic >= 0.55) {
      tags.push(`trade=${cls.predicates.conditionalTradeoffHeuristic.toFixed(2)}`);
    }
    if (cls.predicates.collaborationOrTasteSignal >= 0.55) {
      tags.push(`collab=${cls.predicates.collaborationOrTasteSignal.toFixed(2)}`);
    }
    if ((cls.technicalAnchorProb ?? 0) >= 0.7) {
      tags.push("verified-fact");
    }
    const hints = extractCardConstraintHints(card, 3);
    const hint = (
      hints.length > 0
        ? hints.join(" || ")
        : (
            card.userExcerpts[0]?.preview ||
            card.assistantText ||
            card.toolCalls.map((t) => t.name).join(",")
          )
    )
      .replace(/\s+/g, " ")
      .slice(0, 520);
    return `- ${cid} (seq ${card.seqRange.start}..${card.seqRange.end}, ep=${cls.episodeId}, ${tags.join(", ") || `p=${cls.maxInstinctProb.toFixed(2)}`}): ${hint}`;
  });

  const pinLines = immutablePins.map(
    (p) => `- [${p.id} @ seq ${p.seq}, p=${p.probability.toFixed(2)}] (IMMUTABLE): ${p.text.replace(/\s+/g, " ").slice(0, 180)}`,
  );

  const priorBlock =
    priorManifest.episodes.length > 0 || priorManifest.instincts.length > 0
      ? `Prior checkpoint: ${priorManifest.episodes.length} episodes (${priorManifest.episodes.map((e) => `${e.id}:${e.status}`).join(", ")}), ${priorManifest.instincts.length} prior instincts.`
      : "Prior checkpoint: (none — first compaction).";

  return [
    `Synthesize the two-track compaction checkpoint replacing seq ${span.span.start}..${span.span.end}.`,
    "You have the FULL live session context above in your warm prefix; use the JEV seq spotlight below as a coverage checklist so ZERO concrete anchors and ZERO buried session instincts are missed.",
    "",
    "Strict synthesis rules:",
    "1. EPISODES: For each episode below, write a crisp, factual summary (<= 180 words for open episodes; ONE dense factual line for CLOSED episodes — a closed episode is a concise reference pointer into history, never narrative prose — and the one line must name the operative decision or outcome plus key verified technical facts and its key token, not just the topic; episodes tagged SMALL-CLOSED are exempt: keep up to 4 short lines so the operative decision, its scope, verified facts, and reason stay legible). NEVER mark an episode `closed` while its work has unresolved errors, failing tests, active background processes, or unverified deliverables. In BOTH `open` and `closed` episode summaries, preserve concrete verified technical facts — decoded numeric constants (e.g. `.rodata` floats, magic numbers, memory addresses), formulas, ABI/syscall numbers, data layouts, compiler/build flags, and exact verified file/function specs — instead of collapsing technical or reverse-engineering episodes to vague one-line stubs. Populate `anchors` ONLY with non-truncated ADDRESSING identifiers belonging strictly to THAT episode (retain verified file/function/artifact/constant anchors on closed episodes when they represent reusable technical findings; never leak another episode's paths/branches into an episode's anchors). Each anchor must be a KEYWORD-RETRIEVABLE token: the exact string a reader would type into a history keyword search to land inside this episode's work — file/module paths, binaries, host names, task/issue ids, distinctive literals — NOT a bare seq number and NOT narrative paraphrase (the episode header already carries the seq ranges for drill-down; anchors exist to ignite keyword search). Prefer the DEEPEST specific path over its shallow parent when both exist:",
    "   - Exact workspace/file/module paths, built binaries/artifacts, key helper/script/config/plan file paths, verified function/symbol names, diagnostic commands (verbatim command lines, URLs, file: URIs), and — when present in the session — exact branch/checkout paths and issue/thread/subagent ids (dashed UUIDs like xxxxxxxx-xxxx-... are carried FULL-WIDTH, never truncated to their hex prefix; skip one-off per-message noise UUIDs, keep recurring thread/task/session UUIDs full-width)",
    "   - Commit SHAs at 7-12 chars (never a full 40-char SHA or SHA256 digest — the full value is recoverable in history and does not belong in this budget)",
    "   - ONLY record approval gates, multi-agent handles, or linked worktree dependencies when explicitly present in the session evidence — NEVER invent owner/lead approval gates, worktrees, or virtualenvs in single-agent sessions",
    `2. INSTINCTS (aim for 20–${maxInstincts} crisp, non-overlapping entries spanning Turn 1 through the latest turn — use your full budget!): Promote ALL cross-cutting operational judgment into Trigger -> Reflex -> Why -> anchorSeq covering ALL 4 categories evidenced anywhere in the session:`,
    "   - user_correction_or_pushback (explicit user/reviewer directives, specification constraints, corrections, pushback, commit/push rules, privacy/read-only rules, or — ONLY when explicitly present in the session — approval gates or reply preferences)",
    "   - runtime_codemode_trap (compiler/linker/emulator/tool quirks, ABI/syscall/calling-convention pitfalls, code-execution quoting, exact-match edit errors, memory/credential hazards)",
    "   - repo_harness_trap (build/test/toolchain mechanics, package-manager lockfile version downgrades, baseline test/lint noise, opt-in proxy/env/URI mechanisms, or — when present — worktree/submodule mechanics)",
    "   - collaboration_norm (environment/host/hardware/resource safety boundaries naming the exact host/device/path, verification discipline, cleanup/isolation hygiene, or — ONLY when multi-agent coordination is present in the session — channel/handoff norms)",
    "   Keep every `why` concrete (exact mechanism, version, path, or count — NEVER drop WHY a rule exists!) and cite the exact numeric `anchorSeq` from the session. A single card may carry SEVERAL distinct rules — promote each one separately. ONLY record approval gates, multi-agent handles, or worktree dependencies when explicitly evidenced in the session.",
    "   " + INSTINCT_PREMISE_RULES,
    `3. CROSS-EPISODE DEPENDENCIES & NEXT STEPS: Record cross-episode dependencies ONLY when one OPEN episode genuinely depends on artifacts, files, build outputs, or interfaces from another episode (never invent shared worktrees/virtualenvs, and never claim a closed episode is concurrently open). Emit next steps ONLY for OPEN episodes (${openEpisodeIds.join(", ") || "none"}), each with its concrete verification target (and approval target only if an explicit approval gate exists in the session).`,
    "4. IMMUTABLE PINS: Do NOT remove, weaken, or modify any JEV-pinned hard constraint listed below.",
    "5. BORDERLINE AUDIT: Check the borderline seqs below against the live context and recover any missed instinct, anchor, or gate.",
    "",
    priorBlock,
    "",
    `## JEV Episode Spotlight (${scan.keptCardIds.length} kept / ${scan.droppedCardIds.length} dropped noise)`,
    ...episodeLines,
    "",
    `## JEV Instinct-Flagged Seqs (${scan.instinctCardIds.length} cards)`,
    ...(instinctSpotlight.length > 0 ? instinctSpotlight : ["- (none flagged)"]),
    "",
    "## JEV-Pinned Hard Constraints (IMMUTABLE)",
    ...(pinLines.length > 0 ? pinLines : ["- (none)"]),
    "",
    "## Borderline Seqs to Audit",
    formatBorderlineIndex(scan.borderlineCards),
    "",
    ...(extraNotes
      ? [
          "6. EXTRA NOTES (optional, max 4): ONLY record concrete, load-bearing dynamic residual knowledge NOT already captured in episode summaries or behavioral instincts (decoded `.rodata` floats/hex tables, cryptanalysis parity equations and recovered round keys, memory maps, tensor shapes, exact formulas, active hypotheses). Omit `extraNotes` or return [] when none. Never repeat rules or narrative recaps. Prioritize any [verified-fact] card.",
        ]
      : []),
    ...(workingFacts
      ? [
          "WORKING FACTS (optional, max 8 — Track 3 declarative facts & experience pointers): record concrete, verified technical specs, constants, formulas, empirical falsifications, hypotheses, environment facts (with `verifyHandle`), or durable artifact pointers (`kind: \"pointer\"` with `location`) so later steps never re-derive them. Every numeric/hex literal or path must appear verbatim at `sourceSeq`.",
        ]
      : []),
    `Respond ONLY with compact valid JSON: {"episodes":[{"id":"...","title":"...","status":"open|closed","summary":"...","anchors":["..."]}],"instincts":[{"id":"INST-01","category":"...","scope":"user|repo/env|session","trigger":"When ...","reflex":"Do / Never ...","why":"Because ...","anchorSeq":1234,"appliesWhile":"...","recheckWhen":"...","exactRefs":["..."]}],"crossEpisodeDependencies":["..."],${NEXT_STEP_SCHEMA_HINT}${extraNotes ? ',"extraNotes":[{"topic":"...","content":"...","anchorSeq":42}]' : ""}${workingFacts ? ',"workingFacts":[{"subject":"...","kind":"value|pointer","claim":"...","location":"optional path/seq","epistemicStatus":"verified|measured|derived|falsified|hypothesis","verifyHandle":"optional cmd","sourceSeq":42,"producedByEpisode":"ep-1","activeForEpisodes":["ep-1"],"reDerivationTier":"high|medium|low"}]' : ""}}`,
  ].join("\n");
}

function countBorderlinePromotions(
  borderlineCards: readonly BorderlineCard[],
  instincts: readonly InstinctRecord[],
): number {
  if (borderlineCards.length === 0 || instincts.length === 0) return 0;
  const anchorSeqs = instincts
    .map((i) => i.anchorSeq)
    .filter((s): s is number => typeof s === "number");
  let promoted = 0;
  for (const b of borderlineCards) {
    if (anchorSeqs.some((seq) => seq >= b.seqRange.start && seq <= b.seqRange.end)) {
      promoted++;
    }
  }
  return promoted;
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
    onWorkingFactsTrim?: (stats: { demotedToPointer: number; trimmed: number }) => void;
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
            maxWorkingFactsTokens: resolveMaxWorkingFactsTokens(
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
      mode: CompactionMode;
      triggerKind?: DiagnosticTriggerKind;
      retainedTailTokens?: number;
      projectLatencyMs?: number;
      compactionId?: string;
      parentCompactionId?: string;
      /** Optional test seam to simulate a wire-prefix config divergence for L0 alert checks. */
      simulatePrefixConfigMismatch?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<CompactionResult> {
    const startedAt = Date.now();
    const mode = options.mode;
    const signal = options.signal;
    const triggerKind: DiagnosticTriggerKind =
      options.triggerKind ?? (mode === "hot" ? "hot_burst" : "cold_wake");
    const idleElapsedMs = Math.max(0, this.now() - span.lastActivityTime);
    const predictedCacheState: "warm" | "cold" = mode === "hot" ? "warm" : "cold";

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
        mode,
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
      const hotPass2FallbackReason: HotPass2FallbackReason = mode === "cold" ? "cold_mode" : "none";
      const pass3SkipReason: Pass3SkipReason = mode === "cold" ? "cold_mode" : "none";
      const ttlHeadroomMs = Math.max(0, this.policy.cacheTtlMs - idleElapsedMs);

      const receipt = buildDiagnosticReceipt({
        sessionId: span.sessionId,
        ...(options.compactionId ? { compactionId: options.compactionId } : {}),
        ...(options.parentCompactionId ? { parentCompactionId: options.parentCompactionId } : {}),
        mode,
        outcome: "committed",
        triggerKind,
        idleElapsedMs,
        predictedCacheState,
        ...(options.simulatePrefixConfigMismatch ? { prefixConfigMismatch: true } : {}),
        ttlHeadroomMs,
        hotPass2Executed: false,
        hotPass2FallbackReason,
        pass3SkipReason,
        latenciesMs: {
          project: options.projectLatencyMs ?? 0,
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
      });
      if (this.diagnosticsJsonlPath) {
        appendDiagnosticReceiptJsonl(this.diagnosticsJsonlPath, receipt);
      }
      const fastResult: CompactionResult = {
        mode,
        checkpoint,
        ontology: carriedOntology,
        scan: emptyScan,
        supersession: [],
        evictedInstincts: [],
        supersededInstincts: priorManifest.supersededInstincts ?? [],
        instinctMergeStats,
        hotPass2Executed: false,
        hotPass2FallbackReason,
        pass3Executed: false,
        blockedPinnedConstraintMutations: 0,
        primaryLlmRequests,
        coldLlmRequests,
        shadowedRouteTokenCount: span.shadowedRouteTokenCount,
        framedSummaryTokenCount: checkpoint.tokenCount,
        durationMs: totalLatencyMs,
        diagnosticReceipt: receipt,
      };
      if (pass3SkipReason !== "none") fastResult.pass3SkippedReason = pass3SkipReason;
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
    // Pass 0 — Ontology & criteria generation
    // =========================================================================
    const pass0Started = Date.now();
    const priorEpisodesText =
      priorManifest.episodes.length > 0
        ? JSON.stringify(
            priorManifest.episodes.map((e) => ({
              id: e.id,
              title: e.title,
              status: e.status,
              seqRanges: e.seqRanges,
            })),
          )
        : "[]";

    const pass0Prompt = [
      "Generate a compact JSON compaction ontology for this DSH session span.",
      "Rules:",
      "- Emit concise, distinct task/topic episodes (typically 1 to 6; reuse existing `priorEpisodes` IDs whenever continuing or refining prior work rather than inventing duplicate IDs for the same workstream) covering the ENTIRE span chronologically from the first turn to the last turn without omitting major tasks or investigations.",
      "- Inspect intra-turn segments (`[seg k/n]`), `topics=[...]`, and `actions:` closely: keep genuinely distinct concurrent workstreams (different sub-projects/bugs, or — when present in the session — separate issue/thread IDs, branches, or subagent tasks) in separate episodes, while consolidating sequential phases of the same task under one existing episode ID.",
      "- NEVER mark an episode `closed` while its work has unresolved errors, failing tests, active background processes, or unverified deliverables; mark `closed` ONLY when the evidence explicitly shows verified completion or an explicit decision to stop/defer.",
      "- NEVER include a `noise` episode (noise filtering is handled separately).",
      '- If a prior closed episode is resumed by new turns, include it in `priorEpisodeUpdates` with `status: "reopened"`.',
      "- Include `instinctGuidance` naming session-specific technical traps, build/runtime/ABI constraints, explicit user directives, and (only when explicitly present in the session) any collaboration or approval constraints. NEVER invent multi-agent handles, worktrees, or owner/lead approval gates in single-agent sessions.",
      `Prior episodes: ${priorEpisodesText}`,
      'Respond ONLY with JSON: {"episodes":[{"id":"...","title":"...","inclusionCriteria":"...","status":"open|closed|reopened"}],"priorEpisodeUpdates":[{"id":"...","status":"open|closed|reopened","reason":"..."}],"instinctGuidance":"..."}',
    ].join("\n");

    let pass0Text: string;
    let pass0Usage: DshUsage | undefined;
    let hotPrefixRefRequest: LlmGenerateRequest | undefined;
    const outlineForPass0 = formatTurnOutline(span.turnOutline, mode === "hot" ? 3_500 : 6_000);

    if (mode === "hot") {
      const req = buildHotPrefixRequest(
        span,
        this.policy,
        `${pass0Prompt}\n\n## Chronological Turn Outline (${span.cards.length} steps, seq ${span.span.start}..${span.span.end})\n${outlineForPass0}`,
        "pass0-hot",
        AUTHORING_MAX_OUTPUT_TOKENS,
        signal,
      );
      hotPrefixRefRequest = req;
      primaryLlmRequests.push(req);
      const res = await this.primaryLlm.generate(req);
      recordOutputTelemetry(req, res);
      pass0Text = res.text;
      pass0Usage = res.usage;
    } else {
      const pass0Route = resolveCategoryModelRoute("pass0-cold", this.policy);
      const req: LlmGenerateRequest = {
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
      coldLlmRequests.push(req);
      const res = await coldLlm.generate(req);
      pass0Text = res.text;
      pass0Usage = res.usage;
    }
    const pass0LatencyMs = Date.now() - pass0Started;

    const ontology = parsePass0Ontology(pass0Text, span, priorManifest.episodes, mode);

    // =========================================================================
    // Pass 1 — Two-stage batched JEV scan
    // =========================================================================
    const scan = await this.jevScanner.scanCards(span.cards, ontology, signal);

    // Combine prior + newly pinned constraints without premature raw-probability eviction
    // (design/16 Rule J1: `scopePinnedConstraints` + `rankPinsBySalience` enforce `maxTotalPinTokens`
    // AFTER episode statuses finalize so closed/expired C1 pins never evict live C2 constraints).
    const immutablePins = deduplicatePinsBySeq(
      priorManifest.pinnedConstraints,
      scan.pinnedConstraints,
    );

    // =========================================================================
    // Pass 2 — Mode-matched synthesis:
    //   - Hot mode (when TTL headroom > hotPass2SafetyMarginMs):
    //       Prefix-reusing synthesis on the SAME session model (subsumes Pass 3!)
    //   - Cold mode (or Hot TTL fallback):
    //       Parallel `coldSummarizer` episode summarization + instinct distillation
    // =========================================================================
    const pass2Started = Date.now();
    const ttlHeadroomBeforePass2Ms =
      span.lastActivityTime + this.policy.cacheTtlMs - this.now();

    let hotPass2Executed = false;
    let hotPass2FallbackReason: HotPass2FallbackReason =
      mode === "cold" ? "cold_mode" : "none";
    let hotPass2Detail: string | undefined;
    let hotPass2LatencyMs = 0;
    let pass2HotUsage: DshUsage | undefined;
    let pass2InputTokens = 0;
    let pass2OutputTokens = 0;
    let blockedPinnedConstraintMutations = 0;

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
    let workingFactsRetired = 0;
    let workingFactsLintDropped = 0;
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

    const runColdPass2 = async (): Promise<void> => {
      const activeEpisodesToSummarize = ontology.episodes.filter((ep) => {
        const bucket = scan.episodeBuckets.get(ep.id);
        return bucket && bucket.length > 0;
      });

      const openEpisodeTitles = activeEpisodesToSummarize
        .filter((e) => e.status !== "closed")
        .map((e) => `${e.id} (${e.title})`);

      const episodePromises = activeEpisodesToSummarize.map(async (epDef) => {
        const bucketIds = scan.episodeBuckets.get(epDef.id) ?? [];
        const bucketCards = bucketIds
          .map((id) => cardsById.get(id))
          .filter((c): c is StepCard => c !== undefined);

        const techAnchorIds = new Set(
          bucketCards
            .filter(
              (c) =>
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

        const prompt = [
          `Summarize episode "${epDef.id}" (${epDef.title}) from the step cards below.`,
          ...(priorOpenSummary
            ? [
                `PRIOR VERIFIED SUMMARY for "${epDef.id}" (PRESERVE concrete constants, addresses, formulas, layouts, and verified facts unless superseded by newer cards below — update incrementally instead of wiping):\n${boundHeadTail(priorOpenSummary, 900).text}`,
              ]
            : []),
          ...(otherOpen.length > 0
            ? [
                `Other currently OPEN episodes in this session: ${otherOpen.join("; ")}. (Do NOT say to "start" an episode that is already open; record a cross-episode dependency ONLY if this episode actually shares a concrete file, artifact, or build dependency with one of them — never invent worktrees or virtualenvs, and never claim a closed episode is concurrently open.)`,
              ]
            : []),
          "NEVER mark an episode `closed` while its cards show unresolved errors, failing tests, active background processes, or unverified deliverables.",
          "Preserve concrete verified technical facts — decoded numeric constants (e.g. `.rodata` floats, magic numbers, memory addresses), formulas, ABI/syscall numbers, data layouts, compiler/build flags, and exact verified file/function specs — in BOTH `open` and `closed` summaries instead of collapsing technical/reverse-engineering episodes to vague one-line stubs.",
          ...(factIds.length > 0
            ? [
                `[verified-fact] cards (prioritize their concrete constants, ABIs, formulas, and layouts in the summary${this.policy.extraNotes === true ? " and extraNotes" : ""}${this.policy.workingFacts === true ? " and workingFacts" : ""}): ${factIds.join(", ")}`,
              ]
            : []),
          ...(this.policy.extraNotes === true
            ? [
                "EXTRA NOTES (optional, max 4): ONLY record concrete, load-bearing dynamic residual knowledge NOT already captured in the episode summary or in behavioral instincts (decoded `.rodata` floats/hex tables, cryptanalysis parity equations and recovered round keys, memory maps, tensor shapes, exact formulas, active hypotheses). Omit `extraNotes` or return [] when none. Never repeat rules or narrative recaps.",
              ]
            : []),
          ...(this.policy.workingFacts === true
            ? [
                "WORKING FACTS (optional, max 8 — Track 3 declarative facts & experience pointers): record concrete verified specs, numeric/hex constants, formulas, empirical falsifications (`epistemicStatus: \"falsified\"`), active hypotheses, environment facts (with `verifyHandle`), or durable artifact pointers (`kind: \"pointer\"` with `location`) so later steps never recompute them. Every numeric/hex literal or path must appear verbatim at `sourceSeq`.",
              ]
            : []),
          "Preserve high-value technical anchors in `anchors` as KEYWORD-RETRIEVABLE ADDRESSING the reader can search from — each anchor is the exact string a reader would type into a history keyword search to land inside this episode's work (never a bare seq number, never narrative paraphrase). Prioritize the identifiers that locate the work (exact workspace/file/module paths — prefer the deepest specific path over its shallow parent when both exist — binaries/artifacts, function/symbol names, diagnostic command lines, URLs/file: URIs, and when present in the session: branch/checkout paths and issue/thread IDs) over bulk content; keep commit SHAs at 7-12 chars (never a full 40-char SHA or SHA256 digest — the full value is recoverable in history and does not belong in this budget); do not duplicate a short SHA when a longer prefix is already listed. UUIDs are NOT SHAs: never truncate a dashed UUID (thread, task, memory, or session ids like xxxxxxxx-xxxx-...) — carry it full-width or omit it; the SHA width rule applies to git digests only. Never include one-off per-message noise UUIDs, but a thread/task/session UUID recurring across multiple cards is addressing, not noise — include it full-width.",
          lengthDirective,
          "Emit `crossEpisodeDependencies` and `activeNextSteps` ONLY if this episode is still `open`; each next step names its concrete verification target (and approval target ONLY if an explicit approval gate exists in the session). ONLY record approval gates, multi-agent handles, or linked worktree dependencies when explicitly present in the session evidence — NEVER invent them.",
          `Respond ONLY with compact valid JSON: {"title":"...","status":"open|closed","summary":"...","anchors":["exact file/path/symbol/constant/SHA/artifact/command strings..."],"crossEpisodeDependencies":["..."],${NEXT_STEP_SCHEMA_HINT}${this.policy.extraNotes === true ? ',"extraNotes":[{"topic":"...","content":"...","anchorSeq":42}]' : ""}${this.policy.workingFacts === true ? ',"workingFacts":[{"subject":"...","kind":"value|pointer","claim":"...","location":"optional path/seq","epistemicStatus":"verified|measured|derived|falsified|hypothesis","verifyHandle":"optional cmd","sourceSeq":42,"producedByEpisode":"ep-1","activeForEpisodes":["ep-1"],"reDerivationTier":"high|medium|low"}]' : ""}}`,
          "",
          cardsPayload,
        ].join("\n");

        const episodeRoute = resolveCategoryModelRoute("pass2-episode", this.policy);
        const req: LlmGenerateRequest = {
          provider: episodeRoute.provider,
          model: episodeRoute.model,
          system:
            "You are a precision technical compactor. Preserve verified technical constants, addresses, formulas, ABI/build specs, file/function paths, commit SHAs, and (only when explicitly evidenced) approval gates. Never invent approval gates, multi-agent handles, or worktrees. Return strict JSON." +
            (this.policy.extraNotes === true
              ? " When extraNotes are requested, record only residual technical facts missing from the summary."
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
        const parsedEp = parseEpisodeSummaryResponse(res.text, epDef, bucketCards);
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
        const prompt = [
          "Distill reusable, cross-cutting session instincts from the flagged step cards below.",
          `Guidance: ${ontology.instinctGuidance}`,
          "Cover all 4 instinct categories whenever evidenced in the cards (NEVER invent rules, approval gates, multi-agent handles, worktrees, or virtualenvs not present in the cards):",
          "1. user_correction_or_pushback (explicit user/reviewer directives, specification constraints, pushback, commit/push rules, privacy/read-only data rules with the exact URI/command, or — ONLY when explicitly evidenced in the cards — approval gates or reply preferences)",
          "2. runtime_codemode_trap (compiler/linker/emulator/tool quirks, ABI/syscall/calling-convention pitfalls, tool schema visibility, code-execution quoting, exact-match edit errors, memory/credential hazards)",
          "3. repo_harness_trap (build/test/toolchain mechanics, package-manager/lockfile version downgrades when running `uv`/`pip`/runners vs direct binaries, baseline test/lint noise, library teardown/logging/exception pitfalls, opt-in proxy/env/URI mechanisms, or — when present — worktree/submodule mechanics)",
          "4. collaboration_norm (environment/host/hardware/resource safety boundaries naming the exact host, device, or path, verification discipline, cleanup/isolation hygiene, or — ONLY when multi-agent coordination is present in the session — channel/handoff norms)",
          "COVERAGE: every card below was flagged as rule-bearing. A single card may carry SEVERAL distinct rules — emit one instinct per distinct rule and do not skip a card's later lines because its first line was already used. Prefer the card's `RULES:` lines as the source of truth.",
          "Scope rules (CRITICAL for retention priority): use `scope: \"user\"` for explicit user/reviewer directives, specification/privacy/read-only rules, commit/push safety rules, and explicitly evidenced approval gates; use `scope: \"repo/env\"` for build, compiler, ABI, tool, package-manager, library, proxy, or harness traps; use `scope: \"session\"` only for temporary session-local norms.",
          "For EACH instinct, keep `trigger` <= 105 chars, `reflex` <= 165 chars, `why` <= 100 chars (1 crisp clause naming the exact mechanism/versions/paths/numbers), and exact numeric `anchorSeq`. The core sentence must stand alone: if the rule only applies to a path/file/host/version/environment, that scope goes INSIDE the trigger or reflex, not only in trailing annotations.",
          INSTINCT_PREMISE_RULES,
          "Skip passive notification banners that contain no durable rule.",
          `Emit up to ${maxPerChunk} crisp, non-overlapping, highest-impact instincts from this batch (fewer only if the batch truly holds fewer distinct rules).`,
          'Respond ONLY with compact valid JSON: {"instincts":[{"id":"INST-01","category":"...","scope":"user|repo/env|session","trigger":"When ...","reflex":"Do / Never ...","why":"Because ...","anchorSeq":1234,"appliesWhile":"...","recheckWhen":"...","exactRefs":["..."]}]}',
          "",
          payload,
        ].join("\n");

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
          const prompt = [
            "Partition these operational instincts into groups that state the SAME rule (same trigger situation AND same reflex). Different rules learned from the same card MUST stay in different groups. Singleton groups are allowed. Every id must appear exactly once.",
            JSON.stringify(compact),
            'Respond ONLY with JSON: {"groups":[["INST-C1-02","INST-C2-01"],["INST-C1-01"]]}',
          ].join("\n");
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

    const runHotPass2 = async (): Promise<void> => {
      if (ttlHeadroomBeforePass2Ms > this.policy.hotPass2SafetyMarginMs) {
        const hotStarted = Date.now();
        const hotController = new AbortController();
        const onOuterAbort = () => hotController.abort(signal?.reason);
        if (signal) {
          if (signal.aborted) hotController.abort(signal.reason);
          else signal.addEventListener("abort", onOuterAbort, { once: true });
        }
        const hotTimer = setTimeout(
          () => hotController.abort(new Error(`Hot Pass 2 exceeded ${this.policy.hotPass2TimeoutMs}ms`)),
          this.policy.hotPass2TimeoutMs,
        );
        try {
          const hotPass2Prompt = buildHotPass2SpotlightPrompt(
            ontology,
            scan,
            cardsById,
            priorManifest,
            immutablePins,
            span,
            this.policy.maxInstincts,
            this.policy.extraNotes === true,
            this.policy.workingFacts === true,
          );
          const req = buildHotPrefixRequest(
            span,
            this.policy,
            hotPass2Prompt,
            "pass2-hot",
            AUTHORING_MAX_OUTPUT_TOKENS,
            hotController.signal,
          );
          hotPrefixRefRequest = hotPrefixRefRequest ?? req;
          primaryLlmRequests.push(req);
          const res = await this.primaryLlm.generate(req);
          recordOutputTelemetry(req, res);
          pass2HotUsage = res.usage;
          pass2InputTokens += res.usage?.inputTokens ?? estimateTextTokens(hotPass2Prompt);
          pass2OutputTokens += res.usage?.outputTokens ?? estimateTextTokens(res.text);

          const parsedHot = parseHotPass2Response(
            res.text,
            ontology,
            scan,
            cardsById,
            immutablePins,
            currentTurn,
            seqToCard,
            refStats,
          );
          blockedPinnedConstraintMutations += parsedHot.blockedPinMutations;

          if (parsedHot.parsedOk) {
            hotPass2Executed = true;
            hotPass2FallbackReason = "none";
            summarizedEpisodes = parsedHot.episodes;
            const hotUsedIds = new Set<string>(reservedInstinctIds);
            distilledInstincts = parsedHot.instincts.map((inst) => ({
              ...inst,
              id: allocateNonCollidingInstinctId(inst.id, hotUsedIds),
            }));
            nextStepsDroppedClosed += parsedHot.nextStepsDroppedClosed;
            if (parsedHot.crossEpisodeDependencies.length > 0) {
              crossEpisodeDependencies = [
                ...new Set([
                  ...crossEpisodeDependencies,
                  ...parsedHot.crossEpisodeDependencies,
                ]),
              ].slice(0, 10);
            }
            if (parsedHot.activeNextSteps.length > 0) {
              activeNextSteps = [...new Set(parsedHot.activeNextSteps)].slice(0, 8);
            }
            if (this.policy.extraNotes === true && parsedHot.extraNotes.length > 0) {
              authoredExtraNotes.push(...parsedHot.extraNotes);
            }
            if (this.policy.workingFacts === true && parsedHot.workingFacts.length > 0) {
              authoredWorkingFacts.push(...parsedHot.workingFacts);
            }
          } else {
            // Unparseable Hot Pass 2 response -> degrade safely to Cold Pass 2
            hotPass2Executed = false;
            hotPass2FallbackReason = "error";
            // The failure cause must never be silent: an unparseable response degrades the
            // whole hot synthesis, so the receipt records which half came back empty.
            const hotParsedShape = (() => {
              const json = extractJsonObject(res.text);
              if (!json) return `no parseable JSON in ${res.text.length} chars`;
              const epCount = Array.isArray(json["episodes"]) ? json["episodes"].length : 0;
              const instCount = Array.isArray(json["instincts"]) ? json["instincts"].length : 0;
              return `parsed JSON but 0 usable episodes+instincts (episodes=${epCount}, instincts=${instCount}, response ${res.text.length} chars)`;
            })();
            hotPass2Detail = `unparseable response: ${hotParsedShape}`;
            await runColdPass2();
          }
        } catch (err) {
          if (signal?.aborted) throw err;
          hotPass2Executed = false;
          const timedOut = hotController.signal.aborted && !signal?.aborted;
          hotPass2FallbackReason = timedOut ? "timeout" : "error";
          hotPass2Detail = timedOut
            ? `timeout after ${Date.now() - hotStarted}ms`
            : err instanceof Error
              ? `${err.name}: ${err.message.slice(0, 180)}`
              : "error";
          await runColdPass2();
        } finally {
          clearTimeout(hotTimer);
          signal?.removeEventListener("abort", onOuterAbort);
          hotPass2LatencyMs = Date.now() - hotStarted;
        }
      } else {
        hotPass2Executed = false;
        hotPass2FallbackReason = "ttl_margin_exhausted";
        await runColdPass2();
      }
    };

    if (mode === "hot") {
      await runHotPass2();
    } else {
      await runColdPass2();
    }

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
    const mergedEpisodes = mergeEpisodes(
      priorManifest.episodes,
      summarizedEpisodes,
      ontology.priorEpisodeUpdates,
      currentTurn,
      { maxEpisodes: this.policy.maxEpisodes ?? DEFAULT_MAX_EPISODES },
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
    // design/16 P1-3 & Rule J2: cross-compaction JEV instinct consolidation across surviving
    // prior instincts + newly distilled instincts, supplying anchored StepCard witnesses for `learn__`.
    let consolidationPriorInput = priorManifest.instincts;
    if (this.policy.jevProbes?.instinctConsolidation === true) {
      const supersededIds = new Set(
        supersessionDecisions.filter((d) => d.verdict === "superseded").map((d) => d.instinctId),
      );
      const survivingPrior = priorManifest.instincts.filter((inst) => !supersededIds.has(inst.id));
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
          consolidationPriorInput = priorManifest.instincts.filter(
            (i) => supersededIds.has(i.id) || keptSet.has(i.id),
          );
          consolidationGroups = jev.groups;
          instinctPremiseProbs = jev.premiseProbs;
        }
      }
    }

    // Final instinct merge: supersession lifecycle + resurrection guard + consolidation + severity eviction.
    const mergeResult = mergeAndEnforceInstinctCap(
      consolidationPriorInput,
      distilledInstincts,
      supersessionDecisions,
      this.policy.maxInstincts,
      {
        ...(priorManifest.supersededInstincts ? { priorSuperseded: priorManifest.supersededInstincts } : {}),
        currentTurn,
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
      const cls = scan.stage1B.get(card.cardId);
      return (reason === "pinned" ? 30 : reason === "critical" ? 20 : 10) + (cls?.maxInstinctProb ?? 0);
    };
    // Recovery runs on the Cold path, including a Hot fallback, and at a full cap: a recovered
    // high-value rule must be able to replace a lower-value survivor. One call, still bounded.
    const coldPathRan = mode !== "hot" || !hotPass2Executed;
    const uncoveredHighValue = flaggedCards
      .filter((c) => !isCovered(c) && isHighValueCard(c) && extractCardConstraintHints(c, 1).length > 0)
      .sort((a, b) => rankUncovered(b) - rankUncovered(a) || a.seqRange.start - b.seqRange.start);
    if (coldPathRan && uncoveredHighValue.length > 0) {
      const payload = formatCardsForPass2(uncoveredHighValue.slice(0, 20), 30_000, "instinct");
      const coveredList = mergedInstincts
        .map((i) => `- [${i.id} @${i.anchorSeq ?? "?"}] When ${i.trigger} -> ${i.reflex}`)
        .join("\n");
      const prompt = [
        "The ACTIVE instincts below already cover most rules in this session. The flagged cards below carry rules that are NOT yet covered by any active instinct. Distill ONLY the missing rules — never restate a covered one.",
        "Active instincts (already covered — do NOT repeat):",
        boundHeadTail(coveredList, 2_500).text,
        "",
        "Uncovered rule-bearing cards:",
        payload,
        "",
        "Rules: same 4 categories (explicit user/reviewer directives, runtime/build/ABI traps, repo/harness traps incl. exact proxy/URI mechanisms, environment/host/hardware boundaries — and ONLY when evidenced, approval or multi-agent norms; NEVER invent approval gates, worktrees, or virtualenvs). `trigger` <= 105 chars, `reflex` <= 165 chars, `why` <= 120 chars, exact numeric `anchorSeq`.",
        INSTINCT_PREMISE_RULES,
        `Emit up to ${Math.min(10, Math.max(1, this.policy.maxInstincts - Math.min(mergedInstincts.length, this.policy.maxInstincts - 1)))} instincts. A recovered rule may replace a lower-value active rule.`,
        'Respond ONLY with compact valid JSON: {"instincts":[{"id":"INST-01","category":"...","scope":"user|repo/env|session","trigger":"When ...","reflex":"Do / Never ...","why":"Because ...","anchorSeq":1234,"appliesWhile":"...","recheckWhen":"...","exactRefs":["..."]}]}',
      ].join("\n");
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
        const recovered = parseInstinctsResponse(res.text, currentTurn, 9, resolveSeqTurn, seqToCard, refStats).map(
          (i, idx) => ({
            ...i,
            id: allocateNonCollidingInstinctId(`INST-R-${String(idx + 1).padStart(2, "0")}`, recoverUsedIds),
          }),
        );
        if (recovered.length > 0) {
          const before = mergedInstincts.length;
          const room = Math.max(0, this.policy.maxInstincts - before);
          const accepted = recovered.slice(0, Math.max(room, 1));
          const recoveredMerge = mergeAndEnforceInstinctCap(
            mergedInstincts,
            accepted,
            [],
            this.policy.maxInstincts,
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
    // Pass 3 — Optional bounded hot-cache calibration
    //   Normally subsumed by Hot Pass 2. Runs only if Hot Pass 2 fell back to
    //   cold buckets while `pass3SafetyMarginMs` still remains.
    // =========================================================================
    const pass3Started = Date.now();
    let pass3Executed = false;
    let pass3SkipReason: Pass3SkipReason = "none";
    let pass3Delta: Pass3Delta | undefined;
    let pass3Usage: DshUsage | undefined;
    let pass3AdditiveAnchored = 0;
    let pass3AdditiveProvisional = 0;
    const ttlHeadroomBeforePass3Ms =
      span.lastActivityTime + this.policy.cacheTtlMs - this.now();
    const pass2WorkMs = Date.now() - pass2Started;

    if (mode === "cold") {
      pass3SkipReason = "cold_mode";
    } else if (hotPass2Executed) {
      pass3SkipReason = "subsumed_by_hot_pass2";
    } else if (pass2WorkMs >= this.policy.hotFallbackWorkBudgetMs) {
      pass3SkipReason = "work_budget_exhausted";
    } else if (ttlHeadroomBeforePass3Ms <= this.policy.pass3SafetyMarginMs) {
      pass3SkipReason = "ttl_margin_exhausted";
    } else {
      const draftManifest: CheckpointManifest = {
        schemaVersion: 2,
        episodes: mergedEpisodes,
        instincts: mergedInstincts,
        pinnedConstraints: scopedPins,
        ...(mergeResult.superseded.length > 0 ? { supersededInstincts: mergeResult.superseded } : {}),
      };
      const draftCheckpoint = serializeCheckpoint(
        draftManifest,
        this.policy.maxCheckpointTokens,
        this.serializeOptions({}),
      );
      const pass3Prompt = [
        "Review the Pass 2 draft checkpoint and borderline card index below against the live session context.",
        "Emit ONLY a compact bounded ADDITIVE JSON delta (<= 800 tokens). You are FORBIDDEN from deleting or weakening any JEV-pinned hard constraint.",
        "If you emit an emergent instinct without a single seq anchor, omit `anchorSeq` (it will be tagged `provisional: true`).",
        "ONLY record approval gates, multi-agent handles, or worktree dependencies when explicitly present in the session evidence — NEVER invent them.",
        INSTINCT_PREMISE_RULES,
        "",
        "## Pass 2 Draft Checkpoint",
        boundHeadTail(draftCheckpoint.renderedText, 2400).text,
        "",
        "## Borderline Cards",
        formatBorderlineIndex(scan.borderlineCards),
        "",
        `Respond ONLY with JSON: {"emergentInstincts":[{"trigger":"...","reflex":"...","why":"...","scope":"session|repo/env|user","anchorSeq":1234,"appliesWhile":"...","recheckWhen":"..."}],"crossEpisodeDependencies":["..."],${NEXT_STEP_SCHEMA_HINT}}`,
      ].join("\n");

      const req = buildHotPrefixRequest(
        span,
        this.policy,
        pass3Prompt,
        "pass3-hot",
        this.policy.maxPass3OutputTokens,
        signal,
      );
      hotPrefixRefRequest = hotPrefixRefRequest ?? req;
      primaryLlmRequests.push(req);
      const res = await this.primaryLlm.generate(req);
      recordOutputTelemetry(req, res);
      pass3Usage = res.usage;
      pass3Executed = true;
      pass3SkipReason = "none";

      const parsedP3 = parsePass3Delta(res.text, immutablePins);
      pass3Delta = parsedP3.delta;
      blockedPinnedConstraintMutations += parsedP3.blockedPinMutations;

      if (pass3Delta.emergentInstincts.length > 0) {
        const p3UsedIds = new Set<string>([
          ...reservedInstinctIds,
          ...mergedInstincts.map((i) => i.id),
        ]);
        const pass3InstinctRecords: InstinctRecord[] = pass3Delta.emergentInstincts.map(
          (e, idx) => {
            const rec: InstinctRecord = {
              id: allocateNonCollidingInstinctId(`INST-P3-${String(idx + 1).padStart(2, "0")}`, p3UsedIds),
              trigger: e.trigger,
              reflex: e.reflex,
              why: e.why,
              scope: e.scope ?? "session",
              lastConfirmedTurn: currentTurn,
            };
            if (e.anchorSeq !== undefined) {
              rec.anchorSeq = e.anchorSeq;
              pass3AdditiveAnchored++;
            } else {
              rec.provisional = true;
              pass3AdditiveProvisional++;
            }
            if (e.appliesWhile) rec.appliesWhile = e.appliesWhile;
            if (e.recheckWhen) rec.recheckWhen = e.recheckWhen;
            return rec;
          },
        );
        const p3Merge = mergeAndEnforceInstinctCap(
          mergedInstincts,
          pass3InstinctRecords,
          [],
          this.policy.maxInstincts,
          { currentTurn, ...rankingContext },
        );
        mergedInstincts = p3Merge.active;
      }
      const p3Next = parseScopedNextSteps(
        (extractJsonObject(res.text) ?? {})["activeNextSteps"],
        episodeStatusById,
      );
      nextStepsDroppedClosed += p3Next.droppedClosed;
      if (p3Next.steps.length > 0) {
        activeNextSteps = [...new Set([...activeNextSteps, ...p3Next.steps])].slice(0, 8);
      }
      if (pass3Delta.crossEpisodeDependencies.length > 0) {
        crossEpisodeDependencies = filterStaleCrossEpisodeDependencies(
          [...new Set([...crossEpisodeDependencies, ...pass3Delta.crossEpisodeDependencies])],
          mergedEpisodes,
        ).slice(0, 10);
      }
    }
    const pass3LatencyMs = pass3Executed ? Date.now() - pass3Started : 0;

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
    if (this.policy.workingFacts === true) {
      const inheritedIds = new Set((priorManifest.workingFacts ?? []).map((f) => f.id));
      const linted = lintWorkingFactsProvenance(
        authoredWorkingFacts,
        (seq) => seqToCard(seq),
        inheritedIds,
        span.cards,
      );
      workingFactsLintDropped = linted.dropped.length;
      const wfMerged = mergeWorkingFacts(
        priorManifest.workingFacts ?? [],
        priorManifest.archivedWorkingFacts ?? [],
        linted.kept,
        mergedEpisodes,
        currentTurn,
      );
      workingFactsRetired = wfMerged.stats.retired;
      if (wfMerged.active.length > 0) mergedWorkingFacts = wfMerged.active;
      if (wfMerged.archived.length > 0) mergedArchivedWorkingFacts = wfMerged.archived;
    }

    const finalManifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: mergedEpisodes,
      instincts: mergedInstincts,
      pinnedConstraints: scopedPins,
      ...(mergedExtraNotes ? { extraNotes: mergedExtraNotes } : {}),
      ...(mergedWorkingFacts ? { workingFacts: mergedWorkingFacts } : {}),
      ...(mergedArchivedWorkingFacts ? { archivedWorkingFacts: mergedArchivedWorkingFacts } : {}),
      ...(crossEpisodeDependencies.length > 0 ? { crossEpisodeDependencies } : {}),
      ...(activeNextSteps.length > 0 ? { activeNextSteps } : {}),
      ...(supersededAudit.length > 0 ? { supersededInstincts: supersededAudit } : {}),
      ...(categoryLaneSections ? { categorySections: categoryLaneSections } : {}),
      ...(categoryOntology ? { categoryOntology } : {}),
    };

    const checkpoint = serializeCheckpoint(
      finalManifest,
      this.policy.maxCheckpointTokens,
      this.serializeOptions({
        homePrefix,
        uuidIndex,
        onWorkingFactsTrim: (stats) => {
          workingFactsDemotedToPointer += stats.demotedToPointer;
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
      mode,
      outcome: scan.stats.usedFallback ? "fallback_degraded" : "committed",
      triggerKind,
      idleElapsedMs,
      predictedCacheState,
      ...(hotPrefixRefRequest ? { hotPrefixRequest: hotPrefixRefRequest } : {}),
      ...(pass0Usage ? { pass0Usage } : {}),
      ...(pass2HotUsage ? { pass2HotUsage } : {}),
      ...(pass3Usage ? { pass3Usage } : {}),
      ...(options.simulatePrefixConfigMismatch ? { prefixConfigMismatch: true } : {}),
      ttlHeadroomMs: mode === "hot" ? ttlHeadroomBeforePass2Ms : ttlHeadroomBeforePass3Ms,
      hotPass2Executed,
      hotPass2FallbackReason,
      pass3SkipReason,
      latenciesMs: {
        project: options.projectLatencyMs ?? 0,
        pass0: pass0LatencyMs,
        jev_1a: scan.stats.stage1ALatencyMs ?? 0,
        jev_1b: scan.stats.stage1BLatencyMs ?? 0,
        pass2: pass2LatencyMs,
        ...(mode === "hot" ? { pass2Hot: hotPass2LatencyMs } : {}),
        ...(mode === "hot" && !hotPass2Executed ? { pass2ColdFallback: Math.max(0, pass2LatencyMs - hotPass2LatencyMs) } : {}),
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
        ...(hotPass2Detail ? { hotPass2Detail } : {}),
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
          stage1ATechOverrides > 0;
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
            workingFactsRetired,
            workingFactsLintDropped,
          },
        };
      })(),
    });

    if (this.diagnosticsJsonlPath) {
      appendDiagnosticReceiptJsonl(this.diagnosticsJsonlPath, receipt);
    }

    const result: CompactionResult = {
      mode,
      checkpoint,
      ontology,
      scan,
      supersession: supersessionDecisions,
      evictedInstincts: evictedSoFar,
      supersededInstincts: supersededAudit,
      instinctMergeStats,
      hotPass2Executed,
      hotPass2FallbackReason,
      pass3Executed,
      blockedPinnedConstraintMutations,
      primaryLlmRequests,
      coldLlmRequests,
      shadowedRouteTokenCount: span.shadowedRouteTokenCount,
      framedSummaryTokenCount: checkpoint.tokenCount,
      durationMs: totalLatencyMs,
      diagnosticReceipt: receipt,
    };
    if (pass3SkipReason !== "none") result.pass3SkippedReason = pass3SkipReason;
    if (pass3Delta) result.pass3Delta = pass3Delta;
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

function formatBorderlineIndex(borderlineCards: readonly BorderlineCard[]): string {
  if (borderlineCards.length === 0) return "(none)";
  return borderlineCards
    .slice(0, 20)
    .map(
      (b) =>
        `- ${b.cardId} (seq ${b.seqRange.start}..${b.seqRange.end}, reason=${b.reason}, p=${b.instinctProb.toFixed(2)}, ep=${b.episodeId ?? "?"}@${(b.episodeConfidence ?? 0).toFixed(2)}): ${b.summary.replace(/\s+/g, " ").slice(0, 140)}`,
    )
    .join("\n");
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
