/**
 * WS-C0 — the generalized trim hierarchy.
 *
 * `serializeCheckpoint` used to carry its yield order as an anonymous array of closures. The
 * order is load-bearing (design/03 INV-06) and the category lanes need to slot into it, so the
 * order becomes data: one descriptor per row, each naming the budget categories it spends, its
 * design/03 yield position, and — for an experimental lane — the feature flag that makes it
 * live. A row with no implementation, or a lane whose flag is off, is inert: it never runs and
 * never renders.
 *
 * Yield rules this table encodes (design/03):
 * - closed-episode narrative is the measured first-to-yield resident;
 * - provisional lanes yield after it and before every ablation-backed row, so an unvalidated
 *   category can never displace measured content;
 * - verdict cores, pin directives and episode headers yield last.
 */
import type {
  CategoryId,
  CategorySectionFlags,
  ExperimentalCategoryId,
} from "../categories/budget.js";
import { CONTENT_CAP_TOKENS, isCategorySectionEnabled } from "../categories/budget.js";

/** Default content-only checkpoint cap aligned to the design/26 v3 table (`10,000`). */
export const DEFAULT_TRIM_CONTENT_CAP_TOKENS = CONTENT_CAP_TOKENS;

export type TrimRowId =
  | "closed-narrative-decay"
  | "closed-narrative-tighten"
  | "trim-lexicon"
  | "trim-dead-end"
  | "trim-open-loops"
  | "trim-env-facts"
  | "trim-intent"
  | "working-facts-demote-to-pointer"
  | "boilerplate-compress"
  | "working-facts-trim-low-salience"
  | "open-narrative-tighten"
  | "pin-width-cap"
  | "boilerplate-eliminate"
  | "hard-clamp";

export type TrimFeatureFlag = "workingFacts";

export interface ResolveTrimHierarchyOptions {
  /** Opt-in Track 3 Working Facts trim rows (yieldRank 25 and 35). Default false. */
  workingFacts?: boolean | undefined;
}

export interface TrimRowDescriptor {
  id: TrimRowId;
  /** Budget categories whose spend this row reduces. */
  spends: readonly CategoryId[];
  /** design/03 yield position: lower yields earlier. */
  yieldRank: number;
  /** The experimental lane this row trims; absent for resident rows. */
  category?: ExperimentalCategoryId;
  /** Optional non-category feature flag gating this row; absent for resident/category rows. */
  featureFlag?: TrimFeatureFlag;
  /** Current-law rationale, kept beside the row so the order is never re-derived by reading code. */
  rule: string;
}

export const TRIM_HIERARCHY: readonly TrimRowDescriptor[] = [
  {
    id: "closed-narrative-decay",
    spends: ["episodes", "handles"],
    yieldRank: 10,
    rule: "Closed-episode narrative decays to stubs first: its deletion is free-or-better in both onto families.",
  },
  {
    id: "closed-narrative-tighten",
    spends: ["episodes", "handles"],
    yieldRank: 11,
    rule: "Closed stubs tighten further before any open episode, instinct, or pin is touched.",
  },
  {
    id: "trim-lexicon",
    spends: ["lexicon"],
    yieldRank: 20,
    category: "lexicon",
    rule: "Provisional lane with the thinnest measured supply yields first among the experiment lanes.",
  },
  {
    id: "trim-dead-end",
    spends: ["dead-end"],
    yieldRank: 21,
    category: "dead-end",
    rule: "Provisional lane; its form is an open experiment question, so it yields before any ablation-backed row.",
  },
  {
    id: "trim-open-loops",
    spends: ["open-loops"],
    yieldRank: 22,
    category: "open-loops",
    rule: "Provisional lane; yields before any ablation-backed row.",
  },
  {
    id: "trim-env-facts",
    spends: ["env-facts"],
    yieldRank: 23,
    category: "env-facts",
    rule: "Provisional lane; yields before any ablation-backed row.",
  },
  {
    id: "trim-intent",
    spends: ["intent"],
    yieldRank: 24,
    category: "intent",
    rule: "Density-inferred lane: stronger prior than the provisional lanes, still unvalidated, so it yields before ablation-backed rows.",
  },
  {
    id: "working-facts-demote-to-pointer",
    spends: [],
    yieldRank: 25,
    featureFlag: "workingFacts",
    rule: "Track 3 (design/17): file-backed Working Facts demote from inline value to experience pointer before instinct boilerplate compresses or any fact is evicted.",
  },
  {
    id: "boilerplate-compress",
    spends: ["verdicts-boilerplate"],
    yieldRank: 30,
    rule: "Instinct lifecycle boilerplate compresses before any core reflex is touched.",
  },
  {
    id: "working-facts-trim-low-salience",
    spends: [],
    yieldRank: 35,
    featureFlag: "workingFacts",
    rule: "Track 3 (design/17): lowest-salience Working Facts trim strictly after instinct boilerplate compression (30) and before open-episode narrative tightening (40).",
  },
  {
    id: "open-narrative-tighten",
    spends: ["episodes", "handles"],
    yieldRank: 40,
    rule: "Open-episode narrative tightens gently with every instinct core intact.",
  },
  {
    id: "boilerplate-eliminate",
    spends: ["verdicts-boilerplate", "episodes", "handles"],
    yieldRank: 60,
    rule: "Lifecycle boilerplate eliminates in full before pins are width-capped or any core is truncated.",
  },
  {
    id: "pin-width-cap",
    spends: ["pins"],
    yieldRank: 70,
    rule: "Verbose pinned constraints are paraphrased/width-capped after lifecycle boilerplate elimination; the directive itself survives.",
  },
  {
    id: "hard-clamp",
    spends: [
      "verdicts",
      "verdicts-boilerplate",
      "episodes",
      "handles",
      "pins",
      "intent",
      "dead-end",
      "open-loops",
      "env-facts",
      "lexicon",
    ],
    yieldRank: 90,
    rule: "Last resort: redundant prose, narrative and pins drop, severity-ranked eviction runs, cores truncate only after everything else is spent.",
  },
] as const;

function isTrimRowEnabled(
  row: TrimRowDescriptor,
  flags: CategorySectionFlags | undefined,
  options: ResolveTrimHierarchyOptions | undefined,
): boolean {
  if (row.featureFlag === "workingFacts") {
    return options?.workingFacts === true;
  }
  return row.category === undefined || isCategorySectionEnabled(flags, row.category);
}

/**
 * The live rows in yield order. With every lane flag and feature flag off this is the
 * resident ladder: closed narrative, boilerplate compression, open narrative, boilerplate
 * elimination, pin width, hard clamp.
 */
export function resolveTrimHierarchy(
  flags?: CategorySectionFlags | undefined,
  options?: ResolveTrimHierarchyOptions | undefined,
): TrimRowDescriptor[] {
  return TRIM_HIERARCHY.filter((row) => isTrimRowEnabled(row, flags, options)).sort(
    (a, b) => a.yieldRank - b.yieldRank,
  );
}

/** Every row with its liveness, for inspection and for the slot tests. */
export function trimHierarchySlots(
  flags?: CategorySectionFlags | undefined,
  options?: ResolveTrimHierarchyOptions | undefined,
): Array<{ row: TrimRowDescriptor; enabled: boolean }> {
  return [...TRIM_HIERARCHY]
    .sort((a, b) => a.yieldRank - b.yieldRank)
    .map((row) => ({
      row,
      enabled: isTrimRowEnabled(row, flags, options),
    }));
}
