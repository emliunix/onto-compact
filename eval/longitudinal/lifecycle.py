"""Episode churn and cross-compaction instinct lifecycle detectors."""
from __future__ import annotations

from collections import Counter, defaultdict
from typing import Any, Iterable

from .model import RecordedEvent, not_measured

_CHURN_TYPES = {"episode/closed", "episode/reopened", "episode/stub-drill-down"}
_INSTINCT_STATES = {"active", "confirmed", "narrowed", "superseded", "evicted"}
_SURVIVING_STATES = {"active", "confirmed", "narrowed"}
_GRADUATION_SCOPES = {"repo/env", "user"}


def _id(event: RecordedEvent, key: str) -> str | None:
    value = event.data.get(key)
    return value if isinstance(value, str) and value else None


def detect_episode_churn(events: Iterable[RecordedEvent]) -> dict[str, Any]:
    relevant = [event for event in events if event.event_type in _CHURN_TYPES and _id(event, "episodeId")]
    if not relevant:
        return not_measured("No episode lifecycle/drill-down events were recorded.", observations=[])
    closures = [event for event in relevant if event.event_type == "episode/closed"]
    reopens = [event for event in relevant if event.event_type == "episode/reopened"]
    drilldowns = [event for event in relevant if event.event_type == "episode/stub-drill-down"]
    churn: list[dict[str, Any]] = []
    for closed in closures:
        closed_episode = _id(closed, "episodeId")
        closed_wake = closed.data.get("wakeIndex")
        for reopened in reopens:
            if _id(reopened, "episodeId") != closed_episode or reopened.seq <= closed.seq:
                continue
            reopened_wake = reopened.data.get("wakeIndex")
            if not isinstance(closed_wake, int) or not isinstance(reopened_wake, int):
                lag = None
            else:
                lag = reopened_wake - closed_wake
            if lag is not None and 1 <= lag <= 3:
                churn.append(
                    {
                        "episodeId": closed_episode,
                        "closedSeq": closed.seq,
                        "reopenedSeq": reopened.seq,
                        "closedCompactionId": closed.data.get("compactionId"),
                        "wakeLag": lag,
                    }
                )
    drill_counts = Counter(_id(event, "episodeId") for event in drilldowns)
    drill_observations = [
        {
            "episodeId": episode_id,
            "count": count,
            "repeated": count >= 2,
            "seqs": [event.seq for event in drilldowns if _id(event, "episodeId") == episode_id],
        }
        for episode_id, count in sorted(drill_counts.items(), key=lambda item: str(item[0]))
    ]
    return {
        "status": "MEASURED",
        "closedCount": len(closures),
        "reopenedWithin1To3Wakes": len(churn),
        "closedToReopenedRate": len(churn) / len(closures) if closures else None,
        "churn": churn,
        "stubDrillDowns": drill_observations,
        "repeatedStubDrillDownEpisodes": sum(item["repeated"] for item in drill_observations),
    }


def detect_instinct_ledger(events: Iterable[RecordedEvent], graduation_min: int = 3) -> dict[str, Any]:
    relevant = [
        event for event in events
        if event.event_type == "instinct/lifecycle"
        and _id(event, "instinctId")
        and event.data.get("state") in _INSTINCT_STATES
    ]
    if not relevant:
        return not_measured("No instinct lifecycle events were recorded.", ledger=[], graduationCandidates=[])
    grouped: dict[str, list[RecordedEvent]] = defaultdict(list)
    for event in relevant:
        grouped[str(_id(event, "instinctId"))].append(event)
    ledger: list[dict[str, Any]] = []
    candidates: list[dict[str, Any]] = []
    for instinct_id, observations in sorted(grouped.items()):
        observations.sort(key=lambda event: (event.seq, event.line))
        states = [str(event.data["state"]) for event in observations]
        compaction_ids = sorted(
            {event.data["compactionId"] for event in observations if isinstance(event.data.get("compactionId"), str)}
        )
        surviving_compactions = sorted(
            {
                event.data["compactionId"]
                for event in observations
                if event.data["state"] in _SURVIVING_STATES and isinstance(event.data.get("compactionId"), str)
            }
        )
        latest = observations[-1]
        scope = latest.data.get("scope")
        entry = {
            "instinctId": instinct_id,
            "scope": scope,
            "states": states,
            "observationSeqs": [event.seq for event in observations],
            "survivalCompactionCount": len(surviving_compactions),
            "survivingCompactionIds": surviving_compactions,
            "compactionIds": compaction_ids,
            "confirmationCount": states.count("confirmed"),
            "narrowedCount": states.count("narrowed"),
            "supersededCount": states.count("superseded"),
            "evictedCount": states.count("evicted"),
            "latestState": latest.data["state"],
            "reasons": [
                {"seq": event.seq, "state": event.data["state"], "reason": event.data.get("reason")}
                for event in observations if event.data.get("reason") is not None
            ],
            "successorIds": [
                event.data["successorId"] for event in observations
                if isinstance(event.data.get("successorId"), str)
            ],
        }
        ledger.append(entry)
        if (
            scope in _GRADUATION_SCOPES
            and len(surviving_compactions) >= graduation_min
            and latest.data["state"] in _SURVIVING_STATES
        ):
            candidates.append(
                {
                    "instinctId": instinct_id,
                    "scope": scope,
                    "survivingCompactionCount": len(surviving_compactions),
                    "survivingCompactionIds": surviving_compactions,
                    "confirmationCount": states.count("confirmed"),
                    "destination": "MEMORY.md or Nowledge Mem (review required)",
                }
            )
    return {
        "status": "MEASURED",
        "graduationMinimumCompactions": graduation_min,
        "ledger": ledger,
        "graduationCandidates": candidates,
    }
