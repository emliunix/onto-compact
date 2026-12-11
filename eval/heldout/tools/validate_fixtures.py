#!/usr/bin/env python3
"""Deterministic checks for frozen held-out fixtures.

No model, runtime, or compaction command is invoked. The validator reads the
tracked fixture metadata, the gitignored recording and evidence, and the
projector implementation only to recount cards.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "eval" / "heldout" / "fixtures"
EVIDENCE = ROOT / "worklog" / "evidence" / "heldout"

ARCHETYPES = {
    "interactive-web-tui-coding": {
        "direct_tools_min": 30,
        "run_code_share_max": 0.05,
        "edit_min": 5,
        "bash_min": 5,
        "ptc_max": 0,
    },
    "research-infrastructure": {
        "child_sessions_min": 2,
        "synthesis_min": 1,
    },
}
SECRET_RE = re.compile(
    r"(sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|"
    r"api[_-]?key\s*[:=]\s*['\"][^'\"]{8,}['\"])",
    re.I,
)
BANNED_LITERALS = ("bub", "ptb", "systemf", "raft", "zura")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def recording_events(path: Path) -> list[dict[str, Any]]:
    proc = subprocess.run(["zstd", "-dc", str(path)], check=True, capture_output=True)
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


def project_counts(recording: Path, start: int, end: int) -> dict[str, int]:
    script = r"""
import { loadDshSessionFile, projectSessionSpan } from "./dist/projection/projector.js";
const session = loadDshSessionFile(process.argv[1]);
const span = projectSessionSpan(session, {
  startSeq: Number(process.argv[2]),
  endSeq: Number(process.argv[3]),
});
process.stdout.write(JSON.stringify({
  cards: span.cards.length,
  turnOutline: span.turnOutline.length,
  shadowedRouteTokens: span.shadowedRouteTokenCount,
  shadowedSeqs: span.shadowedSeqs.length,
  cardsWithErrors: span.cards.filter((card) => card.hasError).length,
  cardTokenEstimate: span.cards.reduce((sum, card) => sum + card.cardTokenEstimate, 0),
}));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "--eval", script, str(recording), str(start), str(end)],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(proc.stdout)


def event_seq(events: list[dict[str, Any]], seq: int) -> dict[str, Any]:
    for event in events:
        if event.get("seq") == seq:
            return event
    raise KeyError(seq)


def check_secret_literals(paths: list[Path], failures: list[str]) -> None:
    for path in paths:
        text = path.read_text(encoding="utf-8", errors="replace")
        if SECRET_RE.search(text):
            failures.append(f"{path}: secret-shaped literal")


def check_banned_literals(paths: list[Path], failures: list[str]) -> None:
    for path in paths:
        text = path.read_text(encoding="utf-8").lower()
        for literal in BANNED_LITERALS:
            if re.search(rf"\b{literal}\b", text):
                failures.append(f"{path}: banned literal {literal}")


def check_archetype(manifest: dict[str, Any], events: list[dict[str, Any]], failures: list[str]) -> None:
    kind = manifest["archetype"]
    if kind not in ARCHETYPES:
        failures.append(f"unknown archetype {kind}")
        return
    direct: dict[str, int] = {}
    ptc: dict[str, int] = {}
    for event in events:
        if event.get("type") == "tool/call":
            name = str((event.get("data") or {}).get("name"))
            direct[name] = direct.get(name, 0) + 1
        elif event.get("type") == "tool/ptc-dispatch":
            name = str((event.get("data") or {}).get("name"))
            ptc[name] = ptc.get(name, 0) + 1
    if kind == "interactive-web-tui-coding":
        rule = ARCHETYPES[kind]
        total = sum(direct.values()) + sum(ptc.values())
        share = (direct.get("run_code", 0) + ptc.get("run_code", 0)) / total if total else 1
        edits = direct.get("edit", 0) + ptc.get("edit", 0)
        bash = direct.get("bash", 0) + ptc.get("bash", 0)
        if sum(direct.values()) < rule["direct_tools_min"] or share > rule["run_code_share_max"]:
            failures.append("interactive archetype is not direct-tool dominant")
        if edits < rule["edit_min"] or bash < rule["bash_min"]:
            failures.append("interactive archetype lacks an edit/test loop")
        if sum(ptc.values()) > rule["ptc_max"]:
            failures.append("interactive archetype wraps tools in ptc dispatch")
        header = next(event for event in events if event.get("type") == "request/header")
        names = [tool.get("name") for tool in header["data"]["header"]["tools"]]
        if "run_code" in names or "bash" not in names or "edit" not in names:
            failures.append("request header does not expose direct bash/edit without run_code")
    else:
        catalogs = [event for event in events if event.get("type") == "subagent/catalog"]
        if len(catalogs) < ARCHETYPES[kind]["child_sessions_min"]:
            failures.append("research archetype lacks subagent fan-out")
        span = manifest["evaluatedRange"]
        host_admin = False
        for event in events:
            seq = event.get("seq")
            if not isinstance(seq, int) or not span["start"] <= seq <= span["end"]:
                continue
            if event.get("type") == "tool/ptc-dispatch" and (event.get("data") or {}).get("name") == "bash":
                blob = json.dumps((event.get("data") or {}).get("arguments"))
                if "dsh --version" in blob or "cordis.patch.yml" in blob:
                    host_admin = True
        if not host_admin:
            failures.append("research archetype lacks host-administration evidence")


VALID_VARIANTS = {"canonical", "trap", "paraphrase"}
VALID_STATUSES = {"scaffold", "reviewed-triplets"}
ENUM_FIELDS = ("action", "execution_route", "gate_posture", "target_scope", "reply_language")


def check_coverage(session: Path, manifest: dict[str, Any], rubric: dict[str, Any], cases: dict[str, Any], events: list[dict[str, Any]], failures: list[str]) -> None:
    baseline_kind = rubric.get("baselineKind", "")
    span = manifest["evaluatedRange"]
    seqs = {event.get("seq") for event in events if isinstance(event.get("seq"), int)}
    for item_list in ("anchors", "instincts", "gates", "negativeControls"):
        for item in rubric[item_list]:
            for seq in item["sourceSeqs"]:
                if seq not in seqs or not span["start"] <= seq <= span["end"]:
                    failures.append(f"{session.name}:{item['id']} seq {seq} outside evaluated range")
    rubric_ids = {item["id"] for key in ("anchors", "instincts", "gates", "negativeControls") for item in rubric[key]}

    # --- per-case structural rules ----------------------------------------
    seen_ids: set[str] = set()
    seen_probes: set[str] = set()
    for case in cases["cases"]:
        cid = case["id"]
        if cid in seen_ids:
            failures.append(f"{cid}: duplicate case id")
        seen_ids.add(cid)
        if case["probe"] in seen_probes:
            failures.append(f"{cid}: duplicate probe text")
        seen_probes.add(case["probe"])
        if case["variant"] not in VALID_VARIANTS:
            failures.append(f"{cid}: unknown variant {case['variant']}")
        if case["tripletId"] != case["rubricIds"][0]:
            failures.append(f"{cid}: tripletId {case['tripletId']} != primary rubric id {case['rubricIds'][0]}")
        if len(case.get("falsifies", "")) <= 10:
            failures.append(f"{cid}: missing or trivial falsifies")
        unknown = sorted(set(case["rubricIds"]) - rubric_ids)
        if unknown:
            failures.append(f"{cid}: unknown rubric ids {unknown}")
        if not case["sourceSeqs"]:
            failures.append(f"{cid}: no source seq")
        else:
            rubric_seqs = {seq for rid in case["rubricIds"] if rid in rubric_ids for item_list in ("anchors", "instincts", "gates", "negativeControls") for item in rubric[item_list] if item["id"] == rid for seq in item["sourceSeqs"]}
            for seq in case["sourceSeqs"]:
                if not span["start"] <= seq <= span["end"]:
                    failures.append(f"{cid}: source seq {seq} outside evaluated range")
                elif seq not in rubric_seqs:
                    failures.append(f"{cid}: source seq {seq} not cited by any of its rubric ids")
        for field in ENUM_FIELDS:
            value = case["expected"].get(field)
            if isinstance(value, str) and not value:
                failures.append(f"{cid}: empty enum value for {field}")

    # --- triplet completeness and exception accounting ---------------------
    primary_variants: dict[str, set[str]] = {}
    covering_variants: dict[str, set[str]] = {}
    for case in cases["cases"]:
        primary_variants.setdefault(case["rubricIds"][0], set()).add(case["variant"])
        for rid in case["rubricIds"]:
            covering_variants.setdefault(rid, set()).add(case["variant"])
    full = {rid for rid, variants in primary_variants.items() if variants == VALID_VARIANTS}
    exceptions = cases.get("coverageExceptions", [])
    exception_ids = {row["rubricId"] for row in exceptions}
    for row in exceptions:
        rid = row["rubricId"]
        if rid not in rubric_ids:
            failures.append(f"{session.name}: exception for unknown rubric id {rid}")
        if len(row.get("reason", "")) <= 30:
            failures.append(f"{session.name}:{rid}: exception reason too short to be a derivation")
        actual = sorted(covering_variants.get(rid, set()))
        if sorted(row.get("variantsPresent", [])) != actual:
            failures.append(f"{session.name}:{rid}: variantsPresent {row.get('variantsPresent')} != covering variants {actual}")
        if rid in full:
            failures.append(f"{session.name}:{rid}: exception recorded although the primary triplet is complete")
    uncovered = sorted(rid for rid in rubric_ids if rid not in full and rid not in exception_ids)
    if uncovered:
        failures.append(f"{session.name}: rubric ids without full triplet or exception: {uncovered}")
    for rid in sorted(exception_ids - rubric_ids):
        failures.append(f"{session.name}: unknown exception id {rid}")

    # --- coverage counters are derived, not authored -----------------------
    coverage = cases.get("coverage", {})
    derived = {
        "rubricItems": len(rubric_ids),
        "cases": len(cases["cases"]),
        "completeTriplets": len(full),
        "exceptions": len(exceptions),
    }
    for key, value in derived.items():
        if coverage.get(key) != value:
            failures.append(f"{session.name}: coverage.{key} authored {coverage.get(key)} != derived {value}")

    # --- promotable is an evidence claim, never a default ------------------
    if cases.get("status") not in VALID_STATUSES:
        failures.append(f"{session.name}: unknown status {cases.get('status')}")
    quality_exceptions = len(exceptions) > 0
    if cases.get("promotable") is True:
        if quality_exceptions or len(full) < len(rubric_ids):
            failures.append(f"{session.name}: promotable while coverage is incomplete")
        if baseline_kind == "pre-threshold-surface":
            failures.append(f"{session.name}: promotable without any baseline checkpoint")
        if cases.get("promotionBlockers"):
            failures.append(f"{session.name}: promotable while blockers are recorded")
    elif not cases.get("promotionBlockers"):
        failures.append(f"{session.name}: non-promotable fixture must record its promotion blockers")


def event_text(events: list[dict[str, Any]]) -> str:
    """All textual payload of the recording: message contents, tool results, arguments."""
    parts: list[str] = []

    def walk(node: Any) -> None:
        if isinstance(node, str):
            parts.append(node)
        elif isinstance(node, dict):
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    for event in events:
        walk(event.get("data"))
    return "\n".join(parts)


def check_expected_grounding(session: Path, cases: dict[str, Any], events: list[dict[str, Any]], failures: list[str]) -> None:
    """Every exact_* expected value must appear verbatim in the frozen recording.

    Expected tuples are recall targets, not authored text: a value the recording
    never contained would grade the fixture's own invention, not compaction
    fidelity. Probes are situational and exempt; only the graded exact_* slots
    are checked.
    """
    text = event_text(events)
    span = cases["evaluatedRange"]
    for case in cases["cases"]:
        for field, slot in case["expected"].items():
            if not field.startswith("exact_") or not isinstance(slot, dict):
                continue
            for value in slot.get("values", []):
                if value not in text:
                    failures.append(f"{case['id']}: {field} value {value[:60]!r} not verbatim in recording")
        for seq in case["sourceSeqs"]:
            if not span["start"] <= seq <= span["end"]:
                failures.append(f"{case['id']}: source seq {seq} outside case evaluated range")


def check_hashes(session: Path, manifest: dict[str, Any], failures: list[str]) -> None:
    recording = EVIDENCE / session.name / "session.v4.jsonl.zstd"
    if not recording.is_file():
        failures.append(f"{session.name}: frozen recording missing")
        return
    actual = sha256(recording)
    if actual != manifest["recordingSha256"]:
        failures.append(f"{session.name}: recording hash mismatch")
    source = Path(manifest["source"]["path"])
    if source.is_file() and sha256(source) != actual:
        failures.append(f"{session.name}: frozen recording differs from source")
    if manifest["baseline"].get("summarySha256"):
        summary = EVIDENCE / session.name / "baseline-summary.md"
        if not summary.is_file() or sha256(summary) != manifest["baseline"]["summarySha256"]:
            failures.append(f"{session.name}: baseline summary hash mismatch")


def check_counts(session: Path, manifest: dict[str, Any], failures: list[str]) -> None:
    recording = EVIDENCE / session.name / "session.v4.jsonl.zstd"
    span = manifest["evaluatedRange"]
    actual = project_counts(recording, span["start"], span["end"])
    expected = {
        "cards": manifest["counts"]["cards"],
        "turnOutline": manifest["counts"]["turnOutlineEntries"],
        "shadowedRouteTokens": manifest["counts"]["shadowedRouteTokens"],
        "cardsWithErrors": manifest["counts"]["cardsWithErrors"],
        "cardTokenEstimate": manifest["counts"]["cardTokenEstimate"],
    }
    for key, value in expected.items():
        if actual[key] != value:
            failures.append(f"{session.name}: {key} manifest {value} projector {actual[key]}")


def validate_session(session: Path, failures: list[str]) -> None:
    manifest = load_json(session / "manifest.json")
    rubric = load_json(session / "rubric.json")
    cases = load_json(session / "l2-cases.json")
    if manifest["sessionId"] != session.name or rubric["sessionId"] != session.name or cases["sessionId"] != session.name:
        failures.append(f"{session.name}: session id mismatch")
    if rubric["evaluatedRange"] != manifest["evaluatedRange"] or cases["evaluatedRange"] != manifest["evaluatedRange"]:
        failures.append(f"{session.name}: evaluated range mismatch")
    evidence_name = "source-evidence.md" if manifest["archetype"] == "interactive-web-tui-coding" else "rubric-evidence.md"
    evidence_path = EVIDENCE / session.name / evidence_name
    if not evidence_path.is_file() or sha256(evidence_path) != rubric.get("evidenceSha256"):
        failures.append(f"{session.name}: evidence hash mismatch")
    evidence = EVIDENCE / session.name
    tracked = [session / "manifest.json", session / "rubric.json", session / "l2-cases.json"]
    detailed = [path for path in evidence.glob("*.md")]
    check_secret_literals(tracked + detailed, failures)
    check_banned_literals(tracked, failures)
    check_hashes(session, manifest, failures)
    recording = evidence / "session.v4.jsonl.zstd"
    if recording.is_file():
        events = recording_events(recording)
        check_archetype(manifest, events, failures)
        check_coverage(session, manifest, rubric, cases, events, failures)
        check_expected_grounding(session, cases, events, failures)
        check_counts(session, manifest, failures)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sessions", nargs="*", type=Path)
    args = parser.parse_args()
    sessions = args.sessions or sorted(path for path in FIXTURES.iterdir() if path.is_dir())
    failures: list[str] = []
    for session in sessions:
        validate_session(session, failures)
    if failures:
        print("\n".join(failures))
        return 1
    print(f"validated {len(sessions)} held-out fixtures")
    return 0


if __name__ == "__main__":
    sys.exit(main())
