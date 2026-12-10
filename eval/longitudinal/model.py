"""Typed, dependency-free records for offline longitudinal analysis.

The analyzer consumes recorded events only.  It has no model client and never
turns a replay receipt into evidence about a production onto-compact run.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from enum import StrEnum
from typing import Any

NOT_MEASURED = "NOT_MEASURED"


class UsageSemantics(StrEnum):
    """The two wire conventions supported by the normalizer.

    DSH/Anthropic reports uncached input separately from cache reads.  The
    replay/OpenAI-style shim reports cache reads inside total prompt input.
    Callers must select one; guessing from magnitudes is deliberately forbidden.
    """

    DSH_ANTHROPIC = "dsh_anthropic"
    REPLAY_PROMPT_INCLUSIVE = "replay_prompt_inclusive"


@dataclass(frozen=True)
class NormalizedUsage:
    semantics: str
    uncached_input_tokens: int
    cache_read_tokens: int
    total_input_tokens: int
    output_tokens: int
    cache_write_tokens: int = 0
    cache_read_reported: bool = False

    @property
    def cache_read_ratio(self) -> float | None:
        if not self.cache_read_reported or self.total_input_tokens <= 0:
            return None
        return self.cache_read_tokens / self.total_input_tokens


@dataclass(frozen=True)
class RecordedEvent:
    """A session event with stable source location and raw payload."""

    session_id: str
    seq: int
    event_type: str
    time_ms: int | None
    data: dict[str, Any]
    source: str
    line: int
    turn: int | None = None
    raw: dict[str, Any] = field(default_factory=dict, compare=False)

    def to_dict(self) -> dict[str, Any]:
        # Raw message bodies are intentionally not serialized into reports.
        value = asdict(self)
        value.pop("raw", None)
        value.pop("data", None)
        return value


@dataclass(frozen=True)
class Compaction:
    session_id: str
    compaction_id: str
    seq: int
    turn: int | None
    time_ms: int | None
    shadowed_seqs: frozenset[int]
    shadowed_range: tuple[int, int] | None
    producer: str = "dsh-basic"


@dataclass(frozen=True)
class ResourceAccess:
    """A deterministic read/recall/edit observation, not proof of causation."""

    resource: str
    kind: str
    seq: int
    turn: int | None
    tool: str
    nested: bool
    session_id: str
    requested_seqs: tuple[int, ...] = ()


@dataclass(frozen=True)
class IngestIssue:
    severity: str
    kind: str
    source: str
    line: int | None
    detail: str


def not_measured(reason: str, **extra: Any) -> dict[str, Any]:
    """Consistent explicit missing-measurement shape used in JSON reports."""

    return {"status": NOT_MEASURED, "reason": reason, **extra}
