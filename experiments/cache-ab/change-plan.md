# Cache A/B offline harness — change plan

## Facts

- The only permitted write scopes are `experiments/cache-ab/**` and gitignored
  `worklog/evidence/cache-ab/**`.
- `worklog/evidence/ac193334/session.v4.jsonl.zstd` is a private, gitignored DSH v4
  recording. Its SHA-256 is `c77e5130130d3111b6d67263bada67414451aa7b2d98838d355c46d2d5ac02c8`.
  Tracked files must reference it only by path, digest, sequence numbers, and synthetic
  mutation labels.
- The pre-compaction full live surface is reconstructed through seq 4547 without applying
  tool-result prunes. The native shadowed interior is seq 9..3209. The latest recorded
  request header selects `zcode/GLM-5.4` and high reasoning.
- The existing L2 runner shows the provider usage fields to normalize, but this experiment
  needs exact-byte A/B requests, one-factor transformations, strict serial execution, and
  no automatic retry. The current task forbids every live call, including a preflight.
- Python 3.11+ standard library plus the installed `zstd` CLI are sufficient; no new
  dependency or root configuration change is needed.

## Design

1. Add a versioned, sanitized JSON manifest pinning the fixture path/SHA/bytes, projection
   bounds, route, cost limits, synthetic probe/mutation markers, and the live not-before
   instant `2026-12-01T22:28:42Z` (2026-12-02 06:28:42 UTC+8).
2. Add a standard-library Python runner with two explicit commands:
   - `plan`: offline only; reconstruct requests, emit counts and SHA-256 digests, and mark
     every live ratio and mechanism verdict `NOT_MEASURED`.
   - `run --live`: require the manifest not-before gate, use the local OpenAI-compatible
     endpoint, and execute each selected variant serially as one warm-up followed by at
     most two measured repetitions. No preflight, retry, TTL sleep, or implicit route.
3. Reconstruct DSH surface events while preserving unpruned originals, convert messages
   deterministically to the OpenAI-compatible shape, and append a generic synthetic probe.
   Build seven default variants: warm/warm control, high-to-low reasoning, tool declaration,
   system prompt, one earlier tool result removal, shadowed-interior-only prefix, and
   trailing suffix append. An eighth route variant exists only when an explicit alternate
   model is supplied.
4. Serialize canonical JSON once to UTF-8 bytes. Hash those exact HTTP request bytes for
   `requestSha256`; hash a canonical route/config/system/tools/full-prefix projection for
   `prefixSha256`. The suffix variant changes only the request/suffix, never the original
   prefix. Record per-variant section diffs in tests.
5. Normalize OpenAI cache read/write fields and input/output/total tokens. Warm-up usage is
   stored separately and excluded from measured ratios. Missing cache fields yield
   unavailable/`NOT_MEASURED`; all-zero telemetry across the run is inconclusive rather
   than evidence of a cache miss.
6. Enforce at most 8 variants, 2 measured repetitions, 24 total requests, concurrency 1,
   bounded output tokens, and no retries. Parse HTTP 429 `insufficient_quota` and `resetAt`,
   persist a sanitized deferred result, and stop before any further request.
7. Add deterministic `unittest` coverage using synthetic DSH events and mocked HTTP only.
   Tests cover byte/digest identity, every one-factor section boundary, warm-up/probe
   ordering, telemetry capability gating, cost/time gates, optional route behavior, and
   immediate quota abort.
8. Generate gitignored offline results and `cache-ab-offline-report.md` with test output,
   variant/digest table, all live values `NOT_MEASURED`, and the exact deferred four-variant
   GLM command (control plus the three highest-value config mutations to limit cold spend).

## Why it works

- Dynamic fixture projection keeps realistic private content out of tracked source while
  making every request reproducible from a versioned hash.
- One canonical byte serialization is shared by hashing and transport, so digest equality
  really proves request-byte equality.
- Explicit prefix/suffix boundaries and synthetic fixtures make unintended mutations
  testable without relying on live responses.
- A synchronous injectable transport makes ordering, concurrency, quota fail-stop, and
  telemetry behavior deterministic under test; production live execution remains opt-in.

## Files

- Add `experiments/cache-ab/change-plan.md` (this plan).
- Add `experiments/cache-ab/manifest.json`.
- Add `experiments/cache-ab/cache_ab.py`.
- Add `experiments/cache-ab/test_cache_ab.py`.
- Add `experiments/cache-ab/README.md`.
- Generate `worklog/evidence/cache-ab/cache-ab-results.json` (offline plan; gitignored).
- Add `worklog/evidence/cache-ab/cache-ab-offline-report.md` (gitignored evidence).
