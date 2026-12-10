#!/usr/bin/env python3
"""Extract a native DSH compaction checkpoint without invoking any model/runtime.

The input must be a frozen ``session.v*.jsonl.zstd`` recording. Output is written
only beneath the caller-selected evidence directory, which should be gitignored.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
from pathlib import Path
from typing import Any


def content_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            item.get("text", "")
            for item in content
            if isinstance(item, dict) and item.get("type") in (None, "text")
        )
    return ""


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def extract(recording: Path, baseline_seq: int, out_dir: Path) -> dict[str, Any]:
    proc = subprocess.run(
        [os.environ.get("ZSTD_BIN", "zstd"), "-dc", str(recording)],
        check=True,
        capture_output=True,
    )
    header: dict[str, Any] = {}
    event: dict[str, Any] | None = None
    retained: list[dict[str, Any]] = []
    for raw in proc.stdout.decode("utf-8").splitlines():
        if not raw.strip():
            continue
        item = json.loads(raw)
        if item.get("type") == "session":
            header = item
            continue
        if item.get("type") == "compaction/summary" and item.get("seq") == baseline_seq:
            event = item
        elif event is not None and item.get("type") == "compaction/summary":
            break
    if event is None:
        raise ValueError(f"native compaction/summary seq {baseline_seq} not found")
    data = event.get("data") or {}
    shadowed = data.get("shadowedRange") or {}
    end = shadowed.get("end")
    for raw in proc.stdout.decode("utf-8").splitlines():
        if not raw.strip():
            continue
        item = json.loads(raw)
        seq = item.get("seq")
        if isinstance(end, int) and isinstance(seq, int) and end < seq < baseline_seq:
            retained.append(item)

    summary = content_text(data.get("summary")) or content_text(data.get("rawOutput"))
    if not summary:
        raise ValueError("native compaction has no textual summary")
    summary_bytes = (summary + "\n").encode("utf-8")
    result = {
        "schemaVersion": 1,
        "sessionId": header.get("id"),
        "recordingFormatVersion": header.get("version"),
        "baselineSummarySeq": baseline_seq,
        "compactionId": data.get("compactionId"),
        "shadowedRange": shadowed,
        "shadowedSeqs": data.get("shadowedSeqs"),
        "shadowedTokenCount": data.get("shadowedTokenCount"),
        "provider": data.get("provider"),
        "model": data.get("model"),
        "maxTokens": data.get("maxTokens"),
        "usage": data.get("usage"),
        "summarySha256": sha256_bytes(summary_bytes),
        "summaryChars": len(summary),
        "summaryEstimatedTokens": (len(summary) + 3) // 4 + 4,
        "retainedTailRange": {
            "start": end + 1 if isinstance(end, int) else None,
            "end": baseline_seq - 1,
            "eventCount": len(retained),
        },
        "compactionSummaryEvent": event,
        "retainedTailEvents": retained,
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "baseline-summary.md").write_bytes(summary_bytes)
    (out_dir / "baseline-summary.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    retained_text = "\n\n".join(
        f"[seq {item['seq']} {item.get('type')}]\n"
        + content_text((item.get("data") or {}).get("content"))
        + content_text(((item.get("data") or {}).get("message") or {}).get("content"))
        for item in retained
        if content_text((item.get("data") or {}).get("content"))
        or content_text(((item.get("data") or {}).get("message") or {}).get("content"))
    )
    (out_dir / "retained-tail.md").write_text(retained_text + ("\n" if retained_text else ""), encoding="utf-8")
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("recording", type=Path)
    parser.add_argument("baseline_seq", type=int)
    parser.add_argument("out_dir", type=Path)
    args = parser.parse_args()
    result = extract(args.recording, args.baseline_seq, args.out_dir)
    print(json.dumps({
        "sessionId": result["sessionId"],
        "baselineSummarySeq": result["baselineSummarySeq"],
        "summarySha256": result["summarySha256"],
        "summaryChars": result["summaryChars"],
        "retainedTailRange": result["retainedTailRange"],
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
