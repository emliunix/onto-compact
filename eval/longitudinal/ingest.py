"""JSONL/zstd ingestion, duplicate suppression, and compaction extraction."""
from __future__ import annotations

import hashlib
import json
import subprocess
from pathlib import Path
from typing import Any, Iterable, Iterator

from .model import Compaction, IngestIssue, RecordedEvent


def iter_jsonl_text(path: str | Path) -> Iterator[tuple[int, str]]:
    """Yield source lines without creating an uncompressed temporary file."""

    path = Path(path)
    if path.suffix == ".zstd":
        proc = subprocess.Popen(
            ["zstd", "-dc", str(path)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        assert proc.stdout is not None
        try:
            for number, line in enumerate(proc.stdout, 1):
                yield number, line
        finally:
            proc.stdout.close()
            stderr = proc.stderr.read() if proc.stderr is not None else ""
            if proc.stderr is not None:
                proc.stderr.close()
            code = proc.wait()
            if code:
                raise RuntimeError(f"zstd failed for {path}: {stderr.strip()}")
    else:
        with path.open(encoding="utf-8") as handle:
            for number, line in enumerate(handle, 1):
                yield number, line


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def load_session(path: str | Path) -> tuple[list[RecordedEvent], list[IngestIssue], str]:
    """Load a DSH session and suppress duplicate ``(session, seq, type)`` events.

    Exact and conflicting duplicates are both excluded from aggregation.  A
    conflicting duplicate is a data-quality error rather than silently selecting
    a preferred payload.
    """

    source = str(path)
    events: list[RecordedEvent] = []
    issues: list[IngestIssue] = []
    session_id = Path(source).name.split(".")[0]
    seen: dict[tuple[str, int, str], str] = {}
    current_turn: int | None = None
    for line, text in iter_jsonl_text(path):
        if not text.strip():
            continue
        try:
            raw = json.loads(text)
        except (json.JSONDecodeError, UnicodeError) as exc:
            issues.append(IngestIssue("error", "malformed_jsonl", source, line, str(exc)))
            continue
        if not isinstance(raw, dict):
            issues.append(IngestIssue("error", "malformed_event", source, line, "event is not an object"))
            continue
        if raw.get("type") == "session" and isinstance(raw.get("id"), str):
            session_id = raw["id"]
            continue
        seq = raw.get("seq")
        event_type = raw.get("type")
        if isinstance(seq, bool) or not isinstance(seq, int) or not isinstance(event_type, str):
            issues.append(
                IngestIssue("error", "malformed_event", source, line, "integer seq and string type required")
            )
            continue
        identity = (session_id, seq, event_type)
        fingerprint = hashlib.sha256(
            json.dumps(raw, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
        ).hexdigest()
        if identity in seen:
            kind = "duplicate_event" if seen[identity] == fingerprint else "conflicting_duplicate_event"
            issues.append(IngestIssue("error" if kind.startswith("conflicting") else "warning", kind, source, line, f"seq={seq} type={event_type}"))
            continue
        seen[identity] = fingerprint
        data = raw.get("data") if isinstance(raw.get("data"), dict) else {}
        if event_type == "turn/start" and isinstance(data.get("turn"), int):
            current_turn = data["turn"]
        turn = data.get("turn") if isinstance(data.get("turn"), int) else current_turn
        time_ms = raw.get("time") if isinstance(raw.get("time"), int) else None
        events.append(
            RecordedEvent(session_id, seq, event_type, time_ms, data, source, line, turn, raw)
        )
    events.sort(key=lambda event: (event.seq, event.line))
    return events, issues, session_id


def load_receipts(paths: Iterable[str | Path]) -> tuple[list[dict[str, Any]], list[IngestIssue]]:
    """Read diagnostic receipts, rejecting malformed and duplicate compaction IDs."""

    receipts: list[dict[str, Any]] = []
    issues: list[IngestIssue] = []
    seen: dict[tuple[str, str], str] = {}
    for path in paths:
        source = str(path)
        for line, text in iter_jsonl_text(path):
            if not text.strip():
                continue
            try:
                receipt = json.loads(text)
            except (json.JSONDecodeError, UnicodeError) as exc:
                issues.append(IngestIssue("error", "malformed_receipt", source, line, str(exc)))
                continue
            if not isinstance(receipt, dict):
                issues.append(IngestIssue("error", "malformed_receipt", source, line, "receipt is not an object"))
                continue
            session_id = receipt.get("sessionId")
            compaction_id = receipt.get("compactionId")
            if not isinstance(session_id, str) or not isinstance(compaction_id, str):
                issues.append(
                    IngestIssue("error", "malformed_receipt", source, line, "sessionId and compactionId required")
                )
                continue
            identity = (session_id, compaction_id)
            fingerprint = hashlib.sha256(
                json.dumps(receipt, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
            ).hexdigest()
            if identity in seen:
                kind = "duplicate_receipt" if seen[identity] == fingerprint else "conflicting_duplicate_receipt"
                issues.append(IngestIssue("error" if kind.startswith("conflicting") else "warning", kind, source, line, compaction_id))
                continue
            seen[identity] = fingerprint
            receipts.append(receipt)
    return receipts, issues


def extract_compactions(events: Iterable[RecordedEvent]) -> list[Compaction]:
    """Build compaction anchors from summary/end records without guessing producer."""

    by_id: dict[str, Compaction] = {}
    for event in events:
        if event.event_type not in {"compaction/summary", "compaction/end"}:
            continue
        compaction_id = event.data.get("compactionId")
        if not isinstance(compaction_id, str):
            continue
        producer = event.data.get("producer")
        if not isinstance(producer, str):
            plugin = event.data.get("plugin")
            producer = plugin if isinstance(plugin, str) else "dsh-basic"
        shadowed = event.data.get("shadowedSeqs")
        shadowed_seqs = frozenset(
            seq for seq in shadowed if isinstance(seq, int) and not isinstance(seq, bool)
        ) if isinstance(shadowed, list) else frozenset()
        range_raw = event.data.get("shadowedRange")
        shadowed_range = None
        if isinstance(range_raw, dict) and isinstance(range_raw.get("start"), int) and isinstance(range_raw.get("end"), int):
            shadowed_range = (range_raw["start"], range_raw["end"])
        previous = by_id.get(compaction_id)
        # Summary carries the shadow set; end carries producer/turn on future onto events.
        by_id[compaction_id] = Compaction(
            session_id=event.session_id,
            compaction_id=compaction_id,
            seq=min(previous.seq, event.seq) if previous else event.seq,
            turn=event.turn if event.turn is not None else (previous.turn if previous else None),
            time_ms=event.time_ms if event.time_ms is not None else (previous.time_ms if previous else None),
            shadowed_seqs=shadowed_seqs or (previous.shadowed_seqs if previous else frozenset()),
            shadowed_range=shadowed_range or (previous.shadowed_range if previous else None),
            producer=producer if producer != "dsh-basic" else (previous.producer if previous else producer),
        )
    return sorted(by_id.values(), key=lambda compaction: (compaction.seq, compaction.compaction_id))
