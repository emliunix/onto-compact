/**
 * WS-C0 — the checkpoint budget table as parameters.
 *
 * The design/05 v2 distribution (content-only basis, manifest out of the checkpoint) enters
 * the pipeline here as data: one row per content category, each carrying its token ceiling,
 * its evidence grade, whether the serializer emits that lane today, and its design/03 yield
 * position. Nothing in `src/` hardcodes a category ceiling; callers resolve this table and
 * pass it down.
 *
 * Two rules this module exists to keep honest:
 *
 * 1. **A ceiling is not a fill target.** Rows are ceilings at the content-only cap; the
 *    allocation sums to the cap only because the table distributes it, never because a lane
 *    is entitled to spend it.
 * 2. **Enforcement is not law yet.** design/05 bars new ratchet invariants until the
 *    category experiments produce ablation data, so the table is measurement-and-parameter
 *    machinery: the trim ladder reads it, and ceiling enforcement is an explicit opt-in.
 *
 * This module imports nothing, so the policy types can depend on it without a cycle.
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

/** The content-only checkpoint cap the v2 table distributes. */
export const CONTENT_CAP_TOKENS = 6_000;

/**
 * The v2 distribution table. Token values are the manifest-free re-derivation of the
 * design/05 scan table; evidence grades travel with every row so nothing hardens silently.
 */
export const CATEGORY_BUDGET_TABLE: readonly CategoryBudgetRow[] = [
  {
    id: "episodes",
    tokens: 1_065,
    evidenceGrade: "ablation-backed",
    resident: true,
    yieldRank: 10,
  },
  {
    id: "lexicon",
    tokens: 60,
    evidenceGrade: "provisional",
    resident: false,
    yieldRank: 20,
  },
  {
    id: "dead-end",
    tokens: 300,
    evidenceGrade: "provisional",
    resident: false,
    yieldRank: 21,
  },
  {
    id: "open-loops",
    tokens: 300,
    evidenceGrade: "provisional",
    resident: false,
    yieldRank: 22,
  },
  {
    id: "env-facts",
    tokens: 240,
    evidenceGrade: "provisional",
    resident: false,
    yieldRank: 23,
  },
  {
    id: "intent",
    tokens: 360,
    evidenceGrade: "density-inferred",
    resident: false,
    yieldRank: 24,
  },
  {
    id: "verdicts-boilerplate",
    tokens: 990,
    evidenceGrade: "ablation-backed",
    resident: true,
    yieldRank: 30,
  },
  {
    id: "handles",
    tokens: 600,
    evidenceGrade: "ablation-backed",
    resident: true,
    yieldRank: 40,
  },
  {
    id: "pins",
    tokens: 273,
    evidenceGrade: "ablation-backed",
    resident: true,
    yieldRank: 80,
  },
  {
    id: "verdicts",
    tokens: 1_812,
    evidenceGrade: "ablation-backed",
    resident: true,
    yieldRank: 90,
  },
] as const;

/**
 * Merge caller overrides over the v2 table. Overrides are parameters, never silent law: an
 * unknown id, a negative ceiling, or a non-finite ceiling throws rather than degrading into
 * an allocation nobody chose.
 */
export function resolveCategoryBudget(
  overrides: CategoryBudgetOverrides = {},
  cap: number = CONTENT_CAP_TOKENS,
): ResolvedCategoryBudget {
  if (!Number.isFinite(cap) || cap <= 0) {
    throw new RangeError(`category budget cap must be a positive finite number (got ${cap})`);
  }
  // The table is expressed at the content-only cap; a different cap rescales the defaults
  // proportionally. An override is absolute — the caller named a ceiling, not a share.
  const scale = cap / CONTENT_CAP_TOKENS;
  const rows = CATEGORY_BUDGET_TABLE.map((row) => {
    const override = overrides[row.id];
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
  const known = new Set(rows.map((r) => r.id));
  for (const id of Object.keys(overrides) as CategoryId[]) {
    if (!known.has(id)) throw new RangeError(`unknown category budget id '${id}'`);
  }
  const byId = Object.fromEntries(rows.map((r) => [r.id, r])) as Record<
    CategoryId,
    CategoryBudgetRow
  >;
  const allocated = rows.reduce((sum, r) => sum + r.tokens, 0);
  return { cap, rows, byId, allocated, unallocated: cap - allocated };
}

export function categoryCeiling(budget: ResolvedCategoryBudget, id: CategoryId): number {
  return budget.byId[id].tokens;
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

