/**
 * WS-C1 — the JEV typed predicates that detect each design/04 category.
 *
 * constitution §3: entry filtering, bucketing, instinct-signal detection and supersession use
 * typed predicates rather than free-form LLM-as-judge scans. The five categories get theirs
 * here, registered through the WS-C0 mechanism so registration alone changes nothing: a
 * predicate reaches the wire only while its lane flag is on.
 *
 * Two shapes are used, both typed:
 *
 * - `verify` — a yes/no judgment about ONE card. Every category's evidence question is one of
 *   these.
 * - `choose` — a closed-set selection. `choose(counterparty_class)` and
 *   `choose(current_intent)` are asked as typed selections rather than as a free-form scan,
 *   which is what makes their answers comparable across cards.
 *
 * Where the design names a `choose` over candidates (design/06's `choose(current_intent)`), the
 * candidate set is the session's own intent candidates and the question is asked per candidate
 * card: "does a later message replace this statement?" — the selection decomposed into typed
 * per-candidate judgments, so no card is asked to adjudicate a set it cannot see.
 */

import type { CategoryPredicateDefinition } from "./category-predicates.js";
import { listCategoryPredicates, registerCategoryPredicate } from "./category-predicates.js";
import {
  extractAwaitingCandidates,
  extractIntentRestatementCandidates,
  extractLexiconIntroductions,
  extractOwnerCorrectionCandidates,
  extractServiceReadings,
  extractToolErrorCandidates,
  extractVersionReadings,
  ownerText,
  detectVocabularyDivergence,
} from "./category-signals.js";
import type { StepCard } from "./types.js";

/** Counterparty options, in the render order the ontology uses. */
const COUNTERPARTY_OPTIONS = [
  { id: "owner", description: "A person who must answer, approve, review, or decide." },
  { id: "agent-session", description: "Another agent, subagent, session, or sibling worker." },
  { id: "external-service", description: "An upstream service, endpoint, API, or third party." },
  {
    id: "machine-condition",
    description: "A machine state: a deploy, a build, a review queue, a quota window, a schedule.",
  },
] as const;

/**
 * A deterministic read of one card for one predicate, used only on the degraded path. These
 * are evidence counters, not judgments: they return a probability the deterministic extractor
 * can support and `0` when it sees nothing.
 */
function deterministicIntentRestatement(card: StepCard): number {
  return extractIntentRestatementCandidates([card]).length > 0 ? 0.6 : 0;
}

function deterministicApproachFailed(card: StepCard): number {
  if (extractToolErrorCandidates([card]).length > 0) return 0.7;
  if (extractOwnerCorrectionCandidates([card]).length > 0) return 0.55;
  return 0;
}

function deterministicOwnerCorrected(card: StepCard): number {
  return extractOwnerCorrectionCandidates([card]).length > 0 ? 0.6 : 0;
}

function deterministicCommitment(card: StepCard): number {
  return extractAwaitingCandidates([card]).length > 0 ? 0.5 : 0;
}

function deterministicEnvState(card: StepCard): number {
  if (extractVersionReadings([card]).length > 0) return 0.55;
  if (extractServiceReadings([card]).length > 0) return 0.55;
  return 0;
}

function deterministicCoining(card: StepCard): number {
  if (extractLexiconIntroductions([card]).length > 0) return 0.7;
  // Divergence is a session-level property; a single card can only show that its owner tokens
  // are absent from its own transcript surface, which is weak evidence and scored as such.
  return detectVocabularyDivergence([card]).length > 0 ? 0.3 : 0;
}

function deterministicCounterparty(card: StepCard): string | undefined {
  const candidate = extractAwaitingCandidates([card])[0];
  return candidate?.counterparty;
}

/** The full predicate set. Order is registration order and therefore wire order. */
export const CATEGORY_PREDICATE_DEFINITIONS: readonly CategoryPredicateDefinition[] = [
  // ---- intent frame (design/06) -------------------------------------------------
  {
    id: "intent_restated",
    category: "intent",
    questionIdPrefix: "s1b_cat_intent_restated",
    instruction:
      "In card {cardId}, does the owner restate, redirect, or re-prioritize what this session is ultimately for?",
    criteria: {
      true: "The owner states or changes the outcome the session is working toward, or names an ordering between two competing pulls.",
      false: "Ordinary execution, a per-task instruction, or a status exchange with no change of direction.",
    },
    heuristicProbability: deterministicIntentRestatement,
  },
  {
    id: "intent_still_current",
    category: "intent",
    questionIdPrefix: "s1b_cat_intent_current",
    instruction:
      "In card {cardId}, does the direction stated here still describe what the session is currently for, or has a later message replaced it?",
    criteria: {
      true: "No later message in the visible state replaces or redirects this direction.",
      false: "A later message restates or redirects the session's direction, so this statement is no longer current.",
    },
    heuristicProbability: () => 0,
  },
  // ---- dead-end knowledge (design/07) -------------------------------------------
  {
    id: "approach_tried_and_failed",
    category: "dead-end",
    questionIdPrefix: "s1b_cat_scar_failed",
    instruction:
      "In card {cardId}, is an approach visibly tried and failed — a tool error, an abandoned implementation, or a result that killed the approach?",
    criteria: {
      true: "A concrete approach was attempted and the card carries the failure that ended it.",
      false: "Ordinary progress, a passing step, or an error with no identifiable approach behind it.",
    },
    heuristicProbability: deterministicApproachFailed,
  },
  {
    id: "owner_corrected_approach",
    category: "dead-end",
    questionIdPrefix: "s1b_cat_scar_corrected",
    instruction:
      "In card {cardId}, does the owner or a reviewer tell the agent to stop, drop, or replace an approach it was taking?",
    criteria: {
      true: "A person redirects the agent away from an approach and the card carries why.",
      false: "A person gives a new task, answers a question, or approves work without redirecting an approach.",
    },
    heuristicProbability: deterministicOwnerCorrected,
  },
  // ---- interaction open loops (design/08) ---------------------------------------
  {
    id: "commitment_or_promise_made",
    category: "open-loops",
    questionIdPrefix: "s1b_cat_loop_commit",
    instruction:
      "In card {cardId}, is a commitment or promise made — something that will be delivered, answered, reviewed, or approved by someone else?",
    criteria: {
      true: "A delivery, answer, review, or approval is promised or owed by a party other than the agent's own next action.",
      false: "The agent's own next step, a completed item, or a status note with nothing outstanding.",
    },
    heuristicProbability: deterministicCommitment,
  },
  {
    id: "awaiting_external_event",
    category: "open-loops",
    questionIdPrefix: "s1b_cat_loop_await",
    instruction:
      "In card {cardId}, is the session waiting on an event that has not happened yet — an answer, an approval, a deploy, a quota window, another session?",
    criteria: {
      true: "Progress is blocked on an event outside the agent's control, and the card names what would unblock it.",
      false: "The agent can proceed on its own, or the wait already ended in this card.",
    },
    heuristicProbability: deterministicCommitment,
  },
  {
    id: "counterparty_class",
    category: "open-loops",
    questionIdPrefix: "s1b_cat_loop_party",
    kind: "choose",
    instruction:
      "In card {cardId}, which kind of party is the outstanding item waiting on? Choose the closest class; choose `machine-condition` when the wait is on a machine state rather than on a party.",
    criteria: {
      true: "The card names an outstanding item with an identifiable counterparty.",
      false: "Nothing is outstanding in this card.",
    },
    options: COUNTERPARTY_OPTIONS,
    heuristicChoice: deterministicCounterparty,
  },
  // ---- environment / config facts (design/10) -----------------------------------
  {
    id: "environment_state_observed",
    category: "env-facts",
    questionIdPrefix: "s1b_cat_fact_observed",
    instruction:
      "In card {cardId}, is a concrete state of the environment observed — a version, a service state, a topology, a configuration value?",
    criteria: {
      true: "The card reports what the environment currently is, with the value or state readable in the card.",
      false: "A rule about what to do, a plan, or an opinion with no observed state.",
    },
    heuristicProbability: deterministicEnvState,
  },
  {
    id: "source_conflict_on_fact",
    category: "env-facts",
    questionIdPrefix: "s1b_cat_fact_conflict",
    instruction:
      "In card {cardId}, do two sources disagree about the same environment fact — a recorded value versus a live one, or two readings that differ?",
    criteria: {
      true: "The card carries two different values for the same subject, or states that a recorded value no longer matches the live one.",
      false: "One consistent reading, or unrelated facts.",
    },
    heuristicProbability: (card) => {
      // A single card can only carry a conflict when it holds two values for one subject; the
      // cross-card case is the ontology's job, not the predicate's.
      const readings = extractVersionReadings([card]);
      const bySubject = new Map<string, Set<string>>();
      for (const reading of readings) {
        if (!bySubject.has(reading.subject)) bySubject.set(reading.subject, new Set());
        bySubject.get(reading.subject)!.add(reading.value);
      }
      return [...bySubject.values()].some((values) => values.size > 1) ? 0.6 : 0;
    },
  },
  // ---- session lexicon (design/09) ----------------------------------------------
  {
    id: "term_coined",
    category: "lexicon",
    questionIdPrefix: "s1b_cat_lex_coined",
    instruction:
      "In card {cardId}, does the owner introduce a term, nickname, or codeword for something the transcript names differently?",
    criteria: {
      true: "The card names a term and what it refers to, or uses a term the transcript's own surfaces never use.",
      false: "Ordinary vocabulary, or a term the transcript already uses for the same thing.",
    },
    heuristicProbability: deterministicCoining,
  },
] as const;

/**
 * Register every category predicate that is not already present. Idempotent by inspection
 * rather than by a module flag, so a test that resets the registry and then builds a scanner
 * still gets the full set.
 */
export function registerCategoryPredicates(): void {
  const present = new Set(listCategoryPredicates().map((def) => def.id));
  for (const def of CATEGORY_PREDICATE_DEFINITIONS) {
    if (present.has(def.id)) continue;
    registerCategoryPredicate(def);
  }
}

/** The predicate ids that serve one lane, for tests and for the receipt. */
export function categoryPredicateIdsFor(
  definitions: readonly CategoryPredicateDefinition[],
  category: CategoryPredicateDefinition["category"],
): string[] {
  return definitions.filter((def) => def.category === category).map((def) => def.id);
}

/** True when a card's owner text carries an owner-side signal the predicates key on. */
export function cardHasOwnerText(card: StepCard): boolean {
  return ownerText(card).trim().length > 0;
}
