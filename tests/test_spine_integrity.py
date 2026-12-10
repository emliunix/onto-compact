"""Spine integrity gate: lessons encoded as checks rather than as instructions.

Each test is the structural form of a correction that already happened once:

1. 2026-12-02 — `npm exec github:emliunix/home.conf#<rev>` silently served a stale
   cached engine missing the module-* libraries, and newer revs exit 128 inside
   npm's git-clone prepare step. The doc gate's pass/fail depended on npm cache
   state. Lesson: the pin must be physical and single-sourced — every reference to
   the engine rev (the vendored runner, the prek hook, the rule-quality harness)
   names the same full-length commit, and the runner performs its own clone+build
   instead of trusting npx.
2. 2026-12-09 — Owner ruling: per-agent memory must not live in the repository
   (`MEMORY.md` deleted). Project experience and facts belong in `worklog/`;
   agent-local, private, or environment memory belongs in `nmem`. Lesson: keeping
   per-agent memory out of the repo is a gate, not a convention.
3. 2026-12-02 — "corpus" was used loosely for both the probe corpus (the measuring
   instrument) and ablated checkpoint variants (the measured stimuli). Lesson: the
   vocabulary is fixed in docs/modules/core/model.md and the corpus directories
   carry only instrument files, never stimuli.
"""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REV_RE = re.compile(r"home\.conf#([0-9a-f]{40})")


def runner_rev() -> str:
    text = (ROOT / "tools" / "doc-verify" / "run.mjs").read_text()
    match = re.search(r'PINNED_REV\s*=\s*"([0-9a-f]{40})"', text)
    assert match, "tools/doc-verify/run.mjs does not pin a full commit"
    return match.group(1)


def test_prek_hook_rev_matches_runner_pin():
    text = (ROOT / ".pre-commit-config.yaml").read_text()
    match = re.search(r"rev:\s*([0-9a-f]{40})", text)
    assert match, ".pre-commit-config.yaml pins no full commit"
    assert match.group(1) == runner_rev(), (
        "prek hook rev drifts from the vendored runner pin — "
        "bump both in the same edit, one source of truth"
    )


def test_rule_quality_engine_uses_runner_pin():
    text = (ROOT / "tools" / "rule_quality" / "run.py").read_text()
    assert not REV_RE.search(text), (
        "rule-quality carries its own home.conf rev literal; the pin must be parsed "
        "from tools/doc-verify/run.mjs so there is exactly one source of truth"
    )
    assert "run.mjs" in text and "PINNED_REV" in text, (
        "rule-quality does not parse the runner pin"
    )


def test_no_memory_md_in_repo():
    memory = ROOT / "MEMORY.md"
    assert not memory.exists(), (
        "MEMORY.md must not exist in the repository (owner ruling 2026-12-09): "
        "record project facts in worklog/ and search nmem for agent/private/env memory"
    )


def test_corpus_dirs_carry_instruments_not_stimuli():
    """eval/l2/corpus/*/ holds probes, schemas and locks only. Checkpoint stimuli
    (the measured artifacts: *.md checkpoint bodies and their ablations) live under
    worklog/evidence/ and never enter the corpus."""
    corpus = ROOT / "eval" / "l2" / "corpus"
    if not corpus.is_dir():
        return
    for version_dir in sorted(p for p in corpus.iterdir() if p.is_dir()):
        stray = [p.name for p in version_dir.iterdir() if p.suffix in {".md", ".markdown"}]
        assert not stray, (
            f"{version_dir.name}: stimulus files in the corpus: {stray}. "
            "Stimuli are measured by the corpus; they are not part of it."
        )
        for cases in version_dir.glob("*-cases.json"):
            data = json.loads(cases.read_text())
            probes = data if isinstance(data, list) else data.get("cases")
            assert isinstance(probes, list) and probes, f"{cases} carries no probe list"
