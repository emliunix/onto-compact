/**
 * WS-C0 — structural scaffolding: the budget table as parameters, the generalized trim
 * hierarchy, feature-flagged section plumbing, and additive JEV category-predicate
 * registration.
 *
 * The binding constraint is behavior-neutrality with every flag at its default: the golden
 * artifact in `tests/data/ws-c0-neutrality-golden.json` was captured from the pipeline before
 * the scaffolding existed, so a leak into output fails here rather than silently re-baselining
 * a running experiment.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CATEGORY_BUDGET_TABLE,
  CATEGORY_SECTIONS,
  CONTENT_CAP_TOKENS,
  categoryCeiling,
  categorySectionSpec,
  categoryYieldOrder,
  enabledCategorySections,
  isCategorySectionEnabled,
  resolveCategoryBudget,
} from "../../src/categories/budget.js";
import {
  TRIM_HIERARCHY,
  resolveTrimHierarchy,
  trimHierarchySlots,
} from "../../src/memory/trim-hierarchy.js";
import {
  RESERVED_QUESTION_ID_PREFIXES,
  enabledCategoryPredicates,
  listCategoryPredicates,
  registerCategoryPredicate,
  resetCategoryPredicates,
  unregisterCategoryPredicate,
} from "../../src/categories/predicates.js";
import { parseCheckpoint, serializeCheckpoint } from "../../src/memory/index.js";
import { JevScanner } from "../../src/jev/index.js";
import { estimateTextTokens } from "../../src/projection/tokens.js";
import type { CheckpointManifest } from "../../src/types.js";
import {
  CORRUPT_MANIFEST_TEXT,
  JEV_ONTOLOGY,
  LEGACY_BASIC_TEXT,
  denseManifest,
  makeJevCards,
  recordingBackend,
  serializeCases,
  simpleManifest,
  type RecordedJevRequest,
} from "./fixtures.js";

const GOLDEN_PATH = path.resolve(
  process.cwd(),
  "tests/data/ws-c0-neutrality-golden.json",
);
const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as {
  serialize: Array<Record<string, unknown>>;
  parse: Array<Record<string, unknown>>;
  jev: Record<string, unknown>;
};

describe("WS-C0 behavior neutrality (flags at default)", () => {
  it("serializes every fixture byte-identically to the pre-scaffolding golden", () => {
    const cases = serializeCases();
    expect(golden.serialize).toHaveLength(cases.length);
    cases.forEach((testCase, index) => {
      const out = serializeCheckpoint(testCase.manifest, testCase.cap, testCase.options);
      const expected = golden.serialize[index]!;
      expect(testCase.name).toBe(expected["name"]);
      expect(out.renderedText).toBe(expected["renderedText"]);
      expect(out.tokenCount).toBe(expected["tokenCount"]);
      expect(out.tokenBreakdown).toEqual(expected["tokenBreakdown"]);
      expect(out.slimManifest).toEqual(expected["slimManifest"]);
      expect(out.manifestArtifact).toEqual(expected["manifestArtifact"]);
      expect(out.manifest).toEqual(expected["workingManifest"]);
      // No new field rides on a default checkpoint.
      expect(out.categorySpend).toBeUndefined();
    });
  });

  it("parses every fixture path byte-identically to the pre-scaffolding golden", () => {
    const embedded = (() => {
      const out = serializeCheckpoint(simpleManifest(), 6_000);
      return [
        out.renderedText.replace("</compacted-summary>", ""),
        "```json onto-compact-manifest",
        JSON.stringify(out.slimManifest),
        "```",
        "</compacted-summary>",
      ].join("\n");
    })();
    const inputs = [LEGACY_BASIC_TEXT, CORRUPT_MANIFEST_TEXT, embedded];
    inputs.forEach((text, index) => {
      expect(parseCheckpoint(text)).toEqual(golden.parse[index]!["result"]);
    });
  });

  it("scans the JEV wire byte-identically to the pre-scaffolding golden", async () => {
    const recorded: RecordedJevRequest[] = [];
    const scanner = new JevScanner({
      judgeBackend: recordingBackend(recorded, estimateTextTokens),
      maxPinTokens: 300,
      maxTotalPinTokens: 2_000,
    });
    const scan = await scanner.scanCards(makeJevCards(), JEV_ONTOLOGY);

    expect(recorded).toEqual(golden.jev["requests"]);
    expect(scan.keptCardIds).toEqual(golden.jev["keptCardIds"]);
    expect(scan.droppedCardIds).toEqual(golden.jev["droppedCardIds"]);
    expect(scan.instinctCardIds).toEqual(golden.jev["instinctCardIds"]);
    expect([...scan.episodeBuckets.entries()].map(([id, ids]) => ({ id, ids }))).toEqual(
      golden.jev["episodeBuckets"],
    );
    expect(scan.pinnedConstraints).toEqual(golden.jev["pinnedConstraints"]);
    expect(scan.borderlineCards).toEqual(golden.jev["borderlineCards"]);
    expect([...scan.stage1A.entries()].map(([id, v]) => ({ id, ...v }))).toEqual(
      golden.jev["stage1A"],
    );
    expect([...scan.stage1B.entries()].map(([id, v]) => ({ id, ...v }))).toEqual(
      golden.jev["stage1B"],
    );
    // No category predicate key appears on a resident classification.
    for (const cls of scan.stage1B.values()) {
      expect(cls.categoryPredicates).toBeUndefined();
    }
  });
});

describe("WS-C0 budget table as parameters", () => {
  it("carries the v2 distribution as data, with evidence grades and the content-only cap", () => {
    const expected: Record<string, number> = {
      verdicts: 1_812,
      "verdicts-boilerplate": 990,
      episodes: 1_065,
      handles: 600,
      pins: 273,
      intent: 360,
      "dead-end": 300,
      "open-loops": 300,
      "env-facts": 240,
      lexicon: 60,
    };
    expect(CATEGORY_BUDGET_TABLE).toHaveLength(10);
    for (const [id, tokens] of Object.entries(expected)) {
      const row = CATEGORY_BUDGET_TABLE.find((r) => r.id === id);
      expect(row, `missing budget row ${id}`).toBeDefined();
      expect(row!.tokens).toBe(tokens);
    }
    const budget = resolveCategoryBudget();
    expect(budget.cap).toBe(CONTENT_CAP_TOKENS);
    expect(budget.allocated).toBe(CONTENT_CAP_TOKENS);
    expect(budget.unallocated).toBe(0);
    // Grades travel with the rows: provisional lanes are never silently ablation-backed.
    expect(budget.byId.verdicts.evidenceGrade).toBe("ablation-backed");
    expect(budget.byId.intent.evidenceGrade).toBe("density-inferred");
    expect(budget.byId["dead-end"].evidenceGrade).toBe("provisional");
    expect(budget.byId["open-loops"].resident).toBe(false);
    expect(budget.byId.episodes.resident).toBe(true);
  });

  it("takes overrides as parameters and rescales the table with the cap", () => {
    const overridden = resolveCategoryBudget({ lexicon: 0, verdicts: 2_000 });
    expect(categoryCeiling(overridden, "lexicon")).toBe(0);
    expect(categoryCeiling(overridden, "verdicts")).toBe(2_000);
    expect(categoryCeiling(overridden, "pins")).toBe(273);

    const half = resolveCategoryBudget({}, 3_000);
    expect(half.cap).toBe(3_000);
    expect(categoryCeiling(half, "verdicts")).toBe(906);
    expect(categoryCeiling(half, "lexicon")).toBe(30);
  });

  it("refuses an allocation nobody chose", () => {
    expect(() => resolveCategoryBudget({ verdicts: -1 })).toThrow(RangeError);
    expect(() => resolveCategoryBudget({ verdicts: Number.NaN })).toThrow(RangeError);
    expect(() => resolveCategoryBudget({}, 0)).toThrow(RangeError);
    expect(() =>
      resolveCategoryBudget({ nonsense: 10 } as unknown as Record<string, number>),
    ).toThrow(RangeError);
  });

  it("orders categories by the design/03 yield rules", () => {
    const order = categoryYieldOrder(resolveCategoryBudget());
    expect(order[0]).toBe("episodes");
    expect(order[order.length - 1]).toBe("verdicts");
    expect(order.indexOf("pins")).toBeGreaterThan(order.indexOf("handles"));
    // No provisional lane outranks an ablation-backed row.
    const provisional = order.filter((id) => resolveCategoryBudget().byId[id].evidenceGrade !== "ablation-backed");
    const firstBacked = order.find(
      (id) => resolveCategoryBudget().byId[id].evidenceGrade === "ablation-backed" && id !== "episodes",
    )!;
    for (const id of provisional) {
      expect(order.indexOf(id)).toBeLessThan(order.indexOf(firstBacked));
    }
  });
});

describe("WS-C0 generalized trim hierarchy", () => {
  it("resolves to exactly the pre-scaffolding ladder with every flag off", () => {
    expect(resolveTrimHierarchy().map((r) => r.id)).toEqual([
      "closed-narrative-decay",
      "closed-narrative-tighten",
      "boilerplate-compress",
      "open-narrative-tighten",
      "pin-width-cap",
      "boilerplate-eliminate",
      "hard-clamp",
    ]);
  });

  it("slots every experimental lane at its designed position while inert", () => {
    const slots = trimHierarchySlots();
    const experimental = slots.filter((s) => s.row.category !== undefined);
    expect(experimental.map((s) => s.row.id)).toEqual([
      "trim-lexicon",
      "trim-dead-end",
      "trim-open-loops",
      "trim-env-facts",
      "trim-intent",
    ]);
    expect(experimental.every((s) => s.enabled === false)).toBe(true);

    const ranks = slots.map((s) => s.row.yieldRank);
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    const closedRank = TRIM_HIERARCHY.find((r) => r.id === "closed-narrative-decay")!.yieldRank;
    const boilerRank = TRIM_HIERARCHY.find((r) => r.id === "boilerplate-compress")!.yieldRank;
    const clampRank = TRIM_HIERARCHY.find((r) => r.id === "hard-clamp")!.yieldRank;
    for (const row of experimental) {
      // After the measured first-to-yield resident, before every ablation-backed row.
      expect(row.row.yieldRank).toBeGreaterThan(closedRank);
      expect(row.row.yieldRank).toBeLessThan(boilerRank);
      expect(row.row.yieldRank).toBeLessThan(clampRank);
    }
    // Verdict cores, pin directives and headers stay last: the clamp is the final row.
    expect(slots[slots.length - 1]!.row.id).toBe("hard-clamp");
  });

  it("activates a lane row only for its own flag, in place", () => {
    const withIntent = resolveTrimHierarchy({ intent: true }).map((r) => r.id);
    expect(withIntent).toContain("trim-intent");
    expect(withIntent).not.toContain("trim-lexicon");
    expect(withIntent.indexOf("trim-intent")).toBe(withIntent.indexOf("closed-narrative-tighten") + 1);
    expect(withIntent.indexOf("trim-intent")).toBeLessThan(withIntent.indexOf("boilerplate-compress"));
  });
});

describe("WS-C0 section plumbing", () => {
  const lanesManifest = (): CheckpointManifest => ({
    ...simpleManifest(),
    categorySections: {
      intent: ["Current intent: land the migration lane", "Superseded: the earlier rollout plan"],
      deadEnd: ["Retried the incremental build three times before dropping the cache"],
      openLoops: ["Awaiting the review answer on lane 2"],
      envFacts: ["The lane runs on a pinned toolchain revision"],
      lexicon: ["`lane` means one migration worktree"],
    },
  });

  it("renders and parses nothing for a lane whose flag is off", () => {
    const out = serializeCheckpoint(lanesManifest(), 6_000);
    for (const spec of CATEGORY_SECTIONS) {
      expect(out.renderedText).not.toContain(spec.heading);
    }
    expect(out.manifest.categorySections).toBeUndefined();
    const parsed = parseCheckpoint(out.renderedText, { manifest: out.manifestArtifact });
    expect(parsed.manifest.categorySections).toBeUndefined();
  });

  it("round-trips an enabled lane losslessly", () => {
    const out = serializeCheckpoint(lanesManifest(), 6_000, {
      categorySections: { intent: true, openLoops: true },
    });
    expect(out.renderedText).toContain("## Session Intent Frame");
    expect(out.renderedText).toContain("## Interaction Open Loops");
    expect(out.renderedText).not.toContain("## Dead-End Knowledge");
    expect(out.renderedText).not.toContain("## Session Lexicon");
    // The disabled lanes are not carried into the serialized manifest either.
    expect(out.manifest.categorySections).toEqual({
      intent: lanesManifest().categorySections!.intent,
      openLoops: lanesManifest().categorySections!.openLoops,
    });

    const parsed = parseCheckpoint(out.renderedText, {
      manifest: out.manifestArtifact,
      categorySections: { intent: true, openLoops: true },
    });
    expect(parsed.manifest.categorySections).toEqual({
      intent: lanesManifest().categorySections!.intent,
      openLoops: lanesManifest().categorySections!.openLoops,
    });
  });

  it("keeps a foreign lane heading inert when the flag is off", () => {
    const base = serializeCheckpoint(simpleManifest(), 6_000);
    const foreign = base.renderedText.replace(
      "</compacted-summary>",
      ["## Session Intent Frame", "- a line a foreign checkpoint happened to write", "</compacted-summary>"].join("\n"),
    );
    expect(
      parseCheckpoint(foreign, { manifest: base.manifestArtifact }).manifest.categorySections,
    ).toBeUndefined();
    expect(
      parseCheckpoint(foreign, {
        manifest: base.manifestArtifact,
        categorySections: { intent: true },
      }).manifest.categorySections,
    ).toEqual({ intent: ["a line a foreign checkpoint happened to write"] });
  });

  it("reports every lane off by default and resolves the specs by id", () => {
    expect(enabledCategorySections(undefined)).toEqual([]);
    expect(enabledCategorySections({})).toEqual([]);
    expect(isCategorySectionEnabled(undefined, "intent")).toBe(false);
    expect(isCategorySectionEnabled({ lexicon: true }, "lexicon")).toBe(true);
    expect(categorySectionSpec("env-facts").heading).toBe("## Environment & Config Facts");
  });
});

describe("WS-C0 measurement and ceiling enforcement", () => {
  it("attaches a per-category spend measurement only when asked", () => {
    const without = serializeCheckpoint(denseManifest(), 6_000);
    expect(without.categorySpend).toBeUndefined();

    const measured = serializeCheckpoint(denseManifest(), 6_000, {
      measureCategorySpend: true,
    });
    const spend = measured.categorySpend!;
    expect(spend.total).toBe(measured.tokenCount);
    expect(spend.byCategory.verdicts).toBeGreaterThan(0);
    expect(spend.byCategory["verdicts-boilerplate"]).toBeGreaterThan(0);
    expect(spend.byCategory.episodes).toBeGreaterThan(0);
    expect(spend.byCategory.handles).toBeGreaterThan(0);
    expect(spend.byCategory.pins).toBeGreaterThan(0);
    // The experiment lanes spend nothing while they are off.
    expect(spend.byCategory.intent).toBe(0);
    expect(spend.byCategory.lexicon).toBe(0);
    expect(spend.structural).toBeGreaterThanOrEqual(0);
    // Measurement never changes the output.
    expect(measured.renderedText).toBe(without.renderedText);
  });

  it("leaves output untouched when ceiling enforcement is off", () => {
    const baseline = serializeCheckpoint(denseManifest(), 6_000);
    const enforcing = serializeCheckpoint(denseManifest(), 6_000, {
      enforceCategoryCeilings: false,
      categoryBudget: { verdicts: 100 },
    });
    expect(enforcing.renderedText).toBe(baseline.renderedText);
  });

  it("trims an over-ceiling lane to its ceiling when enforcement is on", () => {
    const manifest: CheckpointManifest = {
      ...simpleManifest(),
      categorySections: {
        intent: Array.from(
          { length: 12 },
          (_, i) =>
            `Intent line ${i + 1}: the session's current direction, the lane it supersedes, and the condition under which the earlier direction stops applying — stated once, never restated as narrative`,
        ),
      },
    };
    const flags = { intent: true } as const;
    const unenforced = serializeCheckpoint(manifest, 6_000, { categorySections: flags });
    const enforced = serializeCheckpoint(manifest, 6_000, {
      categorySections: flags,
      enforceCategoryCeilings: true,
    });
    const spend = enforced.categorySpend!;
    expect(spend.byCategory.intent).toBeLessThanOrEqual(categoryCeiling(resolveCategoryBudget(), "intent"));
    expect(enforced.renderedText.length).toBeLessThan(unenforced.renderedText.length);
    expect(enforced.renderedText).toContain("## Session Intent Frame");
  });
});

describe("WS-C0 JEV category-predicate registration", () => {
  beforeEach(() => {
    resetCategoryPredicates();
  });
  afterEach(() => {
    resetCategoryPredicates();
  });

  const intentPredicate = {
    id: "intent_frame",
    category: "intent" as const,
    questionIdPrefix: "s1b_cat_intent",
    instruction: "In card {cardId}, does the owner restate or redirect the session's current intent?",
    criteria: {
      true: "Restates or redirects what the session is currently for.",
      false: "Ordinary execution with no direction statement.",
    },
    heuristicProbability: () => 0.4,
  };

  it("ships an empty registry, so no registration exists to leak", () => {
    expect(listCategoryPredicates()).toEqual([]);
    expect(enabledCategoryPredicates({ intent: true })).toEqual([]);
  });

  it("registers additively and refuses to shadow a resident question", () => {
    registerCategoryPredicate(intentPredicate);
    expect(listCategoryPredicates().map((d) => d.id)).toEqual(["intent_frame"]);
    expect(enabledCategoryPredicates()).toEqual([]);
    expect(enabledCategoryPredicates({ intent: true }).map((d) => d.id)).toEqual(["intent_frame"]);

    expect(() => registerCategoryPredicate(intentPredicate)).toThrow(RangeError);
    for (const reserved of RESERVED_QUESTION_ID_PREFIXES) {
      expect(() =>
        registerCategoryPredicate({ ...intentPredicate, id: `x_${reserved}`, questionIdPrefix: reserved }),
      ).toThrow(RangeError);
    }
    expect(() =>
      registerCategoryPredicate({ ...intentPredicate, id: "bad", questionIdPrefix: "s1b_corr_extra" }),
    ).toThrow(RangeError);
    expect(() =>
      registerCategoryPredicate({
        ...intentPredicate,
        id: "unknown_lane",
        category: "nonsense" as never,
      }),
    ).toThrow(RangeError);
    expect(unregisterCategoryPredicate("intent_frame")).toBe(true);
    expect(listCategoryPredicates()).toEqual([]);
  });

  it("asks the resident five questions per card while a registered predicate is unflagged", async () => {
    registerCategoryPredicate(intentPredicate);
    const recorded: RecordedJevRequest[] = [];
    const scanner = new JevScanner({
      judgeBackend: recordingBackend(recorded, estimateTextTokens),
      maxPinTokens: 300,
      maxTotalPinTokens: 2_000,
    });
    const scan = await scanner.scanCards(makeJevCards(), JEV_ONTOLOGY);
    expect(recorded).toEqual(golden.jev["requests"]);
    for (const cls of scan.stage1B.values()) {
      expect(cls.categoryPredicates).toBeUndefined();
    }
  });

  it("adds exactly one question per card and one classification key when flagged on", async () => {
    registerCategoryPredicate(intentPredicate);
    const enabled = enabledCategoryPredicates({ intent: true });
    expect(enabled.map((d) => d.id)).toContain("intent_frame");
    const recorded: RecordedJevRequest[] = [];
    const scanner = new JevScanner({
      judgeBackend: recordingBackend(recorded, estimateTextTokens),
      maxPinTokens: 300,
      maxTotalPinTokens: 2_000,
      categorySections: { intent: true },
    });
    const cards = makeJevCards();
    const scan = await scanner.scanCards(cards, JEV_ONTOLOGY);

    const stage1B = recorded[recorded.length - 1]!;
    const cardCount = stage1B.questionIds.filter((id) => id.startsWith("s1b_ep__")).length;
    // Every enabled predicate asks exactly one question per card — no more, no fewer.
    const categoryQuestions = stage1B.questionIds.filter((id) =>
      enabled.some((def) => id.startsWith(`${def.questionIdPrefix}__`)),
    );
    expect(categoryQuestions).toHaveLength(cardCount * enabled.length);
    expect(
      stage1B.questionIds.filter((id) => id.startsWith("s1b_cat_intent__")),
    ).toHaveLength(cardCount);
    for (const cls of scan.stage1B.values()) {
      expect(cls.categoryPredicates?.["intent_frame"]).toBe(0.73);
      // The resident predicates are untouched by the addition.
      expect(cls.predicates.userCorrectionOrPushback).toBe(0.73);
    }
    expect(scan.stats.usedFallback).toBe(false);
  });

  it("answers a degraded window deterministically without inventing evidence", async () => {
    registerCategoryPredicate({
      ...intentPredicate,
      id: "open_loop_signal",
      category: "open-loops",
      questionIdPrefix: "s1b_cat_loops",
    });
    const enabled = enabledCategoryPredicates({ openLoops: true });
    expect(enabled.map((d) => d.id)).toContain("open_loop_signal");
    const scanner = new JevScanner({
      // No judgeBackend at all: the deterministic fallback path.
      categorySections: { openLoops: true },
    });
    const scan = await scanner.scanCards(makeJevCards(3), JEV_ONTOLOGY);
    expect(scan.stats.usedFallback).toBe(true);
    for (const cls of scan.stage1B.values()) {
      expect(cls.categoryPredicates?.["open_loop_signal"]).toBe(0.4);
      // Every enabled predicate answers from its own heuristic; one without one answers 0.
      for (const def of enabled) {
        expect(cls.categoryPredicates?.[def.id]).toBe(def.heuristicProbability?.(makeJevCards(1)[0]!) ?? 0);
      }
    }
  });
});
