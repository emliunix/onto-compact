import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { runDeterministicFallbackScan } from "../snapshot/src/jev-scanner.js";
import type { JudgeBackend, JudgeQuestion, JsonValue } from "deepclause-sdk";
import { createConfiguredJevBackend } from "../snapshot/src/env.js";
import type { Pass0Ontology, Pass1ScanResult, StepCard } from "../snapshot/src/types.js";
import {
  labeledCoverage,
  loadCardDump,
  loadFrozenOntology,
  loadProjectedCards,
  menuOrders,
  permuteEpisodes,
  snapshotFingerprint,
  validateLabels,
} from "./corpus.js";
import {
  classSlice,
  confusion,
  falsePositiveRate,
  fraction,
  menuFlip,
  precision,
  recall,
  recommendationFor,
  rowsFor,
  scanView,
  type ScanView,
} from "./metrics.js";
import { renderReport } from "./report.js";
import { loadSupersessionFixtures, runSupersessionFixtures } from "./supersession.js";
import {
  PREDICATE_KEYS,
  type L1Results,
  type MenuOrder,
  type TransportAccounting,
} from "./types.js";
import type { LabelFile } from "./types.js";

const DEFERRED_COMMAND =
  "node eval/l1/dist/src/run.js --live --concurrency 2 --timeout-ms 30000";

export interface RunPaths {
  root: string;
  snapshotDir: string;
  cardDump: string;
  labels: string;
  fixtures: string;
  session: string;
  outJson: string;
  outReport: string;
}

function defaultPaths(root: string, outPrefix = "l1-jev"): RunPaths {
  const evidence = path.join(root, "worklog/evidence/ac193334");
  return {
    root,
    snapshotDir: path.join(root, "eval/l1/snapshot"),
    cardDump: path.join(evidence, "l1-jev-cards-dump.jsonl"),
    labels: path.join(root, "eval/l1/labels/ac193334-stratified.json"),
    fixtures: path.join(root, "eval/l1/fixtures/supersession.json"),
    session: path.join(evidence, "session.v4.jsonl.zstd"),
    outJson: path.join(evidence, `${outPrefix}-results.json`),
    outReport: path.join(evidence, `${outPrefix}-report.md`),
  };
}

function ontologyWithOrder(ontology: Pass0Ontology, order: MenuOrder["name"]): Pass0Ontology {
  return { ...ontology, episodes: permuteEpisodes(ontology.episodes, order) };
}

function scanOrder(
  cards: readonly StepCard[],
  ontology: Pass0Ontology,
  order: MenuOrder["name"],
): Pass1ScanResult {
  return runDeterministicFallbackScan(cards, ontologyWithOrder(ontology, order), {
    maxPinTokens: 300,
    maxTotalPinTokens: 2_000,
    pinProbabilityThreshold: 0.85,
    fallbackReason: `offline heuristic menu ${order}; not a JEV quality measurement`,
  });
}

function views(scan: Pass1ScanResult): Map<string, ScanView> {
  const out = new Map<string, ScanView>();
  for (const cardId of new Set([...scan.stage1A.keys(), ...scan.stage1B.keys()])) {
    const view = scanView(cardId, scan);
    if (view) out.set(cardId, view);
  }
  return out;
}

function sanitize(reason: string): string {
  return reason.replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]").replace(/https?:\/\/\S+/g, "[url]").slice(0, 300);
}

async function probeLive(root: string, timeoutMs: number): Promise<{ ok: true } | { ok: false; reason: string }> {
  let backend: JudgeBackend | undefined;
  try {
    backend = createConfiguredJevBackend({ root, timeoutMs, maxRetries: 0 });
  } catch (error) {
    return { ok: false, reason: sanitize(error instanceof Error ? error.message : String(error)) };
  }
  if (!backend) return { ok: false, reason: "TYPESAFE_API_KEY is not configured" };
  const questions: JudgeQuestion[] = [
    { id: "health", kind: "verify", instruction: "Reply yes if this health probe is readable.", criteria: { true: "readable", false: "unreadable" } },
  ];
  const state: JsonValue = { probe: "l1-health" };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await backend.complete({ state, questions, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: sanitize(error instanceof Error ? error.message : String(error)) };
  }
}

export async function runCalibration(options: {
  root: string;
  live: boolean;
  timeoutMs: number;
  outPrefix?: string;
}): Promise<L1Results> {
  const paths = defaultPaths(options.root, options.outPrefix);
  const fingerprint = snapshotFingerprint(paths.snapshotDir);
  const dumps = loadCardDump(paths.cardDump);
  const labelFile = JSON.parse(readFileSync(paths.labels, "utf8")) as LabelFile;
  const labelErrors = validateLabels(labelFile, dumps);
  if (labelErrors.length > 0) throw new Error(`label evidence failed:\n${labelErrors.join("\n")}`);
  const ontology = loadFrozenOntology(path.join(paths.snapshotDir, "ontology-m16-cold.json"));
  const cards = loadProjectedCards(paths.session, 9, 3209);
  if (cards.length !== dumps.length) {
    throw new Error(`projected ${cards.length} cards but dump has ${dumps.length}`);
  }

  const scans = new Map<MenuOrder["name"], Map<string, ScanView>>();
  for (const order of ["identity", "reversed", "left-shifted"] as const) {
    scans.set(order, views(scanOrder(cards, ontology, order)));
  }
  const identity = scans.get("identity")!;
  const labels = labelFile.labels;
  const viewOf = (cardId: string): ScanView | null => identity.get(cardId) ?? null;

  const instinct = confusion(rowsFor(labels, viewOf, (label) => label.instinct, (view) => view.instinct));
  const routine = confusion(
    rowsFor(labels, viewOf, (label) => label.routine, (view) => view.routineFalsePositive),
  );
  const housekeeping = confusion(
    rowsFor(labels, viewOf, (label) => label.housekeeping, (view) => view.housekeepingDropped),
  );
  const pins = confusion(rowsFor(labels, viewOf, (label) => label.hardPin, (view) => view.hardPin));
  const banners = labels.filter((label) => label.passiveBanner === true);
  const bannerFalsePins = banners.filter((label) => viewOf(label.cardId)?.hardPin).length;
  const episodeRows = labels.filter((label) => label.episodeId !== null && viewOf(label.cardId)?.episodeId);
  const episodeHits = episodeRows.filter((label) => viewOf(label.cardId)?.episodeId === label.episodeId).length;

  const labeledEpisodeIds = new Set(labels.filter((label) => label.episodeId !== null).map((label) => label.cardId));
  const episodeOf = (scan: Map<string, ScanView>): Map<string, string | null> =>
    new Map([...scan.entries()].map(([cardId, view]) => [cardId, view.episodeId]));
  const reversed = menuFlip(episodeOf(identity), episodeOf(scans.get("reversed")!), labeledEpisodeIds);
  const shifted = menuFlip(episodeOf(identity), episodeOf(scans.get("left-shifted")!), labeledEpisodeIds);

  const calibration: L1Results["heuristic"]["calibration"]["predicates"] = {};
  const recommendations: string[] = [];
  for (const key of PREDICATE_KEYS) {
    const rows = labels.map((label) => ({
      truth: label.predicates[key],
      probability: viewOf(label.cardId)?.predicateProbabilities[key] ?? null,
    }));
    const slice = classSlice(rows);
    calibration[key] = slice;
    const recommendation = recommendationFor(key, slice);
    if (recommendation) recommendations.push(recommendation);
  }
  const chooseRows = (correct: boolean): { margin: number[]; entropy: number[] } => {
    const margin: number[] = [];
    const entropy: number[] = [];
    for (const label of episodeRows) {
      const view = viewOf(label.cardId);
      if (!view || view.margin === null || view.entropy === null) continue;
      const hit = view.episodeId === label.episodeId;
      if (hit !== correct) continue;
      margin.push(view.margin);
      entropy.push(view.entropy);
    }
    return { margin, entropy };
  };
  const correctChoose = chooseRows(true);
  const incorrectChoose = chooseRows(false);
  const { summarize } = await import("./metrics.js");

  const fixtureResults = runSupersessionFixtures(loadSupersessionFixtures(paths.fixtures));
  const transport: TransportAccounting = {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    failures: [],
    excludedFromClassifierDenominators: 0,
  };
  let liveStatus: L1Results["live"]["status"] = "NOT_MEASURED";
  let liveReason: string | null = options.live ? null : "offline run requested; live probe not attempted";
  if (options.live) {
    transport.attempted = 1;
    const probe = await probeLive(options.root, options.timeoutMs);
    if (probe.ok) {
      transport.succeeded = 1;
      liveStatus = "NOT_MEASURED";
      liveReason =
        "health probe succeeded, but the frozen scanner falls back to the heuristic on any later transport error; full-card live scoring is withheld so a fallback cannot be reported as JEV quality";
    } else {
      transport.failed = 1;
      transport.failures.push({ stage: "health", cardIds: [], sanitizedReason: probe.reason });
      transport.excludedFromClassifierDenominators = transport.failed;
      liveReason = probe.reason;
    }
  }

  const results: L1Results = {
    schemaVersion: 1,
    mode: "offline-heuristic",
    generatedAt: new Date().toISOString(),
    snapshotFingerprint: fingerprint.digest,
    corpus: {
      cards: cards.length,
      seqStart: cards[0]?.seqRange.start ?? 0,
      seqEnd: cards.at(-1)?.seqRange.end ?? 0,
    },
    labels: {
      includedCards: labels.length,
      unlabeledCards: cards.length - labels.length,
      coverageByMetric: labeledCoverage(labels, cards.length),
    },
    menuOrders: menuOrders(ontology.episodes),
    heuristic: {
      disclaimer:
        "Heuristic numbers come from the frozen deterministic fallback. They are regression measurements of that fallback, not JEV classifier quality.",
      gates: {
        instinctRecall: recall(instinct),
        routineFalsePositiveRate: falsePositiveRate(routine),
        housekeepingDrop: recall(housekeeping),
        episodeAccuracy: fraction(episodeHits, episodeRows.length, 0.85, ">="),
        pinPrecision: precision(pins),
        pinRecall: recall(pins),
        passiveBannerFalsePins: fraction(bannerFalsePins, banners.length, 0, "<="),
      },
      confusion: {
        instinct,
        routine,
        housekeeping,
        hardPin: pins,
      },
      menuFlip: {
        reversed: fraction(reversed.flips, reversed.comparable, 0.1, "<="),
        leftShifted: fraction(shifted.flips, shifted.comparable, 0.1, "<="),
        comparableCards: reversed.comparable,
      },
      calibration: {
        predicates: calibration,
        choose: {
          correct: { margin: summarize(correctChoose.margin), entropy: summarize(correctChoose.entropy) },
          incorrect: { margin: summarize(incorrectChoose.margin), entropy: summarize(incorrectChoose.entropy) },
        },
      },
      recommendations,
    },
    live: {
      status: liveStatus,
      transport,
      deferredCommand: liveStatus === "NOT_MEASURED" ? DEFERRED_COMMAND : null,
      reason: liveReason,
    },
    supersessionFixtures: {
      cases: fixtureResults.length,
      passed: fixtureResults.filter((result) => result.passed).length,
      failed: fixtureResults.filter((result) => !result.passed).map((result) => result.id),
    },
  };

  mkdirSync(path.dirname(paths.outJson), { recursive: true });
  writeFileSync(paths.outJson, `${JSON.stringify(results, null, 2)}\n`);
  writeFileSync(paths.outReport, renderReport(results));
  return results;
}

function parseArgs(argv: readonly string[]): { live: boolean; timeoutMs: number; root: string; outPrefix: string } {
  const live = argv.includes("--live");
  const timeoutFlag = argv.indexOf("--timeout-ms");
  const timeoutMs = timeoutFlag >= 0 ? Number(argv[timeoutFlag + 1]) : 30_000;
  const concurrencyFlag = argv.indexOf("--concurrency");
  const concurrency = concurrencyFlag >= 0 ? Number(argv[concurrencyFlag + 1]) : 2;
  const prefixFlag = argv.indexOf("--out-prefix");
  const outPrefix = prefixFlag >= 0 ? String(argv[prefixFlag + 1] ?? "") : "l1-jev";
  if (!/^l1-[a-z0-9-]+$/.test(outPrefix)) {
    throw new Error("--out-prefix must match l1-[a-z0-9-]+ so outputs stay inside the allowed evidence namespace");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30_000) {
    throw new Error("--timeout-ms must be between 1 and 30000");
  }
  if (concurrency !== 2) throw new Error("--concurrency must stay 2 for this track");
  return { live, timeoutMs, root: process.cwd(), outPrefix };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  runCalibration(args)
    .then((results) => {
      console.log(
        `${results.mode} labels=${results.labels.includedCards}/${results.corpus.cards} live=${results.live.status} fixtures=${results.supersessionFixtures.passed}/${results.supersessionFixtures.cases}`,
      );
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
