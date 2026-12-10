/**
 * Seq-addressed retrieval backend for the WS7 search-enabled probe harness.
 *
 * Honesty contract: the backend serves real event content parsed from the actual
 * ac193334 session log. Parsing reuses the repo's existing projector
 * (`dist/projector.js` — `loadDshSessionFile`/`parseDshJsonl`); no new parser is
 * written here, and no curated cheat sheet exists anywhere. Rendering mirrors the
 * `l1-jev-seq.py` labeling aid: messages carry their full text content (reasoning
 * omitted), tool calls carry name + arguments, everything else is compact JSON.
 */
import { pathToFileURL } from "node:url";

/** Minimal structural view of the events the projector returns. */
export interface SessionEvent {
  type: string;
  seq: number;
  time: number;
  surfaceOp?: "append" | "replace";
  data?: Record<string, unknown>;
}

export interface RenderedSession {
  /** seq -> rendered text of that event ("" for seqs with no event). */
  bySeq: Map<number, string>;
  /** seq -> event type. */
  typeBySeq: Map<number, string>;
  minSeq: number;
  maxSeq: number;
  totalEvents: number;
}

interface ProjectorModule {
  loadDshSessionFile(filePath: string): {
    header: unknown;
    events: SessionEvent[];
  };
}

/** Load the real session log through the repo's compiled projector. Never parses JSONL itself. */
export async function loadSessionEventsViaProjector(
  sessionLogAbsPath: string,
  projectorModuleAbsPath: string,
): Promise<SessionEvent[]> {
  const projector = (await import(
    pathToFileURL(projectorModuleAbsPath).href
  )) as ProjectorModule;
  const session = projector.loadDshSessionFile(sessionLogAbsPath);
  if (!session.events || session.events.length === 0) {
    throw new Error(`Projector returned no events for ${sessionLogAbsPath}`);
  }
  return session.events;
}

function stringifyCompact(value: unknown, maxChars: number): string {
  if (typeof value === "string") {
    return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…[+${value.length - maxChars} chars]`;
  }
  if (value === undefined || value === null) return "";
  try {
    const s = JSON.stringify(value);
    return s.length <= maxChars ? s : `${s.slice(0, maxChars)}…[+${s.length - maxChars} chars]`;
  } catch {
    return String(value).slice(0, maxChars);
  }
}

function renderContentBlocks(content: unknown, maxChars: number): string {
  if (typeof content === "string") {
    return content.length <= maxChars ? content : `${content.slice(0, maxChars)}…[+${content.length - maxChars} chars]`;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object") {
        const rec = block as Record<string, unknown>;
        if (rec["type"] === "text" && typeof rec["text"] === "string") {
          parts.push(rec["text"] as string);
        } else if (rec["type"] === "reasoning") {
          parts.push("[reasoning omitted]");
        } else if (rec["type"] === "tool-call") {
          parts.push(
            `[tool-call ${String(rec["name"] ?? "?")} id=${String(rec["callId"] ?? rec["id"] ?? "?")}] ${stringifyCompact(rec["arguments"], 4000)}`,
          );
        } else {
          parts.push(stringifyCompact(rec, 400));
        }
      } else {
        parts.push(String(block));
      }
    }
    const joined = parts.join("\n");
    return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars)}…[+${joined.length - maxChars} chars]`;
  }
  return stringifyCompact(content, maxChars);
}

const MESSAGE_TYPES = new Set([
  "user/message",
  "assistant/message",
  "tool/result",
  "system/message",
  "developer/message",
]);

/**
 * Render one event in the l1-jev-seq.py style. Message bodies render up to
 * `messageCap` chars (default 6000 — fuller than the labeling aid's 4000);
 * structural/noise events render as compact JSON so nothing is silently invisible.
 */
export function renderEvent(event: SessionEvent, messageCap = 6000): string {
  const data = (event.data ?? {}) as Record<string, unknown>;
  const lines: string[] = [];
  const meta: string[] = [`seq ${event.seq}`, `type=${event.type}`];
  if (event.surfaceOp) meta.push(`op=${event.surfaceOp}`);
  if (event.time) meta.push(`t=${event.time}`);
  lines.push(`--- ${meta.join(" ")}`);

  if (MESSAGE_TYPES.has(event.type)) {
    const msg = (typeof data["message"] === "object" && data["message"] !== null
      ? (data["message"] as Record<string, unknown>)
      : data) as Record<string, unknown>;
    if (msg["toolCallId"]) lines.push(`  toolCallId=${String(msg["toolCallId"])}`);
    if (data["isError"] === true) lines.push("  isError=True");
    lines.push(renderContentBlocks(msg["content"], messageCap));
  } else if (event.type === "tool/call") {
    lines.push(`  name=${String(data["name"] ?? "?")} callId=${String(data["callId"] ?? "?")}`);
    lines.push(stringifyCompact(data["arguments"], messageCap));
  } else if (event.type === "tool/ptc-dispatch") {
    lines.push(
      `  name=${String(data["name"] ?? "?")} root=${String(data["rootCallId"] ?? "?")} isError=${String(data["isError"] ?? false)}`,
    );
    lines.push(`  ARGS: ${stringifyCompact(data["arguments"], 2000)}`);
    lines.push(`  OUT: ${renderContentBlocks(data["content"], messageCap)}`);
  } else {
    lines.push(stringifyCompact(data, 1200));
  }
  return lines.join("\n");
}

/** Build the rendered corpus once; searches and reads then cost nothing. */
export function buildRenderedSession(events: readonly SessionEvent[]): RenderedSession {
  const bySeq = new Map<number, string>();
  const typeBySeq = new Map<number, string>();
  let minSeq = Number.MAX_SAFE_INTEGER;
  let maxSeq = 0;
  for (const event of events) {
    bySeq.set(event.seq, renderEvent(event));
    typeBySeq.set(event.seq, event.type);
    if (event.seq < minSeq) minSeq = event.seq;
    if (event.seq > maxSeq) maxSeq = event.seq;
  }
  return { bySeq, typeBySeq, minSeq, maxSeq, totalEvents: events.length };
}

export interface RetrievalBackendOptions {
  /** Max chars a single read_events response may carry (default 30000). */
  readEventsOutputCapChars?: number;
  /** Max hits search_history returns (default 8). */
  searchMaxHits?: number;
  /** Snippet radius around a match (default 240 chars each side). */
  snippetRadiusChars?: number;
}

export interface SearchHit {
  seq: number;
  type: string;
  matchedTerms: string[];
  snippet: string;
}

export class RetrievalBackend {
  private readonly rendered: RenderedSession;
  private readonly readCap: number;
  private readonly searchMaxHits: number;
  private readonly snippetRadius: number;
  /** Lowercased render cache, built lazily. */
  private readonly lowerBySeq = new Map<number, string>();

  constructor(rendered: RenderedSession, options: RetrievalBackendOptions = {}) {
    this.rendered = rendered;
    this.readCap = options.readEventsOutputCapChars ?? 30_000;
    this.searchMaxHits = options.searchMaxHits ?? 8;
    this.snippetRadius = options.snippetRadiusChars ?? 240;
  }

  get minSeq(): number {
    return this.rendered.minSeq;
  }

  get maxSeq(): number {
    return this.rendered.maxSeq;
  }

  private lowerText(seq: number): string {
    let cached = this.lowerBySeq.get(seq);
    if (cached === undefined) {
      cached = (this.rendered.bySeq.get(seq) ?? "").toLowerCase();
      this.lowerBySeq.set(seq, cached);
    }
    return cached;
  }

  /** Session-history read, seq-addressed like DSH's `session_event_read`. */
  readEvents(startSeq: number, endSeq: number): string {
    if (!Number.isInteger(startSeq) || !Number.isInteger(endSeq)) {
      return `error: start_seq and end_seq must be integers`;
    }
    if (startSeq > endSeq) {
      return `error: start_seq (${startSeq}) must be <= end_seq (${endSeq})`;
    }
    if (endSeq - startSeq > 60) {
      return `error: range too large (max 60 seqs per read); asked ${endSeq - startSeq + 1}`;
    }
    if (endSeq < this.rendered.minSeq || startSeq > this.rendered.maxSeq) {
      return `no events in seq range ${startSeq}..${endSeq} (session spans ${this.rendered.minSeq}..${this.rendered.maxSeq})`;
    }
    const chunks: string[] = [];
    let chars = 0;
    let truncatedAt: number | undefined;
    for (let seq = startSeq; seq <= endSeq; seq++) {
      const text = this.rendered.bySeq.get(seq);
      if (!text) continue;
      if (chars + text.length + 2 > this.readCap) {
        truncatedAt = seq;
        break;
      }
      chunks.push(text);
      chars += text.length + 2;
    }
    if (chunks.length === 0) {
      return `no event content in seq range ${startSeq}..${endSeq}`;
    }
    const body = chunks.join("\n\n");
    if (truncatedAt !== undefined) {
      return `${body}\n\n[output truncated at output cap before seq ${truncatedAt}; narrow the range]`;
    }
    return body;
  }

  /** Lightweight keyword index over rendered events. Terms are case-insensitive
   *  whitespace-separated words >= 3 chars; hits rank by distinct-term count then seq. */
  searchHistory(query: string, maxHits?: number): string {
    const terms = query
      .toLowerCase()
      .split(/[^a-z0-9_#@/.:-]+/i)
      .map((t) => t.trim())
      .filter((t) => t.length >= 3);
    if (terms.length === 0) {
      return `error: query must contain at least one searchable term (>= 3 chars)`;
    }
    const limit = Math.max(1, Math.min(maxHits ?? this.searchMaxHits, 20));
    const hits: SearchHit[] = [];
    for (const [seq, type] of this.rendered.typeBySeq) {
      const lower = this.lowerText(seq);
      if (lower.length === 0) continue;
      const matched = terms.filter((t) => lower.includes(t));
      if (matched.length === 0) continue;
      hits.push({
        seq,
        type,
        matchedTerms: matched,
        snippet: this.snippetFor(seq, matched[0]!),
      });
    }
    hits.sort((a, b) => b.matchedTerms.length - a.matchedTerms.length || a.seq - b.seq);
    const top = hits.slice(0, limit);
    if (top.length === 0) {
      return `no events match query terms [${terms.join(", ")}]`;
    }
    const lines = top.map(
      (h) =>
        `seq ${h.seq} (${h.type}) terms=[${h.matchedTerms.join(", ")}]\n  …${h.snippet}…`,
    );
    return (
      `${top.length} hit(s) of ${hits.length} total matching [${terms.join(", ")}] — ` +
      `use read_events(start_seq, end_seq) to read full event content:\n` +
      lines.join("\n")
    );
  }

  private snippetFor(seq: number, term: string): string {
    const raw = this.rendered.bySeq.get(seq) ?? "";
    const idx = raw.toLowerCase().indexOf(term);
    const center = idx === -1 ? 0 : idx;
    const start = Math.max(0, center - this.snippetRadius);
    const end = Math.min(raw.length, center + term.length + this.snippetRadius);
    return raw.slice(start, end).replace(/\s+/g, " ").trim();
  }
}
