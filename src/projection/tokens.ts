/**
 * Fixed-density heuristic token estimator matching `@deepseek-ai/dsh-token-meter/src/estimate.ts`.
 *
 * Keeps replay token counts and shrink-safety checks aligned with DSH's own surface pricing.
 */
import type { DshContentBlock, DshMessage, DshToolDefinition } from "../types.js";

export const CHARS_PER_TOKEN = 4;
export const BLOCK_OVERHEAD = 4;
export const ROLE_OVERHEAD = 4;

export function estimateRawCharsTokens(chars: number): number {
  if (chars <= 0) return 0;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateStructuralBlock(block: DshContentBlock): number {
  if (block.type === "image") {
    const rest: Record<string, unknown> = { ...block };
    delete rest["offloaded"];
    return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(rest).length / CHARS_PER_TOKEN);
  }
  return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN);
}

export function estimateContent(blocks: readonly DshContentBlock[]): number {
  let tokens = 0;
  for (const block of blocks) {
    if (block.type === "text" || block.type === "reasoning") {
      const text = typeof block.text === "string" ? block.text : "";
      tokens += Math.ceil(text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
    } else if (block.type === "tool-call") {
      const name = typeof block.name === "string" ? block.name : "";
      const args = typeof block.arguments === "string" ? block.arguments : "";
      tokens +=
        Math.ceil(name.length / CHARS_PER_TOKEN) +
        Math.ceil(args.length / CHARS_PER_TOKEN) +
        BLOCK_OVERHEAD;
    } else {
      tokens += estimateStructuralBlock(block);
    }
  }
  return tokens;
}

export function estimateSystemMessage(message: DshMessage): number {
  if (message.content.length === 0) return 0;
  let characters = 0;
  for (const block of message.content) {
    characters +=
      block.type === "text" && typeof block.text === "string"
        ? block.text.length
        : JSON.stringify(block).length;
  }
  return Math.ceil(characters / CHARS_PER_TOKEN) + ROLE_OVERHEAD;
}

export function estimateMessage(message: DshMessage): number {
  if (message.role === "system") return estimateSystemMessage(message);
  return estimateContent(message.content) + ROLE_OVERHEAD;
}

export function estimateToolsTokens(tools: readonly DshToolDefinition[] | undefined): number {
  if (!tools || tools.length === 0) return 0;
  return Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}

/**
 * Price a `<compacted-summary>` replacement `user/message` exactly as DSH frames it.
 */
export function estimateFramedSummaryTokens(summaryText: string): number {
  return estimateMessage({
    role: "user",
    content: [{ type: "text", text: summaryText }],
  });
}

/**
 * Trim text cleanly to at most `maxChars` without ever slicing mid-word.
 * Prefers a sentence boundary (`.`, `!`, `?`, `\n`) in the trailing 35% of the window,
 * falling back to the last whitespace boundary before appending `suffix`.
 */
export function trimAtBoundary(text: string, maxChars: number, suffix = "…"): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const limit = Math.max(8, maxChars);
  const candidateLimit = Math.max(4, limit - suffix.length);
  const slice = trimmed.slice(0, candidateLimit);

  // 1. Prefer a clean sentence end in the trailing 35% of the slice (no ellipsis needed).
  const sentenceFloor = Math.floor(candidateLimit * 0.6);
  let bestSentenceEnd = -1;
  for (let i = slice.length - 1; i >= sentenceFloor; i--) {
    const ch = slice[i]!;
    const next = trimmed[i + 1];
    if (
      (ch === "." || ch === "!" || ch === "?") &&
      (next === undefined || /\s/.test(next))
    ) {
      bestSentenceEnd = i + 1;
      break;
    }
    if (ch === "\n") {
      bestSentenceEnd = i;
      break;
    }
  }
  if (bestSentenceEnd >= sentenceFloor) {
    return trimmed.slice(0, bestSentenceEnd).trimEnd();
  }

  // 2. Otherwise snap backward to a clean word boundary (whitespace).
  // Note: if `trimmed[candidateLimit]` is already whitespace or punctuation boundary, `slice` ends on a whole word.
  if (trimmed[candidateLimit] !== undefined && /\s/.test(trimmed[candidateLimit]!)) {
    const clean = slice.replace(/[\s,;:\-([/]+$/, "").trimEnd();
    return clean.length > 0 ? `${clean}${suffix}` : `${slice.trimEnd()}${suffix}`;
  }

  const wordFloor = Math.floor(candidateLimit * 0.35);
  let wsIdx = -1;
  for (let i = slice.length - 1; i >= wordFloor; i--) {
    if (/\s/.test(slice[i]!)) {
      wsIdx = i;
      break;
    }
  }
  let head = (wsIdx >= wordFloor ? slice.slice(0, wsIdx) : slice)
    .replace(/[\s,;:\-([/]+$/, "")
    .trimEnd();
  // Hex-dash token guard (iteration-3): a cut that lands inside a dashed UUID leaves a
  // bare hex prefix behind, and the reader then copies the truncation as if it were the
  // identifier — the exact bf2 `f54dd645` loss shape. Test against the un-stripped slice
  // and index the original by the fragment's true end position (the head is a prefix of
  // `trimmed`, so position arithmetic is exact): when the emitted tail is a hex run and
  // the original continues it with hex or dash, the token was cut mid-way — drop the
  // partial fragment entirely. Whole tokens whose next original char is a word boundary
  // (a genuine short SHA) survive untouched.
  const sliceTail = /[0-9a-f]{1,12}$/i.exec(slice);
  if (sliceTail) {
    const frag = sliceTail[0];
    if (head.endsWith(frag)) {
      const fragEndInTrimmed = sliceTail.index + frag.length;
      const next = trimmed[fragEndInTrimmed];
      if (next !== undefined && /[0-9a-f-]/i.test(next)) {
        head = head.slice(0, head.length - frag.length).replace(/[\s,;:\-([/]+$/, "").trimEnd();
      }
    }
  }
  return head.length > 0 ? `${head}${suffix}` : `${slice.trimEnd()}${suffix}`;
}

function snapHeadBoundary(text: string, targetChars: number): string {
  if (targetChars >= text.length) return text;
  if (targetChars <= 8) return text.slice(0, targetChars);
  if (/\s/.test(text[targetChars]!)) return text.slice(0, targetChars).trimEnd();
  const floor = Math.floor(targetChars * 0.7);
  for (let i = targetChars - 1; i >= floor; i--) {
    if (text[i] === "\n" || /\s/.test(text[i]!)) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.slice(0, targetChars).trimEnd();
}

function snapTailBoundary(text: string, targetChars: number): string {
  if (targetChars <= 0) return "";
  if (targetChars >= text.length) return text;
  const start = text.length - targetChars;
  if (start <= 0 || /\s/.test(text[start - 1]!)) return text.slice(start).trimStart();
  const ceiling = Math.min(text.length, start + Math.floor(targetChars * 0.3));
  for (let i = start; i < ceiling; i++) {
    if (text[i] === "\n" || /\s/.test(text[i]!)) {
      return text.slice(i + 1).trimStart();
    }
  }
  return text.slice(start).trimStart();
}

/**
 * Bound arbitrary text to `maxTokens` preserving head + tail with an explicit `seq` pointer,
 * snapping head/tail cuts to clean word or line boundaries so words are never sliced in half.
 */
export function boundHeadTail(
  text: string,
  maxTokens: number,
  seqPointer?: number,
): { text: string; truncated: boolean; tokenCount: number } {
  const maxChars = Math.max(32, maxTokens * CHARS_PER_TOKEN);
  if (text.length <= maxChars) {
    return {
      text,
      truncated: false,
      tokenCount: estimateTextTokens(text),
    };
  }
  const marker =
    seqPointer !== undefined
      ? `\n...[truncated; see seq ${seqPointer}]...\n`
      : "\n...[truncated]...\n";
  const budget = Math.max(16, maxChars - marker.length);
  const headChars = Math.ceil(budget * 0.6);
  const tailChars = Math.max(0, budget - headChars);
  const head = snapHeadBoundary(text, headChars);
  const tail = tailChars > 0 ? snapTailBoundary(text, tailChars) : "";
  const bounded = tail.length > 0 ? `${head}${marker}${tail}` : `${head}${marker}`;
  return {
    text: bounded,
    truncated: true,
    tokenCount: estimateTextTokens(bounded),
  };
}

/**
 * Like `boundHeadTail`, but when the text must be truncated, rule-bearing lines (those matching
 * `ruleLineRe`) are lifted verbatim into a `[rules: …]` block placed before the tail so a long
 * tool output never loses the constraint / scope statement buried in its middle. Deterministic
 * and content-agnostic: the caller supplies the generic cue regex.
 */
export function boundHeadTailWithRules(
  text: string,
  maxTokens: number,
  ruleLineRe: RegExp,
  seqPointer?: number,
  maxRuleChars = 1_200,
): { text: string; truncated: boolean; tokenCount: number } {
  const maxChars = Math.max(32, maxTokens * CHARS_PER_TOKEN);
  if (text.length <= maxChars) {
    return { text, truncated: false, tokenCount: estimateTextTokens(text) };
  }
  const ruleLines: string[] = [];
  const seen = new Set<string>();
  let used = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length < 12 || line.length > 600 || !ruleLineRe.test(line)) continue;
    const key = line.toLowerCase().slice(0, 80);
    if (seen.has(key)) continue;
    const cost = line.length + 3;
    if (used + cost > maxRuleChars) break;
    seen.add(key);
    used += cost;
    ruleLines.push(line);
    if (ruleLines.length >= 6) break;
  }
  if (ruleLines.length === 0) {
    return boundHeadTail(text, maxTokens, seqPointer);
  }
  const rulesBlock = `[rules: ${ruleLines.join(" / ")}]`;
  const rulesTokens = estimateTextTokens(rulesBlock);
  const remaining = Math.max(32, maxTokens - rulesTokens - 8);
  const frame = boundHeadTail(text, remaining, seqPointer);
  const headEnd = frame.text.indexOf("\n...[");
  if (headEnd < 0) {
    return { text: `${frame.text}\n${rulesBlock}`, truncated: true, tokenCount: frame.tokenCount + rulesTokens };
  }
  const head = frame.text.slice(0, headEnd);
  const tail = frame.text.slice(headEnd);
  const composed = `${head}\n${rulesBlock}${tail}`;
  return { text: composed, truncated: true, tokenCount: estimateTextTokens(composed) };
}
