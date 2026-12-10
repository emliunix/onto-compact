/**
 * WS-C0 — additive JEV category-predicate registration.
 *
 * The four instinct predicates are resident: they are asked on every Stage 1B card, they are
 * typed on `InstinctPredicates`, and their answers drive pin and instinct selection. A design/04
 * category needs its own typed predicate, and adding one must not mean schema surgery on that
 * resident shape — so category predicates register here instead.
 *
 * Registration alone changes nothing. A predicate only reaches the wire when BOTH hold: it is
 * registered, and its category lane flag is on. With the registry empty — the shipped default —
 * the scanner asks exactly the questions it asked before, packs windows at five questions per
 * card, and returns classifications with no `categoryPredicates` key.
 */
import type { JudgeOption, JudgeQuestion } from "deepclause-sdk";

import type { CategorySectionFlags, ExperimentalCategoryId } from "./category-budget.js";
import { isCategorySectionEnabled } from "./category-budget.js";
import type { StepCard } from "./types.js";

/** The lanes a category predicate may serve. */
export const EXPERIMENTAL_CATEGORY_IDS: readonly ExperimentalCategoryId[] = [
  "intent",
  "dead-end",
  "open-loops",
  "env-facts",
  "lexicon",
] as const;

export interface CategoryPredicateDefinition {
  /** Stable id; also the key under `Stage1BClassification.categoryPredicates`. */
  id: string;
  /** The design/04 lane this predicate serves. */
  category: ExperimentalCategoryId;
  /** Question-id prefix; the scanner appends `__<cardId>`. */
  questionIdPrefix: string;
  instruction: string;
  criteria: { true: string; false: string };
  /**
   * WS-C1: the judgment kind. Absent means `verify` — the resident shape — so every
   * registration that predates this field keeps its exact wire form. `choose` asks the typed
   * selection question a category needs when the answer is one of a closed set (a counterparty
   * class, a current-intent candidate) rather than a yes/no; its `options` are required.
   */
  kind?: "verify" | "choose";
  /** Closed option set for a `choose` predicate; each id is the value the answer carries. */
  options?: ReadonlyArray<{ id: string; description: string }>;
  /**
   * Deterministic degraded-path probability for a card whose JEV window failed. Absent means
   * `0` — a category predicate never claims evidence the deterministic path cannot see.
   */
  heuristicProbability?: (card: StepCard) => number;
  /**
   * WS-C1: deterministic degraded-path VALUE for a `choose` predicate whose JEV window failed.
   * Absent means the card contributes no answer at all — a degraded window never guesses a
   * selection it cannot see.
   */
  heuristicChoice?: (card: StepCard) => string | undefined;
}

/** Question-id prefixes the resident scanner owns; a category predicate may never shadow one. */
export const RESERVED_QUESTION_ID_PREFIXES: readonly string[] = [
  "s1a_keep",
  "s1a_instinct",
  "s1b_ep",
  "s1b_corr",
  "s1b_trap",
  "s1b_trade",
  "s1b_collab",
  "s1b_tech",
] as const;

const ID_RE = /^[a-z][a-z0-9_]*$/;
const PREFIX_RE = /^[a-z][a-z0-9_]*$/;

const registry = new Map<string, CategoryPredicateDefinition>();

/**
 * Register one category predicate. Additive by construction: existing registrations keep their
 * order, nothing is mutated, and a duplicate id or a prefix that would shadow a resident
 * question throws rather than silently rewriting the wire.
 */
export function registerCategoryPredicate(definition: CategoryPredicateDefinition): void {
  const { id, questionIdPrefix, category, instruction, criteria } = definition;
  if (!EXPERIMENTAL_CATEGORY_IDS.includes(category)) {
    throw new RangeError(`category predicate '${id}' names an unknown category '${category}'`);
  }
  if (!ID_RE.test(id)) {
    throw new RangeError(`category predicate id must be lower_snake_case (got '${id}')`);
  }
  if (!PREFIX_RE.test(questionIdPrefix)) {
    throw new RangeError(
      `category predicate questionIdPrefix must be lower_snake_case (got '${questionIdPrefix}')`,
    );
  }
  if (RESERVED_QUESTION_ID_PREFIXES.some((p) => questionIdPrefix === p || questionIdPrefix.startsWith(`${p}_`))) {
    throw new RangeError(
      `category predicate questionIdPrefix '${questionIdPrefix}' shadows a resident scanner question`,
    );
  }
  if (registry.has(id)) {
    throw new RangeError(`category predicate '${id}' is already registered`);
  }
  if (instruction.trim().length === 0 || criteria.true.trim().length === 0) {
    throw new RangeError(`category predicate '${id}' needs an instruction and a true criterion`);
  }
  const kind = definition.kind ?? "verify";
  if (kind === "choose") {
    const options = definition.options;
    if (!options || options.length < 2) {
      throw new RangeError(
        `category predicate '${id}' is a choose question and needs at least two options`,
      );
    }
    for (const option of options) {
      if (!option.id || option.id.trim().length === 0) {
        throw new RangeError(`category predicate '${id}' has an option with no id`);
      }
    }
  }
  registry.set(id, { ...definition, criteria: { ...criteria } });
}

export function unregisterCategoryPredicate(id: string): boolean {
  return registry.delete(id);
}

/** Every registration, in registration order. Empty on a shipped build. */
export function listCategoryPredicates(): CategoryPredicateDefinition[] {
  return [...registry.values()];
}

/** Registrations whose lane flag is on, in registration order. Empty unless a caller opted in. */
export function enabledCategoryPredicates(
  flags?: CategorySectionFlags | undefined,
): CategoryPredicateDefinition[] {
  return [...registry.values()].filter((def) => isCategorySectionEnabled(flags, def.category));
}

/** Test seam: drop every registration so a spec can assert the inert default. */
export function resetCategoryPredicates(): void {
  registry.clear();
}

/** The Stage 1B question for one card and one predicate. */
export function buildCategoryPredicateQuestion(
  def: CategoryPredicateDefinition,
  cardId: string,
): JudgeQuestion {
  const instruction = def.instruction.replace(/\{cardId\}/g, cardId);
  if (def.kind === "choose") {
    const options: JudgeOption[] = (def.options ?? []).map((option) => ({
      id: option.id,
      description: option.description,
    }));
    return { id: `${def.questionIdPrefix}__${cardId}`, kind: "choose", instruction, options };
  }
  return {
    id: `${def.questionIdPrefix}__${cardId}`,
    kind: "verify",
    instruction,
    criteria: { true: def.criteria.true, false: def.criteria.false },
  };
}

/**
 * WS-C1: the answer value a classification key carries for one predicate — a probability for a
 * `verify`, the selected option id for a `choose`. An absent answer is `undefined`, never a
 * default: a degraded window contributes nothing rather than a guess.
 */
export function readCategoryPredicateAnswer(
  def: CategoryPredicateDefinition,
  answer: { value?: string | undefined; probability?: number | undefined } | undefined,
): number | string | undefined {
  if (def.kind === "choose") {
    const value = answer?.value;
    if (typeof value !== "string" || value.length === 0) return undefined;
    return (def.options ?? []).some((option) => option.id === value) ? value : undefined;
  }
  // A `verify` always carries a number: an absent answer is `0` — "no evidence seen", the
  // resident convention — rather than a missing key, so a degraded window's classification
  // shape matches a healthy one.
  if (!answer) return 0;
  if (typeof answer.probability === "number" && Number.isFinite(answer.probability)) {
    return Math.max(0, Math.min(1, answer.probability));
  }
  if (answer.value === "yes") return 0.75;
  if (answer.value === "no") return 0.1;
  return 0;
}
