#!/usr/bin/env python3
"""Reproducible one-factor cache A/B harness for a recorded DSH session.

Offline planning is the default. Live transport exists only for the explicitly deferred
``run --live`` command; this module never performs a preflight or an implicit request.
Tracked source contains no recorded session text: the private fixture is loaded at runtime.
"""
from __future__ import annotations

import argparse
import copy
import datetime as dt
import hashlib
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

HARNESS_VERSION = "1.0.0"
MAX_VARIANTS = 8
MAX_MEASURED_REPETITIONS = 2
WARM_UPS_PER_VARIANT = 1
MAX_TOTAL_REQUESTS = 24
CONCURRENCY = 1
MAX_RETRIES = 0
MAX_OUTPUT_TOKENS = 16
DEFERRED_LIVE_MODEL = "cursor/grok-4.7@256k"
VARIANT_ORDER = (
    "control",
    "reasoning_change",
    "tools_change",
    "system_change",
    "earlier_tool_result_prune",
    "interior_cut",
    "suffix_append",
    "route_change",
)
CHANGED_SECTION = {
    "control": "none",
    "reasoning_change": "reasoning_effort",
    "tools_change": "tools",
    "system_change": "system",
    "earlier_tool_result_prune": "prefix_messages",
    "interior_cut": "prefix_messages",
    "suffix_append": "suffix",
    "route_change": "model",
}
NOT_MEASURED = "NOT_MEASURED"


class HarnessError(ValueError):
    """Invalid manifest, schedule, fixture, or live gate."""


@dataclass
class BaseRequest:
    body: dict[str, Any]
    prefix_messages: list[dict[str, Any]]
    prefix_seqs: list[int | None]
    suffix_messages: list[dict[str, Any]]
    prefix_projection: dict[str, Any]


@dataclass
class PreparedRequest:
    variant: str
    changed_section: str
    body: dict[str, Any]
    body_bytes: bytes
    prefix_projection: dict[str, Any]
    prefix_bytes: bytes
    prefix_seqs: list[int | None]
    prefix_message_count: int
    suffix_message_count: int

    @property
    def request_sha256(self) -> str:
        return sha256_bytes(self.body_bytes)

    @property
    def prefix_sha256(self) -> str:
        return sha256_bytes(self.prefix_bytes)

    def plan_record(self, *, offline: bool) -> dict[str, Any]:
        record: dict[str, Any] = {
            "variant": self.variant,
            "changedSection": self.changed_section,
            "requestSha256": self.request_sha256,
            "prefixSha256": self.prefix_sha256,
            "requestBytes": len(self.body_bytes),
            "prefixBytes": len(self.prefix_bytes),
            "prefixMessages": self.prefix_message_count,
            "suffixMessages": self.suffix_message_count,
            "maxOutputTokens": self.body.get("max_tokens"),
            "model": self.body.get("model"),
        }
        if offline:
            record.update(
                {
                    "status": "NOT_RUN_OFFLINE",
                    "cacheReadRatio": NOT_MEASURED,
                    "mechanismVerdict": NOT_MEASURED,
                    "warmUp": {"status": NOT_MEASURED},
                    "measured": [],
                }
            )
        return record


@dataclass(frozen=True)
class HttpResponse:
    status: int
    body: bytes


@dataclass
class ProbeResult:
    phase: str
    repetition: int | None
    http_status: int | None
    latency_ms: int
    request_sha256: str
    finish_reason: str | None = None
    response_model: str | None = None
    usage: dict[str, Any] | None = None
    error: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "phase": self.phase,
            "repetition": self.repetition,
            "httpStatus": self.http_status,
            "latencyMs": self.latency_ms,
            "requestSha256": self.request_sha256,
            "finishReason": self.finish_reason,
            "responseModel": self.response_model,
            "usage": self.usage,
            "error": self.error,
        }
        return out


Transport = Callable[[str, dict[str, str], bytes, float], HttpResponse]
Clock = Callable[[], dt.datetime]


def canonical_json_bytes(value: Any) -> bytes:
    """Canonical request/digest bytes: sorted keys, tight separators, UTF-8, no ASCII folding."""
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def parse_instant(value: str) -> dt.datetime:
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (TypeError, ValueError) as exc:
        raise HarnessError(f"Invalid ISO instant: {value!r}") from exc
    if parsed.tzinfo is None:
        raise HarnessError(f"Instant must include a timezone: {value!r}")
    return parsed.astimezone(dt.timezone.utc)


def load_manifest(path: Path) -> dict[str, Any]:
    try:
        manifest = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise HarnessError(f"Cannot read manifest {path}: {exc}") from exc
    if manifest.get("schemaVersion") != 1:
        raise HarnessError("Unsupported cache A/B manifest schemaVersion")
    guards = manifest.get("costGuards", {})
    expected = {
        "maxVariants": MAX_VARIANTS,
        "maxMeasuredRepetitions": MAX_MEASURED_REPETITIONS,
        "warmUpsPerVariant": WARM_UPS_PER_VARIANT,
        "maxTotalRequests": MAX_TOTAL_REQUESTS,
        "concurrency": CONCURRENCY,
        "maxRetries": MAX_RETRIES,
        "ttlSleeps": False,
        "livePreflight": False,
    }
    for key, value in expected.items():
        if guards.get(key) != value:
            raise HarnessError(f"Manifest cost guard {key} must be {value!r}")
    fixture = manifest.get("fixture", {})
    if fixture.get("applyPrunes") is not False:
        raise HarnessError("The full-live baseline must preserve unpruned originals")
    if not isinstance(fixture.get("sha256"), str) or len(fixture["sha256"]) != 64:
        raise HarnessError("Fixture SHA-256 is required")
    if manifest.get("probe", {}).get("maxOutputTokens") != MAX_OUTPUT_TOKENS:
        raise HarnessError(f"Probe maxOutputTokens must be {MAX_OUTPUT_TOKENS}")
    parse_instant(manifest["live"]["notBefore"])
    default_variants = manifest.get("defaultVariants")
    if default_variants != list(VARIANT_ORDER[:-1]):
        raise HarnessError("Default variants must be the seven ordered non-route variants")
    deferred = manifest.get("deferredLive")
    if not isinstance(deferred, dict):
        raise HarnessError("deferredLive metadata is required")
    if deferred.get("model") != DEFERRED_LIVE_MODEL or str(deferred.get("model", "")).startswith("auto/"):
        raise HarnessError(f"Deferred live model must be explicit {DEFERRED_LIVE_MODEL}")
    if deferred.get("variants") != ["control", "reasoning_change", "tools_change", "system_change"]:
        raise HarnessError("Deferred live variants must be the four config arms")
    if deferred.get("repetitions") != MAX_MEASURED_REPETITIONS:
        raise HarnessError("Deferred live repetitions must be 2")
    return manifest


def repo_root_for_manifest(manifest_path: Path) -> Path:
    return manifest_path.resolve().parents[2]


def safe_output_path(root: Path, output: Path) -> Path:
    resolved = output.resolve()
    evidence_root = (root / "worklog/evidence/cache-ab").resolve()
    if resolved != evidence_root and evidence_root not in resolved.parents:
        raise HarnessError("Output must stay under worklog/evidence/cache-ab/")
    return resolved


def _message_for_event(event: dict[str, Any]) -> dict[str, Any] | None:
    data = event.get("data")
    if not isinstance(data, dict):
        return None
    candidate = data.get("message") if isinstance(data.get("message"), dict) else data
    content = candidate.get("content")
    if not isinstance(content, list):
        return None
    role = candidate.get("role")
    if role not in {"system", "developer", "user", "assistant", "tool"}:
        role = {
            "system/message": "system",
            "developer/message": "developer",
            "assistant/message": "assistant",
            "tool/result": "tool",
            "user/message": "user",
        }.get(event.get("type"), "user")
    message: dict[str, Any] = {"role": role, "content": content}
    if candidate.get("toolCallId") is not None:
        message["toolCallId"] = candidate["toolCallId"]
    return message


def reconstruct_surface(
    events: Iterable[dict[str, Any]], *, up_to_seq: int
) -> tuple[list[tuple[int, dict[str, Any]]], dict[str, Any]]:
    """Project full live surface, skipping prune stubs and preserving their originals."""
    surface: dict[int, dict[str, Any]] = {}
    order: list[int] = []
    latest_header: dict[str, Any] | None = None
    for event in events:
        seq = event.get("seq")
        if not isinstance(seq, int):
            continue
        if seq > up_to_seq:
            break
        event_type = event.get("type")
        data = event.get("data") if isinstance(event.get("data"), dict) else {}
        if event_type == "request/header" and isinstance(data.get("header"), dict):
            latest_header = data["header"]
            continue
        if event_type == "compaction/summary":
            shadowed = data.get("shadowedSeqs", [])
            if isinstance(shadowed, list):
                for source in shadowed:
                    if isinstance(source, int):
                        surface.pop(source, None)
            continue
        if event_type == "compaction/prune":
            continue
        # Dict markers such as {"op":"replace","startSeq","endSeq"} are fork/seed
        # annotations. The DSH projector compares surfaceOp to the strings append/replace
        # and ignores those objects; hashing them would also raise.
        surface_op = event.get("surfaceOp")
        if not isinstance(surface_op, str) or surface_op not in {"append", "replace"}:
            continue
        sources = event.get("sourceEventSeqs")
        sources = sources if isinstance(sources, list) else []
        if (
            surface_op == "replace"
            and event_type == "tool/result"
            and any(source in surface for source in sources)
        ):
            continue
        message = _message_for_event(event)
        if message is None:
            continue
        if surface_op == "replace":
            for source in sources:
                if isinstance(source, int):
                    surface.pop(source, None)
        if seq not in surface:
            order.append(seq)
        surface[seq] = message
    if latest_header is None:
        raise HarnessError(f"No request/header at or before seq {up_to_seq}")
    return [(seq, surface[seq]) for seq in order if seq in surface], latest_header


def _flatten_content(blocks: Sequence[Any]) -> str:
    parts: list[str] = []
    for block in blocks:
        if not isinstance(block, dict):
            continue
        block_type = block.get("type")
        if block_type == "text" and isinstance(block.get("text"), str):
            parts.append(block["text"])
        elif block_type == "tool-call":
            name = str(block.get("name", "unknown"))
            arguments = block.get("arguments", "")
            parts.append(f"[tool-call {name}({arguments})]")
        elif block_type != "reasoning":
            parts.append(
                canonical_json_bytes(block).decode("utf-8")
            )
    return "\n".join(parts)


def _openai_message(message: dict[str, Any]) -> dict[str, Any]:
    role = "system" if message.get("role") == "developer" else message.get("role")
    out: dict[str, Any] = {
        "role": role,
        "content": _flatten_content(message.get("content", [])),
    }
    if role == "tool" and message.get("toolCallId") is not None:
        out["tool_call_id"] = message["toolCallId"]
    return out


def _verify_fixture(root: Path, fixture: dict[str, Any]) -> Path:
    relative = fixture.get("path")
    if not isinstance(relative, str) or Path(relative).is_absolute():
        raise HarnessError("Fixture path must be repository-relative")
    path = (root / relative).resolve()
    allowed = (root / "worklog/evidence/ac193334").resolve()
    if allowed not in path.parents:
        raise HarnessError("Fixture must stay under gitignored worklog/evidence/ac193334/")
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise HarnessError(f"Cannot read fixture {relative}: {exc}") from exc
    if len(data) != fixture.get("bytes"):
        raise HarnessError("Fixture byte count differs from manifest")
    if sha256_bytes(data) != fixture.get("sha256"):
        raise HarnessError("Fixture SHA-256 differs from manifest")
    return path


def load_events(path: Path) -> list[dict[str, Any]]:
    if path.name.endswith((".zstd", ".zst")):
        try:
            proc = subprocess.run(
                ["zstd", "-dc", str(path)],
                check=True,
                capture_output=True,
                text=True,
            )
        except (OSError, subprocess.CalledProcessError) as exc:
            raise HarnessError(f"Cannot decompress fixture: {exc}") from exc
        text = proc.stdout
    else:
        text = path.read_text(encoding="utf-8")
    events: list[dict[str, Any]] = []
    for line_number, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        try:
            value = json.loads(line)
        except json.JSONDecodeError as exc:
            raise HarnessError(f"Invalid fixture JSONL at line {line_number}") from exc
        if isinstance(value, dict) and isinstance(value.get("seq"), int):
            events.append(value)
    return events


def build_base_request(manifest: dict[str, Any], events: list[dict[str, Any]]) -> BaseRequest:
    fixture = manifest["fixture"]
    surface, header = reconstruct_surface(events, up_to_seq=fixture["fullLiveUpToSeq"])
    config = header.get("config", {})
    system_parts: list[str] = []
    non_system: list[tuple[int | None, dict[str, Any]]] = []
    for seq, message in surface:
        converted = _openai_message(message)
        if converted["role"] == "system":
            if converted["content"]:
                system_parts.append(converted["content"])
        else:
            non_system.append((seq, converted))
    prefix_messages: list[dict[str, Any]] = []
    prefix_seqs: list[int | None] = []
    system_text = "\n\n".join(system_parts)
    if system_text:
        prefix_messages.append({"role": "system", "content": system_text})
        system_seqs = [seq for seq, message in surface if _openai_message(message)["role"] == "system"]
        prefix_seqs.append(min(system_seqs) if system_seqs else None)
    for seq, message in non_system:
        prefix_seqs.append(seq)
        prefix_messages.append(message)
    suffix = [{"role": "user", "content": manifest["probe"]["suffix"]}]
    body: dict[str, Any] = {
        "model": config.get("model", manifest["route"]["model"]),
        "messages": copy.deepcopy(prefix_messages + suffix),
        "max_tokens": manifest["probe"]["maxOutputTokens"],
        "tools": copy.deepcopy(header.get("tools", [])),
    }
    reasoning = config.get("reasoningEffort")
    if reasoning is not None:
        body["reasoning_effort"] = reasoning
    if config.get("temperature") is not None:
        body["temperature"] = config["temperature"]
    prefix_projection = {
        "provider": config.get("provider", manifest["route"]["provider"]),
        "model": body["model"],
        "reasoning_effort": body.get("reasoning_effort"),
        "temperature": body.get("temperature"),
        "system": system_text or None,
        "tools": copy.deepcopy(body["tools"]),
        "messages": copy.deepcopy(prefix_messages),
    }
    return BaseRequest(
        body=body,
        prefix_messages=prefix_messages,
        prefix_seqs=prefix_seqs,
        suffix_messages=suffix,
        prefix_projection=prefix_projection,
    )


def _reject_implicit_model(model: str) -> None:
    if not isinstance(model, str) or not model.strip():
        raise HarnessError("Model id must be a non-empty explicit string")
    if model.startswith("auto/") or "gemini" in model.lower():
        raise HarnessError("Model must be an explicit non-Gemini, non-auto id")


def apply_baseline_model(base: BaseRequest, model: str) -> BaseRequest:
    """Use one explicit model for every arm. This is not the route_change factor."""
    _reject_implicit_model(model)
    body = copy.deepcopy(base.body)
    projection = copy.deepcopy(base.prefix_projection)
    body["model"] = model
    projection["model"] = model
    return BaseRequest(
        body=body,
        prefix_messages=copy.deepcopy(base.prefix_messages),
        prefix_seqs=list(base.prefix_seqs),
        suffix_messages=copy.deepcopy(base.suffix_messages),
        prefix_projection=projection,
    )


def prepare_request(
    base: BaseRequest,
    variant: str,
    manifest: dict[str, Any],
    *,
    route_model: str | None = None,
) -> PreparedRequest:
    if variant not in VARIANT_ORDER:
        raise HarnessError(f"Unknown variant {variant!r}")
    body = copy.deepcopy(base.body)
    prefix = copy.deepcopy(base.prefix_messages)
    seqs = list(base.prefix_seqs)
    suffix = copy.deepcopy(base.suffix_messages)
    projection = copy.deepcopy(base.prefix_projection)
    probe = manifest["probe"]

    if variant == "reasoning_change":
        original = body.get("reasoning_effort")
        replacement = probe["reasoningEffort"]
        if original == replacement:
            raise HarnessError("Reasoning mutation must differ from the recorded effort")
        body["reasoning_effort"] = replacement
        projection["reasoning_effort"] = replacement
    elif variant == "tools_change":
        tools = copy.deepcopy(body.get("tools", []))
        if not tools:
            raise HarnessError("Tools mutation requires a recorded tool declaration")
        tools[0]["description"] = str(tools[0].get("description", "")) + probe["toolMarker"]
        body["tools"] = tools
        projection["tools"] = copy.deepcopy(tools)
    elif variant == "system_change":
        system_indexes = [i for i, message in enumerate(prefix) if message.get("role") == "system"]
        if not system_indexes:
            raise HarnessError("System mutation requires a system prompt")
        index = system_indexes[0]
        prefix[index]["content"] = str(prefix[index].get("content", "")) + probe["systemMarker"]
        projection["system"] = str(projection.get("system") or "") + probe["systemMarker"]
    elif variant == "earlier_tool_result_prune":
        candidates = [
            i
            for i, message in enumerate(prefix)
            if message.get("role") == "tool" and seqs[i] is not None
        ]
        if not candidates:
            raise HarnessError("Prune mutation requires an earlier tool/result")
        index = min(candidates, key=lambda i: seqs[i] if seqs[i] is not None else -1)
        del prefix[index]
        del seqs[index]
    elif variant == "interior_cut":
        bounds = manifest["fixture"]["interiorRange"]
        kept = [
            (message, seq)
            for message, seq in zip(prefix, seqs, strict=True)
            if message.get("role") == "system"
            or (seq is not None and bounds["start"] <= seq <= bounds["end"])
        ]
        if len(kept) == len(prefix) or not any(message.get("role") == "tool" for message, _ in kept):
            raise HarnessError("Interior cut must remove outside context and retain an interior tool/result")
        prefix = [message for message, _ in kept]
        seqs = [seq for _, seq in kept]
    elif variant == "suffix_append":
        suffix.append({"role": "user", "content": probe["appendedSuffix"]})
    elif variant == "route_change":
        if not route_model:
            raise HarnessError("route_change requires an explicit --route-model")
        if route_model == body.get("model") or route_model.startswith("auto/"):
            raise HarnessError("Alternate route must be explicit, different, and not an auto route")
        body["model"] = route_model
        projection["model"] = route_model

    body["messages"] = copy.deepcopy(prefix + suffix)
    projection["messages"] = copy.deepcopy(prefix)
    if body.get("max_tokens") != MAX_OUTPUT_TOKENS:
        raise HarnessError(f"max_tokens must stay at the {MAX_OUTPUT_TOKENS}-token probe cap")
    return PreparedRequest(
        variant=variant,
        changed_section=CHANGED_SECTION[variant],
        body=body,
        body_bytes=canonical_json_bytes(body),
        prefix_projection=projection,
        prefix_bytes=canonical_json_bytes(projection),
        prefix_seqs=seqs,
        prefix_message_count=len(prefix),
        suffix_message_count=len(suffix),
    )


def validate_schedule(
    variants: Sequence[str], repetitions: int, *, route_model: str | None, baseline_model: str
) -> None:
    if not variants:
        raise HarnessError("At least one variant is required")
    if len(variants) > MAX_VARIANTS or len(set(variants)) != len(variants):
        raise HarnessError("Schedule requires 1..8 unique variants")
    unknown = set(variants) - set(VARIANT_ORDER)
    if unknown:
        raise HarnessError(f"Unknown variants: {sorted(unknown)}")
    if not isinstance(repetitions, int) or not 1 <= repetitions <= MAX_MEASURED_REPETITIONS:
        raise HarnessError("Measured repetitions must be 1 or 2")
    total = len(variants) * (WARM_UPS_PER_VARIANT + repetitions)
    if total > MAX_TOTAL_REQUESTS:
        raise HarnessError(f"Schedule has {total} requests; maximum is {MAX_TOTAL_REQUESTS}")
    if CONCURRENCY != 1 or MAX_RETRIES != 0:
        raise HarnessError("Concurrency must be 1 and retries must be 0")
    if "route_change" in variants:
        if not route_model or route_model == baseline_model or route_model.startswith("auto/"):
            raise HarnessError("route_change requires an explicit different non-auto model")
    elif route_model is not None:
        raise HarnessError("--route-model is valid only with route_change selected; no implicit route")


def prepare_schedule(
    base: BaseRequest,
    manifest: dict[str, Any],
    variants: Sequence[str],
    repetitions: int,
    *,
    route_model: str | None = None,
) -> list[PreparedRequest]:
    validate_schedule(
        variants,
        repetitions,
        route_model=route_model,
        baseline_model=str(base.body.get("model")),
    )
    return [
        prepare_request(base, variant, manifest, route_model=route_model)
        for variant in variants
    ]


def offline_plan(
    manifest: dict[str, Any], requests: Sequence[PreparedRequest], repetitions: int
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "harnessVersion": HARNESS_VERSION,
        "experimentId": manifest["experimentId"],
        "mode": "offline-plan",
        "liveStatus": "NOT_RUN_OFFLINE",
        "liveNotBefore": manifest["live"]["notBefore"],
        "fixture": copy.deepcopy(manifest["fixture"]),
        "costGuards": copy.deepcopy(manifest["costGuards"]),
        "selectedRepetitions": repetitions,
        "probeModel": requests[0].body.get("model") if requests else None,
        "selectedRequestCount": len(requests) * (1 + repetitions),
        "cacheTelemetry": {
            "status": NOT_MEASURED,
            "cacheReadRatio": NOT_MEASURED,
            "capability": NOT_MEASURED,
        },
        "variants": [request.plan_record(offline=True) for request in requests],
    }


def _valid_token_count(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def normalize_usage(raw: Any) -> dict[str, Any] | None:
    """Normalize provider usage without converting missing/malformed cache data to zero."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        return {"status": "MALFORMED_USAGE", "cacheReadStatus": "MALFORMED"}
    details = raw.get("prompt_tokens_details")
    details = details if isinstance(details, dict) else {}
    input_tokens = raw.get("prompt_tokens", raw.get("input_tokens"))
    output_tokens = raw.get("completion_tokens", raw.get("output_tokens"))
    total_tokens = raw.get("total_tokens")
    cached = details.get("cached_tokens", raw.get("cache_read_input_tokens"))
    written = details.get("cache_write_tokens", raw.get("cache_creation_input_tokens"))
    cache_present = "cached_tokens" in details or "cache_read_input_tokens" in raw
    write_present = "cache_write_tokens" in details or "cache_creation_input_tokens" in raw
    if not cache_present:
        cache_status = "MISSING"
    elif _valid_token_count(cached):
        cache_status = "OK"
    else:
        cache_status = "MALFORMED"
    out: dict[str, Any] = {
        "status": "OK",
        "inputTokens": input_tokens if _valid_token_count(input_tokens) else None,
        "outputTokens": output_tokens if _valid_token_count(output_tokens) else None,
        "totalTokens": total_tokens if _valid_token_count(total_tokens) else None,
        "cacheReadTokens": cached if cache_status == "OK" else None,
        "cacheReadStatus": cache_status,
        "cacheWriteTokens": written if write_present and _valid_token_count(written) else None,
        "cacheWriteStatus": (
            "MISSING" if not write_present else "OK" if _valid_token_count(written) else "MALFORMED"
        ),
        "rawUsageKeys": sorted(str(key) for key in raw),
    }
    if (
        (input_tokens is not None and out["inputTokens"] is None)
        or (output_tokens is not None and out["outputTokens"] is None)
        or (total_tokens is not None and out["totalTokens"] is None)
    ):
        out["status"] = "MALFORMED_TOKEN_FIELD"
    return out


def measured_ratio(probes: Sequence[ProbeResult]) -> dict[str, Any]:
    eligible = [
        probe.usage
        for probe in probes
        if probe.phase == "measured"
        and probe.error is None
        and probe.usage is not None
        and probe.usage.get("cacheReadStatus") == "OK"
        and isinstance(probe.usage.get("inputTokens"), int)
        and probe.usage["inputTokens"] > 0
    ]
    statuses = [probe.usage.get("cacheReadStatus") for probe in probes if probe.usage]
    if not eligible:
        return {
            "cacheReadRatio": None,
            "cacheReadTokens": None,
            "inputTokens": None,
            "eligibleMeasuredProbes": 0,
            "measuredCacheStatuses": statuses,
            "capability": "UNAVAILABLE" if not statuses or all(s == "MISSING" for s in statuses) else "INCONCLUSIVE",
            "mechanismVerdict": NOT_MEASURED,
        }
    cached = sum(usage["cacheReadTokens"] for usage in eligible)
    input_tokens = sum(usage["inputTokens"] for usage in eligible)
    capability = "AVAILABLE" if len(eligible) == len(probes) else "PARTIAL"
    return {
        "cacheReadRatio": min(1.0, max(0.0, cached / input_tokens)),
        "cacheReadTokens": cached,
        "inputTokens": input_tokens,
        "eligibleMeasuredProbes": len(eligible),
        "measuredCacheStatuses": statuses,
        "capability": capability,
        "mechanismVerdict": "MEASURED",
    }


def apply_run_capability_gate(variants: list[dict[str, Any]]) -> dict[str, Any]:
    """All-zero fields across warm and measured calls are inconclusive, not a proven miss."""
    usages = [
        probe["usage"]
        for variant in variants
        for phase in ("warmUp", "measured")
        for probe in (
            [variant[phase]]
            if phase == "warmUp" and isinstance(variant.get(phase), dict)
            else variant.get(phase, [])
            if phase == "measured"
            else []
        )
        if isinstance(probe, dict) and isinstance(probe.get("usage"), dict)
    ]
    valid = [usage for usage in usages if usage.get("cacheReadStatus") == "OK"]
    any_fields = any(usage.get("cacheReadStatus") == "OK" for usage in usages)
    all_zero = bool(valid) and all(usage.get("cacheReadTokens") == 0 for usage in valid)
    if all_zero:
        for variant in variants:
            if variant.get("status") == "COMPLETE":
                variant["telemetry"]["capability"] = "INCONCLUSIVE_ALL_ZERO"
                variant["telemetry"]["mechanismVerdict"] = "INCONCLUSIVE_ALL_ZERO"
                variant["mechanismVerdict"] = "INCONCLUSIVE_ALL_ZERO"
        return {
            "status": "INCONCLUSIVE_ALL_ZERO",
            "capability": "PRESENT_BUT_NOT_MEANINGFUL",
            "cacheReadRatio": 0.0,
        }
    if not any_fields:
        for variant in variants:
            if variant.get("status") == "COMPLETE":
                variant["telemetry"]["mechanismVerdict"] = NOT_MEASURED
        return {"status": "UNAVAILABLE", "capability": "UNAVAILABLE", "cacheReadRatio": None}
    return {"status": "AVAILABLE", "capability": "AVAILABLE_OR_PARTIAL", "cacheReadRatio": "PER_VARIANT"}


def _json_payload(data: bytes) -> Any:
    try:
        return json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None


def _find_error_fields(value: Any) -> tuple[set[str], Any]:
    codes: set[str] = set()
    reset_at: Any = None
    if isinstance(value, dict):
        for key, child in value.items():
            if key in {"code", "type"} and isinstance(child, str):
                codes.add(child.lower())
            if key in {"resetAt", "reset_at"} and reset_at is None:
                reset_at = child
            child_codes, child_reset = _find_error_fields(child)
            codes.update(child_codes)
            if reset_at is None:
                reset_at = child_reset
    elif isinstance(value, list):
        for child in value:
            child_codes, child_reset = _find_error_fields(child)
            codes.update(child_codes)
            if reset_at is None:
                reset_at = child_reset
    return codes, reset_at


def normalize_reset_at(value: Any) -> str:
    if isinstance(value, str):
        try:
            return parse_instant(value).isoformat().replace("+00:00", "Z")
        except HarnessError:
            return "MALFORMED"
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        try:
            seconds = value / 1000 if value > 10_000_000_000 else value
            return dt.datetime.fromtimestamp(seconds, tz=dt.timezone.utc).isoformat().replace("+00:00", "Z")
        except (OverflowError, OSError, ValueError):
            return "MALFORMED"
    return "NOT_PROVIDED"


def classify_http_error(status: int, body: bytes) -> dict[str, Any]:
    payload = _json_payload(body)
    codes, reset = _find_error_fields(payload)
    if status == 429 and "insufficient_quota" in codes:
        return {
            "kind": "INSUFFICIENT_QUOTA",
            "httpStatus": status,
            "resetAt": normalize_reset_at(reset),
            "retryAttempted": False,
        }
    return {
        "kind": "RATE_LIMIT" if status == 429 else "HTTP_ERROR",
        "httpStatus": status,
        "retryAttempted": False,
    }


def urllib_transport(url: str, headers: dict[str, str], body: bytes, timeout_s: float) -> HttpResponse:
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout_s) as response:
            return HttpResponse(status=response.status, body=response.read())
    except urllib.error.HTTPError as exc:
        return HttpResponse(status=exc.code, body=exc.read())
    except urllib.error.URLError as exc:
        raise HarnessError(f"Transport failed without an HTTP response: {exc.reason}") from exc


def execute_probe(
    prepared: PreparedRequest,
    *,
    phase: str,
    repetition: int | None,
    endpoint: str,
    headers: dict[str, str],
    timeout_s: float,
    transport: Transport,
    monotonic_ms: Callable[[], int],
) -> ProbeResult:
    started = monotonic_ms()
    try:
        response = transport(endpoint, headers, prepared.body_bytes, timeout_s)
    except HarnessError as exc:
        return ProbeResult(
            phase=phase,
            repetition=repetition,
            http_status=None,
            latency_ms=max(0, monotonic_ms() - started),
            request_sha256=prepared.request_sha256,
            error={"kind": "TRANSPORT_ERROR", "detail": str(exc)[:200], "retryAttempted": False},
        )
    result = ProbeResult(
        phase=phase,
        repetition=repetition,
        http_status=response.status,
        latency_ms=max(0, monotonic_ms() - started),
        request_sha256=prepared.request_sha256,
    )
    if not 200 <= response.status < 300:
        result.error = classify_http_error(response.status, response.body)
        return result
    payload = _json_payload(response.body)
    if not isinstance(payload, dict):
        result.error = {"kind": "MALFORMED_SUCCESS", "retryAttempted": False}
        return result
    result.usage = normalize_usage(payload.get("usage"))
    choices = payload.get("choices")
    if isinstance(choices, list) and choices and isinstance(choices[0], dict):
        finish = choices[0].get("finish_reason")
        result.finish_reason = finish if isinstance(finish, str) else None
    response_model = payload.get("model")
    result.response_model = response_model if isinstance(response_model, str) else None
    return result


def execute_schedule(
    requests: Sequence[PreparedRequest],
    *,
    repetitions: int,
    base_url: str,
    api_key: str | None,
    timeout_ms: int,
    transport: Transport,
    monotonic_ms: Callable[[], int],
) -> dict[str, Any]:
    endpoint = base_url.rstrip("/") + "/v1/chat/completions"
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    variants: list[dict[str, Any]] = []
    run_status = "COMPLETE"
    deferred_reset: str | None = None
    aborted = False
    for prepared in requests:
        record = prepared.plan_record(offline=False)
        if aborted:
            record.update(
                {
                    "status": "NOT_RUN_FAIL_STOP",
                    "cacheReadRatio": None,
                    "mechanismVerdict": NOT_MEASURED,
                    "warmUp": None,
                    "measured": [],
                    "telemetry": measured_ratio([]),
                }
            )
            variants.append(record)
            continue
        warm = execute_probe(
            prepared,
            phase="warmup",
            repetition=None,
            endpoint=endpoint,
            headers=headers,
            timeout_s=timeout_ms / 1000,
            transport=transport,
            monotonic_ms=monotonic_ms,
        )
        record["warmUp"] = warm.to_dict()
        probes: list[ProbeResult] = []
        error = warm.error
        if error is None:
            for repetition in range(1, repetitions + 1):
                probe = execute_probe(
                    prepared,
                    phase="measured",
                    repetition=repetition,
                    endpoint=endpoint,
                    headers=headers,
                    timeout_s=timeout_ms / 1000,
                    transport=transport,
                    monotonic_ms=monotonic_ms,
                )
                probes.append(probe)
                if probe.error is not None:
                    error = probe.error
                    break
        record["measured"] = [probe.to_dict() for probe in probes]
        record["telemetry"] = measured_ratio(probes)
        record["cacheReadRatio"] = record["telemetry"]["cacheReadRatio"]
        record["mechanismVerdict"] = record["telemetry"]["mechanismVerdict"]
        if error is not None:
            record["status"] = "ABORTED_INSUFFICIENT_QUOTA" if error["kind"] == "INSUFFICIENT_QUOTA" else "ABORTED_ERROR"
            aborted = True
            if error["kind"] == "INSUFFICIENT_QUOTA":
                run_status = "DEFERRED_INSUFFICIENT_QUOTA"
                deferred_reset = error["resetAt"]
            else:
                run_status = "ABORTED_ERROR"
        else:
            record["status"] = "COMPLETE"
        variants.append(record)
    capability = apply_run_capability_gate(variants)
    return {
        "schemaVersion": 1,
        "harnessVersion": HARNESS_VERSION,
        "mode": "live",
        "status": run_status,
        "deferredResetAt": deferred_reset,
        "concurrency": CONCURRENCY,
        "maxRetries": MAX_RETRIES,
        "requestCount": sum(
            (1 if variant.get("warmUp") else 0) + len(variant.get("measured", []))
            for variant in variants
        ),
        "cacheTelemetry": capability,
        "variants": variants,
    }


def default_transport() -> Transport:
    return urllib_transport


def run_live(
    manifest: dict[str, Any],
    requests: Sequence[PreparedRequest],
    *,
    repetitions: int,
    base_url: str,
    api_key: str | None,
    transport: Transport,
    monotonic_ms: Callable[[], int],
    now: Clock,
) -> dict[str, Any]:
    current = now().astimezone(dt.timezone.utc)
    not_before = parse_instant(manifest["live"]["notBefore"])
    if current < not_before:
        raise HarnessError(f"Live run is gated until {manifest['live']['notBefore']}")
    model = requests[0].body.get("model") if requests else None
    if not isinstance(model, str):
        raise HarnessError("Live baseline must use an explicit non-Gemini, non-auto model")
    _reject_implicit_model(model)
    result = execute_schedule(
        requests,
        repetitions=repetitions,
        base_url=base_url,
        api_key=api_key,
        timeout_ms=manifest["probe"]["timeoutMs"],
        transport=transport,
        monotonic_ms=monotonic_ms,
    )
    result["experimentId"] = manifest["experimentId"]
    result["liveNotBefore"] = manifest["live"]["notBefore"]
    result["baseUrl"] = base_url
    return result


def _parse_variants(raw: str | None, manifest: dict[str, Any]) -> list[str]:
    if raw is None:
        return list(manifest["defaultVariants"])
    return [part.strip() for part in raw.split(",") if part.strip()]


def _load_base(manifest_path: Path) -> tuple[dict[str, Any], BaseRequest]:
    manifest = load_manifest(manifest_path)
    root = repo_root_for_manifest(manifest_path)
    fixture_path = _verify_fixture(root, manifest["fixture"])
    return manifest, build_base_request(manifest, load_events(fixture_path))


def build_parser() -> argparse.ArgumentParser:
    default_manifest = Path(__file__).resolve().with_name("manifest.json")
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    for command in ("plan", "run"):
        sub = subparsers.add_parser(command)
        sub.add_argument("--manifest", type=Path, default=default_manifest)
        sub.add_argument("--output", type=Path)
        sub.add_argument("--variants", help="Comma-separated ordered variant allowlist")
        sub.add_argument("--repetitions", type=int, default=2)
        sub.add_argument("--model", help="Uniform explicit baseline model; not the route_change factor")
        sub.add_argument("--route-model", help="Explicit alternate model; only with route_change")
    run = subparsers.choices["run"]
    run.add_argument("--live", action="store_true", help="Required explicit opt-in; never a preflight")
    run.add_argument("--base-url", default=os.environ.get("ONTO_LLM_BASE_URL", "http://127.0.0.1:3425"))
    run.add_argument("--api-key", default=os.environ.get("ONTO_LLM_API_KEY"))
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        manifest, base = _load_base(args.manifest)
        root = repo_root_for_manifest(args.manifest)
        if args.model:
            base = apply_baseline_model(base, args.model)
        variants = _parse_variants(args.variants, manifest)
        requests = prepare_schedule(
            base,
            manifest,
            variants,
            args.repetitions,
            route_model=args.route_model,
        )
        output = args.output or root / "worklog/evidence/cache-ab" / (
            "cache-ab-results.json" if args.command == "plan" else "cache-ab-live-results.json"
        )
        output = safe_output_path(root, output)
        if args.command == "plan":
            result = offline_plan(manifest, requests, args.repetitions)
            exit_code = 0
        else:
            if not args.live:
                raise HarnessError("run requires explicit --live; use plan for offline digests")
            import time

            result = run_live(
                manifest,
                requests,
                repetitions=args.repetitions,
                base_url=args.base_url,
                api_key=args.api_key,
                transport=default_transport(),
                monotonic_ms=lambda: time.monotonic_ns() // 1_000_000,
                now=lambda: dt.datetime.now(dt.timezone.utc),
            )
            exit_code = 4 if result["status"] == "DEFERRED_INSUFFICIENT_QUOTA" else 0 if result["status"] == "COMPLETE" else 2
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(json.dumps({"status": result.get("liveStatus", result.get("status")), "output": str(output), "variants": len(requests)}))
        return exit_code
    except HarnessError as exc:
        print(f"cache-ab: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
