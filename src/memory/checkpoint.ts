/**
 * Checkpoint Markdown serializer/parser, slim manifest artifact, shrink invariant, and trim execution.
 */
import {
  boundHeadTail,
  estimateFramedSummaryTokens,
  estimateTextTokens,
  trimAtBoundary,
} from "../projection/tokens.js";
import {
  canonicalizeTildePaths,
  dedupeUuidPrefixedAnchors,
  expandUuidPrefixes,
  type UuidEvidenceIndex,
} from "../projection/scope-lint.js";
import {
  enabledCategorySections,
  resolveCategoryBudget,
  type CategoryBudgetOverrides,
  type CategoryId,
  type CategorySectionFlags,
  type CategorySpendMeasurement,
  type CheckpointCategorySections,
} from "../categories/budget.js";
import { isEmptyCategoryOntology } from "../categories/ontology.js";
import { resolveTrimHierarchy, type TrimRowId } from "./trim-hierarchy.js";
import {
  collapseClosedStub,
  collapseOneLine,
  deduplicateBullets,
  decayClosedSummary,
  extractBasicAnchors,
  formatSeqRanges,
  sanitizeInline,
  sanitizeRef,
  selectDistinctiveAnchors,
  shortenDigestTokens,
} from "./episodes.js";
import {
  boundCondition,
  MAX_APPLIES_WHILE_CHARS,
  mergeAndEnforceInstinctCap,
  MAX_EVIDENCE_SEQS_PER_INSTINCT,
  MAX_EXACT_REFS_PER_INSTINCT,
  MAX_RECHECK_WHEN_CHARS,
  MAX_SUPERSEDED_AUDIT_ENTRIES,
  type InstinctMergeOptions,
} from "./instincts.js";
import { isPinRendered } from "./pins.js";
import {
  demoteWorkingFactToPointer,
  formatWorkingFactLine,
  isCheapPointerDemotable,
  MAX_ARCHIVED_WORKING_FACTS,
  MAX_CAPACITY_EVICTED_WORKING_FACTS,
  MAX_EPISTEMIC_TOMBSTONES,
  pickLowestUtilityWorkingFactId,
  rankWorkingFactsBySalience,
  resolveMaxWorkingFactsTokens,
  sanitizeFactSubject,
  sanitizePointerLocation,
  workingFactsSectionTokens,
} from "./working-facts.js";
import { mergeExtraNotes, noteSalienceScore, resolveMaxExtraNotesTokens, sanitizeNoteTopic } from "./extra-notes.js";
import type {
  ArchivedWorkingFact,
  CheckpointManifest,
  CheckpointManifestArtifact,
  CheckpointTokenBreakdown,
  CompactedCheckpoint,
  EpisodeRecord,
  EpisodeStatus,
  ExtraNoteRecord,
  InstinctRecord,
  ManifestJournalRecord,
  PinnedConstraint,
  PinnedConstraintScope,
  SupersededInstinctAudit,
  SeqRange,
  SlimCheckpointManifest,
  SlimExtraNoteMeta,
  SlimWorkingFactMeta,
  WorkingFactConflictPeer,
  WorkingFactDefeatNote,
  WorkingFactEpistemicStatus,
  WorkingFactEpistemicTombstone,
  WorkingFactKind,
  WorkingFactRecord,
} from "../types.js";
import { MANIFEST_JOURNAL_RECORD_TYPE } from "../types.js";

const MANIFEST_FENCE_RE = /```json\s+onto-compact-manifest\s*\n([\s\S]*?)\n```/m;
const SUMMARY_WRAPPER_RE = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/m;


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
  defeated?: WorkingFactDefeatNote;
  conflictWith?: WorkingFactConflictPeer[];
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

function stripTrailingBalancedClause(
  rest: string,
  opener: string,
): { inner?: string; rest: string } {
  const idx = rest.lastIndexOf(opener);
  if (idx < 0 || !rest.endsWith(")")) return { rest };
  const openParenIdx = idx + 1; // points at '('
  let depth = 0;
  for (let i = openParenIdx; i < rest.length; i++) {
    if (rest[i] === "(") depth++;
    else if (rest[i] === ")") {
      depth--;
      if (depth === 0) {
        if (i !== rest.length - 1) return { rest };
        const inner = rest.slice(idx + opener.length, rest.length - 1).trim();
        if (inner.length === 0) return { rest };
        return { inner, rest: rest.slice(0, idx).trim() };
      }
    }
  }
  return { rest };
}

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

  let defeated: WorkingFactDefeatNote | undefined;
  const rep = stripTrailingBalancedClause(rest, " (replaces ");
  if (rep.inner !== undefined) {
    const colonIdx = rep.inner.lastIndexOf(": ");
    if (colonIdx > 0) {
      const defeatedClaim = rep.inner.slice(0, colonIdx).trim();
      const reason = rep.inner.slice(colonIdx + 2).trim();
      if (defeatedClaim.length > 0 && reason.length > 0) {
        defeated = { defeatedClaim, reason };
        rest = rep.rest;
      }
    }
  }

  let conflictWith: WorkingFactConflictPeer[] | undefined;
  const conf = stripTrailingBalancedClause(rest, " (CONFLICT: ");
  if (conf.inner !== undefined) {
    const vsIdx = conf.inner.indexOf(" vs ");
    if (vsIdx >= 0) {
      const peerText = conf.inner.slice(vsIdx + 4);
      const peers: WorkingFactConflictPeer[] = [];
      for (const pm of peerText.matchAll(/([^\s,]+)\s+seq\s+(\d+)/g)) {
        const peerSeq = Number(pm[2]);
        if (pm[1] && Number.isFinite(peerSeq)) {
          peers.push({ id: pm[1], sourceSeq: peerSeq });
        }
      }
      if (peers.length > 0) {
        conflictWith = peers;
      }
    }
    rest = conf.rest;
  }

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
      ...(defeated ? { defeated } : {}),
      ...(conflictWith ? { conflictWith } : {}),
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
      ...(typeof meta.lastConfirmedSeq === "number"
        ? { lastConfirmedSeq: meta.lastConfirmedSeq }
        : {}),
      ...(meta.defeated
        ? { defeated: meta.defeated }
        : md?.defeated
          ? { defeated: md.defeated }
          : {}),
      ...(Array.isArray(meta.conflictWith) && meta.conflictWith.length > 0
        ? { conflictWith: meta.conflictWith }
        : md?.conflictWith && md.conflictWith.length > 0
          ? { conflictWith: md.conflictWith }
          : {}),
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
      ...(md.defeated ? { defeated: md.defeated } : {}),
      ...(md.conflictWith && md.conflictWith.length > 0 ? { conflictWith: md.conflictWith } : {}),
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
    if (typeof meta.lastConfirmedSeq === "number") rec.lastConfirmedSeq = meta.lastConfirmedSeq;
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
    ...(Array.isArray(slim.epistemicTombstones) && slim.epistemicTombstones.length > 0
      ? {
          epistemicTombstones: slim.epistemicTombstones
            .filter(
              (t): t is WorkingFactEpistemicTombstone =>
                Boolean(t) && typeof t === "object" && typeof t.id === "string",
            )
            .slice(0, MAX_EPISTEMIC_TOMBSTONES),
        }
      : {}),
    ...(Array.isArray(slim.archivedWorkingFacts) && slim.archivedWorkingFacts.length > 0
      ? {
          archivedWorkingFacts: slim.archivedWorkingFacts
            .filter((a) => a && typeof a === "object" && typeof a.id === "string")
            .slice(0, MAX_ARCHIVED_WORKING_FACTS),
        }
      : {}),
    ...(Array.isArray(slim.capacityEvictedWorkingFacts) &&
    slim.capacityEvictedWorkingFacts.length > 0
      ? {
          capacityEvictedWorkingFacts: slim.capacityEvictedWorkingFacts
            .filter((a) => a && typeof a === "object" && typeof a.id === "string")
            .slice(0, MAX_CAPACITY_EVICTED_WORKING_FACTS),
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
      ...(typeof inst.lastConfirmedSeq === "number"
        ? { lastConfirmedSeq: inst.lastConfirmedSeq }
        : {}),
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
      ...(typeof fact.lastConfirmedSeq === "number"
        ? { lastConfirmedSeq: fact.lastConfirmedSeq }
        : {}),
      ...(fact.defeated ? { defeated: fact.defeated } : {}),
      ...(fact.conflictWith && fact.conflictWith.length > 0
        ? { conflictWith: fact.conflictWith }
        : {}),
    }));
  }
  if (manifest.epistemicTombstones && manifest.epistemicTombstones.length > 0) {
    out.epistemicTombstones = manifest.epistemicTombstones.slice(0, MAX_EPISTEMIC_TOMBSTONES);
  }
  if (manifest.archivedWorkingFacts && manifest.archivedWorkingFacts.length > 0) {
    out.archivedWorkingFacts = manifest.archivedWorkingFacts.slice(0, MAX_ARCHIVED_WORKING_FACTS);
  }
  if (manifest.capacityEvictedWorkingFacts && manifest.capacityEvictedWorkingFacts.length > 0) {
    out.capacityEvictedWorkingFacts = manifest.capacityEvictedWorkingFacts.slice(
      0,
      MAX_CAPACITY_EVICTED_WORKING_FACTS,
    );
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
/** A labelled instinct clause opener; its extent is found by matching parentheses to depth. */
// Python `re`\s: includes U+001C..1F and U+0085, and excludes JavaScript's extra U+FEFF.
const LABELED_PAREN_OPEN_RE = /\((?:Why|Applies while|Re-check when|refs):[ \t\n\r\f\v\u001C-\u001F\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g;
const REFS_PAREN_OPEN_RE = /\(refs:[ \t\n\r\f\v\u001C-\u001F\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g;
const PLACEHOLDER_LINES = new Set(["- (none)", "- (no episodes)"]);

function firstClosingLabelledClause(
  text: string,
  pattern: RegExp,
): readonly [start: number, end: number] | undefined {
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    let depth = 1;
    for (let index = match.index + 1; index < text.length; index += 1) {
      if (text[index] === "(") depth += 1;
      else if (text[index] === ")") {
        depth -= 1;
        if (depth === 0) return [match.index, index + 1] as const;
      }
    }
  }
  return undefined;
}

/**
 * Positional core / lifecycle / first-refs split for one rendered instinct line — the same
 * balanced-parenthesis rule the INV-04 scanner applies. An unclosed labelled opener is skipped
 * for the next labelled clause that closes. Only the first closing refs span leaves the measured
 * tail; a later refs clause remains boilerplate. The returned strings retain their original
 * positions; this is span coverage, not a promise that core + boilerplate + refs concatenates.
 */
export function splitInstinctLineSpend(line: string): { core: string; boilerplate: string; refs: string } {
  const match = firstClosingLabelledClause(line, LABELED_PAREN_OPEN_RE);
  if (!match) return { core: line, boilerplate: "", refs: "" };
  const core = line.slice(0, match[0]);
  const tail = line.slice(match[0]);
  const refsMatch = firstClosingLabelledClause(tail, REFS_PAREN_OPEN_RE);
  if (!refsMatch) return { core, boilerplate: tail, refs: "" };
  const refs = tail.slice(refsMatch[0], refsMatch[1]);
  const boilerplate = tail.slice(0, refsMatch[0]) + tail.slice(refsMatch[1]);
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
  /** Optional clamped `T2-Steer` Working-Fact projection hints (design/19). */
  workingFactSteering?: {
    keepValueFactIds?: ReadonlySet<string>;
    demoteToPointerIds?: ReadonlySet<string>;
  } | undefined;
  /** Optional telemetry sink invoked when `workingFacts` is enabled to report trim counts. */
  onWorkingFactsTrim?: ((stats: { demotedToPointer: number; trimmed: number }) => void) | undefined;
  /** Optional severity-ranking context (`pinnedSeqRanges`/`openSeqRanges`/`closedSeqRanges`) for `hard-clamp` instinct eviction. */
  instinctRankingContext?:
    | Pick<InstinctMergeOptions, "pinnedSeqRanges" | "openSeqRanges" | "closedSeqRanges">
    | undefined;
  /** Optional current turn and monotonic seq clock for Class C capacity eviction records. */
  currentTurn?: number | undefined;
  currentSeq?: number | undefined;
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
              if (typeof fact.lastConfirmedSeq === "number") {
                normalized.lastConfirmedSeq = fact.lastConfirmedSeq;
              }
              if (fact.defeated) {
                normalized.defeated = {
                  defeatedClaim: canon(shortenDigestTokens(collapseOneLine(fact.defeated.defeatedClaim))),
                  reason: canon(shortenDigestTokens(collapseOneLine(fact.defeated.reason))),
                  ...(fact.defeated.defeatedId ? { defeatedId: fact.defeated.defeatedId } : {}),
                  ...(typeof fact.defeated.defeatedSeq === "number"
                    ? { defeatedSeq: fact.defeated.defeatedSeq }
                    : {}),
                };
              }
              if (fact.conflictWith && fact.conflictWith.length > 0) {
                normalized.conflictWith = fact.conflictWith.map((p) => ({ ...p }));
              }
              return normalized;
            })
            .filter((fact) => fact.subject.length > 0 && fact.claim.length > 0),
        }
      : {}),
    ...(options?.workingFacts === true &&
    manifest.epistemicTombstones &&
    manifest.epistemicTombstones.length > 0
      ? {
          epistemicTombstones: manifest.epistemicTombstones.slice(0, MAX_EPISTEMIC_TOMBSTONES),
        }
      : {}),
    ...(options?.workingFacts === true &&
    manifest.archivedWorkingFacts &&
    manifest.archivedWorkingFacts.length > 0
      ? {
          archivedWorkingFacts: manifest.archivedWorkingFacts.slice(0, MAX_ARCHIVED_WORKING_FACTS),
        }
      : {}),
    ...(options?.workingFacts === true &&
    manifest.capacityEvictedWorkingFacts &&
    manifest.capacityEvictedWorkingFacts.length > 0
      ? {
          capacityEvictedWorkingFacts: manifest.capacityEvictedWorkingFacts.slice(
            0,
            MAX_CAPACITY_EVICTED_WORKING_FACTS,
          ),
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

  const workingFactsEnabled = options?.workingFacts === true;
  const maxWorkingFactsTokens = resolveMaxWorkingFactsTokens(
    maxCheckpointTokens,
    options?.maxWorkingFactsTokens,
  );
  const steeredKeepValueIds = options?.workingFactSteering?.keepValueFactIds;
  const steeredDemoteIds = options?.workingFactSteering?.demoteToPointerIds;
  let wfDemotedToPointer = 0;
  let wfTrimmed = 0;

  // design/19: honor clamped `demoteToPointerIds` strictly when `isCheapPointerDemotable`
  // permits and the fact is not protected by `keepValueFactIds`.
  if (
    workingFactsEnabled &&
    steeredDemoteIds &&
    steeredDemoteIds.size > 0 &&
    working.workingFacts &&
    working.workingFacts.length > 0
  ) {
    let changedDemote = false;
    const nextFacts = working.workingFacts.map((fact) => {
      if (
        steeredDemoteIds.has(fact.id) &&
        !(steeredKeepValueIds?.has(fact.id) ?? false) &&
        isCheapPointerDemotable(fact)
      ) {
        const demoted = demoteWorkingFactToPointer(fact);
        if (demoted.kind === "pointer" && fact.kind === "value") {
          wfDemotedToPointer++;
          changedDemote = true;
          return demoted;
        }
      }
      return fact;
    });
    if (changedDemote) {
      working = { ...working, workingFacts: nextFacts };
      built = renderWithBreakdown(working);
      tokenCount = built.breakdown.total;
    }
  }

  const nonFactProseForSalience = (): string =>
    [
      ...working.episodes.map((e) => `${e.title} ${e.summary} ${e.anchors.join(" ")}`),
      ...working.instincts.map((i) => `${i.trigger} ${i.reflex} ${i.why}`),
    ].join("\n");

  const openEpisodeProseForMmr = (): string =>
    working.episodes
      .filter((e) => e.status === "open")
      .map((e) => `${e.title}\n${e.summary}\n${e.anchors.join(" ")}`)
      .join("\n");

  const recordCapacityEvictedFact = (droppedFact: WorkingFactRecord): void => {
    const archTurn =
      typeof options?.currentTurn === "number"
        ? options.currentTurn
        : droppedFact.lastConfirmedTurn;
    const archSeq = Math.max(
      options?.currentSeq ?? 0,
      droppedFact.lastConfirmedSeq ?? droppedFact.sourceSeq,
    );
    const entry: ArchivedWorkingFact = {
      id: droppedFact.id,
      subject: droppedFact.subject,
      claim: droppedFact.claim,
      ...(droppedFact.location ? { location: droppedFact.location } : {}),
      epistemicStatus: droppedFact.epistemicStatus,
      sourceSeq: droppedFact.sourceSeq,
      ...(droppedFact.producedByEpisode ? { producedByEpisode: droppedFact.producedByEpisode } : {}),
      ...(droppedFact.activeForEpisodes && droppedFact.activeForEpisodes.length > 0
        ? { activeForEpisodes: [...droppedFact.activeForEpisodes] }
        : {}),
      state: "capacity_evicted",
      reason: "capacity_evicted",
      archivedAtTurn: archTurn,
      archivedAtSeq: archSeq,
    };
    const nextCap = [entry, ...(working.capacityEvictedWorkingFacts ?? [])].slice(
      0,
      MAX_CAPACITY_EVICTED_WORKING_FACTS,
    );
    working = { ...working, capacityEvictedWorkingFacts: nextCap };
  };

  const stripContrastiveDefeatTailsWhileOverBudget = (
    stillOver: (facts: WorkingFactRecord[]) => boolean,
  ): void => {
    const currentFacts = working.workingFacts;
    if (!currentFacts || currentFacts.length === 0) return;
    if (!currentFacts.some((f) => f.defeated !== undefined)) return;
    const ranked = rankWorkingFactsBySalience(
      currentFacts,
      working.episodes,
      nonFactProseForSalience(),
    );
    const stripOrder = [...ranked]
      .reverse()
      .filter((f) => f.defeated !== undefined)
      .map((f) => f.id);
    if (stripOrder.length === 0) return;
    const nextFacts = currentFacts.map((f) => ({ ...f }));
    for (const targetId of stripOrder) {
      if (!stillOver(nextFacts)) break;
      const idx = nextFacts.findIndex((f) => f.id === targetId);
      if (idx < 0 || !nextFacts[idx]!.defeated) continue;
      delete nextFacts[idx]!.defeated;
      working = { ...working, workingFacts: nextFacts };
      built = renderWithBreakdown(working);
      tokenCount = built.breakdown.total;
    }
  };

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
      while (tokenCount > maxCheckpointTokens && iterations++ < 120) {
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
              options?.instinctRankingContext ?? {},
            ).active,
          };
          changed = true;
        } else if (workingFactsEnabled && (working.workingFacts?.length ?? 0) > 0) {
          // Contrastive defeat tails yield before any core Working-Fact claim is evicted.
          if (working.workingFacts!.some((f) => f.defeated !== undefined)) {
            stripContrastiveDefeatTailsWhileOverBudget(() => tokenCount > maxCheckpointTokens);
            if (tokenCount <= maxCheckpointTokens) break;
          }
          // Fallback Working-Fact eviction under severe overall checkpoint pressure:
          // runs only after instincts reach the 8-instinct floor and strictly before
          // absolute-last-resort instinct core tightening (design/03 INV-06).
          const facts = working.workingFacts!;
          const dropId = pickLowestUtilityWorkingFactId(
            facts,
            working.episodes,
            openEpisodeProseForMmr(),
            steeredKeepValueIds,
          );
          const droppedFact = facts.find((f) => f.id === dropId);
          if (droppedFact) recordCapacityEvictedFact(droppedFact);
          const nextFacts = facts.filter((f) => f.id !== dropId);
          wfTrimmed++;
          if (nextFacts.length > 0) {
            working = { ...working, workingFacts: nextFacts };
          } else {
            const { workingFacts: _droppedWf, ...rest } = working;
            void _droppedWf;
            working = rest;
          }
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

  if (workingFactsEnabled) {
    // yieldRank 25: demote cheap file-backed `value` Working Facts to `pointer` before boilerplate
    // compresses or any sole-carrier fact is evicted (design/18 cost-aware gate).
    // Contrastive defeat tails yield ahead of demoting or evicting core fact values (design/25).
    stepsById.set("working-facts-demote-to-pointer", () => {
      stripContrastiveDefeatTailsWhileOverBudget(
        (facts) =>
          tokenCount > maxCheckpointTokens ||
          workingFactsSectionTokens(facts) > maxWorkingFactsTokens,
      );
      const currentFacts = working.workingFacts ?? [];
      if (currentFacts.length === 0) return;
      const ranked = rankWorkingFactsBySalience(
        currentFacts,
        working.episodes,
        nonFactProseForSalience(),
      );
      // Demote lowest-salience cheap-to-dereference `value` facts first, preserving high-salience,
      // high-rederivation / binary-backed, and steered `keepValueFactIds` values inline longest.
      const cheapCandidates = [...ranked].reverse().filter((f) => isCheapPointerDemotable(f));
      const demoteOrder = [
        ...cheapCandidates.filter((f) => !(steeredKeepValueIds?.has(f.id) ?? false)),
        ...cheapCandidates.filter((f) => steeredKeepValueIds?.has(f.id) ?? false),
      ].map((f) => f.id);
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
    // evict lowest net-utility Working Facts (Landlord utility density + MMR redundancy penalty)
    // ONLY when Track 3 exceeds its own `maxWorkingFactsTokens` ceiling; never cannibalize
    // under-cap Working Facts for overall checkpoint pressure ahead of open-narrative/pin/instinct
    // trims (severe overall overflow falls back to `hard-clamp` before instinct core tightening).
    stepsById.set("working-facts-trim-low-salience", () => {
      stripContrastiveDefeatTailsWhileOverBudget(
        (facts) => workingFactsSectionTokens(facts) > maxWorkingFactsTokens,
      );
      let facts = working.workingFacts ? [...working.workingFacts] : [];
      while (
        facts.length > 0 &&
        workingFactsSectionTokens(facts) > maxWorkingFactsTokens
      ) {
        const dropId = pickLowestUtilityWorkingFactId(
          facts,
          working.episodes,
          openEpisodeProseForMmr(),
          steeredKeepValueIds,
        );
        const droppedFact = facts.find((f) => f.id === dropId);
        if (droppedFact) recordCapacityEvictedFact(droppedFact);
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
