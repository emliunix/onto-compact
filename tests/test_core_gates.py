"""Core (TypeScript) gate delegation.

Every property row in ``docs/modules/core/verification.md`` cites a pytest node id here; each node
runs the vitest spec file that actually falsifies the property, so the canon pairing check resolves
to a runnable check and ``pytest`` alone exercises the whole core contract.
"""
from __future__ import annotations

import shutil
import shlex
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def _vitest(spec: str) -> None:
    runner = shutil.which("npx")
    assert runner, "npx (npm) is required to run the core vitest gates"
    proc = subprocess.run(
        [runner, "vitest", "run", *shlex.split(spec)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=600,
    )
    assert proc.returncode == 0, f"vitest {spec} failed\n{proc.stdout[-4000:]}\n{proc.stderr[-2000:]}"


def test_checkpoint_contract_gates() -> None:
    """P-core-01, P-core-02: round-trip fidelity and total parsing."""
    _vitest("tests/checkpoint.test.ts")
    _vitest("tests/m2-lifecycle.test.ts")
    _vitest("tests/step2-fidelity.test.ts")


def test_m2_lifecycle_gates() -> None:
    """P-core-03 .. P-core-08: lifecycle, applicability, eviction, consolidation, pin scoping."""
    _vitest("tests/m2-lifecycle.test.ts")


def test_m2_pipeline_gates() -> None:
    """P-core-09 .. P-core-15: projection recall, Cold pipeline, dependencies, next steps, JEV state."""
    _vitest("tests/m2-pipeline.test.ts")


def test_iter2_corrective_gates() -> None:
    """P-core-32 .. P-core-35: INV-03 ingress scope lint, authoring-time literal preservation,
    canonical path form, premise/release merge preservation + rendered release consequence."""
    _vitest("tests/iter2-corrective.test.ts")


def test_iter3_corrective_gates() -> None:
    """P-core-36, P-core-37: dashed-UUID longest-form-wins repair/dedup/backstop and the
    environment-dependent premise authoring contract."""
    _vitest("tests/iter3-corrective.test.ts")


def test_journal_manifest_gates() -> None:
    """P-core-38, P-core-39: the manifest leaves the checkpoint (out-of-band journal record /
    sibling artifact), the embedded-block fallback, and content-only budget accounting."""
    _vitest("tests/journal-manifest.test.ts")


def test_ws_c0_scaffolding_gates() -> None:
    """P-core-40 .. P-core-44: the budget table as parameters, the generalized trim hierarchy,
    per-lane section plumbing, additive JEV category-predicate registration, and the
    flags-off behavior-neutrality invariant against the pre-scaffolding golden."""
    _vitest("tests/ws-c0-scaffolding.test.ts")


def test_ws_c1_category_gates() -> None:
    """P-core-46 .. P-core-49: evidence-or-nothing authoring, the five out-of-band ontologies
    (intent supersession, one-shot scars, the loop state machine, env-fact conflicts, the
    lexicon audit), the three flag-selectable dead-end forms, and verification-only
    flag-gated prompting."""
    _vitest("tests/ws-c1-categories.test.ts")


def test_evidence_lint_gates() -> None:
    """P-core-50, P-core-51: the WS-B2 evidence-fidelity lint — extraction-only re-anchoring
    off passive harness notices, causal-clause grounding with verbatim replacement or drop,
    and the receipt accounting end-to-end through the Cold pipeline."""
    _vitest("tests/instinct-evidence-lint.test.ts")


def test_diagnostics_gates() -> None:
    """P-core-16, P-core-17: receipt validity / zero prompt overhead and the L0 literal ban."""
    _vitest("tests/diagnostics.test.ts")


def test_jev_fallback_gates() -> None:
    """P-core-18: JEV 429 / timeout degrade to the deterministic scan."""
    _vitest("tests/jev-scanner.test.ts")


def test_task_taxonomy_and_cost_gates() -> None:
    """P-core-52: exhaustive T2/T3/T4 classification, categoryModels routing,
    authorConcurrency semaphore, and JudgeUsage accumulation."""
    _vitest("tests/orchestrator.test.ts")
    _vitest("tests/jev-scanner.test.ts")


def test_ws8a_rollback_gates() -> None:
    """P-core-22, P-core-23: scope-keyed consolidation and small closed-episode decay/directives."""
    _vitest("tests/checkpoint.test.ts")
    _vitest("tests/orchestrator.test.ts")


@pytest.mark.parametrize("spec", ["tests/orchestrator.test.ts", "tests/projector.test.ts", "tests/env.test.ts"])
def test_core_regressions(spec: str) -> None:
    """Pre-M2 behavior (wire parity, TTL fallback, projection counts, env bootstrap) stays green."""
    _vitest(spec)


def test_l2_eval_gates() -> None:
    """P-core-31 (plus the L2 corpus/schema/lock contracts): the behavioral harness keeps
    output-token truncation visible as instrument evidence."""
    _vitest("--config eval/l2/vitest.config.ts")


def test_design16_jev_conditioning_gates() -> None:
    """P-core-53: design/16 inverted-range manifest binding, empty-instinct rejection, pin scoping
    before eviction (Rule J1), witness-in-state JEV conditioning (Rules J2-J3), incremental Cold
    Pass-2 summaries (P0-1), and dynamic Cold Pass-2 tool-output budgeting (P0-2)."""
    _vitest("tests/design16-jev-conditioning.test.ts")


def test_design17_working_facts_gates() -> None:
    """P-core-54: design/17 Track 3 Working Facts & Experience Pointers round-trip, lifecycle,
    provenance lint, unified salience ranking, graceful value->pointer trim, and flags-off neutrality."""
    _vitest("tests/design17-working-facts.test.ts")
