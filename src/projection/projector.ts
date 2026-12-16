/**
 * DSH v4 session parser, PTC-aware step-card projector, and deterministic cold-cache turn-outline builder.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import {
  BLOCK_OVERHEAD,
  boundHeadTail,
  estimateMessage,
  estimateTextTokens,
  trimAtBoundary,
} from "./tokens.js";
import type {
  DshContentBlock,
  DshEvent,
  DshMessage,
  DshRequestHeader,
  DshSessionHeader,
  ParsedDshSession,
  ProjectedSpan,
  SeqRange,
  StepCard,
  StepPtcDispatch,
  StepToolCall,
  StepToolOutput,
  SurfaceNode,
  TurnOutlineEntry,
  TurnOutlineSegment,
  UserExcerpt,
} from "../types.js";
import { MANIFEST_JOURNAL_RECORD_TYPE } from "../types.js";

export interface ProjectSpanOptions {
  startSeq?: number;
  endSeq?: number;
  /** Up to which seq the live surface prefix should be reconstructed (defaults to endSeq). */
  liveUpToSeq?: number;
  /** Max tokens per tool output preview inside a StepCard (default 180). */
  maxToolOutputPreviewTokens?: number;
  /** Max tokens per PTC sub-call output preview (default 100). */
  maxPtcOutputPreviewTokens?: number;
  /** Max tokens per user excerpt preview (default 220). */
  maxUserExcerptPreviewTokens?: number;
  /** Whether to apply `compaction/prune` events to liveSurfacePrefix (default false for hot-cache safety). */
  applyPrunesToLiveSurface?: boolean;
  /**
   * The exact shadowed surface-node seqs, in surface order — the live-side form of the span.
   * When supplied, the span is this set of events rather than the numeric `startSeq..endSeq`
   * range: a DSH surface is positional and a replacement (a prune stub, a prior checkpoint) can
   * land a high seq at an old position, so the shadowed set of a real compaction is NOT a
   * numeric interval. `shadowedSeqs` / `shadowedRouteTokenCount` / the cards follow this list;
   * `startSeq` / `endSeq` are still consulted as the inclusive bounds of the live surface
   * prefix the span sits on (the first and last shadowed seq by default). Bench callers leave
   * it unset and keep the numeric-range behaviour byte for byte.
   */
  shadowedSeqs?: readonly number[];
}

export function loadDshSessionFile(filePath: string): ParsedDshSession {
  const raw =
    filePath.endsWith(".zstd") || filePath.endsWith(".zst")
      ? execFileSync("zstd", ["-dc", filePath], {
          encoding: "utf8",
          maxBuffer: 256 * 1024 * 1024,
        })
      : readFileSync(filePath, "utf8");
  return parseDshJsonl(raw);
}

export function parseDshJsonl(jsonlText: string): ParsedDshSession {
  const lines = jsonlText.split(/\r?\n/);
  let header: DshSessionHeader | undefined;
  const events: DshEvent[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed["type"] === "session") {
      header = parsed as unknown as DshSessionHeader;
      continue;
    }
    if (typeof parsed["seq"] === "number" && typeof parsed["type"] === "string") {
      events.push(parsed as unknown as DshEvent);
    }
  }

  if (!header) {
    header = {
      type: "session",
      version: 4,
      id: "unknown-session",
      createdAt: events[0]?.time ?? 0,
      cwd: "",
      delegationDepth: 0,
    };
  }

  return { header, events };
}

function extractTextFromBlocks(blocks: readonly DshContentBlock[], includeReasoning: boolean): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      if (block.text.length > 0) parts.push(block.text);
    } else if (includeReasoning && block.type === "reasoning" && typeof block.text === "string") {
      if (block.text.length > 0) parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function stringifyCompact(value: unknown, maxChars: number): string {
  if (typeof value === "string") {
    return value.length <= maxChars ? value : `${value.slice(0, maxChars)}...`;
  }
  if (value === undefined || value === null) return "";
  try {
    const s = JSON.stringify(value);
    return s.length <= maxChars ? s : `${s.slice(0, maxChars)}...`;
  } catch {
    return String(value).slice(0, maxChars);
  }
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (rec["type"] === "text" && typeof rec["text"] === "string") {
          parts.push(rec["text"]);
        } else if (typeof rec["text"] === "string") {
          parts.push(rec["text"]);
        } else {
          parts.push(JSON.stringify(rec));
        }
      }
    }
    return parts.join("\n");
  }
  if (content && typeof content === "object") {
    return JSON.stringify(content);
  }
  return "";
}

/** Whether an event carries a surface operation in either recorded form (string or object). */
export function isSurfaceOpEvent(event: DshEvent): boolean {
  const op = event.surfaceOp;
  return op === "append" || op === "replace" || (typeof op === "object" && op !== null && (op.op === "append" || op.op === "replace"));
}

/** Whether an event's surface operation is a replacement, in either recorded form. */
export function isReplaceOp(event: DshEvent): boolean {
  const op = event.surfaceOp;
  return op === "replace" || (typeof op === "object" && op !== null && op.op === "replace");
}

/**
 * Replace a positional surface span with `newSeq`, matching DSH's surface fold:
 * `surfaceOp: { op: "replace", startSeq, endSeq }` names the first and last node of the
 * span by seq, and the new node occupies that position (a prune stub, a checkpoint).
 * Nodes are located in `orderedSeqs` even when a preceding `compaction/summary` or
 * `compaction/prune` already dropped them from `surfaceMap` — the log order is the position.
 * Returns false when either edge is absent, leaving the caller to fall back.
 */
function spliceSurfaceReplace(
  orderedSeqs: number[],
  surfaceMap: Map<number, SurfaceNode>,
  startSeq: number,
  endSeq: number,
  newSeq: number,
): boolean {
  const startPos = orderedSeqs.indexOf(startSeq);
  const endPos = orderedSeqs.indexOf(endSeq);
  if (startPos === -1 || endPos === -1 || startPos > endPos) return false;
  for (const seq of orderedSeqs.slice(startPos, endPos + 1)) surfaceMap.delete(seq);
  orderedSeqs.splice(startPos, endPos - startPos + 1, newSeq);
  return true;
}

/** Object-form replace bounds, when the event carries them. */
function replaceBounds(event: DshEvent): { startSeq: number; endSeq: number } | undefined {
  const op = event.surfaceOp;
  if (typeof op === "object" && op !== null && op.op === "replace") {
    return { startSeq: op.startSeq, endSeq: op.endSeq };
  }
  return undefined;
}

function asMessage(event: DshEvent): DshMessage | undefined {
  const data = event.data;
  if (!data) return undefined;
  if (data["message"] && typeof data["message"] === "object") {
    const msg = data["message"] as Record<string, unknown>;
    const role = (msg["role"] as DshMessage["role"] | undefined) ?? inferRoleFromType(event.type);
    const rawContent = msg["content"];
    const content: DshContentBlock[] = Array.isArray(rawContent)
      ? (rawContent as DshContentBlock[])
      : typeof rawContent === "string"
        ? [{ type: "text", text: rawContent }]
        : [];
    const result: DshMessage = {
      role,
      content,
    };
    if (typeof msg["id"] === "string") result.id = msg["id"];
    if (msg["source"] && typeof msg["source"] === "object") {
      result.source = msg["source"] as NonNullable<DshMessage["source"]>;
    }
    if (typeof msg["toolCallId"] === "string") result.toolCallId = msg["toolCallId"];
    return result;
  }

  // `user/message` events in DSH v4 store `role`, `content`, `source` directly on `data`.
  if (event.type === "user/message") {
    const rawContent = data["content"];
    const content: DshContentBlock[] = Array.isArray(rawContent)
      ? (rawContent as DshContentBlock[])
      : typeof rawContent === "string"
        ? [{ type: "text", text: rawContent }]
        : [];
    const result: DshMessage = {
      role: "user",
      content,
    };
    if (typeof data["id"] === "string") result.id = data["id"];
    if (data["source"] && typeof data["source"] === "object") {
      result.source = data["source"] as NonNullable<DshMessage["source"]>;
    }
    return result;
  }

  return undefined;
}

function inferRoleFromType(eventType: string): DshMessage["role"] {
  if (eventType === "system/message") return "system";
  if (eventType === "developer/message") return "developer";
  if (eventType === "assistant/message") return "assistant";
  if (eventType === "tool/result") return "tool";
  return "user";
}

function formatCardId(turn: number, step: number): string {
  const t = String(turn).padStart(2, "0");
  const s = String(step).padStart(2, "0");
  return `T${t}-S${s}`;
}

function isErrorText(text: string): boolean {
  return (
    /\b(error|exception|traceback|failed|enoent|old_string was not found|syntaxerror|exit code [1-9])/i.test(
      text.slice(0, 1200),
    ) || /"isError"\s*:\s*true/.test(text.slice(0, 400))
  );
}

/**
 * Reconstruct the active DSH surface up to `upToSeq`.
 * When `applyPrunes` is false (required before hot-cache Pass 0/3), `compaction/prune`
 * mutations are not applied.
 */
export function projectLiveSurface(
  events: readonly DshEvent[],
  upToSeq: number,
  options: { applyPrunes?: boolean } = {},
): {
  surface: SurfaceNode[];
  latestRequestHeader?: DshRequestHeader;
  lastActivityTime: number;
  priorCheckpointText?: string;
  priorCheckpointManifest?: unknown;
} {
  const applyPrunes = options.applyPrunes ?? false;
  const surfaceMap = new Map<number, SurfaceNode>();
  const orderedSeqs: number[] = [];
  let latestRequestHeader: DshRequestHeader | undefined;
  let lastActivityTime = 0;
  let priorCheckpointText: string | undefined;
  let priorCheckpointManifest: unknown;

  for (const event of events) {
    if (event.seq > upToSeq) break;

    // The checkpoint's round-trip metadata lives in a `plugin:onto-compact/manifest` journal
    // record: no `surfaceOp`, never model-visible, lossless and seq-addressable. Take the
    // newest one; a session without the plugin simply has none and parses its embedded block.
    if (event.type === MANIFEST_JOURNAL_RECORD_TYPE && event.data !== undefined) {
      priorCheckpointManifest = event.data;
      continue;
    }

    if (event.type === "request/header" && event.data?.["header"]) {
      latestRequestHeader = event.data["header"] as DshRequestHeader;
      continue;
    }

    if (event.type === "assistant/message" || event.type === "compaction/summary") {
      if (event.time > lastActivityTime) {
        lastActivityTime = event.time;
      }
    }

    if (event.type === "compaction/summary") {
      const shadowed = event.data?.["shadowedSeqs"];
      if (Array.isArray(shadowed)) {
        for (const s of shadowed) {
          if (typeof s === "number") surfaceMap.delete(s);
        }
      }
      const summaryBlocks = event.data?.["summary"];
      if (Array.isArray(summaryBlocks)) {
        const text = extractContentText(summaryBlocks);
        if (text.length > 0) priorCheckpointText = text;
      }
      continue;
    }

    if (event.type === "compaction/prune") {
      if (applyPrunes) {
        const shadowed = event.data?.["shadowedSeqs"];
        if (Array.isArray(shadowed)) {
          for (const s of shadowed) {
            if (typeof s === "number") surfaceMap.delete(s);
          }
        }
      }
      continue;
    }

    if (isSurfaceOpEvent(event)) {
      // If `compaction/prune` emitted a replacement `tool/result` stub and we are
      // preserving unpruned hot surface, skip the pruned replacement when original exists.
      if (
        !applyPrunes &&
        isReplaceOp(event) &&
        event.type === "tool/result" &&
        Array.isArray(event.sourceEventSeqs) &&
        event.sourceEventSeqs.some((s) => surfaceMap.has(s))
      ) {
        continue;
      }

      const message = asMessage(event);
      if (!message) continue;

      // Positional replace: the new node takes the replaced span's place. A string-form
      // `replace` (bench fixtures) has no bounds, so the cited sources are the span and the
      // node lands at the earliest source. Deleting the sources from the map alone would append
      // the node at the tail, which is not the surface DSH shows the hook.
      let placed = false;
      if (isReplaceOp(event)) {
        const bounds = replaceBounds(event);
        if (bounds !== undefined) {
          placed = spliceSurfaceReplace(orderedSeqs, surfaceMap, bounds.startSeq, bounds.endSeq, event.seq);
        }
        if (!placed && Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.length > 0) {
          const sources = new Set(event.sourceEventSeqs);
          let earliest = -1;
          for (let index = 0; index < orderedSeqs.length; index += 1) {
            if (sources.has(orderedSeqs[index]!)) {
              earliest = index;
              break;
            }
          }
          for (const srcSeq of sources) surfaceMap.delete(srcSeq);
          if (earliest !== -1) {
            for (let index = orderedSeqs.length - 1; index >= 0; index -= 1) {
              if (sources.has(orderedSeqs[index]!)) orderedSeqs.splice(index, 1);
            }
            // `earliest` is the first source's index; no source precedes it, so it is still the slot.
            orderedSeqs.splice(earliest, 0, event.seq);
            placed = true;
          }
        }
      }

      const tokenCount = estimateMessage(message);
      if (!placed && !surfaceMap.has(event.seq)) {
        orderedSeqs.push(event.seq);
      }
      const isPruneStub = isReplaceOp(event) && event.type === "tool/result";
      const node: SurfaceNode = {
        seq: event.seq,
        type: event.type,
        message,
        tokenCount,
        pruned: isPruneStub,
      };
      if (isPruneStub && Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.length > 0) {
        node.replacementSourceSeqs = [...event.sourceEventSeqs];
      }
      surfaceMap.set(event.seq, node);

      if (event.type === "user/message") {
        const txt = extractTextFromBlocks(message.content, false);
        if (
          (message.source?.kind === "compact-checkpoint" || txt.includes("<compacted-summary>")) &&
          txt.length > 0
        ) {
          priorCheckpointText = txt;
        }
      }
    }
  }

  const surface: SurfaceNode[] = [];
  for (const seq of orderedSeqs) {
    const node = surfaceMap.get(seq);
    if (node) surface.push(node);
  }

  const result: {
    surface: SurfaceNode[];
    latestRequestHeader?: DshRequestHeader;
    lastActivityTime: number;
    priorCheckpointText?: string;
    priorCheckpointManifest?: unknown;
  } = {
    surface,
    lastActivityTime,
  };
  if (latestRequestHeader) result.latestRequestHeader = latestRequestHeader;
  if (priorCheckpointText) result.priorCheckpointText = priorCheckpointText;
  if (priorCheckpointManifest !== undefined) {
    result.priorCheckpointManifest = priorCheckpointManifest;
  }
  return result;
}

function extractManifestCompactionId(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const rec = data as Record<string, unknown>;
  const direct = rec["compactionId"];
  if (typeof direct === "string" && direct.trim().length > 0) return direct.trim();
  const manifest = rec["manifest"];
  if (manifest && typeof manifest === "object") {
    const nested = (manifest as Record<string, unknown>)["compactionId"];
    if (typeof nested === "string" && nested.trim().length > 0) return nested.trim();
  }
  return undefined;
}

/**
 * Project a DSH session span (`startSeq..endSeq`) into balanced `(turn, step)` StepCards,
 * a deterministic cold-cache turn outline, and live surface metadata.
 */
export function projectSessionSpan(
  session: ParsedDshSession,
  options: ProjectSpanOptions = {},
): ProjectedSpan {
  const events = session.events;
  const startSeq = options.startSeq ?? (events[0]?.seq ?? 0);
  const endSeq = options.endSeq ?? (events[events.length - 1]?.seq ?? 0);
  // Live-side form: the span is exactly this set of surface events, in this order. A prior
  // checkpoint replacement or prune stub can land a HIGHER seq early on the surface so
  // `startSeq > endSeq` (design/16 P0-4). Compute scan bounds from the full shadowed set and
  // `liveUpToSeq` so neither shadowed events nor newer out-of-band manifests are truncated.
  const shadowedSet = options.shadowedSeqs !== undefined ? new Set(options.shadowedSeqs) : undefined;
  const hasShadowed = options.shadowedSeqs !== undefined && options.shadowedSeqs.length > 0;
  const minShadowedSeq = hasShadowed ? Math.min(...options.shadowedSeqs!) : startSeq;
  const maxShadowedSeq = hasShadowed ? Math.max(...options.shadowedSeqs!) : endSeq;
  const maxSpanSeq = hasShadowed
    ? Math.max(startSeq, endSeq, maxShadowedSeq)
    : Math.max(startSeq, endSeq);
  const liveUpToSeq = options.liveUpToSeq ?? (shadowedSet !== undefined ? maxSpanSeq : endSeq);
  const maxScanSeq = shadowedSet !== undefined ? Math.max(maxSpanSeq, liveUpToSeq) : endSeq;

  const maxToolOutputPreviewTokens = options.maxToolOutputPreviewTokens ?? 180;
  const maxPtcOutputPreviewTokens = options.maxPtcOutputPreviewTokens ?? 100;
  const maxUserExcerptPreviewTokens = options.maxUserExcerptPreviewTokens ?? 220;

  let currentTurn = 1;
  let currentStep = 0;

  interface MutableCard {
    cardId: string;
    turn: number;
    step: number;
    time: number;
    seqs: number[];
    userExcerpts: UserExcerpt[];
    assistantTextParts: string[];
    toolCalls: StepToolCall[];
    inlineToolCalls: StepToolCall[];
    ptcDispatches: StepPtcDispatch[];
    toolOutputs: StepToolOutput[];
    hasError: boolean;
    rawTokenCount: number;
    strippedReasoningTokens: number;
  }

  const cardsByKey = new Map<string, MutableCard>();
  const orderedKeys: string[] = [];
  const callIdToCardKey = new Map<string, string>();
  const callIdToToolName = new Map<string, string>();
  let pendingUserExcerpts: UserExcerpt[] = [];
  let pendingUserSeqs: number[] = [];
  let pendingUserTokens = 0;

  const shadowedSeqs: number[] = [];
  const shadowedCounted = new Set<number>();
  let shadowedRouteTokenCount = 0;
  let priorCheckpointText: string | undefined;
  let priorCheckpointManifest: unknown;
  let priorCheckpointSeq: number | undefined;
  let priorCheckpointCompactionId: string | undefined;
  let shadowedCheckpointSeq: number | undefined;
  const manifestRecords: Array<{ seq: number; data: unknown; compactionId?: string }> = [];
  const summaryRecords: Array<{ seq: number; text: string; compactionId?: string }> = [];

  const ensureCard = (turn: number, step: number, time: number): MutableCard => {
    const key = `${turn}:${step}`;
    let card = cardsByKey.get(key);
    if (!card) {
      card = {
        cardId: formatCardId(turn, step),
        turn,
        step,
        time,
        seqs: [],
        userExcerpts: [],
        assistantTextParts: [],
        toolCalls: [],
        inlineToolCalls: [],
        ptcDispatches: [],
        toolOutputs: [],
        hasError: false,
        rawTokenCount: 0,
        strippedReasoningTokens: 0,
      };
      cardsByKey.set(key, card);
      orderedKeys.push(key);
    }
    if (pendingUserExcerpts.length > 0) {
      card.userExcerpts.push(...pendingUserExcerpts);
      card.seqs.push(...pendingUserSeqs);
      card.rawTokenCount += pendingUserTokens;
      pendingUserExcerpts = [];
      pendingUserSeqs = [];
      pendingUserTokens = 0;
    }
    return card;
  };

  /** Fold one pre-span (or out-of-span up to `liveUpToSeq`) event into prior-checkpoint state. */
  const trackPriorCheckpoint = (event: DshEvent): void => {
    if (event.type === MANIFEST_JOURNAL_RECORD_TYPE && event.data !== undefined) {
      // Out-of-band round-trip metadata for the prior checkpoint (see `projectLiveSurface`).
      const cid = extractManifestCompactionId(event.data);
      manifestRecords.push({
        seq: event.seq,
        data: event.data,
        ...(cid !== undefined ? { compactionId: cid } : {}),
      });
      priorCheckpointManifest = event.data;
    } else if (event.type === "compaction/summary") {
      const rawCid = event.data?.["compactionId"];
      const cid = typeof rawCid === "string" && rawCid.trim().length > 0 ? rawCid.trim() : undefined;
      const blocks = event.data?.["summary"];
      const text = Array.isArray(blocks) ? extractContentText(blocks) : "";
      summaryRecords.push({
        seq: event.seq,
        text,
        ...(cid !== undefined ? { compactionId: cid } : {}),
      });
      if (text.length > 0) priorCheckpointText = text;
      if (shadowedCheckpointSeq === undefined) priorCheckpointSeq = event.seq;
      if (cid !== undefined) priorCheckpointCompactionId = cid;
    } else if (event.type === "user/message") {
      const msg = asMessage(event);
      if (msg) {
        const txt = extractTextFromBlocks(msg.content, false);
        if (
          (msg.source?.kind === "compact-checkpoint" || txt.includes("<compacted-summary>")) &&
          txt.length > 0
        ) {
          priorCheckpointText = txt;
          if (shadowedCheckpointSeq === undefined) priorCheckpointSeq = event.seq;
        }
      }
    }
  };

  for (const event of events) {
    if (event.type === "turn/start") {
      const t = event.data?.["turn"];
      currentTurn = typeof t === "number" ? t : currentTurn + 1;
      currentStep = 0;
    } else if (event.type === "step/start") {
      const s = event.data?.["step"];
      currentStep = typeof s === "number" ? s : currentStep + 1;
    }

    // Live-side form: an event outside the shadowed set is never span content. A replacement
    // stub or prior checkpoint carries a HIGHER seq than the nodes it replaced, so we scan up
    // to `maxScanSeq = max(maxSpanSeq, liveUpToSeq)` — never breaking at `event.seq > endSeq`
    // before visiting every shadowed member and every out-of-band manifest `<= liveUpToSeq`.
    if (shadowedSet !== undefined) {
      if (event.seq > maxScanSeq) break;
      if (shadowedSet.has(event.seq)) {
        // In-span surface node: fall through to the card projection below.
      } else if (
        event.seq <= liveUpToSeq &&
        event.type === "tool/call" &&
        callIdToCardKey.has(String(event.data?.["callId"] ?? ""))
      ) {
        // Non-surface `tool/call` correlated to an in-span `assistant/message` card.
      } else if (
        event.seq <= liveUpToSeq &&
        event.type === "tool/ptc-dispatch" &&
        (callIdToCardKey.has(String(event.data?.["rootCallId"] ?? "")) ||
          callIdToCardKey.has(String(event.data?.["parentCallId"] ?? "")))
      ) {
        // Non-surface `tool/ptc-dispatch` correlated to an in-span `assistant/message` card.
      } else {
        if (event.seq <= liveUpToSeq) {
          trackPriorCheckpoint(event);
        }
        continue;
      }
    } else {
      // Track prior checkpoint before span start.
      if (event.seq < startSeq) {
        trackPriorCheckpoint(event);
        continue;
      }
      if (event.seq > endSeq) break;
    }

    // Count surface nodes inside the shadowed span.
    if (isSurfaceOpEvent(event)) {
      const msg = asMessage(event);
      if (msg) {
        shadowedSeqs.push(event.seq);
        shadowedCounted.add(event.seq);
        shadowedRouteTokenCount += estimateMessage(msg);
      }
    }

    if (event.type === "user/message") {
      const msg = asMessage(event);
      if (!msg) continue;
      const fullText = extractTextFromBlocks(msg.content, false);
      const isCompactCheckpoint =
        msg.source?.kind === "compact-checkpoint" || fullText.includes("<compacted-summary>");
      if (isCompactCheckpoint) {
        // Carried-forward checkpoint state: update `priorCheckpointText` (keeping the latest
        // checkpoint if multiple appear in the span). Surface tokens were already counted in
        // `shadowedRouteTokenCount` above; never leak checkpoint text or seq into StepCard
        // `userExcerpts` (prevents fake rollover episodes and self-referential meta-instincts).
        shadowedCheckpointSeq = event.seq;
        priorCheckpointSeq = event.seq;
        if (fullText.length > 0) {
          priorCheckpointText = fullText;
        }
        continue;
      }
      const sourceKind =
        typeof msg.source?.kind === "string" ? msg.source.kind : "user";
      const bounded = boundHeadTail(fullText, maxUserExcerptPreviewTokens, event.seq);
      pendingUserExcerpts.push({
        seq: event.seq,
        sourceKind,
        preview: bounded.text,
        fullText,
      });
      pendingUserSeqs.push(event.seq);
      pendingUserTokens += estimateMessage(msg);
      continue;
    }

    if (event.type === "assistant/message") {
      const turn =
        typeof event.data?.["turn"] === "number" ? (event.data["turn"] as number) : currentTurn;
      const step =
        typeof event.data?.["step"] === "number"
          ? (event.data["step"] as number)
          : Math.max(1, currentStep);
      const card = ensureCard(turn, step, event.time);
      card.seqs.push(event.seq);

      const msg = asMessage(event);
      if (msg) {
        card.rawTokenCount += estimateMessage(msg);
        // Track exact tokens in raw `reasoning` blocks excluded from classifier StepCards.
        for (const block of msg.content) {
          if (block.type === "reasoning" && typeof block.text === "string" && block.text.length > 0) {
            card.strippedReasoningTokens += estimateTextTokens(block.text) + BLOCK_OVERHEAD;
          }
        }
        // CRITICAL: exclude raw `reasoning` blocks from classifier StepCards!
        const textOnly = extractTextFromBlocks(msg.content, false);
        if (textOnly.length > 0) {
          card.assistantTextParts.push(textOnly);
        }
        // Register tool-call IDs so PTC dispatches and tool results can correlate, and capture
        // inline `tool-call` blocks as a fallback when no separate `tool/call` event exists.
        for (const block of msg.content) {
          if (block.type === "tool-call") {
            const callId =
              typeof block.callId === "string"
                ? block.callId
                : typeof block.id === "string"
                  ? block.id
                  : "";
            const name = typeof block.name === "string" ? block.name : "";
            if (callId) {
              callIdToCardKey.set(callId, `${turn}:${step}`);
              if (name) {
                callIdToToolName.set(callId, name);
              }
            }
            if (name) {
              const rawArgs =
                typeof block.arguments === "string"
                  ? block.arguments
                  : block.arguments !== undefined
                    ? formatRawPtcArguments(block.arguments, 16_000)
                    : "";
              card.inlineToolCalls.push({
                seq: event.seq,
                callId,
                name,
                argsPreview: stringifyCompact(rawArgs, 240),
                rawArguments: rawArgs,
              });
            }
          }
        }
      }
      continue;
    }

    if (event.type === "tool/call") {
      const turn =
        typeof event.data?.["turn"] === "number" ? (event.data["turn"] as number) : currentTurn;
      const step =
        typeof event.data?.["step"] === "number"
          ? (event.data["step"] as number)
          : Math.max(1, currentStep);
      const callId = String(event.data?.["callId"] ?? "");
      const name = String(event.data?.["name"] ?? "unknown");
      const correlatedCardKey = callId ? callIdToCardKey.get(callId) : undefined;
      const card =
        (correlatedCardKey ? cardsByKey.get(correlatedCardKey) : undefined) ??
        ensureCard(turn, step, event.time);
      card.seqs.push(event.seq);

      const rawArguments =
        typeof event.data?.["arguments"] === "string"
          ? (event.data["arguments"] as string)
          : formatRawPtcArguments(event.data?.["arguments"], 16_000);

      if (callId) {
        callIdToCardKey.set(callId, correlatedCardKey ?? `${card.turn}:${card.step}`);
        callIdToToolName.set(callId, name);
      }

      card.toolCalls.push({
        seq: event.seq,
        callId,
        name,
        argsPreview: stringifyCompact(rawArguments, 240),
        rawArguments,
      });
      continue;
    }

    if (event.type === "tool/ptc-dispatch") {
      const rootCallId = String(event.data?.["rootCallId"] ?? "");
      const parentCallId = String(event.data?.["parentCallId"] ?? rootCallId);
      const subCallId = String(event.data?.["subCallId"] ?? `${rootCallId}:ptc`);
      const name = String(event.data?.["name"] ?? "unknown");
      const isError = Boolean(event.data?.["isError"]);
      const argsPreview = stringifyCompact(event.data?.["arguments"], 260);
      const rawArguments = formatRawPtcArguments(event.data?.["arguments"], 16_000);
      const fullOutput = extractContentText(event.data?.["content"]);
      const bounded = boundHeadTail(fullOutput, maxPtcOutputPreviewTokens, event.seq);

      const cardKey =
        callIdToCardKey.get(rootCallId) ??
        callIdToCardKey.get(parentCallId) ??
        orderedKeys[orderedKeys.length - 1];
      const card = cardKey ? cardsByKey.get(cardKey) : ensureCard(currentTurn, Math.max(1, currentStep), event.time);
      if (card) {
        card.seqs.push(event.seq);
        card.ptcDispatches.push({
          seq: event.seq,
          rootCallId,
          subCallId,
          name,
          argsPreview,
          rawArguments,
          isError,
          outputPreview: bounded.text,
          fullOutput,
        });
        if (isError || isErrorText(fullOutput)) {
          card.hasError = true;
        }
      }
      continue;
    }

    if (event.type === "tool/result") {
      const msg = asMessage(event);
      const callId =
        msg?.toolCallId ??
        String(
          (event.data?.["message"] as Record<string, unknown> | undefined)?.["toolCallId"] ?? "",
        );
      const turn =
        typeof event.data?.["turn"] === "number" ? (event.data["turn"] as number) : currentTurn;
      const step =
        typeof event.data?.["step"] === "number"
          ? (event.data["step"] as number)
          : Math.max(1, currentStep);
      const cardKey = callIdToCardKey.get(callId) ?? `${turn}:${step}`;
      const card = cardsByKey.get(cardKey) ?? ensureCard(turn, step, event.time);

      card.seqs.push(event.seq);
      const fullText = msg ? extractTextFromBlocks(msg.content, false) : "";
      const tokenCount = msg ? estimateMessage(msg) : estimateTextTokens(fullText);
      card.rawTokenCount += tokenCount;

      const meta = event.data?.["meta"] as Record<string, unknown> | undefined;
      const isError =
        Boolean(event.data?.["isError"]) ||
        Boolean(meta?.["isError"]) ||
        (typeof meta?.["exitCode"] === "number" && meta["exitCode"] !== 0) ||
        isErrorText(fullText);

      if (isError) card.hasError = true;

      const bounded = boundHeadTail(fullText, maxToolOutputPreviewTokens, event.seq);
      const toolName = callIdToToolName.get(callId);
      const outputEntry: StepToolOutput = {
        seq: event.seq,
        callId,
        isError,
        preview: bounded.text,
        fullText,
        tokenCount,
      };
      if (toolName) outputEntry.toolName = toolName;
      card.toolOutputs.push(outputEntry);
      continue;
    }
  }

  // Attach any trailing user excerpts in the span to the last card.
  if (pendingUserExcerpts.length > 0 && orderedKeys.length > 0) {
    const lastKey = orderedKeys[orderedKeys.length - 1]!;
    const lastCard = cardsByKey.get(lastKey)!;
    lastCard.userExcerpts.push(...pendingUserExcerpts);
    lastCard.seqs.push(...pendingUserSeqs);
    lastCard.rawTokenCount += pendingUserTokens;
  }

  // Live-side form: report the shadowed seqs in the caller's surface order (the order DSH
  // recorded them), not log order — a replacement stub sits late in the log but early on the
  // surface. The set is identical; only the presentation follows the surface.
  const orderedShadowedSeqs: number[] = shadowedSet !== undefined
    ? options.shadowedSeqs!.filter((seq) => shadowedCounted.has(seq))
    : shadowedSeqs;

  const cards: StepCard[] = orderedKeys.map((key) => {
    const c = cardsByKey.get(key)!;
    const sortedSeqs = [...new Set(c.seqs)].sort((a, b) => a - b);
    const seqRange: SeqRange = {
      start: sortedSeqs[0] ?? startSeq,
      end: sortedSeqs[sortedSeqs.length - 1] ?? startSeq,
    };
    const assistantText = c.assistantTextParts.join("\n").trim();
    let mergedToolCalls = c.toolCalls;
    if (c.inlineToolCalls.length > 0) {
      const seenCallIds = new Set(c.toolCalls.map((tc) => tc.callId).filter((id) => id.length > 0));
      const fallbackCalls = c.inlineToolCalls.filter((tc) =>
        tc.callId.length > 0 ? !seenCallIds.has(tc.callId) : c.toolCalls.length === 0,
      );
      if (fallbackCalls.length > 0) {
        mergedToolCalls = [...c.toolCalls, ...fallbackCalls];
      }
    }

    const card: StepCard = {
      cardId: c.cardId,
      turn: c.turn,
      step: c.step,
      time: c.time,
      seqRange,
      seqs: sortedSeqs,
      userExcerpts: c.userExcerpts,
      assistantText,
      toolCalls: mergedToolCalls,
      ptcDispatches: c.ptcDispatches,
      toolOutputs: c.toolOutputs,
      hasError: c.hasError,
      rawTokenCount: c.rawTokenCount,
      strippedReasoningTokens: c.strippedReasoningTokens,
      cardTokenEstimate: 0,
    };
    card.cardTokenEstimate = estimateTextTokens(serializeStepCardForJev(card));
    return card;
  });

  const turnOutline = buildTurnOutline(cards);
  const live = projectLiveSurface(events, liveUpToSeq, {
    applyPrunes: options.applyPrunesToLiveSurface ?? false,
  });

  // Bind prior-checkpoint manifest and compaction identity (design/16 P0-4):
  // Prefer an exact compactionId match when the prior summary carries one; otherwise use the
  // latest `plugin:onto-compact/manifest` at or before `liveUpToSeq`.
  if (shadowedCheckpointSeq !== undefined) {
    const matchedSummary =
      summaryRecords.find((s) => s.seq >= shadowedCheckpointSeq!) ??
      summaryRecords[summaryRecords.length - 1];
    if (matchedSummary?.compactionId !== undefined) {
      priorCheckpointCompactionId = matchedSummary.compactionId;
    }
  }
  let unmatchedManifestForCompactionId = false;
  if (priorCheckpointCompactionId !== undefined && manifestRecords.length > 0) {
    let matchedManifest = false;
    for (let i = manifestRecords.length - 1; i >= 0; i -= 1) {
      if (manifestRecords[i]!.compactionId === priorCheckpointCompactionId) {
        priorCheckpointManifest = manifestRecords[i]!.data;
        matchedManifest = true;
        break;
      }
    }
    if (!matchedManifest) {
      priorCheckpointManifest = undefined;
      unmatchedManifestForCompactionId = true;
    }
  }
  const resolvedSpanStart =
    shadowedSet !== undefined && hasShadowed && (startSeq > endSeq || minShadowedSeq < startSeq)
      ? Math.min(startSeq, endSeq, minShadowedSeq)
      : startSeq;
  const resolvedSpanEnd =
    shadowedSet !== undefined && hasShadowed && (startSeq > endSeq || maxShadowedSeq > endSeq)
      ? maxSpanSeq
      : endSeq;

  const projected: ProjectedSpan = {
    sessionId: session.header.id,
    delegationDepth: session.header.delegationDepth ?? 0,
    span: { start: resolvedSpanStart, end: resolvedSpanEnd },
    cards,
    turnOutline,
    shadowedRouteTokenCount,
    shadowedSeqs: orderedShadowedSeqs,
    liveSurfacePrefix: live.surface,
    lastActivityTime: live.lastActivityTime,
  };
  if (priorCheckpointText ?? live.priorCheckpointText) {
    projected.priorCheckpointText = priorCheckpointText ?? live.priorCheckpointText!;
  }
  const manifestSource =
    priorCheckpointManifest ??
    (unmatchedManifestForCompactionId ? undefined : live.priorCheckpointManifest);
  if (manifestSource !== undefined) {
    projected.priorCheckpointManifest = manifestSource;
    if (priorCheckpointCompactionId === undefined) {
      priorCheckpointCompactionId = extractManifestCompactionId(manifestSource);
    }
  }
  if (priorCheckpointSeq !== undefined) {
    projected.priorCheckpointSeq = priorCheckpointSeq;
  }
  if (priorCheckpointCompactionId !== undefined) {
    projected.priorCheckpointCompactionId = priorCheckpointCompactionId;
  }
  if (live.latestRequestHeader) {
    projected.latestRequestHeader = live.latestRequestHeader;
  }
  return projected;
}

/**
 * Generic cue vocabulary for lines that state a constraint, scope boundary, or premise the
 * agent must re-check later (prohibitions, approval gates, read-only rules, AND host / path /
 * version / language / owner-gate scoping). 100% session- and repo-agnostic.
 */
export const CONSTRAINT_CUE_RE =
  /\b(never|must not|do not|don't|only when|only on|only while|only valid|approval|approve|question card|explicit|forbidden|read-only|mode=ro|private message|do not leak|hard gate|landing target|wait for|reserved to|reserved for|limit(?:s|ed)? (?:it )?to|belongs in|belongs to|runs on|run on|answer in|reply in|respond in|language|opt-in|per command|applies to|apply it to|expires|valid until|out of scope|owner decision|owner's decision|don't patch|not ready|don't touch|do not touch|on this host|this box|this machine|in this repo|in this worktree|pins?|downgrade|decline|do not flash|do not remove)\b/i;

const JEV_CONSTRAINT_HINT_RE = CONSTRAINT_CUE_RE;

/**
 * Decode tool-call arguments for hint extraction: JSON object arguments carry newline-escaped
 * string values, so join their string fields with real line breaks; otherwise return the raw text.
 */
function decodeToolArguments(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return raw;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const parts: string[] = [];
      for (const val of Object.values(parsed as Record<string, unknown>)) {
        if (typeof val === "string") parts.push(val);
      }
      if (parts.length > 0) return parts.join("\n");
    }
  } catch {
    // fall through: truncated JSON preview
  }
  return raw;
}

function formatRawPtcArguments(args: unknown, maxChars = 16_000): string {
  if (args === undefined || args === null) return "";
  let text: string;
  if (typeof args === "string") {
    text = args;
  } else if (typeof args === "object" && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>;
    const lines: string[] = [];
    for (const [key, val] of Object.entries(rec)) {
      if (val === undefined || val === null) continue;
      if (typeof val === "string") {
        lines.push(`${key}: ${val}`);
      } else {
        try {
          lines.push(`${key}: ${JSON.stringify(val)}`);
        } catch {
          lines.push(`${key}: ${String(val)}`);
        }
      }
    }
    text = lines.join("\n");
  } else {
    try {
      text = JSON.stringify(args);
    } catch {
      text = String(args);
    }
  }
  if (text.length <= maxChars) return text;
  return boundHeadTail(text, Math.floor(maxChars / 4)).text;
}

const DIRECTIVE_CUE_RE =
  /\b(never|must not|do not|don't|only when|only on|only while|answer in|reply in|respond in|reserved to|reserved for|wait for|don't patch|don't touch|do not touch|do not flash|do not remove|decline|forbidden|apply it to)\b/gi;
const SCOPE_CUE_RE =
  /\b(owner|host|box|machine|repo|repository|worktree|language|version|pins?|downgrade|lockfile|proxy|opt-in|per command|home network|approval|question card|read-only|out of scope|safety|limit(?:s|ed)?|run on|runs on|channel)\b/gi;

/** Rank a rule-bearing line: imperative directives and scope/mechanism density outrank descriptive mentions. */
function scoreRuleLine(line: string): number {
  let score = 0;
  score += Math.min(6, 2 * (line.match(DIRECTIVE_CUE_RE)?.length ?? 0));
  score += Math.min(3, line.match(SCOPE_CUE_RE)?.length ?? 0);
  score += Math.min(3, line.match(new RegExp(JEV_CONSTRAINT_HINT_RE.source, "gi"))?.length ?? 0);
  if (/[=`]|https?:\/\/|\/[\w.-]+\/[\w.-]+/.test(line)) score += 1;
  if (/\*\*[^*]+\*\*/.test(line)) score += 1;
  if (/^(?:the following|instructions from|this (?:file|section)|## )/i.test(line)) score -= 2;
  return score;
}

function pickRuleLines(lines: string[], count: number): string[] {
  return lines
    .map((line, idx) => ({ line, idx, score: scoreRuleLine(line) }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, count)
    .sort((a, b) => a.idx - b.idx)
    .map((x) => x.line);
}

const lineKey = (line: string): string => line.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 72);

/** Hint from the FULL text using only rule lines not yet used by an earlier hint (line-level dedup). */
function extractNovelConstraintHint(text: string, usedLines: Set<string>, maxChars = 420): string | undefined {
  if (!text || text.length < 40) return undefined;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^(?:[-*•│]\s*)+/, ""))
    .filter((l) => l.length >= 16 && l.length <= 420 && JEV_CONSTRAINT_HINT_RE.test(l));
  if (lines.length === 0) return undefined;
  const picked = pickRuleLines(lines, 6).filter((l) => !usedLines.has(lineKey(l))).slice(0, 2);
  if (picked.length === 0) return undefined;
  for (const l of picked) usedLines.add(lineKey(l));
  return trimAtBoundary(picked.join(" ; "), maxChars);
}

/** Hint from the FULL text, dropping rule lines already visible inside the bounded preview. */
function extractHiddenConstraintHint(fullText: string, preview: string, maxChars = 420): string | undefined {
  if (!fullText || fullText.length <= preview.length + 40) return undefined;
  const lines = fullText
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^(?:[-*•│]\s*)+/, ""))
    .filter(
      (l) =>
        l.length >= 16 &&
        l.length <= 420 &&
        JEV_CONSTRAINT_HINT_RE.test(l) &&
        !preview.includes(l.slice(0, Math.min(60, l.length))),
    );
  if (lines.length === 0) return undefined;
  return trimAtBoundary(pickRuleLines(lines, 2).join(" ; "), maxChars);
}

const TECH_HEX_RE = /\b0x[0-9a-f]{2,}\b/gi;
const TECH_FLOAT_RE = /(?<![.\w])\d+\.\d+(?:e[+-]?\d+)?\b/gi;
const TECH_STRUCT_ABI_RE =
  /\.(?:rodata|data|text|bss)\b|\b(?:objdump|readelf|hexdump|struct|typedef|sizeof|offset|stride|abi|syscall|endian|float32|float64|double|uint\d+|int\d+|xmm\d+|ymm\d+|%r[a-z0-9]+|formula|parity|magic|crc\d*|checksum)\b/gi;
const TECH_KEY_NUM_RE =
  /\b[A-Za-z_][\w.-]*\s*(?:=|:)\s*-?(?:0x[0-9a-f]{2,}|\d+(?:\.\d+)?(?:\s*[x*×]\s*\d+)?)\b/gi;

function scoreTechnicalFactLine(line: string): number {
  let score = 0;
  score += Math.min(6, 2 * (line.match(TECH_HEX_RE)?.length ?? 0));
  score += Math.min(6, 2 * (line.match(TECH_FLOAT_RE)?.length ?? 0));
  score += Math.min(6, 2 * (line.match(TECH_STRUCT_ABI_RE)?.length ?? 0));
  score += Math.min(4, 2 * (line.match(TECH_KEY_NUM_RE)?.length ?? 0));
  return score;
}

/**
 * Extract bounded technical-fact hints from lines hidden beyond `visiblePreview`
 * (design/16 P1-1: hex constants, floating-point constants, `.rodata`/disassembly/register/
 * offset/struct/ABI/formula lines, or explicit `key = number` specs). Returns `undefined`
 * whenever `fullText` does not exceed `visiblePreview` or no hidden technical-fact line exists.
 */
export function extractHiddenTechnicalFactHint(
  fullText: string,
  visiblePreview: string,
  maxChars = 240,
): string | undefined {
  if (!fullText || fullText.length <= visiblePreview.length) return undefined;
  const scored: Array<{ line: string; idx: number; score: number }> = [];
  const rawLines = fullText.split(/\r?\n/);
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const cleaned = rawLines[idx]!.trim().replace(/^(?:[-*•│]\s*)+/, "");
    if (cleaned.length < 6 || cleaned.length > 360) continue;
    if (visiblePreview.includes(cleaned.slice(0, Math.min(60, cleaned.length)))) continue;
    const score = scoreTechnicalFactLine(cleaned);
    if (score <= 0) continue;
    scored.push({ line: cleaned, idx, score });
  }
  if (scored.length === 0) return undefined;
  const picked = scored
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, 3)
    .sort((a, b) => a.idx - b.idx)
    .map((x) => x.line);
  return trimAtBoundary(picked.join(" ; "), maxChars);
}

/**
 * Extract bounded constraint / scope-premise hints from EVERY payload surface of a card
 * (user excerpts, assistant text, direct tool-call arguments, PTC arguments/outputs, and plain
 * tool outputs). Used to (a) enrich JEV card serialization so truncated previews never hide a
 * rule, and (b) tell Hot Pass 2 exactly which rule each instinct-flagged seq carries.
 */
export function extractCardConstraintHints(card: StepCard, maxHints = 6, maxChars = 420): string[] {
  const hints: string[] = [];
  const usedLines = new Set<string>();
  const push = (text: string): void => {
    if (hints.length >= 12) return;
    const hint = extractNovelConstraintHint(text, usedLines, maxChars);
    if (!hint) return;
    hints.push(hint);
  };
  for (const u of card.userExcerpts) {
    if (u.sourceKind === "user" || u.sourceKind === "agent-message" || u.sourceKind === "agent-instructions") {
      push(u.fullText);
    }
  }
  push(card.assistantText);
  for (const tc of card.toolCalls) {
    if (tc.rawArguments.length > tc.argsPreview.length) push(decodeToolArguments(tc.rawArguments));
  }
  for (const p of card.ptcDispatches) {
    push(p.rawArguments ?? p.argsPreview);
    push(p.fullOutput);
  }
  for (const o of card.toolOutputs) {
    if (o.fullText.length > o.preview.length) push(o.fullText);
  }
  // Rank by directive strength (stable on original order) and keep the top `maxHints`.
  return hints
    .map((hint, idx) => ({ hint, idx, score: scoreRuleLine(hint) }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, maxHints)
    .sort((a, b) => a.idx - b.idx)
    .map((x) => x.hint);
}

/**
 * Serialize a StepCard into a compact JSON-friendly text block for JEV state windows.
 * Explicitly excludes raw assistant reasoning blocks. Every truncated surface (assistant text,
 * direct tool-call arguments, PTC arguments/outputs, plain tool outputs) carries a bounded
 * `[rules: …]` hint so a constraint or scope premise is never hidden by preview truncation.
 */
export function serializeStepCardForJev(card: StepCard): string {
  const lines: string[] = [
    `[${card.cardId}] turn=${card.turn} step=${card.step} seq=${card.seqRange.start}..${card.seqRange.end}${card.hasError ? " ERROR" : ""}`,
  ];

  for (const u of card.userExcerpts) {
    const hint = extractHiddenConstraintHint(u.fullText, u.preview);
    lines.push(`USER(${u.sourceKind},seq=${u.seq}): ${u.preview}${hint ? `\n  [rules: ${hint}]` : ""}`);
  }
  if (card.assistantText.length > 0) {
    const bounded = boundHeadTail(card.assistantText, 160, card.seqRange.start);
    const hint = extractHiddenConstraintHint(card.assistantText, bounded.text);
    const factHint = extractHiddenTechnicalFactHint(card.assistantText, bounded.text);
    lines.push(
      `ASSISTANT: ${bounded.text}${hint ? ` [rules: ${hint}]` : ""}${factHint ? ` [facts: ${factHint}]` : ""}`,
    );
  }
  if (card.toolCalls.length > 0) {
    const calls = card.toolCalls
      .map((tc) => {
        const decoded = decodeToolArguments(tc.rawArguments);
        const hint = extractHiddenConstraintHint(decoded, tc.argsPreview);
        return `${tc.name}(${tc.argsPreview})${hint ? ` [rules: ${hint}]` : ""}`;
      })
      .join("; ");
    lines.push(`TOOLS: ${calls}`);
  }
  if (card.ptcDispatches.length > 0) {
    const count = card.ptcDispatches.length;
    const argChars = count <= 2 ? 260 : count <= 4 ? 190 : 130;
    const outChars = count <= 2 ? 300 : count <= 4 ? 210 : 150;
    const ptcSummary = card.ptcDispatches
      .slice(0, 8)
      .map((p) => {
        const argBase = trimAtBoundary(p.argsPreview, argChars);
        const outBase = trimAtBoundary(p.outputPreview, outChars);
        // Hints come from the FULL payloads, skipping rule lines already visible in the previews
        // (previews are head+tail, so slicing by preview length would skip the middle rules).
        const rawArgHint = extractHiddenConstraintHint(p.rawArguments ?? "", argBase);
        const rawOutHint = extractHiddenConstraintHint(p.fullOutput, outBase);
        const hintParts = [rawArgHint, rawOutHint].filter((h): h is string => Boolean(h));
        const hintSuffix = hintParts.length > 0 ? ` [rules: ${hintParts.join(" / ")}]` : "";
        const factHint = extractHiddenTechnicalFactHint(p.fullOutput, outBase);
        const factSuffix = factHint ? ` [facts: ${factHint}]` : "";
        return `${p.name}${p.isError ? "[ERR]" : ""}(${argBase}) -> ${outBase}${hintSuffix}${factSuffix}`;
      })
      .join(" | ");
    const overflow =
      card.ptcDispatches.length > 8 ? ` (+${card.ptcDispatches.length - 8} more PTC)` : "";
    lines.push(`PTC[${card.ptcDispatches.length}]: ${ptcSummary}${overflow}`);
  }
  if (card.toolOutputs.length > 0 && card.ptcDispatches.length === 0) {
    const outs = card.toolOutputs
      .slice(0, 4)
      .map((o) => {
        const visible = trimAtBoundary(o.preview, 600);
        const hint = extractHiddenConstraintHint(o.fullText, visible);
        const factHint = extractHiddenTechnicalFactHint(o.fullText, visible);
        return `${o.toolName ?? "tool"}${o.isError ? "[ERR]" : ""}(seq=${o.seq}): ${visible}${hint ? ` [rules: ${hint}]` : ""}${factHint ? ` [facts: ${factHint}]` : ""}`;
      })
      .join(" | ");
    lines.push(`OUT: ${outs}`);
  } else if (card.toolOutputs.some((o) => o.isError)) {
    const errOuts = card.toolOutputs
      .filter((o) => o.isError)
      .slice(0, 3)
      .map((o) => `${o.toolName ?? "tool"}[ERR](seq=${o.seq}): ${trimAtBoundary(o.preview, 260)}`)
      .join(" | ");
    lines.push(`ERR_OUT: ${errOuts}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Generic Intra-Turn Topic & Action Signal Extraction (100% session-agnostic)
// ---------------------------------------------------------------------------

interface CardTopicSignals {
  /** Primary topic keys used to detect mid-turn task/branch/worktree/subagent switches. */
  switchKeys: string[];
  /** Displayable topic anchors for the outline. */
  topicAnchors: string[];
  /** Compact action descriptions (PTC/tool descriptions, subagent spawns, writes). */
  notableActions: string[];
  /** True when the card carries a spliced non-system user or inter-agent message. */
  hasSplicedMessage: boolean;
}

const OUTLINE_PASSIVE_BANNER_RE =
  /^\[[^\]]*\binbox\s+notice\b|\binbox\s+update:\s*\d+\s+message/i;

function extractCardTopicSignals(card: StepCard): CardTopicSignals {
  const switchSet = new Set<string>();
  const anchorSet = new Set<string>();
  const actions: string[] = [];

  const scanBlob = (text: string): void => {
    if (!text) return;
    // Task/thread/channel references like `#topic:#15`, `dm:@user:#1`
    for (const m of text.match(/#[a-zA-Z0-9_-]+:#[0-9]+|dm:@[a-zA-Z0-9_.-]+(?::#[0-9]+)?/g) ?? []) {
      const clean = m.replace(/[.,;:)'"`]+$/, "");
      switchSet.add(clean);
      anchorSet.add(clean);
    }
    // Generic task/feature/fix branches like `task/foo-15`
    for (const m of text.match(/\b(?:task|feat|fix|chore|hotfix)\/[a-zA-Z0-9._-]+/g) ?? []) {
      const clean = m.replace(/[.,;:)'"`]+$/, "");
      switchSet.add(clean);
      anchorSet.add(clean);
    }
    // Top-level `/tmp/<dir>` worktree roots (avoid sub-path spam)
    for (const m of text.match(/\/tmp\/[a-zA-Z0-9._-]+/g) ?? []) {
      const clean = m.replace(/[.,;:)'"`]+$/, "");
      if (clean.length >= 8 && !clean.endsWith(".orig") && !clean.endsWith(".txt")) {
        switchSet.add(clean);
        anchorSet.add(clean);
      }
    }
  };

  let hasSplicedMessage = false;
  for (const u of card.userExcerpts) {
    scanBlob(u.preview);
    if (
      u.sourceKind === "agent-message" ||
      u.sourceKind === "subagent-settled" ||
      (u.sourceKind === "user" && !OUTLINE_PASSIVE_BANNER_RE.test(u.fullText.trim()))
    ) {
      hasSplicedMessage = true;
    }
    if (u.sourceKind === "user" && OUTLINE_PASSIVE_BANNER_RE.test(u.fullText.trim())) {
      const targetMatch = /(?:task\s+|target\s+)(#[a-zA-Z0-9_-]+:#[0-9]+|dm:@[a-zA-Z0-9_.-]+)/i.exec(
        u.fullText,
      );
      if (targetMatch?.[1]) {
        switchSet.add(targetMatch[1]);
        anchorSet.add(targetMatch[1]);
      }
    }
  }

  scanBlob(card.assistantText.slice(0, 1200));

  for (const p of card.ptcDispatches) {
    const rawArgs = p.rawArguments ?? p.argsPreview;
    scanBlob(rawArgs.slice(0, 1600));
    scanBlob(p.outputPreview.slice(0, 600));

    const descMatch = /(?:^|\n)description:\s*([^\n]{6,120})/m.exec(rawArgs);
    const fileMatch = /(?:^|\n)file_path:\s*([^\n]{4,120})/m.exec(rawArgs);
    if (p.name === "subagent") {
      const spawned = /started subagent\s+([a-zA-Z0-9._-]+)/i.exec(p.fullOutput);
      const subName = spawned?.[1];
      if (subName) {
        switchSet.add(`subagent:${subName}`);
        anchorSet.add(`subagent:${subName}`);
      }
      const desc = descMatch?.[1]?.trim() ?? trimAtBoundary(p.argsPreview, 80);
      actions.push(`subagent(${subName ?? "spawn"}: ${trimAtBoundary(desc, 72)})`);
    } else if (descMatch?.[1]) {
      actions.push(`${p.name}: ${trimAtBoundary(descMatch[1].trim(), 72)}`);
    } else if (fileMatch?.[1] && (p.name === "write" || p.name === "edit")) {
      const fp = fileMatch[1].trim();
      const shortPath = fp.split("/").slice(-2).join("/");
      actions.push(`${p.name}(${shortPath})`);
    }
  }

  for (const tc of card.toolCalls) {
    if (tc.name !== "run_code") {
      scanBlob(tc.argsPreview);
      if (tc.name === "subagent") {
        actions.push(`subagent(${trimAtBoundary(tc.argsPreview, 72)})`);
      }
    }
  }

  return {
    switchKeys: [...switchSet],
    topicAnchors: [...anchorSet].slice(0, 10),
    notableActions: [...new Set(actions)].slice(0, 4),
    hasSplicedMessage,
  };
}

function summarizeCardGroup(
  cards: readonly StepCard[],
  signalsByCard: ReadonlyMap<string, CardTopicSignals>,
): Omit<TurnOutlineSegment, "segmentIndex" | "segmentCount"> {
  const first = cards[0]!;
  const last = cards[cards.length - 1]!;

  const userTexts = cards
    .flatMap((c) => c.userExcerpts)
    .map((u) => `[${u.sourceKind}@${u.seq}] ${trimAtBoundary(u.preview.replace(/\s+/g, " "), 220)}`);
  const selectedUserTexts =
    userTexts.length <= 5
      ? userTexts
      : [...userTexts.slice(0, 3), "...", ...userTexts.slice(-2)];
  const userExcerpt = selectedUserTexts.join(" ; ") || "(continuation)";

  const toolNames = [...new Set(cards.flatMap((c) => c.toolCalls.map((t) => t.name)))];
  const ptcToolNames = [
    ...new Set(cards.flatMap((c) => c.ptcDispatches.map((p) => p.name))),
  ];
  const errorCount = cards.filter((c) => c.hasError).length;

  let assistantClosing = "";
  for (let i = cards.length - 1; i >= 0; i--) {
    const txt = cards[i]!.assistantText.trim();
    if (txt.length > 0) {
      assistantClosing = trimAtBoundary(txt.replace(/\s+/g, " "), 280);
      break;
    }
  }

  const allAnchors: string[] = [];
  const allActions: string[] = [];
  for (const c of cards) {
    const sig = signalsByCard.get(c.cardId);
    if (!sig) continue;
    allAnchors.push(...sig.topicAnchors);
    allActions.push(...sig.notableActions);
  }
  const uniqueAnchors = [...new Set(allAnchors)].slice(0, 10);
  const uniqueActions = [...new Set(allActions)];
  const selectedActions =
    uniqueActions.length <= 5
      ? uniqueActions
      : [...uniqueActions.slice(0, 2), "...", ...uniqueActions.slice(-3)];

  return {
    startTime: first.time,
    endTime: last.time,
    seqRange: { start: first.seqRange.start, end: last.seqRange.end },
    stepCount: cards.length,
    userExcerpt,
    toolNames,
    ptcToolNames,
    errorCount,
    assistantClosing,
    topicAnchors: uniqueAnchors,
    notableActions: selectedActions,
  };
}

/**
 * Split a long or multi-topic turn into chronological intra-turn segments whenever
 * mid-turn spliced messages, distinct task/branch/worktree/subagent switches, or
 * long execution runs occur.
 */
function segmentTurnCards(
  turnCards: readonly StepCard[],
  signalsByCard: ReadonlyMap<string, CardTopicSignals>,
): StepCard[][] {
  if (turnCards.length <= 4) {
    return [[...turnCards]];
  }

  const MAX_STEPS_PER_SEGMENT = 28;
  const MAX_SEGMENTS_PER_TURN = 7;

  const segments: StepCard[][] = [];
  let current: StepCard[] = [];
  const seenKeysInTurn = new Set<string>();

  for (let i = 0; i < turnCards.length; i++) {
    const card = turnCards[i]!;
    const sig = signalsByCard.get(card.cardId);
    const cardKeys = sig?.switchKeys ?? [];
    const novelKeys = cardKeys.filter((k) => !seenKeysInTurn.has(k));
    const hasNovelWorktreeOrBranchOrSubagent = novelKeys.some(
      (k) =>
        k.startsWith("/tmp/") ||
        k.startsWith("subagent:") ||
        /^(?:task|feat|fix|chore|hotfix)\//.test(k) ||
        /^#[^#]+:#\d+$/.test(k) ||
        k.startsWith("dm:@"),
    );

    const shouldSplit =
      (hasNovelWorktreeOrBranchOrSubagent && current.length >= 1) ||
      (sig?.hasSplicedMessage && current.length >= 3) ||
      current.length >= MAX_STEPS_PER_SEGMENT;

    if (shouldSplit) {
      segments.push(current);
      current = [];
    }

    current.push(card);
    for (const k of cardKeys) {
      seenKeysInTurn.add(k);
    }
  }
  if (current.length > 0) {
    segments.push(current);
  }

  // Keep segment count compact while preserving distinct tail transitions.
  while (segments.length > MAX_SEGMENTS_PER_TURN) {
    let bestMergeIdx = 0;
    let bestCombinedLen = Number.POSITIVE_INFINITY;
    const maxIdx = Math.max(0, segments.length - 3);
    for (let i = 0; i <= maxIdx; i++) {
      const combined = segments[i]!.length + segments[i + 1]!.length;
      if (combined < bestCombinedLen) {
        bestCombinedLen = combined;
        bestMergeIdx = i;
      }
    }
    const merged = [...segments[bestMergeIdx]!, ...segments[bestMergeIdx + 1]!];
    segments.splice(bestMergeIdx, 2, merged);
  }

  return segments;
}

/**
 * Deterministic cold-cache turn outline for Pass 0 on the cheap model.
 * Surfaces intra-turn segments whenever a turn is long or switches tasks/worktrees/subagents mid-turn.
 */
export function buildTurnOutline(cards: readonly StepCard[]): TurnOutlineEntry[] {
  const byTurn = new Map<number, StepCard[]>();
  const signalsByCard = new Map<string, CardTopicSignals>();
  for (const card of cards) {
    const list = byTurn.get(card.turn) ?? [];
    list.push(card);
    byTurn.set(card.turn, list);
    signalsByCard.set(card.cardId, extractCardTopicSignals(card));
  }

  const turns = [...byTurn.keys()].sort((a, b) => a - b);
  return turns.map((turn) => {
    const turnCards = byTurn.get(turn)!;
    const wholeSummary = summarizeCardGroup(turnCards, signalsByCard);
    const rawSegments = segmentTurnCards(turnCards, signalsByCard);

    const entry: TurnOutlineEntry = {
      turn,
      ...wholeSummary,
    };

    if (rawSegments.length > 1) {
      entry.segments = rawSegments.map((segCards, idx) => ({
        segmentIndex: idx + 1,
        segmentCount: rawSegments.length,
        ...summarizeCardGroup(segCards, signalsByCard),
      }));
    }

    return entry;
  });
}

/**
 * Render the cold-cache turn outline as bounded text fitting cleanly inside one cheap LLM request.
 * Multi-segment turns expand into explicit chronological intra-turn segment lines with topic anchors
 * and notable actions so mid-turn task switches are visible to Pass 0.
 */
export function formatTurnOutline(
  outline: readonly TurnOutlineEntry[],
  maxTokens = 6_000,
): string {
  const lines: string[] = [];

  for (const entry of outline) {
    const iso = entry.startTime > 0 ? new Date(entry.startTime).toISOString() : "unknown";
    if (entry.segments && entry.segments.length > 1) {
      lines.push(
        `Turn ${entry.turn} (${iso}, seq ${entry.seqRange.start}..${entry.seqRange.end}, ${entry.stepCount} steps across ${entry.segments.length} intra-turn segments):`,
      );
      for (const seg of entry.segments) {
        const ptc = seg.ptcToolNames.length > 0 ? ` ptc=[${seg.ptcToolNames.join(",")}]` : "";
        const errs = seg.errorCount > 0 ? ` errors=${seg.errorCount}` : "";
        const topics = seg.topicAnchors.length > 0 ? ` topics=[${seg.topicAnchors.join(", ")}]` : "";
        const actions =
          seg.notableActions.length > 0 ? ` | actions: ${seg.notableActions.join(" ; ")}` : "";
        const userPart =
          seg.userExcerpt && seg.userExcerpt !== "(continuation)"
            ? ` | user: ${seg.userExcerpt}`
            : "";
        const closing = seg.assistantClosing ? ` | closing: ${seg.assistantClosing}` : "";
        lines.push(
          `  - Turn ${entry.turn} [seg ${seg.segmentIndex}/${seg.segmentCount}] (seq ${seg.seqRange.start}..${seg.seqRange.end}, ${seg.stepCount} steps${errs}):${topics}${ptc}${userPart}${actions}${closing}`,
        );
      }
    } else {
      const tools = entry.toolNames.join(",") || "none";
      const ptc = entry.ptcToolNames.length > 0 ? ` ptc=[${entry.ptcToolNames.join(",")}]` : "";
      const errs = entry.errorCount > 0 ? ` errors=${entry.errorCount}` : "";
      const topics =
        entry.topicAnchors && entry.topicAnchors.length > 0
          ? ` topics=[${entry.topicAnchors.join(", ")}]`
          : "";
      const actions =
        entry.notableActions && entry.notableActions.length > 0 && !entry.assistantClosing
          ? ` | actions: ${entry.notableActions.join(" ; ")}`
          : "";
      const closing = entry.assistantClosing ? ` | closing: ${entry.assistantClosing}` : "";
      lines.push(
        `Turn ${entry.turn} (${iso}, seq ${entry.seqRange.start}..${entry.seqRange.end}, ${entry.stepCount} steps${errs}): tools=[${tools}]${ptc}${topics} | user: ${entry.userExcerpt}${actions}${closing}`,
      );
    }
  }

  return boundHeadTail(lines.join("\n"), maxTokens).text;
}
