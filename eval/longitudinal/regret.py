"""Shadowed re-read/recall candidates with explicit first/repeated history."""
from __future__ import annotations

from collections import Counter
from typing import Any, Iterable

from .accesses import extract_accesses
from .model import Compaction, RecordedEvent, ResourceAccess, not_measured


def _is_read(access: ResourceAccess) -> bool:
    return access.kind in {"read", "session_event_read", "recall"}


def detect_rereads(
    events: Iterable[RecordedEvent], compaction: Compaction
) -> dict[str, Any]:
    """Correlate accesses with one compaction; do not claim causal regret.

    A shadowed re-read requires an earlier read of the same resource in the
    shadow set.  A resource previously only edited is a shadowed first read.
    Requested session-event seqs can instead intersect the shadow set directly.
    """

    event_list = list(events)
    accesses = extract_accesses(event_list)
    before = [access for access in accesses if access.seq < compaction.seq]
    after = [access for access in accesses if access.seq > compaction.seq]
    wake_starts = [
        event.seq for event in event_list
        if event.event_type == "turn/start" and event.seq > compaction.seq
    ]
    observations: list[dict[str, Any]] = []
    post_ordinal: Counter[str] = Counter()
    for access in after:
        earlier_resource = [item for item in before if item.resource == access.resource]
        earlier_reads = [item for item in earlier_resource if _is_read(item)]
        earlier_reads_global = [
            item for item in accesses
            if item.resource == access.resource and item.seq < access.seq and _is_read(item)
        ]
        if _is_read(access):
            post_ordinal[access.resource] += 1
        if access.kind == "session_event_read" and access.requested_seqs:
            shadowed_access = bool(compaction.shadowed_seqs.intersection(access.requested_seqs))
        else:
            shadowed_access = any(
                item.seq in compaction.shadowed_seqs for item in earlier_resource
            )
        shadowed_reread = shadowed_access and bool(earlier_reads)
        repeated_read = _is_read(access) and bool(earlier_reads_global)
        if access.kind == "edit":
            classification = "shadowed_edit_reaccess" if shadowed_access else "edit"
        elif not _is_read(access):
            classification = access.kind
        elif shadowed_reread:
            classification = "shadowed_reread" if access.kind == "read" else f"shadowed_{access.kind}"
        elif shadowed_access:
            classification = "shadowed_first_read"
        elif repeated_read:
            classification = "repeated_read_not_shadowed"
        else:
            classification = "first_read"
        turn_lag = access.turn - compaction.turn if access.turn is not None and compaction.turn is not None else None
        observations.append(
            {
                "seq": access.seq,
                "turn": access.turn,
                "resource": access.resource,
                "kind": access.kind,
                "tool": access.tool,
                "nested": access.nested,
                "classification": classification,
                "readHistory": "repeated" if repeated_read else ("first" if _is_read(access) else "not_a_read"),
                "postCompactionReadOrdinal": post_ordinal[access.resource] if _is_read(access) else None,
                "shadowedResourceAccess": shadowed_access,
                "shadowedReread": shadowed_reread,
                "turnLag": turn_lag,
                "wakeLag": sum(compaction.seq < wake <= access.seq for wake in wake_starts),
                "priorReadSeqs": [item.seq for item in earlier_reads_global],
                "priorAccessSeqs": [item.seq for item in earlier_resource],
                "requestedSeqs": list(access.requested_seqs),
                "regretCandidate": shadowed_access and _is_read(access),
                "causalAttribution": "UNOBSERVED",
            }
        )
    counts = Counter(item["classification"] for item in observations)
    nested = sum(item["nested"] for item in observations)
    return {
        "status": "MEASURED",
        "compactionId": compaction.compaction_id,
        "compactionSeq": compaction.seq,
        "compactionTurn": compaction.turn,
        "profileHasSessionEventRead": any(
            item["kind"] == "session_event_read" for item in observations
        ),
        "nestedAccessesDecoded": nested,
        "counts": dict(sorted(counts.items())),
        "shadowedRegretCandidates": sum(item["regretCandidate"] for item in observations),
        "observations": observations,
        "causalRegret": not_measured(
            "Resource correlation cannot prove that checkpoint content caused the access."
        ),
    }
