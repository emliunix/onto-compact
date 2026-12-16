/**
 * onto-compact as a DSH compaction plugin: the engine's checkpoint content inside DSH's own
 * compaction lifecycle (design/13).
 *
 * `OntoCompactEngine extends BasicCompactionEngine` and overrides exactly four members: the
 * base class's sole subclass hook `summarize()`, and the three public operations
 * `compactIfNeeded` / `compactNow` / `compactRegion` as post-commit wrappers that call `super()`
 * unchanged and, after a non-null result, append the `plugin:onto-compact/manifest` journal
 * record exactly once per `compactionId`. Nothing else is overridden.
 *
 * @module onto-compact-dsh
 */
import { mkdirSync } from "node:fs";

import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { CompactionEngine } from "@deepseek-ai/dsh-compaction";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import type { BasicCompactionConfig } from "@deepseek-ai/dsh-compaction-basic";
import type { CompactionResult } from "@deepseek-ai/dsh-compaction";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { CommandId } from "@deepseek-ai/dsh-commands";
import type { Message } from "@deepseek-ai/dsh-llm";
import { appendPluginRecord } from "@deepseek-ai/dsh-session-store";
import { SessionSeq } from "@deepseek-ai/dsh-session";
import type { Session } from "@deepseek-ai/dsh-session";
import {
  assertShrinkInvariant,
  buildManifestJournalRecord,
  createConfiguredJevBackend,
  DEFAULT_POLICY,
  estimateTextTokens,
  OntoCompactOrchestrator,
  parseCheckpoint,
  projectLiveSurface,
  projectSessionSpan,
} from "onto-compact";
import type {
  CacheLifecyclePolicy,
  CacheState,
  CategoryModelPolicy,
  CategorySectionFlags,
  CheckpointManifestArtifact,
  CompactionSteeringMode,
  DshEvent,
  JevProbeFlags,
  LlmTaskCategory,
  ModelRoute,
  ProjectedSpan,
} from "onto-compact";
import { alignHookInputToSurface } from "./align.js";
import type { HookMessageInput } from "./align.js";
import { createHookLlmClient } from "./llm-adapter.js";
import type { TransportUsage } from "./llm-adapter.js";
import {
  HARD_STRUCTURAL_INVARIANTS,
  SOFT_CONTENT_INVARIANTS,
  scanCheckpointInvariants,
  structuralInvariantsClean,
} from "./invariants.js";
import {
  appendPluginReceipt,
  buildPluginReceipt,
  resolveDiagnosticsDir,
  writePluginStartupConfig,
} from "./receipt.js";
import type { JevPath, PluginReceipt, PluginReceiptProbeActivity } from "./receipt.js";

declare module "@deepseek-ai/dsh-session" {
  interface PluginRecordMap {
    /** The out-of-band checkpoint manifest of one onto-compact compaction; `CheckpointManifestArtifact`. */
    "plugin:onto-compact/manifest": CheckpointManifestArtifact;
  }
}

/** The hook's parameter and return types, derived from the base declaration so they cannot drift. */
type SummarizeFn = BasicCompactionEngine["summarize"];
export type HookInput = Parameters<SummarizeFn>[0];
export type HookResult = ReturnType<SummarizeFn> extends Promise<infer R> ? R : never;
/** The agent context the hook receives (`Agent` in the base; narrowed to what the plugin reads). */
type HookAgent = Parameters<SummarizeFn>[1];

export const ONTO_COMPACT_MANIFEST_RECORD_TYPE = "plugin:onto-compact/manifest" as const;
export type OntoCompactManifestRecord = CheckpointManifestArtifact;

/** The owner-ruled authoring output cap (docs/models-use.md rule 3). */
const AUTHORING_CAP = 65_536;

const modelRouteSchema: z<ModelRoute, ModelRoute> = z.object({
  provider: z.string().min(1).required(),
  model: z.string().min(1).required(),
});

const optionalModelRouteSchema: z<ModelRoute | undefined, ModelRoute | undefined> = z.union([
  modelRouteSchema,
  z.const(undefined),
]);

const modelsSchema: z<CategoryModelPolicy | undefined, CategoryModelPolicy | undefined> = z.union([
  z.object({
    prefix: optionalModelRouteSchema,
    summary: optionalModelRouteSchema,
    reasoning: optionalModelRouteSchema,
  }),
  z.const(undefined),
]) as unknown as z<CategoryModelPolicy | undefined, CategoryModelPolicy | undefined>;

const jevSchema: z<
  { mode?: "typesafe" | "heuristic"; apiKeyEnv?: string },
  { mode: "typesafe" | "heuristic"; apiKeyEnv: string }
> = z.object({
  mode: z.union(["typesafe", "heuristic"]).default("heuristic"),
  apiKeyEnv: z.string().default("TYPESAFE_API_KEY"),
});

const categoriesSchema: z<Partial<CategorySectionFlags>, CategorySectionFlags> = z.object({
  intent: z.boolean().default(false),
  deadEnd: z.boolean().default(false),
  openLoops: z.boolean().default(false),
  envFacts: z.boolean().default(false),
  lexicon: z.boolean().default(false),
});

const jevProbesSchema: z<Partial<JevProbeFlags>, JevProbeFlags> = z.object({
  closureVerification: z.boolean().default(false),
  technicalAnchor: z.boolean().default(false),
  instinctConsolidation: z.boolean().default(false),
});

/** The plugin's own keys, composed onto the base's policy schema. */
export const ONTO_COMPACT_CONFIG_KEYS: {
  readonly models: z<CategoryModelPolicy | undefined, CategoryModelPolicy | undefined>;
  readonly jev: z<
    { mode?: "typesafe" | "heuristic"; apiKeyEnv?: string },
    { mode: "typesafe" | "heuristic"; apiKeyEnv: string }
  >;
  readonly authorConcurrency: z<number | undefined, number>;
  readonly categories: z<Partial<CategorySectionFlags>, CategorySectionFlags>;
  readonly extraNotes: z<boolean | undefined, boolean>;
  readonly maxExtraNotesTokens: z<number | undefined, number | undefined>;
  readonly workingFacts: z<boolean | undefined, boolean>;
  readonly maxWorkingFactsTokens: z<number | undefined, number | undefined>;
  readonly steering: z<CompactionSteeringMode | undefined, CompactionSteeringMode>;
  readonly jevProbes: z<Partial<JevProbeFlags> | undefined, JevProbeFlags | undefined>;
  readonly maxContentTokens: z<number | undefined, number>;
  readonly diagnosticsDir: z<string | undefined, string>;
} = {
  models: modelsSchema,
  jev: jevSchema,
  authorConcurrency: z.number().step(1).min(1).default(1),
  categories: categoriesSchema,
  extraNotes: z.boolean().default(false),
  maxExtraNotesTokens: z.union([z.number().step(1).min(1), z.const(undefined)]) as unknown as z<
    number | undefined,
    number | undefined
  >,
  workingFacts: z.boolean().default(false),
  maxWorkingFactsTokens: z.union([z.number().step(1).min(1), z.const(undefined)]) as unknown as z<
    number | undefined,
    number | undefined
  >,
  steering: z.union(["auto", "off"]).default("auto"),
  jevProbes: z.union([jevProbesSchema, z.const(undefined)]) as unknown as z<
    Partial<JevProbeFlags> | undefined,
    JevProbeFlags | undefined
  >,
  maxContentTokens: z.number().step(1).min(1).default(10000),
  diagnosticsDir: z.string().default(""),
};

/**
 * Keys `BasicCompactionEngine.resolveConfig` accepts. The base rejects anything else
 * (`unknown key "…"`) before applying defaults — measured on the installed 0.3.0-rc.1
 * engine. The loader still sees the whole row
 * through `static Config`; only the inherited projection is forwarded to `super()`.
 */
const BASIC_CONFIG_KEYS = [
  "thresholdRatio",
  "headroomTokens",
  "retainRatio",
  "retainTokens",
  "summarizationProvider",
  "summarizationModel",
  "maxTokens",
  "compactionRetries",
  "maxOverflowRetries",
  "modelPolicies",
  "auto",
] as const satisfies readonly (keyof BasicCompactionConfig)[];

/** The inherited policy block, with plugin keys removed so the base's closed key set accepts it. */
export function inheritedPolicyConfig(whole: OntoCompactWholeConfig): BasicCompactionConfig {
  const policy: BasicCompactionConfig = {};
  for (const key of BASIC_CONFIG_KEYS) {
    if (whole[key] !== undefined) {
      // The two config types share these keys; the assignment is the projection, not a conversion.
      (policy as Record<string, unknown>)[key] = whole[key];
    }
  }
  return policy;
}

/** The whole validated config: the base's policy keys plus the plugin's. */
export type OntoCompactWholeConfig = BasicCompactionConfig & {
  models?: CategoryModelPolicy | undefined;
  jev: { mode: "typesafe" | "heuristic"; apiKeyEnv: string };
  authorConcurrency: number;
  categories: CategorySectionFlags;
  extraNotes: boolean;
  maxExtraNotesTokens?: number | undefined;
  workingFacts: boolean;
  maxWorkingFactsTokens?: number | undefined;
  steering: CompactionSteeringMode;
  jevProbes?: JevProbeFlags | undefined;
  maxContentTokens: number;
  diagnosticsDir: string;
};

export interface OntoCompactConfig {
  models?: CategoryModelPolicy | undefined;
  jev: { mode: "typesafe" | "heuristic"; apiKeyEnv: string };
  authorConcurrency: number;
  categories: CategorySectionFlags;
  extraNotes: boolean;
  maxExtraNotesTokens?: number | undefined;
  workingFacts: boolean;
  maxWorkingFactsTokens?: number | undefined;
  steering?: CompactionSteeringMode;
  jevProbes?: JevProbeFlags | undefined;
  maxContentTokens: number;
  diagnosticsDir: string;
}

export interface OntoCompactResolvedConfig {
  /** Optional explicit user opt-in overrides by category (`T2` prefix, `T3` summary, `T4` reasoning). Omitted categories default to the active session model. */
  readonly models?: CategoryModelPolicy | undefined;
  readonly jev: { readonly mode: "typesafe" | "heuristic"; readonly apiKeyEnv: string };
  readonly authorConcurrency: number;
  readonly categories: CategorySectionFlags;
  readonly extraNotes: boolean;
  readonly maxExtraNotesTokens?: number | undefined;
  readonly workingFacts: boolean;
  readonly maxWorkingFactsTokens?: number | undefined;
  readonly steering: CompactionSteeringMode;
  readonly jevProbes?: JevProbeFlags | undefined;
  readonly maxContentTokens: number;
  readonly diagnosticsDir: string;
}

/** What the hook stashes per compaction so the post-commit wrapper can write the record. */
interface StashedCompaction {
  readonly compactionId: string;
  readonly artifact: CheckpointManifestArtifact;
  readonly receipt: PluginReceipt;
  readonly alignedSeqRange: { start: number; end: number };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate `config` through `static Config`, then apply the one guard schemastery lacks: a
 * schemastery object is loose by default (unknown keys pass through `merge(result, data)`), so
 * any key outside the two composed dicts is a configuration error and throws here.
 */
export function resolvePluginConfig(
  config: unknown,
  schema: z<Partial<OntoCompactWholeConfig>, OntoCompactWholeConfig> = OntoCompactEngine.Config,
): { whole: OntoCompactWholeConfig; plugin: OntoCompactResolvedConfig } {
  const whole = schema(config ?? {});
  if (!isPlainObject(whole)) {
    throw new Error("onto-compact-dsh: config must be an object");
  }
  const known = new Set<string>();
  const base = (schema as unknown as { list?: Array<{ dict?: Record<string, unknown> }> }).list;
  if (Array.isArray(base)) {
    for (const inner of base) for (const key of Object.keys(inner?.dict ?? {})) known.add(key);
  }
  for (const key of Object.keys((schema as unknown as { dict?: Record<string, unknown> }).dict ?? {})) known.add(key);
  for (const key of Object.keys(whole as Record<string, unknown>)) {
    if (!known.has(key)) {
      throw new Error(`onto-compact-dsh: unknown config key "${key}"`);
    }
  }
  const {
    models,
    jev,
    authorConcurrency,
    categories,
    extraNotes,
    maxExtraNotesTokens,
    workingFacts,
    maxWorkingFactsTokens,
    steering,
    jevProbes,
    maxContentTokens,
    diagnosticsDir,
  } = whole;
  if (!Number.isInteger(authorConcurrency) || authorConcurrency < 1) {
    throw new Error(`onto-compact-dsh: authorConcurrency must be a positive integer (got ${authorConcurrency})`);
  }
  const resolvedModels = normalizeModelsConfig(models);
  return {
    whole,
    plugin: {
      ...(resolvedModels !== undefined ? { models: resolvedModels } : {}),
      jev: { mode: jev.mode, apiKeyEnv: jev.apiKeyEnv },
      authorConcurrency,
      categories: { ...categories },
      extraNotes: extraNotes === true,
      ...(typeof maxExtraNotesTokens === "number" ? { maxExtraNotesTokens } : {}),
      workingFacts: workingFacts === true,
      ...(typeof maxWorkingFactsTokens === "number" ? { maxWorkingFactsTokens } : {}),
      steering: steering === "off" ? "off" : "auto",
      ...(jevProbes !== undefined ? { jevProbes: { ...jevProbes } } : {}),
      maxContentTokens,
      diagnosticsDir,
    },
  };
}

function isReplaceSurfaceOp(event: DshEvent): boolean {
  const op = event.surfaceOp;
  return op === "replace" || (typeof op === "object" && op !== null && op.op === "replace");
}

function replaceTargetsAtOrBefore(event: DshEvent, cutoffSeq: number): boolean {
  const op = event.surfaceOp;
  if (typeof op === "object" && op !== null && op.op === "replace") {
    if (op.startSeq <= cutoffSeq || op.endSeq <= cutoffSeq) return true;
  }
  if (
    Array.isArray(event.sourceEventSeqs) &&
    event.sourceEventSeqs.some((s) => typeof s === "number" && s <= cutoffSeq)
  ) {
    return true;
  }
  return op === "replace";
}

function replaceCoversSeq(event: DshEvent, targetSeq: number): boolean {
  const op = event.surfaceOp;
  if (typeof op === "object" && op !== null && op.op === "replace") {
    if (targetSeq >= op.startSeq && targetSeq <= op.endSeq) return true;
  }
  if (Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.includes(targetSeq)) {
    return true;
  }
  return false;
}

/**
 * When projecting a prefix truncated at `liveUpToSeq`, strip any `compaction/prune` or
 * `compaction/summary` (or individual shadowed seqs) whose paired replacement surface event
 * (`tool/result` stub or checkpoint `user/message`) lies past `liveUpToSeq`. Without this guard,
 * cutting between a compaction record and its replacement event deletes live nodes without
 * inserting their replacements (producing unanswered tool calls or a `[system]`-only surface).
 */
function stripSplitCompactionsAtBoundary(
  events: readonly DshEvent[],
  liveUpToSeq: number,
): readonly DshEvent[] {
  const futureReplaces = events.filter(
    (e) => e.seq > liveUpToSeq && isReplaceSurfaceOp(e),
  );
  if (futureReplaces.length === 0) return events;

  const futureToolReplaces = futureReplaces.filter((e) => e.type === "tool/result");
  const futureSummaryReplaces = futureReplaces.filter((e) => e.type === "user/message");
  if (futureToolReplaces.length === 0 && futureSummaryReplaces.length === 0) return events;

  const prefixReplaces = events.filter(
    (e) => e.seq <= liveUpToSeq && isReplaceSurfaceOp(e),
  );

  const sanitized: DshEvent[] = [];
  for (const event of events) {
    if (event.seq > liveUpToSeq) break;
    if (event.type === "compaction/prune" && futureToolReplaces.length > 0) {
      const shadowed = event.data?.["shadowedSeqs"];
      if (Array.isArray(shadowed)) {
        const keptShadowed = shadowed.filter((s): s is number => {
          if (typeof s !== "number") return false;
          const replacedInPrefix = prefixReplaces.some(
            (r) => r.seq > event.seq && r.type === "tool/result" && replaceCoversSeq(r, s),
          );
          if (replacedInPrefix) return true;
          const replacedInFuture = futureToolReplaces.some(
            (r) => replaceCoversSeq(r, s) || r.surfaceOp === "replace",
          );
          return !replacedInFuture;
        });
        if (keptShadowed.length === 0) continue;
        if (keptShadowed.length !== shadowed.length) {
          sanitized.push({
            ...event,
            data: {
              ...event.data,
              shadowedSeqs: keptShadowed,
            },
          });
          continue;
        }
      }
    } else if (event.type === "compaction/summary" && futureSummaryReplaces.length > 0) {
      const shadowed = Array.isArray(event.data?.["shadowedSeqs"])
        ? (event.data["shadowedSeqs"] as unknown[]).filter((s): s is number => typeof s === "number")
        : [];
      const hasPrefixCheckpoint = prefixReplaces.some(
        (r) =>
          r.seq > event.seq &&
          r.type === "user/message" &&
          (shadowed.length === 0 ||
            r.surfaceOp === "replace" ||
            shadowed.some((s) => replaceCoversSeq(r, s))),
      );
      if (!hasPrefixCheckpoint) {
        const hasFutureCheckpoint = futureSummaryReplaces.some(
          (r) =>
            shadowed.length === 0 ||
            r.surfaceOp === "replace" ||
            shadowed.some((s) => replaceCoversSeq(r, s)),
        );
        if (hasFutureCheckpoint) continue;
      }
    }
    sanitized.push(event);
  }
  return sanitized;
}

/**
 * Reconstruct the full live-surface message prefix for `T2-Steer` warm KV-cache reuse (design/19).
 *
 * `BasicCompactionEngine.summarize()` supplies only `[system, ...shadowedSeqs]` (omitting the kept
 * tail) and runs after `pruneSession()` may have replaced earlier `tool/result` nodes with stubs.
 * Either truncation before the provider's prior-turn cache breakpoint or post-assistant prune
 * mutation of cached prefix nodes (`seq <= lastAssistantSeq`) invalidates KV-cache prefix reuse
 * (`cacheReadTokens === 0`).
 *
 * When a post-assistant `compaction/prune` mutated cached prefix nodes (`<= lastAssistantSeq`,
 * with no intervening `compaction/summary`), roll back ONLY those prefix-mutating prunes while
 * keeping both pre-assistant prunes (already cached by the provider) and post-assistant prunes
 * targeting uncached post-assistant `tool/result` nodes (`> lastAssistantSeq`). Honor
 * `liveUpToSeq` whenever it precedes the session tail; otherwise use `session.deriveMessages()`,
 * falling back to `fallbackMessages` only for minimal test stubs that lack `deriveMessages`.
 */
export function buildWarmPrefixMessages(
  session: Session,
  events: readonly DshEvent[],
  liveUpToSeq: number,
  fallbackMessages: readonly Message[],
): readonly Message[] {
  const hasDeriveMessages =
    typeof (session as { deriveMessages?: unknown }).deriveMessages === "function";
  const hasDeriveEventMessage =
    typeof (session as { deriveEventMessage?: unknown }).deriveEventMessage === "function";
  const hasEventAt = typeof (session as { eventAt?: unknown }).eventAt === "function";

  const deriveSurfaceMessages = (surfaceSeqs: readonly number[]): Message[] => {
    const derived: Message[] = [];
    for (const seq of surfaceSeqs) {
      const ev = session.eventAt(SessionSeq(seq));
      if (!ev) continue;
      const msg = session.deriveEventMessage(ev);
      if (msg !== null) derived.push(msg);
    }
    return derived;
  };

  const sessionSeq =
    typeof (session as { seq?: unknown }).seq === "number"
      ? (session as { seq: number }).seq
      : undefined;
  const truncatedByLiveUpTo =
    events.some((event) => event.seq > liveUpToSeq) ||
    (sessionSeq !== undefined && events.length > 0 && liveUpToSeq < sessionSeq - 1);
  const boundarySafeEvents = truncatedByLiveUpTo
    ? stripSplitCompactionsAtBoundary(events, liveUpToSeq)
    : events;

  let lastAssistantSeq = -1;
  for (const event of boundarySafeEvents) {
    if (event.seq > liveUpToSeq) break;
    if (event.type === "assistant/message") {
      lastAssistantSeq = event.seq;
    }
  }

  let hasPostAssistantPrefixPrune = false;
  let hasPostAssistantSummary = false;
  if (lastAssistantSeq >= 0) {
    for (const event of boundarySafeEvents) {
      if (event.seq <= lastAssistantSeq) continue;
      if (event.seq > liveUpToSeq) break;
      if (event.type === "compaction/summary") {
        hasPostAssistantSummary = true;
      } else if (event.type === "compaction/prune") {
        const shadowed = event.data?.["shadowedSeqs"];
        if (
          Array.isArray(shadowed) &&
          shadowed.some((s) => typeof s === "number" && s <= lastAssistantSeq)
        ) {
          hasPostAssistantPrefixPrune = true;
        }
      } else if (
        isReplaceSurfaceOp(event) &&
        event.type === "tool/result" &&
        replaceTargetsAtOrBefore(event, lastAssistantSeq)
      ) {
        hasPostAssistantPrefixPrune = true;
      }
    }
  }

  if (
    hasPostAssistantPrefixPrune &&
    !hasPostAssistantSummary &&
    lastAssistantSeq >= 0 &&
    hasEventAt &&
    hasDeriveEventMessage
  ) {
    const prefixSafeEvents: DshEvent[] = [];
    for (const event of boundarySafeEvents) {
      if (event.seq > liveUpToSeq) break;
      if (event.seq <= lastAssistantSeq) {
        prefixSafeEvents.push(event);
        continue;
      }
      if (event.type === "compaction/prune") {
        const shadowed = event.data?.["shadowedSeqs"];
        if (Array.isArray(shadowed)) {
          const postAssistantOnly = shadowed.filter(
            (s): s is number => typeof s === "number" && s > lastAssistantSeq,
          );
          if (postAssistantOnly.length > 0) {
            prefixSafeEvents.push({
              ...event,
              data: {
                ...event.data,
                shadowedSeqs: postAssistantOnly,
              },
            });
          }
        }
        continue;
      }
      if (isReplaceSurfaceOp(event) && replaceTargetsAtOrBefore(event, lastAssistantSeq)) {
        continue;
      }
      prefixSafeEvents.push(event);
    }
    const surface = projectLiveSurface(prefixSafeEvents, liveUpToSeq, {
      applyPrunes: true,
    }).surface;
    const derived = deriveSurfaceMessages(surface.map((node) => node.seq));
    if (derived.length > 0) return derived;
  }

  if (truncatedByLiveUpTo && hasEventAt && hasDeriveEventMessage) {
    const surface = projectLiveSurface(boundarySafeEvents, liveUpToSeq, {
      applyPrunes: true,
    }).surface;
    const derived = deriveSurfaceMessages(surface.map((node) => node.seq));
    if (derived.length > 0) return derived;
  }

  if (hasDeriveMessages) {
    const derived = session.deriveMessages();
    if (derived.length > 0) return derived;
  }

  return fallbackMessages;
}

export class OntoCompactEngine extends BasicCompactionEngine {
  // Inherit the base class's exact inject list so host runtime additions (e.g. `sessionProjections`
  // in DSH 0.3.0-rc.1) are never dropped by a hardcoded subset.
  static override inject = BasicCompactionEngine.inject;

  /**
   * The base's policy schema (thresholdRatio, retainRatio, headroomTokens, retainTokens,
   * summarizationProvider, summarizationModel, maxTokens, compactionRetries,
   * maxOverflowRetries, modelPolicies, auto) composed with the plugin's keys through
   * schemastery's `intersect` — the composition the installed `@deepseek-ai/schemastery` provides.
   */
  static override Config: z<Partial<OntoCompactWholeConfig>, OntoCompactWholeConfig> = z.intersect([
    BasicCompactionEngine.Config as unknown as z<Partial<OntoCompactWholeConfig>, OntoCompactWholeConfig>,
    z.object({ ...ONTO_COMPACT_CONFIG_KEYS }) as unknown as z<Partial<OntoCompactWholeConfig>, OntoCompactWholeConfig>,
  ]) as unknown as z<Partial<OntoCompactWholeConfig>, OntoCompactWholeConfig>;

  /** The plugin's own validated view; the base keeps `this.config` for policy. */
  readonly pluginConfig: OntoCompactResolvedConfig;

  private readonly stashed = new WeakMap<Session, Map<string, StashedCompaction>>();
  private readonly recorded = new WeakMap<Session, Set<string>>();
  private readonly judgeBackend: ReturnType<typeof createConfiguredJevBackend>;
  private readonly jevPath: JevPath;
  private readonly diagnosticsDir: string;

  constructor(ctx: Context, config: Partial<OntoCompactWholeConfig> = {}) {
    const resolved = resolvePluginConfig(config);
    // The base re-validates with a closed key set and throws on `author` / `jev` / ….
    // Every inherited policy key still reaches `super()`; plugin keys stay on `pluginConfig`.
    super(ctx, inheritedPolicyConfig(resolved.whole));
    this.pluginConfig = resolved.plugin;

    let jevPath: JevPath;
    let judgeBackend: ReturnType<typeof createConfiguredJevBackend>;
    if (resolved.plugin.jev.mode === "typesafe") {
      judgeBackend = createConfiguredJevBackend({
        root: process.cwd(),
        apiKeyEnv: resolved.plugin.jev.apiKeyEnv,
      });
      if (judgeBackend === undefined) {
        throw new Error(
          `onto-compact-dsh: jev.mode is "typesafe" but ${resolved.plugin.jev.apiKeyEnv} is not set (fail-closed; heuristic fallback is disallowed)`,
        );
      }
      jevPath = "typesafe";
    } else {
      judgeBackend = undefined;
      jevPath = "heuristic";
    }
    this.jevPath = jevPath;
    this.judgeBackend = judgeBackend;

    try {
      this.diagnosticsDir = resolveDiagnosticsDir(resolved.plugin.diagnosticsDir);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(message.startsWith("onto-compact-dsh:") ? message : `onto-compact-dsh: ${message}`);
    }
    try {
      mkdirSync(this.diagnosticsDir, { recursive: true });
      writePluginStartupConfig(this.diagnosticsDir, {
        extraNotes: resolved.plugin.extraNotes,
        ...(resolved.plugin.maxExtraNotesTokens !== undefined
          ? { maxExtraNotesTokens: resolved.plugin.maxExtraNotesTokens }
          : {}),
        workingFacts: resolved.plugin.workingFacts,
        ...(resolved.plugin.maxWorkingFactsTokens !== undefined
          ? { maxWorkingFactsTokens: resolved.plugin.maxWorkingFactsTokens }
          : {}),
        steering: resolved.plugin.steering,
        jevProbes: {
          closureVerification: resolved.plugin.jevProbes?.closureVerification === true,
          technicalAnchor: resolved.plugin.jevProbes?.technicalAnchor === true,
          instinctConsolidation: resolved.plugin.jevProbes?.instinctConsolidation === true,
        },
        categories: { ...resolved.plugin.categories },
        jev: { mode: resolved.plugin.jev.mode },
        authorConcurrency: resolved.plugin.authorConcurrency,
        maxContentTokens: resolved.plugin.maxContentTokens,
        ...(resolved.plugin.models !== undefined ? { models: resolved.plugin.models } : {}),
      });
    } catch {
      // The directory may be unwritable at construction time (mounted later by the eval);
      // the receipt append will surface the failure per compaction instead of refusing to load.
    }
  }

  /**
   * The sole hook: seq-align the hook input to the live surface, project the span, run the
   * engine (cold mode, configured JEV path), validate the checkpoint, and return it as safe
   * text blocks with the authoring call's measured usage.
   */
  protected override async summarize(
    input: HookInput,
    agent: HookAgent,
    signal?: AbortSignal,
  ): Promise<HookResult> {
    const startedAt = Date.now();
    const session = agent.session;
    const liveUpToSeq = session.seq;
    const events = session.snapshotEvents() as unknown as readonly DshEvent[];
    const aligned = alignHookInputToSurface(input as HookMessageInput, events, liveUpToSeq);

    // The shadowed set is positional, not a numeric interval: a prune stub's seq can sit
    // above the last surface node. `endSeq` is the numeric max so the projector does not stop
    // before a stub that belongs to the set; membership (`shadowedSeqs`) decides span content.
    const span: ProjectedSpan = projectSessionSpan(
      { header: { type: "session", version: 4, id: session.id, createdAt: 0, cwd: "", delegationDepth: session.header.delegationDepth ?? 0 }, events: events as DshEvent[] },
      {
        startSeq: Math.min(...aligned.shadowedSeqs),
        endSeq: Math.max(...aligned.shadowedSeqs),
        liveUpToSeq,
        shadowedSeqs: aligned.shadowedSeqs,
        applyPrunesToLiveSurface: true,
      },
    );

    const sessionRoute = resolveSessionRoute(agent);
    const categoryRoutes: Record<LlmTaskCategory, ModelRoute> = {
      T2: this.pluginConfig.models?.prefix ?? sessionRoute,
      T3: this.pluginConfig.models?.summary ?? sessionRoute,
      T4: this.pluginConfig.models?.reasoning ?? sessionRoute,
    };

    const prefixMatchesSession =
      categoryRoutes.T2.provider === sessionRoute.provider &&
      categoryRoutes.T2.model === sessionRoute.model;
    const toolHistory =
      prefixMatchesSession &&
      typeof (session as { toolHistory?: () => unknown }).toolHistory === "function"
        ? (session as { toolHistory: () => import("@deepseek-ai/dsh-llm").GenerateOptions["toolHistory"] }).toolHistory()
        : undefined;
    const routedReasoningEffort = prefixMatchesSession
      ? session.requestHeader()?.config?.reasoningEffort
      : undefined;
    const warmPrefixMessages = prefixMatchesSession
      ? buildWarmPrefixMessages(session, events, liveUpToSeq, input.messages)
      : [];
    const warmPrefix =
      prefixMatchesSession && warmPrefixMessages.length > 0
        ? {
            messages: warmPrefixMessages,
            ...(input.tools !== undefined ? { tools: input.tools } : {}),
            ...(toolHistory !== undefined ? { toolHistory } : {}),
            ...(routedReasoningEffort !== undefined ? { reasoningEffort: routedReasoningEffort } : {}),
          }
        : undefined;

    const transport = createHookLlmClient((this.ctx as Context & { llm: import("@deepseek-ai/dsh-llm").LlmRuntime }).llm, {
      categoryRoutes,
      sessionId: session.id as unknown as string,
      maxTokens: AUTHORING_CAP,
      reasoningEffort: "low",
      ...(warmPrefix !== undefined ? { warmPrefix } : {}),
    });
    const cacheTtlMs = DEFAULT_POLICY.cacheTtlMs;
    const cacheState: CacheState =
      prefixMatchesSession &&
      warmPrefixMessages.length > 0 &&
      (span.lastActivityTime <= 0 || startedAt - span.lastActivityTime <= cacheTtlMs)
        ? "warm"
        : "cold";

    const policy: Partial<CacheLifecyclePolicy> = {
      provider: categoryRoutes.T2.provider,
      model: categoryRoutes.T2.model,
      coldSummarizer: categoryRoutes.T3,
      categoryModels: {
        prefix: categoryRoutes.T2,
        summary: categoryRoutes.T3,
        reasoning: categoryRoutes.T4,
      },
      steering: this.pluginConfig.steering,
      maxCheckpointTokens: this.pluginConfig.maxContentTokens,
      ...(hasAnyFlag(this.pluginConfig.categories)
        ? { categorySections: { ...this.pluginConfig.categories } }
        : {}),
      ...(this.pluginConfig.extraNotes ? { extraNotes: true } : {}),
      ...(this.pluginConfig.maxExtraNotesTokens !== undefined
        ? { maxExtraNotesTokens: this.pluginConfig.maxExtraNotesTokens }
        : {}),
      ...(this.pluginConfig.workingFacts ? { workingFacts: true } : {}),
      ...(this.pluginConfig.maxWorkingFactsTokens !== undefined
        ? { maxWorkingFactsTokens: this.pluginConfig.maxWorkingFactsTokens }
        : {}),
      ...(this.pluginConfig.jevProbes &&
      (this.pluginConfig.jevProbes.closureVerification ||
        this.pluginConfig.jevProbes.technicalAnchor ||
        this.pluginConfig.jevProbes.instinctConsolidation)
        ? { jevProbes: { ...this.pluginConfig.jevProbes } }
        : {}),
    };
    const orchestrator = new OntoCompactOrchestrator({
      policy,
      ...(this.judgeBackend ? { judgeBackend: this.judgeBackend } : {}),
      ...(this.jevPath === "typesafe" ? { jevFailClosed: true } : {}),
      authorConcurrency: this.pluginConfig.authorConcurrency,
      primaryLlm: transport.client,
      coldLlm: transport.client,
    });

    const result = await orchestrator.compact(span, {
      cacheState,
      triggerKind: "manual",
      compactionId: liveCompactionId(session),
      ...(signal ? { signal } : {}),
    });

    if (this.jevPath === "typesafe") {
      const jev = result.diagnosticReceipt.jevCalibration;
      const winFail = (jev.windowFailures1A ?? 0) + (jev.windowFailures1B ?? 0);
      if (jev.usedFallback || winFail > 0) {
        throw new Error(
          `onto-compact-dsh: jev.mode is "typesafe" but Stage 1 JEV degraded (usedFallback=${jev.usedFallback}, windowFailures=${winFail}${jev.fallbackReason ? `, reason=${jev.fallbackReason}` : ""})`,
        );
      }
    }

    // Validation gate: round-trip, shrink, and hard structural invariants (INV-01, INV-05, INV-06)
    // fail closed before anything is returned. Soft LLM-content invariants (INV-02, INV-03, INV-04)
    // — including core P-core-32 scope-lint residuals — are recorded honestly in `PluginReceipt.invariants`
    // and warned, never aborting live compaction into an unbounded retry loop.
    const text = result.checkpoint.renderedText;
    const roundTrip = parseCheckpoint(text, { manifest: result.checkpoint.manifestArtifact });
    if (roundTrip.isLegacyFallback || roundTrip.manifestCorrupt) {
      throw new Error(`onto-compact-dsh: checkpoint does not round-trip through parseCheckpoint (source ${roundTrip.manifestSource})`);
    }
    assertShrinkInvariant(result.checkpoint.tokenCount, span.shadowedRouteTokenCount);
    // Boundary guard for zero-card single-checkpoint spans (`shadowedSeqs = [priorCheckpoint]`):
    // `span.shadowedRouteTokenCount` includes DSH's `frameSummary` wrapper while
    // `result.checkpoint.tokenCount` is unframed. If re-serializing the carried-forward manifest
    // does not strictly shrink the unframed body itself, DSH's `framedSummaryTokenCount >=
    // shadowedRouteTokenCount` check will reject it; fail closed here before `stashCompaction` so no
    // orphaned stash entry, manifest record (P-dsh-05), or receipt is produced.
    if (span.cards.length === 0 && aligned.shadowedSeqs.length === 1 && span.priorCheckpointText !== undefined) {
      const priorBodyTokens = singleCheckpointBodyTokens(events, aligned.shadowedSeqs[0]!);
      if (priorBodyTokens !== undefined) {
        assertShrinkInvariant(result.checkpoint.tokenCount, priorBodyTokens);
      }
    }
    const scan = scanCheckpointInvariants(text);
    if (!structuralInvariantsClean(scan)) {
      const summary = HARD_STRUCTURAL_INVARIANTS
        .filter((id) => scan.counts[id] > 0)
        .map((id) => `${id}=${scan.counts[id]}`)
        .join(", ");
      const detail = HARD_STRUCTURAL_INVARIANTS
        .flatMap((id) => scan.diagnostics[id] ?? [])
        .slice(0, 4)
        .join(" | ");
      throw new Error(
        `onto-compact-dsh: checkpoint violates structural invariants: ${summary}${detail.length > 0 ? ` (${detail})` : ""}`,
      );
    }
    const softSummary = SOFT_CONTENT_INVARIANTS
      .filter((id) => scan.counts[id] > 0)
      .map((id) => `${id}=${scan.counts[id]}`)
      .join(", ");
    if (softSummary.length > 0) {
      const softDetail = SOFT_CONTENT_INVARIANTS
        .flatMap((id) => scan.diagnostics[id] ?? [])
        .slice(0, 3)
        .join(" | ");
      this.ctx.logger.warn(
        `onto-compact-dsh: checkpoint recorded soft content-ratchet residuals: ${softSummary}${softDetail.length > 0 ? ` (${softDetail})` : ""}`,
      );
    }

    const usage = transport.usage();
    const probeActivity = (
      result.diagnosticReceipt as { probeActivity?: PluginReceiptProbeActivity }
    ).probeActivity;
    const receipt = buildPluginReceipt({
      compactionId: result.diagnosticReceipt.compactionId,
      sessionId: session.id,
      outcome: result.diagnosticReceipt.outcome,
      alignedSeqRange: aligned.shadowedRange,
      shadowedSeqCount: aligned.shadowedSeqs.length,
      cards: span.cards.length,
      jev: {
        path: this.jevPath,
        stats: result.diagnosticReceipt.jevCalibration,
      },
      sessionRoute,
      categoryRoutes,
      usage,
      usageByCategory: transport.usageByCategory(),
      usageByModel: transport.usageByModel(),
      estimates: {
        checkpointTokens: result.checkpoint.tokenCount,
        shadowedRouteTokens: span.shadowedRouteTokenCount,
        framedSummaryTokens: result.framedSummaryTokenCount,
        truncationRiskCount: result.diagnosticReceipt.funnel.truncationRiskCount ?? 0,
      },
      categoryFlags: this.pluginConfig.categories,
      policyFlags: {
        extraNotes: this.pluginConfig.extraNotes,
        workingFacts: this.pluginConfig.workingFacts,
        jevProbes: {
          closureVerification: this.pluginConfig.jevProbes?.closureVerification === true,
          technicalAnchor: this.pluginConfig.jevProbes?.technicalAnchor === true,
          instinctConsolidation: this.pluginConfig.jevProbes?.instinctConsolidation === true,
        },
      },
      ...(probeActivity !== undefined ? { probeActivity } : {}),
      steering: {
        status: result.steering.status,
        appliedKnobs: { ...result.steering.appliedKnobs },
        ...(result.steering.fallbackReason !== undefined
          ? { fallbackReason: result.steering.fallbackReason }
          : {}),
      },
      invariants: scan.counts,
      invariantDiagnostics: scan.diagnostics,
      durationMs: Date.now() - startedAt,
    });

    this.stashCompaction(session, {
      compactionId: result.diagnosticReceipt.compactionId,
      artifact: result.checkpoint.manifestArtifact,
      receipt,
      alignedSeqRange: aligned.shadowedRange,
    });

    const summary = [{ type: "text" as const, text }];
    return {
      summary,
      rawOutput: summary,
      provider: sessionRoute.provider,
      model: sessionRoute.model,
      maxTokens: AUTHORING_CAP,
      ...(usage.reportedCalls > 0 ? { usage: toTokenUsage(usage) } : {}),
    };
  }

  private readonly stashCompaction = (session: Session, entry: StashedCompaction): void => {
    let map = this.stashed.get(session);
    if (!map) {
      map = new Map();
      this.stashed.set(session, map);
    }
    map.set(entry.compactionId, entry);
    // Also key by the live bracket when the receipt carries a different id form.
    const liveId = liveCompactionId(session);
    if (liveId.length > 0 && liveId !== entry.compactionId) map.set(liveId, entry);
  };

  /** Post-commit: exactly one manifest record per compactionId, then the receipt line. */
  private readonly commitPluginRecords = (session: Session, result: CompactionResult | null): void => {
    if (result === null) return;
    const compactionId = String(result.compactionId);
    let recorded = this.recorded.get(session);
    if (!recorded) {
      recorded = new Set();
      this.recorded.set(session, recorded);
    }
    if (recorded.has(compactionId)) return;

    const entry = this.stashed.get(session)?.get(compactionId);
    if (entry === undefined) {
      throw new Error(
        `onto-compact-dsh: compaction ${compactionId} committed without a stashed artifact; refusing to write a partial manifest record`,
      );
    }
    const record = buildManifestJournalRecord(entry.artifact);
    appendPluginRecord(session, record.type, record.data);
    recorded.add(compactionId);

    if (this.diagnosticsDir.length > 0) {
      try {
        appendPluginReceipt(this.diagnosticsDir, entry.receipt);
      } catch (error) {
        this.ctx.logger.warn(
          `onto-compact-dsh: could not append the receipt for ${compactionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  override async compactIfNeeded(
    agent: Agent,
    trigger: Parameters<CompactionEngine["compactIfNeeded"]>[1],
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const result = await super.compactIfNeeded(agent, trigger, signal);
    this.commitPluginRecords(agent.session, result);
    return result;
  }

  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    return super.compactNow(agent, signal, sourceCommandId).then((result) => {
      this.commitPluginRecords(agent.session, result);
      return result;
    });
  }

  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const result = await super.compactRegion(start, end, agent, signal);
    this.commitPluginRecords(agent.session, result);
    return result;
  }
}

const ALLOWED_MODEL_KEYS = new Set(["prefix", "summary", "reasoning"]);

function normalizeModelsConfig(models: CategoryModelPolicy | undefined): CategoryModelPolicy | undefined {
  if (models === undefined) return undefined;
  if (!isPlainObject(models)) {
    throw new Error("onto-compact-dsh: models must be an object when provided");
  }
  for (const key of Object.keys(models)) {
    if (!ALLOWED_MODEL_KEYS.has(key)) {
      throw new Error(`onto-compact-dsh: unknown models key "${key}"`);
    }
  }
  const normalized: { prefix?: ModelRoute; summary?: ModelRoute; reasoning?: ModelRoute } = {};
  for (const key of ["prefix", "summary", "reasoning"] as const) {
    const raw = models[key];
    if (raw === undefined) continue;
    if (!isPlainObject(raw)) {
      throw new Error(`onto-compact-dsh: models.${key} must be an object with non-empty provider and model`);
    }
    for (const subKey of Object.keys(raw)) {
      if (subKey !== "provider" && subKey !== "model") {
        throw new Error(`onto-compact-dsh: unknown models.${key} key "${subKey}"`);
      }
    }
    const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
    const model = typeof raw.model === "string" ? raw.model.trim() : "";
    if (provider.length === 0 || model.length === 0) {
      throw new Error(`onto-compact-dsh: models.${key} requires non-empty provider and model`);
    }
    normalized[key] = { provider, model };
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/**
 * Resolve the active session provider/model, mirroring `BasicCompactionEngine`:
 * latest routed `session.requestHeader()?.config` first, then `agent.options`, else fail closed.
 */
function resolveSessionRoute(agent: HookAgent): ModelRoute {
  const latest = agent.session.requestHeader()?.config;
  if (latest && latest.provider.trim().length > 0 && latest.model.trim().length > 0) {
    return { provider: latest.provider.trim(), model: latest.model.trim() };
  }
  const optProvider = agent.options.provider?.trim() ?? "";
  const optModel = agent.options.model?.trim() ?? "";
  if (optProvider.length > 0 && optModel.length > 0) {
    return { provider: optProvider, model: optModel };
  }
  throw new Error(
    "onto-compact-dsh: no active session provider/model available for compaction (route one request or set AgentOptions provider/model)",
  );
}

/** The newest `compaction/start` not yet closed — the bracket the inherited engine opened for this hook. */
function liveCompactionId(session: Session): string {
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq));
    if (event === undefined) continue;
    if (event.type === "compaction/end") return "";
    if (event.type === "compaction/start") return String(event.data.compactionId);
  }
  return "";
}

function hasAnyFlag(flags: CategorySectionFlags): boolean {
  return Object.values(flags).some((v) => v === true);
}

/**
 * When a zero-card span shadows only a single prior `compact-checkpoint` message framed by
 * `BasicCompactionEngine` (`[preamble + <compacted-summary>, ...body, </compacted-summary>]`),
 * return the token estimate of its unframed summary body so `summarize()` can enforce shrink
 * symmetrically before DSH re-applies `frameSummary()`.
 */
function singleCheckpointBodyTokens(
  events: readonly DshEvent[],
  seq: number,
): number | undefined {
  const ev = events.find((e) => e.seq === seq);
  if (!ev || ev.type !== "user/message") return undefined;
  const data = ev.data as Record<string, unknown> | undefined;
  const msg = (data?.["message"] as Record<string, unknown> | undefined) ?? data;
  if (!msg) return undefined;
  const source = msg["source"] as { kind?: unknown } | undefined;
  const content = msg["content"];
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const textBlocks = content
    .filter((b): b is { type: string; text: string } =>
      Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"),
    )
    .map((b) => b.text);
  if (textBlocks.length === 0) return undefined;
  const isCheckpoint =
    source?.kind === "compact-checkpoint" || textBlocks.some((t) => t.includes("<compacted-summary>"));
  if (!isCheckpoint) return undefined;
  if (
    textBlocks.length >= 3 &&
    textBlocks[0]!.trimEnd().endsWith("<compacted-summary>") &&
    textBlocks[textBlocks.length - 1]!.trim() === "</compacted-summary>"
  ) {
    return estimateTextTokens(textBlocks.slice(1, -1).join("\n"));
  }
  return estimateTextTokens(textBlocks.join("\n"));
}

function toTokenUsage(usage: TransportUsage): { inputTokens: number; outputTokens: number; totalTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } {
  const out: { inputTokens: number; outputTokens: number; totalTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  };
  if (usage.totalTokens > 0) out.totalTokens = usage.totalTokens;
  if (usage.cacheReadTokens > 0) out.cacheReadTokens = usage.cacheReadTokens;
  if (usage.cacheWriteTokens > 0) out.cacheWriteTokens = usage.cacheWriteTokens;
  return out;
}

export default OntoCompactEngine;
