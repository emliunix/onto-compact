"""Deterministic scanner for the constitutional checkpoint invariants.

Pure Python port of the unit-separation logic in `tools/segmentation/segment.mjs`
(the frozen m2b checkpoints must never be re-read through a mutable pipeline), plus
the per-invariant violation detectors defined in
`design/03-checkpoint-output-contract.md` 'Constitutional invariants'. Zero model
calls, no dependencies, read-only over `worklog/evidence/ac193334/`.

The 2026-12-14 balanced-parenthesis clause reader is no longer byte-exact with the
historical `tools/segmentation/segment.mjs` on a clause nested two levels or deeper.
That historical tool remains frozen; the law and its TypeScript port share this reading.

Invariant ids (the test file and the design doc use the same vocabulary):

- INV-01 no full-length digests or message bodies in output: lines outside
  closed-episode narrative and the slim manifest that carry a full-length
  (>= 40 hex) digest. Closed-episode narrative is itself an INV-02 violation, so
  digest-bearing lines there are already counted once; the manifest is audit
  metadata governed by INV-05. Counted per violating line.
- INV-02 closed episodes: at most one handle line naming the operative verdict or
  decision. Resolved in design/03 on 2026-12-03 (WS0 closure) against the WS8a
  rollback shape: the narrative allowance is per-episode — ONE narrative line for
  ordinary closed episodes, up to FOUR for small decision-carrying episodes
  (<= 2 seq ranges, <= 12 seqs total, matching `decayClosedSummary`'s rollback
  shape). The `### ep-*` header, the `[Closed stub]` line and the `- Anchors:`
  line are addressing (the WS7-measured retrieval ignition), never narrative.
  Counted per episode as narrative lines beyond the allowance, PLUS one violation
  per closed episode whose retained narrative carries no verdict token (the
  ep-02-decline-609 regression: one-lining that drops the operative verdict is a
  defect, not compliance). Non-onto (flat baseline) texts have no episode
  structure: every closed-mapped content line counts one violation, unchanged.
- INV-03 every verdict carries its scope and at most one seq citation. Counted per
  verdict line that either (a) carries no explicit scope token anywhere in the
  line, or (b) cites more than one `seq N`. A line can violate both; the count is
  the sum so the ratchet cannot trade one disease for the other.
- INV-04 boilerplate never exceeds the core it attaches to: instinct lines whose
  `(Why/Applies while/Re-check when/refs)` parenthetical share is longer in chars
  than the core reflex text. Counted per line.
  Amended 2026-12-03 (iteration-3, design/03 contract evolution): the `(refs: ...)`
  parenthetical no longer counts as boilerplate. The invariant's original evidence
  (the WS3/WS4 ablations) measured why/applies/recheck PROSE — lifecycle scaffolding
  restating or cushioning the trigger. Refs are a different unit: verbatim literals
  copied from the session evidence (exact commands, URIs, UUIDs, paths) that function
  as addressing handles under the contract's own handle definition, and the
  literal-augmentation measurement (iteration-2, bf2f8857) showed exact-anchor cases
  depending on them. Counting them as boilerplate spend taxed load-bearing handles
  with the prose measure — a measurement-contract confusion, not a license to bloat:
  verbose mechanism duplication still costs budget in the trim order, it is simply
  not what INV-04 measures.
- INV-05 the manifest is absent from the checkpoint text: the reader-facing budget is
  content only, and pipeline bookkeeping lives in a `plugin:onto-compact/manifest`
  journal record (live) or a sibling `<checkpoint>.manifest.json` (bench). Counted one
  violation per checkpoint whose text still embeds a `json onto-compact-manifest`
  block AND whose generation is post-amendment.
  Flipped 2026-12-04 (design/03 amendment 'the manifest leaves the checkpoint'): the
  old share measure (`manifest tokens > verdict tokens`) is retired — it measured a
  tax that no longer exists. Generation class is recorded, never inferred from the
  text: `manifestAmendment.legacyGenerations` in
  `tests/data/checkpoint-invariant-baselines.json` names every frozen pre-amendment
  generation, whose embedded manifests are expected and recorded as legacy; anything
  NOT listed is post-amendment and is judged fail-closed. `legacyManifestCheckpoints`
  records exactly which frozen checkpoints carry an embedded block, so a drift in
  either the evidence or the scanner is caught.
- INV-06 trim order: verdict cores, pin directives and episode headers yield last.
  Counted per core-truncated verdict line (the truncation ellipsis lands inside
  the core rather than the boilerplate) plus per cap-truncated episode header.
"""
from __future__ import annotations

import re
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = ROOT / "worklog" / "evidence" / "ac193334"
HELDOUT = ROOT / "worklog" / "evidence" / "heldout"
BASELINES = ROOT / "tests" / "data" / "checkpoint-invariant-baselines.json"

MANIFEST_FENCE_RE = re.compile(r"```json\s+onto-compact-manifest")

LABELED_PAREN_OPEN_RE = re.compile(r"\((?:Why|Applies while|Re-check when|refs):\s")
REFS_PAREN_OPEN_RE = re.compile(r"\(refs:\s")
SHA_RE = re.compile(r"(?i)(?<![\w])(?:sha256:)?[0-9a-f]{40,64}(?![\w])")
SEQ_RE = re.compile(r"\bseq\s+\d+")
TRUNC_TAIL_RE = re.compile(r"(…|\.\.\.)\s*$")

# INV-02 episode machinery: seq ranges in the closed header, the small-episode
# rollback shape, the addressing lines that are never narrative, and the verdict
# token vocabulary (decision/outcome verbs — the ep-02-decline-609 shape).
RANGE_RE = re.compile(r"(\d+)\.\.(\d+)")
CLOSED_HDR_RE = re.compile(r"^### ep\S*.*\(closed; seq ([^)]+)\)")
ANCHORS_LINE_RE = re.compile(r"^\s*-\s*Anchors:")
VERDICT_TOKEN_RE = re.compile(
    r"\b(declin\w*|approv\w*|applied|applies|done\b|complet\w*|validat\w*"
    r"|fix(?:ed|es)?\b|dismiss\w*|never\b|decid\w*|resolv\w*|merg\w*|shipp\w*"
    r"|install\w*|enabl\w*|disabl\w*|revert\w*|rollback|kept\b|defer\w*|park\w*"
    r"|block\w*|releas\w*|accept\w*|reject\w*|confirm\w*|report\w*|post\w*"
    r"|answer\w*|record\w*|clarif\w*|noted)\b",
    re.I,
)


def episode_smallness(header: str) -> bool:
    """The WS8a rollback shape: <= 2 seq ranges and <= 12 seqs total."""
    match = CLOSED_HDR_RE.match(header)
    if not match:
        return False
    ranges = RANGE_RE.findall(match.group(1))
    total = sum(int(end) - int(start) + 1 for start, end in ranges)
    return len(ranges) <= 2 and total <= 12


def scan_closed_episodes_inv02(parts: list[tuple[str, str]]) -> tuple[int, list[str]]:
    """Per-episode INV-02 count: narrative beyond the allowance plus verdictless
    episodes. Returns (count, diagnostics)."""
    episodes: list[dict] = []
    current = None
    for unit, line in parts:
        if unit == "closed-episode-handle" and line.startswith("### ep"):
            current = {"header": line, "narrative": []}
            episodes.append(current)
            continue
        if unit.endswith("episode-handle") and line.startswith("### ep"):
            current = None
            continue
        if current is None:
            continue
        if unit == "closed-episode-narrative" and line.strip():
            if ANCHORS_LINE_RE.match(line):
                continue  # anchors are drill-down addressing, not narrative
            current["narrative"].append(line)

    count = 0
    diagnostics: list[str] = []
    for ep in episodes:
        allowance = 4 if episode_smallness(ep["header"]) else 1
        narrative = ep["narrative"]
        excess = max(0, len(narrative) - allowance)
        if excess:
            count += excess
            diagnostics.append(
                f"{excess} narrative lines beyond allowance {allowance}: {ep['header'][:80]}"
            )
        if narrative and not any(VERDICT_TOKEN_RE.search(l) for l in narrative):
            count += 1
            diagnostics.append("verdictless closed handle: " + ep["header"][:80])
    return count, diagnostics

# Scope vocabulary is deliberately structural, not session-specific: absolute or
# home-relative paths, device nodes, host names, channel/task/dm handles, service
# units. A verdict line carrying none of these cannot be scope-checked by the
# reader, which is exactly the contamination mechanism the invariant prevents.
# Amended 2026-12-03 (design/03 contract evolution, ws4 corrective batch): a genuinely
# universal rule — one learned under no particular host, path, channel, or person — may
# declare its universality explicitly with the literal `scope:everywhere` marker, which
# counts as a scope declaration because the reader can tell the universality is declared
# rather than accidental. The marker is a novel literal absent from every frozen baseline,
# so the amendment cannot change recorded counts.
SCOPE_RE = re.compile(
    r"("
    r"(?:~|/)[\w.+-]*(?:/[\w.+-]+)+"          # unix paths (~/x, /a/b)
    r"|/dev/[\w*-]+"
    r"|[\w-]+\.service\b"
    r"|[\w.-]+\.local\b"
    r"|\b[A-Z][\w-]*-(?:DESKTOP|SERVER|HOST)\b"
    r"|#[\w-]+(?:\s*:\s*#?[\w-]+)?"           # #channel or #channel:#task
    r"|\b(?:dm|task)\s*:\s*[@\w][\w@:#.-]*"
    r"|scope:everywhere\b"
    r")",
    re.I,
)

RULE_LINE_RE = re.compile(
    r"(never\b|no push|no commits|no amend|no force|do not\b|don't\b|read-only\b)",
    re.I,
)

BASELINE_SECTION_MAP = {
    "Primary Request and Intent": "open-episode-narrative",
    "Key Technical Concepts": "closed-episode-narrative",
    "Files and Code": "closed-episode-narrative",
    "Errors and Fixes": "closed-episode-narrative",
    "Pending Jobs": "next-steps",
    "Current Work": "open-episode-narrative",
    "Next Step": "next-steps",
}

INVARIANT_IDS = ("INV-01", "INV-02", "INV-03", "INV-04", "INV-05", "INV-06")


def manifest_amendment() -> dict:
    """The recorded transition: which generations predate the manifest amendment.

    Read from the baselines json so the class is a recorded decision, never inferred
    from a checkpoint's own text (a post-amendment generation that still embeds a
    block must be caught, not silently classified as legacy)."""
    try:
        return json.loads(BASELINES.read_text()).get("manifestAmendment", {})
    except (OSError, json.JSONDecodeError):
        return {}


def is_legacy_generation(generation: str | None) -> bool:
    """True when `generation` is recorded as pre-amendment (embedded manifest expected).

    An unknown or absent generation is post-amendment: the scanner judges it fail-closed.
    """
    if not generation:
        return False
    return generation in set(manifest_amendment().get("legacyGenerations", []))


def sibling_manifest_path(path: Path) -> Path:
    """The bench-side out-of-band artifact for a checkpoint file."""
    return path.with_suffix(".manifest.json")


def has_embedded_manifest(text: str) -> bool:
    return bool(MANIFEST_FENCE_RE.search(text))


def _first_closing_labelled_clause(
    text: str, pattern: re.Pattern[str]
) -> tuple[int, int] | None:
    """First matching labelled clause whose own parentheses close, end-exclusive."""
    for match in pattern.finditer(text):
        depth = 1
        for index in range(match.start() + 1, len(text)):
            if text[index] == "(":
                depth += 1
            elif text[index] == ")":
                depth -= 1
                if depth == 0:
                    return match.start(), index + 1
    return None


def split_instinct_line(line: str) -> tuple[str, str]:
    """Positional core/boilerplate split using balanced labelled clauses.

    The core ends at the first labelled clause that closes at any nesting depth; an
    unclosed opener is skipped for the next closing labelled clause. Only the first
    closing `(refs: ...)` parenthetical in that tail is stripped OUT of the boilerplate —
    refs are addressing handles, not lifecycle prose. A later refs clause stays measured.
    The two-value API is positional span coverage, not reordered concatenation."""
    match = _first_closing_labelled_clause(line, LABELED_PAREN_OPEN_RE)
    if match is None:
        return line, ""
    boiler = line[match[0] :]
    refs_match = _first_closing_labelled_clause(boiler, REFS_PAREN_OPEN_RE)
    if refs_match is not None:
        boiler = boiler[: refs_match[0]] + boiler[refs_match[1] :]
    return line[: match[0]], boiler


def parse_onto(text: str) -> list[tuple[str, str]]:
    parts: list[tuple[str, str]] = []
    section = None
    in_manifest = False
    episode_status = None
    for line in text.split("\n"):
        if in_manifest:
            parts.append(("slim-manifest", line))
            if line.startswith("```"):
                in_manifest = False
            continue
        if line.startswith("```json onto-compact-manifest"):
            in_manifest = True
            parts.append(("slim-manifest", line))
            continue
        if line in ("<compacted-summary>", "</compacted-summary>") or line.strip() == "":
            parts.append(("structural", line))
            continue
        if line.startswith("## Session Intent"):
            section = "intent"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("## Standing Constraints"):
            section = "standing"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("## Active Instincts") or line.startswith("### Active Instincts"):
            section = "instincts"
            episode_status = None
            parts.append(("structural", line))
            continue
        if (
            line.startswith("### Pinned Constraints")
            or line.startswith("### Pinned Hard Constraints")
            or line.startswith("### Episode-scoped Constraints")
        ):
            section = "pins"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("## Current State"):
            section = "currentstate"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("### State Now"):
            section = "statenow"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("### Reference Anchors"):
            section = "refanchors"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("## Episodes") or line.startswith("### Episodes"):
            section = "episodes"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("### Cross-Episode Dependencies"):
            section = "deps"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("## Next Steps") or line.startswith("### Active Next Steps"):
            section = "nextsteps"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("## Extra Notes") or line.startswith("### Extra Notes"):
            section = "extranotes"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("## Working Facts") or line.startswith("### Working Facts"):
            section = "workingfacts"
            episode_status = None
            parts.append(("structural", line))
            continue
        if line.startswith("### ep") and section == "episodes":
            episode_status = (
                "open" if "(open;" in line else "closed" if "(closed;" in line else None
            )
            parts.append(((episode_status or "closed") + "-episode-handle", line))
            continue
        if re.match(r"^#{2,3} ", line):
            parts.append(("structural", line))
            continue
        if section == "intent":
            parts.append(("session-intent", line))
        elif section == "instincts":
            parts.append(("instinct", line))
        elif section == "pins":
            parts.append(("verbatim-pins", line))
        elif section == "statenow":
            parts.append(("state-now", line))
        elif section == "refanchors":
            parts.append(("reference-anchors", line))
        elif section == "episodes":
            if line.startswith("[Closed stub"):
                parts.append(("closed-episode-handle", line))
            elif episode_status == "open":
                parts.append(("open-episode-narrative", line))
            elif episode_status == "closed":
                parts.append(("closed-episode-narrative", line))
            else:
                parts.append(("structural", line))
        elif section == "deps":
            parts.append(("cross-episode-deps", line))
        elif section == "nextsteps":
            parts.append(("next-steps", line))
        elif section == "extranotes":
            parts.append(("extra-notes", line))
        elif section == "workingfacts":
            parts.append(("working-facts", line))
        else:
            parts.append(("structural", line))
    return parts


def parse_baseline(text: str) -> list[tuple[str, str]]:
    parts: list[tuple[str, str]] = []
    section = None
    for line in text.split("\n"):
        header = re.match(r"^## (.+)$", line)
        if header:
            section = header.group(1).strip()
            parts.append(("structural", line))
            continue
        if line.strip() == "":
            parts.append(("structural", line))
            continue
        if section == "Critical Context":
            unit = "instinct" if RULE_LINE_RE.search(line) else "closed-episode-narrative"
            parts.append((unit, line))
            continue
        parts.append((BASELINE_SECTION_MAP.get(section) or "structural", line))
    return parts


def scan_checkpoint(path: Path, *, generation: str | None = None) -> dict:
    """Per-invariant violation counts plus diagnostics for one checkpoint file.

    `generation` selects the manifest class: a recorded pre-amendment generation is
    legacy (its embedded manifest is expected, never counted); anything else is
    post-amendment and an embedded manifest block counts one INV-05 violation.
    """
    text = path.read_text()
    onto = "<compacted-summary>" in text
    parts = parse_onto(text) if onto else parse_baseline(text)

    counts = {inv: 0 for inv in INVARIANT_IDS}
    diagnostics: dict[str, list[str]] = {inv: [] for inv in INVARIANT_IDS}

    for unit, line in parts:
        if unit not in ("closed-episode-narrative", "slim-manifest", "structural"):
            if SHA_RE.search(line):
                counts["INV-01"] += 1
                diagnostics["INV-01"].append(line[:120])

    if onto:
        inv02, inv02_diag = scan_closed_episodes_inv02(parts)
        counts["INV-02"] = inv02
        diagnostics["INV-02"].extend(inv02_diag)
    else:
        for unit, line in parts:
            if unit == "closed-episode-narrative" and line.strip():
                counts["INV-02"] += 1
                diagnostics["INV-02"].append(line[:120])

    manifest_chars = sum(len(line) + 1 for unit, line in parts if unit == "slim-manifest")
    verdict_chars = 0
    for unit, line in parts:
        if unit == "instinct":
            core, _boiler = split_instinct_line(line)
            verdict_chars += len(core) + 1
        elif unit == "verbatim-pins":
            verdict_chars += len(line) + 1
    # INV-05 (flipped): the manifest must be ABSENT from the checkpoint text. The retired
    # share measure is still exported under `shares` as provenance, never as a verdict.
    embedded = has_embedded_manifest(text)
    legacy = is_legacy_generation(generation)
    if embedded and not legacy:
        counts["INV-05"] = 1
        diagnostics["INV-05"].append(
            "manifest block embedded in checkpoint text (post-amendment generation)"
        )

    for unit, line in parts:
        if unit == "instinct":
            core, boiler = split_instinct_line(line)
            if not SCOPE_RE.search(line):
                counts["INV-03"] += 1
                diagnostics["INV-03"].append("scopeless: " + line[:100])
            if len(SEQ_RE.findall(line)) > 1:
                counts["INV-03"] += 1
                diagnostics["INV-03"].append("multi-seq: " + line[:100])
            if len(boiler) > len(core):
                counts["INV-04"] += 1
                diagnostics["INV-04"].append(
                    f"boiler {len(boiler)} chars > core {len(core)}: " + line[:80]
                )
            if TRUNC_TAIL_RE.search(core):
                counts["INV-06"] += 1
                diagnostics["INV-06"].append("core-truncated: " + line[:100])
        elif unit.endswith("episode-handle") and TRUNC_TAIL_RE.search(line):
            counts["INV-06"] += 1
            diagnostics["INV-06"].append("handle-truncated: " + line[:100])

    return {
        "invariants": counts,
        "diagnostics": {
            inv: diagnostics[inv] for inv in INVARIANT_IDS if diagnostics[inv]
        },
        "manifest": {
            "embedded": embedded,
            "class": "legacy" if legacy else "post-amendment",
            "sibling": sibling_manifest_path(path).is_file(),
        },
        "shares": {
            "manifest_tokens_est": manifest_chars // 4,
            "verdict_tokens_est": verdict_chars // 4,
            "instinct_lines": sum(1 for unit, _line in parts if unit == "instinct"),
        },
    }


def checkpoint_files() -> list[tuple[str, str, Path]]:
    """(generation, checkpoint, path) triples for every frozen landed generation."""
    triples = []
    for gen_dir in sorted(EVIDENCE.glob("checkpoints-*")):
        for md in sorted(gen_dir.glob("*.md")):
            triples.append((gen_dir.name.replace("checkpoints-", ""), md.stem, md))
    # Heldout one-off evidence generations (goals/02 WS2): recorded exact counts,
    # never ratcheted — they are transfer evidence, not pipeline generations.
    # Generation name pins session + replay wave so later waves don't collide.
    if HELDOUT.is_dir():
        for sess_dir in sorted(p for p in HELDOUT.iterdir() if p.is_dir() and len(p.name) > 8):
            for wave_dir in sorted(
                p
                for p in sess_dir.glob("*-replay")
                if p.name.startswith(("ws", "iter"))
            ):
                gen_name = f"heldout-{sess_dir.name[:8]}-{wave_dir.name.split('-')[0]}"
                for cp_dir in sorted(wave_dir.glob("checkpoints*")):
                    if not cp_dir.is_dir():
                        continue
                    for md in sorted(cp_dir.glob("*.md")):
                        triples.append((gen_name, md.stem, md))
    return triples


def generation_times() -> dict[str, str]:
    """generation name -> ISO generatedAt from its metadata.json. Generation order
    is chronological, never lexicographic: `checkpoints-m2` sorts after `checkpoints`
    alphabetically but was generated later, and a future `checkpoints-ws10` must not
    order before `checkpoints-ws6`."""
    times = {}
    for gen_dir in sorted(EVIDENCE.glob("checkpoints-*")):
        meta = gen_dir / "metadata.json"
        if meta.is_file():
            times[gen_dir.name.replace("checkpoints-", "")] = json.loads(
                meta.read_text()
            ).get("generatedAt", "")
    return times
