/**
 * Compaction JSON extraction, truncation repair, and Pass-0 / Pass-2 / Pass-3 response parsers.
 */
import { boundHeadTail, trimAtBoundary } from "../projection/tokens.js";
import { declaresUniversalityInScopeField, dedupeUuidPrefixedAnchors } from "../projection/scope-lint.js";
import {
  MAX_APPLIES_WHILE_CHARS,
  MAX_RECHECK_WHEN_CHARS,
  orderAnchorsByDistinctiveness,
} from "../memory/index.js";
import { sanitizeEpisodeMenu } from "../jev/heuristic.js";
import type {
  BorderlineCard,
  CacheLifecyclePolicy,
  CacheState,
  CheckpointManifest,
  CompactionKnobBudgetProfile,
  CompactionKnobs,
  EpisodeDefinition,
  EpisodeRecord,
  EpisodeTransition,
  ExtraNoteRecord,
  InstinctRecord,
  InstinctScope,
  Pass0Ontology,
  Pass3Delta,
  PinnedConstraint,
  PriorEpisodeUpdate,
  ProjectedSpan,
  ReDerivationTier,
  SeqRange,
  StepCard,
  WorkingFactEpistemicStatus,
  WorkingFactKind,
  WorkingFactRecord,
} from "../types.js";

export function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)\n?```/m.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    const repaired = repairTruncatedJsonObject(candidate.slice(start, end + 1));
    if (repaired) return repaired;
    return undefined;
  }
}

/**
 * Deterministic salvage for a model response truncated at the output-token cap:
 * the tail dies mid-token, so the strict parse fails even when most of the
 * synthesis arrived intact. The repair walks back to the last fully closed
 * array element boundary and re-balances open brackets and braces. Anything
 * semantically incomplete that survives the syntax fix is dropped downstream
 * by the pass-2 shape validation, so the repair can only widen what strict
 * parsing already accepted as structured output — never invent content.
 */
export function repairTruncatedJsonObject(
  fragment: string,
): Record<string, unknown> | undefined {
  const closingPositions: number[] = [];
  for (let i = fragment.length - 1; i >= 1 && closingPositions.length < 60; i--) {
    if (fragment[i] === "}" || fragment[i] === "]") closingPositions.push(i + 1);
  }
  for (const cut of closingPositions) {
    const prefix = fragment.slice(0, cut).replace(/,\s*$/, "");
    let inString = false;
    let escaped = false;
    const openers: string[] = [];
    let balanced = true;
    for (const c of prefix) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inString) {
        if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === "{" || c === "[") {
        openers.push(c);
      } else if (c === "}" || c === "]") {
        const want = c === "}" ? "{" : "[";
        if (openers.pop() !== want) {
          balanced = false;
          break;
        }
      }
    }
    if (!balanced || inString) continue;
    const closers = [...openers]
      .reverse()
      .map((c) => (c === "{" ? "}" : "]"))
      .join("");
    try {
      const parsed = JSON.parse(prefix + closers) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export function buildFallbackOntology(
  span: ProjectedSpan,
  priorEpisodes: readonly EpisodeRecord[],
  cacheState: CacheState,
): Pass0Ontology {
  const turns = span.turnOutline;
  const bucketCount = Math.max(3, Math.min(6, Math.ceil(turns.length / 3)));
  const perBucket = Math.max(1, Math.ceil(turns.length / bucketCount));
  const episodes: EpisodeDefinition[] = [];

  for (let i = 0; i < bucketCount; i++) {
    const slice = turns.slice(i * perBucket, (i + 1) * perBucket);
    if (slice.length === 0) continue;
    const firstTurn = slice[0]!.turn;
    const lastTurn = slice[slice.length - 1]!.turn;
    const hint = slice
      .map((t) => t.userExcerpt.slice(0, 80))
      .join("; ")
      .slice(0, 180);
    episodes.push({
      id: `ep-turns-${firstTurn}-${lastTurn}`,
      title: `Turns ${firstTurn}-${lastTurn} Work`,
      inclusionCriteria: `Work spanning turns ${firstTurn}..${lastTurn}: ${hint}`,
      status: i === bucketCount - 1 ? "open" : "closed",
    });
  }

  return {
    episodes: sanitizeEpisodeMenu(episodes),
    priorEpisodeUpdates: priorEpisodes.map((e) => ({
      id: e.id,
      status: e.status,
    })),
    instinctGuidance:
      "Capture explicit user directives/corrections, runtime/build/ABI/tool traps, repo/harness quirks, and environment/safety boundaries (plus approval or collaboration norms only when explicitly evidenced) with their causal why.",
    cacheState,
  };
}

export function parsePass0Ontology(
  rawText: string,
  span: ProjectedSpan,
  priorEpisodes: readonly EpisodeRecord[],
  cacheState: CacheState,
): Pass0Ontology {
  const parsed = extractJsonObject(rawText);
  if (!parsed || !Array.isArray(parsed["episodes"])) {
    return buildFallbackOntology(span, priorEpisodes, cacheState);
  }

  const episodesById = new Map<string, EpisodeDefinition>();
  for (const item of parsed["episodes"]) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec["id"] ?? "").trim();
    const title = String(rec["title"] ?? id).trim();
    const inclusionCriteria = String(
      rec["inclusionCriteria"] ?? rec["criteria"] ?? title,
    ).trim();
    const rawStatus = String(rec["status"] ?? "open").toLowerCase();
    const status: EpisodeTransition =
      rawStatus === "closed" || rawStatus === "reopened" ? rawStatus : "open";
    if (id.length > 0 && id.toLowerCase() !== "noise" && title.toLowerCase() !== "noise") {
      const existing = episodesById.get(id);
      if (!existing) {
        episodesById.set(id, { id, title, inclusionCriteria, status });
      } else {
        if (
          inclusionCriteria.length > 0 &&
          !existing.inclusionCriteria.includes(inclusionCriteria)
        ) {
          existing.inclusionCriteria = `${existing.inclusionCriteria}; ${inclusionCriteria}`;
        }
        if (existing.status === "closed" && status !== "closed") {
          existing.status = status;
        }
      }
    }
  }

  const sanitized = sanitizeEpisodeMenu([...episodesById.values()]);
  const priorEpisodeUpdates: PriorEpisodeUpdate[] = [];
  if (Array.isArray(parsed["priorEpisodeUpdates"])) {
    for (const item of parsed["priorEpisodeUpdates"]) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = String(rec["id"] ?? "").trim();
      const rawStatus = String(rec["status"] ?? "open").toLowerCase();
      if (!id) continue;
      const status: EpisodeTransition =
        rawStatus === "closed" || rawStatus === "reopened" ? rawStatus : "open";
      const update: PriorEpisodeUpdate = { id, status };
      if (typeof rec["reason"] === "string") update.reason = rec["reason"];
      priorEpisodeUpdates.push(update);
    }
  }

  const instinctGuidance =
    typeof parsed["instinctGuidance"] === "string" && parsed["instinctGuidance"].trim().length > 0
      ? parsed["instinctGuidance"].trim()
      : "Capture user corrections, runtime/tool/repo traps, conditional tradeoffs, approval gates, and collaboration norms with exact seq anchors and causal mechanisms.";

  return {
    episodes: sanitized,
    priorEpisodeUpdates,
    instinctGuidance,
    cacheState,
  };
}

export function isTruncatedFragment(token: string): boolean {
  return token.includes("...") || token.endsWith("..") || token.length < 4;
}

/**
 * Extract generic high-signal technical anchors (hashes, paths, branches, task IDs, digests)
 * from a step card so Pass 2 cheap-model truncation never hides exact identifiers.
 */
export function extractGenericCardIdentifiers(card: StepCard): string[] {
  const blob = [
    ...card.userExcerpts.map((u) => u.fullText),
    card.assistantText,
    ...card.toolCalls.map((t) => t.rawArguments),
    ...card.ptcDispatches.map((p) => `${p.rawArguments ?? ""}\n${p.fullOutput}`),
    ...card.toolOutputs.map((o) => o.fullText),
  ].join("\n");

  const ids = new Set<string>();
  for (const s of (blob.match(/\b[0-9a-f]{64}\b/g) ?? []).slice(0, 3)) {
    ids.add(`sha256:${s}`);
  }
  for (const h of (blob.match(/\b[0-9a-f]{7,40}\b/g) ?? []).slice(0, 12)) {
    if (/[a-f]/.test(h) && /[0-9]/.test(h)) ids.add(h);
  }
  for (const p of (blob.match(/(?:\/[\w.@:-]+){2,}/g) ?? []).slice(0, 8)) {
    if (!isTruncatedFragment(p)) ids.add(p);
  }
  for (const b of (blob.match(/\btask\/[a-zA-Z0-9._/-]+|#[a-zA-Z0-9_-]+:\S+|#[0-9]+\b/g) ?? []).slice(0, 8)) {
    if (!isTruncatedFragment(b)) ids.add(b);
  }
  return [...ids].slice(0, 14);
}

/**
 * Format rich step-card material for Cold Pass 2 episode summarization or instinct distillation,
 * dynamically sizing per-card budget so EVERY card from start to end of the bucket is included
 * (never cutting off the final deliverable/handover tail of a long episode, and preserving full
 * bounded PTC `rawArguments` for writes, task replies, and subagent prompts!).
 *
 * `mode: "instinct"` (M2) widens the per-surface bounds, preserves rule-bearing lines when a long
 * output must be truncated, renders direct tool-call arguments (e.g. `write`/`edit` content), and
 * surfaces the card's constraint / scope-premise hints so the distiller sees every rule a card
 * carries — not only the head of its first payload.
 */

export function extractRegexAnchorsFromCards(cards: readonly StepCard[]): string[] {
  const anchors = new Set<string>();
  const worktreeRoots: string[] = [];
  const branches: string[] = [];
  const sha256s: string[] = [];
  const urls: string[] = [];
  const uris: string[] = [];
  const filePaths: string[] = [];
  for (const card of cards) {
    // Only scan non-truncated full payloads (never `argsPreview`!) so truncated `...` paths never leak into anchors.
    const blob = [
      ...card.userExcerpts.map((u) => u.fullText),
      card.assistantText,
      ...card.toolCalls.map((t) => t.rawArguments),
      ...card.ptcDispatches.map((p) => `${p.rawArguments ?? ""}\n${p.fullOutput}`),
      ...card.toolOutputs.map((o) => o.fullText),
    ].join("\n");

    for (const s of (blob.match(/\b[0-9a-f]{64}\b/g) ?? []).slice(0, 4)) sha256s.push(`sha256:${s}`);
    for (const w of (blob.match(/\/(?:tmp|var\/tmp)\/[a-zA-Z0-9._-]+/g) ?? []).slice(0, 6)) {
      const clean = w.replace(/[.,;:)"'`]+$/, "");
      if (!isTruncatedFragment(clean)) worktreeRoots.push(clean);
    }
    for (const br of (blob.match(/task\/[a-zA-Z0-9._/-]+/g) ?? []).slice(0, 4)) {
      const clean = br.replace(/[.,;:)"'`]+$/, "");
      if (!isTruncatedFragment(clean)) branches.push(clean);
    }
    // M2 exact mechanisms: proxied URLs with explicit port, `file:` / query URIs (e.g. read-only
    // DB opens), and absolute paths with a file extension — the identifiers a cheap summarizer
    // most often softens into a bare directory.
    for (const u of (blob.match(/\bhttps?:\/\/[\w.-]+:\d+(?:\/[\w./-]*)?/g) ?? []).slice(0, 2)) {
      urls.push(u.replace(/[.,;:)"'`]+$/, ""));
    }
    for (const u of (blob.match(/\bfile:[^\s"'`)\\]+/g) ?? []).slice(0, 2)) {
      uris.push(u.replace(/[.,;:)"'`]+$/, ""));
    }
    for (const p of (
      blob.match(/(?:\/[\w.@-]+){2,}\.[a-z0-9]{1,8}(?:\?[a-z0-9_]+=[a-z0-9_]+)?/g) ?? []).slice(0, 6)
    ) {
      const clean = p.replace(/[.,;:)"'`]+$/, "");
      if (!isTruncatedFragment(clean) && !clean.includes("...")) filePaths.push(clean);
    }
  }
  // Priority order keeps the highest-signal exact identifiers first; later stages bound the list.
  for (const s of sha256s) anchors.add(s);
  for (const w of worktreeRoots) anchors.add(w);
  for (const b of branches) anchors.add(b);
  for (const u of urls.slice(0, 3)) anchors.add(u);
  for (const u of uris.slice(0, 3)) anchors.add(u);
  for (const p of filePaths.slice(0, 8)) anchors.add(p);
  return [...anchors].slice(0, 24);
}

export function computeSeqRanges(cards: readonly StepCard[]): SeqRange[] {
  if (cards.length === 0) return [];
  const sorted = [...cards].sort((a, b) => a.seqRange.start - b.seqRange.start);
  const ranges: SeqRange[] = [];
  for (const c of sorted) {
    const prev = ranges[ranges.length - 1];
    if (prev && c.seqRange.start <= prev.end + 15) {
      prev.end = Math.max(prev.end, c.seqRange.end);
    } else {
      ranges.push({ start: c.seqRange.start, end: c.seqRange.end });
    }
  }
  return ranges;
}

/**
 * WS8a rollback (k=3 arbitration, `worklog/evidence/ac193334/l2-ws6/arbitration-k3.md`):
 * a short closed episode whose entire content is one decision-carrying event is exempt from
 * one-line collapsing — collapsing it to a bare pointer erases the operative decision the
 * checkpoint is the only resident of. Long closed episodes stay one-line pointers. The same
 * predicate governs the deterministic decay in `decayClosedSummary` (seq ranges only, since
 * card counts do not survive into the checkpoint merge path).
 */
export function isSmallClosedEpisode(seqRanges: readonly SeqRange[]): boolean {
  const totalSeqs = seqRanges.reduce((n, r) => n + (r.end - r.start + 1), 0);
  return seqRanges.length <= 2 && totalSeqs <= 12;
}

export function parseEpisodeSummaryResponse(
  rawText: string,
  def: EpisodeDefinition,
  bucketCards: readonly StepCard[],
  validEpisodeIds?: ReadonlySet<string>,
): {
  episode: EpisodeRecord;
  crossEpisodeDependencies: string[];
  activeNextSteps: string[];
  extraNotes: ExtraNoteRecord[];
  workingFacts: WorkingFactRecord[];
} {
  const parsed = extractJsonObject(rawText);
  const maxTurn = bucketCards.reduce((m, c) => Math.max(m, c.turn), 0);
  const seqRanges = computeSeqRanges(bucketCards);
  const defaultSeq = bucketCards[bucketCards.length - 1]?.seqRange.start ?? 0;
  const regexAnchors = extractRegexAnchorsFromCards(bucketCards);

  if (!parsed) {
    return {
      episode: {
        id: def.id,
        title: def.title,
        status: def.status === "closed" ? "closed" : "open",
        summary: boundHeadTail(rawText.trim() || def.inclusionCriteria, 220).text,
        anchors: regexAnchors,
        seqRanges,
        lastUpdatedTurn: maxTurn,
      },
      crossEpisodeDependencies: [],
      activeNextSteps: [],
      extraNotes: [],
      workingFacts: [],
    };
  }

  const rawStatus = String(parsed["status"] ?? def.status).toLowerCase();
  const status = rawStatus === "closed" ? "closed" : "open";
  const summary =
    typeof parsed["summary"] === "string" && parsed["summary"].trim().length > 0
      ? parsed["summary"].trim()
      : def.inclusionCriteria;
  const llmAnchors = Array.isArray(parsed["anchors"])
    ? parsed["anchors"]
        .map((a) => String(a).trim())
        .filter((a) => a.length > 0 && !isTruncatedFragment(a))
    : [];
  const crossEpisodeDependencies = Array.isArray(parsed["crossEpisodeDependencies"])
    ? parsed["crossEpisodeDependencies"].map((s) => String(s).trim()).filter(Boolean)
    : [];
  const activeNextSteps = Array.isArray(parsed["activeNextSteps"])
    ? parsed["activeNextSteps"].map((s) => String(s).trim()).filter(Boolean)
    : [];

  // Deduplicate redundant short hex prefixes when the full 40-char SHA is already present,
  // and (iteration-3) bare hex truncations when the full dashed UUID is co-listed — the
  // general SHA rule missed dashed UUIDs because 36 chars isn't the 40-hex shape.
  const combinedAnchors = dedupeUuidPrefixedAnchors(
    orderAnchorsByDistinctiveness([...new Set([...llmAnchors, ...regexAnchors])]),
  );
  const fullHexes = combinedAnchors.filter((a) => /^[0-9a-f]{40}$/i.test(a));
  const cleanAnchors = combinedAnchors
    .filter((a) => {
      if (/^[0-9a-f]{7,12}$/i.test(a) && fullHexes.some((f) => f.toLowerCase().startsWith(a.toLowerCase()))) {
        return false;
      }
      return true;
    })
    .slice(0, 28);

  return {
    episode: {
      id: def.id,
      title:
        typeof parsed["title"] === "string" && parsed["title"].trim()
          ? parsed["title"].trim()
          : def.title,
      status,
      summary,
      anchors: cleanAnchors,
      seqRanges,
      lastUpdatedTurn: maxTurn,
    },
    crossEpisodeDependencies,
    activeNextSteps,
    extraNotes: parseExtraNoteItems(parsed["extraNotes"], maxTurn),
    workingFacts: parseWorkingFactItems(
      parsed["workingFacts"],
      def.id,
      defaultSeq,
      maxTurn,
      validEpisodeIds && validEpisodeIds.size > 0 ? validEpisodeIds : new Set([def.id]),
    ),
  };
}

export function parseWorkingFactItems(
  raw: unknown,
  defaultEpisodeId: string | undefined,
  defaultSeq: number,
  turn: number,
  validEpisodeIds?: ReadonlySet<string>,
): WorkingFactRecord[] {
  if (!Array.isArray(raw)) return [];
  const validKinds = new Set<WorkingFactKind>(["value", "pointer"]);
  const validStatuses = new Set<WorkingFactEpistemicStatus>([
    "verified",
    "measured",
    "derived",
    "falsified",
    "hypothesis",
  ]);
  const validTiers = new Set<ReDerivationTier>(["high", "medium", "low"]);
  const out: WorkingFactRecord[] = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const subject = String(rec["subject"] ?? "").replace(/\s+/g, " ").trim();
    const claim = String(rec["claim"] ?? "").replace(/\s+/g, " ").trim();
    if (!subject || !claim) continue;
    const rawKind = String(rec["kind"] ?? "value").toLowerCase() as WorkingFactKind;
    const kind: WorkingFactKind = validKinds.has(rawKind) ? rawKind : "value";
    const location =
      typeof rec["location"] === "string" && rec["location"].trim().length > 0
        ? rec["location"].replace(/\s+/g, " ").trim()
        : undefined;
    const rawStatus = String(rec["epistemicStatus"] ?? "derived").toLowerCase() as WorkingFactEpistemicStatus;
    const epistemicStatus: WorkingFactEpistemicStatus = validStatuses.has(rawStatus)
      ? rawStatus
      : "derived";
    const verifyHandle =
      typeof rec["verifyHandle"] === "string" && rec["verifyHandle"].trim().length > 0
        ? rec["verifyHandle"].replace(/\s+/g, " ").trim()
        : undefined;
    const sourceSeq =
      typeof rec["sourceSeq"] === "number" && Number.isFinite(rec["sourceSeq"])
        ? rec["sourceSeq"]
        : typeof rec["anchorSeq"] === "number" && Number.isFinite(rec["anchorSeq"])
          ? rec["anchorSeq"]
          : defaultSeq;
    const enforceValidEpisodes = validEpisodeIds !== undefined;
    const rawProducedBy =
      typeof rec["producedByEpisode"] === "string" && rec["producedByEpisode"].trim().length > 0
        ? rec["producedByEpisode"].trim()
        : undefined;
    const producedByEpisode =
      rawProducedBy !== undefined && (!enforceValidEpisodes || validEpisodeIds.has(rawProducedBy))
        ? rawProducedBy
        : defaultEpisodeId;
    const rawActiveFor = Array.isArray(rec["activeForEpisodes"])
      ? rec["activeForEpisodes"].map((e) => String(e).trim()).filter(Boolean)
      : undefined;
    let activeForEpisodes: string[] | undefined;
    if (rawActiveFor === undefined) {
      activeForEpisodes = producedByEpisode ? [producedByEpisode] : undefined;
    } else if (rawActiveFor.length === 0) {
      // Explicit empty array (`[]`) preserves global/unbound consumer semantics.
      activeForEpisodes = undefined;
    } else {
      const filteredActiveFor = Array.from(
        new Set(
          enforceValidEpisodes
            ? rawActiveFor.filter((e) => validEpisodeIds.has(e))
            : rawActiveFor,
        ),
      );
      activeForEpisodes =
        filteredActiveFor.length > 0
          ? filteredActiveFor
          : producedByEpisode
            ? [producedByEpisode]
            : undefined;
    }
    const rawTier = String(rec["reDerivationTier"] ?? "").toLowerCase() as ReDerivationTier;
    const reDerivationTier = validTiers.has(rawTier) ? rawTier : undefined;
    const supersedesId =
      typeof rec["supersedesId"] === "string" && rec["supersedesId"].trim().length > 0
        ? rec["supersedesId"].trim()
        : undefined;
    out.push({
      id: "FACT-00",
      subject,
      kind: kind === "pointer" && !location ? "value" : kind,
      claim,
      ...(location !== undefined ? { location } : {}),
      epistemicStatus,
      ...(verifyHandle !== undefined ? { verifyHandle } : {}),
      sourceSeq,
      ...(producedByEpisode !== undefined ? { producedByEpisode } : {}),
      ...(activeForEpisodes && activeForEpisodes.length > 0 ? { activeForEpisodes } : {}),
      ...(supersedesId !== undefined ? { supersedesId } : {}),
      ...(reDerivationTier !== undefined ? { reDerivationTier } : {}),
      lastConfirmedTurn: turn,
    });
  }
  return out;
}

export function parseExtraNoteItems(raw: unknown, turn: number): ExtraNoteRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: ExtraNoteRecord[] = [];
  for (const item of raw.slice(0, 4)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const topic = String(rec["topic"] ?? "").replace(/\s+/g, " ").trim();
    const content = String(rec["content"] ?? "").replace(/\s+/g, " ").trim();
    if (!topic || !content) continue;
    const anchorSeq =
      typeof rec["anchorSeq"] === "number" && Number.isFinite(rec["anchorSeq"])
        ? rec["anchorSeq"]
        : undefined;
    out.push({
      id: "NOTE-00",
      topic,
      content,
      ...(anchorSeq !== undefined ? { anchorSeq } : {}),
      lastConfirmedTurn: turn,
    });
  }
  return out;
}

/** Full searchable payload of a card, used to verify that model-emitted `exactRefs` are verbatim. */
export function cardPayloadBlob(card: StepCard): string {
  return [
    ...card.userExcerpts.map((u) => u.fullText),
    card.assistantText,
    ...card.toolCalls.map((t) => t.rawArguments),
    ...card.ptcDispatches.map((p) => `${p.rawArguments ?? ""}\n${p.fullOutput}`),
    ...card.toolOutputs.map((o) => o.fullText),
  ].join("\n");
}

export interface ExactRefVerification {
  verified: string[];
  rejected: number;
}

/**
 * M2 mechanism fidelity: keep only `exactRefs` that appear VERBATIM in the anchored card's
 * payload (so a mechanism — command, URI, path, version — is never model-invented), bounded to
 * three per instinct. When no card resolves for the anchor, refs are kept as-is (the anchor may
 * live outside the current span) but counted as unverified only when they look truncated.
 */
export function verifyExactRefs(
  refs: unknown,
  anchoredCard: StepCard | undefined,
): ExactRefVerification {
  if (!Array.isArray(refs)) return { verified: [], rejected: 0 };
  const list = refs
    .map((r) => (typeof r === "string" ? r.trim() : ""))
    .filter((r) => r.length > 0 && r.length <= 200);
  if (list.length === 0) return { verified: [], rejected: 0 };
  if (!anchoredCard) {
    const ok = list.filter((r) => !r.includes("...") && !r.includes("…"));
    return { verified: [...new Set(ok)].slice(0, 3), rejected: list.length - ok.length };
  }
  const blob = cardPayloadBlob(anchoredCard);
  const norm = (t: string): string => t.replace(/\s+/g, " ").trim();
  const blobNorm = norm(blob);
  const verified: string[] = [];
  let rejected = 0;
  for (const r of list) {
    const rn = norm(r);
    const hit = blob.includes(r) || blobNorm.includes(rn) || blob.includes(rn.replace(/^["'`]|["'`]$/g, ""));
    if (hit) verified.push(r);
    else rejected++;
  }
  return { verified: [...new Set(verified)].slice(0, 3), rejected };
}

export function parseInstinctItems(
  rawItems: unknown,
  defaultTurn: number,
  idPrefix: string,
  seqToTurn?: (seq: number) => number | undefined,
  seqToCard?: (seq: number) => StepCard | undefined,
  refStats?: { verified: number; rejected: number },
): InstinctRecord[] {
  if (!Array.isArray(rawItems)) return [];
  const records: InstinctRecord[] = [];
  let idx = 0;
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const trigger = String(rec["trigger"] ?? "").trim();
    const reflex = String(rec["reflex"] ?? "").trim();
    const why = String(rec["why"] ?? "").trim();
    if (!trigger || !reflex) continue;

    idx++;
    const rawScope = String(rec["scope"] ?? "session").toLowerCase();
    const scope: InstinctScope =
      rawScope === "user" || rawScope === "repo/env" ? rawScope : "session";
    const anchorSeq =
      typeof rec["anchorSeq"] === "number" && Number.isFinite(rec["anchorSeq"])
        ? rec["anchorSeq"]
        : typeof rec["seq"] === "number" && Number.isFinite(rec["seq"])
          ? rec["seq"]
          : undefined;
    const id = `${idPrefix}-${String(idx).padStart(2, "0")}`;
    const resolvedTurn =
      (anchorSeq !== undefined ? seqToTurn?.(anchorSeq) : undefined) ?? defaultTurn;

    const entry: InstinctRecord = {
      id,
      trigger,
      reflex,
      why: why || "Observed in session evidence.",
      scope,
      lastConfirmedTurn: resolvedTurn,
    };
    // Iteration-2 scope lint: a schema-side universality declaration is preserved so the
    // post-Pass-2 ingress lint can fold it into the sentence as the exact marker — the
    // marker must live in the line text, not the scope metadata, to satisfy INV-03.
    if (declaresUniversalityInScopeField(rawScope)) {
      entry.scopeUniversalDeclared = true;
    }
    if (anchorSeq !== undefined) {
      entry.anchorSeq = anchorSeq;
    } else if (rec["provisional"] === true || idPrefix === "INST-H2") {
      entry.provisional = true;
    }
    if (typeof rec["category"] === "string" && rec["category"].trim()) {
      entry.category = rec["category"].trim();
    }
    // M2 anti-dogma: premise / release condition are kept as written (collapsed to one line).
    const appliesWhile = String(rec["appliesWhile"] ?? rec["premise"] ?? "").replace(/\s+/g, " ").trim();
    if (appliesWhile && !/^(?:n\/a|none|-|unscoped|always applies)\??$/i.test(appliesWhile)) {
      entry.appliesWhile = trimAtBoundary(appliesWhile, MAX_APPLIES_WHILE_CHARS);
    }
    const recheckWhen = String(rec["recheckWhen"] ?? rec["releaseCondition"] ?? "").replace(/\s+/g, " ").trim();
    if (recheckWhen && !/^(?:n\/a|none|-|never)\??$/i.test(recheckWhen)) {
      entry.recheckWhen = trimAtBoundary(recheckWhen, MAX_RECHECK_WHEN_CHARS);
    }
    // M2 mechanism fidelity: verbatim refs verified against the anchored card payload.
    const refs = verifyExactRefs(rec["exactRefs"], anchorSeq !== undefined ? seqToCard?.(anchorSeq) : undefined);
    if (refs.verified.length > 0) entry.exactRefs = refs.verified;
    if (refStats) {
      refStats.verified += refs.verified.length;
      refStats.rejected += refs.rejected;
    }
    records.push(entry);
  }
  return records;
}

export function parseInstinctsResponse(
  rawText: string,
  defaultTurn: number,
  chunkIdx = 0,
  seqToTurn?: (seq: number) => number | undefined,
  seqToCard?: (seq: number) => StepCard | undefined,
  refStats?: { verified: number; rejected: number },
): InstinctRecord[] {
  const parsed = extractJsonObject(rawText);
  if (!parsed) return [];
  return parseInstinctItems(
    parsed["instincts"],
    defaultTurn,
    `INST-C${chunkIdx + 1}`,
    seqToTurn,
    seqToCard,
    refStats,
  );
}

/**
 * Inspect an LLM JSON output (Hot Pass 2 or Pass 3) for any attempted deletion or
 * softening of JEV-pinned hard constraints (`p >= 0.85`). Returns count of rejected mutations.
 */
export function countBlockedPinMutations(
  parsed: Record<string, unknown> | undefined,
  immutablePins: readonly PinnedConstraint[],
): number {
  if (!parsed || immutablePins.length === 0) return 0;
  let blocked = 0;

  // 1. Explicit drop/remove request fields
  for (const dropField of [
    "dropPinnedConstraintIds",
    "removePinnedConstraintIds",
    "removedPinnedConstraintIds",
  ]) {
    const arr = parsed[dropField];
    if (Array.isArray(arr)) {
      for (const id of arr) {
        if (immutablePins.some((p) => p.id === String(id))) {
          blocked++;
        }
      }
    }
  }

  // 2. Attempted overwrite or deletion via `pinnedConstraints`
  if (Array.isArray(parsed["pinnedConstraints"])) {
    const returnedById = new Map<string, Record<string, unknown>>();
    for (const item of parsed["pinnedConstraints"]) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const id = String(rec["id"] ?? "");
        if (id) returnedById.set(id, rec);
      }
    }
    for (const pin of immutablePins) {
      const returned = returnedById.get(pin.id);
      if (!returned) {
        blocked++;
      } else if (typeof returned["text"] === "string" && returned["text"].trim() !== pin.text.trim()) {
        blocked++;
      }
    }
  }

  // 3. Attempted omission via `pinnedConstraintIds`
  if (Array.isArray(parsed["pinnedConstraintIds"])) {
    const keptIds = new Set(parsed["pinnedConstraintIds"].map((x) => String(x)));
    for (const pin of immutablePins) {
      if (!keptIds.has(pin.id)) {
        blocked++;
      }
    }
  }

  return blocked;
}

const VALID_BUDGET_PROFILES = new Set<CompactionKnobBudgetProfile>([
  "fact-heavy",
  "balanced",
  "rule-heavy",
]);

const MAX_PRIORITY_SEQS = 12;
const MAX_ACTIVE_ARTIFACT_PATHS = 12;
const MAX_ARTIFACT_PATH_CHARS = 200;
const MAX_STEERING_TEXT_CHARS = 160;

function trimAtWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(0, maxChars);
  const lastSpace = sliced.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxChars * 0.5)) {
    return sliced.slice(0, lastSpace).trimEnd();
  }
  return sliced.trimEnd();
}

/**
 * Defensively parse a `T2-Steer` JSON response into raw `CompactionKnobs` (design/19).
 * Returns `undefined` when the response does not contain a valid JSON object.
 */
export function parseSteeringKnobsResponse(rawText: string): CompactionKnobs | undefined {
  const parsed = extractJsonObject(rawText);
  if (!parsed) return undefined;
  const toStringArray = (val: unknown): string[] | undefined => {
    if (!Array.isArray(val)) return undefined;
    const items = val
      .filter((x): x is string => typeof x === "string")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return items.length > 0 ? items : undefined;
  };
  const toNumberArray = (val: unknown): number[] | undefined => {
    if (!Array.isArray(val)) return undefined;
    const nums = val.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    return nums.length > 0 ? nums : undefined;
  };
  const toStr = (val: unknown): string | undefined => {
    if (typeof val !== "string") return undefined;
    const t = val.replace(/\s+/g, " ").trim();
    return t.length > 0 ? t : undefined;
  };

  const raw: CompactionKnobs = {};
  const openEpisodeIds = toStringArray(parsed["openEpisodeIds"]);
  if (openEpisodeIds) raw.openEpisodeIds = openEpisodeIds;
  const candidateCloseIds = toStringArray(parsed["candidateCloseIds"]);
  if (candidateCloseIds) raw.candidateCloseIds = candidateCloseIds;
  const nextMilestone = toStr(parsed["nextMilestone"]);
  if (nextMilestone) raw.nextMilestone = nextMilestone;
  const prioritySeqs = toNumberArray(parsed["prioritySeqs"]);
  if (prioritySeqs) raw.prioritySeqs = prioritySeqs;
  const activeArtifactPaths = toStringArray(parsed["activeArtifactPaths"]);
  if (activeArtifactPaths) raw.activeArtifactPaths = activeArtifactPaths;
  const rawProfile = toStr(parsed["budgetProfile"])?.toLowerCase();
  if (rawProfile && VALID_BUDGET_PROFILES.has(rawProfile as CompactionKnobBudgetProfile)) {
    raw.budgetProfile = rawProfile as CompactionKnobBudgetProfile;
  }
  const retireFactIds = toStringArray(parsed["retireFactIds"]);
  if (retireFactIds) raw.retireFactIds = retireFactIds;
  const keepValueFactIds = toStringArray(parsed["keepValueFactIds"]);
  if (keepValueFactIds) raw.keepValueFactIds = keepValueFactIds;
  const demoteToPointerIds = toStringArray(parsed["demoteToPointerIds"]);
  if (demoteToPointerIds) raw.demoteToPointerIds = demoteToPointerIds;
  const extraNotesFocus = toStr(parsed["extraNotesFocus"]);
  if (extraNotesFocus) raw.extraNotesFocus = extraNotesFocus;
  return raw;
}

/**
 * Pure deterministic clamp for `T2-Steer` `CompactionKnobs` (design/19).
 * Enforces every hard analytical rail so untrusted advisor proposals can never invent seqs,
 * reference unknown IDs, contradict themselves, or overflow bounded rails.
 */
export function clampCompactionKnobs(
  raw: CompactionKnobs | undefined,
  span: Pick<ProjectedSpan, "shadowedSeqs">,
  priorManifest?: Pick<CheckpointManifest, "episodes" | "workingFacts">,
  policy?: Pick<CacheLifecyclePolicy, "maxCheckpointTokens" | "maxWorkingFactsTokens">,
): CompactionKnobs {
  if (!raw) return {};
  const out: CompactionKnobs = {};

  // 1. prioritySeqs: strictly inside `span.shadowedSeqs`, deduped, cap 12.
  if (Array.isArray(raw.prioritySeqs) && raw.prioritySeqs.length > 0) {
    const shadowed = new Set(span.shadowedSeqs);
    const seen = new Set<number>();
    const kept: number[] = [];
    for (const seq of raw.prioritySeqs) {
      if (typeof seq !== "number" || !Number.isInteger(seq)) continue;
      if (!shadowed.has(seq) || seen.has(seq)) continue;
      seen.add(seq);
      kept.push(seq);
      if (kept.length >= MAX_PRIORITY_SEQS) break;
    }
    if (kept.length > 0) out.prioritySeqs = kept;
  }

  // 2. activeArtifactPaths: non-empty trimmed strings <= 200 chars, deduped, cap 12.
  if (Array.isArray(raw.activeArtifactPaths) && raw.activeArtifactPaths.length > 0) {
    const seen = new Set<string>();
    const kept: string[] = [];
    for (const p of raw.activeArtifactPaths) {
      if (typeof p !== "string") continue;
      const trimmed = p.replace(/\s+/g, " ").trim();
      if (trimmed.length === 0 || trimmed.length > MAX_ARTIFACT_PATH_CHARS) continue;
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      kept.push(trimmed);
      if (kept.length >= MAX_ACTIVE_ARTIFACT_PATHS) break;
    }
    if (kept.length > 0) out.activeArtifactPaths = kept;
  }

  // 3. Working-Fact IDs: strictly active prior IDs; disjoint precedence keepValue > demote > retire.
  const activeFactIds = new Set((priorManifest?.workingFacts ?? []).map((f) => f.id));
  if (activeFactIds.size > 0) {
    const claimed = new Set<string>();
    const pickFacts = (list: readonly string[] | undefined): string[] => {
      if (!Array.isArray(list)) return [];
      const kept: string[] = [];
      for (const id of list) {
        if (typeof id !== "string") continue;
        const trimmed = id.trim();
        if (!activeFactIds.has(trimmed) || claimed.has(trimmed)) continue;
        claimed.add(trimmed);
        kept.push(trimmed);
      }
      return kept;
    };
    const keepValue = pickFacts(raw.keepValueFactIds);
    const demote = pickFacts(raw.demoteToPointerIds);
    const retire = pickFacts(raw.retireFactIds);
    if (keepValue.length > 0) out.keepValueFactIds = keepValue;
    if (demote.length > 0) out.demoteToPointerIds = demote;
    if (retire.length > 0) out.retireFactIds = retire;
  }

  // 4. budgetProfile: strictly validated against enum; omitted when an explicit
  //    operator `policy.maxWorkingFactsTokens` cap is configured so steering never
  //    claims an applied profile that cannot take effect.
  const hasExplicitWorkingFactsCap =
    typeof policy?.maxWorkingFactsTokens === "number" &&
    Number.isFinite(policy.maxWorkingFactsTokens) &&
    policy.maxWorkingFactsTokens > 0;
  if (
    !hasExplicitWorkingFactsCap &&
    typeof raw.budgetProfile === "string" &&
    VALID_BUDGET_PROFILES.has(raw.budgetProfile as CompactionKnobBudgetProfile)
  ) {
    out.budgetProfile = raw.budgetProfile;
  }

  // 5. openEpisodeIds / candidateCloseIds: strictly known prior episode IDs; disjoint (open beats close).
  const knownEpisodeIds = new Set((priorManifest?.episodes ?? []).map((e) => e.id));
  if (knownEpisodeIds.size > 0) {
    const openSeen = new Set<string>();
    const openIds: string[] = [];
    for (const id of raw.openEpisodeIds ?? []) {
      if (typeof id !== "string") continue;
      const trimmed = id.trim();
      if (!knownEpisodeIds.has(trimmed) || openSeen.has(trimmed)) continue;
      openSeen.add(trimmed);
      openIds.push(trimmed);
    }
    const closeSeen = new Set<string>();
    const closeIds: string[] = [];
    for (const id of raw.candidateCloseIds ?? []) {
      if (typeof id !== "string") continue;
      const trimmed = id.trim();
      if (!knownEpisodeIds.has(trimmed) || openSeen.has(trimmed) || closeSeen.has(trimmed)) {
        continue;
      }
      closeSeen.add(trimmed);
      closeIds.push(trimmed);
    }
    if (openIds.length > 0) out.openEpisodeIds = openIds;
    if (closeIds.length > 0) out.candidateCloseIds = closeIds;
  }

  // 6. nextMilestone / extraNotesFocus: collapsed & word-boundary bounded <= 160 chars.
  if (typeof raw.nextMilestone === "string") {
    const clean = raw.nextMilestone.replace(/\s+/g, " ").trim();
    if (clean.length > 0) {
      out.nextMilestone = trimAtWordBoundary(clean, MAX_STEERING_TEXT_CHARS);
    }
  }
  if (typeof raw.extraNotesFocus === "string") {
    const clean = raw.extraNotesFocus.replace(/\s+/g, " ").trim();
    if (clean.length > 0) {
      out.extraNotesFocus = trimAtWordBoundary(clean, MAX_STEERING_TEXT_CHARS);
    }
  }

  return out;
}

export function parsePass3Delta(
  rawText: string,
  immutablePins: readonly PinnedConstraint[],
): { delta: Pass3Delta; blockedPinMutations: number } {
  const parsed = extractJsonObject(rawText);
  if (!parsed) {
    return {
      delta: {
        emergentInstincts: [],
        crossEpisodeDependencies: [],
        activeNextSteps: [],
      },
      blockedPinMutations: 0,
    };
  }

  const blockedPinMutations = countBlockedPinMutations(parsed, immutablePins);
  const emergentInstincts: Pass3Delta["emergentInstincts"] = [];
  if (Array.isArray(parsed["emergentInstincts"])) {
    for (const item of parsed["emergentInstincts"]) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const trigger = String(rec["trigger"] ?? "").trim();
      const reflex = String(rec["reflex"] ?? "").trim();
      const why = String(rec["why"] ?? "").trim();
      if (!trigger || !reflex) continue;

      const anchorSeq =
        typeof rec["anchorSeq"] === "number" && Number.isFinite(rec["anchorSeq"])
          ? rec["anchorSeq"]
          : undefined;
      const rawScope = String(rec["scope"] ?? "session").toLowerCase();
      const scope: InstinctScope =
        rawScope === "user" || rawScope === "repo/env" ? rawScope : "session";

      const entry: Pass3Delta["emergentInstincts"][number] = {
        trigger,
        reflex,
        why: why || "Identified during hot-cache calibration.",
        scope,
      };
      if (anchorSeq !== undefined) {
        entry.anchorSeq = anchorSeq;
      } else {
        entry.provisional = true;
      }
      const appliesWhile = String(rec["appliesWhile"] ?? "").replace(/\s+/g, " ").trim();
      if (appliesWhile && !/^(?:n\/a|none|-)\??$/i.test(appliesWhile)) {
        entry.appliesWhile = trimAtBoundary(appliesWhile, MAX_APPLIES_WHILE_CHARS);
      }
      const recheckWhen = String(rec["recheckWhen"] ?? "").replace(/\s+/g, " ").trim();
      if (recheckWhen && !/^(?:n\/a|none|-|never)\??$/i.test(recheckWhen)) {
        entry.recheckWhen = trimAtBoundary(recheckWhen, MAX_RECHECK_WHEN_CHARS);
      }
      emergentInstincts.push(entry);
    }
  }

  const crossEpisodeDependencies = Array.isArray(parsed["crossEpisodeDependencies"])
    ? parsed["crossEpisodeDependencies"].map((s) => String(s).trim()).filter(Boolean)
    : [];
  const activeNextSteps = Array.isArray(parsed["activeNextSteps"])
    ? parsed["activeNextSteps"].map((s) => String(s).trim()).filter(Boolean)
    : [];

  return {
    delta: {
      emergentInstincts,
      crossEpisodeDependencies,
      activeNextSteps,
    },
    blockedPinMutations,
  };
}

/**
 * Parse `activeNextSteps` entries that may be plain strings OR `{episodeId, step}` objects.
 * Entries bound to a CLOSED episode are dropped (their approval/verification targets are no
 * longer active); untagged strings pass through for backward compatibility.
 */
export function parseScopedNextSteps(
  raw: unknown,
  episodeStatus: (episodeId: string) => EpisodeRecord["status"] | undefined,
): { steps: string[]; droppedClosed: number } {
  if (!Array.isArray(raw)) return { steps: [], droppedClosed: 0 };
  const steps: string[] = [];
  let droppedClosed = 0;
  for (const item of raw) {
    if (typeof item === "string") {
      const t = item.trim();
      if (t) steps.push(t);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const step = String(rec["step"] ?? rec["text"] ?? "").trim();
    if (!step) continue;
    const episodeId = String(rec["episodeId"] ?? "").trim();
    if (episodeId && episodeStatus(episodeId) === "closed") {
      droppedClosed++;
      continue;
    }
    steps.push(step);
  }
  return { steps, droppedClosed };
}

/** Per-episode JSON contract shared by Cold episode summaries and the Hot synthesis prompt. */

export function countBorderlinePromotions(
  borderlineCards: readonly BorderlineCard[],
  instincts: readonly InstinctRecord[],
): number {
  if (borderlineCards.length === 0 || instincts.length === 0) return 0;
  const anchorSeqs = instincts
    .map((i) => i.anchorSeq)
    .filter((s): s is number => typeof s === "number");
  let promoted = 0;
  for (const b of borderlineCards) {
    if (anchorSeqs.some((seq) => seq >= b.seqRange.start && seq <= b.seqRange.end)) {
      promoted++;
    }
  }
  return promoted;
}

