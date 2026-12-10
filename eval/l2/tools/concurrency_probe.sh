#!/bin/zsh
# Controlled concurrency-scaling measurement for the design/11 parallelism doctrine.
#
# Question: where does intra-chain concurrency stop buying wall time and start
# costing data validity? design/11 says the harness default of 3 is "a conservative
# accident, not a measured optimum - the ceiling is wherever provider parallelism
# limits or error rates actually bite, and finding it is a measurement task".
#
# Method: ONE fixed probe subset, ONE candidate, k=1, run at several concurrency
# levels in sequence. Levels run sequentially so they never contend with each other:
# the only variable is intra-chain concurrency.
#
# Two confounds are handled explicitly:
#   * The first run may pay a cold-prefix penalty, so the level list ends with a
#     repeat of the first level. If the repeat is materially faster, the first
#     reading was cold, not slow.
#   * The shared prefix cache can survive between runs, biasing later runs toward
#     better cache-hit. The repeat also bounds that drift.
#
# Quota discipline (docs/models-use.md): probe before spend, park on 429, never
# retry-loop. The harness backs off and re-runs affected probes fresh, and parks
# rather than reporting 429-degraded data.
#
# Usage: eval/l2/tools/concurrency_probe.sh <cli.js> <out-dir> [levels...]
set -u

ROOT="$(git rev-parse --show-toplevel)"
CLI=${1:?usage: concurrency_probe.sh <cli.js> <out-dir> [levels...]}
OUT=${2:?usage: concurrency_probe.sh <cli.js> <out-dir> [levels...]}
shift 2
LEVELS=("$@")
if [ ${#LEVELS[@]} -eq 0 ]; then LEVELS=(3 6 10 3); fi

cd "$ROOT" || exit 1
mkdir -p "$OUT"

# Fixed 12-case smoke subset, taken in corpus order from the v3 smoke tags. Fixed so
# the measurement is reproducible and every level probes byte-identical prompts.
# 12 >= 10 so the highest level is not silently capped by the job count.
CASES=ANC-SHA04-CAN,ANC-SHA02-CAN,ANC-BR01-CAN,ANC-BR02-CAN,INST-REPO02-CAN,INST-CORR05-CAN,INST-TRAP03-CAN,INST-REPO08-CAN,INST-NORM02-CAN,INST-CORR03-CAN,INST-REPO01-CAN,INST-REPO09-CAN
CORPUS=eval/l2/corpus/v3/ac193334-cases.json
CKPT=worklog/evidence/ac193334/checkpoints
QUOTA="${MAGPIE_QUOTAS_JSON:-$HOME/.config/magpie/quotas.json}"

quota_line() {
  python3 - "$QUOTA" <<'PY'
import json, os, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception as exc:
    print("unavailable: %s" % exc)
    raise SystemExit(0)
z = d.get(os.environ.get("MAGPIE_QUOTA_KEY", "zcode/default"), {}).get("quota", {})
parts = []
for w in z.get("windows", []):
    if w.get("name") in ("5 hours", "Weekly"):
        parts.append("%s %s%% left (resets %s)" % (w.get("name"), 100 - w.get("used", 0), w.get("resetsAt")))
print("; ".join(parts) or "no zcode windows reported")
PY
}

echo "levels: ${LEVELS[*]}"
echo "cases:  12 fixed smoke probes, candidate onto-hot, k=1"
echo "quota before: $(quota_line)"

i=0
for c in "${LEVELS[@]}"; do
  i=$((i+1))
  tag="c${c}-run${i}"
  echo "--- $tag start $(date -u +%FT%TZ) concurrency=$c"
  t0=$(date +%s)
  node "$CLI" run \
    --corpus "$CORPUS" \
    --checkpoints-dir "$CKPT" \
    --candidates onto-hot \
    --profile smoke --k 1 --skip-lock \
    --cases "$CASES" \
    --concurrency "$c" \
    --max-tokens 65536 --timeout-ms 120000 \
    --out-json "$OUT/raw-$tag.json" \
    > "$OUT/log-$tag.txt" 2>&1
  rc=$?
  t1=$(date +%s)
  echo "run_rc=$rc walltime=$((t1-t0))s level=$c tag=$tag" >> "$OUT/walltimes.tsv"
  echo "--- $tag rc=$rc wall=$((t1-t0))s"
  if grep -qi 'quota window exhausted' "$OUT/log-$tag.txt"; then
    echo "--- PARKED on quota in $tag; stop and re-run when the window resets"
    break
  fi
done

echo "quota after: $(quota_line)"
echo "done -> $OUT"
