import type { Pass1ScanResult } from "../snapshot/src/types.js";
import { PREDICATE_KEYS, type ClassSlice, type Confusion, type GateFraction, type QuantileSummary, type StratifiedLabel, type ThresholdBands } from "./types.js";

export function fraction(
  numerator: number,
  denominator: number,
  threshold: number,
  comparator: GateFraction["comparator"],
): GateFraction {
  if (denominator <= 0) {
    return { numerator, denominator, value: null, threshold, comparator, passed: null };
  }
  const value = numerator / denominator;
  const passed = comparator === ">=" ? value >= threshold : value <= threshold;
  return { numerator, denominator, value, threshold, comparator, passed };
}

export function confusion(
  rows: Array<{ truth: boolean | null; predicted: boolean }>,
): Confusion {
  const out: Confusion = { tp: 0, fp: 0, tn: 0, fn: 0, labeled: 0, unlabeledExcluded: 0 };
  for (const row of rows) {
    if (row.truth === null) {
      out.unlabeledExcluded++;
      continue;
    }
    out.labeled++;
    if (row.truth && row.predicted) out.tp++;
    else if (!row.truth && row.predicted) out.fp++;
    else if (!row.truth && !row.predicted) out.tn++;
    else out.fn++;
  }
  return out;
}

export function recall(counts: Confusion): GateFraction {
  return fraction(counts.tp, counts.tp + counts.fn, 0.9, ">=");
}

export function falsePositiveRate(counts: Confusion, threshold = 0.2): GateFraction {
  return fraction(counts.fp, counts.fp + counts.tn, threshold, "<=");
}

export function precision(counts: Confusion): GateFraction {
  return fraction(counts.tp, counts.tp + counts.fp, 0.8, ">=");
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index] ?? null;
}

export function summarize(values: readonly number[]): QuantileSummary {
  const sorted = [...values].filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  return {
    n: sorted.length,
    p10: quantile(sorted, 0.1),
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
  };
}

export function bands(values: readonly number[]): ThresholdBands {
  const finite = values.filter((value) => Number.isFinite(value));
  return {
    n: finite.length,
    lt_0_35: finite.filter((value) => value < 0.35).length,
    b_0_35_0_70: finite.filter((value) => value >= 0.35 && value < 0.7).length,
    b_0_70_0_85: finite.filter((value) => value >= 0.7 && value < 0.85).length,
    gte_0_85: finite.filter((value) => value >= 0.85).length,
  };
}

export function classSlice(
  rows: Array<{ truth: boolean | null; probability: number | null }>,
): ClassSlice {
  const pick = (truth: boolean): number[] =>
    rows
      .filter((row) => row.truth === truth && row.probability !== null)
      .map((row) => row.probability!);
  const wrap = (values: number[]): ClassSlice["trueClass"] => ({
    quantiles: summarize(values),
    bands: bands(values),
  });
  return { trueClass: wrap(pick(true)), falseClass: wrap(pick(false)) };
}

export interface ScanView {
  instinct: boolean;
  routineFalsePositive: boolean;
  housekeepingDropped: boolean;
  hardPin: boolean;
  episodeId: string | null;
  predicateProbabilities: Record<(typeof PREDICATE_KEYS)[number], number | null>;
  margin: number | null;
  entropy: number | null;
}

/** Stage 1A/1B view. A card absent from both stages is not guessed. */
export function scanView(cardId: string, scan: Pass1ScanResult): ScanView | null {
  const stageA = scan.stage1A.get(cardId);
  const stageB = scan.stage1B.get(cardId);
  if (!stageA && !stageB) return null;
  const keep = stageA?.keepValue;
  return {
    instinct: scan.instinctCardIds.includes(cardId),
    routineFalsePositive: keep === "high" || keep === "critical" || keep === "medium",
    housekeepingDropped: stageA?.survivedStage1A === false,
    hardPin: scan.pinnedConstraints.some((pin) => pin.cardId === cardId),
    episodeId: stageB?.episodeId ?? null,
    predicateProbabilities: {
      userCorrectionOrPushback: stageB?.predicates.userCorrectionOrPushback ?? null,
      expectationViolationOrTrap: stageB?.predicates.expectationViolationOrTrap ?? null,
      conditionalTradeoffHeuristic: stageB?.predicates.conditionalTradeoffHeuristic ?? null,
      collaborationOrTasteSignal: stageB?.predicates.collaborationOrTasteSignal ?? null,
    },
    margin: stageB?.episodeMargin ?? null,
    entropy: stageB?.episodeNormalizedEntropy ?? null,
  };
}

export function menuFlip(
  baseline: ReadonlyMap<string, string | null>,
  other: ReadonlyMap<string, string | null>,
  labeledIds: ReadonlySet<string>,
): { flips: number; comparable: number } {
  let flips = 0;
  let comparable = 0;
  for (const cardId of labeledIds) {
    const left = baseline.get(cardId);
    const right = other.get(cardId);
    if (!left || !right) continue;
    comparable++;
    if (left !== right) flips++;
  }
  return { flips, comparable };
}

export function recommendationFor(name: string, slice: ClassSlice): string | null {
  const positive = slice.trueClass.quantiles.p10;
  const negative = slice.falseClass.quantiles.p90;
  if (positive === null || negative === null) return null;
  if (positive > negative) {
    return `${name}: labeled classes separate between false p90 ${negative.toFixed(3)} and true p10 ${positive.toFixed(3)}.`;
  }
  return `${name}: labeled classes overlap (true p10 ${positive.toFixed(3)} <= false p90 ${negative.toFixed(3)}); do not tighten this threshold from this corpus.`;
}

export function rowsFor(
  labels: readonly StratifiedLabel[],
  viewOf: (cardId: string) => ScanView | null,
  truth: (label: StratifiedLabel) => boolean | null,
  predicted: (view: ScanView) => boolean,
): Array<{ truth: boolean | null; predicted: boolean }> {
  return labels.map((label) => {
    const view = viewOf(label.cardId);
    return {
      truth: view ? truth(label) : null,
      predicted: view ? predicted(view) : false,
    };
  });
}
