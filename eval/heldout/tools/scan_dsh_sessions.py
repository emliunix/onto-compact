#!/usr/bin/env python3
"""Deterministic DSH session inventory scanner for held-out fixture selection.

Reads every ``session.v<version>.jsonl.zstd`` under one or more roots (read-only),
emits one aggregate metadata record per session. The record contains counts,
identifiers, timing and usage telemetry only. Message bodies are never emitted
unless ``--include-previews`` is given, in which case a bounded head of the first
human turn is included. Preview-bearing output MUST stay gitignored
(``worklog/evidence/heldout/**``).

The scanner never opens anything that is not a ``session.v*.jsonl.zstd`` archive.
Credential files, lock files, settings, and profile YAML are never touched.

Usage:
    python3 eval/heldout/tools/scan_dsh_sessions.py \
        --root ~/.dsh/sessions --out worklog/evidence/heldout/candidate-inventory.local.json \
        --include-previews
"""
from __future__ import annotations

import argparse
import collections
import glob
import json
import math
import os
import re
import statistics
import subprocess
import sys
from typing import Any

ZSTD = os.environ.get("ZSTD_BIN", "zstd")
SURFACE_OPS = {"append", "replace"}
CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
LATIN_RE = re.compile(r"[A-Za-z]")
WS_RE = re.compile(r"\s+")
# Gaps between consecutive primary-model calls larger than this count as a wake boundary.
WAKE_GAP_MS_DEFAULT = 30 * 60 * 1000


def cjk_share(text: str) -> tuple[int, int]:
    return len(CJK_RE.findall(text)), len(LATIN_RE.findall(text))


def text_of_content(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict) and isinstance(item.get("text"), str):
                if item.get("type") in (None, "text"):
                    parts.append(item["text"])
        return "\n".join(parts)
    return ""


def iter_lines(path: str):
    proc = subprocess.Popen([ZSTD, "-dc", path], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    assert proc.stdout is not None
    try:
        for raw in proc.stdout:
            line = raw.decode("utf-8", errors="replace").strip()
            if line:
                yield line
    finally:
        proc.stdout.close()
        proc.wait()


def scan_session(path: str, wake_gap_ms: int, include_previews: bool) -> dict[str, Any]:
    header: dict[str, Any] = {}
    type_counts: collections.Counter[str] = collections.Counter()
    tool_calls: collections.Counter[str] = collections.Counter()
    ptc: collections.Counter[str] = collections.Counter()
    user_kinds: collections.Counter[str] = collections.Counter()
    models: collections.Counter[str] = collections.Counter()
    efforts: collections.Counter[str] = collections.Counter()
    user_lens: list[int] = []
    user_cjk = 0
    user_latin = 0
    first_user_preview = ""
    assistant_times: list[int] = []
    usage_timeline: list[dict[str, Any]] = []
    summaries: list[dict[str, Any]] = []
    prunes = 0
    surface_seqs = 0
    turns = 0
    steps = 0
    max_seq = -1
    total_events = 0
    first_time: int | None = None
    last_time: int | None = None
    title: str | None = None
    title_source: str | None = None
    error_results = 0
    tool_result_tokens_est = 0
    compaction_starts = 0
    compaction_ends = 0
    surface_op_dict_count = 0
    compacted_summary_user_msgs = 0
    compacted_summary_user_seqs: list[int] = []
    context_windows: collections.Counter[int] = collections.Counter()
    end_seed = 0

    for line in iter_lines(path):
        try:
            o = json.loads(line)
        except json.JSONDecodeError:
            type_counts["<malformed>"] += 1
            continue
        t = o.get("type")
        if t == "session":
            header = o
            continue
        if not isinstance(t, str) or not isinstance(o.get("seq"), int):
            continue
        total_events += 1
        seq = o["seq"]
        max_seq = max(max_seq, seq)
        tm = o.get("time")
        if isinstance(tm, int):
            first_time = tm if first_time is None else min(first_time, tm)
            last_time = tm if last_time is None else max(last_time, tm)
        type_counts[t] += 1
        so = o.get("surfaceOp")
        if isinstance(so, str) and so in SURFACE_OPS:
            surface_seqs += 1
        elif isinstance(so, dict):
            # Fork/seed replace marker (e.g. {"op":"replace","startSeq":..,"endSeq":..});
            # not modelled by src/projector.ts, so flagged for compatibility screening.
            surface_op_dict_count += 1
        data = o.get("data") if isinstance(o.get("data"), dict) else {}
        if t == "turn/start":
            turns += 1
        elif t == "step/start":
            steps += 1
        elif t == "tool/call":
            tool_calls[str(data.get("name"))] += 1
        elif t == "tool/ptc-dispatch":
            ptc[str(data.get("name"))] += 1
        elif t == "user/message":
            kind = "user"
            src = data.get("source")
            if isinstance(src, dict) and isinstance(src.get("kind"), str):
                kind = src["kind"]
            user_kinds[kind] += 1
            txt = text_of_content(data.get("content"))
            n = len(txt)
            user_lens.append(n)
            c, l = cjk_share(txt)
            user_cjk += c
            user_latin += l
            if "<compacted-summary>" in txt:
                compacted_summary_user_msgs += 1
                compacted_summary_user_seqs.append(seq)
            if include_previews and not first_user_preview and kind == "user":
                first_user_preview = WS_RE.sub(" ", txt)[:200]
        elif t == "request/context":
            cw = data.get("contextWindow")
            if isinstance(cw, int):
                context_windows[cw] += 1
        elif t == "session/end-seed":
            end_seed += 1
        elif t == "assistant/message":
            if isinstance(tm, int):
                assistant_times.append((seq, tm))
            u = data.get("usage")
            if isinstance(u, dict):
                rec = {"seq": seq, "time": tm}
                for k in ("inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"):
                    if isinstance(u.get(k), (int, float)):
                        rec[k] = u[k]
                if "inputTokens" in rec and isinstance(rec.get("cacheReadTokens"), (int, float)) and rec["inputTokens"] > 0:
                    rec["cacheReadRatio"] = round(rec["cacheReadTokens"] / rec["inputTokens"], 4)
                usage_timeline.append(rec)
        elif t == "tool/result":
            msg = data.get("message")
            if isinstance(msg, dict):
                content = msg.get("content")
                txt = text_of_content(content)
                tool_result_tokens_est += math.ceil(len(txt) / 4) + 4
                if isinstance(msg.get("isError"), bool) and msg.get("isError"):
                    error_results += 1
                elif isinstance(msg.get("role"), str) and msg.get("role") == "tool" and isinstance(data.get("meta"), dict):
                    if data["meta"].get("isError") is True:
                        error_results += 1
        elif t == "request/header":
            h = data.get("header") if isinstance(data.get("header"), dict) else {}
            cfg = h.get("config") if isinstance(h.get("config"), dict) else {}
            models[f"{cfg.get('provider')}/{cfg.get('model')}"] += 1
            if isinstance(cfg.get("reasoningEffort"), str):
                efforts[cfg["reasoningEffort"]] += 1
        elif t == "compaction/prune":
            prunes += 1
        elif t == "compaction/start":
            compaction_starts += 1
        elif t == "compaction/end":
            compaction_ends += 1
        elif t == "compaction/summary":
            s = data.get("summary")
            s_txt = text_of_content(s)
            if not s_txt and isinstance(data.get("rawOutput"), list):
                s_txt = text_of_content(data.get("rawOutput"))
            sr = data.get("shadowedRange") if isinstance(data.get("shadowedRange"), dict) else {}
            ss = data.get("shadowedSeqs")
            usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
            summaries.append(
                {
                    "seq": seq,
                    "time": tm,
                    "compactionId": data.get("compactionId"),
                    "provider": data.get("provider"),
                    "model": data.get("model"),
                    "maxTokens": data.get("maxTokens"),
                    "llmStreamCall": data.get("llmStreamCall"),
                    "shadowedRange": {"start": sr.get("start"), "end": sr.get("end")},
                    "shadowedSeqsCount": len(ss) if isinstance(ss, list) else None,
                    "shadowedTokenCount": data.get("shadowedTokenCount"),
                    "summaryChars": len(s_txt),
                    "summaryEstimatedTokens": math.ceil(len(s_txt) / 4) + 4 if s_txt else 0,
                    "usage": {k: v for k, v in usage.items() if isinstance(v, (int, float))},
                }
            )
        elif t == "session/title":
            title = data.get("title") if isinstance(data.get("title"), str) else None
            title_source = data.get("source") if isinstance(data.get("source"), str) else None

    # Wake timeline from assistant call gaps.
    wakes: list[dict[str, Any]] = []
    for (s1, t1), (s2, t2) in zip(assistant_times, assistant_times[1:]):
        gap = t2 - t1
        if gap >= wake_gap_ms:
            before = [u for u in usage_timeline if u["seq"] == s1]
            after = [u for u in usage_timeline if u["seq"] == s2]
            wakes.append(
                {
                    "afterSeq": s1,
                    "beforeSeq": s2,
                    "gapMs": gap,
                    "gapHours": round(gap / 3_600_000, 2),
                    "cacheReadRatioBeforeWake": before[0].get("cacheReadRatio") if before else None,
                    "cacheReadRatioAfterWake": after[0].get("cacheReadRatio") if after else None,
                    "inputTokensAfterWake": after[0].get("inputTokens") if after else None,
                }
            )

    direct = sum(tool_calls.values())
    nested = sum(ptc.values())
    user_total = sum(user_lens)
    duration_h = round((last_time - first_time) / 3_600_000, 2) if first_time is not None and last_time is not None else None
    cache_reported = [u for u in usage_timeline if "cacheReadTokens" in u]
    rec = {
        "path": path,
        "archiveBytes": os.path.getsize(path),
        "sessionId": header.get("id"),
        "formatVersion": header.get("version"),
        "cwd": header.get("cwd"),
        "createdAt": header.get("createdAt"),
        "origin": header.get("origin"),
        "delegationDepth": header.get("delegationDepth"),
        "parentSession": header.get("parentSession"),
        "agentPreset": header.get("agentPreset"),
        "isSeeded": header.get("isSeeded"),
        "title": title,
        "titleSource": title_source,
        "totalEvents": total_events,
        "maxSeq": max_seq,
        "firstTime": first_time,
        "lastTime": last_time,
        "durationHours": duration_h,
        "turns": turns,
        "steps": steps,
        "surfaceSeqs": surface_seqs,
        "surfaceOpDictCount": surface_op_dict_count,
        "projectorCompatibleSurfaceOps": surface_op_dict_count == 0,
        "eventTypeCounts": dict(sorted(type_counts.items())),
        "toolCalls": dict(tool_calls.most_common()),
        "ptcDispatches": dict(ptc.most_common()),
        "directToolCalls": direct,
        "ptcDispatchCount": nested,
        "runCodeShare": round(nested / (direct + nested), 3) if (direct + nested) else 0.0,
        "editTestLoopSignals": {
            "edit": tool_calls.get("edit", 0) + ptc.get("edit", 0),
            "write": tool_calls.get("write", 0) + ptc.get("write", 0),
            "bash": tool_calls.get("bash", 0) + ptc.get("bash", 0),
            "read": tool_calls.get("read", 0) + ptc.get("read", 0),
        },
        "userMessages": sum(user_kinds.values()),
        "userSourceKinds": dict(user_kinds.most_common()),
        "userTextChars": user_total,
        "userCjkChars": user_cjk,
        "userLatinChars": user_latin,
        "userCjkShare": round(user_cjk / (user_cjk + user_latin), 3) if (user_cjk + user_latin) else 0.0,
        "userTurnLenChars": {
            "min": min(user_lens) if user_lens else 0,
            "median": int(statistics.median(user_lens)) if user_lens else 0,
            "max": max(user_lens) if user_lens else 0,
            "shortTurnsLe120": sum(1 for n in user_lens if n <= 120),
        },
        "toolResultErrorCount": error_results,
        "toolResultTokensEst": tool_result_tokens_est,
        "subagentSettled": type_counts.get("subagent/settled", 0),
        "jobRegistered": type_counts.get("job/registered", 0),
        "webFetchLike": sum(v for k, v in {**tool_calls, **ptc}.items() if re.search(r"web|fetch|search|browse|curl", k, re.I)),
        "models": dict(models.most_common()),
        "reasoningEfforts": dict(efforts.most_common()),
        "compactionSummaries": summaries,
        "compactionStarts": compaction_starts,
        "compactionEnds": compaction_ends,
        "compactionPrunes": prunes,
        "compactedSummaryUserMessages": compacted_summary_user_msgs,
        "compactedSummaryUserSeqs": compacted_summary_user_seqs,
        "contextWindows": {str(k): v for k, v in context_windows.most_common()},
        "sessionEndSeed": end_seed,
        "assistantCalls": len(assistant_times),
        "usageSamples": len(usage_timeline),
        "cacheReadReportedSamples": len(cache_reported),
        "cacheTelemetryAvailable": bool(cache_reported),
        "wakes": wakes,
        "wakeCount": len(wakes),
        "usageTimeline": usage_timeline,
    }
    if include_previews:
        rec["firstUserPreview"] = first_user_preview
    return rec


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", action="append", required=True, help="Session storage root (repeatable).")
    ap.add_argument("--out", required=True, help="Output JSON path (must be gitignored if --include-previews).")
    ap.add_argument("--format-version", type=int, default=4, help="Only session.v<version>.jsonl.zstd archives.")
    ap.add_argument("--wake-gap-ms", type=int, default=WAKE_GAP_MS_DEFAULT)
    ap.add_argument("--include-previews", action="store_true", help="Include bounded first human turn preview (gitignored output only).")
    ap.add_argument("--label", default=None, help="Label recorded on every record (e.g. 'local', 'desktop').")
    args = ap.parse_args(argv)

    paths: list[str] = []
    for root in args.root:
        paths.extend(glob.glob(os.path.join(os.path.expanduser(root), "**", f"session.v{args.format_version}.jsonl.zstd"), recursive=True))
    paths = sorted(set(paths))
    records: list[dict[str, Any]] = []
    failures: list[dict[str, str]] = []
    for p in paths:
        try:
            rec = scan_session(p, args.wake_gap_ms, args.include_previews)
            if args.label:
                rec["label"] = args.label
            records.append(rec)
        except Exception as exc:  # noqa: BLE001 - record and continue
            failures.append({"path": p, "error": f"{type(exc).__name__}: {exc}"})
    records.sort(key=lambda r: (-(r["surfaceSeqs"] or 0), r["sessionId"] or ""))
    out = {
        "schemaVersion": 1,
        "generatedAt": None,  # filled by caller for determinism when needed
        "roots": args.root,
        "formatVersion": args.format_version,
        "wakeGapMs": args.wake_gap_ms,
        "includePreviews": args.include_previews,
        "scannedArchives": len(paths),
        "sessions": records,
        "failures": failures,
    }
    payload = json.dumps(out, ensure_ascii=False, indent=1, sort_keys=True) + "\n"
    if args.out == "-":
        sys.stdout.write(payload)
    else:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(payload)
    print(f"scanned={len(paths)} ok={len(records)} failed={len(failures)} -> {args.out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
