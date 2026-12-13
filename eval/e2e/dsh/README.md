# E2E bench — DSH profiles `onto-bench` (headless) and `onto-bench-acp` (ACP)

Purpose: run the onto-compact compaction plugin live inside DeepSeek Harness (DSH) on
Terminal-Bench tasks hard enough that compaction fires — design/02's **L3 gate** (headless DSH,
`>= 2` incremental compactions), un-deferred by owner direction 2026-12-04. Two profile
directories, one shared policy (`cordis.patch.yml`, identical below the header comments):

| profile | bundles | use |
|---|---|---|
| `profile-onto-bench/` | `dsh-base` + `dsh-headless` | one-call conformance smoke; direct `dsh --profile onto-bench "<task>"` runs |
| `profile-onto-bench-acp/` | `dsh-base` + `dsh-acp-app` | **Harbor's generic ACP runner** launches this inside the task container (`dsh --profile onto-bench-acp`) |

Target runtime for this plugin and for new evaluation images is DSH **0.3.0-rc.1**
(`design/21-dsh-0.3-compatibility.md`). There is no dual-version path.

Compose-verified on DSH 0.2.2-rc.5 (Mac; rc=0, 101 rows each) and **0.2.3-alpha.2 (desktop; rc=0,
103 rows, ACP stdio server confirmed)**. Those two results are historical; they are not a
`0.3.0-rc.1` measurement. A patch row replaces the whole row config, so neither
profile may be merged into an existing profile. Harbor's ACP runner spawns the DSH child with
`cwd=workspace` inside the Podman task container, so DSH's tools act on the task filesystem.

## What the profile pins

| setting | value | why |
|---|---|---|
| consumer model | `magpie-lan` / `zcode/GLM-5.3-Flash` | owner ruling 2026-12-04; exact pair, never `auto/` |
| protocol | `anthropic-messages` via magpie | mirrors the owner's production route for this model |
| compaction trigger | **384,000 tokens** (`thresholdRatio: 0.384`, W = 1,000,000) | `floor(min(W·r, W − O − B))` = `min(384,000, 806,464)`; O = 128,000, B = 65,536 |
| retention | `retainRatio: 0.16` → newest ≈139.5k tokens verbatim | the pipeline's own retain setting |
| output caps | native `128,000` (no artificial 64k cap) | owner ruling 2026-12-09: TB 2.1 trials keep native model output limit |
| gateway | `MAGPIE_BASE_URL` (default `http://127.0.0.1:3425`) + `MAGPIE_GATEWAY_KEY` | evaluated at runtime via Cordis `!!js`; loopback callers are trusted (`200`), LAN callers require `MAGPIE_GATEWAY_KEY` (`401` without it) |

Quantities are **DSH tokenMeter units**, not tokenizer-exact counts. After each compaction the
context is summary (≤64k) + ≈149.5k tail, so a trial that generates ≥ ~600k tokens of context
compacts 2–3 times — the minimum for an L3 sample. Reaching 384k at Flash's pace takes roughly
14–58 minutes of agent time: the stock `agent.timeout_sec = 900` of a TB 2.1 task will usually record
**zero** compactions. The *plumbing* pilot (ruled 2026-12-04, owner-delegated) uses
`pilot-trigger-0.084.patch.yml` on top of `onto-bench-acp` (`--patch`): trigger 84k with retention
scaled to `retainRatio 0.035` — DSH rejects a policy whose retained budget is not below the trigger,
so `0.084` with `0.16` would fail at load. It is never reported as a measurement; recorded trials
keep 0.384 / 0.16 in **both** arms with an owner-approved longer timeout (24 h, ruled 2026-12-04).

## Install (desktop)

```sh
cp -R eval/e2e/dsh/profile-onto-bench     ~/.dsh/profiles/onto-bench
cp -R eval/e2e/dsh/profile-onto-bench-acp ~/.dsh/profiles/onto-bench-acp
export MAGPIE_BASE_URL=http://<gateway-host>:3425                  # optional; defaults to http://127.0.0.1:3425
export MAGPIE_GATEWAY_KEY=<caller key created in the magpie app>   # never commit it
for p in onto-bench onto-bench-acp; do dsh --profile $p --dump-config | grep -A4 'id: compaction-basic'; done
dsh --profile onto-bench-acp --help        # must describe an ACP stdio server
# one-call conformance smoke (~100 tokens, read-only sandbox, no tools):
dsh --profile onto-bench --permission-mode read-only --approval-policy never --json "Reply with exactly OK."
```

## Run

Inside each Terminal-Bench task container (Harbor's ACP runner): `dsh --profile onto-bench-acp`.
Direct headless run of a task (no Harbor):

```sh
DSH_HOME=/agent/dsh-home \        # mount this out of the container: the session log is the evidence
dsh --profile onto-bench --permission-mode danger-full-access --approval-policy never --json "<task>"
```

`danger-full-access` is the unattended preset (approval policy becomes `never` automatically).
Capture per trial: the DSH session log under `$DSH_HOME/sessions`, the `--json` run events, the
Harbor results dir, and token/cache usage. Truncation risk must read zero (T0 law).

## Arms (`design/14-task-taxonomy-and-model-policy.md`)

Overlays in `eval/e2e/dsh/arms/`, applied with `--patch` on top of `onto-bench-acp`. A patch row
replaces the whole row config, so every treatment overlay restates the policy block (`0.384 / 0.16 /
128000`). Evaluation runs **5 hard Terminal-Bench 2.1 tasks × 3 arms = 15 trials** (`N = 1` per
`(task, arm)`, trial concurrency `2`, `authorConcurrency: 1` per trial), measuring **Total Cost
(tokens per model, active/compaction time, session steps) vs Pass/Fail** via
`eval/e2e/dsh/scorecard.py`.

| Arm | Overlay | Engine | `T1` (Judge) | `T2` (Prefix) | `T3` (Summary) | `T4` (Reasoning) |
|---|---|---|---|---|---|---|
| **Arm 0 · Primary Control** | *(none — unmodified `onto-bench-acp`)* | stock `dsh-compaction-basic` | — | `zcode/GLM-5.3-Flash` *(warm KV cache)* | — | — |
| **Arm 1 · Primary Treatment** | `treatment-default.patch.yml` | `onto-compact-dsh` **only** (`compaction-basic` `disabled: true`) | `jev-1.13.0` *(fail-closed)* | — | `zcode/GLM-5.3-Flash` *(session default)* | `zcode/GLM-5.3-Flash` *(session default)* |
| **Arm 2 · Hybrid Treatment** | `treatment-t4-glm54.patch.yml` | `onto-compact-dsh` **only** (`compaction-basic` `disabled: true`) | `jev-1.13.0` *(fail-closed)* | — | `zcode/GLM-5.3-Flash` *(session default)* | **`zcode/GLM-5.4`** *(opt-in `models.reasoning`)* |

Why the treatment disables the basic row: every mounted `BasicCompactionEngine` instance registers
its own `agent/pre-step` pressure listener, so two mounted engines would race into the busy check.
The plugin extends the base **class** (lifecycle inherited) and its `static Config` extends the base
schema, so its row accepts the policy fields. Install the package first:
`dsh plugin --profile onto-bench-acp add <abs path to packages/dsh-plugin>`. Both canonical
profiles declare `zcode/GLM-5.4` on `magpie-lan` for opt-in `T4` routing. Both treatment overlays
pin `authorConcurrency: 1` to avoid ZCode burst rate limits (`1302`).

## Terminal-Bench × Podman

Terminal-Bench 2.1 runs through **Harbor v0.28.0** with native **`--env podman`** on DEV-DESKTOP
(Fedora 45, Podman 6.2.0 rootless; `NO_COLOR=1`, a compose wrapper adding `exec -T`, and
`agent-client-protocol==0.12.1`). Keep each TB 2.1 task's upstream `Dockerfile` frozen and
untouched (`hb__<env_id>` stays canonical, zero `environment_content_hash()` drift). To avoid
repeated network installs across tasks, populate a minimal Linux-ABI `npm-cache` + `pnpm-store`
once via a throwaway `podman run` helper using `npm_config_registry=https://registry.npmmirror.com`,
then mount/copy that cache into each trial container (`--mounts` `:ro,Z` → writable `/tmp` copy
or Podman `:O` overlay) before running `npm install` / `dsh plugin add` with
`npm_config_prefer_offline=true`.

## Open items

1. The gateway host must stay awake with magpie running for the whole trial (`caffeinate`), or magpie
   moves to the desktop; pass its reachable address via `MAGPIE_BASE_URL` in the local secret env file
   rather than hardcoding an ephemeral IP in `cordis.patch.yml`.
2. The target runtime is DSH **0.3.0-rc.1**. The previously recorded desktop build,
   **0.2.3-alpha.2**, had known differences in system-message estimation,
   `SessionSurface.systemNodes`, and the protected-initial-system guard
   (`experiments/dsh-surface`). That note is about the old build, not a measurement on `0.3.0-rc.1`.
3. `TYPESAFE_API_KEY` + `TYPESAFE_BASE_URL` on desktop: provisioned at
   `~/.config/onto-compact/typesafe-api-key.env` (`http://typesafe.example.internal:5005`
   via LAN Envoy `:5005`, verified HTTP 200 inside rootless Podman). `jev.mode: typesafe` fails
   closed at construction and runtime with no heuristic fallback.
