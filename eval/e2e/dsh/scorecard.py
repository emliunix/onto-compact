#!/usr/bin/env python3
"""Total Cost vs Pass/Fail scorecard generator for onto-compact E2E trials (design/14).

Reads one or more trial directories (containing Harbor `result.json`, DSH
`session.v4.jsonl` / `session.v4.jsonl.zstd`, and optional
`onto-compact-receipts.jsonl`) and prints a Markdown table or JSON report
comparing total cost (tokens per model, active time, compaction time, session
steps) against Pass/Fail status.

Usage:
  python3 eval/e2e/dsh/scorecard.py --trial task=foo,arm=arm0,dir=/path/to/trial ...
  python3 eval/e2e/dsh/scorecard.py --manifest trials.json [--json]
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class ModelTokenTotals:
    provider: str
    model: str
    input_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0
    calls: int = 0


@dataclass
class TrialMetrics:
    task: str
    arm: str
    trial_dir: str
    status: str  # PASS | FAIL | VOID | UNKNOWN
    reward: float | None = None
    void_reason: str | None = None
    steps: int = 0
    lead_steps: int = 0
    subagent_steps: int = 0
    session_count: int = 0
    subagent_count: int = 0
    active_sec: float = 0.0
    compaction_sec: float = 0.0
    compactions_ok: int = 0
    compactions_err: int = 0
    consumer_models: list[ModelTokenTotals] = field(default_factory=list)
    compaction_llm_models: list[ModelTokenTotals] = field(default_factory=list)
    jev_calls: int = 0
    jev_input_tokens: int = 0
    jev_output_tokens: int = 0
    jev_total_tokens: int = 0
    jev_usage_reported: bool = False


def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    if path.suffix == ".zstd" or path.name.endswith(".jsonl.zstd"):
        raw = subprocess.check_output(["zstd", "-dc", str(path)], text=True)
    else:
        raw = path.read_text(encoding="utf-8")
    # JSONL is LF-delimited, so split on "\n" only. `str.splitlines()` also breaks on
    # U+0085 (NEL) / U+2028 / U+2029, which JSON permits raw inside strings, so one
    # journal record carrying such a code point would be shredded into invalid fragments.
    return [json.loads(line) for line in raw.split("\n") if line.strip()]


def _find_first(root: Path, names: tuple[str, ...]) -> Path | None:
    for name in names:
        direct = root / name
        if direct.is_file():
            return direct
    for name in names:
        matches = sorted(root.rglob(name))
        if matches:
            return matches[0]
    return None


def _find_all_sessions(root: Path) -> list[Path]:
    """Return every DSH v4 session journal in a trial (lead + delegated subagents).

    When both `.jsonl.zstd` and `.jsonl` exist in the same directory, keep only the
    `.jsonl.zstd` file so no session is counted twice.
    """
    for name in ("session.v4.jsonl.zstd", "session.v4.jsonl"):
        direct = root / name
        if direct.is_file():
            return [direct]
    by_parent: dict[Path, Path] = {}
    for name in ("session.v4.jsonl.zstd", "session.v4.jsonl"):
        for match in sorted(root.rglob(name)):
            if match.is_file() and match.parent not in by_parent:
                by_parent[match.parent] = match
    return [by_parent[parent] for parent in sorted(by_parent)]


def _add_model_usage(
    bucket: dict[tuple[str, str], ModelTokenTotals],
    provider: str,
    model: str,
    input_tokens: int = 0,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
    output_tokens: int = 0,
    total_tokens: int | None = None,
    calls: int = 1,
) -> None:
    key = (provider or "unknown", model or "unknown")
    entry = bucket.get(key)
    if entry is None:
        entry = ModelTokenTotals(provider=key[0], model=key[1])
        bucket[key] = entry
    entry.input_tokens += input_tokens
    entry.cache_read_tokens += cache_read_tokens
    entry.cache_write_tokens += cache_write_tokens
    entry.output_tokens += output_tokens
    entry.total_tokens += (
        total_tokens
        if total_tokens is not None
        else input_tokens + cache_read_tokens + cache_write_tokens + output_tokens
    )
    entry.calls += calls


def _extract_reward(result_path: Path | None) -> tuple[float | None, str | None]:
    if result_path is None or not result_path.is_file():
        return None, None
    data = json.loads(result_path.read_text(encoding="utf-8"))
    # Harbor result.json shapes: verifier_result.rewards.reward or top-level reward / exception_info
    exc = data.get("exception_info")
    exc_msg = None
    if isinstance(exc, dict) and exc:
        exc_msg = str(exc.get("exception_message") or exc.get("exception_type") or exc)
    vr = data.get("verifier_result")
    if isinstance(vr, dict):
        rewards = vr.get("rewards")
        if isinstance(rewards, dict) and "reward" in rewards and rewards["reward"] is not None:
            return float(rewards["reward"]), exc_msg
    if "reward" in data and data["reward"] is not None:
        return float(data["reward"]), exc_msg
    return None, exc_msg


def analyze_trial(task: str, arm: str, trial_dir: Path) -> TrialMetrics:
    metrics = TrialMetrics(task=task, arm=arm, trial_dir=str(trial_dir), status="UNKNOWN")

    result_path = _find_first(trial_dir, ("result.json",))
    reward, exc_msg = _extract_reward(result_path)
    metrics.reward = reward

    session_paths = _find_all_sessions(trial_dir)
    receipts_path = _find_first(trial_dir, ("onto-compact-receipts.jsonl",))

    consumer_bucket: dict[tuple[str, str], ModelTokenTotals] = {}
    compaction_bucket: dict[tuple[str, str], ModelTokenTotals] = {}
    saw_429 = False

    if exc_msg and ("429" in exc_msg or "rate_limit" in exc_msg.lower()):
        saw_429 = True
        metrics.void_reason = "HTTP 429 in Harbor exception"

    receipts: list[dict[str, Any]] = []
    if receipts_path is not None:
        receipts = _read_jsonl(receipts_path)

    if session_paths:
        lead_active_ms = 0
        fallback_active_ms = 0
        has_lead_session = False
        total_comp_ms = 0

        for session_path in session_paths:
            events = _read_jsonl(session_path)
            if not events:
                continue
            metrics.session_count += 1
            header = events[0] if events[0].get("type") == "session" else {}
            depth = int(header.get("delegationDepth") or 0)
            is_subagent = depth > 0
            if is_subagent:
                metrics.subagent_count += 1
            else:
                has_lead_session = True

            turn_times: dict[int, list[int | None]] = {}
            comp_starts: dict[str, int] = {}
            session_comp_ms = 0
            last_time: int | None = None

            for ev in events:
                tm = ev.get("time")
                if isinstance(tm, int):
                    last_time = tm
                ev_type = ev.get("type")
                data = ev.get("data") or {}

                if ev_type == "turn/start":
                    turn_no = data.get("turn")
                    if isinstance(turn_no, int):
                        turn_times[turn_no] = [tm if isinstance(tm, int) else None, None]
                elif ev_type == "turn/end":
                    turn_no = data.get("turn")
                    if isinstance(turn_no, int) and turn_no in turn_times:
                        turn_times[turn_no][1] = tm if isinstance(tm, int) else None
                elif ev_type == "assistant/message":
                    metrics.steps += 1
                    if is_subagent:
                        metrics.subagent_steps += 1
                    else:
                        metrics.lead_steps += 1
                    msg = data.get("message") or {}
                    src = msg.get("source") or {}
                    provider = str(src.get("provider") or "unknown")
                    model = str(src.get("model") or "unknown")
                    usage = data.get("usage") or {}
                    if not usage:
                        for block in data.get("stream") or []:
                            if isinstance(block, dict) and isinstance(block.get("usage"), dict):
                                usage = block["usage"]
                    if usage:
                        _add_model_usage(
                            consumer_bucket,
                            provider,
                            model,
                            input_tokens=int(usage.get("inputTokens") or 0),
                            cache_read_tokens=int(usage.get("cacheReadTokens") or 0),
                            cache_write_tokens=int(usage.get("cacheWriteTokens") or 0),
                            output_tokens=int(usage.get("outputTokens") or 0),
                            total_tokens=(
                                int(usage["totalTokens"])
                                if usage.get("totalTokens") is not None
                                else None
                            ),
                            calls=1,
                        )
                elif ev_type == "compaction/start":
                    cid = str(data.get("compactionId") or "")
                    if cid and isinstance(tm, int):
                        comp_starts[cid] = tm
                elif ev_type == "compaction/summary":
                    # Only attribute compaction/summary tokens from the session log when plugin
                    # receipts are absent (control arm). When plugin receipts exist, receipts carry
                    # the exact per-model breakdown (T3 + T4 + T1).
                    if not receipts:
                        usage = data.get("usage") or {}
                        provider = str(data.get("provider") or "unknown")
                        model = str(data.get("model") or "unknown")
                        if usage:
                            _add_model_usage(
                                compaction_bucket,
                                provider,
                                model,
                                input_tokens=int(usage.get("inputTokens") or 0),
                                cache_read_tokens=int(usage.get("cacheReadTokens") or 0),
                                cache_write_tokens=int(usage.get("cacheWriteTokens") or 0),
                                output_tokens=int(usage.get("outputTokens") or 0),
                                total_tokens=(
                                    int(usage["totalTokens"])
                                    if usage.get("totalTokens") is not None
                                    else None
                                ),
                                calls=1,
                            )
                elif ev_type == "compaction/end":
                    cid = str(data.get("compactionId") or "")
                    err = data.get("error")
                    if err:
                        metrics.compactions_err += 1
                        err_str = str(err)
                        if "429" in err_str or "1302" in err_str or "rate_limit" in err_str.lower():
                            saw_429 = True
                            metrics.void_reason = "HTTP 429 during compaction"
                    else:
                        metrics.compactions_ok += 1
                        if cid in comp_starts and isinstance(tm, int) and tm >= comp_starts[cid]:
                            session_comp_ms += tm - comp_starts[cid]

            session_active_ms = 0
            for _, (start_t, end_t) in sorted(turn_times.items()):
                if start_t is None:
                    continue
                stop_t = end_t if end_t is not None else last_time
                if stop_t is not None and stop_t >= start_t:
                    session_active_ms += stop_t - start_t
            if not is_subagent:
                lead_active_ms += session_active_ms
            fallback_active_ms = max(fallback_active_ms, session_active_ms)
            total_comp_ms += session_comp_ms

        metrics.active_sec = round((lead_active_ms if has_lead_session else fallback_active_ms) / 1000.0, 1)
        metrics.compaction_sec = round(total_comp_ms / 1000.0, 1)

    if receipts:
        receipt_comp_ms = 0
        for rec in receipts:
            receipt_comp_ms += int(rec.get("durationMs") or 0)
            jev = rec.get("jev") or {}
            metrics.jev_calls += (
                int(jev.get("stage1ACalls") or 0)
                + int(jev.get("stage1BCalls") or 0)
                + int(jev.get("supersessionCalls") or 0)
            )
            jev_usage = jev.get("usage")
            if isinstance(jev_usage, dict):
                metrics.jev_usage_reported = True
                metrics.jev_input_tokens += int(jev_usage.get("inputTokens") or 0)
                metrics.jev_output_tokens += int(jev_usage.get("outputTokens") or 0)
                metrics.jev_total_tokens += int(
                    jev_usage.get("totalTokens")
                    or (int(jev_usage.get("inputTokens") or 0) + int(jev_usage.get("outputTokens") or 0))
                )

            by_model = rec.get("usageByModel")
            if isinstance(by_model, list) and by_model:
                for entry in by_model:
                    prov = str(entry.get("provider") or "unknown")
                    mod = str(entry.get("model") or "unknown")
                    # T1 JEV usage is accounted in the dedicated JEV column.
                    if prov in ("typesafe", "heuristic"):
                        continue
                    _add_model_usage(
                        compaction_bucket,
                        prov,
                        mod,
                        input_tokens=int(entry.get("inputTokens") or 0),
                        cache_read_tokens=int(entry.get("cacheReadTokens") or 0),
                        cache_write_tokens=int(entry.get("cacheWriteTokens") or 0),
                        output_tokens=int(entry.get("outputTokens") or 0),
                        total_tokens=int(entry.get("totalTokens") or 0),
                        calls=int(entry.get("calls") or 0),
                    )
            else:
                # Schema v1 receipt fallback
                route = rec.get("authorRoute") or rec.get("sessionRoute") or {}
                usage = rec.get("usage") or {}
                _add_model_usage(
                    compaction_bucket,
                    str(route.get("provider") or "unknown"),
                    str(route.get("model") or "unknown"),
                    input_tokens=int(usage.get("inputTokens") or 0),
                    cache_read_tokens=int(usage.get("cacheReadTokens") or 0),
                    cache_write_tokens=int(usage.get("cacheWriteTokens") or 0),
                    output_tokens=int(usage.get("outputTokens") or 0),
                    total_tokens=int(usage.get("totalTokens") or 0),
                    calls=int(usage.get("calls") or 0),
                )
        if metrics.compaction_sec == 0.0 and receipt_comp_ms > 0:
            metrics.compaction_sec = round(receipt_comp_ms / 1000.0, 1)

    metrics.consumer_models = sorted(consumer_bucket.values(), key=lambda m: (m.provider, m.model))
    metrics.compaction_llm_models = sorted(compaction_bucket.values(), key=lambda m: (m.provider, m.model))

    if saw_429:
        metrics.status = "VOID"
    elif reward is not None:
        metrics.status = "PASS" if reward >= 1.0 else "FAIL"
    elif exc_msg:
        metrics.status = "VOID"
        metrics.void_reason = exc_msg[:120]
    else:
        metrics.status = "UNKNOWN"

    return metrics


def _fmt_models(models: list[ModelTokenTotals]) -> str:
    if not models:
        return "—"
    parts: list[str] = []
    for m in models:
        parts.append(
            f"`{m.model}`: {m.input_tokens:,} in / {m.cache_read_tokens:,} cr / {m.output_tokens:,} out ({m.calls}×)"
        )
    return "<br>".join(parts)


def render_markdown(rows: list[TrialMetrics]) -> str:
    header = [
        "| Task | Arm | Pass/Fail | Steps | Active Time *(Compaction)* | Compactions *(ok/err)* | Consumer Tokens *(in / cache_read / out)* | Compaction LLM Tokens *(by model)* | JEV T1 *(calls / in / out)* |",
        "|---|---|---|---:|---:|---:|---|---|---|",
    ]
    lines = list(header)
    for r in rows:
        status = f"**{r.status}**"
        if r.status == "VOID" and r.void_reason:
            status += f" *({r.void_reason})*"
        elif r.reward is not None:
            status += f" *({r.reward:.2g})*"
        if r.jev_calls == 0 and not r.jev_usage_reported:
            jev_cell = "—"
        elif r.jev_usage_reported:
            jev_cell = f"{r.jev_calls}× / {r.jev_input_tokens:,} in / {r.jev_output_tokens:,} out"
        else:
            jev_cell = f"{r.jev_calls}× / *(unreported)*"
        steps_cell = (
            f"{r.steps:,} *({r.lead_steps:,}+{r.subagent_steps:,}; {r.session_count}s)*"
            if r.subagent_count > 0
            else f"{r.steps:,}"
        )
        lines.append(
            "| "
            + " | ".join(
                [
                    f"`{r.task}`",
                    r.arm,
                    status,
                    steps_cell,
                    f"{r.active_sec:.1f}s *({r.compaction_sec:.1f}s)*",
                    f"{r.compactions_ok}/{r.compactions_err}",
                    _fmt_models(r.consumer_models),
                    _fmt_models(r.compaction_llm_models),
                    jev_cell,
                ]
            )
            + " |"
        )
    return "\n".join(lines)


def _parse_trial_arg(spec: str) -> tuple[str, str, Path]:
    fields: dict[str, str] = {}
    for part in spec.split(","):
        if "=" not in part:
            raise ValueError(f"Expected key=value in --trial spec, got: {part!r}")
        k, v = part.split("=", 1)
        fields[k.strip()] = v.strip()
    for required in ("task", "arm", "dir"):
        if required not in fields or not fields[required]:
            raise ValueError(f"Missing {required}=... in --trial spec: {spec!r}")
    return fields["task"], fields["arm"], Path(fields["dir"])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate onto-compact E2E Total Cost vs Pass/Fail scorecard.")
    parser.add_argument(
        "--trial",
        action="append",
        default=[],
        help="Trial specification: task=<id>,arm=<name>,dir=<path>",
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        help="JSON file listing [{task, arm, dir}, ...]",
    )
    parser.add_argument("--json", action="store_true", help="Emit JSON instead of Markdown")
    args = parser.parse_args(argv)

    specs: list[tuple[str, str, Path]] = []
    if args.manifest is not None:
        raw = json.loads(args.manifest.read_text(encoding="utf-8"))
        for item in raw:
            specs.append((str(item["task"]), str(item["arm"]), Path(item["dir"])))
    for raw_spec in args.trial:
        specs.append(_parse_trial_arg(raw_spec))

    if not specs:
        parser.error("Provide at least one --trial or --manifest")

    rows = [analyze_trial(task, arm, path) for task, arm, path in specs]
    if args.json:
        print(json.dumps([asdict(r) for r in rows], indent=2))
    else:
        print(render_markdown(rows))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
