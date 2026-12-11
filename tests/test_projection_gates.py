"""Projection (TypeScript) gate delegation (`src/projection/`)."""
from __future__ import annotations

import shlex
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _vitest(spec: str) -> None:
    runner = shutil.which("npx")
    assert runner, "npx (npm) is required to run the projection vitest gates"
    proc = subprocess.run(
        [runner, "vitest", "run", *shlex.split(spec)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=600,
    )
    assert proc.returncode == 0, f"vitest {spec} failed\n{proc.stdout[-4000:]}\n{proc.stderr[-2000:]}"


def test_step_card_projection_gates() -> None:
    """P-projection-01, P-projection-02: step-card projection, token pricing, and constraint hints."""
    _vitest("tests/projection/step-card-projection.test.ts")


def test_instinct_evidence_lint_gates() -> None:
    """P-projection-03, P-projection-04: evidence-fidelity anchor re-anchoring and causal-clause lint."""
    _vitest("tests/projection/instinct-evidence-lint.test.ts")


def test_user_scope_provenance_gates() -> None:
    """P-projection-05: provenance-bound scope:user verification against genuine user excerpts."""
    _vitest("tests/projection/user-scope-provenance.test.ts")
