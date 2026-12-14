/**
 * The plugin's per-compaction diagnostic receipt: one JSON line under `diagnosticsDir`.
 *
 * Schema v2 (design/14): compaction id, aligned seq range, card and JEV counts (plus provider-
 * reported `JudgeUsage`), resolved session route and per-category routes (`T2`/`T3`/`T4`),
 * summed provider-measured LLM usage, per-category usage (`T1`/`T2`/`T3`/`T4`), per-model usage
 * ledger (including `T1` JEV when reported), core token estimates (always flagged `estimated: true`),
 * category-flag state, INV-01..06 scan counts, and optional same-scan diagnostic strings
 * (first ten per nonzero invariant). Never enters the checkpoint text.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type {
  CategoryModelPolicy,
  CategorySectionFlags,
  CompactionDiagnosticReceipt,
  CompactionKnobs,
  CompactionSteeringMode,
  CompactionSteeringStatus,
  JevUsageStats,
  LlmTaskCategory,
  ModelRoute,
  WorkingFactLintDropSummary,
} from "onto-compact";
import type { CategoryTransportUsageMap, ModelUsageEntry, TransportUsage } from "./llm-adapter.js";
import { INVARIANT_IDS } from "./invariants.js";
import type { InvariantId, InvariantScan } from "./invariants.js";

export const PLUGIN_RECEIPT_SCHEMA_VERSION = 2 as const;

export type JevPath = "typesafe" | "heuristic";

export type ReceiptUsageByCategory = Partial<Record<"T1" | LlmTaskCategory, ModelUsageEntry>>;

export interface PluginReceiptPolicyFlags {
  extraNotes: boolean;
  workingFacts: boolean;
  jevProbes: {
    closureVerification: boolean;
    technicalAnchor: boolean;
    instinctConsolidation: boolean;
  };
}

export interface PluginReceiptProbeActivity {
  technicalAnchorCards: number;
  stage1ATechOverrides: number;
  closureVerificationCalls: number;
  closuresReopened: number;
  instinctConsolidationCalls: number;
  extraNotesPruneCalls: number;
  workingFactsAuthored: number;
  workingFactsDemotedToPointer: number;
  workingFactsTrimmed?: number;
  workingFactsRetired: number;
  workingFactsLintDropped: number;
  userScopeDowngrades?: number;
  userSpecConflictsDropped?: number;
  workingFactsBeliefRevisionCalls?: number;
  workingFactsBeliefArchived?: number;
  workingFactsLintDrops?: WorkingFactLintDropSummary[];
}

export interface PluginReceiptSteering {
  status: CompactionSteeringStatus;
  appliedKnobs: CompactionKnobs;
  fallbackReason?: string;
}

/**
 * Non-secret startup configuration snapshot written to `<diagnosticsDir>/onto-compact-config.json`
 * when `OntoCompactEngine` constructs (design/16 P1-4, P-dsh-11). Never includes API keys or
 * environment variable values.
 */
export interface PluginStartupConfig {
  extraNotes: boolean;
  maxExtraNotesTokens?: number;
  workingFacts: boolean;
  maxWorkingFactsTokens?: number;
  steering?: CompactionSteeringMode;
  jevProbes: {
    closureVerification: boolean;
    technicalAnchor: boolean;
    instinctConsolidation: boolean;
  };
  categories: CategorySectionFlags;
  jev: { mode: JevPath };
  authorConcurrency: number;
  maxContentTokens: number;
  models?: CategoryModelPolicy;
}

export interface PluginReceipt {
  schemaVersion: typeof PLUGIN_RECEIPT_SCHEMA_VERSION;
  compactionId: string;
  sessionId: string;
  /** ISO time the receipt was written. */
  timestamp: string;
  outcome: "committed" | "fallback_degraded" | "wake_aborted";
  alignedSeqRange: { start: number; end: number };
  shadowedSeqCount: number;
  cards: number;
  jev: {
    path: JevPath;
    /** Why the heuristic path ran when `mode` asked for typesafe, or why a typed scan degraded. */
    fallbackReason?: string;
    stage1ACalls: number;
    stage1BCalls: number;
    supersessionCalls: number;
    windowFailures1A: number;
    windowFailures1B: number;
    /** Provider-reported JEV usage summed across Stage 1A, Stage 1B, and supersession. */
    usage?: JevUsageStats;
  };
  /** Active session provider/model that triggered this compaction. */
  sessionRoute: ModelRoute;
  /** Resolved provider/model route per LLM task category (`T2` prefix, `T3` summary, `T4` reasoning). */
  categoryRoutes: Record<LlmTaskCategory, ModelRoute>;
  /** Provider-reported LLM usage summed over all authoring calls. Never estimated. */
  usage: TransportUsage;
  /** Provider-reported usage partitioned by task category (`T1` JEV + `T2`/`T3`/`T4` LLM). */
  usageByCategory: ReceiptUsageByCategory;
  /** Provider-reported usage partitioned by distinct `{ provider, model }` (including `T1` JEV). */
  usageByModel: ModelUsageEntry[];
  /**
   * The core's fixed-density estimator over the checkpoint and the shadowed span. ALWAYS an
   * estimate: `estimated: true` is a literal, never a computed flag.
   */
  estimates: {
    estimated: true;
    checkpointTokens: number;
    shadowedRouteTokens: number;
    framedSummaryTokens: number;
    truncationRiskCount: number;
  };
  categoryFlags: CategorySectionFlags;
  /** Resolved opt-in policy flags active during this compaction (design/16 P1-4, P-dsh-11). */
  policyFlags: PluginReceiptPolicyFlags;
  /** Optional probe and Track 3 activity counters forwarded from the core diagnostic receipt. */
  probeActivity?: PluginReceiptProbeActivity;
  /** Warm-prefix `T2-Steer` knob steering outcome (design/19). */
  steering?: PluginReceiptSteering;
  invariants: Record<InvariantId, number>;
  /** First ten scanner strings per nonzero invariant, in scan order; omitted on an all-zero scan. */
  invariantDiagnostics?: InvariantScan["diagnostics"];
  durationMs: number;
}

export interface BuildPluginReceiptInput {
  compactionId: string;
  sessionId: string;
  outcome: PluginReceipt["outcome"];
  alignedSeqRange: { start: number; end: number };
  shadowedSeqCount: number;
  cards: number;
  jev: {
    path: JevPath;
    fallbackReason?: string;
    stats: CompactionDiagnosticReceipt["jevCalibration"];
  };
  sessionRoute: ModelRoute;
  categoryRoutes: Record<LlmTaskCategory, ModelRoute>;
  usage: TransportUsage;
  usageByCategory: CategoryTransportUsageMap;
  usageByModel: ModelUsageEntry[];
  estimates: Omit<PluginReceipt["estimates"], "estimated">;
  categoryFlags: CategorySectionFlags;
  policyFlags?: PluginReceiptPolicyFlags;
  probeActivity?: PluginReceiptProbeActivity;
  steering?: PluginReceiptSteering;
  invariants: PluginReceipt["invariants"];
  invariantDiagnostics?: InvariantScan["diagnostics"];
  durationMs: number;
  now?: () => number;
}

const MAX_RECEIPT_LINT_DROPS = 10;
const MAX_RECEIPT_INVARIANT_DIAGNOSTICS = 10;

function normalizeInvariantDiagnostics(
  raw: InvariantScan["diagnostics"] | undefined,
  counts: PluginReceipt["invariants"],
): InvariantScan["diagnostics"] {
  const out: InvariantScan["diagnostics"] = {};
  for (const id of INVARIANT_IDS) {
    if (counts[id] <= 0) continue;
    const lines = raw?.[id];
    if (lines && lines.length > 0) out[id] = lines.slice(0, MAX_RECEIPT_INVARIANT_DIAGNOSTICS);
  }
  return out;
}

function normalizePluginProbeActivity(
  raw: PluginReceiptProbeActivity,
): PluginReceiptProbeActivity {
  const out: PluginReceiptProbeActivity = {
    technicalAnchorCards: raw.technicalAnchorCards,
    stage1ATechOverrides: raw.stage1ATechOverrides,
    closureVerificationCalls: raw.closureVerificationCalls,
    closuresReopened: raw.closuresReopened,
    instinctConsolidationCalls: raw.instinctConsolidationCalls,
    extraNotesPruneCalls: raw.extraNotesPruneCalls,
    workingFactsAuthored: raw.workingFactsAuthored,
    workingFactsDemotedToPointer: raw.workingFactsDemotedToPointer,
    workingFactsRetired: raw.workingFactsRetired,
    workingFactsLintDropped: raw.workingFactsLintDropped,
  };
  if (raw.workingFactsTrimmed !== undefined) {
    out.workingFactsTrimmed = raw.workingFactsTrimmed;
  }
  if (raw.userScopeDowngrades !== undefined) {
    out.userScopeDowngrades = raw.userScopeDowngrades;
  }
  if (raw.userSpecConflictsDropped !== undefined) {
    out.userSpecConflictsDropped = raw.userSpecConflictsDropped;
  }
  if (raw.workingFactsBeliefRevisionCalls !== undefined) {
    out.workingFactsBeliefRevisionCalls = raw.workingFactsBeliefRevisionCalls;
  }
  if (raw.workingFactsBeliefArchived !== undefined) {
    out.workingFactsBeliefArchived = raw.workingFactsBeliefArchived;
  }
  if (Array.isArray(raw.workingFactsLintDrops) && raw.workingFactsLintDrops.length > 0) {
    out.workingFactsLintDrops = raw.workingFactsLintDrops
      .slice(0, MAX_RECEIPT_LINT_DROPS)
      .map((d) => ({
        subject: d.subject,
        sourceSeq: d.sourceSeq,
        missingLiterals: [...d.missingLiterals],
      }));
  }
  return out;
}

export function buildPluginReceipt(input: BuildPluginReceiptInput): PluginReceipt {
  const usageByCategory: ReceiptUsageByCategory = {};
  const usageByModel: ModelUsageEntry[] = input.usageByModel.map((entry) => ({ ...entry }));

  const jevUsage = input.jev.stats.usage;
  if (jevUsage) {
    const t1Entry: ModelUsageEntry = {
      provider: input.jev.path,
      model: jevUsage.model ?? "jev-1.13.0",
      inputTokens: jevUsage.inputTokens,
      outputTokens: jevUsage.outputTokens,
      totalTokens: jevUsage.totalTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reportedCalls: jevUsage.reportedCalls,
      calls: input.jev.stats.batchCount,
    };
    usageByCategory.T1 = t1Entry;
    const existing = usageByModel.find(
      (e) => e.provider === t1Entry.provider && e.model === t1Entry.model,
    );
    if (existing) {
      existing.inputTokens += t1Entry.inputTokens;
      existing.outputTokens += t1Entry.outputTokens;
      existing.totalTokens += t1Entry.totalTokens;
      existing.reportedCalls += t1Entry.reportedCalls;
      existing.calls += t1Entry.calls;
    } else {
      usageByModel.push({ ...t1Entry });
    }
  }

  for (const key of ["T2", "T3", "T4"] as const) {
    const entry = input.usageByCategory[key];
    if (entry) usageByCategory[key] = { ...entry };
  }

  const invariantDiagnostics = normalizeInvariantDiagnostics(
    input.invariantDiagnostics,
    input.invariants,
  );
  const hasInvariantDiagnostics = INVARIANT_IDS.some(
    (id) => (invariantDiagnostics[id]?.length ?? 0) > 0,
  );

  const receipt: PluginReceipt = {
    schemaVersion: PLUGIN_RECEIPT_SCHEMA_VERSION,
    compactionId: input.compactionId,
    sessionId: input.sessionId,
    timestamp: new Date((input.now ?? Date.now)()).toISOString(),
    outcome: input.outcome,
    alignedSeqRange: { start: input.alignedSeqRange.start, end: input.alignedSeqRange.end },
    shadowedSeqCount: input.shadowedSeqCount,
    cards: input.cards,
    jev: {
      path: input.jev.path,
      ...(input.jev.fallbackReason !== undefined ? { fallbackReason: input.jev.fallbackReason } : {}),
      stage1ACalls: input.jev.stats.stage1ACalls,
      stage1BCalls: input.jev.stats.stage1BCalls,
      supersessionCalls: input.jev.stats.supersessionCalls,
      windowFailures1A: input.jev.stats.windowFailures1A ?? 0,
      windowFailures1B: input.jev.stats.windowFailures1B ?? 0,
      ...(jevUsage !== undefined ? { usage: { ...jevUsage } } : {}),
    },
    sessionRoute: { provider: input.sessionRoute.provider, model: input.sessionRoute.model },
    categoryRoutes: {
      T2: { provider: input.categoryRoutes.T2.provider, model: input.categoryRoutes.T2.model },
      T3: { provider: input.categoryRoutes.T3.provider, model: input.categoryRoutes.T3.model },
      T4: { provider: input.categoryRoutes.T4.provider, model: input.categoryRoutes.T4.model },
    },
    usage: { ...input.usage },
    usageByCategory,
    usageByModel,
    estimates: { estimated: true, ...input.estimates },
    categoryFlags: { ...input.categoryFlags },
    policyFlags: {
      extraNotes: input.policyFlags?.extraNotes === true,
      workingFacts: input.policyFlags?.workingFacts === true,
      jevProbes: {
        closureVerification: input.policyFlags?.jevProbes.closureVerification === true,
        technicalAnchor: input.policyFlags?.jevProbes.technicalAnchor === true,
        instinctConsolidation: input.policyFlags?.jevProbes.instinctConsolidation === true,
      },
    },
    ...(input.probeActivity !== undefined
      ? { probeActivity: normalizePluginProbeActivity(input.probeActivity) }
      : {}),
    ...(input.steering !== undefined
      ? {
          steering: {
            status: input.steering.status,
            appliedKnobs: { ...input.steering.appliedKnobs },
            ...(input.steering.fallbackReason !== undefined
              ? { fallbackReason: input.steering.fallbackReason }
              : {}),
          },
        }
      : {}),
    invariants: { ...input.invariants },
    ...(hasInvariantDiagnostics ? { invariantDiagnostics } : {}),
    durationMs: input.durationMs,
  };
  return receipt;
}

/** `diagnosticsDir` when set, else `$DSH_HOME/onto-compact/diagnostics`; `$DSH_HOME` must exist for the default. */
export function resolveDiagnosticsDir(diagnosticsDir: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const configured = (diagnosticsDir ?? "").trim();
  if (configured.length > 0) return path.resolve(configured);
  const home = (env["DSH_HOME"] ?? "").trim();
  if (home.length === 0) {
    throw new Error("onto-compact-dsh: diagnosticsDir is not set and DSH_HOME is not defined");
  }
  return path.join(home, "onto-compact", "diagnostics");
}

/**
 * Write resolved non-secret plugin startup configuration to `<dir>/onto-compact-config.json`
 * (design/16 P1-4, P-dsh-11). Explicitly picks only non-secret fields so API keys or env var
 * values can never be written.
 */
export function writePluginStartupConfig(
  dir: string,
  config: PluginStartupConfig,
  now: () => number = Date.now,
): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "onto-compact-config.json");
  const modelsPayload: CategoryModelPolicy | undefined = config.models
    ? {
        ...(config.models.prefix
          ? { prefix: { provider: config.models.prefix.provider, model: config.models.prefix.model } }
          : {}),
        ...(config.models.summary
          ? { summary: { provider: config.models.summary.provider, model: config.models.summary.model } }
          : {}),
        ...(config.models.reasoning
          ? { reasoning: { provider: config.models.reasoning.provider, model: config.models.reasoning.model } }
          : {}),
      }
    : undefined;
  const payload = {
    recordedAt: new Date(now()).toISOString(),
    extraNotes: config.extraNotes === true,
    ...(config.maxExtraNotesTokens !== undefined
      ? { maxExtraNotesTokens: config.maxExtraNotesTokens }
      : {}),
    workingFacts: config.workingFacts === true,
    ...(config.maxWorkingFactsTokens !== undefined
      ? { maxWorkingFactsTokens: config.maxWorkingFactsTokens }
      : {}),
    ...(config.steering !== undefined ? { steering: config.steering } : {}),
    jevProbes: {
      closureVerification: config.jevProbes.closureVerification === true,
      technicalAnchor: config.jevProbes.technicalAnchor === true,
      instinctConsolidation: config.jevProbes.instinctConsolidation === true,
    },
    categories: { ...config.categories },
    jev: { mode: config.jev.mode },
    authorConcurrency: config.authorConcurrency,
    maxContentTokens: config.maxContentTokens,
    ...(modelsPayload !== undefined ? { models: modelsPayload } : {}),
  };
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return file;
}

/** Append one receipt as a JSON line to `<dir>/onto-compact-receipts.jsonl`, creating the directory. */
export function appendPluginReceipt(dir: string, receipt: PluginReceipt): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "onto-compact-receipts.jsonl");
  appendFileSync(file, `${JSON.stringify(receipt)}\n`, "utf8");
  return file;
}
