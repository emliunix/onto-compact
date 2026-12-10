#!/usr/bin/env python3
"""Summarize the controlled concurrency-scaling measurement.

Reads eval/l2 raw report JSONs plus the driver shell's walltimes.tsv and emits a
JSON + Markdown table with the numbers design/11 needs: wall time, error rate,
cache-read ratio, and 429 requeue telemetry per concurrency level.

Usage:
    python3 eval/l2/tools/summarize_concurrency.py --out-dir worklog/evidence/smoke-audit/concurrency
"""

from __future__ import annotations

import argparse
import json
import os
import re
from typing import Any


def load_walltimes(path: str) -> dict[str, dict[str, Any]]:
    rows: dict[str, dict[str, Any]] = {}
    if not os.path.exists(path):
        return rows
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            m = re.match(
                r"run_rc=(\d+) walltime=(\d+)s level=(\d+) tag=(\S+)", line.strip()
            )
            if not m:
                continue
            rc, wall, level, tag = m.groups()
            rows[tag] = {"rc": int(rc), "shellWallS": int(wall), "level": int(level)}
    return rows


def summarize_report(path: str) -> dict[str, Any]:
    with open(path, encoding="utf-8") as fh:
        report = json.load(fh)
    if len(report.get("candidates", [])) != 1:
        raise ValueError(f"{path}: expected exactly one candidate")
    cand = report["candidates"][0]
    telemetry = cand["telemetry"]
    runs = [
        run
        for case in cand.get("caseResults", [])
        for run in case.get("runs", [])
    ]
    probe_count = len(runs)
    errored = sum(1 for run in runs if run.get("errorKind") is not None)
    passed = sum(1 for run in runs if run.get("grade", {}).get("passed") is True)
    usage_probes = sum(1 for run in runs if run.get("usage") is not None)
    cache_reporting = sum(
        1
        for run in runs
        if run.get("usage", {}).get("cacheReadTokens") is not None
    )
    warmup = telemetry.get("warmupUsage") or {}
    rate_limit = telemetry.get("rateLimit") or {}
    return {
        "generatedAt": report.get("generatedAt"),
        "profile": report.get("profile"),
        "k": report.get("k"),
        "concurrency": report.get("concurrency"),
        "executedCases": (report.get("tierLaw") or {}).get("executedCaseCount"),
        "probeCount": probe_count,
        "passed": passed,
        "errored": errored,
        "errorRate": errored / probe_count if probe_count else None,
        "usageReportingProbes": usage_probes,
        "cacheReportingProbes": cache_reporting,
        "cacheReadRatio": telemetry.get("cacheReadRatio"),
        "totalInputTokens": telemetry.get("totalInputTokens"),
        "totalCacheReadTokens": telemetry.get("totalCacheReadTokens"),
        "totalOutputTokens": telemetry.get("totalOutputTokens"),
        "candidateWallMs": telemetry.get("wallClockMs"),
        "meanProbeLatencyMs": telemetry.get("meanProbeLatencyMs"),
        "maxProbeLatencyMs": telemetry.get("maxProbeLatencyMs"),
        "warmupLatencyMs": telemetry.get("warmupLatencyMs"),
        "warmupInputTokens": warmup.get("inputTokens"),
        "warmupCacheReadTokens": warmup.get("cacheReadTokens"),
        "requeuedProbes": rate_limit.get("requeuedProbes", 0),
        "backoffEvents": rate_limit.get("backoffEvents", 0),
        "totalBackoffMs": rate_limit.get("totalBackoffMs", 0),
        "minConcurrency": rate_limit.get("minConcurrency", report.get("concurrency")),
        "truncationRiskRuns": telemetry.get("truncationRiskRuns"),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()
    out_dir = args.out_dir
    walls = load_walltimes(os.path.join(out_dir, "walltimes.tsv"))

    rows: list[dict[str, Any]] = []
    for name in sorted(os.listdir(out_dir)):
        if not (name.startswith("raw-") and name.endswith(".json")):
            continue
        tag = name[len("raw-") : -len(".json")]
        path = os.path.join(out_dir, name)
        row = summarize_report(path)
        row["tag"] = tag
        row.update(walls.get(tag, {}))
        rows.append(row)

    rows.sort(key=lambda row: row.get("tag", ""))
    result = {"outDir": out_dir, "runs": rows}
    json_path = os.path.join(out_dir, "concurrency-summary.json")
    with open(json_path, "w", encoding="utf-8") as fh:
        json.dump(result, fh, indent=2)
        fh.write("\n")

    lines = [
        "| tag | level | shell wall s | candidate wall s | errors | error rate | cache-read ratio | 429 requeues | min lane concurrency |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for row in rows:
        cache = row.get("cacheReadRatio")
        err = row.get("errorRate")
        lines.append(
            "| {tag} | {level} | {shell} | {cand} | {errors}/{probes} | {err} | {cache} | {req} | {minc} |".format(
                tag=row.get("tag"),
                level=row.get("level", row.get("concurrency")),
                shell=row.get("shellWallS", "n/a"),
                cand=(
                    f"{row['candidateWallMs'] / 1000:.1f}"
                    if row.get("candidateWallMs") is not None
                    else "n/a"
                ),
                errors=row.get("errored"),
                probes=row.get("probeCount"),
                err=f"{err:.3f}" if err is not None else "n/a",
                cache=f"{cache:.3f}" if cache is not None else "n/a",
                req=row.get("requeuedProbes"),
                minc=row.get("minConcurrency"),
            )
        )
    table = "\n".join(lines) + "\n"
    md_path = os.path.join(out_dir, "concurrency-summary.md")
    with open(md_path, "w", encoding="utf-8") as fh:
        fh.write(table)
    print(table, end="")
    print(f"wrote {json_path} and {md_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
