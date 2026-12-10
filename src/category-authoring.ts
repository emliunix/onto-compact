/**
 * WS-C1 — Pass 2 authoring for the five design/04 categories.
 *
 * The pipeline cannot author these lanes today, and the insertion arms of goals/03 WS-B are
 * hand-written precisely so that "absent category" and "authoring defect" stay separable. This
 * module is the pipeline's attempt at the same content, under three hard constraints:
 *
 * 1. **Verification-only.** The prompt carries shape guidance and nothing else. It never names
 *    the audit instrument, the scoring vocabulary, or any experiment framing; what a line earns
 *    is decided by reading the output, never taught to the writer (design/03).
 * 2. **Evidence or nothing.** Every record cites a seq that exists, and every load-bearing field
 *    is checked against the card it cites. A record that fails a check is DROPPED and reported
 *    in the receipt — the scope-lint discipline, where extraction-only repair is allowed and
 *    invention is not.
 * 3. **Ceilings, not targets.** The lanes are authored inside their design/05 v2 lines; nothing
 *    here pads a lane to reach its ceiling.
 */

import type { CategorySectionFlags, CheckpointCategorySections } from "./category-budget.js";
import { enabledCategorySections } from "./category-budget.js";
import {
  COUNTERPARTY_CLASSES,
  applyIntentRestatement,
  auditHandleRiding,
  boundIntentLineage,
  cleanLine,
  cleanSeq,
  detectLoopResolutions,
  isEmptyCategoryOntology,
  measureScarCarryingCost,
  mergeEnvFacts,
  mergeLexicon,
  mergeOpenLoops,
  mergeScars,
  nextId,
  renderEnvFactLines,
  renderIntentLines,
  renderLexiconLines,
  renderOpenLoopLines,
  renderScarLines,
  type CategoryOntology,
  type CounterpartyClass,
  type EnvFact,
  type IntentFrame,
  type LexiconEntry,
  type OpenLoop,
  type OpenLoopState,
  type ScarFailureClass,
  type ScarTuple,
} from "./category-ontology.js";
import {
  buildResolutionEvidence,
  cardBlob,
  extractAwaitingCandidates,
  extractIntentRestatementCandidates,
  extractLexiconIntroductions,
  extractOwnerCorrectionCandidates,
  extractServiceReadings,
  extractToolErrorCandidates,
  extractVersionReadings,
  detectVocabularyDivergence,
} from "./category-signals.js";
import { estimateTextTokens } from "./tokens.js";
import type { InstinctRecord, StepCard } from "./types.js";

/** The dead-end forms design/07 leaves open; the pipeline ships all three, none pre-selected. */
export type DeadEndForm = "scar-section" | "instinct-lane" | "relaxed-recurrence";

export const DEAD_END_FORMS: readonly DeadEndForm[] = [
  "scar-section",
  "instinct-lane",
  "relaxed-recurrence",
] as const;

// ---------------------------------------------------------------------------
// Evidence context
// ---------------------------------------------------------------------------

export interface CategoryEvidenceContext {
  cards: readonly StepCard[];
  /** Every seq the span covers, so a cited seq can be checked rather than trusted. */
  hasSeq: (seq: number) => boolean;
  /** The card a seq falls in, for the verbatim-support checks. */
  cardAtSeq: (seq: number) => StepCard | undefined;
}

export function buildCategoryEvidenceContext(
  cards: readonly StepCard[],
): CategoryEvidenceContext {
  const sorted = [...cards].sort((a, b) => a.seqRange.start - b.seqRange.start);
  return {
    cards: sorted,
    hasSeq: (seq) => sorted.some((card) => seq >= card.seqRange.start && seq <= card.seqRange.end),
    cardAtSeq: (seq) =>
      sorted.find((card) => seq >= card.seqRange.start && seq <= card.seqRange.end),
  };
}

/** The deterministic candidate pool each lane's authoring pass is shown. */
export interface CategoryEvidencePool {
  intent: Array<{ seq: number; text: string }>;
  scars: Array<{ seq: number; approach: string; whyDead: string; failureClass: ScarFailureClass }>;
  loops: Array<{ seq: number; text: string; counterparty?: string }>;
  facts: Array<{
    seq: number;
    subject: string;
    value: string;
    verificationHandle?: string;
    text: string;
  }>;
  lexicon: Array<{ seq: number; term: string; referent: string }>;
}

export function buildCategoryEvidencePool(ctx: CategoryEvidenceContext): CategoryEvidencePool {
  return {
    intent: extractIntentRestatementCandidates(ctx.cards).map((c) => ({
      seq: c.evidenceSeq,
      text: c.text,
    })),
    scars: [
      ...extractToolErrorCandidates(ctx.cards).map((c) => ({
        seq: c.evidenceSeq,
        approach: c.approach,
        whyDead: c.whyDead,
        failureClass: "tool-error" as const,
      })),
      ...extractOwnerCorrectionCandidates(ctx.cards).map((c) => ({
        seq: c.evidenceSeq,
        approach: c.approach,
        whyDead: c.whyDead,
        failureClass: "owner-corrected" as const,
      })),
    ],
    loops: extractAwaitingCandidates(ctx.cards).map((c) => ({
      seq: c.evidenceSeq,
      text: c.text,
      ...(c.counterparty ? { counterparty: c.counterparty } : {}),
    })),
    facts: [
      ...extractVersionReadings(ctx.cards).map((r) => ({
        seq: r.observedAtSeq,
        subject: r.subject,
        value: r.value,
        ...(r.verificationHandle ? { verificationHandle: r.verificationHandle } : {}),
        text: r.value,
      })),
      ...extractServiceReadings(ctx.cards).map((r) => ({
        seq: r.observedAtSeq,
        subject: r.subject,
        value: r.state,
        ...(r.verificationHandle ? { verificationHandle: r.verificationHandle } : {}),
        text: r.state,
      })),
    ],
    lexicon: [
      ...extractLexiconIntroductions(ctx.cards).map((c) => ({
        seq: c.evidenceSeq,
        term: c.term,
        referent: c.referent,
      })),
      ...detectVocabularyDivergence(ctx.cards).map((c) => ({
        seq: c.evidenceSeq,
        term: c.term,
        // A divergent token carries no referent of its own; the authoring pass must supply one
        // the evidence carries, or the entry is dropped.
        referent: "",
      })),
    ],
  };
}

// ---------------------------------------------------------------------------
// Prompt — shape guidance only
// ---------------------------------------------------------------------------

const MAX_EVIDENCE_ITEMS = 24;

function bounded<T>(items: readonly T[]): T[] {
  return items.slice(0, MAX_EVIDENCE_ITEMS);
}

/**
 * The category authoring prompt. Every sentence here is shape guidance: what a record of this
 * kind contains, how long it is, and what makes it unusable. Nothing names an audit, a score,
 * or an experiment; the reader of the output decides what a line earns.
 */
export function buildCategoryAuthoringPrompt(
  pool: CategoryEvidencePool,
  flags: CategorySectionFlags,
  prior: CategoryOntology | undefined,
): string {
  const lanes = enabledCategorySections(flags).map((spec) => spec.id);
  const sections: string[] = [];

  sections.push(
    "Read the session evidence below and write the session-level records named for each section. Every record must come from the evidence shown; if the evidence does not carry what a record needs, do not write the record.",
  );

  if (flags.intent) {
    sections.push(
      [
        "INTENT — one line naming the outcome whose achievement would let this session end. A success condition, never a summary of activity.",
        "When the owner restates direction, the earlier statement is not deleted: write the new one and say in one clause what changed. Name the ordering the owner actually gave when two pulls compete.",
      ].join("\n"),
    );
  }
  if (flags.deadEnd) {
    sections.push(
      [
        "DEAD ENDS — one record per approach already tried and failed: what was tried, and which way it died. The way it died is the whole record; an entry that does not say how the approach failed is not written.",
        "One occurrence is enough. Do not require an approach to recur before recording it.",
      ].join("\n"),
    );
  }
  if (flags.openLoops) {
    sections.push(
      [
        "OPEN LOOPS — one record per thing the session is waiting on: what is awaited, who or what the session is waiting on, and the event that would unblock it. A record without an unblock condition is not written.",
        "Work the agent owes itself is not a loop; only record a wait on something outside the agent's own next action.",
        "If an earlier wait in the prior state has since been answered, record the answer and its seq rather than restating the wait.",
      ].join("\n"),
    );
  }
  if (flags.envFacts) {
    sections.push(
      [
        "ENVIRONMENT FACTS — one record per observed state of the environment: what is true, when it was observed, and the exact command that re-checks it. A record that cannot be re-checked is not written.",
        "Only record a fact when two sources disagree about it or when its value changed during the session; state both values and where each came from. A fact every source agrees on is not recorded.",
      ].join("\n"),
    );
  }
  if (flags.lexicon) {
    sections.push(
      [
        "LEXICON — one record per term the owner uses for something the transcript names differently: the term, and what it refers to. An entry with no referent is not written.",
      ].join("\n"),
    );
  }

  const evidence: string[] = [];
  if (flags.intent) {
    evidence.push(
      "## Owner direction statements",
      ...(bounded(pool.intent).map((c) => `- seq ${c.seq}: ${c.text}`) || ["- (none found)"]),
    );
  }
  if (flags.deadEnd) {
    evidence.push(
      "## Approaches that failed",
      ...(bounded(pool.scars).map(
        (c) => `- seq ${c.seq} (${c.failureClass}): ${c.approach} — ${c.whyDead}`,
      ) || ["- (none found)"]),
    );
  }
  if (flags.openLoops) {
    evidence.push(
      "## Waiting language",
      ...(bounded(pool.loops).map(
        (c) => `- seq ${c.seq}${c.counterparty ? ` (${c.counterparty})` : ""}: ${c.text}`,
      ) || ["- (none found)"]),
    );
  }
  if (flags.envFacts) {
    evidence.push(
      "## Environment readings",
      ...(bounded(pool.facts).map(
        (c) =>
          `- seq ${c.seq}: ${c.subject} = ${c.value}${c.verificationHandle ? ` (re-check with: ${c.verificationHandle})` : ""}`,
      ) || ["- (none found)"]),
    );
  }
  if (flags.lexicon) {
    evidence.push(
      "## Candidate terms",
      ...(bounded(pool.lexicon).map(
        (c) => `- seq ${c.seq}: ${c.term}${c.referent ? ` → ${c.referent}` : ""}`,
      ) || ["- (none found)"]),
    );
  }

  const priorBlock =
    prior && !isEmptyCategoryOntology(prior)
      ? [
          "## Prior session-level records (carry forward; do not restate what has not changed)",
          JSON.stringify(prior),
        ].join("\n")
      : "## Prior session-level records: (none — first compaction)";

  const schema: string[] = [];
  if (flags.intent) {
    schema.push(
      '"intent":{"statement":"...","evidenceSeq":123,"delta":"...","priorityNote":"..."}',
    );
  }
  if (flags.deadEnd) {
    schema.push(
      '"scars":[{"approach":"...","whyDead":"...","evidenceSeq":123,"failureClass":"tool-error|owner-corrected|abandoned"}]',
    );
  }
  if (flags.openLoops) {
    schema.push(
      '"openLoops":[{"awaited":"...","counterparty":"owner|agent-session|external-service|machine-condition","unblockCondition":"...","openedAtSeq":123,"state":"awaiting|blocked|answered|expired","resolvedAtSeq":123,"episodeId":"..."}]',
    );
  }
  if (flags.envFacts) {
    schema.push(
      '"envFacts":[{"fact":"...","observedAtSeq":123,"recheck":"...","subject":"...","value":"...","otherValue":"...","otherObservedAtSeq":123,"otherSource":"..."}]',
    );
  }
  if (flags.lexicon) {
    schema.push('"lexicon":[{"term":"...","referent":"...","gloss":"...","evidenceSeq":123}]');
  }

  return [
    ...sections,
    "",
    priorBlock,
    "",
    ...evidence,
    "",
    `Respond ONLY with compact valid JSON: {${schema.join(",")}}`,
    `Write only these sections: ${lanes.join(", ")}.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Response parsing — evidence or nothing
// ---------------------------------------------------------------------------

export interface CategoryDrop {
  lane: string;
  reason: string;
  detail: string;
}

export interface ParsedCategoryAuthoring {
  intent?: { statement: string; evidenceSeq: number; delta?: string; priorityNote?: string };
  scars: ScarTuple[];
  openLoops: OpenLoop[];
  envFacts: EnvFact[];
  lexicon: LexiconEntry[];
  dropped: CategoryDrop[];
}

const FAILURE_CLASSES: readonly ScarFailureClass[] = [
  "tool-error",
  "owner-corrected",
  "abandoned",
];

const LOOP_STATES: readonly OpenLoopState[] = ["awaiting", "blocked", "answered", "expired"];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Parse one authoring response into records, applying the evidence checks. Every rejection is
 * recorded with its reason: a dropped record is a fact about the authoring, and hiding it would
 * make a thin lane look like an absent category.
 */
export function parseCategoryAuthoringResponse(
  raw: string,
  ctx: CategoryEvidenceContext,
  flags: CategorySectionFlags,
): ParsedCategoryAuthoring {
  const dropped: CategoryDrop[] = [];
  const empty: ParsedCategoryAuthoring = {
    scars: [],
    openLoops: [],
    envFacts: [],
    lexicon: [],
    dropped,
  };
  const jsonStart = raw.indexOf("{");
  const jsonEnd = raw.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    dropped.push({ lane: "all", reason: "unparseable", detail: "no JSON object in the response" });
    return empty;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
  } catch {
    dropped.push({ lane: "all", reason: "unparseable", detail: "JSON parse failed" });
    return empty;
  }

  const out: ParsedCategoryAuthoring = { ...empty };

  // ---- intent ------------------------------------------------------------------
  if (flags.intent) {
    const rec = asRecord(parsed["intent"]);
    const statement = cleanLine(rec?.["statement"], 240);
    const evidenceSeq = cleanSeq(rec?.["evidenceSeq"]);
    if (!rec || !statement || evidenceSeq === undefined) {
      if (rec) {
        dropped.push({
          lane: "intent",
          reason: "incomplete",
          detail: "statement and evidenceSeq are both required",
        });
      }
    } else if (!ctx.hasSeq(evidenceSeq)) {
      dropped.push({
        lane: "intent",
        reason: "seq-not-in-span",
        detail: `seq ${evidenceSeq} is outside the span`,
      });
    } else if ((ctx.cardAtSeq(evidenceSeq)?.userExcerpts.length ?? 0) === 0) {
      dropped.push({
        lane: "intent",
        reason: "no-owner-text",
        detail: `seq ${evidenceSeq} carries no owner message to restate`,
      });
    } else {
      out.intent = {
        statement,
        evidenceSeq,
        ...(cleanLine(rec["delta"], 160) ? { delta: cleanLine(rec["delta"], 160)! } : {}),
        ...(cleanLine(rec["priorityNote"], 200)
          ? { priorityNote: cleanLine(rec["priorityNote"], 200)! }
          : {}),
      };
    }
  }

  // ---- scars -------------------------------------------------------------------
  if (flags.deadEnd && Array.isArray(parsed["scars"])) {
    for (const item of parsed["scars"]) {
      const rec = asRecord(item);
      if (!rec) continue;
      const approach = cleanLine(rec["approach"], 160);
      const whyDead = cleanLine(rec["whyDead"], 200);
      const evidenceSeq = cleanSeq(rec["evidenceSeq"]);
      if (!approach || !whyDead || evidenceSeq === undefined) {
        dropped.push({
          lane: "dead-end",
          reason: "incomplete",
          detail: "approach, whyDead and evidenceSeq are all required",
        });
        continue;
      }
      if (!ctx.hasSeq(evidenceSeq)) {
        dropped.push({
          lane: "dead-end",
          reason: "seq-not-in-span",
          detail: `seq ${evidenceSeq} is outside the span`,
        });
        continue;
      }
      const rawClass = String(rec["failureClass"] ?? "");
      const failureClass = (FAILURE_CLASSES as readonly string[]).includes(rawClass)
        ? (rawClass as ScarFailureClass)
        : undefined;
      if (!failureClass) {
        dropped.push({
          lane: "dead-end",
          reason: "unknown-failure-class",
          detail: `'${rawClass}' is not one of ${FAILURE_CLASSES.join(" / ")}`,
        });
        continue;
      }
      const card = ctx.cardAtSeq(evidenceSeq);
      const supported =
        failureClass === "abandoned" ||
        (failureClass === "tool-error" && (card?.toolOutputs.some((o) => o.isError) ?? false)) ||
        (failureClass === "owner-corrected" && (card?.userExcerpts.length ?? 0) > 0);
      if (!supported) {
        dropped.push({
          lane: "dead-end",
          reason: "class-unsupported-by-evidence",
          detail: `seq ${evidenceSeq} carries no ${failureClass} evidence`,
        });
        continue;
      }
      out.scars.push({ id: "", approach, whyDead, evidenceSeq, failureClass });
    }
  }

  // ---- open loops --------------------------------------------------------------
  if (flags.openLoops && Array.isArray(parsed["openLoops"])) {
    for (const item of parsed["openLoops"]) {
      const rec = asRecord(item);
      if (!rec) continue;
      const awaited = cleanLine(rec["awaited"], 200);
      const unblockCondition = cleanLine(rec["unblockCondition"], 200);
      const openedAtSeq = cleanSeq(rec["openedAtSeq"]);
      if (!awaited || !unblockCondition || openedAtSeq === undefined) {
        dropped.push({
          lane: "open-loops",
          reason: "incomplete",
          detail: "awaited, unblockCondition and openedAtSeq are all required",
        });
        continue;
      }
      if (!ctx.hasSeq(openedAtSeq)) {
        dropped.push({
          lane: "open-loops",
          reason: "seq-not-in-span",
          detail: `seq ${openedAtSeq} is outside the span`,
        });
        continue;
      }
      const rawParty = String(rec["counterparty"] ?? "");
      if (!(COUNTERPARTY_CLASSES as readonly string[]).includes(rawParty)) {
        dropped.push({
          lane: "open-loops",
          reason: "unknown-counterparty",
          detail: `'${rawParty}' is not one of ${COUNTERPARTY_CLASSES.join(" / ")}`,
        });
        continue;
      }
      const rawState = String(rec["state"] ?? "awaiting");
      const state = (LOOP_STATES as readonly string[]).includes(rawState)
        ? (rawState as OpenLoopState)
        : "awaiting";
      const resolvedAtSeq = cleanSeq(rec["resolvedAtSeq"]);
      if ((state === "answered" || state === "expired") && resolvedAtSeq === undefined) {
        dropped.push({
          lane: "open-loops",
          reason: "resolution-without-seq",
          detail: `state '${state}' needs the seq of the resolving evidence`,
        });
        continue;
      }
      if (resolvedAtSeq !== undefined && resolvedAtSeq <= openedAtSeq) {
        dropped.push({
          lane: "open-loops",
          reason: "resolution-before-open",
          detail: `resolution seq ${resolvedAtSeq} is not later than opened seq ${openedAtSeq}`,
        });
        continue;
      }
      const episodeId = cleanLine(rec["episodeId"], 60);
      out.openLoops.push({
        id: "",
        awaited,
        counterparty: rawParty as CounterpartyClass,
        unblockCondition,
        openedAtSeq,
        state,
        ...(state === "blocked" && cleanSeq(rec["blockedAtSeq"]) !== undefined
          ? { blockedAtSeq: cleanSeq(rec["blockedAtSeq"])! }
          : {}),
        ...(resolvedAtSeq !== undefined ? { resolvedAtSeq } : {}),
        ...(episodeId ? { episodeId } : {}),
      });
    }
  }

  // ---- env facts ---------------------------------------------------------------
  if (flags.envFacts && Array.isArray(parsed["envFacts"])) {
    for (const item of parsed["envFacts"]) {
      const rec = asRecord(item);
      if (!rec) continue;
      const fact = cleanLine(rec["fact"], 200);
      const observedAtSeq = cleanSeq(rec["observedAtSeq"]);
      // The prompt's schema key is `recheck`; `verificationHandle` is accepted so a response
      // authored against an earlier schema still validates rather than silently dropping.
      const verificationHandle =
        cleanLine(rec["recheck"], 160) ?? cleanLine(rec["verificationHandle"], 160);
      if (!fact || observedAtSeq === undefined || !verificationHandle) {
        dropped.push({
          lane: "env-facts",
          reason: "incomplete",
          detail: "fact, observedAtSeq and verificationHandle are all required",
        });
        continue;
      }
      if (!ctx.hasSeq(observedAtSeq)) {
        dropped.push({
          lane: "env-facts",
          reason: "seq-not-in-span",
          detail: `seq ${observedAtSeq} is outside the span`,
        });
        continue;
      }
      const card = ctx.cardAtSeq(observedAtSeq);
      const blob = card ? cardBlob(card).toLowerCase() : "";
      if (!blob.includes(verificationHandle.toLowerCase())) {
        dropped.push({
          lane: "env-facts",
          reason: "handle-not-in-evidence",
          detail: `the re-check handle does not appear in the card at seq ${observedAtSeq}`,
        });
        continue;
      }
      const otherValue = cleanLine(rec["otherValue"], 120);
      const otherObservedAtSeq = cleanSeq(rec["otherObservedAtSeq"]);
      const otherSource = cleanLine(rec["otherSource"], 160);
      if (!otherValue || otherObservedAtSeq === undefined || !otherSource) {
        // No conflict means no residency: a fact every source agrees on is recoverable by
        // search, so it is not written into the budget at all.
        dropped.push({
          lane: "env-facts",
          reason: "no-conflict",
          detail: "a fact whose sources agree is not written",
        });
        continue;
      }
      if (!ctx.hasSeq(otherObservedAtSeq)) {
        dropped.push({
          lane: "env-facts",
          reason: "seq-not-in-span",
          detail: `conflict seq ${otherObservedAtSeq} is outside the span`,
        });
        continue;
      }
      out.envFacts.push({
        id: "",
        fact,
        observedAtSeq,
        verificationHandle,
        ...(cleanLine(rec["subject"], 80) ? { subject: cleanLine(rec["subject"], 80)! } : {}),
        ...(cleanLine(rec["value"], 80) ? { value: cleanLine(rec["value"], 80)! } : {}),
        conflict: { otherValue, otherObservedAtSeq, otherSource },
      });
    }
  }

  // ---- lexicon -----------------------------------------------------------------
  if (flags.lexicon && Array.isArray(parsed["lexicon"])) {
    for (const item of parsed["lexicon"]) {
      const rec = asRecord(item);
      if (!rec) continue;
      const term = cleanLine(rec["term"], 60);
      const referent = cleanLine(rec["referent"], 160);
      const evidenceSeq = cleanSeq(rec["evidenceSeq"]);
      if (!term || !referent || evidenceSeq === undefined) {
        dropped.push({
          lane: "lexicon",
          reason: "incomplete",
          detail: "term, referent and evidenceSeq are all required",
        });
        continue;
      }
      if (!ctx.hasSeq(evidenceSeq)) {
        dropped.push({
          lane: "lexicon",
          reason: "seq-not-in-span",
          detail: `seq ${evidenceSeq} is outside the span`,
        });
        continue;
      }
      const blob = (ctx.cardAtSeq(evidenceSeq) ? cardBlob(ctx.cardAtSeq(evidenceSeq)!) : "").toLowerCase();
      if (!blob.includes(term.toLowerCase()) || !blob.includes(referent.toLowerCase())) {
        dropped.push({
          lane: "lexicon",
          reason: "not-in-evidence",
          detail: `term or referent does not appear in the card at seq ${evidenceSeq}`,
        });
        continue;
      }
      out.lexicon.push({
        id: "",
        term,
        referent,
        ...(cleanLine(rec["gloss"], 160) ? { gloss: cleanLine(rec["gloss"], 160)! } : {}),
        evidenceSeq,
      });
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Ontology assembly
// ---------------------------------------------------------------------------

export interface CategoryOntologyResult {
  ontology: CategoryOntology;
  dropped: CategoryDrop[];
  loopTransitions: Array<{ id: string; from: string; to: string; seq?: number }>;
  intentRestatements: number;
}

/**
 * Fold one authoring response into the prior ontology. Every lane keeps its own merge rule:
 * intent gains supersession edges, scars dedupe by approach with no recurrence gate, loops run
 * the state machine, facts key on subject so a changed value becomes a conflict edge, and
 * lexicon entries dedupe by term.
 */
export function assembleCategoryOntology(
  prior: CategoryOntology | undefined,
  authored: ParsedCategoryAuthoring,
  ctx: CategoryEvidenceContext,
  flags: CategorySectionFlags,
  handleText: readonly string[],
): CategoryOntologyResult {
  const dropped = [...authored.dropped];
  const loopTransitions: Array<{ id: string; from: string; to: string; seq?: number }> = [];
  let intentRestatements = 0;

  let intent: IntentFrame | undefined = prior?.intent;
  if (flags.intent && authored.intent) {
    intent = boundIntentLineage(applyIntentRestatement(prior?.intent, authored.intent));
    intentRestatements = 1;
  }

  let scars = prior?.scars ?? [];
  if (flags.deadEnd) {
    const taken = new Set(scars.map((scar) => scar.id));
    const withIds = authored.scars.map((scar) => ({ ...scar, id: nextId("SCAR", taken) }));
    for (const scar of withIds) taken.add(scar.id);
    scars = mergeScars(scars, withIds).map(measureScarCarryingCost);
  }

  let openLoops = prior?.openLoops ?? [];
  if (flags.openLoops) {
    const before = new Map(openLoops.map((loop) => [loop.id, loop.state]));
    const taken = new Set(openLoops.map((loop) => loop.id));
    const withIds = authored.openLoops.map((loop) => ({ ...loop, id: nextId("LOOP", taken) }));
    const merged = mergeOpenLoops(openLoops, withIds);
    const resolved = detectLoopResolutions(merged, buildResolutionEvidence(ctx.cards));
    openLoops = resolved;
    for (const loop of resolved) {
      const from = before.get(loop.id);
      if (from !== undefined && from !== loop.state) {
        loopTransitions.push({
          id: loop.id,
          from,
          to: loop.state,
          ...(loop.resolvedAtSeq !== undefined ? { seq: loop.resolvedAtSeq } : {}),
        });
      }
    }
  }

  let envFacts = prior?.envFacts ?? [];
  if (flags.envFacts) {
    const taken = new Set(envFacts.map((fact) => fact.id));
    const withIds = authored.envFacts.map((fact) => ({ ...fact, id: nextId("FACT", taken) }));
    envFacts = mergeEnvFacts(envFacts, withIds);
  }

  let lexicon = prior?.lexicon ?? [];
  if (flags.lexicon) {
    const taken = new Set(lexicon.map((entry) => entry.id));
    const withIds = authored.lexicon.map((entry) => ({ ...entry, id: nextId("LEX", taken) }));
    lexicon = auditHandleRiding(mergeLexicon(lexicon, withIds), handleText);
  }

  const ontology: CategoryOntology = {
    ...(intent ? { intent } : {}),
    ...(scars.length > 0 ? { scars } : {}),
    ...(openLoops.length > 0 ? { openLoops } : {}),
    ...(envFacts.length > 0 ? { envFacts } : {}),
    ...(lexicon.length > 0 ? { lexicon } : {}),
  };
  return { ontology, dropped, loopTransitions, intentRestatements };
}

// ---------------------------------------------------------------------------
// Lane content and the three dead-end forms
// ---------------------------------------------------------------------------

export interface CategoryLaneContent {
  sections: CheckpointCategorySections;
  /**
   * Scars promoted into the instinct track by the two lane forms. Empty for `scar-section`,
   * which renders in its own section instead.
   */
  scarInstincts: InstinctRecord[];
}

function scarToInstinct(scar: ScarTuple, form: DeadEndForm, turn: number): InstinctRecord {
  if (form === "relaxed-recurrence") {
    // Form 3: no new lane, so the content pays the full instinct shape — the trigger/reflex
    // choreography plus the premise pair — which is the cost the experiment measures.
    return {
      id: scar.id,
      trigger: `When tempted to ${scar.approach}`,
      reflex: `Do not retry it; it already failed`,
      why: scar.whyDead,
      scope: "session",
      anchorSeq: scar.evidenceSeq,
      lastConfirmedTurn: turn,
      category: "dead_end_scar",
      appliesWhile: "the environment that killed this approach is unchanged",
      recheckWhen: "that environment changes; then this is a new experiment, not a re-check",
    };
  }
  // Form 2: the cheap second lane. Scar-tuple rendering inside the instinct track with NO
  // lifecycle clauses — no premise, no release, no trigger/reflex choreography — so the line
  // costs a third of what the full shape costs on the same content.
  return {
    id: scar.id,
    trigger: scar.approach,
    reflex: `dead: ${scar.whyDead}`,
    why: scar.whyDead,
    scope: "session",
    anchorSeq: scar.evidenceSeq,
    lastConfirmedTurn: turn,
    category: "dead_end_scar",
  };
}

/**
 * Turn the ontology into budget-resident lane content. `deadEndForm` selects which of the three
 * design/07 forms the dead-end content takes; the harvested tuples are identical across forms,
 * which is what makes the arms comparable.
 */
export function buildCategoryLaneContent(
  ontology: CategoryOntology,
  flags: CategorySectionFlags,
  deadEndForm: DeadEndForm | undefined,
  currentTurn: number,
): CategoryLaneContent {
  const sections: CheckpointCategorySections = {};
  const scarInstincts: InstinctRecord[] = [];

  if (flags.intent) {
    const lines = renderIntentLines(ontology.intent);
    if (lines.length > 0) sections.intent = lines;
  }
  if (flags.deadEnd && deadEndForm) {
    const scars = ontology.scars ?? [];
    if (deadEndForm === "scar-section") {
      const lines = renderScarLines(scars);
      if (lines.length > 0) sections.deadEnd = lines;
    } else {
      for (const scar of scars) scarInstincts.push(scarToInstinct(scar, deadEndForm, currentTurn));
    }
  }
  if (flags.openLoops) {
    const lines = renderOpenLoopLines(ontology.openLoops ?? []);
    if (lines.length > 0) sections.openLoops = lines;
  }
  if (flags.envFacts) {
    const lines = renderEnvFactLines(ontology.envFacts ?? []);
    if (lines.length > 0) sections.envFacts = lines;
  }
  if (flags.lexicon) {
    const lines = renderLexiconLines(ontology.lexicon ?? []);
    if (lines.length > 0) sections.lexicon = lines;
  }
  return { sections, scarInstincts };
}

/** Tokens a lane's resident lines spend, for the receipt and for ceiling checks. */
export function measureLaneTokens(sections: CheckpointCategorySections): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, lines] of Object.entries(sections) as Array<
    [string, readonly string[] | undefined]
  >) {
    if (!lines || lines.length === 0) continue;
    out[key] = estimateTextTokens(lines.map((line) => `- ${line}`).join("\n"));
  }
  return out;
}
