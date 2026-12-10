# Cache A/B harness

Offline-first, one-factor comparison of Hot prefix cache sensitivity. `plan` never
contacts a model. `run --live` is an explicit later command and is not part of the
offline evidence in this directory.

The private DSH recording stays at `worklog/evidence/ac193334/session.v4.jsonl.zstd`.
Tracked files name its path, byte count, and SHA-256 only. Generated plans and reports
stay under gitignored `worklog/evidence/cache-ab/`.

## Commands

Reconstruct digests without sending anything:

```bash
python3 experiments/cache-ab/cache_ab.py plan \
  --model cursor/grok-4.7@256k \
  --variants control,reasoning_change,tools_change,system_change,earlier_tool_result_prune,interior_cut,suffix_append \
  --repetitions 2 \
  --output worklog/evidence/cache-ab/cache-ab-results.json
```

Run the deterministic mock suite:

```bash
python3 -m unittest discover -s experiments/cache-ab -q
```

`--model` replaces the recorded model uniformly before variants are derived. It is not
the `route_change` factor. `route_change` additionally requires `--route-model` naming
a different explicit, non-`auto/` model. The schedule allows at most 8 variants, one
warm-up plus two measured probes, 24 requests, concurrency 1, and zero retries.
HTTP 429 `insufficient_quota` persists `resetAt` and stops the run.

Canonical JSON is UTF-8, sorted keys, tight separators, and preserves non-ASCII text.
`requestSha256` hashes the exact HTTP body. `prefixSha256` hashes provider, model,
reasoning, temperature, system, tools, and the original fixture prefix only.
