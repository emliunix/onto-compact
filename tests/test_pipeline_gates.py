"""Pipeline (TypeScript) gate delegation (`src/pipeline/`)."""
from __future__ import annotations

import shlex
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _vitest(spec: str) -> None:
    runner = shutil.which("npx")
    assert runner, "npx (npm) is required to run the pipeline vitest gates"
    proc = subprocess.run(
        [runner, "vitest", "run", *shlex.split(spec)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=600,
    )
    assert proc.returncode == 0, f"vitest {spec} failed\n{proc.stdout[-4000:]}\n{proc.stderr[-2000:]}"


def test_orchestrator_hot_cold_routing_gates() -> None:
    """Unified prefix-steered compaction, T2/T3/T4 taxonomy, concurrency bound, output caps, and closed-episode directives."""
    _vitest("tests/pipeline/unified-steering-and-routing.test.ts")


def test_multi_compaction_pipeline_gates() -> None:
    """End-to-end multi-compaction Cold/Hot pipelines, recovery, dependencies, next steps, salvage, and anchor backstop."""
    _vitest("tests/pipeline/multi-compaction-pipeline.test.ts")


def test_diagnostic_receipts_gates() -> None:
    """Diagnostic receipt schema validation, zero prompt overhead, and static L0 literal ban across src/."""
    _vitest("tests/pipeline/diagnostic-receipts.test.ts")


def test_authority_and_working_fact_revision_gates() -> None:
    """End-to-end provenance-bound user authority, bipartite user-spec conflict gate, single-turn cap-pressure demotion, blocked JEV Working-Fact belief revision, supersedesId, and extraNotes overflow framing."""
    _vitest("tests/pipeline/authority-and-working-fact-revision.test.ts")
