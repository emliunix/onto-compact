/**
 * WS-C1 — deterministic evidence signals for the five design/04 categories.
 *
 * Two jobs, both zero model spend:
 *
 * 1. **Degraded-window answers.** Every category predicate may declare a
 *    `heuristicProbability`; these extractors are what that function reads, so a window whose
 *    JEV call failed still answers from evidence rather than from a constant.
 * 2. **The evidence pool authoring is checked against.** The no-invention discipline is only
 *    real if something can check it: an authored record must cite a seq that exists and a
 *    load-bearing field the evidence carries. These extractors produce exactly those
 *    checkable facts.
 *
 * Nothing here authors prose. Every output is a verbatim span or a deterministic relation
 * between verbatim spans.
 */

import type { StepCard } from "../types.js";

// ---------------------------------------------------------------------------
// Card text access
// ---------------------------------------------------------------------------

/** Everything a card carries, newline-joined: the text every extractor reads. */
export function cardBlob(card: StepCard): string {
  return [
    ...card.userExcerpts.map((u) => u.fullText || u.preview),
    card.assistantText,
    ...card.toolCalls.map((t) => `${t.name} ${t.argsPreview} ${t.rawArguments}`),
    ...card.toolOutputs.map((o) => o.fullText || o.preview),
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

/** Owner-authored text only: the intent frame and the lexicon key on what the owner said. */
export function ownerText(card: StepCard): string {
  return card.userExcerpts.map((u) => u.fullText || u.preview).join("\n");
}

function oneLine(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1).trimEnd()}…` : flat;
}

// ---------------------------------------------------------------------------
// Dead ends — deterministic tool-error friction
// ---------------------------------------------------------------------------

export interface ToolErrorCandidate {
  cardId: string;
  evidenceSeq: number;
  /** The tool invocation that failed, as the card names it. */
  approach: string;
  /** The failure text the tool returned. Load-bearing. */
  whyDead: string;
}

const MAX_APPROACH_CHARS = 120;
const MAX_WHY_DEAD_CHARS = 160;

/**
 * Structured `isError` friction: the channel the budget scan validated. A candidate is only
 * emitted when BOTH the invocation and the failure text exist — a tool error with no readable
 * failure is not a scar, it is a noise card.
 */
export function extractToolErrorCandidates(cards: readonly StepCard[]): ToolErrorCandidate[] {
  const out: ToolErrorCandidate[] = [];
  for (const card of cards) {
    const callsById = new Map(card.toolCalls.map((call) => [call.callId, call]));
    for (const output of card.toolOutputs) {
      if (!output.isError) continue;
      const failure = oneLine(output.fullText || output.preview, MAX_WHY_DEAD_CHARS);
      if (failure.length === 0) continue;
      const call = callsById.get(output.callId);
      const approach = oneLine(
        call ? `${call.name} ${call.argsPreview}` : (output.toolName ?? ""),
        MAX_APPROACH_CHARS,
      );
      if (approach.length === 0) continue;
      out.push({
        cardId: card.cardId,
        evidenceSeq: output.seq,
        approach,
        whyDead: failure,
      });
    }
  }
  return out;
}

/** Owner-correction friction: an owner message that redirects the approach just taken. */
const OWNER_CORRECTION_RE =
  /\b(don'?t|do not|stop|never|instead|not that|wrong|no,|revert|undo|abandon|drop that|scrap)\b/i;

export interface OwnerCorrectionCandidate {
  cardId: string;
  evidenceSeq: number;
  /** What the owner told the agent to stop doing, verbatim. */
  approach: string;
  /** The owner's stated reason, when the message carries one. */
  whyDead: string;
}

export function extractOwnerCorrectionCandidates(
  cards: readonly StepCard[],
): OwnerCorrectionCandidate[] {
  const out: OwnerCorrectionCandidate[] = [];
  for (const card of cards) {
    for (const excerpt of card.userExcerpts) {
      const text = excerpt.fullText || excerpt.preview;
      if (!OWNER_CORRECTION_RE.test(text)) continue;
      const flat = oneLine(text, MAX_APPROACH_CHARS + MAX_WHY_DEAD_CHARS);
      if (flat.length === 0) continue;
      // The reason is only present when the message carries a causal clause; without one the
      // record is dropped rather than padded with a guess.
      const reason = /(?:\bbecause\b|\bsince\b|\b—|--|:)\s*(.+)$/i.exec(flat);
      if (!reason || !reason[1]) continue;
      out.push({
        cardId: card.cardId,
        evidenceSeq: excerpt.seq,
        approach: oneLine(flat.slice(0, reason.index), MAX_APPROACH_CHARS),
        whyDead: oneLine(reason[1], MAX_WHY_DEAD_CHARS),
      });
    }
  }
  return out.filter((c) => c.approach.length > 0 && c.whyDead.length > 0);
}

// ---------------------------------------------------------------------------
// Environment facts — version / service strings
// ---------------------------------------------------------------------------

export interface VersionReading {
  cardId: string;
  observedAtSeq: number;
  /** The package / tool / service the reading belongs to. */
  subject: string;
  /** The observed value, verbatim. */
  value: string;
  /** A command in the same card that re-reads it, when the card carries one. */
  verificationHandle?: string;
}

/**
 * A numeric state reading: a dotted version string OR a bare count. Both classes are what the
 * env-facts incidents actually carry — a lockfile version, a service port, a validated commit
 * or tag count. The subject requirement below is what keeps the bare-integer branch honest:
 * a number with no readable subject is not a fact about anything and is not emitted.
 *
 * Stated over-count direction: the bare-integer branch will read counts the session never
 * treated as environment state. That is the deliberate bias — the authoring pass and the
 * conflict requirement both narrow it downstream, and a missed reading costs a fact while a
 * spurious one costs a dropped record in the receipt.
 */
const VERSION_RE =
  /(?<![\w.])v?(\d{1,4}\.\d{1,4}(?:\.\d{1,4})?(?:[-+][0-9A-Za-z.-]+)?|\d{2,7})(?![\w.])/g;
const SUBJECT_BEFORE_RE =
  /([A-Za-z][\w.@/-]{1,40})\s*(?:@|={1,3}|:|is|at|version|pins?|runs?|reports?|says?)?\s*$/;

const COMMAND_HANDLE_RE =
  /(?:^|\s)((?:[\w./-]+\s+)*?(?:--version|-V\b|version\b|status\b|rev-parse\b|show\b|list\b|info\b|ping\b|curl\b|systemctl\b|journalctl\b|ls\b|cat\b|head\b|which\b|env\b|printenv\b)[\w\s./:=@'"-]{0,80})/i;

/** A command-shaped span in a card that could re-check a reading. Extraction, never invention. */
export function extractVerificationHandles(card: StepCard): string[] {
  const handles = new Set<string>();
  for (const call of card.toolCalls) {
    const candidate = oneLine(`${call.name} ${call.argsPreview}`, 120);
    if (candidate.length > 0) handles.add(candidate);
  }
  const blob = cardBlob(card);
  for (const match of blob.matchAll(new RegExp(COMMAND_HANDLE_RE.source, "gi"))) {
    const handle = oneLine(match[1] ?? "", 120);
    if (handle.length >= 4) handles.add(handle);
  }
  return [...handles];
}

/**
 * Version readings with their subject token. The subject is the nearest preceding identifier;
 * a reading with no readable subject cannot participate in conflict detection and is not
 * emitted, because an unattributable version is not a fact about anything.
 */
export function extractVersionReadings(cards: readonly StepCard[]): VersionReading[] {
  const out: VersionReading[] = [];
  for (const card of cards) {
    const blob = cardBlob(card);
    const handles = extractVerificationHandles(card);
    for (const match of blob.matchAll(VERSION_RE)) {
      const value = match[1];
      if (!value) continue;
      const before = blob.slice(Math.max(0, match.index - 60), match.index);
      const subjectMatch = SUBJECT_BEFORE_RE.exec(before);
      const subject = subjectMatch?.[1];
      if (!subject || /^\d+$/.test(subject)) continue;
      out.push({
        cardId: card.cardId,
        observedAtSeq: card.seqRange.start,
        subject,
        value,
        ...(handles[0] ? { verificationHandle: handles[0] } : {}),
      });
    }
  }
  return out;
}

export interface ServiceReading {
  cardId: string;
  observedAtSeq: number;
  subject: string;
  /** The state the evidence states, verbatim. */
  state: string;
  verificationHandle?: string;
}

const SERVICE_UNIT_RE = /\b([\w.-]+\.service)\b/g;
const HOST_PORT_RE = /\b([A-Za-z0-9][\w.-]{0,60}):(\d{2,5})\b/g;

/** Service units and host:port endpoints, with the state phrase the card carries. */
export function extractServiceReadings(cards: readonly StepCard[]): ServiceReading[] {
  const out: ServiceReading[] = [];
  for (const card of cards) {
    const blob = cardBlob(card);
    const handles = extractVerificationHandles(card);
    const subjects = new Set<string>();
    for (const match of blob.matchAll(SERVICE_UNIT_RE)) if (match[1]) subjects.add(match[1]);
    for (const match of blob.matchAll(HOST_PORT_RE)) {
      const host = match[1];
      // A host is a name or a dotted address; a bare number before a colon is a clock time or a
      // ratio, not an endpoint.
      if (!host || !/[A-Za-z]/.test(host) && !host.includes(".")) continue;
      subjects.add(`${host}:${match[2]}`);
    }
    for (const subject of subjects) {
      const at = blob.indexOf(subject);
      const window = blob.slice(Math.max(0, at - 80), Math.min(blob.length, at + 160));
      const state = oneLine(window, 160);
      if (state.length === 0) continue;
      out.push({
        cardId: card.cardId,
        observedAtSeq: card.seqRange.start,
        subject,
        state,
        ...(handles[0] ? { verificationHandle: handles[0] } : {}),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lexicon — explicit introduction patterns and vocabulary divergence
// ---------------------------------------------------------------------------

export interface LexiconCandidate {
  cardId: string;
  evidenceSeq: number;
  term: string;
  referent: string;
  /** Which deterministic channel produced it. */
  channel: "introduction" | "divergence";
}

/**
 * The term may be quoted (so it may contain spaces) or bare (one token); the referent may be a
 * path, a host, or an identifier. Capture groups 1/2 are the quoted/bare term alternatives and
 * group 3 is the referent.
 */
const TERM = String.raw`(?:["'\`]([^"'\`]{1,40})["'\`]|([A-Za-z][\w.-]{1,40}))`;
const REFERENT = String.raw`["'\`]?([~./]?[A-Za-z0-9][\w./:@-]{1,80})["'\`]?`;
const CONNECTOR = String.raw`\s*(?:=|->|→|:|\()\s*`;

const INTRODUCTION_PATTERNS: readonly RegExp[] = [
  new RegExp(
    String.raw`\bwe(?:'ll| will)?\s+call\s+(?:it|this)\s+` + TERM + CONNECTOR + REFERENT,
    "i",
  ),
  new RegExp(
    String.raw`\b(?:nicknamed|codename[d]?|aka|a\.k\.a\.?|alias(?:ed)?(?:\s+for)?)\s+` +
      TERM +
      CONNECTOR +
      REFERENT,
    "i",
  ),
  new RegExp(TERM + String.raw`\s*(?:=|->|→)\s*` + REFERENT, "i"),
];

/** Explicit coining: the owner names a term and its referent in one message. */
export function extractLexiconIntroductions(cards: readonly StepCard[]): LexiconCandidate[] {
  const out: LexiconCandidate[] = [];
  const seen = new Set<string>();
  for (const card of cards) {
    for (const excerpt of card.userExcerpts) {
      const text = excerpt.fullText || excerpt.preview;
      for (const pattern of INTRODUCTION_PATTERNS) {
        for (const match of text.matchAll(new RegExp(pattern.source, "gi"))) {
          const term = (match[1] ?? match[2])?.trim();
          const referent = match[3]?.trim();
          if (!term || !referent || term.toLowerCase() === referent.toLowerCase()) continue;
          const key = `${term.toLowerCase()} ${referent.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            cardId: card.cardId,
            evidenceSeq: excerpt.seq,
            term,
            referent,
            channel: "introduction",
          });
        }
      }
    }
  }
  return out;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "will", "your", "into", "when",
  "then", "than", "they", "them", "there", "here", "what", "which", "would", "could", "should",
  "about", "after", "before", "because", "please", "just", "only", "also", "still", "does",
  "done", "make", "made", "need", "want", "like", "some", "more", "most", "very", "much",
  "into", "over", "under", "while", "where", "these", "those", "their", "ours", "yours",
]);

/**
 * Owner-term / transcript-term divergence: a token the owner uses that the assistant and tool
 * surfaces never use. design/09 states the lexicon's value exists only in that gap, so a term
 * the transcript already speaks needs no entry. The candidate carries no referent of its own —
 * it is a pointer for the authoring pass, which must supply a referent the evidence carries or
 * the record is dropped.
 */
export function detectVocabularyDivergence(cards: readonly StepCard[]): Array<{
  term: string;
  cardId: string;
  evidenceSeq: number;
}> {
  const ownerTokens = new Map<string, { cardId: string; seq: number }>();
  const transcriptTokens = new Set<string>();
  for (const card of cards) {
    for (const excerpt of card.userExcerpts) {
      const text = excerpt.fullText || excerpt.preview;
      for (const token of text.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) ?? []) {
        if (STOPWORDS.has(token)) continue;
        if (!ownerTokens.has(token)) {
          ownerTokens.set(token, { cardId: card.cardId, seq: excerpt.seq });
        }
      }
    }
    const transcript = [
      card.assistantText,
      ...card.toolCalls.map((t) => `${t.argsPreview} ${t.rawArguments}`),
      ...card.toolOutputs.map((o) => o.fullText || o.preview),
    ].join("\n");
    for (const token of transcript.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) ?? []) {
      transcriptTokens.add(token);
    }
  }
  const out: Array<{ term: string; cardId: string; evidenceSeq: number }> = [];
  for (const [term, origin] of ownerTokens) {
    if (transcriptTokens.has(term)) continue;
    out.push({ term, cardId: origin.cardId, evidenceSeq: origin.seq });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Intent restatement
// ---------------------------------------------------------------------------

const RESTATEMENT_RE =
  /\b(actually|instead|now (?:the|we|i)|from now on|going forward|priority|prioriti[sz]e|what (?:i|we) (?:actually )?want|the goal is|the point is|let'?s focus|switch to|drop (?:the|that)|no longer)\b/i;

export interface IntentRestatementCandidate {
  cardId: string;
  evidenceSeq: number;
  /** The owner's message, verbatim and bounded. */
  text: string;
}

/** Owner messages that redirect what the session is for. Detection only; the reading is Pass 2's. */
export function extractIntentRestatementCandidates(
  cards: readonly StepCard[],
): IntentRestatementCandidate[] {
  const out: IntentRestatementCandidate[] = [];
  for (const card of cards) {
    for (const excerpt of card.userExcerpts) {
      const text = excerpt.fullText || excerpt.preview;
      if (!RESTATEMENT_RE.test(text)) continue;
      const flat = oneLine(text, 400);
      if (flat.length === 0) continue;
      out.push({ cardId: card.cardId, evidenceSeq: excerpt.seq, text: flat });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Open loops — deterministic awaiting language
// ---------------------------------------------------------------------------

const AWAITING_RE =
  /\b(await(?:ing)?|waiting (?:on|for)|pending|once (?:the|they|it)|as soon as|when (?:the )?(?:review|owner|deploy|quota|window|build|ci)|need(?:s)? (?:the|an) (?:answer|approval|review|reply)|will (?:reply|answer|respond|approve|review)|you do not need to poll|no need to poll|do not poll|don'?t poll|@mentions? you|expires? (?:on|at|in)|if nobody answers)\b/i;

const COUNTERPARTY_HINTS: ReadonlyArray<{ re: RegExp; cls: "owner" | "external-service" | "agent-session" | "machine-condition" }> = [
  { re: /\b(dm:@|task:@|owner|you|your call|approval|approve|review(?:er)?)\b/i, cls: "owner" },
  { re: /\b(subagent|agent|session|sibling|teammate|delegate|worker)\b/i, cls: "agent-session" },
  { re: /\b(\.service\b|https?:\/\/|api\b|endpoint|webhook|upstream|third[- ]party|quota window)\b/i, cls: "external-service" },
  { re: /\b(deploy|build|ci\b|pipeline|job|cron|schedule|window|reset|lock|release|merge)\b/i, cls: "machine-condition" },
];

export interface AwaitingCandidate {
  cardId: string;
  evidenceSeq: number;
  text: string;
  /** Deterministic counterparty read; `undefined` means no token classified it. */
  counterparty?: "owner" | "external-service" | "agent-session" | "machine-condition";
}

export function extractAwaitingCandidates(cards: readonly StepCard[]): AwaitingCandidate[] {
  const out: AwaitingCandidate[] = [];
  for (const card of cards) {
    const sources: Array<{ seq: number; text: string }> = [
      ...card.userExcerpts.map((u) => ({ seq: u.seq, text: u.fullText || u.preview })),
      { seq: card.seqRange.start, text: card.assistantText },
    ];
    for (const source of sources) {
      if (!AWAITING_RE.test(source.text)) continue;
      const flat = oneLine(source.text, 320);
      if (flat.length === 0) continue;
      const hint = COUNTERPARTY_HINTS.find((h) => h.re.test(flat));
      out.push({
        cardId: card.cardId,
        evidenceSeq: source.seq,
        text: flat,
        ...(hint ? { counterparty: hint.cls } : {}),
      });
    }
  }
  return out;
}

/** Evidence items a resolution test can read: seq plus the text at that seq. */
export function buildResolutionEvidence(
  cards: readonly StepCard[],
): Array<{ seq: number; text: string }> {
  const out: Array<{ seq: number; text: string }> = [];
  for (const card of cards) {
    for (const excerpt of card.userExcerpts) {
      out.push({ seq: excerpt.seq, text: excerpt.fullText || excerpt.preview });
    }
    out.push({ seq: card.seqRange.start, text: card.assistantText });
    for (const output of card.toolOutputs) {
      out.push({ seq: output.seq, text: output.fullText || output.preview });
    }
  }
  return out.filter((item) => item.text.length > 0);
}
