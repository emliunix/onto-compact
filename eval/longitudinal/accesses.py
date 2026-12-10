"""Conservative direct/nested resource-access decoding.

No shell command is executed.  Only recognizable read-like commands and tool
arguments become observations; unrecognized commands are not treated as reads.
"""
from __future__ import annotations

import hashlib
import json
import posixpath
import re
import shlex
from typing import Any, Iterable

from .model import RecordedEvent, ResourceAccess

_READ_TOOLS = {"read", "file_read", "read_file"}
_EDIT_TOOLS = {"edit", "file_edit", "write_file"}
_SESSION_READ_TOOLS = {"session_event_read", "session-event-read"}
_RECALL_MARKERS = ("memory_search", "memory_recall", "memory-recall")
_PATH_RE = re.compile(r"^(?:/|~/|\./|\.\./)")


def _arguments(data: dict[str, Any]) -> dict[str, Any]:
    raw = data.get("arguments")
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return {}


def _path(arguments: dict[str, Any]) -> str | None:
    for key in ("file_path", "filePath", "path"):
        value = arguments.get(key)
        if isinstance(value, str) and value:
            return posixpath.normpath(value[7:] if value.startswith("file://") else value)
    return None


def _path_arg(value: str) -> str | None:
    if _PATH_RE.match(value) and not any(char in value for char in "\n\r\x00"):
        return posixpath.normpath(value[7:] if value.startswith("file://") else value)
    return None


def _shell_segments(command: str) -> list[list[str]]:
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        tokens = list(lexer)
    except ValueError:
        return []
    separators = {";", ";;", "&", "&&", "|", "||", "|&", "(", ")", "{", "}"}
    segments: list[list[str]] = []
    current: list[str] = []
    for token in tokens:
        if token in separators:
            if current:
                segments.append(current)
                current = []
        else:
            current.append(token)
    if current:
        segments.append(current)
    return segments


def _bash_paths(command: str) -> list[str]:
    """Extract only high-confidence content-read paths from shell text."""

    found: list[str] = []
    for segment in _shell_segments(command):
        # Environment assignments do not change the command position.
        while segment and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", segment[0]):
            segment = segment[1:]
        if not segment:
            continue
        for index, token in enumerate(segment[:-1]):
            if token.endswith("/pycat.py") or token == "pycat.py":
                path = _path_arg(segment[index + 1])
                if path:
                    found.append(path)
        executable = posixpath.basename(segment[0])
        args = segment[1:]
        candidates: list[str] = []
        if executable in {"cat", "head", "tail", "less", "more", "nl"}:
            candidates = args
        elif executable == "sed":
            # For sed -n '1,20p' FILE, the script is not a resource.
            skip_script = True
            for arg in args:
                if skip_script and not arg.startswith("-"):
                    skip_script = False
                    continue
                candidates.append(arg)
        elif executable in {"rg", "grep"} and args:
            # The final absolute path is conservative; patterns are never paths.
            candidates = args[-1:]
        for candidate in candidates:
            path = _path_arg(candidate)
            if path:
                found.append(path)
    return list(dict.fromkeys(found))


def _requested_seqs(arguments: dict[str, Any]) -> tuple[int, ...]:
    raw = arguments.get("seqs")
    if isinstance(raw, int) and not isinstance(raw, bool):
        raw = [raw]
    if isinstance(raw, list):
        return tuple(sorted({value for value in raw if isinstance(value, int) and not isinstance(value, bool)}))
    start = arguments.get("startSeq", arguments.get("start_seq"))
    end = arguments.get("endSeq", arguments.get("end_seq"))
    if isinstance(start, int) and isinstance(end, int) and 0 <= start <= end and end - start <= 100_000:
        return tuple(range(start, end + 1))
    return ()


def extract_accesses(events: Iterable[RecordedEvent]) -> list[ResourceAccess]:
    accesses: list[ResourceAccess] = []
    for event in events:
        data = event.data
        if event.event_type in {"tool/call", "tool/ptc-dispatch"}:
            nested = event.event_type == "tool/ptc-dispatch"
            tool = data.get("name") if isinstance(data.get("name"), str) else ""
            arguments = _arguments(data)
            path = _path(arguments)
            if tool in _READ_TOOLS and path:
                accesses.append(ResourceAccess(path, "read", event.seq, event.turn, tool, nested, event.session_id))
            elif tool in _EDIT_TOOLS and path:
                accesses.append(ResourceAccess(path, "edit", event.seq, event.turn, tool, nested, event.session_id))
            elif tool == "bash" and isinstance(arguments.get("command"), str):
                for path in _bash_paths(arguments["command"]):
                    accesses.append(ResourceAccess(path, "read", event.seq, event.turn, tool, nested, event.session_id))
            elif tool in _SESSION_READ_TOOLS or event.event_type == "session/event/read":
                seqs = _requested_seqs(arguments)
                label = f"seqs:{seqs[0]}-{seqs[-1]}" if seqs else "seqs:unspecified"
                accesses.append(ResourceAccess(label, "session_event_read", event.seq, event.turn, tool or "session_event_read", nested, event.session_id, seqs))
            elif any(marker in tool for marker in _RECALL_MARKERS):
                query = arguments.get("query", arguments.get("q", ""))
                digest = hashlib.sha256(str(query).encode()).hexdigest()[:16]
                accesses.append(ResourceAccess(f"memory:{digest}", "recall", event.seq, event.turn, tool, nested, event.session_id))
        elif event.event_type == "session/event/read":
            seqs = _requested_seqs(data)
            label = f"seqs:{seqs[0]}-{seqs[-1]}" if seqs else "seqs:unspecified"
            accesses.append(ResourceAccess(label, "session_event_read", event.seq, event.turn, "session_event_read", False, event.session_id, seqs))
        elif event.event_type == "user/message":
            source = data.get("source")
            kind = source.get("kind") if isinstance(source, dict) else None
            if kind == "recall" or (isinstance(source, dict) and source.get("kind") == "snapshot" and "recall" in str(source.get("name", ""))):
                content = data.get("content")
                digest = hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()[:16]
                accesses.append(ResourceAccess(f"plugin-recall:{digest}", "recall", event.seq, event.turn, "plugin", False, event.session_id))
    return sorted(accesses, key=lambda access: (access.seq, access.resource, access.kind, access.tool))
