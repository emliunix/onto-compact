# categories — model

> Concepts and invariants owned by `src/categories/`.

## Data-driven budget table and flags-off neutrality

The ten-category budget table (`verdicts`, `verdicts-boilerplate`, `episodes`, `handles`, `pins`, plus five opt-in experimental lanes: `intent`, `dead-end`, `open-loops`, `env-facts`, `lexicon`) is pure parameter data with ceilings, evidence grades (`ablation-backed | density-inferred | provisional`), residency flags, and yield ranks. Every experimental lane defaults off; with flags at default, serialization, parsing, JEV predicate wiring, and receipts are byte-identical to the resident baseline.

## Additive predicate registry

`registerCategoryPredicate` attaches one Stage 1B question and one `categoryPredicates` output key per experimental lane without modifying resident predicates. A registered predicate is inert until its lane flag is enabled, and duplicate IDs or reserved resident prefixes fail immediately.

## Five out-of-band ontologies and evidence-or-nothing authoring

Structured ontology state rides `CheckpointManifest.categoryOntology` out-of-band while rendered prose sits in `CheckpointManifest.categorySections` inside each lane's ceiling:

- **Intent frame:** tracks `current` plus superseded `lineage` with `supersededBy` edges; stale restatements never displace newer intent; renders atop the checkpoint.
- **Dead-end scars:** admit on a single occurrence (no recurrence gate) when `whyDead` is evidenced; support three flag-selectable forms (`scar-section`, `instinct-lane`, `relaxed-recurrence`) over identical harvested tuples with both tuple and promoted-instinct token costs recorded.
- **Interaction open loops:** follow `awaiting → blocked → answered | expired`; resolutions require a later seq than open; resolved loops leave the budget.
- **Environment & config facts:** require a `verificationHandle`; only conflict-bearing facts enter the checkpoint budget.
- **Session lexicon:** requires a `referent`; terms whose referent is already carried by a checkpoint handle (`handleRiding: true`) take no budget.

Authoring runs on a verification-only prompt that never mentions audit/ablation/rubric/verdict vocabulary; every candidate missing a load-bearing field or in-span seq drops with its reason recorded.
