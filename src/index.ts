export * from "./types.js";
export * from "./tokens.js";
export * from "./env.js";
export * from "./projector.js";
export * from "./jev-scanner.js";
export * from "./checkpoint.js";
export * from "./diagnostics.js";
export * from "./llm-client.js";
export * from "./orchestrator.js";
export * from "./replay.js";
// The module contract's public-surface table already lists these modules' exports (budget table,
// trim hierarchy, category predicates/signals/detection/ontology/authoring, scope lint); the
// live-side plugin package (`packages/dsh-plugin`) imports the engine through this index and
// needs the `CategorySectionFlags` type `CacheLifecyclePolicy.categorySections` references. Type
// and value identity only — no behavior lives here.
export * from "./category-budget.js";
export * from "./trim-hierarchy.js";
export * from "./category-predicates.js";
export * from "./category-signals.js";
export * from "./category-detection.js";
export * from "./category-ontology.js";
export * from "./category-authoring.js";
export * from "./scope-lint.js";
