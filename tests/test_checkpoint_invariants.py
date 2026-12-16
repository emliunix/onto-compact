"""Constitutional invariant ratchet over the frozen landed checkpoints.

Pairs with `design/03-checkpoint-output-contract.md` 'Constitutional invariants'.
The checker is deterministic (zero model calls) and runs the scanner in
`tests/checkpoint_invariant_scan.py` over every generation directory under
`worklog/evidence/ac193334/checkpoints-*/` (read-only; frozen evidence is never
written).

Gate shape (deliberate): historical checkpoints predate the constitution and
VIOLATE it, so a naive pass/fail suite would be red forever or would lie. Instead:

1. Exact baselines: the m2b, ws6 and ws9 generations are frozen evidence. Their
   recorded counts in `tests/data/checkpoint-invariant-baselines.json` must match
   the scanner exactly — any drift means either the evidence was touched (forbidden)
   or the scanner changed (then the baseline is re-recorded in the same PR that
   changes the scanner, with the derivation in the worklog).

Re-scan note (2026-12-03, WS0 INV-02 resolution): INV-02 was redefined per
design/03 — narrative allowance is per-episode (one line ordinary, up to four
for small decision-carrying episodes matching the WS8a rollback shape), the
`- Anchors:` line is addressing rather than narrative, and verdictless closed
episodes count one violation each (the ep-02-decline-609 regression). All
frozen generations were re-scanned under the resolved scanner in the same
change; the recorded counts in the baselines json are the new scanner's exact
output, derived — never edited to fit. Notably the ws9 'INV-02 worsening'
(10/6 → 14/15 under the flat scanner) collapses to 0/0 under the resolved one:
it was the `- Anchors:` lines being misread as narrative, not new prose.
2. Forward ratchet: ws6 is the first constitution-governed generation. Any NEWER
   generation directory (anything beyond m2b/ws6, e.g. a future ws8 replay) may
   only decrease violations: its per-invariant maximum across checkpoints must not
   exceed `ratchetCeiling` (the ws6 maxima). Ratcheting the ceiling down is a
   deliberate edit of the json with a worklog note, never silent.
3. Scanner honesty: the scanner detects its own seeded violations on synthetic
   input (the seeded-mutation discipline of tools/rule_quality, applied here).

Manifest-amendment note (2026-12-04, design/03 'the manifest leaves the checkpoint'):
INV-05 flipped from a share measure to "the manifest is absent from checkpoint
text". Every frozen generation predates the amendment and legitimately embeds the
slim manifest block, so the class is RECORDED in
`tests/data/checkpoint-invariant-baselines.json` (`manifestAmendment`) rather than
inferred from the text: `legacyGenerations` names the pre-amendment generations
(embedded manifest expected, INV-05 0 by class), and anything not listed is
post-amendment and judged fail-closed. The recorded per-invariant counts are
unchanged by the flip; what changed is what a zero means.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import checkpoint_invariant_scan as scan

ROOT = Path(__file__).resolve().parents[1]
BASELINES = json.loads(
    (ROOT / "tests" / "data" / "checkpoint-invariant-baselines.json").read_text()
)
RECORDED_GENERATIONS = set(BASELINES["generations"])
CEILING = BASELINES["ratchetCeiling"]
AMENDMENT = BASELINES["manifestAmendment"]
LEGACY_GENERATIONS = set(AMENDMENT["legacyGenerations"])


def scanned() -> dict[str, dict[str, dict]]:
    out: dict[str, dict[str, dict]] = {}
    for generation, checkpoint, path in scan.checkpoint_files():
        out.setdefault(generation, {})[checkpoint] = scan.scan_checkpoint(
            path, generation=generation
        )
    return out


SCANNED = scanned()


def test_frozen_generations_exist():
    for generation in RECORDED_GENERATIONS:
        assert generation in SCANNED, (
            f"generation checkpoints-{generation} missing — frozen evidence must not move"
        )
        for checkpoint in BASELINES["generations"][generation]:
            assert checkpoint in SCANNED[generation], (
                f"checkpoints-{generation}/{checkpoint}.md missing"
            )


def test_recorded_baselines_match_scanner_exactly():
    """Frozen evidence is never re-judged, but its recorded counts must reproduce —
    otherwise either the evidence or the scanner drifted."""
    mismatches = []
    for generation, checkpoints in BASELINES["generations"].items():
        for checkpoint, recorded in checkpoints.items():
            actual = SCANNED.get(generation, {}).get(checkpoint, {}).get("invariants", {})
            for inv, count in recorded.items():
                if actual.get(inv) != count:
                    mismatches.append(
                        f"{generation}/{checkpoint} {inv}: recorded {count}, scanned {actual.get(inv)}"
                    )
    assert not mismatches, "baseline drift:\n" + "\n".join(mismatches)


def test_forward_ratchet_new_generations_never_increase_violations():
    """Violations may only decrease, never increase, per checkpoint generation.
    Generations beyond the recorded two are constitution-era output: their worst
    checkpoint per invariant must stay at or under the ws6 ceiling. 'Newer' is
    chronological (metadata.json generatedAt), never lexicographic, so older
    intermediate evidence (checkpoints/, checkpoints-m2/) predating ws6 is neither
    judged nor ratcheted — it is recorded history, like m2b."""
    times = scan.generation_times()
    ws6_time = times["ws6"]
    newer = sorted(
        generation
        for generation in SCANNED
        if generation not in RECORDED_GENERATIONS
        and times.get(generation, "") > ws6_time
    )
    failures = []
    for generation in newer:
        for inv in scan.INVARIANT_IDS:
            worst = max(
                cp["invariants"][inv] for cp in SCANNED[generation].values()
            )
            if worst > CEILING[inv]:
                failures.append(
                    f"checkpoints-{generation} {inv}: worst {worst} exceeds ratchet ceiling "
                    f"{CEILING[inv]} — violations may only decrease per generation"
                )
    assert not failures, "ratchet violated:\n" + "\n".join(failures)


def test_ratchet_ceiling_is_the_ws6_maxima():
    """The ceiling must never drift looser than the ws6 generation it derives from;
    tightening it is deliberate (json edit + worklog note)."""
    for inv in scan.INVARIANT_IDS:
        ws6_max = max(
            cp["invariants"][inv] for cp in SCANNED["ws6"].values()
        )
        assert CEILING[inv] == ws6_max, (
            f"{inv}: ceiling {CEILING[inv]} != ws6 maximum {ws6_max} — the ceiling is "
            "derived, not chosen; tighten it in the json with a worklog note"
        )


def test_recorded_legacy_manifest_state_matches_scanner():
    """The manifest-amendment transition is recorded, not inferred: the exact set of
    frozen checkpoints carrying an embedded block must reproduce, and every generation
    the scanner discovers must be classified. Drift means either the evidence moved or
    the scanner changed."""
    observed: dict[str, list[str]] = {}
    for generation, checkpoints in SCANNED.items():
        embedded = sorted(
            checkpoint
            for checkpoint, result in checkpoints.items()
            if result["manifest"]["embedded"]
        )
        if embedded:
            observed[generation] = embedded
        for checkpoint, result in checkpoints.items():
            expected_class = "legacy" if generation in LEGACY_GENERATIONS else "post-amendment"
            assert result["manifest"]["class"] == expected_class, (
                f"{generation}/{checkpoint}: class {result['manifest']['class']} != {expected_class}"
            )

    assert observed == AMENDMENT["legacyManifestCheckpoints"], (
        "embedded-manifest state drifted from the recorded transition:\n"
        f"recorded={AMENDMENT['legacyManifestCheckpoints']}\nobserved={observed}"
    )
    assert set(observed) <= LEGACY_GENERATIONS, (
        "a post-amendment generation carries an embedded manifest block"
    )


def test_every_discovered_generation_is_classified():
    """Fail-closed by default: a generation nobody recorded is post-amendment, so a new
    replay that forgets the amendment is caught rather than silently excused."""
    unrecorded = sorted(set(SCANNED) - LEGACY_GENERATIONS)
    for generation in unrecorded:
        for checkpoint, result in SCANNED[generation].items():
            assert result["manifest"]["class"] == "post-amendment", (
                f"{generation}/{checkpoint}: an unrecorded generation must be judged "
                "post-amendment"
            )
            if result["manifest"]["embedded"]:
                assert result["invariants"]["INV-05"] == 1, (
                    f"{generation}/{checkpoint}: an embedded manifest block in a "
                    "post-amendment generation must count"
                )


def test_post_amendment_checkpoints_carry_a_sibling_manifest():
    """Out-of-band bookkeeping is not optional: a post-amendment checkpoint whose
    manifest never landed loses the round-trip state silently. Recorded generations are
    pre-amendment and carry none by construction."""
    missing = [
        f"{generation}/{checkpoint}"
        for generation, checkpoints in SCANNED.items()
        if generation not in LEGACY_GENERATIONS
        for checkpoint, result in checkpoints.items()
        if not result["manifest"]["sibling"]
    ]
    assert not missing, (
        "post-amendment checkpoints without a sibling .manifest.json: " + ", ".join(missing)
    )


def test_scanner_reports_per_invariant_per_checkpoint():
    """The report shape the constitution promises: every checkpoint carries a count
    for every invariant, zero included — a missing key is a silent pass."""
    for generation, checkpoints in SCANNED.items():
        for checkpoint, result in checkpoints.items():
            assert set(result["invariants"]) == set(scan.INVARIANT_IDS), (
                f"{generation}/{checkpoint}: incomplete invariant report"
            )


def test_r14_nested_instinct_lines_use_the_balanced_reading(tmp_path):
    """The exact r14 lines pin core/boilerplate spans and INV-04 diagnostics."""
    rows = json.loads(
        (ROOT / "tests" / "data" / "r14-instinct-line-reproductions.json").read_text()
    )
    assert [row["seq"] for row in rows] == [1025, 792, 1379, 402, 1728, 2162]
    for row in rows:
        core, boiler = scan.split_instinct_line(row["line"])
        expected = row["balanced"]
        label = f"{row['id']}@{row['seq']}"
        assert len(core) == expected["coreChars"], label
        assert len(boiler) == expected["boilerChars"], label

        fixture = tmp_path / f"{row['seq']}.md"
        fixture.write_text("\n".join([
            "<compacted-summary>",
            "## Active Instincts & Constraints",
            row["line"],
            "## Episodes & Active State",
            "- (no episodes)",
            "</compacted-summary>",
        ]))
        result = scan.scan_checkpoint(fixture)
        assert result["invariants"]["INV-04"] == (1 if expected["fires"] else 0), label
        expected_diagnostics = [
            f"boiler {expected['boilerChars']} chars > core {expected['coreChars']}: "
            + row["line"][:80]
        ] if expected["fires"] else []
        assert result["diagnostics"].get("INV-04", []) == expected_diagnostics, label


def test_balanced_split_skips_unclosed_openers_and_keeps_a_second_refs_clause():
    first_refs = "(refs: first(outer(inner)))"
    second_refs = "(refs: second(outer(inner)))"
    line = (
        "- INST-T-01 [repo; seq 1]: When /app/a/b -> act (Why: cut (nested) "
        f"(Applies while: /app/a/b stays) {first_refs} (Re-check when: done) {second_refs}"
    )
    core, boiler = scan.split_instinct_line(line)
    assert core == line[: line.index("(Applies while:")]
    assert first_refs not in boiler
    assert second_refs in boiler

    unclosed = "- INST-T-02 [repo; seq 1]: When /app/a/b -> act (Why: never closes (nested)"
    assert scan.split_instinct_line(unclosed) == (unclosed, "")


def test_scanner_detection_is_honest_on_seeded_input(tmp_path):
    """Seeded-mutation proof: a synthetic checkpoint violating every invariant must
    produce non-zero counts for each — otherwise the ratchet measures nothing.

    The synthetic fixture embeds a manifest block and carries no generation, so it is
    scanned as post-amendment: the embedded block is the INV-05 violation."""
    synthetic = "\n".join(
        [
            "<compacted-summary>",
            "## Active Instincts & Constraints",
            "- INST-T-01 [user; seq 1 seq 2]: When committing -> never commit "
            "(Why: a much longer boilerplate clause that outweighs the short core reflex text)",
            "- INST-T-02 [user; seq 9]: When in /tmp/worktree do things that go on and on and on…",
            "### Pinned Hard Constraints (Verbatim)",
            "- [PIN-01 @ seq 9, p=0.9]: pin text",
            "## Episodes & Active State",
            "### ep-01-x — ep-01-x (closed; seq 1..30)",
            "Closed narrative prose that should not be here.",
            "A second narrative line beyond the one-line allowance.",
            "```json onto-compact-manifest",
            '{"schemaVersion":2,"pad":"' + "x" * 4000 + '"}',
            "```",
            "</compacted-summary>",
        ]
    )
    fixture = tmp_path / "synthetic.md"
    fixture.write_text(synthetic)
    result = scan.scan_checkpoint(fixture)
    assert result["invariants"]["INV-02"] >= 2, (
        "closed narrative excess + verdictless episode undetected"
    )
    assert result["invariants"]["INV-03"] >= 2, "scopeless and multi-seq verdict undetected"
    assert result["invariants"]["INV-04"] >= 1, "boilerplate-heavier-than-core undetected"
    assert result["invariants"]["INV-05"] == 1, "manifest embedded in checkpoint text undetected"
    assert result["invariants"]["INV-06"] >= 1, "core truncation undetected"


def test_inv05_is_class_aware_on_seeded_input(tmp_path):
    """The flipped INV-05 must distinguish the two generation classes: a recorded
    pre-amendment generation legitimately embeds the block (legacy, never counted), a
    post-amendment one must not, and an unknown generation is judged fail-closed."""
    manifest_block = "\n".join(
        [
            "```json onto-compact-manifest",
            '{"schemaVersion":2,"episodes":[],"instincts":[],"pinnedConstraints":[]}',
            "```",
        ]
    )
    embedded = "\n".join(
        [
            "<compacted-summary>",
            "## Active Instincts & Constraints",
            "- INST-T-01 [user; seq 1]: When in /tmp/x -> never commit there",
            manifest_block,
            "</compacted-summary>",
        ]
    )
    fixture = tmp_path / "synthetic.md"
    fixture.write_text(embedded)

    legacy_generation = sorted(LEGACY_GENERATIONS)[0]
    legacy = scan.scan_checkpoint(fixture, generation=legacy_generation)
    assert legacy["manifest"]["embedded"] is True
    assert legacy["manifest"]["class"] == "legacy"
    assert legacy["invariants"]["INV-05"] == 0, (
        "a recorded pre-amendment generation must not be charged for its embedded manifest"
    )

    post = scan.scan_checkpoint(fixture, generation="some-future-generation")
    assert post["manifest"]["class"] == "post-amendment"
    assert post["invariants"]["INV-05"] == 1

    unknown = scan.scan_checkpoint(fixture)
    assert unknown["manifest"]["class"] == "post-amendment", (
        "an unrecorded generation must be judged fail-closed, never assumed legacy"
    )
    assert unknown["invariants"]["INV-05"] == 1

    # A manifest-free checkpoint is clean in both classes, and the sibling artifact is
    # reported (bench-side bookkeeping is evidence, not model-visible budget).
    fixture.write_text(embedded.replace(manifest_block, ""))
    clean = scan.scan_checkpoint(fixture, generation="some-future-generation")
    assert clean["manifest"]["embedded"] is False
    assert clean["invariants"]["INV-05"] == 0
    assert clean["manifest"]["sibling"] is False
    fixture.with_suffix(".manifest.json").write_text('{"schemaVersion":2,"manifest":{}}')
    assert scan.scan_checkpoint(fixture, generation="some-future-generation")["manifest"][
        "sibling"
    ] is True


def test_scanner_digest_detector_is_honest_on_seeded_input(tmp_path):
    digest = "fd94dcbb7623e04acc33c6f72d95442d313b1b3ab24461857747426c2ba3c3bd"
    synthetic = "\n".join(
        [
            "<compacted-summary>",
            "## Active Instincts & Constraints",
            f"- INST-T-01 [user; seq 1]: When in /tmp/x -> verify wheel sha256:{digest} exactly",
            "</compacted-summary>",
        ]
    )
    fixture = tmp_path / "synthetic.md"
    fixture.write_text(synthetic)
    result = scan.scan_checkpoint(fixture)
    assert result["invariants"]["INV-01"] == 1, "full-length digest outside narrative undetected"
    short = synthetic.replace(digest, digest[:12])
    fixture.write_text(short)
    result = scan.scan_checkpoint(fixture)
    assert result["invariants"]["INV-01"] == 0, "digest prefix wrongly flagged"


def test_dual_heading_macro_frame_and_subsections_preserve_inv_ids(tmp_path):
    """Both design/26 macro-frame headings and legacy headings parse into the exact INV-01..06
    unit types without introducing any new invariant IDs beyond INV-01..06."""
    digest = "fd94dcbb7623e04acc33c6f72d95442d313b1b3ab24461857747426c2ba3c3bd"
    assert scan.INVARIANT_IDS == ("INV-01", "INV-02", "INV-03", "INV-04", "INV-05", "INV-06")

    macro = "\n".join(
        [
            "<compacted-summary>",
            "## Session Intent",
            "- Ship the 10k macro-frame refactor.",
            "## Standing Constraints",
            "### Pinned Constraints",
            "- [PIN-01 @ seq 9, p=0.92]: Never push without explicit approval.",
            "### Active Instincts",
            "- INST-01 [repo/env; seq 10]: When in /tmp/work -> run pytest directly (Why: avoids downgrade)",
            "- INST-02 [user; seq 11]: When committing -> never amend (Why: a much longer boilerplate clause that outweighs the short core reflex text)",
            "## Current State",
            "### State Now",
            f"- Build: passing on {digest}",
            "### Working Facts",
            "- FACT-01 [verified; seq 15] budget — cap is 10000",
            "### Episodes",
            "### ep-01 — Setup (closed; seq 1..20)",
            "Closed line one without outcome.",
            "Closed line two excess.",
            "### Extra Notes",
            "- NOTE-01 [seq 18] misc: extra observation",
            "### Reference Anchors",
            "- commit abc1234 (seq 15)",
            "## Next Steps",
            "- Verify all gates in /tmp/work.",
            "</compacted-summary>",
        ]
    )
    units = scan.parse_onto(macro)
    unit_map = {line: unit for unit, line in units}
    assert unit_map["- Ship the 10k macro-frame refactor."] == "session-intent"
    assert unit_map["- [PIN-01 @ seq 9, p=0.92]: Never push without explicit approval."] == "verbatim-pins"
    assert unit_map["- INST-01 [repo/env; seq 10]: When in /tmp/work -> run pytest directly (Why: avoids downgrade)"] == "instinct"
    assert unit_map[f"- Build: passing on {digest}"] == "state-now"
    assert unit_map["- FACT-01 [verified; seq 15] budget — cap is 10000"] == "working-facts"
    assert unit_map["### ep-01 — Setup (closed; seq 1..20)"] == "closed-episode-handle"
    assert unit_map["Closed line one without outcome."] == "closed-episode-narrative"
    assert unit_map["- NOTE-01 [seq 18] misc: extra observation"] == "extra-notes"
    assert unit_map["- commit abc1234 (seq 15)"] == "reference-anchors"
    assert unit_map["- Verify all gates in /tmp/work."] == "next-steps"

    fixture = tmp_path / "macro.md"
    fixture.write_text(macro)
    result = scan.scan_checkpoint(fixture)
    assert set(result["invariants"]) == set(scan.INVARIANT_IDS)
    assert result["invariants"]["INV-01"] == 1
    assert result["invariants"]["INV-02"] == 2
    assert result["invariants"]["INV-03"] == 1
    assert result["invariants"]["INV-04"] == 1
    assert result["invariants"]["INV-05"] == 0
    assert result["invariants"]["INV-06"] == 0
