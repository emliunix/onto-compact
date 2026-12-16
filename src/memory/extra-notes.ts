/**
 * Open-world Extra Notes: budget resolution, topic sanitization, merge, and deduplication.
 */
import {
  CONTENT_CAP_TOKENS,
  categoryCeiling,
  resolveCategoryBudget,
  type V3CategoryId,
} from "../categories/budget.js";
import { estimateTextTokens, trimAtBoundary } from "../projection/tokens.js";
import type { ExtraNoteRecord } from "../types.js";
import { sanitizeInline, triggerSimilarity } from "./episodes.js";
import { extractTechnicalLiterals } from "./working-facts.js";

/** Default extra-notes budget: yields to the resolved `extra-notes` category ceiling (`500` at `10,000`). */
export function resolveMaxExtraNotesTokens(
  maxCheckpointTokens: number,
  configured?: number,
): number {
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  const cap =
    Number.isFinite(maxCheckpointTokens) && maxCheckpointTokens > 0
      ? maxCheckpointTokens
      : CONTENT_CAP_TOKENS;
  return categoryCeiling(resolveCategoryBudget({}, cap), "extra-notes" as V3CategoryId);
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

export function noteSalienceScore(note: ExtraNoteRecord): number {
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

function shouldEvictNoteBefore(a: ExtraNoteRecord, b: ExtraNoteRecord): boolean {
  if (a.lastConfirmedTurn !== b.lastConfirmedTurn) {
    return a.lastConfirmedTurn < b.lastConfirmedTurn;
  }
  const aSeq = a.anchorSeq ?? -1;
  const bSeq = b.anchorSeq ?? -1;
  if (aSeq !== bSeq) {
    return aSeq < bSeq;
  }
  const aSal = noteSalienceScore(a);
  const bSal = noteSalienceScore(b);
  if (aSal !== bSal) {
    return aSal < bSal;
  }
  return noteLineTokens(a) < noteLineTokens(b);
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
      if (shouldEvictNoteBefore(notes[i]!, notes[drop]!)) {
        drop = i;
      }
    }
    used.delete(notes[drop]!.id);
    notes.splice(drop, 1);
  }
  return notes;
}

