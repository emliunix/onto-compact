/**
 * Track 1 Episode lifecycle, decay, closure, anchor ranking, and shared formatting helpers.
 */
import { trimAtBoundary } from "../projection/tokens.js";
import { dedupeUuidPrefixedAnchors } from "../projection/scope-lint.js";
import type {
  EpisodeRecord,
  EpisodeStatus,
  EpisodeTransition,
  PriorEpisodeUpdate,
  SeqRange,
} from "../types.js";

export function collapseOneLine(text: string): string {
  return text.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
}

export function formatSeqRanges(ranges: readonly SeqRange[]): string {
  if (ranges.length === 0) return "none";
  return ranges.map((r) => (r.start === r.end ? `${r.start}` : `${r.start}..${r.end}`)).join(", ");
}


export function sanitizeInline(text: string): string {
  return collapseOneLine(text).replace(/\s*\|\s*/g, " / ").replace(/\s*;+\s*/g, "; ").trim();
}


export function sanitizeRef(text: string): string {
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


export function extractBasicAnchors(text: string): string[] {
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


export function mergeSeqRanges(a: readonly SeqRange[], b: readonly SeqRange[]): SeqRange[] {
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
  /** Optional callback invoked whenever an episode ID is consolidated or compacted into a surviving canonical ID. */
  onEpisodeRemap?: (fromId: string, toId: string) => void;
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

  const pendingRemaps = new Map<string, string>();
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
      pendingRemaps.delete(next.id);
      continue;
    }

    const canonicalId = existing.id;
    const isOverlapConsolidation = canonicalId !== next.id;
    if (isOverlapConsolidation) {
      pendingRemaps.set(next.id, canonicalId);
    }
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
    const older = aIsOlder ? epA : epB;
    const newer = aIsOlder ? epB : epA;
    const compacted = compactTwoEpisodes(older, newer);
    if (older.id !== compacted.id) {
      pendingRemaps.set(older.id, compacted.id);
    }
    if (newer.id !== compacted.id) {
      pendingRemaps.set(newer.id, compacted.id);
    }
    const keepIdx = Math.min(i, j);
    const dropIdx = Math.max(i, j);
    result[keepIdx] = compacted;
    result.splice(dropIdx, 1);
  }

  if (options?.onEpisodeRemap && pendingRemaps.size > 0) {
    const survivingIds = new Set(result.map((e) => e.id));
    for (const fromId of pendingRemaps.keys()) {
      if (survivingIds.has(fromId)) continue;
      let cur = fromId;
      const seen = new Set<string>([cur]);
      while (pendingRemaps.has(cur) && !survivingIds.has(cur)) {
        const next = pendingRemaps.get(cur)!;
        if (seen.has(next)) break;
        seen.add(next);
        cur = next;
      }
      if (cur !== fromId && survivingIds.has(cur)) {
        options.onEpisodeRemap(fromId, cur);
      }
    }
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


export const RULE_STOPWORDS = new Set([
  "the", "and", "for", "with", "when", "that", "this", "from", "into",
  "use", "using", "are", "was", "were", "still", "only", "until",
  "should", "before", "after", "while", "where", "here", "there",
  "have", "has", "had", "does", "did", "can", "may", "will", "would",
  "could", "all", "any", "each", "some", "more", "than", "then", "also",
  "just", "over", "under", "about", "been", "being", "because", "since",
  "within", "between", "through",
]);

export function normalizedRuleTokens(text: string, excludeSet: ReadonlySet<string> = RULE_STOPWORDS): Set<string> {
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
