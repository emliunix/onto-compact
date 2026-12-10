import type { Confusion, GateFraction, L1Results, QuantileSummary, ThresholdBands } from "./types.js";

function count(confusion: Confusion): string {
  return `tp ${confusion.tp}, fp ${confusion.fp}, tn ${confusion.tn}, fn ${confusion.fn}, labeled ${confusion.labeled}, excluded ${confusion.unlabeledExcluded}`;
}

function quantile(summary: QuantileSummary): string {
  const value = (item: number | null): string => (item === null ? "n/a" : item.toFixed(3));
  return `n=${summary.n} p10=${value(summary.p10)} p50=${value(summary.p50)} p90=${value(summary.p90)}`;
}

function band(summary: ThresholdBands): string {
  return `<0.35 ${summary.lt_0_35}, 0.35-0.70 ${summary.b_0_35_0_70}, 0.70-0.85 ${summary.b_0_70_0_85}, >=0.85 ${summary.gte_0_85}`;
}

function pct(gate: GateFraction): string {
  if (gate.value === null) return `NOT_MEASURED (${gate.numerator}/${gate.denominator})`;
  const mark = gate.passed ? "PASS" : "FAIL";
  return `${mark} ${gate.numerator}/${gate.denominator} = ${(gate.value * 100).toFixed(1)}% (threshold ${gate.comparator} ${(gate.threshold * 100).toFixed(0)}%)`;
}

export function renderReport(results: L1Results): string {
  const gates = Object.entries(results.heuristic.gates)
    .map(([name, gate]) => `- ${name}: ${pct(gate)}`)
    .join("\n");
  const coverage = Object.entries(results.labels.coverageByMetric)
    .map(([name, row]) => `- ${name}: labeled ${row.labeled}, excluded ${row.excluded}`)
    .join("\n");
  const live =
    results.live.status === "MEASURED"
      ? `Live JEV measured ${results.live.transport.succeeded}/${results.live.transport.attempted} calls.`
      : [
          "Live JEV gates: NOT_MEASURED.",
          results.live.reason ? `Reason: ${results.live.reason}` : "",
          results.live.deferredCommand ? `Deferred command: \`${results.live.deferredCommand}\`` : "",
          `Transport failures excluded from classifier denominators: ${results.live.transport.excludedFromClassifierDenominators}.`,
        ]
          .filter(Boolean)
          .join("\n");
  return [
    "# L1 JEV calibration report",
    "",
    `Mode: ${results.mode}. Snapshot: \`${results.snapshotFingerprint}\`.`,
    `Corpus: ${results.corpus.cards} projected cards, seq ${results.corpus.seqStart}..${results.corpus.seqEnd}.`,
    `Labels: ${results.labels.includedCards} source-grounded cards; ${results.labels.unlabeledCards} cards stay unlabeled and out of every denominator.`,
    "",
    results.heuristic.disclaimer,
    "",
    "## Coverage",
    coverage,
    "",
    "## Heuristic gates",
    gates,
    `- reversed menu flip: ${pct(results.heuristic.menuFlip.reversed)}`,
    `- left-shifted menu flip: ${pct(results.heuristic.menuFlip.leftShifted)}`,
    "",
    "## Confusion",
    ...Object.entries(results.heuristic.confusion).map(([name, item]) => `- ${name}: ${count(item)}`),
    "",
    "## Calibration",
    ...Object.entries(results.heuristic.calibration.predicates).flatMap(([name, slice]) => [
      `- ${name} true: ${quantile(slice.trueClass.quantiles)}; bands ${band(slice.trueClass.bands)}`,
      `- ${name} false: ${quantile(slice.falseClass.quantiles)}; bands ${band(slice.falseClass.bands)}`,
    ]),
    `- choose correct margin: ${quantile(results.heuristic.calibration.choose.correct.margin)}; entropy ${quantile(results.heuristic.calibration.choose.correct.entropy)}`,
    `- choose incorrect margin: ${quantile(results.heuristic.calibration.choose.incorrect.margin)}; entropy ${quantile(results.heuristic.calibration.choose.incorrect.entropy)}`,
    "",
    "## Recommendations",
    ...results.heuristic.recommendations.map((line) => `- ${line}`),
    "",
    "## Supersession fixtures",
    `${results.supersessionFixtures.passed}/${results.supersessionFixtures.cases} passed.` +
      (results.supersessionFixtures.failed.length > 0
        ? ` Failed: ${results.supersessionFixtures.failed.join(", ")}.`
        : ""),
    "",
    "## Live transport",
    live,
    "",
  ].join("\n");
}
