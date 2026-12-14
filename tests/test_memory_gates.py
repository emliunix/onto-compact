"""Memory (TypeScript) gate delegation (`src/memory/`)."""
from __future__ import annotations

import shlex
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _vitest(spec: str) -> None:
    runner = shutil.which("npx")
    assert runner, "npx (npm) is required to run the memory vitest gates"
    proc = subprocess.run(
        [runner, "vitest", "run", *shlex.split(spec)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=600,
    )
    assert proc.returncode == 0, f"vitest {spec} failed\n{proc.stdout[-4000:]}\n{proc.stderr[-2000:]}"


def test_checkpoint_roundtrip_and_trim_gates() -> None:
    """Checkpoint round-trip fidelity, total parsing, trim ladder, and closed-episode decay."""
    _vitest("tests/memory/checkpoint-roundtrip-and-trim.test.ts")


def test_instinct_line_spend_gates() -> None:
    """Character-level balanced instinct spans, first-refs stripping, and scanner parity."""
    _vitest("tests/memory/instinct-line-spend.test.ts")


def test_instinct_lifecycle_gates() -> None:
    """Instinct supersession, narrowing, applicability, severity eviction, consolidation, and pin scoping."""
    _vitest("tests/memory/instinct-lifecycle.test.ts")


def test_anti_dogma_and_scope_gates() -> None:
    """Ingress scope lint, authoring-time literal preservation, canonical path form, and premise/release merge."""
    _vitest("tests/memory/anti-dogma-and-scope.test.ts")


def test_anchor_and_uuid_hygiene_gates() -> None:
    """Dashed-UUID longest-form-wins repair/dedup/backstop and environment-dependent premise contract."""
    _vitest("tests/memory/anchor-and-uuid-hygiene.test.ts")


def test_working_facts_gates() -> None:
    """Track 3 Working Facts & Experience Pointers round-trip, lifecycle, provenance lint, salience, and trim."""
    _vitest("tests/memory/working-facts.test.ts")


def test_extra_notes_and_fidelity_gates() -> None:
    """Open-world Extra Notes carry-forward, budget pressure, and checkpoint fidelity invariants."""
    _vitest("tests/memory/extra-notes-and-fidelity.test.ts")


def test_journal_manifest_gates() -> None:
    """Out-of-band slim manifest journal/artifact seam, embedded fallback, and content-only budget accounting."""
    _vitest("tests/memory/journal-manifest.test.ts")


def test_working_facts_projection_gates() -> None:
    """Monotonic seq recency clock, cost-aware pointer demotion, Landlord+MMR eviction, blocked candidate pairs, belief revision application, and normalized provenance lint."""
    _vitest("tests/memory/working-facts-projection.test.ts")
