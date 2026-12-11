"""Core umbrella (TypeScript) gate delegation (`src/index.ts` facade + L2 eval harness).

Submodule gates live in ``tests/test_{projection,memory,jev,categories,pipeline}_gates.py``;
this file keeps the cross-cutting core taxonomy and L2 evaluation harness gates.
"""
from __future__ import annotations

import shlex
import shutil
import subprocess
from pathlib import Path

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


def test_task_taxonomy_and_cost_gates() -> None:
    """P-core-52: exhaustive T2/T3/T4 classification, categoryModels routing,
    authorConcurrency semaphore, and JudgeUsage accumulation."""
    _vitest("tests/pipeline/unified-steering-and-routing.test.ts")
    _vitest("tests/jev/jev-scan-and-fallback.test.ts")


def test_l2_eval_gates() -> None:
    """P-core-31 (plus L2 corpus/schema/lock contracts): output-token truncation visibility."""
    _vitest("--config eval/l2/vitest.config.ts")
