"""Top-level deterministic analysis and JSON/Markdown artifact generation."""
from __future__ import annotations

import json
from collections import Counter
from dataclasses import asdict
from pathlib import Path
from typing import Any, Iterable

from .ingest import extract_compactions, load_receipts, load_session, sha256_file
from .lifecycle import detect_episode_churn, detect_instinct_ledger
from .model import Compaction, RecordedEvent, UsageSemantics, not_measured
from .regret import detect_rereads
from .roi import detect_latency, detect_roi
from .usage import normalize_usage

SCHEMA_VERSION = 1

REQUIRED_FUTURE_DSH_FIELDS: list[dict[str, Any]] = [
    {
        "record": "all session records",
        "required": ["sessionId", "seq", "time", "type", "data"],
        "conditional": ["data.turn for turn-associated records", "data.compactionId and data.parentCompactionId for compaction-associated records"],
    },
    {
        "record": "wake/observed",
        "required": [
            "data.wakeId", "data.turn", "data.compactionId", "data.baselineWakeId",
            "data.baselineUncachedInputTokens", "data.actualUncachedInputTokens",
        ],
        "optional": ["data.baselineCostUsd", "data.actualCostUsd (both required for USD ROI)"],
    },
    {
        "record": "compaction/end (onto-compact)",
        "required": [
            "data.producer=\"onto-compact\"", "data.compactionId", "data.turn",
            "data.observationWindowComplete (true only after the full ROI window)",
        ],
    },
    {
        "record": "episode/closed, episode/reopened, episode/stub-drill-down",
        "required": ["data.episodeId", "data.compactionId", "data.wakeIndex", "data.turn"],
        "conditional": ["data.drillDownSeq for episode/stub-drill-down"],
    },
    {
        "record": "instinct/lifecycle",
        "required": [
            "data.instinctId", "data.scope", "data.state", "data.compactionId", "data.turn",
            "data.reason (nullable)", "data.successorId (nullable)",
        ],
        "allowed": {
            "scope": ["repo/env", "user", "session"],
            "state": ["active", "confirmed", "narrowed", "superseded", "evicted"],
        },
    },
    {
        "record": "tool/call or tool/ptc-dispatch named session_event_read",
        "required": ["data.turn", "data.callId or data.subCallId", "data.arguments"],
        "conditional": ["data.arguments.seqs", "or data.arguments.startSeq plus data.arguments.endSeq"],
    },
    {
        "record": "diagnostic receipt (one JSON object per compaction)",
        "required": [
            "sessionId", "compactionId", "parentCompactionId", "cacheAndTrigger.triggerKind",
            "cacheAndTrigger.latenciesMs.total", "cacheAndTrigger.latenciesMs.blockingPreStepMs",
            "spend.primary.usageSemantics", "spend.primary.usage",
            "spend.cheapModel.inputTokens", "spend.cheapModel.outputTokens", "spend.jevQuestions",
        ],
        "conditional": [
            "cacheAndTrigger.latenciesMs.backgroundMs (or derivable background total minus blocking for pre_ttl_idle)",
            "spend.measuredCompactionCostUsd for USD ROI",
        ],
    },
]


def _native_usage(events: Iterable[RecordedEvent], compaction: Compaction) -> dict[str, Any]:
    post = [
        event for event in events
        if event.seq > compaction.seq and event.event_type == "assistant/message" and isinstance(event.data.get("usage"), dict)
    ]
    first_by_turn: dict[int, RecordedEvent] = {}
    for event in post:
        if event.turn is not None:
            first_by_turn.setdefault(event.turn, event)
    wake_turns = {
        event.turn for event in events
        if event.seq > compaction.seq and event.event_type == "turn/start" and event.turn is not None
    }
    calls: list[dict[str, Any]] = []
    for turn, event in sorted(first_by_turn.items()):
        usage = normalize_usage(event.data["usage"], UsageSemantics.DSH_ANTHROPIC)
        calls.append(
            {
                "turn": turn,
                "seq": event.seq,
                "timeMs": event.time_ms,
                "isSubsequentTurnStartWake": turn in wake_turns,
                "uncachedInputTokens": usage.uncached_input_tokens,
                "cacheReadTokens": usage.cache_read_tokens,
                "cacheReadReported": usage.cache_read_reported,
                "totalInputTokens": usage.total_input_tokens,
                "outputTokens": usage.output_tokens,
                "noCacheRead": usage.cache_read_tokens == 0,
            }
        )
    all_normalized = [normalize_usage(event.data["usage"], UsageSemantics.DSH_ANTHROPIC) for event in post]
    return {
        "semantics": UsageSemantics.DSH_ANTHROPIC.value,
        "inputTokensMeaning": "uncached portion; cacheReadTokens is separate",
        "assistantCallCount": len(post),
        "uncachedPrimaryInputTokens": sum(usage.uncached_input_tokens for usage in all_normalized),
        "cacheReadTokens": sum(usage.cache_read_tokens for usage in all_normalized),
        "primaryOutputTokens": sum(usage.output_tokens for usage in all_normalized),
        "firstPrimaryCallPerTurn": calls,
        "noCacheReadTurns": [call["turn"] for call in calls if call["noCacheRead"]],
        "noCacheReadSubsequentWakeTurns": [
            call["turn"] for call in calls if call["noCacheRead"] and call["isSubsequentTurnStartWake"]
        ],
    }


def _continuation(events: Iterable[RecordedEvent], compaction: Compaction) -> dict[str, Any]:
    post = [event for event in events if event.seq > compaction.seq]
    turns = sorted({event.turn for event in post if event.turn is not None})
    wakes = [
        {"seq": event.seq, "turn": event.turn, "timeMs": event.time_ms}
        for event in post if event.event_type == "turn/start"
    ]
    return {
        "observed": bool(post),
        "postCompactionEventCount": len(post),
        "firstPostCompactionSeq": min((event.seq for event in post), default=None),
        "lastObservedSeq": max((event.seq for event in post), default=None),
        "turns": turns,
        "turnRange": [min(turns), max(turns)] if turns else None,
        "subsequentTurnStartWakeCount": len(wakes),
        "subsequentTurnStartWakes": wakes,
        "sessionEventReadCount": sum(
            event.event_type == "session/event/read"
            or (event.event_type in {"tool/call", "tool/ptc-dispatch"} and event.data.get("name") == "session_event_read")
            for event in post
        ),
    }


def _production_events(events: Iterable[RecordedEvent], onto_ids: set[str]) -> list[RecordedEvent]:
    return [event for event in events if event.data.get("compactionId") in onto_ids]


def _receipt_inventory(receipts: Iterable[dict[str, Any]]) -> dict[str, Any]:
    receipts = list(receipts)
    return {
        "evidenceClass": "offline replay only; not production onto-compact longitudinal evidence",
        "validUniqueReceiptCount": len(receipts),
        "modes": dict(sorted(Counter(str(receipt.get("mode")) for receipt in receipts).items())),
        "outcomes": dict(sorted(Counter(str(receipt.get("outcome")) for receipt in receipts).items())),
        "compactionIds": sorted(receipt["compactionId"] for receipt in receipts),
    }


def analyze(
    session_path: str | Path,
    receipt_paths: Iterable[str | Path] = (),
    after_seq: int | None = None,
) -> dict[str, Any]:
    events, event_issues, session_id = load_session(session_path)
    receipts, receipt_issues = load_receipts(receipt_paths)
    compactions = extract_compactions(events)
    if after_seq is not None:
        compactions = [compaction for compaction in compactions if compaction.seq >= after_seq]
    if not compactions:
        raise ValueError("no compaction summary/end found at or after the requested seq")
    target = compactions[0]
    onto = [compaction for compaction in compactions if compaction.producer == "onto-compact"]
    onto_ids = {compaction.compaction_id for compaction in onto}
    production_events = _production_events(events, onto_ids)
    receipt_ids = {receipt["compactionId"] for receipt in receipts}
    missing_receipts = sorted(onto_ids - receipt_ids)
    issues = [*event_issues, *receipt_issues]
    native_regret = detect_rereads(events, target)
    native_churn = detect_episode_churn(
        event for event in events if event.seq > target.seq
    )
    native_instincts = detect_instinct_ledger(
        event for event in events if event.seq > target.seq
    )
    production_roi = detect_roi(events, compactions, receipts)
    production_latency = detect_latency(compactions, receipts)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "analysisMode": "offline_deterministic",
        "liveModelCalls": 0,
        "session": {
            "sessionId": session_id,
            "archive": str(session_path),
            "archiveSha256": sha256_file(session_path),
            "eventCountAfterDeduplication": len(events),
        },
        "nativeBaseline": {
            "evidenceClass": "real native DSH post-compaction continuation; not onto-compact production",
            "compaction": {
                "compactionId": target.compaction_id,
                "seq": target.seq,
                "turn": target.turn,
                "shadowedRange": list(target.shadowed_range) if target.shadowed_range else None,
                "shadowedSeqCount": len(target.shadowed_seqs),
                "producer": target.producer,
            },
            "continuation": _continuation(events, target),
            "usage": _native_usage(events, target),
            "reReadRecallCandidates": native_regret,
            "episodeChurn": native_churn,
            "instinctLifecycle": native_instincts,
            "netROI": not_measured(
                "A native-only trace has no paired onto-compact wake arm or onto compaction spend."
            ),
        },
        "ontoCompactProduction": {
            "evidenceClass": "live production longitudinal metrics",
            "livePostCompactionSequenceExists": bool(onto),
            "reReadRecallRegret": not_measured("No live onto-compact post-compaction sequence exists."),
            "episodeChurn": detect_episode_churn(production_events) if onto else not_measured("No live onto-compact post-compaction sequence exists."),
            "instinctLifecycleAndGraduation": detect_instinct_ledger(production_events) if onto else not_measured("No live onto-compact post-compaction sequence exists."),
            "netROI": production_roi,
            "latency": production_latency,
            "savings": not_measured("No paired live baseline/onto wake observations exist."),
        },
        "replayReceipts": _receipt_inventory(receipts),
        "inputQuality": {
            "malformedOrConflictingIssueCount": sum(issue.severity == "error" for issue in issues),
            "duplicateEventOrReceiptCount": sum(issue.kind in {"duplicate_event", "duplicate_receipt"} for issue in issues),
            "missingOntoReceiptCompactionIds": missing_receipts,
            "issues": [asdict(issue) for issue in issues],
        },
        "requiredFutureDshFields": REQUIRED_FUTURE_DSH_FIELDS,
        "interpretation": {
            "regretCandidatesAreNotCausalProof": True,
            "replayReceiptsAreNotProductionEvidence": True,
            "tokenNormalization": {
                "dsh_anthropic": "uncached=inputTokens; totalInput=inputTokens+cacheReadTokens",
                "replay_prompt_inclusive": "uncached=prompt_tokens-cached_tokens; totalInput=prompt_tokens",
            },
            "roiUnits": "Net primary tokens subtract measured primary input/output spend from paired uncached-input savings. Cheap tokens, JEV questions, and USD remain separate.",
        },
    }


def write_json(result: dict[str, Any], path: str | Path) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def render_report(result: dict[str, Any]) -> str:
    native = result["nativeBaseline"]
    continuation = native["continuation"]
    usage = native["usage"]
    regret = native["reReadRecallCandidates"]
    production = result["ontoCompactProduction"]
    lines = [
        "# Longitudinal regret/ROI report — native `ac193334` after seq4548",
        "",
        "- **Mode:** deterministic offline analysis; **live model calls: 0**.",
        f"- **Session:** `{result['session']['sessionId']}`; archive SHA-256 `{result['session']['archiveSha256']}`.",
        f"- **Native compaction:** `{native['compaction']['compactionId']}` at seq{native['compaction']['seq']}, turn {native['compaction']['turn']}.",
        "- **Evidence boundary:** native continuation is measured; onto-compact production longitudinal metrics are **NOT_MEASURED**. Replay receipts are not production evidence.",
        "",
        "## 1. Native post-compaction continuation (actual observations)",
        "",
        f"The archive contains turns {continuation['turnRange'][0]}–{continuation['turnRange'][1]} after the summary, with **{continuation['subsequentTurnStartWakeCount']} subsequent turn-start wakes** (turns 28–34). This is a real post-compaction continuation, not a projected replay.",
        "",
        "DSH usage follows Anthropic semantics: `inputTokens` is uncached input and `cacheReadTokens` is separate. Replay-inclusive prompt usage must be normalized by subtracting its cached portion; the analyzer never guesses between these conventions.",
        "",
        "| Turn | First assistant seq | Uncached input | Cache read | Subsequent wake? |",
        "|---:|---:|---:|---:|:---:|",
    ]
    for call in usage["firstPrimaryCallPerTurn"]:
        lines.append(
            f"| {call['turn']} | {call['seq']} | {call['uncachedInputTokens']:,} | {call['cacheReadTokens']:,} | {'yes' if call['isSubsequentTurnStartWake'] else 'no'} |"
        )
    cold = [call for call in usage["firstPrimaryCallPerTurn"] if call["noCacheRead"]]
    cold_text = ", ".join(f"seq{call['seq']}={call['uncachedInputTokens']:,}" for call in cold)
    lines.extend(
        [
            "",
            f"Three post-summary turns have a first primary call with no cache read: {cold_text}. The later two subsequent-wake cold calls are the ~200–209k observations at seq4861 and seq4906; seq4558 is the separate 148,428-token compaction-continuation call.",
            "",
            f"Across all {usage['assistantCallCount']} post-summary assistant calls, observed uncached primary input is {usage['uncachedPrimaryInputTokens']:,} tokens, cache reads are {usage['cacheReadTokens']:,}, and output is {usage['primaryOutputTokens']:,}. These are native actuals, not savings.",
            "",
            "## 2. Shadowed re-read/recall candidates",
            "",
            f"This profile has **no `session_event_read`** after seq4548 (`sessionEventReadCount={continuation['sessionEventReadCount']}`). The decoder examined direct and nested PTC `bash`/`read`/`edit` operations; {regret['nestedAccessesDecoded']} post-compaction accesses were nested. Resource correlation identifies candidates only; `causalAttribution` remains `UNOBSERVED` and causal regret is **NOT_MEASURED**.",
            "",
            "| Classification | Count |",
            "|---|---:|",
        ]
    )
    for classification, count in regret["counts"].items():
        lines.append(f"| {classification} | {count} |")
    candidates = [item for item in regret["observations"] if item["regretCandidate"]]
    lines.extend(["", f"**Shadowed regret candidates:** {len(candidates)}. Exact observations and first/repeated-read ordinals are in JSON.", ""])
    if candidates:
        lines.extend(["| Post seq | Turn lag | Wake lag | Kind | Nested | Resource | Prior read seqs |", "|---:|---:|---:|---|:---:|---|---|"])
        for item in candidates:
            lines.append(
                f"| {item['seq']} | {item['turnLag']} | {item['wakeLag']} | {item['classification']} | {str(item['nested']).lower()} | `{item['resource']}` | {item['priorReadSeqs']} |"
            )
        lines.append("")
    lines.extend(
        [
            "Native episode churn and instinct lifecycle are also **NOT_MEASURED** where the archive has no episode/instinct lifecycle records; no such records are inferred from the summary text.",
            "",
            "## 3. Onto-compact production: explicit measurement gaps",
            "",
            "| Metric | Status | Reason |",
            "|---|---|---|",
        ]
    )
    for label, key in [
        ("Re-read/recall regret", "reReadRecallRegret"),
        ("Episode churn", "episodeChurn"),
        ("Instinct survival/graduation", "instinctLifecycleAndGraduation"),
        ("Actual net ROI", "netROI"),
        ("Background vs turn-blocking latency", "latency"),
        ("Realized savings", "savings"),
    ]:
        metric = production[key]
        lines.append(f"| {label} | {metric['status']} | {metric['reason']} |")
    lines.extend(
        [
            "",
            "No native baseline observation is used as onto-compact savings. Actual ROI requires paired baseline/onto wake usage and measured compaction spend; cheap-model tokens and JEV questions are not silently converted to primary tokens or dollars. A complete zero-wake idle window has zero realized savings and can therefore have negative net ROI.",
            "",
            "## 4. Existing replay receipts and input quality",
            "",
            f"Loaded {result['replayReceipts']['validUniqueReceiptCount']} unique replay receipts (modes: {result['replayReceipts']['modes']}; outcomes: {result['replayReceipts']['outcomes']}). They remain replay-only evidence.",
            "",
            f"Malformed/conflicting issues: {result['inputQuality']['malformedOrConflictingIssueCount']}; duplicate events/receipts excluded: {result['inputQuality']['duplicateEventOrReceiptCount']}; missing onto receipts: {result['inputQuality']['missingOntoReceiptCompactionIds']}.",
            "",
            "## 5. Exact fields required from the future DSH plugin",
            "",
            "All lifecycle records must be actual events, not fields reconstructed from checkpoint prose. `parentCompactionId` may be null but must be present on compaction-associated records.",
            "",
        ]
    )
    for record in result["requiredFutureDshFields"]:
        lines.append(f"### `{record['record']}`")
        lines.append("")
        lines.append("- Required: " + ", ".join(f"`{field}`" for field in record.get("required", [])))
        for key in ("conditional", "optional"):
            if key in record:
                lines.append(f"- {key.capitalize()}: " + "; ".join(f"`{field}`" for field in record[key]))
        if "allowed" in record:
            lines.append("- Allowed values: `" + json.dumps(record["allowed"], sort_keys=True) + "`")
        lines.append("")
    lines.extend(
        [
            "## 6. Reproduce",
            "",
            "```bash",
            "python3 -m eval.longitudinal \\",
            "  --session worklog/evidence/ac193334/session.v4.jsonl.zstd \\",
            "  --receipts worklog/evidence/ac193334/diagnostics-m2.jsonl \\",
            "  --after-seq 4548 \\",
            "  --output worklog/evidence/ac193334/longitudinal-results.json \\",
            "  --report worklog/evidence/ac193334/longitudinal-report.md",
            "```",
            "",
            "The analyzer executes no model/API client and performs no network access.",
            "",
        ]
    )
    return "\n".join(lines)


def write_report(result: dict[str, Any], path: str | Path) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(render_report(result), encoding="utf-8")
