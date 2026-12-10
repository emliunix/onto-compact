/**
 * Single-sourced round-trip `<compacted-summary>` serializer/parser (`schemaVersion: 2`
 * slim metadata-only manifest + structured Markdown body), legacy `schemaVersion: 1` and
 * `dsh-compaction-basic` / corrupt-manifest fallback, episode lifecycle transitions
 * (`open -> closed -> reopened`), instinct lifecycle (`still_valid | narrowed | superseded`
 * with premise / release-condition retention, supersession audit outside the active list,
 * resurrection guard), cross-chunk consolidation + severity-ranked capacity hygiene
 * (`maxInstincts = 25`), pin scoping (`global` vs `episode`), deterministic applicability
 * evaluation, token breakdown telemetry, and strict shrink invariant guard.
 */
import {
  boundHeadTail,
  estimateFramedSummaryTokens,
  estimateTextTokens,
  trimAtBoundary,
} from "./tokens.js";
import type {
  CheckpointManifest,
  CheckpointTokenBreakdown,
  CompactedCheckpoint,
  EpisodeRecord,
  EpisodeStatus,
  EpisodeTransition,
  InstinctEvictionReason,
  InstinctMergeStats,
  InstinctRecord,
  InstinctScope,
  PinnedConstraint,
  PinnedConstraintScope,
  PriorEpisodeUpdate,
  SeqRange,
  SlimCheckpointManifest,
  SupersededInstinctAudit,
  SupersessionDecision,
} from "./types.js";

const MANIFEST_FENCE_RE = /```json\s+onto-compact-manifest\s*\n([\s\S]*?)\n```/m;
const SUMMARY_WRAPPER_RE = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/m;

/** Bounded number of retired instincts kept for audit in the slim manifest. */
export const MAX_SUPERSEDED_AUDIT_ENTRIES = 12;
/** Bounded number of verbatim mechanism refs rendered per instinct. */
export const MAX_EXACT_REFS_PER_INSTINCT = 3;
/** Bounded number of additional evidence seqs retained per instinct. */
export const MAX_EVIDENCE_SEQS_PER_INSTINCT = 4;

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

export interface ParsedCheckpointResult {
  manifest: CheckpointManifest;
  isLegacyFallback: boolean;
  manifestCorrupt?: boolean;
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

interface ParsedMarkdownSections {
  instinctsById: Map<string, Partial<InstinctRecord>>;
  pinsById: Map<string, string>;
  episodesById: Map<string, { title: string; status: EpisodeStatus; summary: string; anchors: string[]; seqRanges: SeqRange[] }>;
  crossEpisodeDependencies: string[];
  activeNextSteps: string[];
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
  if (recheck.inner) out.recheckWhen = recheck.inner;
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

function parseMarkdownBody(markdownWithoutManifest: string): ParsedMarkdownSections {
  const instinctsById = new Map<string, Partial<InstinctRecord>>();
  const pinsById = new Map<string, string>();
  const episodesById = new Map<
    string,
    { title: string; status: EpisodeStatus; summary: string; anchors: string[]; seqRanges: SeqRange[] }
  >();
  const crossEpisodeDependencies: string[] = [];
  const activeNextSteps: string[] = [];

  const innerMatch = SUMMARY_WRAPPER_RE.exec(markdownWithoutManifest);
  const body = (innerMatch?.[1] ?? markdownWithoutManifest)
    .replace(/<\/?compacted-summary>/g, "")
    .trim();

  type Section = "none" | "instincts" | "pins" | "episodes" | "deps" | "next";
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

    if (trimmed === "## Active Instincts & Constraints") {
      flushPin();
      flushEpisode();
      section = "instincts";
      continue;
    }
    if (
      trimmed === "### Pinned Hard Constraints (Verbatim)" ||
      trimmed.startsWith("### Episode-scoped Constraints")
    ) {
      flushPin();
      flushEpisode();
      section = "pins";
      continue;
    }
    if (trimmed === "## Episodes & Active State") {
      flushPin();
      flushEpisode();
      section = "episodes";
      continue;
    }
    if (trimmed === "### Cross-Episode Dependencies") {
      flushPin();
      flushEpisode();
      section = "deps";
      continue;
    }
    if (trimmed === "### Active Next Steps") {
      flushPin();
      flushEpisode();
      section = "next";
      continue;
    }

    if (section === "instincts") {
      // Matches: - INST-01 [repo/env; seq 2542]: When <trigger> -> <reflex> (Why: <why>) (Applies while: …) (Re-check when: …) (refs: …)
      const m = /^-\s+(?:\*\*)?([^\s*\[]+)(?:\*\*)?\s+\[[^\]]+\]:\s*(.+)$/.exec(trimmed);
      if (m) {
        instinctsById.set(m[1]!, parseInstinctLineRest(m[2]!.trim()));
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
  }

  flushPin();
  flushEpisode();

  return {
    instinctsById,
    pinsById,
    episodesById,
    crossEpisodeDependencies,
    activeNextSteps,
  };
}

/**
 * Parse a prior `<compacted-summary>` (single-sourced slim manifest v2, legacy v1 full manifest,
 * or manifest-less / corrupt `dsh-compaction-basic` text) into a full `CheckpointManifest`.
 * Never throws on malformed/truncated manifest JSON. Older v2 manifests without M2 fields parse
 * cleanly (premise/release condition absent, pins default to `global` scope).
 */
export function parseCheckpoint(text: string): ParsedCheckpointResult {
  const manifestMatch = MANIFEST_FENCE_RE.exec(text);
  let manifestCorrupt = false;

  if (manifestMatch?.[1]) {
    try {
      const parsed = JSON.parse(manifestMatch[1]) as Record<string, unknown>;
      const version = parsed["schemaVersion"];

      if (
        version === 2 &&
        Array.isArray(parsed["episodes"]) &&
        Array.isArray(parsed["instincts"]) &&
        Array.isArray(parsed["pinnedConstraints"])
      ) {
        const slim = parsed as unknown as SlimCheckpointManifest;
        const markdownWithoutManifest = text.replace(MANIFEST_FENCE_RE, "").trim();
        const sections = parseMarkdownBody(markdownWithoutManifest);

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

        const instincts: InstinctRecord[] = slim.instincts.map((meta) => {
          const md = sections.instinctsById.get(meta.id);
          const rec: InstinctRecord = {
            id: meta.id,
            trigger: md?.trigger ?? "",
            reflex: md?.reflex ?? "",
            why: md?.why ?? "",
            scope:
              meta.scope === "user" || meta.scope === "repo/env" ? meta.scope : "session",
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
            rec.evidenceSeqs = meta.evidenceSeqs.filter((s) => typeof s === "number").slice(0, MAX_EVIDENCE_SEQS_PER_INSTINCT);
          }
          return rec;
        });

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
          const scope: PinnedConstraintScope | undefined = meta.scope === "episode" ? "episode" : meta.scope === "global" ? "global" : undefined;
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
                (s) => s && typeof s === "object" && typeof (s as SupersededInstinctAudit).id === "string",
              )
              .slice(0, MAX_SUPERSEDED_AUDIT_ENTRIES)
          : undefined;

        return {
          manifest: {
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
          },
          isLegacyFallback: false,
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

export function decayClosedSummary(
  summary: string,
  seqRanges: readonly SeqRange[],
  maxFirstLineChars = 220,
): string {
  const lines = summary
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("[Closed stub"));
  const firstLine = trimAtBoundary(lines[0] ?? "Closed episode.", maxFirstLineChars);
  const seqStr =
    seqRanges.length > 0
      ? seqRanges.map((r) => `${r.start}..${r.end}`).join(", ")
      : "none";
  return `${firstLine}\n[Closed stub — drill-down seqs: ${seqStr}]`;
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

/**
 * Merge prior episodes with newly summarized episodes and Pass 0 status transitions
 * (`open -> closed -> reopened`).
 * Closed episodes not reopened decay into 2-line stubs with `seq` pointers.
 */
export function mergeEpisodes(
  priorEpisodes: readonly EpisodeRecord[],
  newEpisodes: readonly EpisodeRecord[],
  updates: readonly PriorEpisodeUpdate[],
  currentTurn: number,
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
        anchors: prior.anchors.slice(0, 8),
      });
    } else {
      byId.set(prior.id, { ...prior });
    }
  }

  for (const next of newEpisodes) {
    const existing = byId.get(next.id);
    if (!existing) {
      byId.set(next.id, {
        ...next,
        seqRanges: mergeSeqRanges([], next.seqRanges),
        anchors: [...new Set(next.anchors)],
      });
      continue;
    }

    const transition = updateMap.get(next.id);
    const status =
      transition === "reopened" || next.status === "open"
        ? "open"
        : transition === "closed"
          ? "closed"
          : next.status;

    const mergedSeqs = mergeSeqRanges(existing.seqRanges, next.seqRanges);
    const mergedAnchors = [...new Set([...existing.anchors, ...next.anchors])];
    const priorNote =
      existing.status === "closed" && status === "open"
        ? `[Reopened from closed stub] ${existing.summary.split("\n")[0] ?? ""}\n`
        : "";
    const combinedSummary =
      status === "closed"
        ? decayClosedSummary(next.summary || existing.summary, mergedSeqs)
        : `${priorNote}${next.summary}`.trim();

    const resolvedLastUpdatedTurn =
      next.lastUpdatedTurn > 0
        ? Math.max(existing.lastUpdatedTurn, next.lastUpdatedTurn)
        : status === "open"
          ? Math.max(existing.lastUpdatedTurn, currentTurn)
          : existing.lastUpdatedTurn;

    byId.set(next.id, {
      id: next.id,
      title: next.title || existing.title,
      status,
      summary: combinedSummary,
      anchors: mergedAnchors,
      seqRanges: mergedSeqs,
      lastUpdatedTurn: resolvedLastUpdatedTurn,
    });
  }

  return [...byId.values()];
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
  /\b(credential|secret|tokens?|password|api[_-]?key|privacy|private (?:message|conversation|text|tape)|no message text|message text leaves|never (?:push|force|amend|rebase|commit|print|touch|leak|flash|share|run)|do not (?:push|leak|print|share|echo|copy)|force-push|amend|rebase|mode=ro|forbidden|safety constraint|never flash)\b/i;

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
// Instinct lifecycle: consolidation, applicability, severity, capacity
// ---------------------------------------------------------------------------

function chunkOf(id: string): number | undefined {
  const m = /^INST-C(\d+)-/.exec(id);
  return m ? Number(m[1]) : undefined;
}

function unionBounded(existing: number[] | undefined, incoming: number[] | undefined, anchorSeq: number | undefined): number[] | undefined {
  const all = [...(existing ?? []), ...(incoming ?? [])].filter(
    (s) => typeof s === "number" && Number.isFinite(s) && s !== anchorSeq,
  );
  const uniq = [...new Set(all)].sort((a, b) => a - b).slice(0, MAX_EVIDENCE_SEQS_PER_INSTINCT);
  return uniq.length > 0 ? uniq : undefined;
}

function pickLonger(a: string | undefined, b: string | undefined): string | undefined {
  if (a && b) return b.length > a.length ? b : a;
  return a ?? b;
}

/**
 * Merge two instincts that state the same rule. Keeps the more specific (longer) trigger/reflex/
 * why/premise/release condition, the best scope, every evidence seq, and the union of verified
 * exact refs — so a cross-chunk duplicate never costs a mechanism.
 */
export function mergeInstinctPair(
  existing: InstinctRecord,
  candidate: InstinctRecord,
): InstinctRecord {
  const bestScope: InstinctScope =
    SCOPE_PRIORITY[candidate.scope] >= SCOPE_PRIORITY[existing.scope]
      ? candidate.scope
      : existing.scope;
  const merged: InstinctRecord = {
    ...existing,
    trigger: pickLonger(existing.trigger, candidate.trigger)!,
    reflex: pickLonger(existing.reflex, candidate.reflex)!,
    why: pickLonger(existing.why, candidate.why) ?? existing.why,
    scope: bestScope,
    lastConfirmedTurn: Math.max(existing.lastConfirmedTurn, candidate.lastConfirmedTurn),
  };
  const anchorSeq = candidate.anchorSeq ?? existing.anchorSeq;
  if (anchorSeq !== undefined) {
    merged.anchorSeq = anchorSeq;
    delete merged.provisional;
  } else if (existing.provisional && candidate.provisional) {
    merged.provisional = true;
  } else {
    delete merged.provisional;
  }
  if (candidate.category ?? existing.category) {
    merged.category = (candidate.category ?? existing.category)!;
  }
  const appliesWhile = pickLonger(existing.appliesWhile, candidate.appliesWhile);
  if (appliesWhile) merged.appliesWhile = appliesWhile;
  const recheckWhen = pickLonger(existing.recheckWhen, candidate.recheckWhen);
  if (recheckWhen) merged.recheckWhen = recheckWhen;
  const refs = [...new Set([...(existing.exactRefs ?? []), ...(candidate.exactRefs ?? [])])]
    .filter((r) => r.trim().length > 0)
    .slice(0, MAX_EXACT_REFS_PER_INSTINCT);
  if (refs.length > 0) merged.exactRefs = refs;
  const narrowedCount = Math.max(existing.narrowedCount ?? 0, candidate.narrowedCount ?? 0);
  if (narrowedCount > 0) merged.narrowedCount = narrowedCount;
  // The pre-merge primary anchor becomes evidence so a cross-chunk merge never loses where the
  // rule was first learned.
  const evidence = unionBounded(
    [...(existing.evidenceSeqs ?? []), ...(existing.anchorSeq !== undefined ? [existing.anchorSeq] : [])],
    candidate.evidenceSeqs,
    anchorSeq,
  );
  if (evidence) merged.evidenceSeqs = evidence;
  return merged;
}

function isDuplicateOf(existing: InstinctRecord, candidate: InstinctRecord): boolean {
  const candCombined = `${candidate.trigger} ${candidate.reflex}`;
  return (
    existing.id === candidate.id ||
    triggerSimilarity(existing.trigger, candidate.trigger) >= 0.55 ||
    triggerSimilarity(`${existing.trigger} ${existing.reflex}`, candCombined) >= 0.44
  );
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
}

/**
 * Deterministic retention severity (higher = keep longer). Combines scope priority, generic
 * hard-constraint vocabulary, anchoring, premise/release-condition presence, verified mechanism
 * refs, pin provenance, multi-evidence confirmation, recency, and uniqueness among siblings.
 * Provisional instincts always rank into the lowest band (evicted first by design).
 */
export function instinctSeverityScore(inst: InstinctRecord, ctx: InstinctSeverityContext): number {
  const recency = (5 * inst.lastConfirmedTurn) / Math.max(1, ctx.maxTurn);
  if (inst.provisional) {
    return -1000 + recency + SCOPE_PRIORITY[inst.scope];
  }
  let score = SCOPE_PRIORITY[inst.scope] * 10;
  if (HARD_CONSTRAINT_SEVERITY_RE.test(`${inst.reflex} ${inst.why}`)) score += 6;
  if (inst.anchorSeq !== undefined) score += 4;
  if (inst.appliesWhile) score += 2;
  if (inst.exactRefs && inst.exactRefs.length > 0) score += 2;
  if (inst.anchorSeq !== undefined && ctx.pinnedSeqRanges) {
    if (ctx.pinnedSeqRanges.some((r) => inst.anchorSeq! >= r.start && inst.anchorSeq! <= r.end)) {
      score += 5;
    }
  }
  if ((inst.evidenceSeqs?.length ?? 0) >= 2) score += 3;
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
    const decision = decisionMap.get(prior.id);
    if (!decision || decision.verdict === "still_valid") {
      if (decision) stats.supersession.stillValid++;
      active.push({ ...prior });
    } else if (decision.verdict === "narrowed") {
      stats.supersession.narrowed++;
      const updated: InstinctRecord = {
        ...prior,
        trigger: decision.refinedTrigger ?? prior.trigger,
        reflex: decision.refinedReflex ?? prior.reflex,
        why: decision.refinedWhy ?? prior.why,
        narrowedCount: (prior.narrowedCount ?? 0) + 1,
      };
      const appliesWhile = decision.refinedAppliesWhile ?? prior.appliesWhile;
      if (appliesWhile) updated.appliesWhile = appliesWhile;
      const recheckWhen = decision.refinedRecheckWhen ?? prior.recheckWhen;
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
    if (isResurrectionOfSuperseded(candidate, superseded)) {
      stats.resurrectionBlocked++;
      continue;
    }
    candidates.push({ ...candidate });
  }

  // Deterministic consolidation: candidates among themselves (within/cross chunk), then vs prior.
  const pool: InstinctRecord[] = [...candidates];
  const mergeInto = (targetList: InstinctRecord[], candidate: InstinctRecord, crossChunk: boolean): void => {
    const matchIdx = targetList.findIndex((existing) => isDuplicateOf(existing, candidate));
    if (matchIdx === -1) {
      targetList.push(candidate);
      return;
    }
    targetList[matchIdx] = mergeInstinctPair(targetList[matchIdx]!, candidate);
    stats.dedupMerges++;
    if (crossChunk) stats.dedupMergesCrossChunk++;
    else stats.dedupMergesWithinChunk++;
  };

  const dedupedCandidates: InstinctRecord[] = [];
  for (const cand of pool) {
    const existingChunk = dedupedCandidates.find((e) => isDuplicateOf(e, cand));
    const sameChunk =
      existingChunk !== undefined &&
      chunkOf(existingChunk.id) !== undefined &&
      chunkOf(existingChunk.id) === chunkOf(cand.id);
    mergeInto(dedupedCandidates, cand, !sameChunk);
  }
  for (const cand of dedupedCandidates) {
    mergeInto(active, cand, true);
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
        for (const group of options.consolidationGroups) {
          if (group.length < 2) continue;
          const members = active.filter((i) => group.includes(i.id));
          if (members.length < 2) continue;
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
      } else {
        stats.consolidationRejected = true;
      }
    }
  }

  // Severity-ranked capacity enforcement (never chunk order).
  const evicted: InstinctRecord[] = [];
  if (active.length > maxInstincts) {
    const scored = active.map((item) => ({
      item,
      score: instinctSeverityScore(item, {
        maxTurn: Math.max(1, ...active.map((a) => a.lastConfirmedTurn)),
        siblings: active,
        ...(options.pinnedSeqRanges ? { pinnedSeqRanges: options.pinnedSeqRanges } : {}),
      }),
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
  for (const p of text.match(/(?:~|\/)[\w.@()-]+(?:\/[\w.@()-]+)*/g) ?? []) {
    push("path", p.replace(/[.,;:)"'`]+$/, "").toLowerCase());
  }
  for (const v of text.match(/\b\d+\.\d+(?:\.\d+)?\b/g) ?? []) push("version", v);
  for (const h of text.match(/\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:local|lan|internal|host)\b/gi) ?? []) {
    push("host", h.toLowerCase());
  }
  for (const t of text.match(/#[a-zA-Z0-9_-]+:#[0-9]+|dm:@[a-zA-Z0-9_.-]+(?::#[0-9]+)?|\b#\d+\b/g) ?? []) {
    push("task", t.toLowerCase());
  }
  for (const e of text.match(/\b[A-Z][A-Z0-9_]{3,}\b/g) ?? []) push("env", e);
  return ids;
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
 * Build the slim metadata-only JSON manifest (`schemaVersion: 2`) with zero prose duplication.
 */
export function buildSlimManifest(manifest: CheckpointManifest): SlimCheckpointManifest {
  const out: SlimCheckpointManifest = {
    schemaVersion: 2,
    episodes: manifest.episodes.map((ep) => ({
      id: ep.id,
      status: ep.status,
      title: ep.title,
      seqRanges: ep.seqRanges,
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
  return out;
}

/**
 * Render a `CheckpointManifest` into `<compacted-summary>` with single-sourced
 * structured Markdown (`## Active Instincts & Constraints`, `## Episodes & Active State`)
 * plus the slim metadata-only `onto-compact-manifest` JSON block (`schemaVersion: 2`),
 * guaranteeing `tokenCount <= maxCheckpointTokens`.
 */
export function serializeCheckpoint(
  manifest: CheckpointManifest,
  maxCheckpointTokens = 6_000,
): CompactedCheckpoint {
  const renderWithBreakdown = (
    m: CheckpointManifest,
  ): { rendered: string; slim: SlimCheckpointManifest; breakdown: CheckpointTokenBreakdown } => {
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
        const body = [`When ${trigger} -> ${reflex}`, `(Why: ${why})`];
        if (inst.appliesWhile) body.push(`(Applies while: ${sanitizeInline(inst.appliesWhile)})`);
        if (inst.recheckWhen) body.push(`(Re-check when: ${sanitizeInline(inst.recheckWhen)})`);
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
    if (m.episodes.length === 0) {
      allEpisodeLines.push("- (no episodes)");
    } else {
      for (const ep of m.episodes) {
        const epBlock: string[] = [
          `### ${ep.id} — ${collapseOneLine(ep.title)} (${ep.status}; seq ${formatSeqRanges(ep.seqRanges)})`,
          ep.summary,
        ];
        if (ep.anchors.length > 0) {
          const cleanAnchors = ep.anchors.map((a) => collapseOneLine(a).replace(/\s*\|\s*/g, " / "));
          epBlock.push(`- Anchors: ${cleanAnchors.join(" | ")}`);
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
    const slimJson = JSON.stringify(slim);
    const manifestBlock = ["```json onto-compact-manifest", slimJson, "```"].join("\n");

    const lines: string[] = [
      "<compacted-summary>",
      "## Active Instincts & Constraints",
      ...instinctLines,
    ];
    if (pinLines.length > 0) {
      lines.push("", ...pinLines);
    }
    lines.push("", "## Episodes & Active State", ...allEpisodeLines);
    if (extraLines.length > 0) {
      lines.push(...extraLines);
    }
    lines.push("", manifestBlock, "</compacted-summary>");

    const rendered = lines.join("\n");
    const total = estimateFramedSummaryTokens(rendered);
    const instinctsTok = estimateTextTokens(instinctLines.join("\n"));
    const pinsTok = estimateTextTokens(pinLines.join("\n"));
    const openEpTok = estimateTextTokens(openEpisodeLines.join("\n"));
    const closedEpTok = estimateTextTokens(closedEpisodeLines.join("\n"));
    const manifestTok = estimateTextTokens(manifestBlock);
    const otherTok = Math.max(0, total - (instinctsTok + pinsTok + openEpTok + closedEpTok + manifestTok));

    return {
      rendered,
      slim,
      breakdown: {
        total,
        instincts: instinctsTok,
        pinnedConstraints: pinsTok,
        openEpisodes: openEpTok,
        closedStubs: closedEpTok,
        manifest: manifestTok,
        other: otherTok,
      },
    };
  };

  let working: CheckpointManifest = {
    schemaVersion: 2,
    episodes: manifest.episodes.map((e) => ({
      ...e,
      title: collapseOneLine(e.title),
      anchors: e.anchors.map((a) => collapseOneLine(a).replace(/\s*\|\s*/g, " / ")),
    })),
    instincts: manifest.instincts.map((i) => ({
      ...i,
      trigger: collapseOneLine(i.trigger).replace(/^when\s+/i, ""),
      reflex: collapseOneLine(i.reflex).replace(/^do\s+(?!not\b)/i, ""),
      why: collapseOneLine(i.why).replace(/^because\s+/i, ""),
      ...(i.appliesWhile ? { appliesWhile: sanitizeInline(i.appliesWhile) } : {}),
      ...(i.recheckWhen ? { recheckWhen: sanitizeInline(i.recheckWhen) } : {}),
      ...(i.exactRefs ? { exactRefs: i.exactRefs.map((r) => sanitizeRef(r)).slice(0, MAX_EXACT_REFS_PER_INSTINCT) } : {}),
    })),
    pinnedConstraints: manifest.pinnedConstraints.map((p) => ({ ...p })),
    ...(manifest.crossEpisodeDependencies
      ? { crossEpisodeDependencies: deduplicateBullets(manifest.crossEpisodeDependencies, 10) }
      : {}),
    ...(manifest.activeNextSteps
      ? { activeNextSteps: deduplicateBullets(manifest.activeNextSteps, 8) }
      : {}),
    ...(manifest.supersededInstincts
      ? { supersededInstincts: manifest.supersededInstincts.slice(0, MAX_SUPERSEDED_AUDIT_ENTRIES) }
      : {}),
  };

  let built = renderWithBreakdown(working);
  let tokenCount = built.breakdown.total;

  // Progressive, priority-ordered budget enforcement: guarantee `tokenCount <= maxCheckpointTokens`
  // while preserving open episode details, full instincts, and crisp pinned constraints first.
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
                anchors: ep.anchors.slice(0, 8),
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
                anchors: ep.anchors.slice(0, 5),
              }
            : ep,
        ),
      };
    },
    // Step 3: Cap verbose pinned constraints cleanly (keep highest-confidence pins concise).
    () => {
      working = {
        ...working,
        pinnedConstraints: working.pinnedConstraints.slice(0, 5).map((p) => {
          const b = boundHeadTail(p.text, 100, p.seq);
          return { ...p, text: b.text, tokenCount: b.tokenCount, truncated: p.truncated || b.truncated };
        }),
      };
    },
    // Step 4: Gently tighten open episodes (still preserving full instincts intact).
    () => {
      working = {
        ...working,
        episodes: working.episodes.map((ep) =>
          ep.status === "open"
            ? {
                ...ep,
                summary: boundHeadTail(ep.summary, 280).text,
                anchors: ep.anchors.slice(0, 28),
              }
            : ep,
        ),
      };
    },
    // Step 5: Tighter open episodes & gently boundary-trimmed instincts only if still over budget.
    () => {
      working = {
        ...working,
        episodes: working.episodes.map((ep) => ({
          ...ep,
          summary:
            ep.status === "closed"
              ? decayClosedSummary(ep.summary, ep.seqRanges, 100)
              : boundHeadTail(ep.summary, 200).text,
          anchors: ep.anchors.slice(0, ep.status === "closed" ? 4 : 24),
        })),
        instincts: working.instincts.map((inst) => ({
          ...inst,
          trigger: trimAtBoundary(inst.trigger, 135),
          reflex: trimAtBoundary(inst.reflex, 210),
          why: trimAtBoundary(inst.why, 145),
          ...(inst.appliesWhile ? { appliesWhile: trimAtBoundary(inst.appliesWhile, 120) } : {}),
          ...(inst.recheckWhen ? { recheckWhen: trimAtBoundary(inst.recheckWhen, 110) } : {}),
          ...(inst.exactRefs ? { exactRefs: inst.exactRefs.slice(0, 2) } : {}),
        })),
      };
    },
    // Step 6: Final hard budget clamp so tokenCount <= maxCheckpointTokens is guaranteed.
    // Drop the cheapest M2 additions first (refs -> tightened premise -> lowest-value episode pin)
    // before touching episode narratives or evicting instincts.
    () => {
      // Every branch below strictly reduces the rendered size or the item count; the cap is a
      // safety net so a future idempotent branch can never spin (see `collapseClosedStub`).
      let iterations = 0;
      while (tokenCount > maxCheckpointTokens && iterations++ < 60) {
        let changed = false;
        if (working.instincts.some((i) => (i.exactRefs?.length ?? 0) > 0)) {
          working = { ...working, instincts: working.instincts.map((i) => ({ ...i, exactRefs: [] })) };
          changed = true;
        } else if (
          working.instincts.some(
            (i) => (i.appliesWhile?.length ?? 0) > 70 || (i.recheckWhen?.length ?? 0) > 70,
          )
        ) {
          working = {
            ...working,
            instincts: working.instincts.map((i) => ({
              ...i,
              ...(i.appliesWhile ? { appliesWhile: trimAtBoundary(i.appliesWhile, 70) } : {}),
              ...(i.recheckWhen ? { recheckWhen: trimAtBoundary(i.recheckWhen, 70) } : {}),
            })),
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
        } else if (working.instincts.length > 12) {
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
        }
        if (!changed) break;
        built = renderWithBreakdown(working);
        tokenCount = built.breakdown.total;
      }
    },
  ];

  for (const step of trimSteps) {
    if (tokenCount <= maxCheckpointTokens) break;
    step();
    built = renderWithBreakdown(working);
    tokenCount = built.breakdown.total;
  }

  return {
    renderedText: built.rendered,
    manifest: working,
    slimManifest: built.slim,
    tokenCount,
    tokenBreakdown: built.breakdown,
  };
}
