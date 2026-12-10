# Cache A/B plan review addendum

The independent review found the scope compliant and requested sharper boundaries and guard
tests. The implementation will retain an opt-in live transport because the requested deferred
command must be executable after the reset; **this task will never invoke it**. `plan` and all
tests remain offline.

Clarifications applied during implementation:

- Control warm-up and both measured probes use the same serialized body bytes.
- The baseline retains every unpruned surface node through seq 4547. The interior arm retains
  only seq 9..3209. Both use identical route/config/tools/system and the same synthetic probe.
- The prune arm removes exactly one deterministic earlier `tool/result` message. DSH records
  assistant tool calls as flattened content rather than OpenAI `tool_calls`, so there is no
  separate OpenAI tool-call message to remove; the transformation still touches only `messages`.
- The suffix arm appends one generic user message after the unchanged baseline probe.
- `requestSha256` hashes the exact UTF-8 HTTP body, excluding all headers. Canonical JSON is
  UTF-8, sorted keys, no insignificant whitespace, and non-ASCII preserved. `prefixSha256`
  hashes the same canonical encoding of provider/model/reasoning/temperature/system/tools and
  only the original fixture prefix messages (never either synthetic suffix).
- Add a known-answer SHA vector in addition to self-consistency tests.
- Explicitly test 9-variant, 3-repetition, >24-request, output-token, implicit-route, and
  concurrency/retry guards. Default order is `control`, `reasoning_change`, `tools_change`,
  `system_change`, `earlier_tool_result_prune`, `interior_cut`, `suffix_append`; route is last
  and only with an explicit different model. The deferred command selects the first four.
- Telemetry distinguishes missing, malformed, mixed, zero, and usable values. Ratios aggregate
  eligible measured probes only. Warm-up-only telemetry never creates a measured ratio.
- Quota tests cover warm-up and measured-phase aborts, non-quota 429, malformed bodies, and
  missing/malformed `resetAt`; no HTTP error is retried.
