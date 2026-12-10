/**
 * Single-sourced round-trip `<compacted-summary>` serializer/parser: reader-facing Markdown
 * body ONLY, with the round-trip metadata carried out-of-band as a `schemaVersion: 2` slim
 * manifest artifact (`plugin:onto-compact/manifest` journal record in a live session, sibling
 * `<checkpoint>.manifest.json` in the offline bench). Legacy embedded `onto-compact-manifest`
 * blocks (`schemaVersion: 2` slim and `schemaVersion: 1` full) and `dsh-compaction-basic` /
 * corrupt-manifest text still parse through the fallback path, plus episode lifecycle
 * transitions (`open -> closed -> reopened`), instinct lifecycle (`still_valid | narrowed |
 * superseded` with premise / release-condition retention, supersession audit outside the active
 * list, resurrection guard), cross-chunk consolidation + severity-ranked capacity hygiene
 * (`maxInstincts = 25`), pin scoping (`global` vs `episode`), deterministic applicability
 * evaluation, token breakdown telemetry, and strict shrink invariant guard.
 */
import {
  boundHeadTail,
  estimateFramedSummaryTokens,
  estimateTextTokens,
  trimAtBoundary,
} from "./tokens.js";
import {
  canonicalizeTildePaths,
  dedupeUuidPrefixedAnchors,
  expandUuidPrefixes,
  type UuidEvidenceIndex,
} from "./scope-lint.js";
import {
  enabledCategorySections,
  resolveCategoryBudget,
  type CategoryBudgetOverrides,
  type CategoryId,
  type CategorySectionFlags,
  type CategorySpendMeasurement,
  type CheckpointCategorySections,
} from "./category-budget.js";
import { resolveTrimHierarchy, type TrimRowId } from "./trim-hierarchy.js";
import { isEmptyCategoryOntology } from "./category-ontology.js";
import type {
  ArchivedWorkingFact,
  CheckpointManifestArtifact,
  CheckpointManifest,
  CheckpointTokenBreakdown,
  CompactedCheckpoint,
  EpisodeRecord,
  EpisodeStatus,
  EpisodeTransition,
  ExtraNoteRecord,
  SlimExtraNoteMeta,
  InstinctEvictionReason,
  InstinctMergeStats,
  InstinctRecord,
  InstinctScope,
  ManifestJournalRecord,
  PinnedConstraint,
  PinnedConstraintScope,
  PriorEpisodeUpdate,
  ReDerivationTier,
  SeqRange,
  SlimCheckpointManifest,
  SlimWorkingFactMeta,
  StepCard,
  SupersededInstinctAudit,
  SupersessionDecision,
  WorkingFactEpistemicStatus,
  WorkingFactKind,
  WorkingFactRecord,
} from "./types.js";
import { MANIFEST_JOURNAL_RECORD_TYPE } from "./types.js";

const MANIFEST_FENCE_RE = /```json\s+onto-compact-manifest\s*\n([\s\S]*?)\n```/m;
const SUMMARY_WRAPPER_RE = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/m;

/** Bounded number of retired instincts kept for audit in the slim manifest. */
export const MAX_SUPERSEDED_AUDIT_ENTRIES = 12;
/** Bounded number of verbatim mechanism refs rendered per instinct. */
export const MAX_EXACT_REFS_PER_INSTINCT = 3;
/** Bounded number of additional evidence seqs retained per instinct. */
export const MAX_EVIDENCE_SEQS_PER_INSTINCT = 4;

/** Bounded number of archived Working Facts kept out-of-band in the slim manifest. */
export const MAX_ARCHIVED_WORKING_FACTS = 40;
/** Default Track 3 Working Facts budget share of `maxCheckpointTokens` (design/17). */
export const DEFAULT_MAX_WORKING_FACTS_RATIO = 0.30;

/** Lifecycle conditions are concise by contract so a 6k clamp cannot spend the budget on them. */
export const MAX_APPLIES_WHILE_CHARS = 140;
export const MAX_RECHECK_WHEN_CHARS = 120;

export class ShrinkInvariantError extends Error {
  readonly framedSummaryTokenCount: number;
  readonly shadowedRouteTokenCount: number;

  constructor(framedSummaryTokenCount: number, shadowedRouteTokenCount: number) {
    super(
      `Shrink invariant violated: framedSummaryTokenCount (${framedSummaryTokenCount}) >= shadowedRouteTokenCount (${shadowedRouteTokenCount})`,
    );
    this.name = "ShrinkInvariantError";
    this.framedSummaryTokenCount = framedSummaryTokenCount;
    this.shadowedRouteTokenCount = shadowedRouteTokenCount;
  }
}

export function assertShrinkInvariant(
  framedSummaryTokenCount: number,
  shadowedRouteTokenCount: number,
): void {
  if (framedSummaryTokenCount >= shadowedRouteTokenCount) {
    throw new ShrinkInvariantError(framedSummaryTokenCount, shadowedRouteTokenCount);
  }
}

/**
 * Where the round-trip metadata came from: the out-of-band journal record / sibling artifact
 * (preferred), an embedded `onto-compact-manifest` block (legacy or foreign checkpoint), or
 * neither (manifest-less text wrapped as one legacy episode).
 */
export type ManifestSource = "journal" | "embedded" | "legacy-fallback";

export interface ParsedCheckpointResult {
  manifest: CheckpointManifest;
  isLegacyFallback: boolean;
  manifestCorrupt?: boolean;
  manifestSource: ManifestSource;
}

export interface ParseCheckpointOptions {
  /**
   * The out-of-band manifest for this checkpoint text: a `CheckpointManifestArtifact`, a bare
   * slim manifest, a `plugin:onto-compact/manifest` journal record (or its `data`), or the JSON
   * text of any of those. Preferred over any embedded block; an unusable value falls through to
   * the embedded / legacy path and is reported as `manifestCorrupt`.
   */
  manifest?: unknown;
  /**
   * WS-C0: the per-lane feature flags. A category section in the body is read back only while
   * its flag is on; with no flags (the default) the parser ignores every lane heading exactly as
   * it did before, so a foreign checkpoint that happens to carry one parses unchanged.
   */
  categorySections?: CategorySectionFlags | undefined;
}

function isSlimManifest(value: unknown): value is SlimCheckpointManifest {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate["schemaVersion"] === 2 &&
    Array.isArray(candidate["episodes"]) &&
    Array.isArray(candidate["instincts"]) &&
    Array.isArray(candidate["pinnedConstraints"])
  );
}

/**
 * Normalize any accepted out-of-band manifest shape into a `CheckpointManifestArtifact`.
 * Accepts the artifact, a bare slim manifest, a `plugin:onto-compact/manifest` journal record
 * (`{ type, data }`), the record's `data`, or the JSON text of any of them. Returns `undefined`
 * for anything that is not a usable `schemaVersion: 2` slim manifest — never throws.
 */
export function readManifestArtifact(value: unknown): CheckpointManifestArtifact | undefined {
  let candidate: unknown = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return undefined;
    }
  }
  if (!candidate || typeof candidate !== "object") return undefined;
  const record = candidate as Record<string, unknown>;
  // A journal record wraps the payload in `data`; unwrap it before the artifact envelope.
  if (typeof record["type"] === "string" && record["data"] !== undefined) {
    return readManifestArtifact(record["data"]);
  }
  const inner = record["manifest"];
  const slim = inner !== undefined ? inner : candidate;
  if (!isSlimManifest(slim)) return undefined;
  return { schemaVersion: 2, manifest: slim };
}

/**
 * The `appendPluginRecord(session, type, data)` arguments for one compaction: the manifest
 * leaves the checkpoint and becomes a `plugin:onto-compact/manifest` journal event.
 */
export function buildManifestJournalRecord(
  artifact: CheckpointManifestArtifact,
): ManifestJournalRecord {
  return { type: MANIFEST_JOURNAL_RECORD_TYPE, data: artifact };
}

/** The bench-side sibling `<checkpoint>.manifest.json` payload. */
export function buildManifestArtifact(
  slim: SlimCheckpointManifest,
): CheckpointManifestArtifact {
  return { schemaVersion: 2, manifest: slim };
}

function collapseOneLine(text: string): string {
  return text.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
}

function parseSeqRangesString(raw: string): SeqRange[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "none") return [];
  const ranges: SeqRange[] = [];
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (!token) continue;
    const m = /^(\d+)\s*\.\.\s*(\d+)$/.exec(token);
    if (m) {
      ranges.push({ start: Number(m[1]), end: Number(m[2]) });
    } else if (/^\d+$/.test(token)) {
      const n = Number(token);
      ranges.push({ start: n, end: n });
    }
  }
  return ranges;
}

interface ParsedExtraNoteBody {
  topic: string;
  content: string;
  anchorSeq?: number;
}

interface ParsedWorkingFactBody {
  subject: string;
  kind: WorkingFactKind;
  claim: string;
  location?: string;
  epistemicStatus: WorkingFactEpistemicStatus;
  verifyHandle?: string;
  sourceSeq: number;
}

interface ParsedMarkdownSections {
  instinctsById: Map<string, Partial<InstinctRecord>>;
  pinsById: Map<string, string>;
  episodesById: Map<string, { title: string; status: EpisodeStatus; summary: string; anchors: string[]; seqRanges: SeqRange[] }>;
  crossEpisodeDependencies: string[];
  activeNextSteps: string[];
  extraNotesById: Map<string, ParsedExtraNoteBody>;
  workingFactsById: Map<string, ParsedWorkingFactBody>;
  categorySections: CheckpointCategorySections;
}

/**
 * Strip one trailing labeled parenthetical ` (Label: …)` from `rest`, returning the inner text.
 * Balanced-paren safe from the end: only strips when the label's opening paren closes at the
 * very end of the string. Falls through (no strip) when the label is absent or unbalanced.
 */
function stripTrailingLabeled(rest: string, label: string): { inner?: string; rest: string } {
  const marker = ` (${label}: `;
  const idx = rest.lastIndexOf(marker);
  if (idx < 0) return { rest };
  const inner = rest.slice(idx + marker.length);
  if (!inner.endsWith(")")) return { rest };
  const innerTrimmed = inner.slice(0, -1).trim();
  if (innerTrimmed.length === 0) return { rest };
  return { inner: innerTrimmed, rest: rest.slice(0, idx).trim() };
}

function parseInstinctLineRest(rest: string): Partial<InstinctRecord> {
  let remaining = rest;
  const refs = stripTrailingLabeled(remaining, "refs");
  if (refs.inner !== undefined) remaining = refs.rest;
  const recheck = stripTrailingLabeled(remaining, "Re-check when");
  if (recheck.inner !== undefined) remaining = recheck.rest;
  const applies = stripTrailingLabeled(remaining, "Applies while");
  if (applies.inner !== undefined) remaining = applies.rest;
  const why = stripTrailingLabeled(remaining, "Why");
  if (why.inner !== undefined) remaining = why.rest;

  const arrowIdx = remaining.indexOf(" -> ");
  let trigger = remaining;
  let reflex = "";
  if (arrowIdx >= 0) {
    trigger = remaining.slice(0, arrowIdx).trim();
    reflex = remaining.slice(arrowIdx + " -> ".length).trim();
  }
  trigger = trigger.replace(/^(?:\*\*)?When(?:\*\*)?\s+/i, "").trim();
  reflex = reflex.replace(/^(?:\*\*)?Do(?:\*\*)?\s+(?!not\b)/i, "").trim();

  const out: Partial<InstinctRecord> = { trigger, reflex, why: why.inner ?? "" };
  if (applies.inner) out.appliesWhile = applies.inner;
  if (recheck.inner) {
    // The iteration-2 consequence suffix ("; premise dead → rule inert") is rendering
    // sugar for the consumer, never part of the release condition itself — strip it on
    // parse so serialize -> parse round-trips losslessly.
    out.recheckWhen = recheck.inner.replace(/;\s*premise dead\s*→\s*rule inert\s*$/i, "").trim();
  }
  if (refs.inner) {
    const list = refs.inner
      .split(" | ")
      .map((r) => r.trim())
      .filter((r) => r.length > 0)
      .slice(0, MAX_EXACT_REFS_PER_INSTINCT);
    if (list.length > 0) out.exactRefs = list;
  }
  return out;
}

function parseMarkdownBody(
  markdownWithoutManifest: string,
  categoryFlags?: CategorySectionFlags | undefined,
): ParsedMarkdownSections {
  const instinctsById = new Map<string, Partial<InstinctRecord>>();
  const pinsById = new Map<string, string>();
  const episodesById = new Map<
    string,
    { title: string; status: EpisodeStatus; summary: string; anchors: string[]; seqRanges: SeqRange[] }
  >();
  const crossEpisodeDependencies: string[] = [];
  const activeNextSteps: string[] = [];
  const extraNotesById = new Map<string, ParsedExtraNoteBody>();
  const workingFactsById = new Map<string, ParsedWorkingFactBody>();
  const categorySections: CheckpointCategorySections = {};
  // WS-C0: a lane heading is only a lane while its flag is on. With no flags this map is empty
  // and every heading below behaves exactly as it did before the scaffolding.
  const laneByHeading = new Map(
    enabledCategorySections(categoryFlags).map((spec) => [spec.heading, spec] as const),
  );
  let laneKey: keyof CheckpointCategorySections | undefined;

  const innerMatch = SUMMARY_WRAPPER_RE.exec(markdownWithoutManifest);
  const body = (innerMatch?.[1] ?? markdownWithoutManifest)
    .replace(/<\/?compacted-summary>/g, "")
    .trim();

  type Section = "none" | "instincts" | "pins" | "episodes" | "deps" | "next" | "notes" | "working-facts";
  let section: Section = "none";

  let currentPinId: string | undefined;
  let currentPinLines: string[] = [];

  let currentEpId: string | undefined;
  let currentEpTitle = "";
  let currentEpStatus: EpisodeStatus = "open";
  let currentEpSeqRanges: SeqRange[] = [];
  let currentEpSummaryLines: string[] = [];
  let currentEpAnchors: string[] = [];

  const flushPin = () => {
    if (currentPinId !== undefined) {
      pinsById.set(currentPinId, currentPinLines.join("\n"));
      currentPinId = undefined;
      currentPinLines = [];
    }
  };

  const flushEpisode = () => {
    if (currentEpId !== undefined) {
      episodesById.set(currentEpId, {
        title: currentEpTitle,
        status: currentEpStatus,
        summary: currentEpSummaryLines.join("\n").trim(),
        anchors: currentEpAnchors,
        seqRanges: currentEpSeqRanges,
      });
      currentEpId = undefined;
      currentEpSummaryLines = [];
      currentEpAnchors = [];
      currentEpSeqRanges = [];
    }
  };

  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();

    const laneSpec = laneByHeading.get(trimmed);
    if (laneSpec) {
      flushPin();
      flushEpisode();
      section = "none";
      laneKey = laneSpec.key;
      continue;
    }

    if (trimmed === "## Active Instincts & Constraints") {
      flushPin();
      flushEpisode();
      laneKey = undefined;
      section = "instincts";
      continue;
    }
    if (
      trimmed === "### Pinned Hard Constraints (Verbatim)" ||
      trimmed.startsWith("### Episode-scoped Constraints")
    ) {
      flushPin();
      flushEpisode();
      laneKey = undefined;
      section = "pins";
      continue;
    }
    if (trimmed === "## Episodes & Active State") {
      flushPin();
      flushEpisode();
      laneKey = undefined;
      section = "episodes";
      continue;
    }
    if (trimmed === "### Cross-Episode Dependencies") {
      flushPin();
      flushEpisode();
      laneKey = undefined;
      section = "deps";
      continue;
    }
    if (trimmed === "### Active Next Steps") {
      flushPin();
      flushEpisode();
      laneKey = undefined;
      section = "next";
      continue;
    }
    if (trimmed === "## Extra Notes") {
      flushPin();
      flushEpisode();
      laneKey = undefined;
      section = "notes";
      continue;
    }
    if (trimmed === "## Working Facts") {
      flushPin();
      flushEpisode();
      laneKey = undefined;
      section = "working-facts";
      continue;
    }

    if (laneKey !== undefined) {
      if (trimmed.startsWith("- ")) {
        const val = trimmed.slice(2).trim();
        if (val) (categorySections[laneKey] ??= []).push(val);
      }
      continue;
    }

    if (section === "instincts") {
      // Matches: - INST-01 [repo/env; seq 2542]: When <trigger> -> <reflex> (Why: <why>) (Applies while: …) (Re-check when: …) (refs: …)
      // P0-4: reject corrupt instincts with empty trigger or reflex so stale-manifest skew never survives.
      const m = /^-\s+(?:\*\*)?([^\s*\[]+)(?:\*\*)?\s+\[[^\]]+\]:\s*(.+)$/.exec(trimmed);
      if (m) {
        const parsed = parseInstinctLineRest(m[2]!.trim());
        if (
          (parsed.trigger?.trim().length ?? 0) > 0 &&
          (parsed.reflex?.trim().length ?? 0) > 0
        ) {
          instinctsById.set(m[1]!, parsed);
        }
      }
      continue;
    }

    if (section === "pins") {
      // Matches: - [PIN-01 @ seq 1508, p=0.92] / - [PIN-05 @ seq 1136, p=0.88; ep=ep-x; expires 2026-12-05 20:23 UTC]
      const pinStart =
        /^-\s+\[([^\s@\]]+)\s+@\s+seq\s+\d+,\s*p=[0-9.]+(?:;[^\]]*)?\]:\s?(.*)$/.exec(line);
      if (pinStart) {
        flushPin();
        currentPinId = pinStart[1]!;
        currentPinLines = [pinStart[2] ?? ""];
      } else if (currentPinId !== undefined) {
        if (line.startsWith("  ")) {
          currentPinLines.push(line.slice(2));
        } else if (trimmed.length === 0) {
          // Wait to see if another indented line follows; ignore trailing blank line between sections.
        } else {
          currentPinLines.push(line);
        }
      }
      continue;
    }

    if (section === "episodes") {
      const epHeader = /^###\s+([^\s]+)\s+—\s+(.+?)\s+\((open|closed);\s*seq\s+([^)]+)\)$/.exec(
        trimmed,
      );
      if (epHeader) {
        flushEpisode();
        currentEpId = epHeader[1]!;
        currentEpTitle = epHeader[2]!.trim();
        currentEpStatus = epHeader[3] as EpisodeStatus;
        currentEpSeqRanges = parseSeqRangesString(epHeader[4]!);
        continue;
      }
      if (currentEpId !== undefined) {
        if (trimmed.startsWith("- Anchors:")) {
          const anchorStr = trimmed.slice("- Anchors:".length).trim();
          currentEpAnchors = anchorStr
            .split(" | ")
            .map((a) => a.trim())
            .filter((a) => a.length > 0);
        } else {
          currentEpSummaryLines.push(line);
        }
      }
      continue;
    }

    if (section === "deps") {
      if (trimmed.startsWith("- ")) {
        const val = trimmed.slice(2).trim();
        if (val) crossEpisodeDependencies.push(val);
      }
      continue;
    }

    if (section === "next") {
      if (trimmed.startsWith("- ")) {
        const val = trimmed.slice(2).trim();
        if (val) activeNextSteps.push(val);
      }
      continue;
    }

    if (section === "notes") {
      const m = /^-\s+(NOTE-\d+)(?:\s+\[seq\s+(\d+)\])?\s+([^:]+):\s*(.*)$/.exec(trimmed);
      if (m) {
        const anchor = m[2] !== undefined ? Number(m[2]) : undefined;
        extraNotesById.set(m[1]!, {
          topic: (m[3] ?? "").trim(),
          content: (m[4] ?? "").trim(),
          ...(anchor !== undefined && Number.isFinite(anchor) ? { anchorSeq: anchor } : {}),
        });
      }
      continue;
    }

    if (section === "working-facts") {
      const parsedFact = parseWorkingFactLine(trimmed);
      if (parsedFact) {
        workingFactsById.set(parsedFact.id, parsedFact.body);
      }
      continue;
    }
  }

  flushPin();
  flushEpisode();

  return {
    instinctsById,
    pinsById,
    episodesById,
    crossEpisodeDependencies,
    activeNextSteps,
    extraNotesById,
    workingFactsById,
    categorySections,
  };
}

const WORKING_FACT_LINE_RE =
  /^-\s+(FACT-\d+)\s+\[(?:(pointer)(?:\/(verified|measured|derived|falsified|hypothesis))?|(verified|measured|derived|falsified|hypothesis));\s*seq\s+(\d+)\]\s+(.+?)\s+—\s+(.+)$/;

function parseWorkingFactLine(
  trimmed: string,
): { id: string; body: ParsedWorkingFactBody } | undefined {
  const m = WORKING_FACT_LINE_RE.exec(trimmed);
  if (!m) return undefined;
  const id = m[1]!;
  const isPointer = m[2] === "pointer";
  const epistemicStatus = (m[3] ?? m[4] ?? "verified") as WorkingFactEpistemicStatus;
  const sourceSeq = Number(m[5]);
  const subject = (m[6] ?? "").trim();
  let rest = (m[7] ?? "").trim();
  if (!subject || !rest || !Number.isFinite(sourceSeq)) return undefined;

  const verify = stripTrailingLabeled(rest, "verify");
  if (verify.inner !== undefined) rest = verify.rest;

  let claim = rest;
  let location: string | undefined;
  if (isPointer) {
    const arrowIdx = rest.lastIndexOf(" -> ");
    if (arrowIdx >= 0) {
      claim = rest.slice(0, arrowIdx).trim();
      const loc = rest.slice(arrowIdx + " -> ".length).trim();
      if (loc.length > 0) location = loc;
    }
  }
  if (!claim) return undefined;

  return {
    id,
    body: {
      subject,
      kind: isPointer ? "pointer" : "value",
      claim,
      ...(location !== undefined ? { location } : {}),
      epistemicStatus,
      ...(verify.inner ? { verifyHandle: verify.inner } : {}),
      sourceSeq,
    },
  };
}

function assembleWorkingFacts(
  slimFacts: readonly SlimWorkingFactMeta[] | undefined,
  body: ReadonlyMap<string, ParsedWorkingFactBody>,
): WorkingFactRecord[] {
  const out: WorkingFactRecord[] = [];
  const seen = new Set<string>();
  for (const meta of slimFacts ?? []) {
    if (!meta || typeof meta.id !== "string" || meta.id.length === 0) continue;
    seen.add(meta.id);
    const md = body.get(meta.id);
    const subject = (md?.subject ?? meta.subject ?? "").trim();
    const claim = (md?.claim ?? "").trim();
    if (!subject || !claim) continue;
    const kind: WorkingFactKind =
      meta.kind === "pointer" || md?.kind === "pointer" ? "pointer" : "value";
    const location =
      md?.location && md.location.length > 0
        ? md.location
        : typeof meta.location === "string" && meta.location.trim().length > 0
          ? meta.location.trim()
          : undefined;
    const verifyHandle =
      md?.verifyHandle && md.verifyHandle.length > 0
        ? md.verifyHandle
        : typeof meta.verifyHandle === "string" && meta.verifyHandle.trim().length > 0
          ? meta.verifyHandle.trim()
          : undefined;
    const rec: WorkingFactRecord = {
      id: meta.id,
      subject,
      kind,
      claim,
      ...(location !== undefined ? { location } : {}),
      epistemicStatus: meta.epistemicStatus ?? md?.epistemicStatus ?? "verified",
      ...(verifyHandle !== undefined ? { verifyHandle } : {}),
      sourceSeq: typeof meta.sourceSeq === "number" ? meta.sourceSeq : (md?.sourceSeq ?? 0),
      ...(typeof meta.producedByEpisode === "string" && meta.producedByEpisode.length > 0
        ? { producedByEpisode: meta.producedByEpisode }
        : {}),
      ...(Array.isArray(meta.activeForEpisodes) && meta.activeForEpisodes.length > 0
        ? { activeForEpisodes: meta.activeForEpisodes.filter((e) => typeof e === "string" && e.length > 0) }
        : {}),
      ...(typeof meta.supersededBy === "string" && meta.supersededBy.length > 0
        ? { supersededBy: meta.supersededBy }
        : {}),
      ...(meta.reDerivationTier ? { reDerivationTier: meta.reDerivationTier } : {}),
      lastConfirmedTurn: typeof meta.lastConfirmedTurn === "number" ? meta.lastConfirmedTurn : 0,
    };
    out.push(rec);
  }
  for (const [id, md] of body) {
    if (seen.has(id) || !md.subject || !md.claim) continue;
    out.push({
      id,
      subject: md.subject,
      kind: md.kind,
      claim: md.claim,
      ...(md.location !== undefined ? { location: md.location } : {}),
      epistemicStatus: md.epistemicStatus,
      ...(md.verifyHandle !== undefined ? { verifyHandle: md.verifyHandle } : {}),
      sourceSeq: md.sourceSeq,
      lastConfirmedTurn: 0,
    });
  }
  return out;
}

function assembleExtraNotes(
  slimNotes: readonly SlimExtraNoteMeta[] | undefined,
  body: ReadonlyMap<string, ParsedExtraNoteBody>,
): ExtraNoteRecord[] {
  const out: ExtraNoteRecord[] = [];
  const seen = new Set<string>();
  for (const meta of slimNotes ?? []) {
    if (!meta || typeof meta.id !== "string" || meta.id.length === 0) continue;
    const md = body.get(meta.id);
    seen.add(meta.id);
    const topic = md?.topic ?? "";
    const content = md?.content ?? "";
    if (!topic && !content) continue;
    const anchorSeq =
      typeof meta.anchorSeq === "number"
        ? meta.anchorSeq
        : md?.anchorSeq;
    out.push({
      id: meta.id,
      topic,
      content,
      ...(anchorSeq !== undefined ? { anchorSeq } : {}),
      lastConfirmedTurn: typeof meta.lastConfirmedTurn === "number" ? meta.lastConfirmedTurn : 0,
    });
  }
  for (const [id, md] of body) {
    if (seen.has(id) || (!md.topic && !md.content)) continue;
    out.push({
      id,
      topic: md.topic,
      content: md.content,
      ...(md.anchorSeq !== undefined ? { anchorSeq: md.anchorSeq } : {}),
      lastConfirmedTurn: 0,
    });
  }
  return out;
}

/**
 * Rebuild a full `CheckpointManifest` from a slim metadata manifest plus the checkpoint body:
 * prose (instinct text, episode title / summary / anchors, pin bodies, dependencies, next steps)
 * is read from the body, metadata from the manifest. Shared by the journal path and the embedded
 * block fallback, so an out-of-band manifest and a legacy embedded one parse identically.
 */
function rebuildFromSlim(
  slim: SlimCheckpointManifest,
  markdownWithoutManifest: string,
  categoryFlags?: CategorySectionFlags | undefined,
): CheckpointManifest {
  const sections = parseMarkdownBody(markdownWithoutManifest, categoryFlags);

  const episodes: EpisodeRecord[] = slim.episodes.map((meta) => {
    const md = sections.episodesById.get(meta.id);
    return {
      id: meta.id,
      title: meta.title || md?.title || meta.id,
      status: meta.status === "closed" ? "closed" : "open",
      summary: md?.summary ?? "",
      anchors: md?.anchors ?? [],
      seqRanges: Array.isArray(meta.seqRanges) ? meta.seqRanges : md?.seqRanges ?? [],
      lastUpdatedTurn: typeof meta.lastUpdatedTurn === "number" ? meta.lastUpdatedTurn : 0,
    };
  });

  const instincts: InstinctRecord[] = [];
  for (const meta of slim.instincts) {
    const md = sections.instinctsById.get(meta.id);
    const trigger = (md?.trigger ?? "").trim();
    const reflex = (md?.reflex ?? "").trim();
    // P0-4: drop any instinct missing trigger or reflex (e.g. from stale manifest skew).
    if (trigger.length === 0 || reflex.length === 0) continue;
    const rec: InstinctRecord = {
      id: meta.id,
      trigger,
      reflex,
      why: md?.why ?? "",
      scope: meta.scope === "user" || meta.scope === "repo/env" ? meta.scope : "session",
      lastConfirmedTurn:
        typeof meta.lastConfirmedTurn === "number" ? meta.lastConfirmedTurn : 0,
    };
    if (typeof meta.anchorSeq === "number") rec.anchorSeq = meta.anchorSeq;
    if (meta.provisional === true) rec.provisional = true;
    if (typeof meta.category === "string" && meta.category.length > 0) {
      rec.category = meta.category;
    }
    if (md?.appliesWhile) rec.appliesWhile = md.appliesWhile;
    if (md?.recheckWhen) rec.recheckWhen = md.recheckWhen;
    if (md?.exactRefs && md.exactRefs.length > 0) rec.exactRefs = md.exactRefs;
    if (typeof meta.narrowedCount === "number" && meta.narrowedCount > 0) {
      rec.narrowedCount = meta.narrowedCount;
    }
    if (Array.isArray(meta.evidenceSeqs) && meta.evidenceSeqs.length > 0) {
      rec.evidenceSeqs = meta.evidenceSeqs
        .filter((s) => typeof s === "number")
        .slice(0, MAX_EVIDENCE_SEQS_PER_INSTINCT);
    }
    instincts.push(rec);
  }

  const pinnedConstraints: PinnedConstraint[] = slim.pinnedConstraints.map((meta) => {
    const pinText = sections.pinsById.get(meta.id) ?? "";
    const pin: PinnedConstraint = {
      id: meta.id,
      cardId: meta.cardId,
      seq: meta.seq,
      probability: meta.probability,
      text: pinText,
      tokenCount:
        typeof meta.tokenCount === "number" ? meta.tokenCount : estimateTextTokens(pinText),
      truncated: Boolean(meta.truncated),
    };
    const scope: PinnedConstraintScope | undefined =
      meta.scope === "episode" ? "episode" : meta.scope === "global" ? "global" : undefined;
    if (scope) pin.scope = scope;
    if (typeof meta.episodeId === "string" && meta.episodeId.length > 0) {
      pin.episodeId = meta.episodeId;
    }
    if (typeof meta.expiresAt === "string" && meta.expiresAt.length > 0) {
      pin.expiresAt = meta.expiresAt;
    }
    return pin;
  });

  const superseded: SupersededInstinctAudit[] | undefined = Array.isArray(
    slim.supersededInstincts,
  )
    ? slim.supersededInstincts
        .filter(
          (s) =>
            s && typeof s === "object" && typeof (s as SupersededInstinctAudit).id === "string",
        )
        .slice(0, MAX_SUPERSEDED_AUDIT_ENTRIES)
    : undefined;

  const laneKeys = Object.keys(sections.categorySections) as Array<
    keyof CheckpointCategorySections
  >;

  return {
    schemaVersion: 2,
    episodes,
    instincts,
    pinnedConstraints,
    ...(sections.crossEpisodeDependencies.length > 0
      ? { crossEpisodeDependencies: sections.crossEpisodeDependencies }
      : {}),
    ...(sections.activeNextSteps.length > 0
      ? { activeNextSteps: sections.activeNextSteps }
      : {}),
    ...(superseded && superseded.length > 0 ? { supersededInstincts: superseded } : {}),
    // WS-C0: only a lane the caller enabled comes back, so a flag-off parse is byte-identical
    // to the pre-scaffolding parse.
    ...(laneKeys.length > 0 ? { categorySections: sections.categorySections } : {}),
    // WS-C1: the ontology rides the out-of-band manifest, so it round-trips without ever
    // appearing in the text. Absent on a pre-WS-C1 artifact.
    ...(slim.categoryOntology && !isEmptyCategoryOntology(slim.categoryOntology)
      ? { categoryOntology: slim.categoryOntology }
      : {}),
    ...(() => {
      const extraNotes = assembleExtraNotes(slim.extraNotes, sections.extraNotesById);
      return extraNotes.length > 0 ? { extraNotes } : {};
    })(),
    ...(() => {
      const workingFacts = assembleWorkingFacts(slim.workingFacts, sections.workingFactsById);
      return workingFacts.length > 0 ? { workingFacts } : {};
    })(),
    ...(Array.isArray(slim.archivedWorkingFacts) && slim.archivedWorkingFacts.length > 0
      ? {
          archivedWorkingFacts: slim.archivedWorkingFacts
            .filter((a) => a && typeof a === "object" && typeof a.id === "string")
            .slice(0, MAX_ARCHIVED_WORKING_FACTS),
        }
      : {}),
  };
}

/**
 * Parse a prior `<compacted-summary>` into a full `CheckpointManifest`.
 *
 * Preference order: the out-of-band manifest (`options.manifest` — the
 * `plugin:onto-compact/manifest` journal record in a live session, the sibling
 * `<checkpoint>.manifest.json` in the bench), then a legacy embedded `onto-compact-manifest`
 * block (v2 slim or v1 full), then the manifest-less / corrupt fallback that wraps the body as
 * one legacy episode. Never throws on malformed or truncated manifest JSON. Older v2 manifests
 * without M2 fields parse cleanly (premise/release condition absent, pins default to `global`).
 */
export function parseCheckpoint(
  text: string,
  options?: ParseCheckpointOptions,
): ParsedCheckpointResult {
  const providedRaw = options?.manifest;
  const provided =
    providedRaw === undefined || providedRaw === null ? undefined : readManifestArtifact(providedRaw);
  let manifestCorrupt = providedRaw !== undefined && providedRaw !== null && provided === undefined;
  const categoryFlags = options?.categorySections;

  if (provided) {
    return {
      manifest: rebuildFromSlim(
        provided.manifest,
        text.replace(MANIFEST_FENCE_RE, "").trim(),
        categoryFlags,
      ),
      isLegacyFallback: false,
      manifestSource: "journal",
    };
  }

  const manifestMatch = MANIFEST_FENCE_RE.exec(text);

  if (manifestMatch?.[1]) {
    try {
      const parsed = JSON.parse(manifestMatch[1]) as Record<string, unknown>;
      const version = parsed["schemaVersion"];

      if (isSlimManifest(parsed)) {
        return {
          manifest: rebuildFromSlim(
            parsed,
            text.replace(MANIFEST_FENCE_RE, "").trim(),
            categoryFlags,
          ),
          isLegacyFallback: false,
          manifestSource: "embedded",
          ...(manifestCorrupt ? { manifestCorrupt: true } : {}),
        };
      }

      if (
        version === 1 &&
        Array.isArray(parsed["episodes"]) &&
        Array.isArray(parsed["instincts"]) &&
        Array.isArray(parsed["pinnedConstraints"])
      ) {
        const legacyV1 = parsed as unknown as CheckpointManifest;
        return {
          manifest: {
            schemaVersion: 1,
            episodes: legacyV1.episodes,
            instincts: legacyV1.instincts,
            pinnedConstraints: legacyV1.pinnedConstraints,
            ...(legacyV1.crossEpisodeDependencies
              ? { crossEpisodeDependencies: legacyV1.crossEpisodeDependencies }
              : {}),
            ...(legacyV1.activeNextSteps ? { activeNextSteps: legacyV1.activeNextSteps } : {}),
            ...(legacyV1.supersededInstincts
              ? { supersededInstincts: legacyV1.supersededInstincts }
              : {}),
          },
          isLegacyFallback: false,
          manifestSource: "embedded",
          ...(manifestCorrupt ? { manifestCorrupt: true } : {}),
        };
      }

      // Unknown schemaVersion or malformed shape -> fall back safely
      manifestCorrupt = true;
    } catch {
      manifestCorrupt = true;
    }
  }

  // Legacy / corrupt-manifest fallback: wrap body cleanly as one prior episode.
  const withoutBrokenFence = text.replace(MANIFEST_FENCE_RE, "").trim();
  const innerMatch = SUMMARY_WRAPPER_RE.exec(withoutBrokenFence);
  const body = (innerMatch?.[1] ?? withoutBrokenFence).trim();
  const boundedSummary = boundHeadTail(body, 600).text;
  const legacyAnchors = extractBasicAnchors(body);

  const legacyEpisode: EpisodeRecord = {
    id: "legacy-prior-summary",
    title: "Prior Session Summary (Legacy Checkpoint)",
    status: "open",
    summary: boundedSummary,
    anchors: legacyAnchors,
    seqRanges: [],
    lastUpdatedTurn: 0,
  };

  return {
    manifest: {
      schemaVersion: 2,
      episodes: body.length > 0 ? [legacyEpisode] : [],
      instincts: [],
      pinnedConstraints: [],
    },
    isLegacyFallback: true,
    manifestSource: "legacy-fallback",
    ...(manifestCorrupt ? { manifestCorrupt: true } : {}),
  };
}

function extractBasicAnchors(text: string): string[] {
  const anchors = new Set<string>();
  const shaMatches = text.match(/\b[0-9a-f]{7,40}\b/g) ?? [];
  for (const m of shaMatches.slice(0, 12)) {
    if (/[a-f]/.test(m) && /[0-9]/.test(m)) anchors.add(m);
  }
  const pathMatches = text.match(/(?:\/[\w.-]+){2,}/g) ?? [];
  for (const p of pathMatches.slice(0, 12)) {
    anchors.add(p);
  }
  return [...anchors];
}

function mergeSeqRanges(a: readonly SeqRange[], b: readonly SeqRange[]): SeqRange[] {
  const all = [...a, ...b]
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end))
    .sort((x, y) => x.start - y.start || x.end - y.end);
  const merged: SeqRange[] = [];
  for (const r of all) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, r.end);
    } else {
      merged.push({ start: r.start, end: r.end });
    }
  }
  return merged;
}

/**
 * Collapse a closed episode to a stub that is ALWAYS short enough for the hard budget clamp,
 * even when the episode has dozens of `seqRanges`: keeps the first line (<= 60 chars) and names
 * only the first range plus a `+N more` count. Idempotent by construction.
 */
export function collapseClosedStub(summary: string, seqRanges: readonly SeqRange[]): string {
  const decayed = decayClosedSummary(summary, seqRanges, 60);
  if (decayed.length <= 150) return decayed;
  const firstLine = decayed.split("\n")[0] ?? "Closed episode.";
  const first = seqRanges[0];
  const seqNote =
    first === undefined
      ? "seqs none"
      : seqRanges.length > 1
        ? `seqs ${first.start}..${first.end} +${seqRanges.length - 1} more`
        : `seqs ${first.start}..${first.end}`;
  return `${firstLine}\n[Closed stub — drill-down ${seqNote}]`;
}

/**
 * Concrete technical-fact indicators on secondary lines of a closed episode summary:
 * hex addresses/magic numbers, floating-point constants, explicit key=value numeric specs,
 * or labeled technical-fact prefixes. Generic narrative prose never matches.
 */
const TECHNICAL_FACT_LINE_RE =
  /0x[0-9a-f]{2,}|\b\d+\.\d+\b|\b[A-Za-z_][\w.-]*\s*=\s*[-+]?(?:0x[0-9a-f]+|\d)|^(?:constants?|specs?|abi|syscalls?|layout|memory|offsets?|flags?|formulas?|decoded|facts?)\s*:/i;

export function decayClosedSummary(
  summary: string,
  seqRanges: readonly SeqRange[],
  maxFirstLineChars = 480,
): string {
  const lines = summary
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("[Closed stub"));
  const seqStr =
    seqRanges.length > 0
      ? seqRanges.map((r) => `${r.start}..${r.end}`).join(", ")
      : "none";
  // WS8a rollback: a short closed episode whose entire content is one decision-carrying
  // event is the only checkpoint resident of that decision — collapsing it to a bare
  // pointer erases the reflex-firing content. Such episodes keep up to 4 lines; long
  // episodes still decay to a single-line summary.
  const totalSeqs = seqRanges.reduce((n, r) => n + (r.end - r.start + 1), 0);
  const small = seqRanges.length <= 2 && totalSeqs <= 12;
  let keepLines: string[];
  if (small) {
    keepLines = lines.slice(0, 4).map((l) => trimAtBoundary(l, maxFirstLineChars));
  } else if (lines.length === 0) {
    keepLines = [];
  } else {
    // Preserve verified technical facts (decoded constants, addresses, ABI/syscall specs,
    // formulas) from secondary lines by folding them into the single retained line so
    // closed technical episodes stay dense and self-contained while staying 1-line (INV-02).
    const first = lines[0]!;
    const factExtras = lines
      .slice(1)
      .filter((l) => TECHNICAL_FACT_LINE_RE.test(l) && !first.includes(l));
    const combined =
      factExtras.length > 0 ? `${first}; ${factExtras.join("; ")}` : first;
    keepLines = [trimAtBoundary(combined, maxFirstLineChars)];
  }
  if (keepLines.length === 0) keepLines.push("Closed episode.");
  return `${keepLines.join("\n")}\n[Closed stub — drill-down seqs: ${seqStr}]`;
}

/**
 * Stable reordering pass that fixes exactly one inversion class: a path anchor that is a
 * strict parent of another anchor in the same list never precedes its child. Deeper paths
 * carry strictly more locating information (a worktree subdirectory ignites keyword search
 * better than the worktree root), and capped anchor slices keep the front of the list — so a
 * shallow-first ordering can silently drop the deeper literal when the cap trims. Everything
 * else about the input order (author intent) is preserved byte-for-byte.
 */
export function orderAnchorsByDistinctiveness(anchors: readonly string[]): string[] {
  const norm = (a: string): string => a.replace(/\/+$/, "");
  const isStrictParentOf = (parent: string, child: string): boolean => {
    const p = norm(parent);
    const c = norm(child);
    return c.length > p.length && c.startsWith(`${p}/`);
  };
  // Iterative inversion fixing: while any parent-before-child pair exists, move the child
  // just ahead of its parent. Each move strictly reduces the inversion count, so this
  // terminates; unrelated anchors keep input order (the move touches only the pair).
  const out = [...anchors];
  for (let guard = 0; guard < out.length * out.length; guard++) {
    let fixed = false;
    for (let i = 0; i < out.length && !fixed; i++) {
      for (let j = i + 1; j < out.length; j++) {
        if (isStrictParentOf(out[i]!, out[j]!)) {
          const child = out.splice(j, 1)[0]!;
          out.splice(i, 0, child);
          fixed = true;
          break;
        }
      }
    }
    if (!fixed) break;
  }
  return out;
}

/** Distinctiveness-ordered, capped anchor selection — the deterministic slice that decay,
 * merge, and trim paths all funnel through so literal loss never depends on authoring order. */
export function selectDistinctiveAnchors(anchors: readonly string[], cap: number): string[] {
  return orderAnchorsByDistinctiveness(anchors).slice(0, cap);
}

/**
 * Distinctive literals worth preserving across instinct merge/eviction: multi-segment
 * absolute or home-relative paths, `*.local` host names, and `file:` URIs. Generic single
 * scope tokens and version strings are excluded — they are shared situation vocabulary,
 * not the one-off literals whose loss measurably erased recall (worktree subdirectory
 * paths, hidden credential-file paths).
 */
const DISTINCTIVE_LITERAL_RE =
  /(?:~|\/)[\w.+-]*(?:\/[\w.+-]+){2,}|file:[^\s"'`)\\]+|\b[\w-]+\.local\b/g;

/** Distinctive literals carried by an instinct's full rendered text (core + annotations + refs). */
export function extractDistinctiveLiterals(inst: InstinctRecord): string[] {
  const text = [
    inst.trigger,
    inst.reflex,
    inst.why,
    inst.appliesWhile ?? "",
    inst.recheckWhen ?? "",
    ...(inst.exactRefs ?? []),
  ].join(" ");
  const found = text.match(DISTINCTIVE_LITERAL_RE) ?? [];
  return [...new Set(found.map((l) => l.replace(/[.,;:)"'`]+$/, "")))].filter(
    (l) => l.length >= 8,
  );
}

/**
 * Deduplicate bullet lists (`crossEpisodeDependencies`, `activeNextSteps`), collapsing
 * exact and near-duplicate items (token Jaccard >= 0.62) while keeping the more specific entry.
 */
export function deduplicateBullets(items: readonly string[], maxItems = 10): string[] {
  const result: string[] = [];
  for (const raw of items) {
    const clean = collapseOneLine(raw);
    if (!clean) continue;
    const norm = clean.toLowerCase();
    const matchIdx = result.findIndex((existing) => {
      const exNorm = existing.toLowerCase();
      if (exNorm === norm) return true;
      if (exNorm.includes(norm) || norm.includes(exNorm)) return true;
      return triggerSimilarity(exNorm, norm) >= 0.62;
    });
    if (matchIdx === -1) {
      result.push(clean);
    } else if (clean.length > result[matchIdx]!.length) {
      result[matchIdx] = clean;
    }
  }
  return result.slice(0, maxItems);
}

export const DEFAULT_MAX_EPISODES = 8;

export interface MergeEpisodesOptions {
  /** Maximum retained episodes after deduplication and compaction (default `DEFAULT_MAX_EPISODES`). */
  maxEpisodes?: number;
}

const EPISODE_TITLE_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "into", "onto", "over", "under", "that", "this",
  "task", "step", "work", "phase", "part", "episode", "session", "initial", "final",
  "update", "updates", "continue", "continued", "continuation", "follow", "followup",
]);

function normalizeEpisodeSlug(id: string): string {
  return id
    .toLowerCase()
    .replace(/^(?:episode|ep)[-_]?\d*[-_]?/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function tokenizeEpisodeTitle(title: string): Set<string> {
  const tokens = title
    .toLowerCase()
    .replace(/[^a-z0-9_./-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !EPISODE_TITLE_STOPWORDS.has(w));
  return new Set(tokens);
}

/**
 * Extract explicit numbered task/issue/lane identifiers from a title so distinct numbered
 * workstreams (`Task #15` vs `Task #17`, `Lane 1` vs `Lane 2`) are never collapsed together.
 */
function extractExplicitTaskNumbers(title: string): Set<string> {
  const nums = new Set<string>();
  const re = /#\s*(\d+)\b|\b(?:task|issue|lane|pr|bug|ticket|card)[-_ #]+(\d+)\b/gi;
  for (const m of title.matchAll(re)) {
    const num = m[1] ?? m[2];
    if (num) nums.add(num);
  }
  return nums;
}

function hasConflictingTaskNumbers(aTitle: string, bTitle: string): boolean {
  const aNums = extractExplicitTaskNumbers(aTitle);
  const bNums = extractExplicitTaskNumbers(bTitle);
  if (aNums.size === 0 || bNums.size === 0) return false;
  for (const n of aNums) {
    if (bNums.has(n)) return false;
  }
  return true;
}

function normalizeAnchorSet(anchors: readonly string[]): Set<string> {
  return new Set(
    anchors
      .map((a) => collapseOneLine(a).toLowerCase().replace(/\/+$/, ""))
      .filter((a) => a.length >= 4),
  );
}

function episodeOverlapMetrics(a: EpisodeRecord, b: EpisodeRecord): {
  slugMatch: boolean;
  titleJaccard: number;
  titleContainment: number;
  sharedTitleTokens: number;
  sharedAnchors: number;
  anchorJaccard: number;
  anchorContainment: number;
  combinedScore: number;
} {
  const slugA = normalizeEpisodeSlug(a.id);
  const slugB = normalizeEpisodeSlug(b.id);
  const slugMatch = slugA.length >= 6 && slugA === slugB;

  const ta = tokenizeEpisodeTitle(a.title);
  const tb = tokenizeEpisodeTitle(b.title);
  let sharedTitleTokens = 0;
  for (const t of ta) {
    if (tb.has(t)) sharedTitleTokens++;
  }
  const titleUnion = ta.size + tb.size - sharedTitleTokens;
  const titleMin = Math.min(ta.size, tb.size);
  const titleJaccard = titleUnion > 0 ? sharedTitleTokens / titleUnion : 0;
  const titleContainment = titleMin > 0 ? sharedTitleTokens / titleMin : 0;

  const aa = normalizeAnchorSet(a.anchors);
  const ab = normalizeAnchorSet(b.anchors);
  let sharedAnchors = 0;
  for (const x of aa) {
    if (ab.has(x)) sharedAnchors++;
  }
  const anchorUnion = aa.size + ab.size - sharedAnchors;
  const anchorMin = Math.min(aa.size, ab.size);
  const anchorJaccard = anchorUnion > 0 ? sharedAnchors / anchorUnion : 0;
  const anchorContainment = anchorMin > 0 ? sharedAnchors / anchorMin : 0;

  const combinedScore =
    (slugMatch ? 2.0 : 0) + titleJaccard + anchorJaccard * 0.9 + titleContainment * 0.25;

  return {
    slugMatch,
    titleJaccard,
    titleContainment,
    sharedTitleTokens,
    sharedAnchors,
    anchorJaccard,
    anchorContainment,
    combinedScore,
  };
}

function findOverlappingEpisodeId(
  byId: ReadonlyMap<string, EpisodeRecord>,
  candidate: EpisodeRecord,
): string | undefined {
  if (byId.has(candidate.id)) return candidate.id;

  let bestId: string | undefined;
  let bestScore = 0;
  for (const existing of byId.values()) {
    if (hasConflictingTaskNumbers(existing.title, candidate.title)) continue;
    const m = episodeOverlapMetrics(existing, candidate);
    const qualifies =
      m.slugMatch ||
      (m.sharedTitleTokens >= 2 && m.titleJaccard >= 0.6) ||
      (m.sharedTitleTokens >= 2 && m.titleContainment >= 0.8 && m.titleJaccard >= 0.45) ||
      (m.sharedAnchors >= 2 && m.titleJaccard >= 0.3) ||
      (m.sharedAnchors >= 1 && m.anchorContainment >= 0.5 && m.titleJaccard >= 0.4);
    if (!qualifies) continue;
    const score = m.combinedScore + (existing.status === "open" ? 0.1 : 0);
    if (score > bestScore) {
      bestScore = score;
      bestId = existing.id;
    }
  }
  return bestId;
}

function episodeMaxSeqEnd(ep: EpisodeRecord): number {
  return ep.seqRanges.reduce((m, r) => Math.max(m, r.end), 0);
}

function compactTwoEpisodes(older: EpisodeRecord, newer: EpisodeRecord): EpisodeRecord {
  const mergedSeqs = mergeSeqRanges(older.seqRanges, newer.seqRanges);
  const mergedAnchors = selectDistinctiveAnchors(
    dedupeUuidPrefixedAnchors([...new Set([...newer.anchors, ...older.anchors])]),
    10,
  );
  const status: EpisodeStatus =
    older.status === "open" || newer.status === "open" ? "open" : "closed";
  const olderTitle = collapseOneLine(older.title);
  const newerTitle = collapseOneLine(newer.title);
  const title =
    olderTitle.toLowerCase() === newerTitle.toLowerCase()
      ? newerTitle
      : trimAtBoundary(`${newerTitle}; ${olderTitle}`, 90);

  const olderFirst = older.summary
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("[Closed stub")) ?? "";
  const newerClean = newer.summary
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("[Closed stub"))
    .join("\n");

  const combinedRaw =
    olderFirst && !newerClean.includes(olderFirst)
      ? newerClean
        ? `${newerClean}\n${olderFirst}`
        : olderFirst
      : newerClean || olderFirst;

  const summary =
    status === "closed"
      ? decayClosedSummary(combinedRaw, mergedSeqs)
      : combinedRaw;

  return {
    id: newer.id,
    title,
    status,
    summary,
    anchors: mergedAnchors,
    seqRanges: mergedSeqs,
    lastUpdatedTurn: Math.max(older.lastUpdatedTurn, newer.lastUpdatedTurn),
  };
}

/**
 * Filter out stale `Cross-Episode Dependencies` bullets that contradict the current episode
 * statuses — e.g. claiming a now-`closed` episode is `"concurrently open"`, `"in-progress"`,
 * still holding a shared resource, or blocking cleanup until the closed episode finishes.
 * Preserves valid dependencies where an `open` episode references an artifact/path created
 * by an earlier closed episode.
 */
export function filterStaleCrossEpisodeDependencies(
  deps: readonly string[],
  episodes: readonly EpisodeRecord[],
): string[] {
  if (deps.length === 0 || episodes.length === 0) return [...deps];
  const closedEpisodes = episodes.filter((e) => e.status === "closed");
  const openEpisodes = episodes.filter((e) => e.status === "open");
  if (closedEpisodes.length === 0) return [...deps];

  const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mentionsEpisode = (dep: string, ep: EpisodeRecord): boolean => {
    const idRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(ep.id)}(?![A-Za-z0-9_-])`, "i");
    if (idRe.test(dep)) return true;
    const title = collapseOneLine(ep.title);
    if (title.length >= 6 && dep.toLowerCase().includes(title.toLowerCase())) return true;
    return false;
  };

  const CONCURRENT_OPEN_RE =
    /\b(?:concurrently\s+open|still\s+open|currently\s+open|open\s*(?:\/|and)\s*in[- ]progress|still\s+in[- ]progress|still\s+running|still\s+active|still\s+holding\b|actively\s+holding\b)\b/i;
  const ACTIVE_COORD_RE =
    /\b(?:concurrent|open|in[- ]progress|still\s+running|still\s+active|holding|wait(?:ing)?\s+(?:for|on|until)|depends?\s+on|blocked\s+(?:by|on)|cleanup|do\s+not\s+remove|until\b.*\bfinish)\b/i;

  return deps.filter((raw) => {
    const dep = collapseOneLine(raw);
    if (!dep) return false;

    const mentionedClosed = closedEpisodes.filter((e) => mentionsEpisode(dep, e));
    const mentionedOpen = openEpisodes.filter((e) => mentionsEpisode(dep, e));

    // If no open episodes remain at all, any claim about concurrent open work or waiting on
    // an episode to finish is stale.
    if (openEpisodes.length === 0 && ACTIVE_COORD_RE.test(dep)) {
      return false;
    }

    if (mentionedClosed.length === 0) return true;

    // 1. Claims a closed episode is concurrently open / still active / still holding a resource.
    if (CONCURRENT_OPEN_RE.test(dep)) {
      return false;
    }

    // 2. Gates cleanup or completion on a CLOSED episode finishing or closing.
    for (const ep of mentionedClosed) {
      const idPat = escapeRe(ep.id);
      const title = collapseOneLine(ep.title);
      const refPat = title.length >= 6 ? `(?:${idPat}|${escapeRe(title)})` : idPat;
      const waitOnClosedRe = new RegExp(
        `(?:until|wait(?:ing)?\\s+(?:for|on)|after|gate\\w*\\s+[^.;]*\\bon)\\s+[^.;]{0,60}\\b${refPat}\\b[^.;]{0,40}\\b(?:finish(?:es|ed|ing)?|complet(?:es|ed|ing)|clos(?:es|ed|ing)|done)\\b`,
        "i",
      );
      if (waitOnClosedRe.test(dep)) return false;
    }

    // 3. References ONLY closed episode(s) and zero open episodes with active coordination text.
    if (mentionedOpen.length === 0 && ACTIVE_COORD_RE.test(dep)) {
      return false;
    }

    return true;
  });
}

/**
 * Merge prior episodes with newly summarized episodes and Pass 0 status transitions
 * (`open -> closed -> reopened`).
 *
 * - Consolidates newly proposed episodes whose canonical slug or title+anchors heavily overlap
 *   an existing episode so C2+ compactions do not spawn duplicate episodes for the same topic.
 * - Closed episodes not reopened decay into compact stubs while preserving verified technical
 *   facts and distinctive anchors.
 * - Enforces a bounded episode cap (`options.maxEpisodes`, default `DEFAULT_MAX_EPISODES`) by
 *   compacting overlapping or oldest closed episodes when over cap.
 */
export function mergeEpisodes(
  priorEpisodes: readonly EpisodeRecord[],
  newEpisodes: readonly EpisodeRecord[],
  updates: readonly PriorEpisodeUpdate[],
  currentTurn: number,
  options?: MergeEpisodesOptions,
): EpisodeRecord[] {
  const updateMap = new Map<string, EpisodeTransition>();
  for (const u of updates) {
    updateMap.set(u.id, u.status);
  }

  const byId = new Map<string, EpisodeRecord>();
  for (const prior of priorEpisodes) {
    const transition = updateMap.get(prior.id);
    if (transition === "reopened") {
      byId.set(prior.id, {
        ...prior,
        status: "open",
        lastUpdatedTurn: Math.max(prior.lastUpdatedTurn, currentTurn),
      });
    } else if (transition === "closed" || prior.status === "closed") {
      byId.set(prior.id, {
        ...prior,
        status: "closed",
        summary: decayClosedSummary(prior.summary, prior.seqRanges),
        anchors: selectDistinctiveAnchors(prior.anchors, 12),
      });
    } else {
      byId.set(prior.id, { ...prior });
    }
  }

  for (const next of newEpisodes) {
    const matchedId = findOverlappingEpisodeId(byId, next);
    const existing = matchedId ? byId.get(matchedId) : undefined;
    if (!existing) {
      byId.set(next.id, {
        ...next,
        seqRanges: mergeSeqRanges([], next.seqRanges),
        anchors: [...new Set(next.anchors)],
      });
      continue;
    }

    const canonicalId = existing.id;
    const isOverlapConsolidation = canonicalId !== next.id;
    const transition = updateMap.get(canonicalId) ?? updateMap.get(next.id);
    const status =
      transition === "reopened" || next.status === "open"
        ? "open"
        : transition === "closed"
          ? "closed"
          : isOverlapConsolidation && existing.status === "open"
            ? "open"
            : next.status;

    const mergedSeqs = mergeSeqRanges(existing.seqRanges, next.seqRanges);
    const mergedAnchors = dedupeUuidPrefixedAnchors(
      orderAnchorsByDistinctiveness([...new Set([...existing.anchors, ...next.anchors])]),
    );
    const existingFirstLine =
      existing.summary
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith("[Closed stub")) ?? "";
    const priorNote =
      existing.status === "closed" && status === "open"
        ? `[Reopened from closed stub] ${existingFirstLine}\n`
        : "";

    let combinedSummary: string;
    if (status === "closed") {
      const closedInput =
        isOverlapConsolidation && existingFirstLine && next.summary && !next.summary.includes(existingFirstLine)
          ? `${next.summary}\n${existingFirstLine}`
          : next.summary || existing.summary;
      combinedSummary = decayClosedSummary(closedInput, mergedSeqs);
    } else if (isOverlapConsolidation && existing.status === "open" && existing.summary.trim().length > 0) {
      const nextTrim = next.summary.trim();
      const exTrim = existing.summary.trim();
      combinedSummary =
        nextTrim.length === 0
          ? exTrim
          : nextTrim.includes(exTrim)
            ? nextTrim
            : exTrim.includes(nextTrim)
              ? exTrim
              : `${nextTrim}\n${existingFirstLine}`;
    } else {
      combinedSummary = `${priorNote}${next.summary}`.trim();
    }

    const resolvedLastUpdatedTurn =
      next.lastUpdatedTurn > 0
        ? Math.max(existing.lastUpdatedTurn, next.lastUpdatedTurn)
        : status === "open"
          ? Math.max(existing.lastUpdatedTurn, currentTurn)
          : existing.lastUpdatedTurn;

    byId.set(canonicalId, {
      id: canonicalId,
      title: next.title || existing.title,
      status,
      summary: combinedSummary,
      anchors: mergedAnchors,
      seqRanges: mergedSeqs,
      lastUpdatedTurn: resolvedLastUpdatedTurn,
    });
  }

  const maxEpisodes = Math.max(1, options?.maxEpisodes ?? DEFAULT_MAX_EPISODES);
  const result = [...byId.values()];

  while (result.length > maxEpisodes) {
    // 1. Prefer merging the most-overlapping pair where at least one episode is closed.
    let mergePair: [number, number] | undefined;
    let bestOverlap = 0;
    for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        const a = result[i]!;
        const b = result[j]!;
        if (a.status === "open" && b.status === "open") continue;
        if (hasConflictingTaskNumbers(a.title, b.title)) continue;
        const score = episodeOverlapMetrics(a, b).combinedScore;
        if (score > bestOverlap) {
          bestOverlap = score;
          mergePair = [i, j];
        }
      }
    }

    // 2. Otherwise compact the two oldest closed episodes into a single closed record.
    if (!mergePair) {
      const closedIndices = result
        .map((ep, idx) => ({ ep, idx }))
        .filter(({ ep }) => ep.status === "closed")
        .sort(
          (a, b) =>
            a.ep.lastUpdatedTurn - b.ep.lastUpdatedTurn ||
            episodeMaxSeqEnd(a.ep) - episodeMaxSeqEnd(b.ep) ||
            a.idx - b.idx,
        );
      if (closedIndices.length >= 2) {
        mergePair = [closedIndices[0]!.idx, closedIndices[1]!.idx];
      }
    }

    // 3. Last resort (all or all-but-one episodes are open): merge the two oldest open episodes
    //    (preferring overlap among the oldest candidates).
    if (!mergePair) {
      const openIndices = result
        .map((ep, idx) => ({ ep, idx }))
        .filter(({ ep }) => ep.status === "open")
        .sort(
          (a, b) =>
            a.ep.lastUpdatedTurn - b.ep.lastUpdatedTurn ||
            episodeMaxSeqEnd(a.ep) - episodeMaxSeqEnd(b.ep) ||
            a.idx - b.idx,
        );
      if (openIndices.length >= 2) {
        mergePair = [openIndices[0]!.idx, openIndices[1]!.idx];
      } else {
        mergePair = [0, 1];
      }
    }

    const [i, j] = mergePair;
    const epA = result[i]!;
    const epB = result[j]!;
    const aIsOlder =
      epA.lastUpdatedTurn < epB.lastUpdatedTurn ||
      (epA.lastUpdatedTurn === epB.lastUpdatedTurn && episodeMaxSeqEnd(epA) <= episodeMaxSeqEnd(epB));
    const compacted = aIsOlder ? compactTwoEpisodes(epA, epB) : compactTwoEpisodes(epB, epA);
    const keepIdx = Math.min(i, j);
    const dropIdx = Math.max(i, j);
    result[keepIdx] = compacted;
    result.splice(dropIdx, 1);
  }

  return result;
}

function tokenizeTrigger(text: string): Set<string> {
  const stop = new Set([
    "the",
    "and",
    "for",
    "with",
    "when",
    "that",
    "this",
    "from",
    "into",
    "use",
    "using",
    "not",
    "are",
    "was",
    "were",
  ]);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9_/.:-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !stop.has(t));
  return new Set(tokens);
}

export function triggerSimilarity(a: string, b: string): number {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (normA === normB) return 1;
  const setA = tokenizeTrigger(normA);
  const setB = tokenizeTrigger(normB);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

const SCOPE_PRIORITY: Record<InstinctScope, number> = {
  session: 1,
  "repo/env": 2,
  user: 3,
};

/** Generic hard-constraint vocabulary used ONLY for retention severity ranking (never for filtering). */
const HARD_CONSTRAINT_SEVERITY_RE =
  /\b(never|must not|do not|don't|only when|explicit approval|question card|approval|forbidden|read-only|private|do not leak|never print|secret|credential|force-push|amend|out of scope|owner decision|safety|do not touch|do not push|do not merge|do not install|do not restart|never commit|never run|decline)\b/i;

/** Generic durable owner / privacy / safety vocabulary that keeps a pin `global` regardless of episode status. */
const GLOBAL_SAFETY_PIN_RE =
  /\b(credential|secret|tokens?|password|api[_-]?key|privacy|private (?:message|conversation|text)|no message text|message text leaves|never (?:push|force|amend|rebase|commit|print|touch|leak|flash|share|run)|do not (?:push|leak|print|share|echo|copy)|force-push|amend|rebase|forbidden|safety constraint|never flash)\b/i;

/**
 * M2 pin scoping helper: a pin is a durable `global` owner/privacy/safety rule when it carries
 * generic safety vocabulary; otherwise it is `episode`-scoped (approval cards, subagent briefs,
 * task-local gates) and must not be presented as a global active constraint once its episode closes.
 */
export function isGlobalSafetyPinText(text: string): boolean {
  return GLOBAL_SAFETY_PIN_RE.test(text);
}

const PIN_EXPIRY_RE =
  /\b(?:expire[sd]?(?:\s+\w+)?|valid (?:until|through)|until)\s*:?\s+(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?(?:\s*(?:UTC|GMT|Z))?)\b/i;

/**
 * M2 pin scoping helper: extract an explicit time bound (e.g. a question-card expiry) so a
 * time-bounded approval is never mistaken for a permanent constraint. Returns the matched
 * date text, or `undefined` when the pin carries no expiry marker.
 */
export function extractPinExpiry(text: string): string | undefined {
  const m = PIN_EXPIRY_RE.exec(text);
  const raw = m?.[1]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

function parseExpiryMs(expiresAt: string): number | undefined {
  const normalized = expiresAt.replace(" ", "T").replace(/\s+(UTC|GMT)$/, "Z").replace(/\s+Z$/, "Z");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : undefined;
}

export interface PinScopingInput {
  pins: readonly PinnedConstraint[];
  /** Card id -> episode id routing from Stage 1B. */
  cardEpisode: (cardId: string) => string | undefined;
  /** Current episode status after `mergeEpisodes`. */
  episodeStatus: (episodeId: string) => EpisodeStatus | undefined;
  /** Compaction clock, used to demote pins whose explicit expiry has passed. */
  nowMs: number;
}

export interface PinScopingResult {
  pins: PinnedConstraint[];
  stats: { global: number; episodeOpen: number; episodeClosedDemoted: number; expiredDemoted: number };
}

/**
 * M2: annotate every pin with `scope` / `episodeId` / `expiresAt`. Durable owner/privacy/safety
 * rules stay `global` (rendered verbatim, immutable). Task-scoped pins (approval cards, subagent
 * briefs) are `episode`-scoped: rendered while the episode is open, demoted to manifest-only audit
 * once the episode closes or their explicit expiry has passed. Immutability accounting is unchanged
 * (every pin stays in `manifest.pinnedConstraints`).
 */
export function scopePinnedConstraints(input: PinScopingInput): PinScopingResult {
  const stats = { global: 0, episodeOpen: 0, episodeClosedDemoted: 0, expiredDemoted: 0 };
  const pins = input.pins.map((pin) => {
    const out: PinnedConstraint = { ...pin };
    const episodeId = pin.episodeId ?? input.cardEpisode(pin.cardId);
    if (episodeId) out.episodeId = episodeId;
    const expiresAt = pin.expiresAt ?? extractPinExpiry(pin.text);
    if (expiresAt) out.expiresAt = expiresAt;

    const episodeStatus = episodeId ? input.episodeStatus(episodeId) : undefined;
    const expired =
      expiresAt !== undefined && (parseExpiryMs(expiresAt) ?? Number.POSITIVE_INFINITY) < input.nowMs;
    const durableSafety = isGlobalSafetyPinText(pin.text);

    if (durableSafety && !expired) {
      out.scope = "global";
      stats.global++;
    } else if (episodeId) {
      out.scope = "episode";
      if (expired) {
        stats.expiredDemoted++;
      } else if (episodeStatus === "closed") {
        stats.episodeClosedDemoted++;
      } else {
        stats.episodeOpen++;
      }
    } else {
      // Unknown provenance: keep visible (safe default) but never claim time-bounded pins are global.
      out.scope = expired ? "episode" : "global";
      if (expired) stats.expiredDemoted++;
      else stats.global++;
    }
    return out;
  });
  return { pins, stats };
}

/** Whether a pin should be rendered in the model-visible body given current episode statuses. */
export function isPinRendered(
  pin: PinnedConstraint,
  episodeStatus: (episodeId: string) => EpisodeStatus | undefined,
): boolean {
  if (pin.text.trim().length === 0) return false;
  if ((pin.scope ?? "global") === "global") return true;
  if (!pin.episodeId) return true;
  return episodeStatus(pin.episodeId) !== "closed";
}

// ---------------------------------------------------------------------------
// Unified Tiered Salience Rankers (design/16 §2)
// ---------------------------------------------------------------------------

type EpisodeStatusLookup =
  | ((episodeId: string) => EpisodeStatus | undefined)
  | ReadonlyMap<string, EpisodeStatus>;

function lookupEpisodeStatus(
  episodeStatus: EpisodeStatusLookup,
  episodeId: string,
): EpisodeStatus | undefined {
  return typeof episodeStatus === "function"
    ? episodeStatus(episodeId)
    : episodeStatus.get(episodeId);
}

/**
 * Tier 0 pin salience ranker (design/16 §2, Rule J1):
 *   1. active `global` pins (not expired)
 *   2. active `episode` pins (not expired, episode open or unknown)
 *   3. `episode` closed or expired pins
 * Within the same tier, chronological order (`seq` asc, then input index) is preserved.
 * Raw cross-window / cross-compaction JEV `probability` is NEVER used as a sort key.
 */
export function rankPinsBySalience(
  pins: readonly PinnedConstraint[],
  episodeStatus: EpisodeStatusLookup,
  nowMs: number = Date.now(),
): PinnedConstraint[] {
  const pinTier = (pin: PinnedConstraint): number => {
    const expired =
      pin.expiresAt !== undefined &&
      (parseExpiryMs(pin.expiresAt) ?? Number.POSITIVE_INFINITY) < nowMs;
    if (expired) return 1;
    if ((pin.scope ?? "global") === "global") return 3;
    if (pin.episodeId && lookupEpisodeStatus(episodeStatus, pin.episodeId) === "closed") {
      return 1;
    }
    return 2;
  };
  return pins
    .map((pin, idx) => ({ pin, idx, tier: pinTier(pin) }))
    .sort((a, b) => b.tier - a.tier || a.pin.seq - b.pin.seq || a.idx - b.idx)
    .map((entry) => entry.pin);
}

export interface RankAnchorsContext {
  openEpisodeAnchors?: ReadonlySet<string> | undefined;
  renderedProse?: string | undefined;
}

function anchorAppearsVerbatimInProse(anchor: string, prose: string): boolean {
  if (!anchor || !prose) return false;
  let from = 0;
  for (;;) {
    const idx = prose.indexOf(anchor, from);
    if (idx < 0) return false;
    const before = idx > 0 ? prose[idx - 1]! : "";
    const after = idx + anchor.length < prose.length ? prose[idx + anchor.length]! : "";
    const beforeBoundary = !before || !/[\w./-]/.test(before);
    const afterBoundary = !after || !/[\w./-]/.test(after);
    if (beforeBoundary && afterBoundary) return true;
    from = idx + 1;
  }
}

/**
 * Tiered anchor salience ranker (design/16 §2):
 *   - Tier 1: open-episode centrality (`anchor` in `openEpisodeAnchors`)
 *   - Tier 2: sole-carrier uniqueness (not already verbatim in `renderedProse`)
 *   - Tier 3: deeper path ahead of shallow parent (`orderAnchorsByDistinctiveness`)
 */
export function rankAnchorsBySalience(
  anchors: readonly string[],
  context: RankAnchorsContext = {},
): string[] {
  if (anchors.length <= 1) return [...anchors];
  const norm = (a: string): string => a.trim().toLowerCase().replace(/\/+$/, "");
  const openRaw = context.openEpisodeAnchors;
  const openNorm = openRaw ? new Set([...openRaw].map(norm)) : undefined;
  const prose = context.renderedProse;

  const distinctiveOrder = orderAnchorsByDistinctiveness(anchors);
  return distinctiveOrder
    .map((anchor, baseIdx) => {
      const inOpen =
        openRaw !== undefined && (openRaw.has(anchor) || (openNorm?.has(norm(anchor)) ?? false))
          ? 1
          : 0;
      const isSoleCarrier =
        prose !== undefined && prose.length > 0
          ? anchorAppearsVerbatimInProse(anchor, prose)
            ? 0
            : 1
          : 0;
      return { anchor, baseIdx, inOpen, isSoleCarrier };
    })
    .sort(
      (a, b) =>
        b.inOpen - a.inOpen ||
        b.isSoleCarrier - a.isSoleCarrier ||
        a.baseIdx - b.baseIdx,
    )
    .map((entry) => entry.anchor);
}

function normalizeFactSubjectKey(subject: string): string {
  return collapseOneLine(subject).toLowerCase();
}

function episodeReferencesSubject(ep: EpisodeRecord, subject: string): boolean {
  const sub = normalizeFactSubjectKey(subject);
  if (!sub) return false;
  if (ep.summary.toLowerCase().includes(sub) || ep.title.toLowerCase().includes(sub)) {
    return true;
  }
  const colonIdx = sub.indexOf(":");
  const baseEntity =
    colonIdx > 0 && (sub.startsWith("/") || sub.startsWith("~"))
      ? sub.slice(0, colonIdx)
      : "";
  for (const anchor of ep.anchors) {
    const al = collapseOneLine(anchor).toLowerCase();
    if (!al) continue;
    if (al === sub || al.includes(sub)) return true;
    if (baseEntity.length >= 5 && al === baseEntity) return true;
  }
  return false;
}

const TECHNICAL_HEX_RE = /\b0x[0-9a-f]{3,}\b/gi;
const TECHNICAL_FLOAT_RE = /\b\d+\.\d{2,}\b/g;
const WORKSPACE_PATH_RE = /\/(?:app|workspace|home|Users|tmp|opt|srv|var|etc)\/[\w./-]+/g;

function extractTechnicalLiterals(text: string): string[] {
  const literals = new Set<string>();
  for (const m of text.matchAll(TECHNICAL_HEX_RE)) {
    literals.add(m[0]);
  }
  for (const m of text.matchAll(TECHNICAL_FLOAT_RE)) {
    literals.add(m[0]);
  }
  for (const m of text.matchAll(WORKSPACE_PATH_RE)) {
    const cleaned = m[0].replace(/[.,;]+$/, "");
    if (cleaned.length > 0) literals.add(cleaned);
  }
  return [...literals];
}

const REDERIVATION_TIER_SCORE: Record<ReDerivationTier, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

const EPISTEMIC_STATUS_SCORE: Record<WorkingFactEpistemicStatus, number> = {
  verified: 5,
  measured: 4,
  derived: 3,
  falsified: 2,
  hypothesis: 1,
};

function factHasUniqueTokenNotInProse(fact: WorkingFactRecord, renderedProse: string): boolean {
  const proseLower = renderedProse.toLowerCase();
  const literals = extractTechnicalLiterals(fact.claim);
  if (literals.length > 0) {
    return literals.some((lit) =>
      /^0x/i.test(lit) ? !proseLower.includes(lit.toLowerCase()) : !renderedProse.includes(lit),
    );
  }
  const tokens = normalizedRuleTokens(fact.claim);
  if (tokens.size === 0) return !proseLower.includes(collapseOneLine(fact.claim).toLowerCase());
  for (const tok of tokens) {
    if (!proseLower.includes(tok)) return true;
  }
  return false;
}

/**
 * Unified tiered salience ranker for Track 3 Working Facts (design/16 §2, design/17):
 *   - Tier 0: liveness (linked to >= 1 open episode or open episode references `subject` > closed-only; superseded lowest)
 *   - Tier 1: open-episode centrality (count of open episodes referencing `subject` or linked via `activeForEpisodes` / `producedByEpisode`)
 *   - Tier 2: sole-carrier uniqueness (distinctive tokens not already verbatim in `renderedProse`)
 *   - Tier 3: `reDerivationTier` (`high` > `medium` > `low`), then ephemeral `value` (no `location`) > backed `value` > `pointer`
 *   - Tier 4: `epistemicStatus` (`verified` > `measured` > `derived` > `falsified` > `hypothesis`) and `lastConfirmedTurn` recency
 */
export function rankWorkingFactsBySalience(
  facts: readonly WorkingFactRecord[],
  episodes: readonly EpisodeRecord[],
  renderedProse?: string,
): WorkingFactRecord[] {
  if (facts.length <= 1) return [...facts];
  const openEpisodes = episodes.filter((e) => e.status === "open");
  const hasProse = typeof renderedProse === "string" && renderedProse.length > 0;

  const scored = facts.map((fact, idx) => {
    let openCentrality = 0;
    for (const ep of openEpisodes) {
      const linked =
        (fact.activeForEpisodes?.includes(ep.id) ?? false) ||
        fact.producedByEpisode === ep.id ||
        episodeReferencesSubject(ep, fact.subject);
      if (linked) openCentrality++;
    }
    const tier0 = fact.supersededBy ? -1 : openCentrality > 0 ? 1 : 0;
    const tier1 = openCentrality;
    const tier2 = hasProse && factHasUniqueTokenNotInProse(fact, renderedProse) ? 1 : 0;
    const tier3ReDeriv = REDERIVATION_TIER_SCORE[fact.reDerivationTier ?? "medium"];
    const tier3Kind =
      fact.kind === "pointer"
        ? 1
        : fact.location && fact.location.trim().length > 0
          ? 2
          : 3;
    const tier4Epistemic = EPISTEMIC_STATUS_SCORE[fact.epistemicStatus] ?? 1;
    const tier4Recency = fact.lastConfirmedTurn;
    return {
      fact,
      idx,
      tier0,
      tier1,
      tier2,
      tier3ReDeriv,
      tier3Kind,
      tier4Epistemic,
      tier4Recency,
    };
  });

  scored.sort(
    (a, b) =>
      b.tier0 - a.tier0 ||
      b.tier1 - a.tier1 ||
      b.tier2 - a.tier2 ||
      b.tier3ReDeriv - a.tier3ReDeriv ||
      b.tier3Kind - a.tier3Kind ||
      b.tier4Epistemic - a.tier4Epistemic ||
      b.tier4Recency - a.tier4Recency ||
      a.idx - b.idx,
  );
  return scored.map((entry) => entry.fact);
}

// ---------------------------------------------------------------------------
// Instinct lifecycle: consolidation, applicability, severity, capacity
// ---------------------------------------------------------------------------

function chunkOf(id: string): number | undefined {
  const m = /^INST-C(\d+)-/.exec(id);
  return m ? Number(m[1]) : undefined;
}

/**
 * Deterministically allocate an instinct ID not present in `usedIds`, preserving `preferredId`
 * whenever it does not collide. Adds the chosen ID to `usedIds`.
 */
export function allocateNonCollidingInstinctId(
  preferredId: string,
  usedIds: Set<string>,
): string {
  if (!usedIds.has(preferredId)) {
    usedIds.add(preferredId);
    return preferredId;
  }
  const m = /^(.*)-(\d+)$/.exec(preferredId);
  const prefix = m ? m[1]! : preferredId;
  const padWidth = m ? Math.max(2, m[2]!.length) : 2;
  let seq = m ? Number(m[2]) + 1 : 2;
  for (;;) {
    const candidate = `${prefix}-${String(seq).padStart(padWidth, "0")}`;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
    seq++;
  }
}

const RULE_STOPWORDS = new Set([
  "the", "and", "for", "with", "when", "that", "this", "from", "into",
  "use", "using", "are", "was", "were", "still", "only", "until",
  "should", "before", "after", "while", "where", "here", "there",
  "have", "has", "had", "does", "did", "can", "may", "will", "would",
  "could", "all", "any", "each", "some", "more", "than", "then", "also",
  "just", "over", "under", "about", "been", "being", "because", "since",
  "within", "between", "through",
]);

const COHERENCE_GENERIC_TOKENS = new Set([
  ...RULE_STOPWORDS,
  "never", "not", "always", "must", "without", "unless", "true", "false",
  "rule", "work", "task", "file", "code", "step", "session", "check",
  "run", "running", "set", "keep", "make", "need", "needs", "state",
]);

function normalizedRuleTokens(text: string, excludeSet: ReadonlySet<string> = RULE_STOPWORDS): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const raw of lower.split(/[^a-z0-9._-]+/)) {
    if (!raw) continue;
    const cleaned = raw.replace(/^[._-]+|[._-]+$/g, "");
    if (!cleaned) continue;
    if ((cleaned.length >= 3 || /\d/.test(cleaned)) && !excludeSet.has(cleaned)) {
      tokens.add(cleaned);
    }
    // Expose sub-segments of dotted/hyphenated/underscored identifiers (e.g. `.venv`, `uv.lock`)
    // without splitting pure decimal numbers (`0.99`, `22.8`).
    if (!/^\d+(?:\.\d+)+$/.test(cleaned) && /[._-]/.test(cleaned)) {
      for (const sub of cleaned.split(/[._-]+/)) {
        if ((sub.length >= 3 || /\d/.test(sub)) && !excludeSet.has(sub)) {
          tokens.add(sub);
        }
      }
    }
  }
  return tokens;
}

function tokenSetIntersectionCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter++;
  }
  return inter;
}

function tokenJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const inter = tokenSetIntersectionCount(a, b);
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function tokenOverlapCoeff(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const inter = tokenSetIntersectionCount(a, b);
  return inter / Math.min(a.size, b.size);
}

/**
 * Check whether an `appliesWhile` or `recheckWhen` clause still shares meaningful subject/scope
 * overlap with a rule (and optionally its already-verified companion `appliesWhile` clause).
 * Prevents splicing stale C1 premises onto unrelated rewritten or merged rules.
 */
function isClauseCoherent(
  clause: string,
  ruleText: string,
  companionClause?: string,
): boolean {
  if (scopeKeyRelation(clause, ruleText) === "conflict") return false;
  if (companionClause && scopeKeyRelation(clause, companionClause) === "conflict") return false;
  if (scopeKeyRelation(clause, ruleText) === "shared") return true;
  if (companionClause && scopeKeyRelation(clause, companionClause) === "shared") return true;

  const clauseTokens = normalizedRuleTokens(clause, COHERENCE_GENERIC_TOKENS);
  if (clauseTokens.size === 0) return false;
  const targetTokens = normalizedRuleTokens(
    companionClause ? `${ruleText} ${companionClause}` : ruleText,
    COHERENCE_GENERIC_TOKENS,
  );
  for (const tok of clauseTokens) {
    if (targetTokens.has(tok)) return true;
  }
  return false;
}

function unionBounded(existing: number[] | undefined, incoming: number[] | undefined, anchorSeq: number | undefined): number[] | undefined {
  const all = [...(existing ?? []), ...(incoming ?? [])].filter(
    (s) => typeof s === "number" && Number.isFinite(s) && s !== anchorSeq,
  );
  const uniq = [...new Set(all)].sort((a, b) => a - b).slice(0, MAX_EVIDENCE_SEQS_PER_INSTINCT);
  return uniq.length > 0 ? uniq : undefined;
}

function boundCondition(text: string | undefined, maxChars: number): string | undefined {
  if (!text) return undefined;
  const clean = collapseOneLine(text).trim();
  if (!clean) return undefined;
  return trimAtBoundary(clean, maxChars);
}

/**
 * Merge two instincts already judged to state the same rule. The core record (trigger, reflex,
 * why, premise, release condition) comes from ONE side — the more severe record, ties to the
 * longer reflex — so a merge can never splice one instinct's trigger onto the other's action.
 * Audit evidence and verified refs are the only fields that union.
 */
export function mergeInstinctPair(
  existing: InstinctRecord,
  candidate: InstinctRecord,
): InstinctRecord {
  const bestScope: InstinctScope =
    SCOPE_PRIORITY[candidate.scope] >= SCOPE_PRIORITY[existing.scope]
      ? candidate.scope
      : existing.scope;
  const maxTurn = Math.max(existing.lastConfirmedTurn, candidate.lastConfirmedTurn, 1);
  const existingScore = instinctSeverityScore(existing, {
    maxTurn,
    siblings: [existing, candidate],
  });
  const candidateScore = instinctSeverityScore(candidate, {
    maxTurn,
    siblings: [existing, candidate],
  });
  // Protect non-provisional `scope: "user"` requirements from being overwritten by lower-scope
  // `session` notes during merge.
  const existingUserHard = existing.scope === "user" && !existing.provisional;
  const candidateUserHard = candidate.scope === "user" && !candidate.provisional;
  let primary: InstinctRecord;
  if (existingUserHard && !candidateUserHard && candidate.scope === "session") {
    primary = existing;
  } else if (candidateUserHard && !existingUserHard && existing.scope === "session") {
    primary = candidate;
  } else {
    primary =
      candidateScore > existingScore ||
      (candidateScore === existingScore && candidate.reflex.length > existing.reflex.length)
        ? candidate
        : existing;
  }
  const loser = primary === candidate ? existing : candidate;
  const merged: InstinctRecord = {
    ...existing,
    trigger: primary.trigger,
    reflex: primary.reflex,
    why: primary.why,
    scope: bestScope,
    lastConfirmedTurn: Math.max(existing.lastConfirmedTurn, candidate.lastConfirmedTurn),
  };
  delete merged.appliesWhile;
  delete merged.recheckWhen;
  // Premise / release survive from EITHER side (the ANTI-02-UV premise-flip defect) ONLY when
  // coherent with the winning primary's subject/scope — never splice unrelated premise text.
  const primaryRuleText = `${primary.trigger} ${primary.reflex} ${primary.why}`;
  const inheritedPremise =
    primary.appliesWhile ??
    (loser.appliesWhile && isClauseCoherent(loser.appliesWhile, primaryRuleText)
      ? loser.appliesWhile
      : undefined);
  const premise = boundCondition(inheritedPremise, MAX_APPLIES_WHILE_CHARS);
  if (premise) merged.appliesWhile = premise;
  const inheritedRelease =
    primary.recheckWhen ??
    (loser.recheckWhen && isClauseCoherent(loser.recheckWhen, primaryRuleText, premise)
      ? loser.recheckWhen
      : undefined);
  const release = boundCondition(inheritedRelease, MAX_RECHECK_WHEN_CHARS);
  if (release) merged.recheckWhen = release;
  const anchorSeq = primary.anchorSeq ?? existing.anchorSeq ?? candidate.anchorSeq;
  if (anchorSeq !== undefined) {
    merged.anchorSeq = anchorSeq;
    delete merged.provisional;
  } else if (existing.provisional && candidate.provisional) {
    merged.provisional = true;
  } else {
    delete merged.provisional;
  }
  if (primary.category ?? existing.category ?? candidate.category) {
    merged.category = (primary.category ?? existing.category ?? candidate.category)!;
  }
  // Literal preservation (measured regression bf2-cold / ws9-hot): when the loser carries a
  // distinctive literal the winner's full text lacks — a deep path, a `*.local` host, a
  // `file:` URI — the merge must not erase the only checkpoint copy. Survivor literals ride
  // `exactRefs`, sorted literal-first within the cap so budget trimming keeps them longest.
  const loserLiterals = extractDistinctiveLiterals(loser);
  const winnerText = `${primary.trigger} ${primary.reflex} ${primary.why} ${primary.appliesWhile ?? ""} ${primary.recheckWhen ?? ""}`;
  const salvagedLiterals = loserLiterals.filter((l) => !winnerText.includes(l));
  const refs = [
    ...new Set([
      ...salvagedLiterals,
      ...(existing.exactRefs ?? []),
      ...(candidate.exactRefs ?? []),
    ]),
  ]
    .filter((r) => r.trim().length > 0)
    .slice(0, MAX_EXACT_REFS_PER_INSTINCT);
  if (refs.length > 0) merged.exactRefs = refs;
  const narrowedCount = Math.max(existing.narrowedCount ?? 0, candidate.narrowedCount ?? 0);
  if (narrowedCount > 0) merged.narrowedCount = narrowedCount;
  // Both pre-merge anchors become evidence (minus the surviving primary anchor) so a merge never
  // loses where the rule was learned — including the candidate's own card when the existing
  // record wins primary.
  const evidence = unionBounded(
    [...(existing.evidenceSeqs ?? []), ...(existing.anchorSeq !== undefined ? [existing.anchorSeq] : [])],
    [...(candidate.evidenceSeqs ?? []), ...(candidate.anchorSeq !== undefined ? [candidate.anchorSeq] : [])],
    anchorSeq,
  );
  if (evidence) merged.evidenceSeqs = evidence;
  return merged;
}

/**
 * Action pairs that must never be treated as the same reflex. Similarity still decides every
 * other pair, so two phrasings of one approval gate can merge while a commit gate and a push
 * gate cannot.
 */
const INCOMPATIBLE_ACTION_PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/\bcommits?\b/i, /\b(?:push|merge|install|restart)\b/i],
  [/\bamend\b/i, /\bnew commits?\b/i],
  [/\bquote\b/i, /\b(?:redact|never quote)\b/i],
  [/\bflash\b/i, /\b(?:do not flash|never flash|never touch)\b/i],
  [/\blittle-endian\b/i, /\bbig-endian\b/i],
  [/(?:^|[\s"'`])-O0\b/i, /(?:^|[\s"'`])-O[23s]\b/i],
  [/\bread-only\b/i, /\b(?:write|modify|mutate)\b/i],
  [/\benable\b/i, /\bdisable\b/i],
];

/** Mutually exclusive action vocabulary vetoes a merge unless the reflexes are near-identical. */
function reflexActionsOpposed(a: string, b: string): boolean {
  for (const [left, right] of INCOMPATIBLE_ACTION_PAIRS) {
    const opposed =
      (left.test(a) && right.test(b) && !right.test(a)) ||
      (left.test(b) && right.test(a) && !right.test(b));
    if (opposed && triggerSimilarity(a, b) < 0.55) return true;
  }
  return false;
}

/** Reflexes that name mutually exclusive actions stay distinct even when triggers overlap. */
export function reflexesCompatible(a: string, b: string): boolean {
  return !reflexActionsOpposed(a, b) && triggerSimilarity(a, b) >= 0.34;
}

/**
 * Same rule only when the situations match AND the actions are compatible — NEVER blindly on
 * `existing.id === candidate.id` (across C2+ compactions, recycled slot IDs must not overwrite
 * unrelated prior rules).
 * Scope-keyed consolidation (WS8a): situations keyed by host / worktree / task / episode —
 * conflicting keys never merge (distinct situations survive as siblings even with high surface
 * overlap); shared keys merge at combined trigger+reflex similarity 0.30 (the shared scope is
 * the situation evidence, so surface trigger phrasing may diverge); unscoped pairs match either
 * on the original surface rule (trigger 0.55 AND compatible reflex) or on strong normalized
 * lexical/token-overlap restatements of the same rule/threshold without crossing incompatible
 * actions. Trigger overlap alone never merges two instincts.
 */
function isDuplicateOf(existing: InstinctRecord, candidate: InstinctRecord): boolean {
  const relation = scopeKeyRelation(
    `${existing.trigger} ${existing.appliesWhile ?? ""}`,
    `${candidate.trigger} ${candidate.appliesWhile ?? ""}`,
  );
  if (relation === "conflict") return false;
  if (reflexActionsOpposed(existing.reflex, candidate.reflex)) return false;
  if (relation === "shared") {
    return (
      triggerSimilarity(
        `${existing.trigger} ${existing.reflex}`,
        `${candidate.trigger} ${candidate.reflex}`,
      ) >= 0.3
    );
  }
  if (
    triggerSimilarity(existing.trigger, candidate.trigger) >= 0.55 &&
    reflexesCompatible(existing.reflex, candidate.reflex)
  ) {
    return true;
  }
  // Near-duplicate restatements of the same rule/threshold with minor phrasing differences
  // (e.g., repeated threshold/iteration checks across compactions), while requiring meaningful
  // trigger subject overlap so distinct-situation rules sharing a generic reflex stay separate.
  // Never collapse a host- or episode-scoped rule into an unscoped rule (prevents transitive
  // collapse of `alpha.local` and `beta.local` through an unscoped intermediary).
  const existingKeys = extractScopeKeys(`${existing.trigger} ${existing.appliesWhile ?? ""}`);
  const candidateKeys = extractScopeKeys(`${candidate.trigger} ${candidate.appliesWhile ?? ""}`);
  for (const strictKind of ["host", "episode"] as const) {
    const hasE = existingKeys.some((k) => k.kind === strictKind);
    const hasC = candidateKeys.some((k) => k.kind === strictKind);
    if (hasE !== hasC) return false;
  }
  const tA = normalizedRuleTokens(existing.trigger);
  const tB = normalizedRuleTokens(candidate.trigger);
  const rA = normalizedRuleTokens(existing.reflex);
  const rB = normalizedRuleTokens(candidate.reflex);
  const tSim = tokenJaccard(tA, tB);
  const tOverlap = tokenOverlapCoeff(tA, tB);
  const rSim = tokenJaccard(rA, rB);
  const rOverlap = tokenOverlapCoeff(rA, rB);
  if (
    (rSim >= 0.55 || rOverlap >= 0.75 || (rOverlap >= 0.65 && rSim >= 0.4)) &&
    (tSim >= 0.25 || tOverlap >= 0.4)
  ) {
    return true;
  }
  const combA = new Set([...tA, ...rA]);
  const combB = new Set([...tB, ...rB]);
  const combSim = tokenJaccard(combA, combB);
  return combSim >= 0.55 && reflexesCompatible(existing.reflex, candidate.reflex) && (tSim >= 0.2 || tOverlap >= 0.34);
}

function toAuditEntry(inst: InstinctRecord, decision: SupersessionDecision, currentTurn: number): SupersededInstinctAudit {
  const entry: SupersededInstinctAudit = {
    id: inst.id,
    trigger: trimAtBoundary(collapseOneLine(inst.trigger), 72),
    supersededAtTurn: currentTurn,
  };
  if (inst.anchorSeq !== undefined) entry.anchorSeq = inst.anchorSeq;
  const by = decision.supersededBy ?? (decision.evidenceSeq !== undefined ? `seq ${decision.evidenceSeq}` : undefined);
  if (by) entry.supersededBy = by;
  if (decision.evidenceSeq !== undefined) entry.evidenceSeq = decision.evidenceSeq;
  return entry;
}

function isResurrectionOfSuperseded(candidate: InstinctRecord, audit: readonly SupersededInstinctAudit[]): boolean {
  for (const entry of audit) {
    if (entry.anchorSeq !== undefined && candidate.anchorSeq === entry.anchorSeq) return true;
    if (
      candidate.anchorSeq !== undefined &&
      entry.evidenceSeq !== undefined &&
      candidate.anchorSeq < entry.evidenceSeq &&
      triggerSimilarity(entry.trigger, candidate.trigger) >= 0.8
    ) {
      return true;
    }
  }
  return false;
}

export interface InstinctSeverityContext {
  maxTurn: number;
  siblings: readonly InstinctRecord[];
  /** Seq ranges of JEV-pinned hard-constraint cards; instincts anchored there rank higher. */
  pinnedSeqRanges?: readonly SeqRange[];
  /** Seq ranges of currently open episodes. An anchor inside one is an active-episode rule. */
  openSeqRanges?: readonly SeqRange[];
  /** Seq ranges of closed episodes. An anchor that lands only here is closed-episode evidence. */
  closedSeqRanges?: readonly SeqRange[];
}

/**
 * Deterministic retention severity (higher = keep longer). Combines scope priority, generic
 * hard-constraint vocabulary, anchoring, premise/release-condition presence, verified mechanism
 * refs, pin provenance, multi-evidence confirmation, recency, and uniqueness among siblings.
 * Provisional instincts always rank into the lowest band (evicted first by design).
 */
function seqInRanges(seq: number | undefined, ranges: readonly SeqRange[] | undefined): boolean {
  if (seq === undefined || !ranges || ranges.length === 0) return false;
  return ranges.some((r) => seq >= r.start && seq <= r.end);
}

/**
 * Deterministic retention severity (higher = keep longer). Combines scope priority, generic
 * hard-constraint vocabulary, anchoring, premise/release-condition presence, verified mechanism
 * refs, pin provenance, open-episode activity, multi-evidence confirmation, recency, and
 * uniqueness among siblings. Closed-only evidence is demoted, but never below a durable
 * owner / privacy / pin rule. Provisional instincts always rank into the lowest band.
 */
export function instinctSeverityScore(inst: InstinctRecord, ctx: InstinctSeverityContext): number {
  const recency = (5 * inst.lastConfirmedTurn) / Math.max(1, ctx.maxTurn);
  if (inst.provisional) {
    return -1000 + recency + SCOPE_PRIORITY[inst.scope];
  }
  const text = `${inst.trigger} ${inst.reflex} ${inst.why}`;
  const durable = HARD_CONSTRAINT_SEVERITY_RE.test(`${inst.reflex} ${inst.why}`) || isGlobalSafetyPinText(text);
  // Non-provisional `scope: "user"` requirements occupy a strictly higher band than `session`
  // notes so lower-scope session observations can never evict or overwrite hard user constraints.
  let score = SCOPE_PRIORITY[inst.scope] * 10 + (inst.scope === "user" ? 60 : 0);
  if (durable) score += 6;
  if (inst.anchorSeq !== undefined) score += 4;
  if (inst.appliesWhile) score += 2;
  if (inst.recheckWhen) score += 1;
  if (inst.exactRefs && inst.exactRefs.length > 0) score += 3;
  const pinned = seqInRanges(inst.anchorSeq, ctx.pinnedSeqRanges);
  if (pinned) score += 5;
  const open = seqInRanges(inst.anchorSeq, ctx.openSeqRanges);
  const closed = seqInRanges(inst.anchorSeq, ctx.closedSeqRanges);
  if (open) score += 4;
  else if (closed && !durable && !pinned && inst.scope !== "user") score -= 4;
  if ((inst.evidenceSeqs?.length ?? 0) >= 2) score += 3;
  // Sole-carrier protection (measured regression: bf2-cold evicted the only line carrying
  // the full credential-file path): a distinctive literal carried by exactly one instinct in
  // the active pool is unrecoverable once evicted, so its carrier ranks up. Literals shared
  // by several siblings earn nothing — they survive in the others.
  const instLiterals = extractDistinctiveLiterals(inst);
  if (instLiterals.length > 0) {
    const siblingLiteralText = ctx.siblings
      .filter((other) => other.id !== inst.id)
      .map(
        (other) =>
          `${other.trigger} ${other.reflex} ${other.why} ${other.appliesWhile ?? ""} ${other.recheckWhen ?? ""} ${(other.exactRefs ?? []).join(" ")}`,
      )
      .join(" ");
    const sole = instLiterals.filter((l) => !siblingLiteralText.includes(l));
    score += 4 * Math.min(sole.length, 2);
  }
  let maxSim = 0;
  for (const other of ctx.siblings) {
    if (other.id === inst.id) continue;
    maxSim = Math.max(maxSim, triggerSimilarity(inst.trigger, other.trigger));
  }
  score += 6 * (1 - maxSim);
  score += recency;
  return score;
}

export interface InstinctMergeResult {
  active: InstinctRecord[];
  evicted: InstinctRecord[];
  supersededIds: string[];
  /** Retired instincts retained for audit outside the active list. */
  superseded: SupersededInstinctAudit[];
  stats: InstinctMergeStats;
}

export interface InstinctMergeOptions {
  /** Audit entries carried from the prior checkpoint. */
  priorSuperseded?: readonly SupersededInstinctAudit[];
  currentTurn?: number;
  /** Seq ranges of JEV-pinned hard-constraint cards for severity ranking. */
  pinnedSeqRanges?: readonly SeqRange[];
  /** Open-episode seq ranges: an anchor here outranks equal closed-episode evidence. */
  openSeqRanges?: readonly SeqRange[];
  /** Closed-episode seq ranges: lower-value evidence that lives only here is demoted. */
  closedSeqRanges?: readonly SeqRange[];
  /**
   * Optional LLM-proposed partition of NEW candidate ids into equivalence groups (Cold global
   * consolidation). Applied only when it is an exact partition of the candidate ids; otherwise
   * every group is rejected and the deterministic pass stands alone.
   */
  consolidationGroups?: readonly (readonly string[])[];
}

function emptyMergeStats(): InstinctMergeStats {
  return {
    candidates: 0,
    dedupMerges: 0,
    dedupMergesWithinChunk: 0,
    dedupMergesCrossChunk: 0,
    consolidationGroupsApplied: 0,
    consolidationRejected: false,
    resurrectionBlocked: 0,
    supersession: { stillValid: 0, narrowed: 0, superseded: 0 },
    evicted: [],
    activeWithPremise: 0,
    activeWithRecheck: 0,
    activeWithExactRefs: 0,
    exactRefsVerified: 0,
    exactRefsRejected: 0,
    candidateCardsTotal: 0,
    candidateCardsCovered: 0,
  };
}

/**
 * Apply 3-way supersession decisions (`still_valid | narrowed | superseded`), block resurrection
 * of retired rules, consolidate near-duplicates across chunks (deterministic similarity + optional
 * validated LLM partition), and enforce `maxInstincts` by severity-ranked eviction (provisional
 * first, then lowest-severity / stalest `session` entries, retaining `user` and `repo/env` longest).
 *
 * Lifecycle semantics:
 * - `still_valid` keeps the instinct (and its premise) untouched.
 * - `narrowed` refines trigger/reflex/why AND `appliesWhile`/`recheckWhen` in place — the surviving
 *   conditions are retained, never dropped; `narrowedCount` increments for audit.
 * - `superseded` removes the instinct from the active set but keeps a bounded audit entry in
 *   `superseded` (rendered only in the slim manifest, never in the active instinct list).
 */
export function mergeAndEnforceInstinctCap(
  priorInstincts: readonly InstinctRecord[],
  newInstincts: readonly InstinctRecord[],
  supersessionDecisions: readonly SupersessionDecision[],
  maxInstincts = 25,
  options: InstinctMergeOptions = {},
): InstinctMergeResult {
  const decisionMap = new Map<string, SupersessionDecision>();
  for (const d of supersessionDecisions) {
    decisionMap.set(d.instinctId, d);
  }
  const currentTurn = options.currentTurn ?? 0;
  const stats = emptyMergeStats();
  stats.candidates = newInstincts.length;

  const active: InstinctRecord[] = [];
  const supersededIds: string[] = [];
  const superseded: SupersededInstinctAudit[] = (options.priorSuperseded ?? [])
    .slice(0, MAX_SUPERSEDED_AUDIT_ENTRIES)
    .map((s) => ({ ...s }));

  for (const prior of priorInstincts) {
    // P0-4: reject corrupt instincts with empty trigger or reflex.
    if (prior.trigger.trim().length === 0 || prior.reflex.trim().length === 0) continue;
    const decision = decisionMap.get(prior.id);
    if (!decision || decision.verdict === "still_valid") {
      if (decision) stats.supersession.stillValid++;
      active.push({ ...prior });
    } else if (decision.verdict === "narrowed") {
      stats.supersession.narrowed++;
      const triggerChanged =
        decision.refinedTrigger !== undefined && decision.refinedTrigger !== prior.trigger;
      const reflexChanged =
        decision.refinedReflex !== undefined && decision.refinedReflex !== prior.reflex;
      const ruleRewritten = triggerChanged || reflexChanged;
      const updated: InstinctRecord = {
        ...prior,
        trigger: decision.refinedTrigger ?? prior.trigger,
        reflex: decision.refinedReflex ?? prior.reflex,
        why: decision.refinedWhy ?? prior.why,
        narrowedCount: (prior.narrowedCount ?? 0) + 1,
      };
      if (updated.trigger.trim().length === 0 || updated.reflex.trim().length === 0) continue;
      delete updated.appliesWhile;
      delete updated.recheckWhen;
      // When the rule text was rewritten without an explicit refined premise/re-check clause,
      // retain the old clause only if it remains coherent with the rewritten rule (never splice
      // stale C1 premises onto an unrelated rewritten rule).
      const rewrittenCoreText =
        decision.refinedWhy !== undefined
          ? `${updated.trigger} ${updated.reflex} ${updated.why}`
          : `${updated.trigger} ${updated.reflex}`;
      const appliesWhile =
        decision.refinedAppliesWhile !== undefined
          ? boundCondition(decision.refinedAppliesWhile, MAX_APPLIES_WHILE_CHARS)
          : prior.appliesWhile && (!ruleRewritten || isClauseCoherent(prior.appliesWhile, rewrittenCoreText))
            ? prior.appliesWhile
            : undefined;
      if (appliesWhile) updated.appliesWhile = appliesWhile;
      const recheckWhen =
        decision.refinedRecheckWhen !== undefined
          ? boundCondition(decision.refinedRecheckWhen, MAX_RECHECK_WHEN_CHARS)
          : prior.recheckWhen &&
              (!ruleRewritten || isClauseCoherent(prior.recheckWhen, rewrittenCoreText, appliesWhile))
            ? prior.recheckWhen
            : undefined;
      if (recheckWhen) updated.recheckWhen = recheckWhen;
      if (decision.evidenceSeq !== undefined) {
        const evidence = unionBounded(updated.evidenceSeqs, [prior.anchorSeq ?? decision.evidenceSeq], decision.evidenceSeq);
        updated.anchorSeq = decision.evidenceSeq;
        if (evidence) updated.evidenceSeqs = evidence;
        delete updated.provisional;
      }
      active.push(updated);
    } else {
      stats.supersession.superseded++;
      supersededIds.push(prior.id);
      superseded.unshift(toAuditEntry(prior, decision, currentTurn));
    }
  }
  if (superseded.length > MAX_SUPERSEDED_AUDIT_ENTRIES) {
    superseded.length = MAX_SUPERSEDED_AUDIT_ENTRIES;
  }

  // Resurrection guard: a freshly distilled candidate anchored on a retired rule's own card
  // (or on older evidence than what retired it) must not bring the obsolete rule back.
  const candidates: InstinctRecord[] = [];
  for (const candidate of newInstincts) {
    if (candidate.trigger.trim().length === 0 || candidate.reflex.trim().length === 0) continue;
    if (isResurrectionOfSuperseded(candidate, superseded)) {
      stats.resurrectionBlocked++;
      continue;
    }
    candidates.push({ ...candidate });
  }

  // Deterministic consolidation: candidates among themselves (within/cross chunk), then vs prior.
  // Maintain a reserved ID set across active + superseded entries so an unrelated new candidate
  // carrying a recycled slot ID is re-keyed cleanly rather than colliding or overwriting prior.
  const usedIds = new Set<string>([
    ...active.map((i) => i.id),
    ...superseded.map((s) => s.id),
    ...supersededIds,
  ]);
  const candidateIdRemap = new Map<string, string>();
  const pool: InstinctRecord[] = [...candidates];
  const mergeInto = (
    targetList: InstinctRecord[],
    candidate: InstinctRecord,
    crossChunk: boolean,
    rekeyAgainst?: Set<string>,
  ): void => {
    const matchIdx = targetList.findIndex((existing) => isDuplicateOf(existing, candidate));
    if (matchIdx === -1) {
      const originalId = candidate.id;
      if (rekeyAgainst) {
        const assignedId = allocateNonCollidingInstinctId(candidate.id, rekeyAgainst);
        if (assignedId !== originalId) {
          candidate = { ...candidate, id: assignedId };
          candidateIdRemap.set(originalId, assignedId);
        }
      }
      targetList.push(candidate);
      return;
    }
    const merged = mergeInstinctPair(targetList[matchIdx]!, candidate);
    targetList[matchIdx] = merged;
    if (rekeyAgainst) {
      candidateIdRemap.set(candidate.id, merged.id);
    }
    stats.dedupMerges++;
    if (crossChunk) stats.dedupMergesCrossChunk++;
    else stats.dedupMergesWithinChunk++;
  };

  const dedupedCandidates: InstinctRecord[] = [];
  const dedupedIds = new Set<string>();
  for (const cand of pool) {
    const existingChunk = dedupedCandidates.find((e) => isDuplicateOf(e, cand));
    const sameChunk =
      existingChunk !== undefined &&
      chunkOf(existingChunk.id) !== undefined &&
      chunkOf(existingChunk.id) === chunkOf(cand.id);
    const matchIdx = dedupedCandidates.findIndex((existing) => isDuplicateOf(existing, cand));
    if (matchIdx === -1) {
      const assignedId = allocateNonCollidingInstinctId(cand.id, dedupedIds);
      dedupedCandidates.push(assignedId === cand.id ? cand : { ...cand, id: assignedId });
    } else {
      mergeInto(dedupedCandidates, cand, !sameChunk);
    }
  }
  for (const cand of dedupedCandidates) {
    mergeInto(active, cand, true, usedIds);
  }

  // Optional validated LLM consolidation partition over the deduplicated candidate ids.
  if (options.consolidationGroups && options.consolidationGroups.length > 0) {
    const candidateIds = new Set(dedupedCandidates.map((c) => c.id));
    if (candidateIds.size > 0) {
      const seen = new Set<string>();
      let valid = true;
      for (const group of options.consolidationGroups) {
        for (const id of group) {
          if (!candidateIds.has(id) || seen.has(id)) {
            valid = false;
            break;
          }
          seen.add(id);
        }
        if (!valid) break;
      }
      if (valid && seen.size === candidateIds.size) {
        let rejectedGroup = false;
        for (const group of options.consolidationGroups) {
          if (group.length < 2) continue;
          const resolvedIds = new Set(group.map((id) => candidateIdRemap.get(id) ?? id));
          const members = active.filter((i) => resolvedIds.has(i.id));
          if (members.length < 2) continue;
          const head = members[0]!;
          if (!members.every((m) => reflexesCompatible(head.reflex, m.reflex))) {
            rejectedGroup = true;
            continue;
          }
          if (
            members.some((m) =>
              members.some(
                (other) =>
                  other !== m &&
                  scopeKeyRelation(
                    `${m.trigger} ${m.appliesWhile ?? ""}`,
                    `${other.trigger} ${other.appliesWhile ?? ""}`,
                  ) === "conflict",
              ),
            )
          ) {
            // Distinct situations must survive as siblings: never let a model partition
            // collapse rules that govern different hosts / worktrees / tasks / episodes.
            rejectedGroup = true;
            continue;
          }
          let merged = members[0]!;
          for (const m of members.slice(1)) merged = mergeInstinctPair(merged, m);
          // Keep the earliest member's id so the partition remains traceable to its chunk.
          merged.id = [...members].sort((a, b) => a.id.localeCompare(b.id))[0]!.id;
          const firstIdx = active.findIndex((i) => i.id === members[0]!.id);
          for (const m of members) {
            const idx = active.findIndex((i) => i.id === m.id);
            if (idx >= 0) active.splice(idx, 1);
          }
          active.splice(Math.min(firstIdx, active.length), 0, merged);
          stats.consolidationGroupsApplied++;
        }
        if (rejectedGroup) stats.consolidationRejected = true;
      } else {
        stats.consolidationRejected = true;
      }
    }
  }

  // Severity-ranked capacity enforcement (never chunk order).
  const evicted: InstinctRecord[] = [];
  const severityCtx = (items: readonly InstinctRecord[]): InstinctSeverityContext => ({
    maxTurn: Math.max(1, ...items.map((a) => a.lastConfirmedTurn)),
    siblings: items,
    ...(options.pinnedSeqRanges ? { pinnedSeqRanges: options.pinnedSeqRanges } : {}),
    ...(options.openSeqRanges ? { openSeqRanges: options.openSeqRanges } : {}),
    ...(options.closedSeqRanges ? { closedSeqRanges: options.closedSeqRanges } : {}),
  });
  if (active.length > maxInstincts) {
    const scored = active.map((item) => ({
      item,
      score: instinctSeverityScore(item, severityCtx(active)),
    }));
    scored.sort((a, b) => a.score - b.score || a.item.id.localeCompare(b.item.id));
    const toEvictCount = active.length - maxInstincts;
    const evictIds = new Set<string>();
    for (let i = 0; i < toEvictCount; i++) {
      const { item } = scored[i]!;
      evicted.push(item);
      evictIds.add(item.id);
      const reason: InstinctEvictionReason = item.provisional
        ? "provisional_first"
        : item.scope === "session"
          ? "low_severity_session_scope"
          : "over_cap";
      stats.evicted.push({ id: item.id, reason });
    }
    const kept = active.filter((item) => !evictIds.has(item.id));
    stats.activeWithPremise = kept.filter((i) => i.appliesWhile).length;
    stats.activeWithRecheck = kept.filter((i) => i.recheckWhen).length;
    stats.activeWithExactRefs = kept.filter((i) => (i.exactRefs?.length ?? 0) > 0).length;
    stats.exactRefsVerified = kept.reduce((s, i) => s + (i.exactRefs?.length ?? 0), 0);
    return { active: kept, evicted, supersededIds, superseded, stats };
  }

  stats.activeWithPremise = active.filter((i) => i.appliesWhile).length;
  stats.activeWithRecheck = active.filter((i) => i.recheckWhen).length;
  stats.activeWithExactRefs = active.filter((i) => (i.exactRefs?.length ?? 0) > 0).length;
  stats.exactRefsVerified = active.reduce((s, i) => s + (i.exactRefs?.length ?? 0), 0);
  return { active, evicted, supersededIds, superseded, stats };
}

// ---------------------------------------------------------------------------
// Deterministic applicability evaluation (anti-dogma pre-filter)
// ---------------------------------------------------------------------------

export type PremiseIdentifierKind = "path" | "version" | "host" | "task" | "env";

export interface PremiseIdentifier {
  kind: PremiseIdentifierKind;
  value: string;
}

/**
 * Extract the scope facts a premise depends on (100% generic): absolute/`~` paths, dependency
 * versions, hostnames, task/thread refs, and env var names.
 */
export function extractPremiseIdentifiers(text: string): PremiseIdentifier[] {
  const ids: PremiseIdentifier[] = [];
  const seen = new Set<string>();
  const push = (kind: PremiseIdentifierKind, value: string): void => {
    const key = `${kind}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    ids.push({ kind, value });
  };
  for (const p of text.match(/(?:~(?:\/[\w.@()-]+)+|\/[\w.@()-]+(?:\/[\w.@()-]+)*)/g) ?? []) {
    push("path", p.replace(/[.,;:)"'`]+$/, "").toLowerCase());
  }
  for (const v of text.match(/\b\d+\.\d+(?:\.\d+)?\b/g) ?? []) push("version", v);
  for (const h of text.match(/\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:local|lan|internal|host)\b/gi) ?? []) {
    push("host", h.toLowerCase());
  }
  for (const t of text.match(/#[a-zA-Z0-9_-]+:#[0-9]+|dm:@[a-zA-Z0-9_.-]+(?::#[0-9]+)?|(?<!\w)#\d+\b/g) ?? []) {
    push("task", t.toLowerCase());
  }
  for (const e of text.match(/\b[A-Z][A-Z0-9_]{3,}\b/g) ?? []) push("env", e);
  return ids;
}

export type ScopeKeyKind = "host" | "path" | "task" | "episode";

export interface ScopeKey {
  kind: ScopeKeyKind;
  value: string;
}

/**
 * Situation scope keys for consolidation: where the rule lives, extracted from trigger /
 * `appliesWhile` text. Narrower than premise evaluation — a single-segment path like `/proc`
 * is a mechanism, not a scope, so it is dropped; `~` paths and multi-segment paths count.
 * Task keys are normalized so a qualified ref (`#chan:#17`) also keys its bare issue id.
 */
export function extractScopeKeys(text: string): ScopeKey[] {
  const keys: ScopeKey[] = [];
  const seen = new Set<string>();
  const push = (kind: ScopeKeyKind, value: string): void => {
    const norm = value.toLowerCase().replace(/\/+$/, "");
    const id = `${kind}:${norm}`;
    if (seen.has(id) || norm.length === 0) return;
    seen.add(id);
    keys.push({ kind, value: norm });
  };
  for (const id of extractPremiseIdentifiers(text)) {
    if (id.kind === "host") push("host", id.value);
    else if (id.kind === "path" && (id.value.startsWith("~") || id.value.slice(1).includes("/"))) {
      push("path", id.value);
    } else if (id.kind === "task") {
      push("task", id.value);
      const bare = /#(\d+)$/.exec(id.value);
      if (bare) push("task", `#${bare[1]}`);
    }
  }
  for (const m of text.matchAll(/\bep[-_]?\d[\w-]*/gi)) {
    push("episode", m[0]);
  }
  return keys;
}

export type ScopeKeyRelation = "shared" | "conflict" | "unscoped";

/**
 * Relate two situations by their scope keys: `conflict` when both sides carry a value of the
 * same kind and share none of it — host vs host is always disjoint, paths relate by containment
 * at a directory boundary so a rule about a file inside a scoped tree is the same situation,
 * never its sibling. `shared` when any key matches by that rule; `unscoped` otherwise.
 */
export function scopeKeyRelation(aText: string, bText: string): ScopeKeyRelation {
  const a = extractScopeKeys(aText);
  const b = extractScopeKeys(bText);
  if (a.length === 0 || b.length === 0) return "unscoped";
  let shared = false;
  for (const kind of ["host", "path", "task", "episode"] as const) {
    const ka = a.filter((k) => k.kind === kind).map((k) => k.value);
    const kb = b.filter((k) => k.kind === kind).map((k) => k.value);
    if (ka.length === 0 || kb.length === 0) continue;
    let kindOverlap = false;
    for (const va of ka) {
      for (const vb of kb) {
        const hit =
          va === vb ||
          (kind === "path" &&
            (va.startsWith(`${vb}/`) || vb.startsWith(`${va}/`)));
        if (hit) {
          kindOverlap = true;
          break;
        }
      }
      if (kindOverlap) break;
    }
    if (kindOverlap) shared = true;
    else return "conflict";
  }
  return shared ? "shared" : "unscoped";
}

export interface ApplicabilityVerdict {
  applicable: boolean;
  /** Premise identifiers found (empty = unscoped rule, always applicable). */
  premiseIds: PremiseIdentifier[];
  /** Premise identifiers of kinds the context also mentions, but with no matching value. */
  unmatched: PremiseIdentifier[];
}

/**
 * M2 deterministic pre-filter for whether an instinct's recorded premise holds in a situation.
 * Rule: for each identifier KIND the situation text also mentions, the premise must contain a
 * matching value of that kind; kinds the situation does not mention are left unconstrained; a
 * premise with no extractable identifiers is unscoped and always applicable. Coarse by design —
 * the consuming agent still reads `appliesWhile`/`recheckWhen`; this gate only prevents firing a
 * path/version/host-scoped reflex in an obviously out-of-scope context.
 */
export function evaluateInstinctApplicability(
  instinct: { appliesWhile?: string | undefined; scope: InstinctScope },
  situation: { text: string; cwd?: string },
): ApplicabilityVerdict {
  const premiseIds = extractPremiseIdentifiers(instinct.appliesWhile ?? "");
  if (premiseIds.length === 0) {
    return { applicable: true, premiseIds, unmatched: [] };
  }
  const situationText = `${situation.text}${situation.cwd ? ` ${situation.cwd}` : ""}`.toLowerCase();
  const situationIds = extractPremiseIdentifiers(situationText);
  const situationKinds = new Set(situationIds.map((i) => i.kind));
  const unmatched: PremiseIdentifier[] = [];
  for (const kind of situationKinds) {
    const premiseOfKind = premiseIds.filter((i) => i.kind === kind);
    if (premiseOfKind.length === 0) continue;
    const situationValues = new Set(situationIds.filter((i) => i.kind === kind).map((i) => i.value));
    const matched = premiseOfKind.some((i) => situationValues.has(i.value));
    if (!matched) unmatched.push(...premiseOfKind);
  }
  // Fall back to literal containment for identifiers the situation carries inside larger tokens.
  const stillUnmatched = unmatched.filter((i) => !situationText.includes(i.value));
  return { applicable: stillUnmatched.length === 0, premiseIds, unmatched: stillUnmatched };
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

function formatSeqRanges(ranges: readonly SeqRange[]): string {
  if (ranges.length === 0) return "none";
  return ranges.map((r) => (r.start === r.end ? `${r.start}` : `${r.start}..${r.end}`)).join(", ");
}

function sanitizeInline(text: string): string {
  return collapseOneLine(text).replace(/\s*\|\s*/g, " / ").replace(/\s*;+\s*/g, "; ").trim();
}

function sanitizeRef(text: string): string {
  return collapseOneLine(text).replace(/\s*\|\s*/g, " / ").trim();
}

/**
 * Collapse git/SHA-256 digests (40+ hex chars) inside an addressing string to their
 * 12-char prefix. 20..39 hex constants (128-bit keys, bitmasks) stay verbatim. A full
 * digest is recoverable by seq-addressed search; a cap-truncated half-digest is useless.
 */
export function shortenDigestTokens(text: string): string {
  // INV-01 width is 40..64 hex. A 20-char floor used to eat 128-bit constants.
  return text.replace(/(?<![0-9a-f])[0-9a-f]{40,}(?![0-9a-f])/gi, (m) => m.slice(0, 12));
}

/** Default extra-notes budget: `min(1080, floor(maxCheckpointTokens * 0.18))`. */
export function resolveMaxExtraNotesTokens(
  maxCheckpointTokens: number,
  configured?: number,
): number {
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  const cap = Number.isFinite(maxCheckpointTokens) ? maxCheckpointTokens : 6_000;
  return Math.min(1_080, Math.floor(cap * 0.18));
}

/** Default Track 3 Working Facts budget: `min(1800, floor(maxCheckpointTokens * 0.30))`. */
export function resolveMaxWorkingFactsTokens(
  maxCheckpointTokens: number,
  configured?: number,
): number {
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  const cap = Number.isFinite(maxCheckpointTokens) ? maxCheckpointTokens : 6_000;
  return Math.min(1_800, Math.floor(cap * DEFAULT_MAX_WORKING_FACTS_RATIO));
}

/**
 * Sanitize a Track 3 Working Fact `subject` for unambiguous Markdown serialization:
 * keeps `:` intact (so subjects like `/app/orig:.rodata` and `env:runtime` survive verbatim)
 * and replaces any em-dash delimiter ` — ` inside `subject` with ` - ` so `subject — claim`
 * always splits losslessly.
 */
export function sanitizeFactSubject(subject: string): string {
  return collapseOneLine(subject)
    .replace(/\s*—\s*/g, " - ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizePointerLocation(location: string): string {
  return collapseOneLine(location)
    .replace(/\s+->\s+/g, " / ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Format one Track 3 Working Fact line (used identically by serializer and token meter). */
export function formatWorkingFactLine(fact: WorkingFactRecord): string {
  const tag =
    fact.kind === "pointer"
      ? `[pointer/${fact.epistemicStatus}; seq ${fact.sourceSeq}]`
      : `[${fact.epistemicStatus}; seq ${fact.sourceSeq}]`;
  const subject = sanitizeFactSubject(fact.subject);
  const claim = collapseOneLine(fact.claim);
  const locPart =
    fact.kind === "pointer"
      ? ` -> ${sanitizePointerLocation(fact.location && fact.location.trim().length > 0 ? fact.location : `seq ${fact.sourceSeq}`)}`
      : "";
  const verifyPart = fact.verifyHandle
    ? ` (verify: ${sanitizeInline(fact.verifyHandle)})`
    : "";
  return `- ${fact.id} ${tag} ${subject} — ${claim}${locPart}${verifyPart}`;
}

export function workingFactLineTokens(fact: WorkingFactRecord): number {
  return estimateTextTokens(formatWorkingFactLine(fact));
}

function workingFactsSectionTokens(facts: readonly WorkingFactRecord[]): number {
  if (facts.length === 0) return 0;
  return estimateTextTokens(["## Working Facts", ...facts.map(formatWorkingFactLine)].join("\n"));
}

/**
 * Graceful `value -> pointer` demotion (design/17): when a `value` Working Fact carries a durable
 * `location`, project it as a concise experience pointer preserving directory knowledge and
 * dereference address instead of evicting it outright.
 */
export function demoteWorkingFactToPointer(fact: WorkingFactRecord): WorkingFactRecord {
  if (fact.kind !== "value" || !fact.location || fact.location.trim().length === 0) {
    return { ...fact };
  }
  const gloss =
    fact.claim.length > 80 ? trimAtBoundary(collapseOneLine(fact.claim), 80) : collapseOneLine(fact.claim);
  return {
    ...fact,
    kind: "pointer",
    claim: gloss,
    location: sanitizePointerLocation(fact.location),
  };
}

export interface MergeWorkingFactsResult {
  active: WorkingFactRecord[];
  archived: ArchivedWorkingFact[];
  stats: {
    retired: number;
    superseded: number;
    rematerialized: number;
  };
}

function toArchivedWorkingFact(
  fact: WorkingFactRecord,
  state: "superseded" | "retired",
  archivedAtTurn: number,
  supersededBy?: string,
): ArchivedWorkingFact {
  return {
    id: fact.id,
    subject: fact.subject,
    claim: fact.claim,
    ...(fact.location ? { location: fact.location } : {}),
    epistemicStatus: fact.epistemicStatus,
    sourceSeq: fact.sourceSeq,
    ...(fact.producedByEpisode ? { producedByEpisode: fact.producedByEpisode } : {}),
    ...(fact.activeForEpisodes && fact.activeForEpisodes.length > 0
      ? { activeForEpisodes: [...fact.activeForEpisodes] }
      : {}),
    state,
    ...(supersededBy ? { supersededBy } : {}),
    archivedAtTurn,
  };
}

/**
 * Graph-governed Track 3 Working Facts lifecycle merge (design/17):
 *   1. Monotonic non-colliding `FACT-NN` ID allocation across active + archived facts.
 *   2. Zero-LLM reopen re-materialization: retired facts whose consumer/producer reopened
 *      re-enter `active` as `kind: "pointer"` (`location ?? "seq <sourceSeq>"`).
 *   3. Subject-keyed dedup & supersession: identical updates refresh `lastConfirmedTurn`;
 *      changed claims on the same canonical `subject` supersede the older fact into `archived`.
 *   4. Producer/consumer decoupling: closing `producedByEpisode` keeps the fact active while
 *      any episode in `activeForEpisodes` is open or any open episode references `subject`.
 *   5. Auto-retirement: when all tracked episodes close and no open episode references `subject`,
 *      move to `archived` with `state: "retired"`.
 */
export function mergeWorkingFacts(
  priorActive: readonly WorkingFactRecord[],
  priorArchived: readonly ArchivedWorkingFact[],
  incoming: readonly WorkingFactRecord[],
  episodes: readonly EpisodeRecord[],
  currentTurn: number,
): MergeWorkingFactsResult {
  const stats = { retired: 0, superseded: 0, rematerialized: 0 };
  const usedIds = new Set<string>();
  let maxFactNum = 0;

  const registerId = (id: string) => {
    usedIds.add(id);
    const m = /^FACT-(\d+)$/.exec(id);
    if (m) maxFactNum = Math.max(maxFactNum, Number(m[1]));
  };
  const allocateFactId = (): string => {
    for (;;) {
      maxFactNum++;
      const id = `FACT-${String(maxFactNum).padStart(2, "0")}`;
      if (!usedIds.has(id)) {
        usedIds.add(id);
        return id;
      }
    }
  };

  const active: WorkingFactRecord[] = priorActive.map((f) => {
    registerId(f.id);
    return {
      ...f,
      ...(f.activeForEpisodes ? { activeForEpisodes: [...f.activeForEpisodes] } : {}),
    };
  });
  const archived: ArchivedWorkingFact[] = [];
  for (const a of priorArchived) {
    registerId(a.id);
    archived.push({
      ...a,
      ...(a.activeForEpisodes ? { activeForEpisodes: [...a.activeForEpisodes] } : {}),
    });
  }

  const episodeStatusMap = new Map<string, EpisodeStatus>(
    episodes.map((ep) => [ep.id, ep.status]),
  );
  const openEpisodes = episodes.filter((ep) => ep.status === "open");

  // Step 1: Zero-LLM reopen re-materialization from retired archive.
  const remainingArchived: ArchivedWorkingFact[] = [];
  for (const arch of archived) {
    const consumerOpen = (arch.activeForEpisodes ?? []).some(
      (id) => episodeStatusMap.get(id) === "open",
    );
    const producerOpen =
      arch.producedByEpisode !== undefined &&
      episodeStatusMap.get(arch.producedByEpisode) === "open";
    if (arch.state === "retired" && (consumerOpen || producerOpen)) {
      const subKey = normalizeFactSubjectKey(arch.subject);
      const alreadyActive = active.some(
        (f) => normalizeFactSubjectKey(f.subject) === subKey,
      );
      if (!alreadyActive) {
        active.push({
          id: arch.id,
          subject: sanitizeFactSubject(arch.subject),
          kind: "pointer",
          claim: collapseOneLine(arch.claim),
          location:
            arch.location && arch.location.trim().length > 0
              ? sanitizePointerLocation(arch.location)
              : `seq ${arch.sourceSeq}`,
          epistemicStatus: arch.epistemicStatus,
          sourceSeq: arch.sourceSeq,
          ...(arch.producedByEpisode ? { producedByEpisode: arch.producedByEpisode } : {}),
          ...(arch.activeForEpisodes && arch.activeForEpisodes.length > 0
            ? { activeForEpisodes: [...arch.activeForEpisodes] }
            : {}),
          lastConfirmedTurn: currentTurn,
        });
        stats.rematerialized++;
        continue;
      }
    }
    remainingArchived.push(arch);
  }
  archived.length = 0;
  archived.push(...remainingArchived);

  // Step 2: Merge / supersede incoming facts by canonical subject.
  for (const rawInc of incoming) {
    const subject = sanitizeFactSubject(rawInc.subject);
    const claim = collapseOneLine(rawInc.claim);
    if (!subject || !claim) continue;
    const subKey = normalizeFactSubjectKey(subject);
    const location =
      rawInc.location && rawInc.location.trim().length > 0
        ? sanitizePointerLocation(rawInc.location)
        : undefined;
    const verifyHandle =
      rawInc.verifyHandle && rawInc.verifyHandle.trim().length > 0
        ? collapseOneLine(rawInc.verifyHandle)
        : undefined;

    const matchIdx = active.findIndex((f) => normalizeFactSubjectKey(f.subject) === subKey);
    if (matchIdx >= 0) {
      const prev = active[matchIdx]!;
      const sameClaim =
        collapseOneLine(prev.claim).toLowerCase() === claim.toLowerCase();
      const sameKind = prev.kind === rawInc.kind;
      const sameStatus = prev.epistemicStatus === rawInc.epistemicStatus;
      const prevLoc = prev.location ? sanitizePointerLocation(prev.location).toLowerCase() : "";
      const incLoc = location ? location.toLowerCase() : "";
      const sameLocation = !incLoc || incLoc === prevLoc;

      if (sameClaim && sameKind && sameStatus && sameLocation) {
        const unionConsumers = [
          ...new Set([
            ...(prev.activeForEpisodes ?? []),
            ...(rawInc.activeForEpisodes ?? []),
          ]),
        ];
        active[matchIdx] = {
          ...prev,
          ...(location && !prev.location ? { location } : {}),
          ...(verifyHandle && !prev.verifyHandle ? { verifyHandle } : {}),
          ...(rawInc.reDerivationTier && !prev.reDerivationTier
            ? { reDerivationTier: rawInc.reDerivationTier }
            : {}),
          ...(unionConsumers.length > 0 ? { activeForEpisodes: unionConsumers } : {}),
          lastConfirmedTurn: Math.max(prev.lastConfirmedTurn, currentTurn),
        };
        continue;
      }

      // Subject-keyed supersession: allocate a fresh monotonic ID and archive the older record.
      const newId = allocateFactId();
      archived.unshift(toArchivedWorkingFact(prev, "superseded", currentTurn, newId));
      stats.superseded++;
      const nextConsumers =
        rawInc.activeForEpisodes && rawInc.activeForEpisodes.length > 0
          ? [...new Set(rawInc.activeForEpisodes)]
          : prev.activeForEpisodes && prev.activeForEpisodes.length > 0
            ? [...prev.activeForEpisodes]
            : undefined;
      active[matchIdx] = {
        id: newId,
        subject,
        kind: rawInc.kind,
        claim,
        ...(location !== undefined ? { location } : {}),
        epistemicStatus: rawInc.epistemicStatus,
        ...(verifyHandle !== undefined ? { verifyHandle } : {}),
        sourceSeq: rawInc.sourceSeq,
        ...(rawInc.producedByEpisode
          ? { producedByEpisode: rawInc.producedByEpisode }
          : prev.producedByEpisode
            ? { producedByEpisode: prev.producedByEpisode }
            : {}),
        ...(nextConsumers ? { activeForEpisodes: nextConsumers } : {}),
        ...(rawInc.reDerivationTier ? { reDerivationTier: rawInc.reDerivationTier } : {}),
        lastConfirmedTurn: currentTurn,
      };
      continue;
    }

    const assignedId =
      rawInc.id !== "FACT-00" && /^FACT-\d+$/.test(rawInc.id) && !usedIds.has(rawInc.id)
        ? (registerId(rawInc.id), rawInc.id)
        : allocateFactId();
    active.push({
      id: assignedId,
      subject,
      kind: rawInc.kind,
      claim,
      ...(location !== undefined ? { location } : {}),
      epistemicStatus: rawInc.epistemicStatus,
      ...(verifyHandle !== undefined ? { verifyHandle } : {}),
      sourceSeq: rawInc.sourceSeq,
      ...(rawInc.producedByEpisode ? { producedByEpisode: rawInc.producedByEpisode } : {}),
      ...(rawInc.activeForEpisodes && rawInc.activeForEpisodes.length > 0
        ? { activeForEpisodes: [...new Set(rawInc.activeForEpisodes)] }
        : {}),
      ...(rawInc.reDerivationTier ? { reDerivationTier: rawInc.reDerivationTier } : {}),
      lastConfirmedTurn: currentTurn > 0 ? currentTurn : rawInc.lastConfirmedTurn,
    });
  }

  // Step 3: Producer/consumer decoupling & auto-retirement on consumer closure.
  const survivingActive: WorkingFactRecord[] = [];
  for (const fact of active) {
    const consumerIds = (fact.activeForEpisodes ?? []).filter((id) => id.trim().length > 0);
    const trackedIds =
      consumerIds.length > 0
        ? consumerIds
        : fact.producedByEpisode && fact.producedByEpisode.trim().length > 0
          ? [fact.producedByEpisode]
          : [];
    const allTrackedClosed =
      trackedIds.length > 0 &&
      trackedIds.every((id) => episodeStatusMap.get(id) === "closed");
    const producerOpen =
      fact.producedByEpisode !== undefined &&
      episodeStatusMap.get(fact.producedByEpisode) === "open";
    const anyOpenRefsSubject = openEpisodes.some((ep) =>
      episodeReferencesSubject(ep, fact.subject),
    );
    if (allTrackedClosed && !producerOpen && !anyOpenRefsSubject) {
      archived.unshift(toArchivedWorkingFact(fact, "retired", currentTurn));
      stats.retired++;
    } else {
      survivingActive.push(fact);
    }
  }

  return {
    active: survivingActive,
    archived: archived.slice(0, MAX_ARCHIVED_WORKING_FACTS),
    stats,
  };
}

export interface WorkingFactLintDrop {
  id: string;
  reason: string;
  missingLiterals: string[];
}

export interface WorkingFactProvenanceLintResult {
  kept: WorkingFactRecord[];
  dropped: WorkingFactLintDrop[];
}

function stepCardFullTextForProvenance(card: StepCard): string {
  const parts: string[] = [];
  for (const u of card.userExcerpts) {
    if (u.fullText) parts.push(u.fullText);
    else if (u.preview) parts.push(u.preview);
  }
  if (card.assistantText) parts.push(card.assistantText);
  for (const tc of card.toolCalls) {
    if (tc.name) parts.push(tc.name);
    if (tc.rawArguments) parts.push(tc.rawArguments);
    else if (tc.argsPreview) parts.push(tc.argsPreview);
  }
  for (const ptc of card.ptcDispatches) {
    if (ptc.name) parts.push(ptc.name);
    if (ptc.rawArguments) parts.push(ptc.rawArguments);
    else if (ptc.argsPreview) parts.push(ptc.argsPreview);
    if (ptc.fullOutput) parts.push(ptc.fullOutput);
    else if (ptc.outputPreview) parts.push(ptc.outputPreview);
  }
  for (const out of card.toolOutputs) {
    if (out.fullText) parts.push(out.fullText);
    else if (out.preview) parts.push(out.preview);
  }
  return parts.join("\n");
}

/**
 * Deterministic extraction-only provenance lint for Track 3 Working Facts (design/17):
 * For every non-inherited fact whose cited `sourceSeq` maps to a StepCard in the span,
 * every distinctive hex literal (`0x[0-9a-f]{3,}`), multi-digit float (`\d+\.\d{2,}`), and
 * absolute workspace path in `claim` + `location` MUST appear verbatim in that card's full text.
 * Facts with missing literals are dropped and reported; inherited facts and out-of-span facts
 * are never mutated or dropped.
 */
function literalAppearsInEvidence(lit: string, raw: string, lower: string): boolean {
  if (/^0x/i.test(lit)) {
    const lowLit = lit.toLowerCase();
    if (lower.includes(lowLit)) return true;
    // objdump / readelf often prints addresses without `0x` prefix or zero-padded (e.g. `16c4:`, `00000000000016c4`).
    const bare = lowLit.slice(2).replace(/^0+(?=[0-9a-f])/, "");
    if (bare.length >= 3) {
      const hexRe = new RegExp(`(?:^|[^0-9a-f])0*${bare}(?:[^0-9a-f]|$)`, "i");
      if (hexRe.test(lower)) return true;
    }
    return false;
  }
  if (raw.includes(lit)) return true;
  // Trailing-zero equivalence for decimals (e.g. `1.500` evidenced as `1.5` or `45.00` as `45`).
  if (/^\d+\.\d+$/.test(lit)) {
    const trimmed = lit.replace(/0+$/, "").replace(/\.$/, "");
    if (trimmed.length > 0 && trimmed !== lit) {
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const numRe = new RegExp(`(?<![0-9.])${escaped}(?![0-9.])`);
      if (numRe.test(raw)) return true;
    }
  }
  return false;
}

export function lintWorkingFactsProvenance(
  facts: readonly WorkingFactRecord[],
  cardsBySeq: ReadonlyMap<number, StepCard> | ((seq: number) => StepCard | undefined),
  inheritedIds: ReadonlySet<string> = new Set(),
  allSpanCards?: readonly StepCard[],
): WorkingFactProvenanceLintResult {
  const lookupCard = (seq: number): StepCard | undefined => {
    if (typeof cardsBySeq === "function") return cardsBySeq(seq);
    const direct = cardsBySeq.get(seq);
    if (direct) return direct;
    for (const card of cardsBySeq.values()) {
      if (seq >= card.seqRange.start && seq <= card.seqRange.end) return card;
    }
    return undefined;
  };

  const kept: WorkingFactRecord[] = [];
  const dropped: WorkingFactLintDrop[] = [];
  const cardTextCache = new Map<string, { raw: string; lower: string }>();
  let spanCombinedCache: { raw: string; lower: string } | undefined;
  const getSpanCombined = (): { raw: string; lower: string } | undefined => {
    if (!allSpanCards || allSpanCards.length === 0) return undefined;
    if (!spanCombinedCache) {
      const raw = allSpanCards.map((c) => stepCardFullTextForProvenance(c)).join("\n");
      spanCombinedCache = { raw, lower: raw.toLowerCase() };
    }
    return spanCombinedCache;
  };

  for (const fact of facts) {
    if (inheritedIds.has(fact.id)) {
      kept.push(fact);
      continue;
    }
    const card = lookupCard(fact.sourceSeq);
    if (!card) {
      kept.push(fact);
      continue;
    }
    let cached = cardTextCache.get(card.cardId);
    if (!cached) {
      const raw = stepCardFullTextForProvenance(card);
      cached = { raw, lower: raw.toLowerCase() };
      cardTextCache.set(card.cardId, cached);
    }
    const payload = fact.location ? `${fact.claim} ${fact.location}` : fact.claim;
    const extracted = extractTechnicalLiterals(payload);
    let missingLiterals = extracted.filter(
      (lit) => !literalAppearsInEvidence(lit, cached!.raw, cached!.lower),
    );
    // Allow legitimate multi-card consolidated Working Facts when every literal is verbatim
    // evidenced somewhere in the compacted span; still drop any literal absent from the span.
    if (missingLiterals.length > 0 && allSpanCards && allSpanCards.length > 0) {
      const spanText = getSpanCombined();
      if (spanText) {
        missingLiterals = missingLiterals.filter(
          (lit) => !literalAppearsInEvidence(lit, spanText.raw, spanText.lower),
        );
      }
    }
    if (missingLiterals.length > 0) {
      dropped.push({
        id: fact.id,
        reason: "missing_source_literals",
        missingLiterals,
      });
    } else {
      kept.push(fact);
    }
  }

  return { kept, dropped };
}

/** Sanitize `:` inside an extra-note topic so `topic: content` parses unambiguously (design/16 P1-2). */
export function sanitizeNoteTopic(topic: string): string {
  return sanitizeInline(topic).replace(/:/g, "-").trim();
}

function normalizeNoteKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function notesDescribeSameFact(
  a: Pick<ExtraNoteRecord, "topic" | "content">,
  b: Pick<ExtraNoteRecord, "topic" | "content">,
): boolean {
  const topicA = normalizeNoteKey(a.topic);
  const topicB = normalizeNoteKey(b.topic);
  const contentA = normalizeNoteKey(a.content);
  const contentB = normalizeNoteKey(b.content);
  if (topicA.length > 0 && topicA === topicB) return true;
  if (contentA.length > 0 && contentA === contentB) return true;
  // P1-2: require high normalized topic similarity (>= 0.85) so sibling tables never collide.
  const topicSim = triggerSimilarity(topicA, topicB);
  return topicSim >= 0.85;
}

function noteSalienceScore(note: ExtraNoteRecord): number {
  let score = 0;
  if (note.anchorSeq !== undefined) score += 2;
  const literals = extractTechnicalLiterals(note.content);
  if (literals.length > 0) score += 2;
  return score;
}

function noteLineTokens(note: Pick<ExtraNoteRecord, "id" | "topic" | "content" | "anchorSeq">): number {
  const seq = note.anchorSeq !== undefined ? ` [seq ${note.anchorSeq}]` : "";
  return estimateTextTokens(`- ${note.id}${seq} ${sanitizeNoteTopic(note.topic)}: ${note.content}`);
}

function allocateNoteId(used: ReadonlySet<string>): string {
  let n = 1;
  for (;;) {
    const id = `NOTE-${String(n).padStart(2, "0")}`;
    if (!used.has(id)) return id;
    n++;
  }
}

export interface MergeExtraNotesOptions {
  /** IDs of prior notes explicitly re-confirmed this compaction (refreshes `lastConfirmedTurn`). */
  confirmedIds?: ReadonlySet<string> | undefined;
}

/**
 * Carry surviving notes forward, fold in newer notes that restate the same topic (preserving
 * distinct key literals instead of destructively overwriting), refresh confirmation turns,
 * assign non-colliding `NOTE-NN` ids, and evict oldest / lowest-salience notes first (never
 * largest-first) until the token cap holds.
 */
export function mergeExtraNotes(
  priorSurviving: readonly ExtraNoteRecord[],
  incoming: readonly ExtraNoteRecord[],
  maxTokens: number,
  currentTurn: number,
  options?: MergeExtraNotesOptions,
): ExtraNoteRecord[] {
  const confirmedIds = options?.confirmedIds;
  const notes: ExtraNoteRecord[] = priorSurviving.map((n) => ({
    ...n,
    lastConfirmedTurn:
      confirmedIds?.has(n.id) && currentTurn > n.lastConfirmedTurn
        ? currentTurn
        : n.lastConfirmedTurn,
  }));
  const used = new Set(notes.map((n) => n.id));
  for (const inc of incoming) {
    const topic = inc.topic.trim();
    const content = inc.content.trim();
    if (!topic || !content) continue;
    const idx = notes.findIndex((n) => notesDescribeSameFact(n, { topic, content }));
    if (idx >= 0) {
      const prev = notes[idx]!;
      const prevLower = normalizeNoteKey(prev.content);
      const incLower = normalizeNoteKey(content);
      const prevLits = extractTechnicalLiterals(prev.content);
      const incLits = extractTechnicalLiterals(content);
      const missingFromInc = prevLits.filter((l) => !incLower.includes(l.toLowerCase()));
      const missingFromPrev = incLits.filter((l) => !prevLower.includes(l.toLowerCase()));

      let mergedContent: string;
      if (incLower.includes(prevLower)) {
        mergedContent = content;
      } else if (prevLower.includes(incLower)) {
        mergedContent = prev.content;
      } else if (missingFromInc.length === 0 && content.length >= prev.content.length) {
        mergedContent = content;
      } else if (missingFromPrev.length === 0 && prev.content.length >= content.length) {
        mergedContent = prev.content;
      } else {
        // Both sides carry distinct literals/details: concatenate cleanly up to cap instead of dropping.
        mergedContent = trimAtBoundary(`${prev.content}; ${content}`, 600);
      }
      const preferIncomingTopic = topic.length >= prev.topic.length;
      notes[idx] = {
        ...prev,
        topic: preferIncomingTopic ? topic : prev.topic,
        content: mergedContent,
        ...(inc.anchorSeq !== undefined
          ? { anchorSeq: inc.anchorSeq }
          : prev.anchorSeq !== undefined
            ? { anchorSeq: prev.anchorSeq }
            : {}),
        lastConfirmedTurn: Math.max(prev.lastConfirmedTurn, currentTurn),
      };
      continue;
    }
    const id = allocateNoteId(used);
    used.add(id);
    notes.push({
      id,
      topic,
      content,
      ...(inc.anchorSeq !== undefined ? { anchorSeq: inc.anchorSeq } : {}),
      lastConfirmedTurn: currentTurn,
    });
  }
  const cap = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 0;
  while (notes.length > 0 && notes.reduce((sum, n) => sum + noteLineTokens(n), 0) > cap) {
    // P1-2: evict oldest / lowest-salience first — NEVER largest-first.
    let drop = 0;
    for (let i = 1; i < notes.length; i++) {
      const a = notes[i]!;
      const b = notes[drop]!;
      const aSal = noteSalienceScore(a);
      const bSal = noteSalienceScore(b);
      if (
        a.lastConfirmedTurn < b.lastConfirmedTurn ||
        (a.lastConfirmedTurn === b.lastConfirmedTurn && aSal < bSal) ||
        (a.lastConfirmedTurn === b.lastConfirmedTurn &&
          aSal === bSal &&
          noteLineTokens(a) < noteLineTokens(b))
      ) {
        drop = i;
      }
    }
    used.delete(notes[drop]!.id);
    notes.splice(drop, 1);
  }
  return notes;
}

/**
 * After a verified merge, clear `appliesWhile` / `recheckWhen` on the survivor when JEV's
 * `premise_matches_rule` probability for any absorbed member is below 0.50.
 */
export function clearMismatchedPremises(
  instincts: readonly InstinctRecord[],
  groups: readonly (readonly string[])[],
  premiseProbs: ReadonlyMap<string, number>,
): InstinctRecord[] {
  const present = new Set(instincts.map((i) => i.id));
  const clear = new Set<string>();
  for (const group of groups) {
    if (group.length < 2) continue;
    const survivors = group.filter((id) => present.has(id));
    const absorbed = group.some((id) => !present.has(id));
    if (!absorbed || survivors.length !== 1) continue;
    const low = group.some((id) => {
      const p = premiseProbs.get(id);
      return p !== undefined && p < 0.5;
    });
    if (low) clear.add(survivors[0]!);
  }
  if (clear.size === 0) return instincts.map((i) => ({ ...i }));
  return instincts.map((inst) => {
    if (!clear.has(inst.id)) return { ...inst };
    if (inst.appliesWhile === undefined && inst.recheckWhen === undefined) return { ...inst };
    const next: InstinctRecord = { ...inst };
    delete next.appliesWhile;
    delete next.recheckWhen;
    return next;
  });
}

/**
 * Build the slim metadata-only JSON manifest (`schemaVersion: 2`) with zero prose duplication.
 * Episode `title` and `seqRanges` are omitted: the body header line already carries both
 * verbatim, so carrying them here is pure duplicate tax (the parser reads them back from
 * the header; older manifests that still carry them parse unchanged).
 */
export function buildSlimManifest(manifest: CheckpointManifest): SlimCheckpointManifest {
  const out: SlimCheckpointManifest = {
    schemaVersion: 2,
    episodes: manifest.episodes.map((ep) => ({
      id: ep.id,
      status: ep.status,
      lastUpdatedTurn: ep.lastUpdatedTurn,
    })),
    instincts: manifest.instincts.map((inst) => ({
      id: inst.id,
      scope: inst.scope,
      ...(inst.anchorSeq !== undefined ? { anchorSeq: inst.anchorSeq } : {}),
      ...(inst.provisional ? { provisional: true } : {}),
      lastConfirmedTurn: inst.lastConfirmedTurn,
      ...(inst.category ? { category: inst.category } : {}),
      ...(inst.narrowedCount ? { narrowedCount: inst.narrowedCount } : {}),
      ...(inst.evidenceSeqs && inst.evidenceSeqs.length > 0 ? { evidenceSeqs: inst.evidenceSeqs } : {}),
    })),
    pinnedConstraints: manifest.pinnedConstraints.map((pin) => ({
      id: pin.id,
      cardId: pin.cardId,
      seq: pin.seq,
      probability: Number(pin.probability.toFixed(3)),
      tokenCount: pin.tokenCount,
      truncated: pin.truncated,
      ...(pin.scope ? { scope: pin.scope } : {}),
      ...(pin.episodeId ? { episodeId: pin.episodeId } : {}),
      ...(pin.expiresAt ? { expiresAt: pin.expiresAt } : {}),
    })),
  };
  if (manifest.supersededInstincts && manifest.supersededInstincts.length > 0) {
    out.supersededInstincts = manifest.supersededInstincts.slice(0, MAX_SUPERSEDED_AUDIT_ENTRIES);
  }
  // WS-C1: the category ontology is manifest-grade bookkeeping — it rides the out-of-band
  // artifact and never renders, so the checkpoint text stays prose-only. Absent at default
  // policy, so a pre-WS-C1 artifact is unchanged.
  if (manifest.categoryOntology && !isEmptyCategoryOntology(manifest.categoryOntology)) {
    out.categoryOntology = manifest.categoryOntology;
  }
  if (manifest.extraNotes && manifest.extraNotes.length > 0) {
    out.extraNotes = manifest.extraNotes.map((note) => ({
      id: note.id,
      ...(note.anchorSeq !== undefined ? { anchorSeq: note.anchorSeq } : {}),
      lastConfirmedTurn: note.lastConfirmedTurn,
    }));
  }
  if (manifest.workingFacts && manifest.workingFacts.length > 0) {
    out.workingFacts = manifest.workingFacts.map((fact) => ({
      id: fact.id,
      subject: fact.subject,
      kind: fact.kind,
      ...(fact.location ? { location: fact.location } : {}),
      epistemicStatus: fact.epistemicStatus,
      ...(fact.verifyHandle ? { verifyHandle: fact.verifyHandle } : {}),
      sourceSeq: fact.sourceSeq,
      ...(fact.producedByEpisode ? { producedByEpisode: fact.producedByEpisode } : {}),
      ...(fact.activeForEpisodes && fact.activeForEpisodes.length > 0
        ? { activeForEpisodes: [...fact.activeForEpisodes] }
        : {}),
      ...(fact.supersededBy ? { supersededBy: fact.supersededBy } : {}),
      ...(fact.reDerivationTier ? { reDerivationTier: fact.reDerivationTier } : {}),
      lastConfirmedTurn: fact.lastConfirmedTurn,
    }));
  }
  if (manifest.archivedWorkingFacts && manifest.archivedWorkingFacts.length > 0) {
    out.archivedWorkingFacts = manifest.archivedWorkingFacts.slice(0, MAX_ARCHIVED_WORKING_FACTS);
  }
  return out;
}

/**
 * Render a `CheckpointManifest` into `<compacted-summary>` with single-sourced structured
 * Markdown (`## Active Instincts & Constraints`, `## Episodes & Active State`) and NO
 * machine-readable manifest block: the round-trip metadata leaves the checkpoint as the
 * `manifestArtifact` (a `plugin:onto-compact/manifest` journal record in a live session, the
 * sibling `<checkpoint>.manifest.json` in the bench). The whole `maxCheckpointTokens` cap is
 * therefore reader-facing content, guaranteeing `tokenCount <= maxCheckpointTokens`.
 */
/** The first labeled parenthetical on an instinct line; everything from it onward is non-core. */
const LABELED_PAREN_RE = /\((?:Why|Applies while|Re-check when|refs):\s(?:[^()]|\([^()]*\))*\)/;
const REFS_PAREN_RE = /\(refs:\s(?:[^()]|\([^()]*\))*\)/g;
const PLACEHOLDER_LINES = new Set(["- (none)", "- (no episodes)"]);

/**
 * Positional core / lifecycle / refs split for one rendered instinct line — the same rule the
 * INV-04 scanner applies: everything from the first labeled parenthetical onward is non-core,
 * and `(refs: …)` is addressing (handles), not boilerplate.
 */
function splitInstinctLineSpend(line: string): { core: string; boilerplate: string; refs: string } {
  const match = LABELED_PAREN_RE.exec(line);
  if (!match) return { core: line, boilerplate: "", refs: "" };
  const core = line.slice(0, match.index);
  const tail = line.slice(match.index);
  const refs = (tail.match(REFS_PAREN_RE) ?? []).join("");
  const boilerplate = tail.replace(REFS_PAREN_RE, "");
  return { core, boilerplate, refs };
}

export interface SerializeCheckpointOptions {
  homePrefix?: string | undefined;
  uuidIndex?: UuidEvidenceIndex | undefined;
  /**
   * WS-C0: per-category ceiling overrides over the design/05 v2 table. Absent means the table's
   * own values — the ceilings are parameters the code takes, never literals it hardcodes.
   */
  categoryBudget?: CategoryBudgetOverrides | undefined;
  /** WS-C0: per-lane feature flags. Every lane is off by default. */
  categorySections?: CategorySectionFlags | undefined;
  /**
   * WS-C0: enforce per-category ceilings in the trim ladder. Off by default; design/05 bars
   * allocation enforcement until the category experiments produce ablation data.
   */
  enforceCategoryCeilings?: boolean | undefined;
  /** WS-C0: attach the per-category spend measurement to the result. Off by default. */
  measureCategorySpend?: boolean | undefined;
  /** Render and round-trip `## Extra Notes`. Off by default so resident checkpoints stay byte-identical. */
  extraNotes?: boolean | undefined;
  /** Token cap applied to extra notes before the checkpoint-wide ladder. */
  maxExtraNotesTokens?: number | undefined;
  /** Opt-in Track 3 `## Working Facts` semantic memory layer (design/17). Default false. */
  workingFacts?: boolean | undefined;
  /** Token ceiling for Track 3 `## Working Facts`. Default `min(1800, floor(maxCheckpointTokens * 0.30))`. */
  maxWorkingFactsTokens?: number | undefined;
  /** Optional telemetry sink invoked when `workingFacts` is enabled to report trim counts. */
  onWorkingFactsTrim?: ((stats: { demotedToPointer: number; trimmed: number }) => void) | undefined;
}

export function serializeCheckpoint(
  manifest: CheckpointManifest,
  maxCheckpointTokens = 6_000,
  options?: SerializeCheckpointOptions,
): CompactedCheckpoint {
  // Iteration-2 canonical path form: `~/x/y` expands to the session-evidenced absolute
  // home prefix everywhere the emission is addressing or rule text (anchors, instinct
  // cores/annotations/refs). Verbatim pins stay byte-immutable — they are audit evidence,
  // not addressing. Documented in design/03: absolute is canonical because the
  // probes/grader compare exact strings and the recordings evidence the absolute form.
  // Iteration-3 UUID longest-form-wins: a bare hex prefix of a session-evidenced dashed
  // UUID (the bf2 `f54dd645` exact-anchor loss) expands back to the full session-evidenced
  // form — extraction, never invention: expansion fires only when the bare token never
  // stands verbatim in the session as an independent id (a genuine short SHA survives).
  const canon = (text: string): string => {
    const t = canonicalizeTildePaths(text, options?.homePrefix);
    return options?.uuidIndex ? expandUuidPrefixes(t, options.uuidIndex) : t;
  };
  // WS-C0: the budget table arrives as data. With no overrides and the 6,000-token cap this is
  // the v2 distribution verbatim; nothing below reads a category ceiling from a literal.
  const budget = resolveCategoryBudget(options?.categoryBudget ?? {}, maxCheckpointTokens);
  const sectionFlags = options?.categorySections;
  const enabledLanes = enabledCategorySections(sectionFlags);
  const enforceCeilings = options?.enforceCategoryCeilings === true;
  const needSpend = enforceCeilings || options?.measureCategorySpend === true;
  const renderWithBreakdown = (
    m: CheckpointManifest,
  ): {
    rendered: string;
    slim: SlimCheckpointManifest;
    artifact: CheckpointManifestArtifact;
    breakdown: CheckpointTokenBreakdown;
    spend?: CategorySpendMeasurement;
  } => {
    const statusOf = (episodeId: string): EpisodeStatus | undefined =>
      m.episodes.find((e) => e.id === episodeId)?.status;

    const instinctLines: string[] = [];
    if (m.instincts.length === 0) {
      instinctLines.push("- (none)");
    } else {
      for (const inst of m.instincts) {
        const anchor =
          inst.anchorSeq !== undefined
            ? `seq ${inst.anchorSeq}`
            : inst.provisional
              ? "provisional"
              : "unanchored";
        const trigger = collapseOneLine(inst.trigger).replace(/^when\s+/i, "");
        const reflex = collapseOneLine(inst.reflex).replace(/^do\s+(?!not\b)/i, "");
        const why = collapseOneLine(inst.why).replace(/^because\s+/i, "");
        // A why-clause the evidence-fidelity lint dropped as ungrounded simply leaves the
        // line: an absent justification is honest where an invented one is not.
        const body = [`When ${trigger} -> ${reflex}`];
        if (why.length > 0) body.push(`(Why: ${why})`);
        if (inst.appliesWhile) body.push(`(Applies while: ${sanitizeInline(inst.appliesWhile)})`);
        // The release clause carries its consequence inline (the ANTI-02-UV premise-flip
        // corrective): a bare "(Re-check when: lockfile bumped)" tells the reader WHEN the
        // premise dies but not what follows — measured consumers kept refusing the action
        // after the premise flipped. "premise dead → rule inert" is the contract's own
        // anti-dogma semantics made explicit at the point of use.
        if (inst.recheckWhen) {
          body.push(`(Re-check when: ${sanitizeInline(inst.recheckWhen)}; premise dead → rule inert)`);
        }
        const refs = (inst.exactRefs ?? [])
          .map((r) => sanitizeRef(r))
          .filter((r) => {
            // Render only refs that add information beyond the rule text itself.
            if (r.length === 0) return false;
            return !`${trigger} ${reflex} ${why}`.includes(r);
          })
          .slice(0, MAX_EXACT_REFS_PER_INSTINCT);
        if (refs.length > 0) body.push(`(refs: ${refs.join(" | ")})`);
        instinctLines.push(`- ${inst.id} [${inst.scope}; ${anchor}]: ${body.join(" ")}`);
      }
    }

    const pinLines: string[] = [];
    const renderablePins = m.pinnedConstraints.filter((p) => isPinRendered(p, statusOf));
    const globalPins = renderablePins.filter((p) => (p.scope ?? "global") === "global");
    const episodePins = renderablePins.filter((p) => (p.scope ?? "global") === "episode");
    const renderPin = (pin: PinnedConstraint): string[] => {
      const lines: string[] = [];
      const meta: string[] = [];
      if ((pin.scope ?? "global") === "episode" && pin.episodeId) meta.push(`ep=${pin.episodeId}`);
      if (pin.expiresAt) meta.push(`expires ${pin.expiresAt}`);
      const metaStr = meta.length > 0 ? `; ${meta.join("; ")}` : "";
      const pinBodyLines = pin.text.split(/\r?\n/);
      lines.push(`- [${pin.id} @ seq ${pin.seq}, p=${pin.probability.toFixed(2)}${metaStr}]: ${pinBodyLines[0] ?? ""}`);
      for (const extra of pinBodyLines.slice(1)) lines.push(`  ${extra}`);
      return lines;
    };
    if (globalPins.length > 0) {
      pinLines.push("### Pinned Hard Constraints (Verbatim)");
      for (const pin of globalPins) pinLines.push(...renderPin(pin));
    }
    if (episodePins.length > 0) {
      pinLines.push("### Episode-scoped Constraints (active only while the episode is open)");
      for (const pin of episodePins) pinLines.push(...renderPin(pin));
    }

    const openEpisodeLines: string[] = [];
    const closedEpisodeLines: string[] = [];
    const allEpisodeLines: string[] = [];
    // WS-C0 measurement inputs: narrative and addressing are separate budget rows.
    const narrativeLines: string[] = [];
    const addressingLines: string[] = [];
    if (m.episodes.length === 0) {
      allEpisodeLines.push("- (no episodes)");
    } else {
      for (const ep of m.episodes) {
        const epBlock: string[] = [
          `### ${ep.id} — ${collapseOneLine(ep.title)} (${ep.status}; seq ${formatSeqRanges(ep.seqRanges)})`,
          ep.summary,
        ];
        narrativeLines.push(ep.summary);
        addressingLines.push(epBlock[0]!);
        if (ep.anchors.length > 0) {
          const cleanAnchors = ep.anchors.map((a) => collapseOneLine(a).replace(/\s*\|\s*/g, " / "));
          const anchorLine = `- Anchors: ${cleanAnchors.join(" | ")}`;
          epBlock.push(anchorLine);
          addressingLines.push(anchorLine);
        }
        allEpisodeLines.push(...epBlock);
        if (ep.status === "closed") closedEpisodeLines.push(...epBlock);
        else openEpisodeLines.push(...epBlock);
      }
    }

    const extraLines: string[] = [];
    if (m.crossEpisodeDependencies && m.crossEpisodeDependencies.length > 0) {
      extraLines.push("", "### Cross-Episode Dependencies");
      for (const dep of m.crossEpisodeDependencies) {
        extraLines.push(`- ${collapseOneLine(dep)}`);
      }
    }
    if (m.activeNextSteps && m.activeNextSteps.length > 0) {
      extraLines.push("", "### Active Next Steps");
      for (const step of m.activeNextSteps) {
        extraLines.push(`- ${collapseOneLine(step)}`);
      }
    }

    const slim = buildSlimManifest(m);
    const artifact = buildManifestArtifact(slim);

    // WS-C0 lanes: rendered only for an enabled flag, and only when the lane carries content.
    const laneLines = new Map<keyof CheckpointCategorySections, string[]>();
    for (const spec of enabledLanes) {
      const content = (m.categorySections?.[spec.key] ?? [])
        .map((line) => collapseOneLine(line))
        .filter((line) => line.length > 0);
      if (content.length > 0) laneLines.set(spec.key, content);
    }

    // WS-C1 render position: the intent frame is the one lane design/06 places ATOP the
    // checkpoint — it is what lets a reader pick the right thread when two episodes compete,
    // which only works if it is read before the per-topic noise. Every other lane keeps the
    // WS-C0 position after the episode track; their design files state a TRIM position, which
    // the yield table already satisfies, not a render position.
    const topLanes = enabledLanes.filter((spec) => spec.id === "intent");
    const tailLanes = enabledLanes.filter((spec) => spec.id !== "intent");

    const lines: string[] = ["<compacted-summary>"];
    for (const spec of topLanes) {
      const content = laneLines.get(spec.key);
      if (!content) continue;
      lines.push(spec.heading, ...content.map((line) => `- ${line}`), "");
    }
    lines.push("## Active Instincts & Constraints", ...instinctLines);
    if (pinLines.length > 0) {
      lines.push("", ...pinLines);
    }
    lines.push("", "## Episodes & Active State", ...allEpisodeLines);
    if (extraLines.length > 0) {
      lines.push(...extraLines);
    }
    if (options?.workingFacts === true && m.workingFacts && m.workingFacts.length > 0) {
      lines.push("", "## Working Facts");
      for (const fact of m.workingFacts) {
        lines.push(formatWorkingFactLine(fact));
      }
    }
    if (options?.extraNotes === true && m.extraNotes && m.extraNotes.length > 0) {
      lines.push("", "## Extra Notes");
      for (const note of m.extraNotes) {
        const seq = note.anchorSeq !== undefined ? ` [seq ${note.anchorSeq}]` : "";
        const topic = sanitizeNoteTopic(note.topic);
        const content = sanitizeInline(note.content);
        lines.push(`- ${note.id}${seq} ${topic}: ${content}`);
      }
    }
    for (const spec of tailLanes) {
      const content = laneLines.get(spec.key);
      if (!content) continue;
      lines.push("", spec.heading, ...content.map((line) => `- ${line}`));
    }
    lines.push("", "</compacted-summary>");

    const rendered = lines.join("\n");
    const total = estimateFramedSummaryTokens(rendered);
    const instinctsTok = estimateTextTokens(instinctLines.join("\n"));
    const pinsTok = estimateTextTokens(pinLines.join("\n"));
    const openEpTok = estimateTextTokens(openEpisodeLines.join("\n"));
    const closedEpTok = estimateTextTokens(closedEpisodeLines.join("\n"));
    // The manifest is out-of-band bookkeeping: measured for the receipt, never part of `total`.
    const manifestTok = estimateTextTokens(JSON.stringify(artifact));
    const otherTok = Math.max(0, total - (instinctsTok + pinsTok + openEpTok + closedEpTok));

    let spend: CategorySpendMeasurement | undefined;
    if (needSpend) {
      const byCategory: Record<CategoryId, number> = {
        verdicts: 0,
        "verdicts-boilerplate": 0,
        episodes: 0,
        handles: 0,
        pins: 0,
        intent: 0,
        "dead-end": 0,
        "open-loops": 0,
        "env-facts": 0,
        lexicon: 0,
      };
      for (const line of instinctLines) {
        if (PLACEHOLDER_LINES.has(line.trim())) continue;
        const parts = splitInstinctLineSpend(line);
        byCategory.verdicts += estimateTextTokens(parts.core);
        byCategory["verdicts-boilerplate"] += estimateTextTokens(parts.boilerplate);
        byCategory.handles += estimateTextTokens(parts.refs);
      }
      byCategory.pins += estimateTextTokens(
        pinLines.filter((l) => !PLACEHOLDER_LINES.has(l.trim())).join("\n"),
      );
      byCategory.episodes += estimateTextTokens(
        narrativeLines.filter((l) => !PLACEHOLDER_LINES.has(l.trim())).join("\n"),
      );
      byCategory.handles += estimateTextTokens(
        addressingLines.filter((l) => !PLACEHOLDER_LINES.has(l.trim())).join("\n"),
      );
      for (const spec of enabledLanes) {
        const content = laneLines.get(spec.key);
        if (content) byCategory[spec.id] += estimateTextTokens(content.map((l) => `- ${l}`).join("\n"));
      }
      const categorized = Object.values(byCategory).reduce((sum, v) => sum + v, 0);
      spend = {
        total,
        byCategory,
        structural: Math.max(0, total - categorized),
        overCeiling: budget.rows
          .filter((row) => byCategory[row.id] > row.tokens)
          .sort((a, b) => a.yieldRank - b.yieldRank)
          .map((row) => row.id),
      };
    }

    return {
      rendered,
      slim,
      artifact,
      breakdown: {
        total,
        instincts: instinctsTok,
        pinnedConstraints: pinsTok,
        openEpisodes: openEpTok,
        closedStubs: closedEpTok,
        manifest: manifestTok,
        other: otherTok,
      },
      ...(spend ? { spend } : {}),
    };
  };

  let working: CheckpointManifest = {
    schemaVersion: 2,
    episodes: manifest.episodes.map((e) => ({
      ...e,
      title: shortenDigestTokens(collapseOneLine(e.title)),
      summary: canon(shortenDigestTokens(e.summary)),
      anchors: dedupeUuidPrefixedAnchors(
        e.anchors.map((a) => canon(shortenDigestTokens(collapseOneLine(a).replace(/\s*\|\s*/g, " / ")))),
      ),
    })),
    instincts: manifest.instincts.map((i) => {
      const bounded: InstinctRecord = {
        ...i,
        trigger: canon(shortenDigestTokens(collapseOneLine(i.trigger).replace(/^when\s+/i, ""))),
        reflex: canon(shortenDigestTokens(collapseOneLine(i.reflex).replace(/^do\s+(?!not\b)/i, ""))),
        why: canon(shortenDigestTokens(collapseOneLine(i.why).replace(/^because\s+/i, ""))),
      };
      const premise = boundCondition(
        i.appliesWhile !== undefined ? canon(shortenDigestTokens(i.appliesWhile)) : undefined,
        MAX_APPLIES_WHILE_CHARS,
      );
      if (premise) bounded.appliesWhile = premise;
      else delete bounded.appliesWhile;
      const release = boundCondition(
        i.recheckWhen !== undefined ? canon(shortenDigestTokens(i.recheckWhen)) : undefined,
        MAX_RECHECK_WHEN_CHARS,
      );
      if (release) bounded.recheckWhen = release;
      else delete bounded.recheckWhen;
      if (i.exactRefs) {
        bounded.exactRefs = i.exactRefs
          .map((r) => canon(shortenDigestTokens(sanitizeRef(r))))
          .slice(0, MAX_EXACT_REFS_PER_INSTINCT);
      }
      return bounded;
    }),
    pinnedConstraints: manifest.pinnedConstraints.map((p) => ({ ...p, text: shortenDigestTokens(p.text) })),
    ...(manifest.crossEpisodeDependencies
      ? {
          crossEpisodeDependencies: deduplicateBullets(manifest.crossEpisodeDependencies, 6).map((d) =>
            trimAtBoundary(canon(shortenDigestTokens(d)), 220),
          ),
        }
      : {}),
    ...(manifest.activeNextSteps
      ? {
          activeNextSteps: deduplicateBullets(manifest.activeNextSteps, 5).map((s) =>
            trimAtBoundary(canon(shortenDigestTokens(s)), 180),
          ),
        }
      : {}),
    ...(manifest.supersededInstincts
      ? { supersededInstincts: manifest.supersededInstincts.slice(0, MAX_SUPERSEDED_AUDIT_ENTRIES) }
      : {}),
    // WS-C0: a lane whose flag is off is inert — it is neither rendered nor carried into the
    // serialized manifest, so the returned manifest always matches the text.
    ...(enabledLanes.length > 0
      ? {
          categorySections: Object.fromEntries(
            enabledLanes
              .map((spec) => [
                spec.key,
                (manifest.categorySections?.[spec.key] ?? []).map((line) => shortenDigestTokens(line)),
              ] as const)
              .filter(([, content]) => content.length > 0),
          ) as CheckpointCategorySections,
        }
      : {}),
    // WS-C1: the ontology is out-of-band bookkeeping and rides the returned manifest so the
    // artifact and the returned manifest agree. It never renders, so it is not gated on a lane
    // flag here — only on actually being present.
    ...(manifest.categoryOntology && !isEmptyCategoryOntology(manifest.categoryOntology)
      ? { categoryOntology: manifest.categoryOntology }
      : {}),
    ...(options?.extraNotes === true && manifest.extraNotes && manifest.extraNotes.length > 0
      ? {
          extraNotes: mergeExtraNotes(
            manifest.extraNotes.map((note) => ({
              ...note,
              topic: sanitizeNoteTopic(shortenDigestTokens(collapseOneLine(note.topic))),
              content: shortenDigestTokens(collapseOneLine(note.content)),
            })),
            [],
            options.maxExtraNotesTokens ?? resolveMaxExtraNotesTokens(maxCheckpointTokens),
            0,
          ),
        }
      : {}),
    ...(options?.workingFacts === true && manifest.workingFacts && manifest.workingFacts.length > 0
      ? {
          workingFacts: manifest.workingFacts
            .map((fact): WorkingFactRecord => {
              const subject = sanitizeFactSubject(canon(shortenDigestTokens(fact.subject)));
              const claim = canon(shortenDigestTokens(collapseOneLine(fact.claim)));
              const location =
                fact.location !== undefined && fact.location.trim().length > 0
                  ? canon(shortenDigestTokens(sanitizePointerLocation(fact.location)))
                  : undefined;
              const verifyHandle =
                fact.verifyHandle !== undefined && fact.verifyHandle.trim().length > 0
                  ? canon(shortenDigestTokens(collapseOneLine(fact.verifyHandle)))
                  : undefined;
              const normalized: WorkingFactRecord = {
                id: fact.id,
                subject,
                kind: fact.kind,
                claim,
                epistemicStatus: fact.epistemicStatus,
                sourceSeq: fact.sourceSeq,
                lastConfirmedTurn: fact.lastConfirmedTurn,
              };
              if (location !== undefined) normalized.location = location;
              if (verifyHandle !== undefined) normalized.verifyHandle = verifyHandle;
              if (fact.producedByEpisode) normalized.producedByEpisode = fact.producedByEpisode;
              if (fact.activeForEpisodes && fact.activeForEpisodes.length > 0) {
                normalized.activeForEpisodes = [...fact.activeForEpisodes];
              }
              if (fact.supersededBy) normalized.supersededBy = fact.supersededBy;
              if (fact.reDerivationTier) normalized.reDerivationTier = fact.reDerivationTier;
              return normalized;
            })
            .filter((fact) => fact.subject.length > 0 && fact.claim.length > 0),
        }
      : {}),
    ...(options?.workingFacts === true &&
    manifest.archivedWorkingFacts &&
    manifest.archivedWorkingFacts.length > 0
      ? {
          archivedWorkingFacts: manifest.archivedWorkingFacts.slice(0, MAX_ARCHIVED_WORKING_FACTS),
        }
      : {}),
  };
  if (working.extraNotes && working.extraNotes.length === 0) {
    const { extraNotes: _dropped, ...rest } = working;
    void _dropped;
    working = rest;
  }
  if (working.workingFacts && working.workingFacts.length === 0) {
    const { workingFacts: _droppedWf, ...rest } = working;
    void _droppedWf;
    working = rest;
  }

  let built = renderWithBreakdown(working);
  let tokenCount = built.breakdown.total;

  // Progressive, priority-ordered budget enforcement: guarantee `tokenCount <= maxCheckpointTokens`.
  // Yield order (measured, goals/01 WS3/WS4): closed-episode narrative first — with the manifest
  // out of the checkpoint there is no model-invisible content left to yield ahead of it, so
  // closed narrative is the first-to-yield resident (design/03: "closed-episode narrative yields
  // before any open handle"). Then instinct lifecycle boilerplate compressed (never the core
  // reflex), then open-episode narrative. Instinct cores (trigger/reflex), episode header lines,
  // and pin directives yield last.
  //
  // Audit-only metadata (superseded-instinct entries, evidence seqs, narrowing counters) no
  // longer has a trim step: it lives in the out-of-band manifest artifact, costs the reader
  // nothing, and dropping it would silently weaken the resurrection guard across compactions.
  //
  // WS-C0: the order itself is now data (`src/trim-hierarchy.ts`). The resident closures below
  // keep their exact sequence and are bound to their row ids; the experimental lane rows carry
  // their own closures and are reachable only while their flag is on.
  const residentStepIds: TrimRowId[] = [
    "closed-narrative-decay",
    "closed-narrative-tighten",
    "boilerplate-compress",
    "open-narrative-tighten",
    "pin-width-cap",
    "boilerplate-eliminate",
    "hard-clamp",
  ];
  const trimSteps: Array<() => void> = [
    // Step 1: Decay closed episodes to clean 2-line stubs with bounded anchors.
    () => {
      working = {
        ...working,
        episodes: working.episodes.map((ep) =>
          ep.status === "closed"
            ? {
                ...ep,
                summary: decayClosedSummary(ep.summary, ep.seqRanges, 200),
                anchors: selectDistinctiveAnchors(ep.anchors, 8),
              }
            : ep,
        ),
      };
    },
    // Step 2: Tighten closed stubs further before touching any open episode or instinct.
    () => {
      working = {
        ...working,
        episodes: working.episodes.map((ep) =>
          ep.status === "closed"
            ? {
                ...ep,
                summary: decayClosedSummary(ep.summary, ep.seqRanges, 130),
                anchors: selectDistinctiveAnchors(ep.anchors, 5),
              }
            : ep,
        ),
      };
    },
    // Step 3: Compress instinct lifecycle boilerplate to one short clause apiece. The core
    // reflex stays untouched; the measured disambiguating signal survives in compressed form
    // rather than being deleted outright (goals/01 WS5a: full deletion costs in hot mode).
    () => {
      working = {
        ...working,
        instincts: working.instincts.map((inst) => ({
          ...inst,
          why: trimAtBoundary(inst.why, 110),
          ...(inst.appliesWhile ? { appliesWhile: trimAtBoundary(inst.appliesWhile, 80) } : {}),
          ...(inst.recheckWhen ? { recheckWhen: trimAtBoundary(inst.recheckWhen, 70) } : {}),
        })),
      };
    },
    // Step 4: Gently tighten open episodes (still preserving full instinct cores intact).
    () => {
      working = {
        ...working,
        episodes: working.episodes.map((ep) =>
          ep.status === "open"
            ? {
                ...ep,
                summary: boundHeadTail(ep.summary, 280).text,
                anchors: selectDistinctiveAnchors(ep.anchors, 28),
              }
            : ep,
        ),
      };
    },
    // Step 5: Cap verbose pinned constraints cleanly (directive + seq pointer width; a long
    // digest is collapsed to lookup width at ingress, so this cap never slices a SHA in half).
    () => {
      working = {
        ...working,
        pinnedConstraints: working.pinnedConstraints.slice(0, 5).map((p) => {
          const b = boundHeadTail(p.text, 100, p.seq);
          return { ...p, text: b.text, tokenCount: b.tokenCount, truncated: p.truncated || b.truncated };
        }),
      };
    },
    // Step 6: Lifecycle boilerplate yields IN FULL before any instinct core is touched —
    // release conditions drop first, premises tighten to 48 chars, causal `why` shortens
    // to one clause. WS8's scan measured the inversion this fixes: cores arrived
    // hard-truncated with their boilerplate intact because core trims used to fire here,
    // ahead of the hard clamp's boilerplate-dropping branches (which then never ran once
    // the budget fit). Open-episode/dependency tightening still rides this step; the cores
    // do not.
    () => {
      working = {
        ...working,
        episodes: working.episodes.map((ep) => ({
          ...ep,
          summary:
            ep.status === "closed"
              ? decayClosedSummary(ep.summary, ep.seqRanges, 100)
              : boundHeadTail(ep.summary, 200).text,
          anchors: selectDistinctiveAnchors(ep.anchors, ep.status === "closed" ? 4 : 24),
        })),
        crossEpisodeDependencies: (working.crossEpisodeDependencies ?? []).map((d) => trimAtBoundary(d, 140)),
        activeNextSteps: (working.activeNextSteps ?? []).map((s) => trimAtBoundary(s, 120)),
        instincts: working.instincts.map((inst) => {
          const tightened: InstinctRecord = {
            ...inst,
            why: trimAtBoundary(inst.why, 80),
            ...(inst.appliesWhile ? { appliesWhile: trimAtBoundary(inst.appliesWhile, 48) } : {}),
          };
          delete tightened.recheckWhen;
          return tightened;
        }),
      };
    },
    // Final step: hard budget clamp. Redundant prose and episode narrative go first.
    // Lifecycle boilerplate (release conditions, then premises) is compressed and dropped
    // before any core reflex is evicted; causal `why` and non-redundant mechanism refs are
    // kept until dropping them is the only way under the cap. Every branch strictly reduces size.
    () => {
      const renderedRef = (inst: InstinctRecord, ref: string): boolean => {
        const trigger = collapseOneLine(inst.trigger).replace(/^when\s+/i, "");
        const reflex = collapseOneLine(inst.reflex).replace(/^do\s+(?!not\b)/i, "");
        const why = collapseOneLine(inst.why).replace(/^because\s+/i, "");
        const cleaned = sanitizeRef(ref);
        return cleaned.length > 0 && !`${trigger} ${reflex} ${why}`.includes(cleaned);
      };
      let iterations = 0;
      while (tokenCount > maxCheckpointTokens && iterations++ < 80) {
        let changed = false;
        const laneEntries = enabledLanes
          .map((spec) => [spec.key, working.categorySections?.[spec.key] ?? []] as const)
          .filter(([, content]) => content.length > 0);
        if (laneEntries.length > 0) {
          // WS-C0: a provisional lane yields before any ablation-backed row. Inert when no lane
          // flag is on — `enabledLanes` is empty and this branch is never reached.
          const [key, content] = [...laneEntries].sort(
            (a, b) =>
              estimateTextTokens(b[1].map((l) => `- ${l}`).join("\n")) -
              estimateTextTokens(a[1].map((l) => `- ${l}`).join("\n")),
          )[0]!;
          working = {
            ...working,
            categorySections: {
              ...working.categorySections,
              [key]: content.slice(0, content.length - 1),
            },
          };
          changed = true;
        } else if ((working.activeNextSteps?.length ?? 0) > 2) {
          working = { ...working, activeNextSteps: working.activeNextSteps!.slice(0, working.activeNextSteps!.length - 1) };
          changed = true;
        } else if ((working.crossEpisodeDependencies?.length ?? 0) > 2) {
          working = {
            ...working,
            crossEpisodeDependencies: working.crossEpisodeDependencies!.slice(0, working.crossEpisodeDependencies!.length - 1),
          };
          changed = true;
        } else if (working.episodes.some((ep) => ep.summary.length > 160)) {
          working = {
            ...working,
            episodes: working.episodes.map((ep) => ({
              ...ep,
              summary:
                ep.status === "closed"
                  ? collapseClosedStub(ep.summary, ep.seqRanges)
                  : boundHeadTail(ep.summary, Math.max(24, Math.floor(ep.summary.length / 6))).text,
            })),
          };
          changed = true;
        } else if (working.pinnedConstraints.length > 2) {
          // Prefer dropping an episode-scoped pin (lowest probability) before any global one.
          let dropIdx = -1;
          working.pinnedConstraints.forEach((p, idx) => {
            if (dropIdx === -1 && (p.scope ?? "global") === "episode") dropIdx = idx;
          });
          if (dropIdx === -1) dropIdx = working.pinnedConstraints.length - 1;
          working = {
            ...working,
            pinnedConstraints: working.pinnedConstraints.filter((_, idx) => idx !== dropIdx),
          };
          changed = true;
        } else if (
          working.instincts.some((i) => (i.exactRefs ?? []).filter((r) => renderedRef(i, r)).length > 1)
        ) {
          working = {
            ...working,
            instincts: working.instincts.map((i) => {
              const kept = (i.exactRefs ?? []).filter((r) => renderedRef(i, r));
              const redundant = (i.exactRefs ?? []).filter((r) => !renderedRef(i, r));
              if (kept.length <= 1) return i;
              return { ...i, exactRefs: [...kept.slice(0, kept.length - 1), ...redundant] };
            }),
          };
          changed = true;
        } else if (working.instincts.some((i) => (i.why?.length ?? 0) > 80)) {
          working = {
            ...working,
            instincts: working.instincts.map((i) => ({ ...i, why: trimAtBoundary(i.why, 80) })),
          };
          changed = true;
        } else if (working.instincts.some((i) => (i.exactRefs ?? []).some((r) => renderedRef(i, r)))) {
          working = {
            ...working,
            instincts: working.instincts.map((i) => ({
              ...i,
              exactRefs: (i.exactRefs ?? []).filter((r) => !renderedRef(i, r)),
            })),
          };
          changed = true;
        } else if (working.instincts.some((i) => i.recheckWhen !== undefined)) {
          working = {
            ...working,
            instincts: working.instincts.map((i) => {
              if (i.recheckWhen === undefined) return i;
              const stripped: InstinctRecord = { ...i };
              delete stripped.recheckWhen;
              return stripped;
            }),
          };
          changed = true;
        } else if (working.instincts.some((i) => (i.appliesWhile?.length ?? 0) > 48)) {
          working = {
            ...working,
            instincts: working.instincts.map((i) => ({
              ...i,
              ...(i.appliesWhile ? { appliesWhile: trimAtBoundary(i.appliesWhile, 48) } : {}),
            })),
          };
          changed = true;
        } else if (working.instincts.some((i) => i.appliesWhile !== undefined)) {
          working = {
            ...working,
            instincts: working.instincts.map((i) => {
              if (i.appliesWhile === undefined) return i;
              const stripped: InstinctRecord = { ...i };
              delete stripped.appliesWhile;
              return stripped;
            }),
          };
          changed = true;
        } else if (working.instincts.length > 8) {
          working = {
            ...working,
            instincts: mergeAndEnforceInstinctCap(
              working.instincts,
              [],
              [],
              working.instincts.length - 1,
            ).active,
          };
          changed = true;
        } else {
          // Absolute last resort, AFTER every lifecycle clause is dropped and severity-ranked
          // eviction has bottomed out: progressively tighten cores (they never tighten before
          // this point). Cores shrink a notch per iteration — enough to escape degenerate
          // over-budget manifests while keeping the largest possible core prefix. Any core
          // truncation that survives to output is a counted INV-06 violation, by design rare.
          const coresTightenable = working.instincts.filter(
            (i) => i.trigger.length > 48 || i.reflex.length > 72,
          );
          if (coresTightenable.length === 0) break;
          working = {
            ...working,
            instincts: working.instincts.map((i) => ({
              ...i,
              trigger:
                i.trigger.length > 48
                  ? trimAtBoundary(i.trigger, Math.max(48, Math.floor(i.trigger.length * 0.85)))
                  : i.trigger,
              reflex:
                i.reflex.length > 72
                  ? trimAtBoundary(i.reflex, Math.max(72, Math.floor(i.reflex.length * 0.85)))
                  : i.reflex,
            })),
          };
          changed = true;
        }
        if (!changed) break;
        built = renderWithBreakdown(working);
        tokenCount = built.breakdown.total;
      }
    },
  ];

  const stepsById = new Map<TrimRowId, () => void>(
    residentStepIds.map((id, index) => [id, trimSteps[index]!]),
  );
  for (const spec of enabledLanes) {
    stepsById.set(`trim-${spec.id}` as TrimRowId, () => {
      const content = working.categorySections?.[spec.key] ?? [];
      if (content.length === 0) return;
      const ceiling = budget.byId[spec.id].tokens;
      let next = content.map((line) => trimAtBoundary(collapseOneLine(line), 160));
      while (
        next.length > 0 &&
        estimateTextTokens(next.map((line) => `- ${line}`).join("\n")) > ceiling
      ) {
        next = next.slice(0, next.length - 1);
      }
      working = {
        ...working,
        categorySections: { ...working.categorySections, [spec.key]: next },
      };
    });
  }

  const workingFactsEnabled = options?.workingFacts === true;
  const maxWorkingFactsTokens = resolveMaxWorkingFactsTokens(
    maxCheckpointTokens,
    options?.maxWorkingFactsTokens,
  );
  let wfDemotedToPointer = 0;
  let wfTrimmed = 0;

  const nonFactProseForSalience = (): string =>
    [
      ...working.episodes.map((e) => `${e.title} ${e.summary} ${e.anchors.join(" ")}`),
      ...working.instincts.map((i) => `${i.trigger} ${i.reflex} ${i.why}`),
    ].join("\n");

  if (workingFactsEnabled) {
    // yieldRank 25: demote file-backed `value` Working Facts to `pointer` before boilerplate
    // compresses or any sole-carrier fact is evicted.
    stepsById.set("working-facts-demote-to-pointer", () => {
      const currentFacts = working.workingFacts ?? [];
      if (currentFacts.length === 0) return;
      const ranked = rankWorkingFactsBySalience(
        currentFacts,
        working.episodes,
        nonFactProseForSalience(),
      );
      // Demote lowest-salience backed `value` facts first, preserving high-salience values
      // inline if partial demotion already relieves pressure.
      const demoteOrder = [...ranked]
        .reverse()
        .filter((f) => f.kind === "value" && f.location && f.location.trim().length > 0)
        .map((f) => f.id);
      if (demoteOrder.length === 0) return;

      let facts = currentFacts.map((f) => ({ ...f }));
      for (const targetId of demoteOrder) {
        const overCheckpoint = tokenCount > maxCheckpointTokens;
        const overWfCap = workingFactsSectionTokens(facts) > maxWorkingFactsTokens;
        if (!overCheckpoint && !overWfCap) break;
        const idx = facts.findIndex((f) => f.id === targetId);
        if (idx < 0) continue;
        const demoted = demoteWorkingFactToPointer(facts[idx]!);
        if (demoted.kind === "pointer" && facts[idx]!.kind === "value") {
          facts[idx] = demoted;
          wfDemotedToPointer++;
          working = { ...working, workingFacts: facts };
          built = renderWithBreakdown(working);
          tokenCount = built.breakdown.total;
        }
      }
    });

    // yieldRank 35: strictly AFTER `boilerplate-compress` (30) and BEFORE `open-narrative-tighten` (40),
    // evict lowest-salience Working Facts until under both `maxWorkingFactsTokens` and `maxCheckpointTokens`.
    stepsById.set("working-facts-trim-low-salience", () => {
      let facts = working.workingFacts ? [...working.workingFacts] : [];
      while (
        facts.length > 0 &&
        (tokenCount > maxCheckpointTokens ||
          workingFactsSectionTokens(facts) > maxWorkingFactsTokens)
      ) {
        const ranked = rankWorkingFactsBySalience(
          facts,
          working.episodes,
          nonFactProseForSalience(),
        );
        const dropId = ranked[ranked.length - 1]!.id;
        facts = facts.filter((f) => f.id !== dropId);
        wfTrimmed++;
        if (facts.length > 0) {
          working = { ...working, workingFacts: facts };
        } else {
          const { workingFacts: _droppedWf, ...rest } = working;
          void _droppedWf;
          working = rest;
        }
        built = renderWithBreakdown(working);
        tokenCount = built.breakdown.total;
      }
    });
  }

  for (const row of resolveTrimHierarchy(
    sectionFlags,
    workingFactsEnabled ? { workingFacts: true } : undefined,
  )) {
    const step = stepsById.get(row.id);
    if (!step) continue;
    const overCap = tokenCount > maxCheckpointTokens;
    const overCeiling =
      enforceCeilings &&
      (built.spend?.overCeiling ?? []).some((id) => row.spends.includes(id));
    const needsWfTrim =
      workingFactsEnabled &&
      (working.workingFacts?.length ?? 0) > 0 &&
      workingFactsSectionTokens(working.workingFacts!) > maxWorkingFactsTokens;
    const overWfRow =
      needsWfTrim &&
      (row.id === "working-facts-demote-to-pointer" ||
        row.id === "working-facts-trim-low-salience");
    if (!overCap && !overCeiling && !overWfRow) {
      // Legacy semantics: the ladder stops at the first row that is not needed. Ceiling
      // enforcement (opt-in) and Track 3 per-section cap enforcement keep scanning for rows
      // that trip their own ceiling.
      if (!enforceCeilings && !needsWfTrim) break;
      continue;
    }
    step();
    built = renderWithBreakdown(working);
    tokenCount = built.breakdown.total;
    // P1-2: Extra notes yield AFTER boilerplate-compress (30) and BEFORE open episodes (40),
    // pins (50), and instinct cores, evicting oldest / lowest-salience first (never largest-first).
    if (
      row.id === "boilerplate-compress" &&
      options?.extraNotes === true &&
      tokenCount > maxCheckpointTokens &&
      (working.extraNotes?.length ?? 0) > 0
    ) {
      while ((working.extraNotes?.length ?? 0) > 0 && tokenCount > maxCheckpointTokens) {
        const notes = working.extraNotes ?? [];
        let drop = 0;
        for (let i = 1; i < notes.length; i++) {
          const a = notes[i]!;
          const b = notes[drop]!;
          const aSal = noteSalienceScore(a);
          const bSal = noteSalienceScore(b);
          const aTok = estimateTextTokens(a.content);
          const bTok = estimateTextTokens(b.content);
          if (
            a.lastConfirmedTurn < b.lastConfirmedTurn ||
            (a.lastConfirmedTurn === b.lastConfirmedTurn && aSal < bSal) ||
            (a.lastConfirmedTurn === b.lastConfirmedTurn && aSal === bSal && aTok < bTok)
          ) {
            drop = i;
          }
        }
        const next = notes.filter((_, idx) => idx !== drop);
        if (next.length > 0) working = { ...working, extraNotes: next };
        else {
          const { extraNotes: _droppedNotes, ...rest } = working;
          void _droppedNotes;
          working = rest;
        }
        built = renderWithBreakdown(working);
        tokenCount = built.breakdown.total;
      }
    }
  }

  if (workingFactsEnabled && options?.onWorkingFactsTrim) {
    options.onWorkingFactsTrim({
      demotedToPointer: wfDemotedToPointer,
      trimmed: wfTrimmed,
    });
  }

  return {
    renderedText: built.rendered,
    manifest: working,
    slimManifest: built.slim,
    manifestArtifact: built.artifact,
    tokenCount,
    tokenBreakdown: built.breakdown,
    ...(needSpend && built.spend ? { categorySpend: built.spend } : {}),
  };
}
