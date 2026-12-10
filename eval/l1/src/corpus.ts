import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  loadDshSessionFile,
  projectSessionSpan,
} from "../snapshot/src/projector.js";
import type { EpisodeDefinition, Pass0Ontology, StepCard } from "../snapshot/src/types.js";
import type { LabelFile, MenuOrder, SourceEvidence, StratifiedLabel } from "./types.js";

export interface DumpedCard {
  cardId: string;
  seqRange: { start: number; end: number };
  user: Array<{ seq: number; kind: string; text: string }>;
  assistant: string;
  tools: Array<{ seq: number; name: string; args: string }>;
  ptc: Array<{ seq: number; name: string; args: string; out: string }>;
  outs: Array<{ seq: number; tool: string; text: string }>;
}

export interface FrozenOntologyFile {
  mode: "hot" | "cold";
  episodes: EpisodeDefinition[];
  priorEpisodeUpdates: Pass0Ontology["priorEpisodeUpdates"];
  instinctGuidance: string;
}

export function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

export function loadCardDump(filePath: string): DumpedCard[] {
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as DumpedCard);
}

export function loadFrozenOntology(filePath: string): Pass0Ontology {
  const raw = readJson<FrozenOntologyFile>(filePath);
  return {
    mode: raw.mode,
    episodes: raw.episodes,
    priorEpisodeUpdates: raw.priorEpisodeUpdates,
    instinctGuidance: raw.instinctGuidance,
  };
}

export function snapshotFingerprint(snapshotDir: string): { digest: string; files: string[] } {
  const manifest = readJson<{ files: Array<{ path: string; sha256: string }> }>(
    path.join(snapshotDir, "fingerprints.json"),
  );
  const mismatches: string[] = [];
  for (const entry of manifest.files) {
    const bytes = readFileSync(path.join(snapshotDir, entry.path));
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== entry.sha256) mismatches.push(`${entry.path}: ${actual} != ${entry.sha256}`);
  }
  if (mismatches.length > 0) {
    throw new Error(`frozen snapshot drifted:\n${mismatches.join("\n")}`);
  }
  const digest = createHash("sha256")
    .update(manifest.files.map((entry) => `${entry.path}:${entry.sha256}`).join("\n"))
    .digest("hex");
  return { digest, files: manifest.files.map((entry) => entry.path) };
}

function fieldText(card: DumpedCard, evidence: SourceEvidence): string {
  if (evidence.field === "assistant") return card.assistant;
  const rows =
    evidence.field === "user"
      ? card.user
      : evidence.field === "tools"
        ? card.tools
        : evidence.field === "ptc"
          ? card.ptc
          : card.outs;
  const row = rows.find((item) => item.seq === evidence.seq);
  if (!row) return "";
  if ("text" in row) return row.text;
  if ("args" in row && "out" in row) return `${row.args}\n${row.out}`;
  return "args" in row ? row.args : "";
}

export function evidenceHolds(card: DumpedCard, evidence: SourceEvidence): boolean {
  return fieldText(card, evidence).includes(evidence.quote);
}

export function validateLabels(labels: LabelFile, cards: readonly DumpedCard[]): string[] {
  const byId = new Map(cards.map((card) => [card.cardId, card]));
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const label of labels.labels) {
    if (seen.has(label.cardId)) errors.push(`${label.cardId}: duplicate label`);
    seen.add(label.cardId);
    const card = byId.get(label.cardId);
    if (!card) {
      errors.push(`${label.cardId}: missing from card dump`);
      continue;
    }
    if (card.seqRange.start !== label.seqRange.start || card.seqRange.end !== label.seqRange.end) {
      errors.push(`${label.cardId}: seq range does not match dump`);
    }
    if (label.evidence.length === 0) errors.push(`${label.cardId}: label without source evidence`);
    for (const evidence of label.evidence) {
      if (evidence.cardId !== label.cardId) errors.push(`${label.cardId}: evidence card mismatch`);
      if (!evidenceHolds(card, evidence)) {
        errors.push(`${label.cardId}: quote absent from ${evidence.field}@${evidence.seq}`);
      }
    }
    const anyPositive =
      label.instinct === true ||
      label.routine === true ||
      label.housekeeping === true ||
      label.hardPin === true ||
      label.episodeId !== null;
    if (!anyPositive && label.evidence.length === 0) errors.push(`${label.cardId}: empty label`);
  }
  return errors;
}

export function loadProjectedCards(
  sessionPath: string,
  startSeq: number,
  endSeq: number,
): StepCard[] {
  const session = loadDshSessionFile(sessionPath);
  return projectSessionSpan(session, { startSeq, endSeq, liveUpToSeq: endSeq }).cards;
}

export function permuteEpisodes(
  episodes: readonly EpisodeDefinition[],
  order: MenuOrder["name"],
): EpisodeDefinition[] {
  if (order === "identity") return [...episodes];
  if (order === "reversed") return [...episodes].reverse();
  const [first, ...rest] = episodes;
  if (!first) return [];
  return [...rest, first];
}

export function menuOrders(episodes: readonly EpisodeDefinition[]): MenuOrder[] {
  return (["identity", "reversed", "left-shifted"] as const).map((name) => ({
    name,
    episodeIds: permuteEpisodes(episodes, name).map((episode) => episode.id),
  }));
}

export function labeledCoverage(labels: readonly StratifiedLabel[], cardCount: number): Record<
  string,
  { labeled: number; excluded: number }
> {
  const count = (pick: (label: StratifiedLabel) => boolean): { labeled: number; excluded: number } => {
    const labeled = labels.filter(pick).length;
    return { labeled, excluded: cardCount - labeled };
  };
  return {
    instinct: count((label) => label.instinct !== null),
    routine: count((label) => label.routine !== null),
    housekeeping: count((label) => label.housekeeping !== null),
    hardPin: count((label) => label.hardPin !== null),
    passiveBanner: count((label) => label.passiveBanner !== null),
    episode: count((label) => label.episodeId !== null),
    userCorrectionOrPushback: count((label) => label.predicates.userCorrectionOrPushback !== null),
    expectationViolationOrTrap: count((label) => label.predicates.expectationViolationOrTrap !== null),
    conditionalTradeoffHeuristic: count((label) => label.predicates.conditionalTradeoffHeuristic !== null),
    collaborationOrTasteSignal: count((label) => label.predicates.collaborationOrTasteSignal !== null),
  };
}
