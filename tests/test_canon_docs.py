"""Canon pairing (project skeleton): every P-<pkg>-NN property a package claims has a
row in its verification.md naming a runnable pytest node id, and every named node id
resolves. Discovers packages from docs/modules/*."""
from __future__ import annotations

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PACKAGES = sorted(p.name for p in (ROOT / "docs" / "modules").iterdir() if p.is_dir())


def properties(pkg: str) -> set[str]:
    text = (ROOT / "docs" / "modules" / pkg / "properties.md").read_text()
    ids = set(re.findall(r"P-[a-z-]+-\d+", text))
    assert ids, f"{pkg} properties.md lists no P-id"
    return ids


def verification_rows(pkg: str) -> str:
    return (ROOT / "docs" / "modules" / pkg / "verification.md").read_text()


@pytest.mark.parametrize("pkg", PACKAGES)
def test_every_property_has_a_verification_row(pkg):
    missing = properties(pkg) - set(re.findall(r"P-[a-z-]+-\d+", verification_rows(pkg)))
    assert not missing, f"{pkg}: no verification row for {sorted(missing)}"


@pytest.mark.parametrize("pkg", PACKAGES)
def test_every_row_names_a_runnable_check(pkg):
    for line in verification_rows(pkg).splitlines():
        if not re.match(r"\| P-[a-z-]+-\d+", line):
            continue
        if "no automated check" in line:
            continue
        assert re.search(r"`tests/[a-z_0-9]+\.py::[a-z_0-9]+`", line), \
            f"{pkg}: row cites no runnable node id: {line[:80]}"


@pytest.mark.parametrize("pkg", PACKAGES)
def test_named_node_ids_exist(pkg):
    for match in re.finditer(r"`(tests/[a-z_0-9]+\.py)(?::([a-z_0-9]+))?`", verification_rows(pkg)):
        file, test = match.group(1), match.group(2)
        path = ROOT / file
        assert path.is_file(), f"{pkg}: {file} does not exist"
        if test is not None:
            assert re.search(rf"^def {re.escape(test)}\(", path.read_text(), re.M), \
                f"{pkg}: {file} defines no test {test}"


KINDS = ("contract", "model", "properties", "verification")


@pytest.mark.parametrize("pkg", PACKAGES)
@pytest.mark.parametrize("kind", KINDS)
def test_title_is_exactly_the_package_and_kind(pkg, kind):
    """The first line names the document and nothing else; a title fused with body text
    hides the first section from every check."""
    first = (ROOT / "docs" / "modules" / pkg / f"{kind}.md").read_text().split("\n", 1)[0]
    assert first == f"# {pkg} — {kind}", f"{pkg}/{kind}.md title: {first!r}"


# Design 24: LLM output transport is distinct from the record built after parsing.
OUTPUT_TRANSPORT_DEFINITIONS = ROOT / "docs" / "tech-inventory.md"
CURRENT_OUTPUT_TRANSPORT = ROOT / "docs" / "modules" / "pipeline" / "model.md"
ADAPTER_OUTPUT_TRANSPORT = ROOT / "docs" / "modules" / "dsh-plugin" / "model.md"
OUTPUT_TRANSPORT_CANON = (
    ROOT / "docs" / "principles.md",
    OUTPUT_TRANSPORT_DEFINITIONS,
    ROOT / "docs" / "architecture.md",
    ROOT / "docs" / "index.md",
    CURRENT_OUTPUT_TRANSPORT,
    ROOT / "docs" / "modules" / "pipeline" / "contract.md",
    ADAPTER_OUTPUT_TRANSPORT,
)


def _transport_definition(text: str, term: str) -> str:
    match = re.search(
        rf"(?ms)^- \*\*{re.escape(term)}:\*\*(.*?)(?=^- \*\*|\Z)",
        text,
    )
    assert match is not None, f"missing {term} definition"
    return match.group(0)


def _assert_output_transport_definitions(text: str) -> None:
    serialized = _transport_definition(text, "Serialized structured text")
    for pattern in (
        r"\bJSON\b",
        r"\bS-expressions?\b",
        r"\bassistant text\b",
        r"\bpars(?:e|es|ed|ing)\b",
        r"\bafterward\b",
    ):
        assert re.search(pattern, serialized, re.I), \
            f"serialized structured text definition lacks {pattern}"

    guarded = _transport_definition(text, "Schema-guarded tool output")
    for pattern in (
        r"\bdedicated output tool\b",
        r"\binvok(?:e|es|ed|ing)\b",
        r"\barguments?\b",
        r"\bschema\b",
        r"\bassistant text\b",
    ):
        assert re.search(pattern, guarded, re.I), \
            f"schema-guarded tool output definition lacks {pattern}"


def _sentences(text: str) -> list[str]:
    return re.split(r"(?<=[.;])\s+", re.sub(r"\s+", " ", text))


def _negated_before(sentence: str, match_start: int, previous_end: int) -> bool:
    window = sentence[max(previous_end, match_start - 60):match_start]
    return re.search(
        r"\b(?:not|no|never|without)\b|\brather than\b|\binstead of\b|\bdo not\b|\bdoes not\b",
        window,
        re.I,
    ) is not None


def _assert_no_affirmative_schema_guarded_claim(text: str) -> None:
    """A later denial does not license an affirmative claim about the current transport."""
    for sentence in _sentences(text):
        if re.search(r"T2-Steer|steering-t2|\bT3\b|\bT4\b", sentence) is None:
            continue
        previous_end = 0
        for match in re.finditer(r"schema-guarded", sentence, re.I):
            assert _negated_before(sentence, match.start(), previous_end), (
                "current T2-Steer or T3/T4 authoring described as schema-guarded tool output"
            )
            previous_end = match.end()


def _assert_current_output_transport(text: str) -> None:
    normalized = re.sub(r"\s+", " ", text)
    assert re.search(
        r"warm `T2-Steer`.*?`T3`/`T4` authoring.*?serialized structured text",
        normalized,
        re.I,
    ), "current T2-Steer and T3/T4 serialized structured text distinction is absent"
    assert re.search(
        r"parseSteeringKnobsResponse`? parses (?:the )?response text",
        normalized,
    ), "the steering parser's response-text input is absent"
    assert re.search(
        r"Pass 0.*?Pass 2.*?same .*?pattern",
        normalized,
        re.I,
    ), "Pass 0 and Pass 2 are not attached to the same parse-after-text pattern"
    assert re.search(
        r"do not use (?:a )?dedicated schema-guarded output tools?",
        normalized,
        re.I,
    ), "current authoring is not distinguished from a dedicated output tool"
    _assert_no_affirmative_schema_guarded_claim(text)


def _assert_adapter_output_transport(text: str) -> None:
    normalized = re.sub(r"\s+", " ", text)
    assert "LlmGenerateResponse" in normalized
    assert re.search(r"\btext\b.*?\bno tool-call field\b", normalized), \
        "the response surface is not identified as text without a tool-call field"
    assert re.search(r"joins only .*?`text` blocks", normalized), \
        "the live adapter's text-only block assembly is absent"
    previous_end = 0
    for match in re.finditer(r"tool-call field", normalized, re.I):
        assert _negated_before(normalized, match.start(), previous_end), (
            "text-only response surface described as a tool-call field"
        )
        previous_end = match.end()


def _assert_no_unqualified_typed_output_mechanism(text: str, source: str) -> None:
    for paragraph in re.split(r"\n\s*\n", text):
        collapsed = re.sub(r"\s+", " ", paragraph)
        found = False
        for match in re.finditer(r"\btyped output\b", collapsed, re.I):
            found = True
            prefix = collapsed[max(0, match.start() - 40):match.start()]
            assert re.search(r"\bunqualified\s+`?\s*$", prefix, re.I), (
                f"{source}: unqualified 'typed output' presented as a mechanism"
            )
        if found:
            assert re.search(r"\bambiguous\b|\bmust not\b|\bdo not\b", collapsed, re.I), (
                f"{source}: unqualified 'typed output' presented as a mechanism"
            )


def test_llm_output_transport_definitions():
    _assert_output_transport_definitions(OUTPUT_TRANSPORT_DEFINITIONS.read_text())


def test_current_llm_output_transport_is_serialized_structured_text():
    _assert_current_output_transport(CURRENT_OUTPUT_TRANSPORT.read_text())
    _assert_adapter_output_transport(ADAPTER_OUTPUT_TRANSPORT.read_text())
    for path in OUTPUT_TRANSPORT_CANON:
        _assert_no_affirmative_schema_guarded_claim(path.read_text())


def test_current_canon_rejects_unqualified_typed_output_as_a_mechanism():
    for path in OUTPUT_TRANSPORT_CANON:
        _assert_no_unqualified_typed_output_mechanism(path.read_text(), str(path))


@pytest.mark.parametrize("term", ["Serialized structured text", "Schema-guarded tool output"])
def test_seeded_transport_definition_removal_is_caught(term):
    original = OUTPUT_TRANSPORT_DEFINITIONS.read_text()
    mutated, count = re.subn(
        rf"(?ms)^- \*\*{re.escape(term)}:\*\*.*?(?=^- \*\*|\Z)",
        "",
        original,
    )
    assert count >= 1, f"seed could not remove the {term} definition"
    with pytest.raises(AssertionError, match=rf"missing {re.escape(term)} definition"):
        _assert_output_transport_definitions(mutated)


def test_seeded_current_transport_removal_is_caught():
    original = CURRENT_OUTPUT_TRANSPORT.read_text()
    mutated, count = re.subn(
        r"serialized structured text",
        "structured text",
        original,
        count=1,
        flags=re.I,
    )
    assert count == 1, "seed could not remove the current-transport distinction"
    with pytest.raises(AssertionError, match="serialized structured text distinction is absent"):
        _assert_current_output_transport(mutated)


def test_seeded_affirmative_schema_guarded_claim_is_caught():
    seeded = (
        "Warm `T2-Steer` uses schema-guarded tool output. "
        "They do not use a dedicated schema-guarded output tool."
    )
    with pytest.raises(AssertionError, match="described as schema-guarded tool output"):
        _assert_no_affirmative_schema_guarded_claim(seeded)


def test_seeded_tool_call_surface_claim_is_caught():
    seeded = (
        "The live adapter returns `LlmGenerateResponse` with a tool-call field. "
        "It also returns `LlmGenerateResponse` with `text` and no tool-call field; "
        "it joins only `text` blocks."
    )
    with pytest.raises(AssertionError, match="described as a tool-call field"):
        _assert_adapter_output_transport(seeded)


@pytest.mark.parametrize(
    "seeded",
    [
        "The current pipeline uses typed output.",
        "Current warm `T2-Steer` emits typed\noutput as its transport.",
        "Unqualified typed output is ambiguous and must not be used, but the mechanism is typed output.",
    ],
)
def test_seeded_unqualified_typed_output_mechanism_is_caught(seeded):
    with pytest.raises(AssertionError, match="presented as a mechanism"):
        _assert_no_unqualified_typed_output_mechanism(seeded, "seeded-canon.md")
