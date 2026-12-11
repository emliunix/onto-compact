# projection — verification

| Property | Check (pytest node id) | Limit | Mutation specimen |
|---|---|---|---|
| P-projection-01 | `tests/test_projection_gates.py::test_step_card_projection_gates` | delegates to `tests/projection/step-card-projection.test.ts`; verifies DSH v4 projection counts, reasoning stripping, token pricing, and surface alignment | include raw reasoning blocks in projected `StepCard` text or stop scanning at `endSeq` on inverted spans |
| P-projection-02 | `tests/test_projection_gates.py::test_step_card_projection_gates` | delegates to `tests/projection/step-card-projection.test.ts`; covers rule-bearing and rule-less tool/assistant previews | extract constraint hints from the bounded preview instead of the full payload |
| P-projection-03 | `tests/test_projection_gates.py::test_instinct_evidence_lint_gates` | delegates to `tests/projection/instinct-evidence-lint.test.ts`; notice-cited anchor re-anchors onto error output, candidateless notice stays residual, out-of-span anchor stays unmutated | fabricate a re-anchor seq or mutate an out-of-span anchor |
| P-projection-04 | `tests/test_projection_gates.py::test_instinct_evidence_lint_gates` | delegates to `tests/projection/instinct-evidence-lint.test.ts`; supported clause kept, unsupported clause dropped with no empty `(Why:)`, placeholder dropped, out-of-span clause kept | allow placeholder causal text to survive serialization |
| P-projection-05 | `tests/test_projection_gates.py::test_user_scope_provenance_gates` | delegates to `tests/projection/user-scope-provenance.test.ts`; genuine user/inbox excerpts and verified prior user IDs retain `scope: "user"`, while assistant/tool/banner/missing anchors downgrade to `"session"` | let an assistant-anchored instinct retain `scope: "user"` |
