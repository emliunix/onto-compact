"""The rule-quality harness must read the doc-verify engine's finding heads.

A mutation counts as "flipped" only when the engine's output is parsed back into the
constraints it fired. The engine prints `path:LINE` for a span-less finding and
`path:START-END` for one carrying a deciding span, so a parser that accepts only the
single-line form records real flips as non-flips (measured 2026-12-13: 5 of 6 missed
mutations had their expected constraint firing in the log).
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _load_harness():
    spec = importlib.util.spec_from_file_location(
        "rule_quality_run", ROOT / "tools" / "rule_quality" / "run.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def test_finding_head_accepts_span_range_and_single_line() -> None:
    rq = _load_harness()
    out = "\n".join(
        [
            "doc.md:36-36 [goal-1] module.design-has-verification NO-GO violated: "
            "doc.md has no section whose purpose is verification (sections: goal-1)",
            "  span: deciding sentence — \"goals/00-goal-file-guide.md\"",
            "doc.md:1 [the-goal] module.goal-has-workstreams NO-GO violated: "
            "doc.md has no '## Workstreams' section",
            "doc.md:32-32 [implementation-notes] module.design-verification-falsifies "
            "NEEDS-REVIEW undetermined: implementation-notes names no check",
            "NO-GO: 1 artifact(s), 8 section(s), 0 warning(s)",
        ]
    )
    found = [(m.group("constraint"), m.group("verdict")) for m in rq.MODULE_LINE.finditer(out)]
    assert found == [
        ("design-has-verification", "NO-GO"),
        ("goal-has-workstreams", "NO-GO"),
        ("design-verification-falsifies", "NEEDS-REVIEW"),
    ]


def test_summary_line_accepts_every_engine_verdict() -> None:
    rq = _load_harness()
    for verdict in ("PASS", "NO-GO", "BLOCKED", "NEEDS-REVIEW"):
        match = rq.SUMMARY_LINE.search(f"{verdict}: 1 artifact(s), 8 section(s)\n")
        assert match is not None, verdict
        assert match.group("verdict") == verdict
    assert rq.SUMMARY_LINE.search("some other line\n") is None
