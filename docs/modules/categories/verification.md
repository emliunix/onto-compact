# categories — verification

| Property | Check (pytest node id) | Limit | Mutation specimen |
|---|---|---|---|
| P-categories-01 | `tests/test_categories_gates.py::test_flags_off_neutrality_gates` | delegates to `tests/categories/flags-off-neutrality.test.ts`; verifies ten-row defaults, overrides, rescaling, refusal on invalid input, and measurement opt-in | hardcode a category ceiling or allow negative overrides without throwing |
| P-categories-02 | `tests/test_categories_gates.py::test_flags_off_neutrality_gates` | delegates to `tests/categories/flags-off-neutrality.test.ts`; compares serialize, parse, and JEV wire byte-for-byte against `tests/data/ws-c0-neutrality-golden.json` | emit a lane heading or `categoryPredicates` key while flags are off |
| P-categories-03 | `tests/test_categories_gates.py::test_flags_off_neutrality_gates` | delegates to `tests/categories/flags-off-neutrality.test.ts`; verifies additive registry, reserved-prefix rejection, flag gating, and heuristic fallback | send a category question on the wire without its lane flag enabled |
| P-categories-04 | `tests/test_categories_gates.py::test_category_lanes_gates` | delegates to `tests/categories/category-lanes.test.ts`; verifies drop diagnostics, all five ontology lifecycles, three dead-end forms, and static prompt vocabulary scan | admit a scar without `whyDead`, retain a resolved loop in budget, or embed banned audit vocabulary in a prompt |
