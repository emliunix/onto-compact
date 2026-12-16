/**
 * WS-C0 / design/26 — the checkpoint budget table as parameters.
 *
 * The design/26 v3 distribution (content-only basis at 10,000 tokens, manifest out of the
 * checkpoint) enters the pipeline here as data: one row per content category, each carrying its
 * token ceiling, its evidence grade, whether the serializer emits that lane today, and its
 * yield position. Nothing in `src/` hardcodes a category ceiling; callers resolve this table
 * and pass it down.
 *
 * Two rules this module exists to keep honest:
 *
 * 1. **A ceiling is not a fill target.** Rows are ceilings at the content-only cap; the
 *    allocation sums to the cap only because the table distributes it, never because a lane
 *    is entitled to spend it.
 * 2. **Enforcement is not law yet.** design/05 and design/26 bar new ratchet invariants until
 *    ablation data lands, so the table is measurement-and-parameter machinery: the trim ladder
 *    reads it, and ceiling enforcement is an explicit opt-in.
 */

import type {
  CategoryBudgetOverrides,
  CategoryBudgetRow,
  CategoryId,
  CategorySectionFlags,
  CategorySectionSpec,
  CategorySpendMeasurement,
  CheckpointCategorySections,
  EvidenceGrade,
  ExperimentalCategoryId,
  ResidentCategoryId,
  ResolvedCategoryBudget,
} from "../types.js";

/**
 * design/26 v3 category IDs, extending `types.ts` `CategoryId` while `src/types.ts` belongs
 * to Wave 1 (`ws2-kg-revision`). Wave 2 (`ws3-macro-frame`) widens `CategoryId` in `src/types.ts`.
 */
export type V3CategoryId =
  | CategoryId
  | "extra-notes"
  | "current-state-episodes"
  | "working-facts"
  | "next-steps";

export type {
  CategoryBudgetOverrides,
  CategoryBudgetRow,
  CategoryId,
  CategorySectionFlags,
  CategorySectionSpec,
  CategorySpendMeasurement,
  CheckpointCategorySections,
  EvidenceGrade,
  ExperimentalCategoryId,
  ResidentCategoryId,
  ResolvedCategoryBudget,
};

/** The content-only checkpoint cap the design/26 v3 table distributes. */
export const CONTENT_CAP_TOKENS = 10_000;

/**
 * The design/26 v3 distribution table summing to 10,000 tokens.
 * Evidence grades travel with every row so nothing hardens silently.
 * Retired lanes (`lexicon`, `dead-end`, `open-loops`, `env-facts`) sit at `0`.
 */
export const CATEGORY_BUDGET_TABLE: readonly CategoryBudgetRow[] = [
  {
    id: "extra-notes" as CategoryId,
    tokens: 500,
    evidenceGrade: "provisional",
    resident: true,
    yieldRank: 10,
  },
  {
    id: "lexicon",
    tokens: 0,
    evidenceGrade: "provisional",
    resident: false,
    yieldRank: 11,
  },
  {
    id: "dead-end",
    tokens: 0,
    evidenceGrade: "provisional",
    resident: false,
    yieldRank: 12,
  },
  {
    id: "open-loops",
    tokens: 0,
    evidenceGrade: "provisional",
    resident: false,
    yieldRank: 13,
  },
  {
    id: "env-facts",
    tokens: 0,
    evidenceGrade: "provisional",
    resident: false,
    yieldRank: 14,
  },
  {
    id: "current-state-episodes" as CategoryId,
    tokens: 1_400,
    evidenceGrade: "provisional",
    resident: true,
    yieldRank: 20,
  },
  {
    id: "verdicts-boilerplate",
    tokens: 900,
    evidenceGrade: "ablation-backed",
    resident: true,
    yieldRank: 30,
  },
  {
    id: "handles",
    tokens: 900,
    evidenceGrade: "ablation-backed",
    resident: true,
    yieldRank: 70,
  },
  {
    id: "working-facts" as CategoryId,
    tokens: 2_400,
    evidenceGrade: "provisional",
    resident: true,
    yieldRank: 75,
  },
  {
    id: "next-steps" as CategoryId,
    tokens: 550,
    evidenceGrade: "provisional",
    resident: true,
    yieldRank: 80,
  },
  {
    id: "pins",
    tokens: 1_000,
    evidenceGrade: "provisional",
    resident: true,
    yieldRank: 85,
  },
  {
    id: "verdicts",
    tokens: 2_000,
    evidenceGrade: "ablation-backed",
    resident: true,
    yieldRank: 90,
  },
  {
    id: "intent",
    tokens: 350,
    evidenceGrade: "density-inferred",
    resident: true,
    yieldRank: 95,
  },
] as const;

/**
 * Merge caller overrides over the v3 table. Overrides are parameters, never silent law: an
 * unknown id, a negative ceiling, or a non-finite ceiling throws rather than degrading into
 * an allocation nobody chose.
 */
export function resolveCategoryBudget(
  overrides: Partial<Record<V3CategoryId, number>> = {},
  cap: number = CONTENT_CAP_TOKENS,
): ResolvedCategoryBudget {
  if (!Number.isFinite(cap) || cap <= 0) {
    throw new RangeError(`category budget cap must be a positive finite number (got ${cap})`);
  }
  // The table is expressed at the content-only cap; a different cap rescales the defaults
  // proportionally. An override is absolute — the caller named a ceiling, not a share.
  const scale = cap / CONTENT_CAP_TOKENS;
  const rows = CATEGORY_BUDGET_TABLE.map((row) => {
    const override = overrides[row.id as V3CategoryId];
    if (override === undefined) {
      return scale === 1 ? row : { ...row, tokens: Math.round(row.tokens * scale) };
    }
    if (!Number.isFinite(override) || override < 0) {
      throw new RangeError(
        `category budget override for '${row.id}' must be a non-negative finite number (got ${override})`,
      );
    }
    return { ...row, tokens: override };
  });
  const known = new Set<string>(rows.map((r) => r.id));
  for (const id of Object.keys(overrides)) {
    if (!known.has(id)) throw new RangeError(`unknown category budget id '${id}'`);
  }
  const byId = Object.fromEntries(rows.map((r) => [r.id, r])) as Record<
    CategoryId,
    CategoryBudgetRow
  >;
  const allocated = rows.reduce((sum, r) => sum + r.tokens, 0);
  return { cap, rows, byId, allocated, unallocated: cap - allocated };
}

export function categoryCeiling(budget: ResolvedCategoryBudget, id: V3CategoryId): number {
  return budget.byId[id as CategoryId].tokens;
}

/** Category ids in design/03 yield order: first-to-yield first. */
export function categoryYieldOrder(budget: ResolvedCategoryBudget): CategoryId[] {
  return [...budget.rows].sort((a, b) => a.yieldRank - b.yieldRank).map((r) => r.id);
}

// ---------------------------------------------------------------------------
// Experimental category lanes (feature-flagged, default off)
// ---------------------------------------------------------------------------

export const CATEGORY_SECTIONS: readonly CategorySectionSpec[] = [
  { id: "intent", key: "intent", heading: "## Session Intent Frame", order: 0 },
  { id: "dead-end", key: "deadEnd", heading: "## Dead-End Knowledge", order: 1 },
  { id: "open-loops", key: "openLoops", heading: "## Interaction Open Loops", order: 2 },
  { id: "env-facts", key: "envFacts", heading: "## Environment & Config Facts", order: 3 },
  { id: "lexicon", key: "lexicon", heading: "## Session Lexicon", order: 4 },
] as const;

export function categorySectionSpec(id: ExperimentalCategoryId): CategorySectionSpec {
  const spec = CATEGORY_SECTIONS.find((s) => s.id === id);
  if (!spec) throw new RangeError(`unknown category section '${id}'`);
  return spec;
}

export function isCategorySectionEnabled(
  flags: CategorySectionFlags | undefined,
  id: ExperimentalCategoryId,
): boolean {
  return flags?.[categorySectionSpec(id).key] === true;
}

/** The enabled lanes in render order; empty when no flag is on. */
export function enabledCategorySections(
  flags: CategorySectionFlags | undefined,
): CategorySectionSpec[] {
  return CATEGORY_SECTIONS.filter((s) => flags?.[s.key] === true).sort((a, b) => a.order - b.order);
}

