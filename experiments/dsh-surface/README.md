# DSH surface/tail conformance

Executable checks for a newest operational-tail selector against the local
DeepSeek Harness installation. The kit is read-only toward DSH and toward
`worklog/evidence/ac193334/session.v4.jsonl.zstd`.

## Runtime

- Plugin and evaluation target runtime: DSH `0.3.0-rc.1`
  (`design/21-dsh-0.3-compatibility.md`). This kit does not load that
  runtime. Its executable checks still pin the local install below.
- Local DSH: `0.2.2-rc.5`, resolved from the installed `@deepseek-ai/dsh`
  package. Built ESM supplies the estimator, surface fold, compaction
  checkpoint predicate, and tool-pairing predicates.
- Bun `1.4.5` loads shipped TypeScript for `scanLog`, `eventLines`, prefix
  binding, ACP stop-reason mapping, and checkpoint framing. Node is not used:
  it refuses to strip those `node_modules` TypeScript sources.
- A missing version or export fails the process. The kit never substitutes
  another token estimator.
- Desktop `0.2.3-alpha.2` is recorded as `NOT_TESTED`. That record is the
  old desktop build, not the `0.3.0-rc.1` target. Its known source
  differences are system-message estimation, `SessionSurface.systemNodes`, and
  the protected-initial-system guard.

## Run

```sh
bun experiments/dsh-surface/conformance.mjs
```

The runner rewrites gitignored receipts on every invocation:

- `worklog/evidence/dsh-surface/conformance-results.json`
- `worklog/evidence/dsh-surface/conformance-report.md`

No network call, provider request, DSH install change, or repository source
change is part of the run. A nonzero exit means a local assertion failed; the
receipts are still written.

## Selector

`selector.mjs` folds the complete log with DSH `foldSurface`, pins the initial
`system/message` and the newest `isCompactCheckpointSource` node outside the
budget, and groups later current-surface nodes into closed `(turn, step)`
units. Nested `tool/ptc-dispatch-start` / `tool/ptc-dispatch` records stay
inside their step. Prices are `estimateMessage(deriveEventMessage(...))`.
The longest newest contiguous suffix at or below the budget wins. An oversized
newest complete unit returns `OVERSIZED_NEWEST_STEP` and an empty tail.

## Result semantics

- `PASS` / `FAIL` apply only to local `0.2.2-rc.5` fixtures and the read-only
  ac193334 replay.
- `NOT_TESTED` covers the recorded desktop `0.2.3-alpha.2` build (not a
  `0.3.0-rc.1` run), live Cordis integration, live
  ACP notification silence, route-priced images, and provider cache behavior.
- The ac193334 section reports actual selected tail tokens. Those numbers are
  measurements, not a claim that the same cut is valid on another DSH version.
