"""CLI for recorded-session analysis only; contains no network/model client."""
from __future__ import annotations

import argparse
import sys

from .analyzer import analyze, write_json, write_report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m eval.longitudinal",
        description="Deterministic longitudinal regret/ROI analysis of recorded DSH JSONL and receipts.",
    )
    parser.add_argument("--session", required=True, help="session JSONL or session.jsonl.zstd archive")
    parser.add_argument("--receipts", action="append", default=[], help="diagnostic receipt JSONL (repeatable)")
    parser.add_argument("--after-seq", type=int, default=None, help="first compaction seq to analyze")
    parser.add_argument("--output", required=True, help="result JSON path")
    parser.add_argument("--report", required=True, help="report Markdown path")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        result = analyze(args.session, args.receipts, args.after_seq)
        write_json(result, args.output)
        write_report(result, args.report)
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"longitudinal analysis failed: {exc}", file=sys.stderr)
        return 2
    print(f"wrote {args.output} and {args.report}; liveModelCalls=0", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
