"""Categories (TypeScript) gate delegation (`src/categories/`)."""
from __future__ import annotations

import shlex
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _vitest(spec: str) -> None:
    runner = shutil.which("npx")
    assert runner, "npx (npm) is required to run the categories vitest gates"
    proc = subprocess.run(
        [runner, "vitest", "run", *shlex.split(spec)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=600,
    )
    assert proc.returncode == 0, f"vitest {spec} failed\n{proc.stdout[-4000:]}\n{proc.stderr[-2000:]}"


def test_flags_off_neutrality_gates() -> None:
    """Budget parameters, trim hierarchy, per-lane plumbing, predicate registration, and flags-off golden parity."""
    _vitest("tests/categories/flags-off-neutrality.test.ts")


def test_category_lanes_gates() -> None:
    """Evidence-or-nothing category authoring, five ontologies, dead-end forms, and verification-only prompt discipline."""
    _vitest("tests/categories/category-lanes.test.ts")
