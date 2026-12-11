"""JEV (TypeScript) gate delegation (`src/jev/`)."""
from __future__ import annotations

import shlex
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _vitest(spec: str) -> None:
    runner = shutil.which("npx")
    assert runner, "npx (npm) is required to run the jev vitest gates"
    proc = subprocess.run(
        [runner, "vitest", "run", *shlex.split(spec)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=600,
    )
    assert proc.returncode == 0, f"vitest {spec} failed\n{proc.stdout[-4000:]}\n{proc.stderr[-2000:]}"


def test_jev_scan_and_fallback_gates() -> None:
    """JEV window packing, Stage 1A/1B scan, partial window failure degradation, 429 fallback, and usage accumulation."""
    _vitest("tests/jev/jev-scan-and-fallback.test.ts")


def test_jev_conditioning_and_probes_gates() -> None:
    """Witness-in-state JEV conditioning, tiered pin scoping, consolidation, supersession, and closure probes."""
    _vitest("tests/jev/jev-conditioning-and-probes.test.ts")


def test_jev_env_bootstrap_gates() -> None:
    """TypeSafe JEV credential and transport bootstrap."""
    _vitest("tests/jev/jev-env-bootstrap.test.ts")


def test_authority_and_belief_revision_probes_gates() -> None:
    """Bipartite user-spec conflict gate and two-stage blocked Working-Fact belief revision probe."""
    _vitest("tests/jev/authority-and-belief-revision-probes.test.ts")
