/**
 * WS-C1 — the five design/04 category ontologies and their lifecycle operations.
 *
 * The budget-resident content of each lane is prose (`CheckpointManifest.categorySections`);
 * the structure that makes the lane an ONTOLOGY rather than a paragraph lives here and rides
 * the out-of-band manifest artifact (`CheckpointManifest.categoryOntology`). That split is the
 * design's own: design/06 keeps the full intent lineage "manifest-grade bookkeeping", design/08
 * keeps loop state and opened-at seqs, design/10 keeps observed-at seqs and conflict edges.
 *
 * Three rules every operation in this module obeys:
 *
 * 1. **Extraction only.** A record enters the ontology from evidence or from a record that
 *    already entered from evidence. Nothing here authors prose.
 * 2. **Load-bearing fields are mandatory.** `whyDead`, `unblockCondition`, `verificationHandle`
 *    and a lexicon `referent` are the payload; a record missing one is dropped, never padded
 *    (the scope-lint precedent: repair by extraction, residual in the receipt).
 * 3. **One-shot legitimacy for scars.** A scar is a fact about a single experiment, so one
 *    occurrence IS the evidence. No operation here gates a scar on recurrence — that is the
 *    defining structural difference from an instinct (design/07).
 */

import { estimateTextTokens } from "./tokens.js";

// ---------------------------------------------------------------------------
// Intent frame (design/06)
// ---------------------------------------------------------------------------

export interface IntentVersion {
  /** Stable id, `INTENT-01`-style. */
  id: string;
  /**
   * One line naming the outcome whose achievement would let the session end. A success
   * condition, never an activity summary.
   */
  statement: string;
  /** Seq of the owner message that stated this version. */
  evidenceSeq: number;
  /** The intent version that replaced this one; absent while this version is current. */
  supersededBy?: string;
  /** Seq of the restating owner message that created the supersession edge. */
  supersededAtSeq?: number;
  /** What changed, in one clause; the only lineage content that renders. */
  delta?: string;
  /**
   * The ordering the owner actually gave when two pulls compete, verbatim-pinned where
   * paraphrase loses force.
   */
  priorityNote?: string;
}

export interface IntentFrame {
  current: IntentVersion;
  /** Superseded versions, oldest first. Bookkeeping; only the newest delta renders. */
  lineage: IntentVersion[];
}

// ---------------------------------------------------------------------------
// Dead-end knowledge (design/07)
// ---------------------------------------------------------------------------

/** The transcript evidence classes a scar can come from. */
export type ScarFailureClass = "tool-error" | "owner-corrected" | "abandoned";

export interface ScarTuple {
  /** Stable id, `SCAR-01`-style. */
  id: string;
  /** The approach already tried, as the evidence names it. */
  approach: string;
  /** WHICH way it died. Load-bearing: a tuple without it is keyword noise and is dropped. */
  whyDead: string;
  /** Seq of the evidence that killed it. */
  evidenceSeq: number;
  failureClass: ScarFailureClass;
  /**
   * WS-B hybrid accounting: what this content costs as a full instinct line (the measured
   * boilerplate tax) against the tuple it occupies instead. Recorded per scar so the
   * size-stratified analysis reads the crossing point off the arms instead of assuming it.
   */
  promotedCostTokens?: number;
  tupleCostTokens?: number;
}

// ---------------------------------------------------------------------------
// Interaction open loops (design/08)
// ---------------------------------------------------------------------------

/** The small state machine: a resolved loop must leave the budget, not linger in it. */
export type OpenLoopState = "awaiting" | "blocked" | "answered" | "expired";

/** Counterparty is typed because the unblock condition and the reader's action differ by kind. */
export type CounterpartyClass =
  | "owner"
  | "external-service"
  | "agent-session"
  | "machine-condition";

export const COUNTERPARTY_CLASSES: readonly CounterpartyClass[] = [
  "owner",
  "agent-session",
  "external-service",
  "machine-condition",
] as const;

export interface OpenLoop {
  /** Stable id, `LOOP-01`-style. */
  id: string;
  /** What is awaited, as the evidence names it. */
  awaited: string;
  counterparty: CounterpartyClass;
  /** The event that unblocks. Load-bearing: a loop without it is dropped. */
  unblockCondition: string;
  /** Seq at which the wait began. */
  openedAtSeq: number;
  state: OpenLoopState;
  /** When blocked: the blocking condition's evidence seq. */
  blockedAtSeq?: number;
  /** When answered or expired: the seq of the resolving evidence. */
  resolvedAtSeq?: number;
  /**
   * Loose reference to the episode the loop serves. A reference, never containment: a loop
   * outlives the episode it was opened inside, which is the whole structural point.
   */
  episodeId?: string;
}

/** A loop is budget-resident only while it is unresolved. */
export function isUnresolvedLoop(loop: OpenLoop): boolean {
  return loop.state === "awaiting" || loop.state === "blocked";
}

// ---------------------------------------------------------------------------
// Environment / config facts (design/10)
// ---------------------------------------------------------------------------

export interface FactConflict {
  /** The value the other source carries. */
  otherValue: string;
  /** Seq at which the other value was observed. */
  otherObservedAtSeq: number;
  /** Which source carried it, as the evidence names it. */
  otherSource: string;
}

export interface EnvFact {
  /** Stable id, `FACT-01`-style. */
  id: string;
  /** The fact, stated as state rather than as a rule about action. */
  fact: string;
  /** Seq at which it was observed. Staleness is computed at read time, never authored. */
  observedAtSeq: number;
  /**
   * The command or probe that re-checks the fact. Load-bearing: a fact whose expiry is
   * checkable is a fact whose lifecycle is computed, and a record without a handle is dropped.
   */
  verificationHandle: string;
  /** The subject token conflict detection keys on (package, service, host, path). */
  subject?: string;
  /** The observed value for `subject`, when the fact is a version/state reading. */
  value?: string;
  /**
   * First-class, and the reason the fact is resident at all: a fact whose sources agree is
   * searchable and stays out of the budget.
   */
  conflict?: FactConflict;
}

// ---------------------------------------------------------------------------
// Session lexicon (design/09)
// ---------------------------------------------------------------------------

export interface LexiconEntry {
  /** Stable id, `LEX-01`-style. */
  id: string;
  /** The token the owner says. */
  term: string;
  /** The entity the transcript names. Load-bearing: an alias with no referent teaches nothing. */
  referent: string;
  /** One-line gloss; optional because the alias map is keyword infrastructure, not knowledge. */
  gloss?: string;
  evidenceSeq: number;
  /**
   * Handle-riding audit result. A term whose referent is already carried by a checkpoint handle
   * needs no second residency and is excluded from the budget.
   */
  handleRiding?: boolean;
}

// ---------------------------------------------------------------------------
// The ontology bundle
// ---------------------------------------------------------------------------

export interface CategoryOntology {
  intent?: IntentFrame;
  scars?: ScarTuple[];
  openLoops?: OpenLoop[];
  envFacts?: EnvFact[];
  lexicon?: LexiconEntry[];
}

/** True when the bundle carries nothing at all — the shape a default compaction never has. */
export function isEmptyCategoryOntology(ontology: CategoryOntology | undefined): boolean {
  if (!ontology) return true;
  return (
    ontology.intent === undefined &&
    (ontology.scars?.length ?? 0) === 0 &&
    (ontology.openLoops?.length ?? 0) === 0 &&
    (ontology.envFacts?.length ?? 0) === 0 &&
    (ontology.lexicon?.length ?? 0) === 0
  );
}

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

/** Collapse whitespace and trim; the single text normalizer every lane uses. */
export function cleanLine(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length === 0) return undefined;
  // A placeholder is an admission of absence, never content.
  if (/^(?:n\/a|none|null|unknown|-|\?+)$/i.test(text)) return undefined;
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…` : text;
}

/** A positive integer seq, or undefined. Never a fabricated default. */
export function cleanSeq(value: unknown): number | undefined {
  const seq = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(seq) || seq < 0 || !Number.isInteger(seq)) return undefined;
  return seq;
}

/** The stable id sequence a lane assigns, so ids never collide across compactions. */
export function nextId(prefix: string, taken: ReadonlySet<string>, start = 1): string {
  let index = start;
  while (taken.has(`${prefix}-${String(index).padStart(2, "0")}`)) index++;
  return `${prefix}-${String(index).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Intent supersession
// ---------------------------------------------------------------------------

/**
 * Fold one authored restatement into the frame. A restatement whose evidence seq is not later
 * than the current version's does not supersede it — the lineage is seq-ordered, so a stale
 * restatement can never displace a newer one. The superseded version keeps its statement and
 * gains the edge plus the seq that created it.
 */
export function applyIntentRestatement(
  prior: IntentFrame | undefined,
  authored: {
    statement: string;
    evidenceSeq: number;
    delta?: string | undefined;
    priorityNote?: string | undefined;
  },
): IntentFrame {
  const current = prior?.current;
  if (!current || authored.evidenceSeq > current.evidenceSeq) {
    const lineage = [...(prior?.lineage ?? [])];
    const taken = new Set<string>([
      ...(current ? [current.id] : []),
      ...lineage.map((v) => v.id),
    ]);
    const id = nextId("INTENT", taken);
    const version: IntentVersion = {
      id,
      statement: authored.statement,
      evidenceSeq: authored.evidenceSeq,
      ...(authored.priorityNote ? { priorityNote: authored.priorityNote } : {}),
    };
    if (current) {
      lineage.push({
        ...current,
        supersededBy: id,
        supersededAtSeq: authored.evidenceSeq,
        ...(authored.delta ? { delta: authored.delta } : {}),
      });
    }
    return { current: version, lineage };
  }
  // A same-or-earlier restatement is corroboration, not supersession: it may sharpen the
  // current version's priority note, and it never rewrites the statement.
  return {
    current: {
      ...current,
      ...(authored.priorityNote && !current.priorityNote
        ? { priorityNote: authored.priorityNote }
        : {}),
    },
    lineage: [...(prior?.lineage ?? [])],
  };
}

/** The lineage depth kept as bookkeeping. Older versions are recoverable by seq search. */
export const MAX_INTENT_LINEAGE = 8;

export function boundIntentLineage(frame: IntentFrame): IntentFrame {
  if (frame.lineage.length <= MAX_INTENT_LINEAGE) return frame;
  return { ...frame, lineage: frame.lineage.slice(frame.lineage.length - MAX_INTENT_LINEAGE) };
}

// ---------------------------------------------------------------------------
// Scar merging — one-shot legitimacy, no recurrence gate
// ---------------------------------------------------------------------------

function scarKey(scar: Pick<ScarTuple, "approach">): string {
  return scar.approach.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Merge authored scars into the prior set. Deduplication is by approach identity only; a scar
 * is admitted on ONE occurrence, which is what separates it from an instinct. A repeat of the
 * same approach keeps the earliest evidence seq (the first death is the fact) and the longest
 * why-dead (the payload).
 */
export function mergeScars(
  prior: readonly ScarTuple[],
  authored: readonly ScarTuple[],
): ScarTuple[] {
  const out: ScarTuple[] = [];
  const index = new Map<string, number>();
  for (const scar of [...prior, ...authored]) {
    const key = scarKey(scar);
    if (key.length === 0) continue;
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, out.length);
      out.push({ ...scar });
      continue;
    }
    const existing = out[at]!;
    out[at] = {
      ...existing,
      evidenceSeq: Math.min(existing.evidenceSeq, scar.evidenceSeq),
      whyDead:
        scar.whyDead.length > existing.whyDead.length ? scar.whyDead : existing.whyDead,
    };
  }
  return out;
}

/**
 * The WS-B hybrid accounting figures: what the same content costs as a full instinct line
 * (trigger/reflex/why plus the premise pair) against the tuple it occupies instead. Recorded
 * on the record so a stratified analysis reads the crossing point off the arms.
 */
export function measureScarCarryingCost(scar: ScarTuple): ScarTuple {
  const tupleCostTokens = estimateTextTokens(
    `- ${scar.id} ${scar.approach} — dead: ${scar.whyDead} (seq ${scar.evidenceSeq})`,
  );
  // Form 3's shape: the trigger/reflex choreography plus the premise pair the instinct track
  // pays for, measured on the same content rather than assumed.
  const promotedCostTokens = estimateTextTokens(
    [
      `- ${scar.id} [session; seq ${scar.evidenceSeq}]: When tempted to ${scar.approach} -> do not retry it`,
      `(Why: ${scar.whyDead})`,
      "(Applies while: the environment that killed it is unchanged)",
      "(Re-check when: that environment changes)",
    ].join(" "),
  );
  return { ...scar, tupleCostTokens, promotedCostTokens };
}

// ---------------------------------------------------------------------------
// Open-loop transitions
// ---------------------------------------------------------------------------

const TERMINAL_SIGNAL_RE =
  /\b(answered|resolved|closed|merged|landed|approved|rejected|cancelled|canceled|expired|timed out|timeout|completed|done|shipped|failed)\b/i;

/**
 * Deterministic resolution detection. A prior loop is `answered` only when a later card in
 * THIS span carries its awaited token together with a terminal signal — an extraction-shaped
 * test, so a loop is never closed on a guess. Anything else keeps its state; expiry is never
 * invented, because a loop that quietly expired and a loop still awaited are different facts.
 */
export function detectLoopResolutions(
  loops: readonly OpenLoop[],
  evidence: ReadonlyArray<{ seq: number; text: string }>,
): OpenLoop[] {
  return loops.map((loop) => {
    if (!isUnresolvedLoop(loop)) return loop;
    const token = loop.awaited
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 5)
      .slice(0, 4);
    if (token.length === 0) return loop;
    for (const item of evidence) {
      if (item.seq <= loop.openedAtSeq) continue;
      const text = item.text.toLowerCase();
      if (!token.every((w) => text.includes(w))) continue;
      if (!TERMINAL_SIGNAL_RE.test(item.text)) continue;
      return { ...loop, state: "answered" as const, resolvedAtSeq: item.seq };
    }
    return loop;
  });
}

/**
 * Fold authored loops into the prior set. An authored loop whose `awaited` matches a prior
 * unresolved loop is the SAME loop gaining evidence (its state may move to `blocked`), not a
 * second loop — the misfiling the category exists to prevent. An authored `answered` /
 * `expired` state is accepted only with a resolution seq later than the opened-at seq.
 */
export function mergeOpenLoops(
  prior: readonly OpenLoop[],
  authored: readonly OpenLoop[],
): OpenLoop[] {
  const out: OpenLoop[] = prior.map((loop) => ({ ...loop }));
  const keyOf = (loop: OpenLoop): string =>
    loop.awaited.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const index = new Map<string, number>();
  out.forEach((loop, i) => {
    const key = keyOf(loop);
    if (key.length > 0 && !index.has(key)) index.set(key, i);
  });
  const taken = new Set(out.map((loop) => loop.id));

  for (const loop of authored) {
    const key = keyOf(loop);
    const at = key.length > 0 ? index.get(key) : undefined;
    if (at !== undefined) {
      const existing = out[at]!;
      const next: OpenLoop = { ...existing };
      if (loop.state === "blocked" && existing.state === "awaiting") {
        next.state = "blocked";
        if (loop.blockedAtSeq !== undefined) next.blockedAtSeq = loop.blockedAtSeq;
      }
      if (
        (loop.state === "answered" || loop.state === "expired") &&
        loop.resolvedAtSeq !== undefined &&
        loop.resolvedAtSeq > existing.openedAtSeq
      ) {
        next.state = loop.state;
        next.resolvedAtSeq = loop.resolvedAtSeq;
      }
      if (loop.episodeId && !next.episodeId) next.episodeId = loop.episodeId;
      out[at] = next;
      continue;
    }
    const id = nextId("LOOP", taken);
    taken.add(id);
    index.set(key, out.length);
    out.push({ ...loop, id });
  }
  return out;
}

/** Counterparty-class render order: the reader's action differs by kind, so the order is fixed. */
export function sortOpenLoopsForRender(loops: readonly OpenLoop[]): OpenLoop[] {
  return [...loops].sort((a, b) => {
    const rank =
      COUNTERPARTY_CLASSES.indexOf(a.counterparty) - COUNTERPARTY_CLASSES.indexOf(b.counterparty);
    if (rank !== 0) return rank;
    return a.openedAtSeq - b.openedAtSeq;
  });
}

// ---------------------------------------------------------------------------
// Environment-fact merging
// ---------------------------------------------------------------------------

/**
 * Merge authored facts into the prior set, keyed by subject. When the same subject is observed
 * with a different value at a later seq, the conflict edge is created — and the conflict is
 * what earns the fact its residency, so it is never smoothed away. A fact with no subject is
 * kept verbatim; it simply cannot participate in conflict detection.
 */
export function mergeEnvFacts(
  prior: readonly EnvFact[],
  authored: readonly EnvFact[],
): EnvFact[] {
  const out: EnvFact[] = prior.map((fact) => ({ ...fact }));
  const index = new Map<string, number>();
  out.forEach((fact, i) => {
    if (fact.subject && !index.has(fact.subject)) index.set(fact.subject, i);
  });
  const taken = new Set(out.map((fact) => fact.id));

  for (const fact of authored) {
    const at = fact.subject ? index.get(fact.subject) : undefined;
    if (at === undefined) {
      const id = nextId("FACT", taken);
      taken.add(id);
      if (fact.subject) index.set(fact.subject, out.length);
      out.push({ ...fact, id });
      continue;
    }
    const existing = out[at]!;
    if (
      fact.value !== undefined &&
      existing.value !== undefined &&
      fact.value !== existing.value
    ) {
      const [older, newer] =
        fact.observedAtSeq >= existing.observedAtSeq ? [existing, fact] : [fact, existing];
      out[at] = {
        ...newer,
        id: existing.id,
        conflict: {
          otherValue: older.value!,
          otherObservedAtSeq: older.observedAtSeq,
          otherSource: older.fact,
        },
      };
      continue;
    }
    // Same subject, same value: the later observation refreshes staleness and keeps the
    // handle the evidence actually carried.
    if (fact.observedAtSeq < existing.observedAtSeq) continue;
    out[at] = {
      ...fact,
      id: existing.id,
      ...(existing.conflict ? { conflict: existing.conflict } : {}),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lexicon merging and the handle-riding audit
// ---------------------------------------------------------------------------

/**
 * Mark every entry whose referent is already carried by a checkpoint handle. design/09's
 * null hypothesis is that terms ride inside handles for free; a term that passes this audit
 * takes no budget, which is the cheapest category audit in the set.
 */
export function auditHandleRiding(
  entries: readonly LexiconEntry[],
  handleText: readonly string[],
): LexiconEntry[] {
  const haystack = handleText.join("\n").toLowerCase();
  return entries.map((entry) => ({
    ...entry,
    handleRiding: entry.referent.length > 0 && haystack.includes(entry.referent.toLowerCase()),
  }));
}

export function mergeLexicon(
  prior: readonly LexiconEntry[],
  authored: readonly LexiconEntry[],
): LexiconEntry[] {
  const out: LexiconEntry[] = prior.map((entry) => ({ ...entry }));
  const index = new Map<string, number>();
  out.forEach((entry, i) => {
    const key = entry.term.toLowerCase();
    if (!index.has(key)) index.set(key, i);
  });
  const taken = new Set(out.map((entry) => entry.id));
  for (const entry of authored) {
    const key = entry.term.toLowerCase();
    const at = index.get(key);
    if (at !== undefined) {
      out[at] = { ...out[at]!, ...entry, id: out[at]!.id };
      continue;
    }
    const id = nextId("LEX", taken);
    taken.add(id);
    index.set(key, out.length);
    out.push({ ...entry, id });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rendering — budget-resident lines only
// ---------------------------------------------------------------------------

export function renderIntentLines(frame: IntentFrame | undefined): string[] {
  if (!frame) return [];
  const lines: string[] = [`Current: ${frame.current.statement} (stated at seq ${frame.current.evidenceSeq})`];
  if (frame.current.priorityNote) lines.push(`Ordering: ${frame.current.priorityNote}`);
  // Only the newest delta is resident; the full lineage is manifest-grade bookkeeping.
  const newest = frame.lineage[frame.lineage.length - 1];
  if (newest) {
    const delta = newest.delta ? ` — ${newest.delta}` : "";
    lines.push(
      `Superseded at seq ${newest.supersededAtSeq ?? newest.evidenceSeq}: ${newest.statement}${delta}`,
    );
  }
  return lines;
}

export function renderScarLines(scars: readonly ScarTuple[]): string[] {
  return scars.map(
    (scar) => `${scar.approach} — dead: ${scar.whyDead} (seq ${scar.evidenceSeq})`,
  );
}

export function renderOpenLoopLines(loops: readonly OpenLoop[]): string[] {
  return sortOpenLoopsForRender(loops.filter(isUnresolvedLoop)).map((loop) => {
    const state = loop.state === "blocked" ? "blocked" : "awaiting";
    return `${state} ${loop.counterparty}: ${loop.awaited} — unblocks when ${loop.unblockCondition} (opened seq ${loop.openedAtSeq})`;
  });
}

/**
 * Only conflict-bearing facts render. A fact whose sources agree is searchable and stays out
 * of the budget regardless of how important it looks — the residency test design/10 names.
 */
export function renderEnvFactLines(facts: readonly EnvFact[]): string[] {
  return facts
    .filter((fact) => fact.conflict !== undefined)
    .map(
      (fact) =>
        `${fact.fact} (observed seq ${fact.observedAtSeq}; conflicts with ${fact.conflict!.otherValue} at seq ${fact.conflict!.otherObservedAtSeq}) — re-check: ${fact.verificationHandle}`,
    );
}

/** Handle-riding terms take no budget; a term already carried by a handle needs no second home. */
export function renderLexiconLines(entries: readonly LexiconEntry[]): string[] {
  return entries
    .filter((entry) => entry.handleRiding !== true)
    .map((entry) => `${entry.term} → ${entry.referent}${entry.gloss ? ` — ${entry.gloss}` : ""}`);
}
