"""Actual paired-wake ROI and blocking/background latency ledgers."""
from __future__ import annotations

from typing import Any, Iterable

from .model import Compaction, RecordedEvent, UsageSemantics, not_measured
from .usage import normalize_usage


def _onto_compactions(compactions: Iterable[Compaction]) -> list[Compaction]:
    return [compaction for compaction in compactions if compaction.producer == "onto-compact"]


def _receipt_spend(receipt: dict[str, Any]) -> dict[str, Any]:
    spend = receipt.get("spend") if isinstance(receipt.get("spend"), dict) else {}
    primary = spend.get("primary") if isinstance(spend.get("primary"), dict) else {}
    usage_raw = primary.get("usage") if isinstance(primary.get("usage"), dict) else {}
    semantics = primary.get("usageSemantics", UsageSemantics.DSH_ANTHROPIC.value)
    usage = normalize_usage(usage_raw, semantics)
    cheap = spend.get("cheapModel") if isinstance(spend.get("cheapModel"), dict) else {}
    cheap_input = cheap.get("inputTokens", 0)
    cheap_output = cheap.get("outputTokens", 0)
    jev_questions = spend.get("jevQuestions", 0)
    if not isinstance(cheap_input, int) or not isinstance(cheap_output, int) or not isinstance(jev_questions, int):
        raise ValueError("cheapModel token counts and jevQuestions must be integers")
    return {
        "primaryUncachedInputTokens": usage.uncached_input_tokens,
        "primaryOutputTokens": usage.output_tokens,
        "primaryCacheReadTokens": usage.cache_read_tokens,
        "cheapModelTokens": cheap_input + cheap_output,
        "jevQuestions": jev_questions,
        "measuredCompactionCostUsd": spend.get("measuredCompactionCostUsd"),
    }


def detect_roi(
    events: Iterable[RecordedEvent],
    compactions: Iterable[Compaction],
    receipts: Iterable[dict[str, Any]],
) -> dict[str, Any]:
    """Compute actual ROI only for complete, measured observation windows.

    Realized savings require paired baseline/onto wake observations.  An onto
    compaction with a complete window and no wakes has realized savings of zero;
    this deliberately exposes negative zero-wake idle compactions.
    """

    onto = _onto_compactions(compactions)
    if not onto:
        return not_measured("No live onto-compact production compaction sequence exists.", compactions=[])
    event_list = list(events)
    receipt_by_id = {receipt["compactionId"]: receipt for receipt in receipts}
    rows: list[dict[str, Any]] = []
    for compaction in onto:
        end_events = [
            event for event in event_list
            if event.event_type == "compaction/end" and event.data.get("compactionId") == compaction.compaction_id
        ]
        complete = any(event.data.get("observationWindowComplete") is True for event in end_events)
        wakes = [
            event for event in event_list
            if event.event_type == "wake/observed" and event.data.get("compactionId") == compaction.compaction_id
        ]
        receipt = receipt_by_id.get(compaction.compaction_id)
        if receipt is None:
            rows.append(not_measured("Missing onto-compact receipt.", compactionId=compaction.compaction_id))
            continue
        if not complete:
            rows.append(not_measured("Longitudinal observation window is incomplete.", compactionId=compaction.compaction_id))
            continue
        try:
            spend = _receipt_spend(receipt)
        except (TypeError, ValueError) as exc:
            rows.append(not_measured(f"Malformed receipt spend: {exc}", compactionId=compaction.compaction_id))
            continue
        paired = all(
            isinstance(event.data.get("baselineUncachedInputTokens"), int)
            and isinstance(event.data.get("actualUncachedInputTokens"), int)
            for event in wakes
        )
        if not paired:
            rows.append(not_measured("A wake lacks paired baseline/actual uncached token counts.", compactionId=compaction.compaction_id))
            continue
        realized = sum(
            event.data["baselineUncachedInputTokens"] - event.data["actualUncachedInputTokens"]
            for event in wakes
        )
        primary_spend = spend["primaryUncachedInputTokens"] + spend["primaryOutputTokens"]
        net = realized - primary_spend
        cost_fields = [
            event.data.get("baselineCostUsd") for event in wakes
        ] + [event.data.get("actualCostUsd") for event in wakes] + [spend["measuredCompactionCostUsd"]]
        if all(isinstance(value, (int, float)) and not isinstance(value, bool) for value in cost_fields):
            baseline_cost = sum(event.data["baselineCostUsd"] for event in wakes)
            actual_cost = sum(event.data["actualCostUsd"] for event in wakes)
            net_usd: dict[str, Any] = {
                "status": "MEASURED",
                "value": baseline_cost - actual_cost - spend["measuredCompactionCostUsd"],
            }
        else:
            net_usd = not_measured("Paired wake costs and measured compaction USD cost are required.")
        rows.append(
            {
                "status": "MEASURED",
                "compactionId": compaction.compaction_id,
                "triggerKind": receipt.get("cacheAndTrigger", {}).get("triggerKind"),
                "observedWakeCount": len(wakes),
                "wakeIds": [event.data.get("wakeId") for event in wakes],
                "realizedUncachedPrimaryTokensSaved": realized,
                **spend,
                "primaryTokenSpend": primary_spend,
                "netPrimaryTokens": net,
                "negativeZeroWakeIdleCompaction": (
                    not wakes
                    and receipt.get("cacheAndTrigger", {}).get("triggerKind") == "pre_ttl_idle"
                    and net < 0
                ),
                "netUsd": net_usd,
            }
        )
    measured = [row for row in rows if row["status"] == "MEASURED"]
    return {
        "status": "MEASURED" if len(measured) == len(rows) else "PARTIAL",
        "compactions": rows,
        "totals": {
            "realizedUncachedPrimaryTokensSaved": sum(row["realizedUncachedPrimaryTokensSaved"] for row in measured),
            "primaryTokenSpend": sum(row["primaryTokenSpend"] for row in measured),
            "netPrimaryTokens": sum(row["netPrimaryTokens"] for row in measured),
            "cheapModelTokens": sum(row["cheapModelTokens"] for row in measured),
            "jevQuestions": sum(row["jevQuestions"] for row in measured),
            "negativeZeroWakeIdleCompactions": sum(row["negativeZeroWakeIdleCompaction"] for row in measured),
        },
        "unitBoundary": "Cheap-model tokens and JEV questions are not converted into primary tokens or USD without measured prices.",
    }


def detect_latency(
    compactions: Iterable[Compaction], receipts: Iterable[dict[str, Any]]
) -> dict[str, Any]:
    onto = _onto_compactions(compactions)
    if not onto:
        return not_measured("No live onto-compact production latency sequence exists.", compactions=[])
    receipt_by_id = {receipt["compactionId"]: receipt for receipt in receipts}
    rows: list[dict[str, Any]] = []
    for compaction in onto:
        receipt = receipt_by_id.get(compaction.compaction_id)
        if receipt is None:
            rows.append(not_measured("Missing onto-compact receipt.", compactionId=compaction.compaction_id))
            continue
        cache = receipt.get("cacheAndTrigger") if isinstance(receipt.get("cacheAndTrigger"), dict) else {}
        latency = cache.get("latenciesMs") if isinstance(cache.get("latenciesMs"), dict) else {}
        total = latency.get("total")
        blocking = latency.get("blockingPreStepMs")
        background = latency.get("backgroundMs")
        if background is None and isinstance(total, (int, float)) and isinstance(blocking, (int, float)):
            if cache.get("triggerKind") == "pre_ttl_idle" or cache.get("executionMode") == "background":
                background = max(total - blocking, 0)
        rows.append(
            {
                "status": "MEASURED" if isinstance(blocking, (int, float)) and isinstance(background, (int, float)) else "PARTIAL",
                "compactionId": compaction.compaction_id,
                "triggerKind": cache.get("triggerKind"),
                "turnBlockingMs": blocking if isinstance(blocking, (int, float)) else None,
                "backgroundMs": background if isinstance(background, (int, float)) else None,
                "totalMs": total if isinstance(total, (int, float)) else None,
            }
        )
    return {
        "status": "MEASURED" if all(row["status"] == "MEASURED" for row in rows) else "PARTIAL",
        "compactions": rows,
        "turnBlockingMs": sum(row["turnBlockingMs"] or 0 for row in rows),
        "backgroundMs": sum(row["backgroundMs"] or 0 for row in rows),
    }
