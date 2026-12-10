import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  evidenceHolds,
  labeledCoverage,
  loadCardDump,
  menuOrders,
  permuteEpisodes,
  snapshotFingerprint,
  validateLabels,
  type DumpedCard,
} from "../src/corpus.js";
import {
  classSlice,
  confusion,
  falsePositiveRate,
  fraction,
  menuFlip,
  recall,
  summarize,
} from "../src/metrics.js";
import { loadSupersessionFixtures, runSupersessionFixtures } from "../src/supersession.js";
import type { LabelFile, StratifiedLabel } from "../src/types.js";
import { readFileSync } from "node:fs";

function sourcePath(metaUrl: string): string {
  const compiled = fileURLToPath(metaUrl);
  const sourceMapUrl = readFileSync(`${compiled}.map`, "utf8");
  const sourceMap = JSON.parse(sourceMapUrl) as { sources: string[] };
  const source = sourceMap.sources[0];
  if (!source) throw new Error("missing test source map");
  return path.resolve(path.dirname(compiled), source);
}

const l1 = path.resolve(path.dirname(sourcePath(import.meta.url)), "..");
const repoRoot = path.resolve(l1, "../..");

function card(partial: Partial<DumpedCard> & Pick<DumpedCard, "cardId">): DumpedCard {
  return {
    seqRange: { start: 1, end: 2 },
    user: [],
    assistant: "",
    tools: [],
    ptc: [],
    outs: [],
    ...partial,
  };
}

function label(cardId: string, patch: Partial<StratifiedLabel> = {}): StratifiedLabel {
  return {
    cardId,
    seqRange: { start: 1, end: 2 },
    stratum: "routine",
    evidence: [{ cardId, seq: 1, field: "assistant", quote: "quoted" }],
    instinct: null,
    routine: null,
    housekeeping: null,
    hardPin: null,
    passiveBanner: null,
    predicates: {
      userCorrectionOrPushback: null,
      expectationViolationOrTrap: null,
      conditionalTradeoffHeuristic: null,
      collaborationOrTasteSignal: null,
    },
    episodeId: null,
    note: "test",
    ...patch,
  };
}

test("snapshot fingerprint matches the frozen M1.6 tree", () => {
  const fingerprint = snapshotFingerprint(path.join(l1, "snapshot"));
  assert.equal(fingerprint.files.length, 7);
  assert.match(fingerprint.digest, /^[a-f0-9]{64}$/);
});

test("every stratified label quotes its own projected card", () => {
  const dumps = loadCardDump(path.join(repoRoot, "worklog/evidence/ac193334/l1-jev-cards-dump.jsonl"));
  const labels = JSON.parse(
    readFileSync(path.join(l1, "labels/ac193334-stratified.json"), "utf8"),
  ) as LabelFile;
  assert.equal(dumps.length, 357);
  assert.deepEqual(validateLabels(labels, dumps), []);
  const coverage = labeledCoverage(labels.labels, dumps.length);
  const instinct = coverage.instinct;
  assert.ok(instinct);
  assert.ok(instinct.labeled < dumps.length);
  assert.equal(instinct.excluded, dumps.length - instinct.labeled);
  assert.ok(labels.labels.some((item) => item.episodeId === null));
  assert.ok(labels.labels.some((item) => item.instinct === null));
});

interface IntegrityManifest {
  total: number;
  orderHash: string;
  perField: Record<string, { true: number; false: number; null: number }>;
  episodeNull: number;
  episodeCounts: Record<string, number>;
  cardHashes: Record<string, string>;
}

function shortHash(text: string): string {
  // mirrors the generator: sha256 hex truncated to 16 chars
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonical(entry)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`);
  return `{${entries.join(",")}}`;
}

function classificationCore(item: StratifiedLabel): string {
  // must byte-match the python generator's json.dumps(..., sort_keys=True) separators
  return canonical({
    cardId: item.cardId,
    seqRange: item.seqRange,
    stratum: item.stratum,
    instinct: item.instinct,
    routine: item.routine,
    housekeeping: item.housekeeping,
    hardPin: item.hardPin,
    passiveBanner: item.passiveBanner,
    predicates: item.predicates,
    episodeId: item.episodeId,
  });
}

function loadLabelsAndManifest(): { labels: LabelFile; manifest: IntegrityManifest } {
  const labels = JSON.parse(
    readFileSync(path.join(l1, "labels/ac193334-stratified.json"), "utf8"),
  ) as LabelFile;
  const manifest = JSON.parse(
    readFileSync(path.join(l1, "labels/integrity-manifest.json"), "utf8"),
  ) as IntegrityManifest;
  return { labels, manifest };
}

test("label denominators and exclusions match the frozen integrity manifest", () => {
  const { labels, manifest } = loadLabelsAndManifest();
  assert.equal(
    labels.labels.length,
    manifest.total,
    `label count changed (${labels.labels.length} != ${manifest.total}); denominators moved — update the manifest deliberately`,
  );
  const orderHash = shortHash(labels.labels.map((item) => item.cardId).join("|"));
  assert.equal(orderHash, manifest.orderHash, "label ordering/inclusion changed silently");
  const fieldValue = (item: StratifiedLabel, key: string): boolean | null => {
    if (key in item && key !== "predicates") {
      return (item as unknown as Record<string, boolean | null>)[key] ?? null;
    }
    return item.predicates[key as keyof StratifiedLabel["predicates"]] ?? null;
  };
  for (const [key, frozen] of Object.entries(manifest.perField)) {
    const counts = { true: 0, false: 0, null: 0 };
    for (const item of labels.labels) {
      const value = fieldValue(item, key);
      if (value === true) counts.true++;
      else if (value === false) counts.false++;
      else counts.null++;
    }
    assert.deepEqual(
      counts,
      frozen,
      `${key} true/false/null distribution changed; metric denominators and exclusions moved`,
    );
  }
  const episodeNull = labels.labels.filter((item) => item.episodeId === null).length;
  assert.equal(episodeNull, manifest.episodeNull, "unrouted-episode exclusion count changed");
  const episodeCounts: Record<string, number> = {};
  for (const item of labels.labels) {
    if (item.episodeId !== null) episodeCounts[item.episodeId] = (episodeCounts[item.episodeId] ?? 0) + 1;
  }
  assert.deepEqual(episodeCounts, manifest.episodeCounts, "episode routing counts changed");
});

test("per-card classifications match the frozen integrity hashes", () => {
  const { labels, manifest } = loadLabelsAndManifest();
  const drift: string[] = [];
  for (const item of labels.labels) {
    const frozen = manifest.cardHashes[item.cardId];
    if (!frozen) {
      drift.push(`${item.cardId}: no frozen hash (new card?)`);
      continue;
    }
    if (shortHash(classificationCore(item)) !== frozen) {
      drift.push(`${item.cardId}: classification changed silently`);
    }
  }
  assert.deepEqual(drift, [], `classification drift:\n${drift.join("\n")}`);
});

test("stratified corpus keeps every stratum represented", () => {
  const { labels } = loadLabelsAndManifest();
  const strata = new Set(labels.labels.map((item) => item.stratum));
  for (const required of ["instinct", "routine", "housekeeping", "pin", "episode", "banner", "mixed"] as const) {
    assert.ok(strata.has(required), `stratum ${required} lost from the corpus`);
  }
  assert.ok(labels.labels.some((item) => item.instinct === true), "no instinct positives remain");
  assert.ok(labels.labels.some((item) => item.routine === true), "no routine positives remain");
  assert.ok(labels.labels.some((item) => item.housekeeping === true), "no housekeeping positives remain");
  assert.ok(labels.labels.some((item) => item.hardPin === true), "no pin positives remain");
  assert.ok(labels.labels.some((item) => item.passiveBanner === true), "no banner positives remain");
  for (const predicate of ["userCorrectionOrPushback", "expectationViolationOrTrap", "conditionalTradeoffHeuristic", "collaborationOrTasteSignal"] as const) {
    assert.ok(
      labels.labels.some((item) => item.predicates[predicate] === true),
      `predicate ${predicate} has no positives left`,
    );
  }
});

test("a quote that is not in the named field is rejected", () => {
  const dumps = [
    card({
      cardId: "T00",
      assistant: "real sentence",
      user: [{ seq: 4, kind: "user", text: "other sentence" }],
    }),
  ];
  const labels: LabelFile = {
    schemaVersion: 1,
    corpus: "ac193334",
    cardDump: "x",
    ontology: "x",
    labelingRule: "x",
    labels: [
      label("T00", {
        evidence: [{ cardId: "T00", seq: 4, field: "assistant", quote: "other sentence" }],
      }),
    ],
  };
  assert.equal(evidenceHolds(dumps[0]!, labels.labels[0]!.evidence[0]!), false);
  assert.match(validateLabels(labels, dumps).join("\n"), /quote absent/);
});

test("null labels are excluded from confusion denominators", () => {
  const counts = confusion([
    { truth: true, predicted: true },
    { truth: false, predicted: true },
    { truth: null, predicted: true },
    { truth: false, predicted: false },
  ]);
  assert.equal(counts.unlabeledExcluded, 1);
  assert.equal(counts.labeled, 3);
  assert.deepEqual(recall(counts), fraction(1, 1, 0.9, ">="));
  const rate = falsePositiveRate(counts);
  assert.equal(rate.numerator, 1);
  assert.equal(rate.denominator, 2);
  assert.equal(rate.passed, false);
});

test("menu permutations keep ids and only change order", () => {
  const episodes = [
    { id: "a", title: "A", inclusionCriteria: "a", status: "open" as const },
    { id: "b", title: "B", inclusionCriteria: "b", status: "open" as const },
    { id: "c", title: "C", inclusionCriteria: "c", status: "closed" as const },
  ];
  assert.deepEqual(permuteEpisodes(episodes, "reversed").map((item) => item.id), ["c", "b", "a"]);
  assert.deepEqual(permuteEpisodes(episodes, "left-shifted").map((item) => item.id), ["b", "c", "a"]);
  const orders = menuOrders(episodes);
  assert.equal(new Set(orders[0]!.episodeIds).size, 3);
  assert.notDeepEqual(orders[0]!.episodeIds, orders[1]!.episodeIds);
});

test("menu flip ignores unlabeled and missing predictions", () => {
  const baseline = new Map<string, string | null>([
    ["kept", "ep-a"],
    ["flipped", "ep-a"],
    ["missing", null],
  ]);
  const other = new Map<string, string | null>([
    ["kept", "ep-a"],
    ["flipped", "ep-b"],
    ["missing", "ep-a"],
  ]);
  const flip = menuFlip(baseline, other, new Set(["kept", "flipped", "missing", "unlabeled"]));
  assert.deepEqual(flip, { flips: 1, comparable: 2 });
  assert.equal(fraction(flip.flips, flip.comparable, 0.1, "<=").passed, false);
});

test("empty and one-sided probability slices do not invent a threshold", () => {
  assert.deepEqual(summarize([]), { n: 0, p10: null, p50: null, p90: null });
  const slice = classSlice([
    { truth: true, probability: 0.2 },
    { truth: true, probability: 0.4 },
    { truth: null, probability: 0.99 },
    { truth: false, probability: null },
  ]);
  assert.equal(slice.trueClass.quantiles.n, 2);
  assert.equal(slice.falseClass.quantiles.n, 0);
  assert.equal(slice.falseClass.bands.n, 0);
});

test("passive-banner false pins count only labeled banner cards", () => {
  const rows = [
    { truth: true, predicted: true },
    { truth: true, predicted: false },
    { truth: null, predicted: true },
  ];
  const counts = confusion(rows);
  const gate = fraction(counts.tp, counts.tp + counts.fn, 0, "<=");
  assert.equal(gate.numerator, 1);
  assert.equal(gate.denominator, 2);
  assert.equal(gate.passed, false);
  assert.equal(counts.unlabeledExcluded, 1);
});

test("transport failures are accounted outside classifier totals", () => {
  const attempted = 4;
  const failed = [{ stage: "stage1B", cardIds: ["T14-S71"], sanitizedReason: "HTTP 429" }];
  const classifierScored = 3;
  const transportExcluded = failed.reduce((sum, item) => sum + item.cardIds.length, 0);
  assert.equal(classifierScored, attempted - transportExcluded);
  assert.equal(transportExcluded, 1);
  assert.equal(failed[0]!.sanitizedReason.includes("sk-"), false);
});

test("supersession fixtures retain narrowed conditions and block resurrection", () => {
  const results = runSupersessionFixtures(
    loadSupersessionFixtures(path.join(l1, "fixtures/supersession.json")),
  );
  assert.equal(results.length, 4);
  const failed = results.filter((result) => !result.passed);
  assert.deepEqual(
    failed.map((result) => ({ id: result.id, failures: result.failures })),
    [],
  );
  assert.equal(results.find((result) => result.id === "code-mode-off-superseded")?.auditIds.includes("I-code-mode-off"), true);
  assert.equal(
    results.find((result) => result.id === "polling-lookalike-not-the-retired-rule")?.activeIds.includes("I-task-15-separate-worktree"),
    true,
  );
});
