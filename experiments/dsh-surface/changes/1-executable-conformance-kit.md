# Change 1 — Executable DSH Surface/Tail Conformance Kit

## Facts

- Ownership is limited to `experiments/dsh-surface/**` and gitignored
  `worklog/evidence/dsh-surface/**`. No existing files were left by failed session
  `22aa0a0b-152f-4ace-8295-e4057ccc4eff`.
- Local DSH is `0.2.2-rc.5`; the recorded desktop session is `0.2.3-alpha.2`.
- The failed approach tried to load shipped TypeScript under `node_modules` with Node
  type stripping. Bun `1.4.5` is installed and successfully imports DSH's shipped TS
  internals. DSH also ships built ESM for the public estimator, surface, and compaction
  exports. The kit will run under Bun and will not alter either installation.
- `estimateMessage` is DSH's fixed heuristic: four characters/token plus per-block and
  role overhead. System messages have a distinct calculation.
- `foldSurface` is authoritative and positional. A replacement can have a durable seq
  that is not monotonic in surface order. `deriveEventMessage` performs per-node message
  projection.
- DSH tool pairing counts assistant `tool-call` blocks against `tool/result` nodes and
  exposes balanced-before/after predicates. Step/PTC events are log-only, so the tail
  selector must additionally group whole `(turn, step)` ranges rather than treating tool
  pairing alone as a complete operational-step contract.
- The O(1) token surface projection consumes `compaction/summary` or `compaction/prune`
  as a shadow-price claim only when it is immediately adjacent to the matching surface
  replacement. Unclaimed historical replacements fold neutrally and can drift.
- A compaction checkpoint is a `user/message` whose source satisfies
  `isCompactCheckpointSource`. Strict shrink compares framed checkpoint tokens against
  the selected span's route-priced tokens; this zero-route fixture uses fixed-heuristic
  prices for both, as DSH does for text-only checkpoints.
- `bindThinkingToPrefix` removes signed Anthropic thinking when the preceding request
  prefix digest changes or is absent. No provider call is needed to test that behavior.
- Local versus desktop source hashes are identical for tool pairing, prefix binding, and
  JSONL format. They differ for token estimation, surface, and compaction region:
  - Desktop `0.2.3-alpha.2` trims/joins nonempty system blocks when estimating system
    messages; local `0.2.2-rc.5` counts the original blocks. Other message estimation is
    textually unchanged.
  - Desktop adds `SessionSurface.systemNodes`.
  - Desktop adds an explicit protected-initial-system guard in `validateSurfaceRegion`
    and changes compaction ID branding imports.
- Desktop inspection was read-only over SSH. No live model was called.
- `worklog/evidence/ac193334/session.v4.jsonl.zstd` is a 4,946-line v4 JSONL stream
  (including header), SHA-256
  `c77e5130130d3111b6d67263bada67414451aa7b2d98838d355c46d2d5ac02c8`.
  It must remain byte-identical.

## Design

1. **Runtime and loader**
   - Use dependency-free `.mjs` modules executed by Bun.
   - Import DSH public built ESM for estimator/surface/compaction behavior and DSH shipped
     TS source only for internal-but-exported `SessionLogScanner`/`scanLog`, token fold,
     ACP codec, and prefix-binding functions. Resolve all modules below the explicit DSH
     root; fail loudly if expected versions/exports are absent.
   - Decompress zstd with the installed `zstd` CLI through a read-only subprocess. Parse
     and re-encode with DSH's own `scanLog`/`eventLines`; do not claim DSH compression
     parity.

2. **Reference newest-tail selector**
   - Fold the complete durable log through DSH, pin the initial system node and newest
     retained compaction checkpoint outside the tail budget, and consider only later
     current-surface nodes.
   - Build chronological operational units from closed `(turn, step)` ranges, including
     their surface nodes and nested PTC event boundaries. Standalone surface nodes are
     units, but tool-call/result linkage is never split. Reject noncontiguous or open
     newest steps rather than silently dropping them.
   - Price each unit by summing DSH `estimateMessage(deriveEventMessage(...))` over its
     current surface nodes. Walk newest-to-oldest and choose the longest contiguous suffix
     whose total is `<= budget`.
   - If the newest complete unit alone exceeds budget, return a deterministic
     `OVERSIZED_NEWEST_STEP` result with an empty selected tail and exact token/overflow
     measurements. Never split it, exceed budget, skip it to retain older context, or
     mutate the log.
   - Validate final cut balance with DSH's own before/after predicates and return measured
     prefix, tail, step, PTC, and replacement metadata.

3. **Executable conformance fixtures**
   - Normal idle 10,000 and active 28,000 selection; exact and one-token-over boundaries;
     straddling native tool pair; nested PTC step boundaries; prior checkpoint plus tail;
     one oversized newest step; chronological order and untouched-input checks.
   - Unmarked `compaction/summary` immediately adjacent to one
     `compactCheckpointSource` replacement, strict shrink, DSH shadow-price parity,
     JSONL loader round-trip, and exactly one summary/replacement with no tool-result
     rewrite or duplicate event.
   - Pure prefix-binding checks: unchanged digest retains signed thinking; changed or
     missing digest strips it without a provider call.
   - Pure abort/wake state-machine checks: wake requests abort, late commit is rejected,
     handoff occurs once, and no replacement is emitted after abort. Pure ACP codec
     mapping may be checked, but live ACP notification silence remains `NOT_TESTED`.

4. **Read-only replay and receipts**
   - Load `ac193334`, fold its full current surface, and select tails for 10,000/28,000
     using local DSH `0.2.2-rc.5`. Report actual selected tail tokens, selected seqs and
     steps, prefix/checkpoint tokens, oversized/incomplete outcomes, and source hash.
   - Emit `conformance-results.json` and `conformance-report.md` on every runner invocation.
     Record local PASS/FAIL per test and desktop `0.2.3-alpha.2` as `NOT_TESTED`, including
     the exact source differences above. Record live Cordis integration, live ACP silence,
     route-priced image measurement, and provider cache behavior as `NOT_TESTED`.
   - Include an exact future Cordis adapter checklist derived from the executable contract.

## Why it works

- Bun supports the shipped TS internals, avoiding Node's `node_modules` type-stripping
  refusal while retaining DSH's actual estimator and validators rather than a substitute.
- Folding the full log first preserves positional replacement semantics. Grouping closed
  steps before budgeting strengthens DSH's tool-pair-only boundary check to complete
  operational steps and nested PTC traces.
- A suffix-only greedy algorithm maximizes retained recent context without reordering.
  Fail-closed oversized handling makes the budget and atomic-step requirements mutually
  explicit instead of hiding an over-budget exception.
- Replaying the actual log through DSH's loader, surface fold, estimator, shadow-price
  fold, and pairing functions produces version-specific evidence rather than projected
  arithmetic or cross-version claims.

## Files

All paths are additions under the permitted roots; no existing source/config file changes.

- `experiments/dsh-surface/changes/1-executable-conformance-kit.md` — this plan.
- `experiments/dsh-surface/README.md` — runtime, invocation, scope, and result semantics.
- `experiments/dsh-surface/dsh-runtime.mjs` — DSH root/version resolution and imports.
- `experiments/dsh-surface/selector.mjs` — reference operational-unit newest-tail selector.
- `experiments/dsh-surface/fixtures.mjs` — event/message/compaction fixture builders.
- `experiments/dsh-surface/abort-state.mjs` — pure wake/abort handoff state machine.
- `experiments/dsh-surface/conformance.mjs` — executable tests and replay runner.
- `worklog/evidence/dsh-surface/conformance-results.json` — generated machine receipt.
- `worklog/evidence/dsh-surface/conformance-report.md` — generated human report and adapter checklist.
