"""dsh-plugin (TypeScript) gate delegation.

Every property row in ``docs/modules/dsh-plugin/verification.md`` cites a pytest node id here;
each node runs the vitest spec file that actually falsifies the property, so the canon pairing
check resolves to a runnable check and ``pytest`` alone exercises the whole plugin contract.
"""
from __future__ import annotations

import shlex
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _vitest(spec: str) -> None:
    runner = shutil.which("npx")
    assert runner, "npx (npm) is required to run the dsh-plugin vitest gates"
    proc = subprocess.run(
        [runner, "vitest", "run", *shlex.split(spec)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=600,
    )
    assert proc.returncode == 0, f"vitest {spec} failed\n{proc.stdout[-4000:]}\n{proc.stderr[-2000:]}"


def test_engine_seam_gates() -> None:
    """P-dsh-01, P-dsh-09: the four overrides and nothing else; single-engine listener set."""
    _vitest("tests/dsh-plugin/engine-and-receipts.test.ts")


def test_seq_alignment_gates() -> None:
    """P-dsh-02: hook-side cards equal the offline replay's cards for the same seq range."""
    _vitest("tests/dsh-plugin/seq-alignment.test.ts")


def test_hook_output_validity_gates() -> None:
    """P-dsh-03, P-dsh-04: parse round-trip, shrink invariant, INV scan, safe SummaryResult."""
    _vitest("tests/dsh-plugin/engine-and-receipts.test.ts")


def test_manifest_record_gates() -> None:
    """P-dsh-05: exactly one manifest record per compactionId; the next compaction reads it."""
    _vitest("tests/dsh-plugin/engine-and-receipts.test.ts")


def test_cancellation_gates() -> None:
    """P-dsh-06: an aborted signal rejects summarize() with no partial journal record."""
    _vitest("tests/dsh-plugin/engine-and-receipts.test.ts")


def test_config_gates() -> None:
    """P-dsh-07: Config extends the base schema; unknown keys, author, jev.mode, defaults."""
    _vitest("tests/dsh-plugin/config.test.ts")


def test_compose_overlay_gates() -> None:
    """P-dsh-08 (structural half): treatment overlays disable compaction-basic and match policy."""
    _vitest("tests/dsh-plugin/compose.test.ts")


def test_category_routing_and_cost_ledger_gates() -> None:
    """P-dsh-10: session-model default, T4-only opt-in routing, authorConcurrency, schemaVersion 2 receipt."""
    _vitest("tests/dsh-plugin/engine-and-receipts.test.ts")


def test_fail_loud_observability_gates() -> None:
    """P-dsh-11: startup onto-compact-config.json, policyFlags/probeActivity, workingFacts plumbing."""
    _vitest("tests/dsh-plugin/config.test.ts")
    _vitest("tests/dsh-plugin/engine-and-receipts.test.ts")


def test_warm_prefix_steering_gates() -> None:
    """P-dsh-12: verbatim warmPrefix KV-cache reuse on steering-t2, steering mode toggle, and design/18+19 receipt propagation."""
    _vitest("tests/dsh-plugin/warm-prefix-steering.test.ts")


def test_instinct_line_reading_and_receipt_diagnostics_gates() -> None:
    """P-dsh-13: exact-line Python parity and same-scan receipt diagnostic transport."""
    _vitest("tests/dsh-plugin/invariant-parity.test.ts")
    _vitest("tests/dsh-plugin/engine-and-receipts.test.ts")
