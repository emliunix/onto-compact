#!/usr/bin/env python3
"""Smoke-tag discriminating-power audit (deterministic, zero model spend).

Mines frozen grading evidence for per-case flip behavior across arms and
generations, then recommends a minimal load-bearing smoke set per corpus.

This script NEVER edits corpus tags. Corpora are SHA-locked and revising a tag is a
corpus governance act; the output is a recommendation for a human to ratify.

Usage:
    python3 eval/l2/tools/smoke_audit.py [--repo-root .] [--out-dir worklog/evidence/smoke-audit]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from collections import defaultdict
from typing import Any

SKIP_DIRS = {"node_modules", ".git", "dist", ".doc-verify-engine", "__pycache__"}

# Evidence directories that another session may be writing right now. Their content
# is real but in flight, so it is reported separately and never silently folded into
# a recommendation.
IN_FLIGHT_PREFIXES = ("worklog/evidence/manifest-validation/",)


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def discover_reports(repo_root: str) -> list[dict[str, Any]]:
    """Every EvalReport-shaped JSON under the repo, deduplicated by content hash."""
    reports: list[dict[str, Any]] = []
    seen_hashes: dict[str, str] = {}
    for root, dirs, files in os.walk(repo_root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            if not name.endswith(".json"):
                continue
            path = os.path.join(root, name)
            try:
                if os.path.getsize(path) > 60_000_000:
                    continue
                with open(path, encoding="utf-8") as fh:
                    data = json.load(fh)
            except (OSError, ValueError):
                # A half-written file from a concurrent session: skip, never guess.
                continue
            if not isinstance(data, dict):
                continue
            if "candidates" not in data or "corpusCaseCount" not in data:
                continue
            rel = os.path.relpath(path, repo_root)
            digest = sha256_file(path)
            duplicate_of = seen_hashes.get(digest)
            if duplicate_of is None:
                seen_hashes[digest] = rel
            reports.append(
                {
                    "path": rel,
                    "sha256": digest,
                    "duplicate_of": duplicate_of,
                    "in_flight": rel.startswith(IN_FLIGHT_PREFIXES),
                    "data": data,
                }
            )
    return reports


def discover_corpora(repo_root: str) -> list[dict[str, Any]]:
    corpora: list[dict[str, Any]] = []
    for root, dirs, files in os.walk(repo_root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            if not name.endswith(".json"):
                continue
            path = os.path.join(root, name)
            try:
                if os.path.getsize(path) > 20_000_000:
                    continue
                with open(path, encoding="utf-8") as fh:
                    data = json.load(fh)
            except (OSError, ValueError):
                continue
            if not isinstance(data, dict):
                continue
            if "cases" not in data or "systemPrompt" not in data:
                continue
            cases = data["cases"]
            if not isinstance(cases, list):
                continue
            corpora.append(
                {
                    "path": os.path.relpath(path, repo_root),
                    "corpusVersion": data.get("corpusVersion"),
                    "sessionId": data.get("sessionId"),
                    "caseCount": len(cases),
                    "cases": {c["id"]: c for c in cases if isinstance(c, dict) and "id" in c},
                }
            )
    return corpora


def corpus_key(version: Any, session_id: Any) -> str:
    """Group by corpus identity only.

    A smoke-profile run and a full-profile run of the same corpus observe the SAME
    case population, so they must pool: splitting them by case count would hide the
    extra arms a smoke run contributes to the cases it shares.
    """
    return f"{version or 'unversioned'}|{session_id or 'unknown'}"


# Corpora that are frozen one-time discovery instruments rather than tier-tagged
# regression corpora (design/02: the ablation matrices "never run as regression
# tests"). Their flips measure sensitivity to deliberately different pipeline
# variants, which is still evidence of case sensitivity, but they carry no smoke tag
# and must not be read as generation drift.
DISCOVERY_INSTRUMENT_VERSIONS = {
    "ablation-ws4-subset",
    "arbitration-ws6-k3-micro",
    "arbitration-anti02-ws9-vs-ws6-k3-micro",
}


def arm_signature(per_case: dict[str, dict[str, Any]]) -> str:
    """Behavioral fingerprint of an arm: case outcomes only, no telemetry.

    Two artifacts that agree on every case outcome are the same observation even if
    their latencies, token counts, or timestamps differ. Counting both would inflate
    the arm count and could manufacture or mask a flip.
    """
    payload = sorted(
        (
            case_id,
            bool(o["passedStrict"]),
            o["passCount"],
            o["k"],
        )
        for case_id, o in per_case.items()
    )
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def match_corpus(
    corpora: list[dict[str, Any]], version: Any, session_id: Any, case_count: Any
) -> dict[str, Any] | None:
    """Resolve the corpus file behind a report, tolerating a null corpusVersion."""
    candidates = [c for c in corpora if c["sessionId"] == session_id]
    if not candidates:
        candidates = [c for c in corpora if c["corpusVersion"] == version]
    exact = [c for c in candidates if c["corpusVersion"] == version]
    if exact:
        return exact[0]
    by_size = [c for c in candidates if c["caseCount"] == case_count]
    if by_size:
        return by_size[0]
    return candidates[0] if candidates else None


def case_outcome(case_result: dict[str, Any]) -> dict[str, Any]:
    runs = case_result.get("runs") or []
    errored = [
        r for r in runs if isinstance(r, dict) and r.get("errorKind") is not None
    ]
    return {
        "passedStrict": bool(case_result.get("passedStrict")),
        "passCount": case_result.get("passCount"),
        "k": case_result.get("k"),
        "unstable": bool(case_result.get("unstable")),
        "hasErroredRuns": bool(case_result.get("hasErroredRuns")) or bool(errored),
        "errorKinds": sorted({str(r.get("errorKind")) for r in errored}),
    }


def analyze(repo_root: str) -> dict[str, Any]:
    reports = discover_reports(repo_root)
    corpora = discover_corpora(repo_root)

    groups: dict[str, dict[str, Any]] = {}
    for rep in reports:
        data = rep["data"]
        version = data.get("corpusVersion")
        session = data.get("corpusSessionId")
        count = data.get("corpusCaseCount")
        key = corpus_key(version, session)
        group = groups.setdefault(
            key,
            {
                "corpusKey": key,
                "corpusVersion": version,
                "sessionId": session,
                "caseCounts": set(),
                "corpus": None,
                "arms": [],
                "cases": defaultdict(dict),
                "inFlightArms": [],
            },
        )
        group["caseCounts"].add(count)
        if group["corpus"] is None:
            group["corpus"] = match_corpus(corpora, version, session, count)

        for cand in data.get("candidates", []):
            if not isinstance(cand, dict):
                continue
            cand_id = (cand.get("candidate") or {}).get("id", "unknown")
            arm_label = f"{cand_id}@{rep['path']}"
            arm = {
                "label": arm_label,
                "candidateId": cand_id,
                "reportPath": rep["path"],
                "duplicateOf": rep["duplicate_of"],
                "inFlight": rep["in_flight"],
                "profile": data.get("profile"),
                "k": data.get("k"),
                "concurrency": data.get("concurrency"),
            }
            per_case_outcomes: dict[str, dict[str, Any]] = {}
            for cr in cand.get("caseResults", []):
                if not isinstance(cr, dict) or "caseId" not in cr:
                    continue
                per_case_outcomes[cr["caseId"]] = case_outcome(cr)
            arm["signature"] = arm_signature(per_case_outcomes)
            group["arms"].append(arm)
            if rep["in_flight"]:
                group["inFlightArms"].append(arm_label)
            for case_id, outcome in per_case_outcomes.items():
                group["cases"][case_id][arm_label] = outcome

    # Reduce each group to per-case discriminating metrics.
    out_groups = []
    for key, group in sorted(groups.items()):
        corpus = group["corpus"]
        # Collapse arms that agree on every case outcome (same observation, different
        # telemetry), keeping the lexicographically first path as the representative.
        by_signature: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for arm in group["arms"]:
            by_signature[arm["signature"]].append(arm)
        collapsed: list[dict[str, Any]] = []
        collapsed_labels: set[str] = set()
        for signature, arms_with_sig in sorted(by_signature.items()):
            ordered = sorted(arms_with_sig, key=lambda a: a["label"])
            representative = dict(ordered[0])
            representative["collapsedFrom"] = [a["label"] for a in ordered[1:]]
            collapsed.append(representative)
            collapsed_labels.add(representative["label"])
        case_rows = []
        for case_id, per_arm in sorted(group["cases"].items()):
            settled = {
                arm: o
                for arm, o in per_arm.items()
                if arm not in group["inFlightArms"]
            }
            usable = settled if settled else per_arm
            usable = {arm: o for arm, o in usable.items() if arm in collapsed_labels}
            if not usable:
                continue
            outcomes = list(usable.values())
            n = len(outcomes)
            n_pass = sum(1 for o in outcomes if o["passedStrict"])
            n_fail = n - n_pass
            minority = min(n_pass, n_fail)
            case_def = (corpus or {}).get("cases", {}).get(case_id, {})
            profiles = case_def.get("profiles", []) if isinstance(case_def, dict) else []
            case_rows.append(
                {
                    "caseId": case_id,
                    "family": case_def.get("family") if isinstance(case_def, dict) else None,
                    "variant": case_def.get("variant") if isinstance(case_def, dict) else None,
                    "rubricIds": case_def.get("rubricIds", []) if isinstance(case_def, dict) else [],
                    "profiles": profiles,
                    "smokeTagged": "smoke" in profiles,
                    "arms": n,
                    "passes": n_pass,
                    "fails": n_fail,
                    "flips": minority,
                    "discriminating": n_pass > 0 and n_fail > 0,
                    "constantPass": n > 0 and n_fail == 0,
                    "constantFail": n > 0 and n_pass == 0,
                    "errorTaintedArms": sum(1 for o in outcomes if o["hasErroredRuns"]),
                    "unstableArms": sum(1 for o in outcomes if o["unstable"]),
                    "ks": sorted({o["k"] for o in outcomes if o["k"] is not None}),
                    "perArm": {
                        arm: {
                            "passedStrict": o["passedStrict"],
                            "passCount": o["passCount"],
                            "k": o["k"],
                            "errorKinds": o["errorKinds"],
                        }
                        for arm, o in sorted(usable.items())
                    },
                }
            )
        out_groups.append(
            {
                "corpusKey": key,
                "corpusVersion": group["corpusVersion"],
                "sessionId": group["sessionId"],
                "caseCounts": sorted(c for c in group["caseCounts"] if c is not None),
                "discoveryInstrument": (
                    group["corpusVersion"] in DISCOVERY_INSTRUMENT_VERSIONS
                ),
                "corpusPath": (corpus or {}).get("path"),
                "armCount": len(collapsed),
                "rawArmCount": len(group["arms"]),
                "arms": sorted(collapsed, key=lambda a: a["label"]),
                "inFlightArms": sorted(group["inFlightArms"]),
                "cases": case_rows,
            }
        )

    return {
        "reportCount": len(reports),
        "uniqueReportCount": len({r["sha256"] for r in reports}),
        "corpusCount": len(corpora),
        "groups": out_groups,
    }


def recommend_smoke_set(group: dict[str, Any], target_size: int | None = None) -> dict[str, Any]:
    """Greedy load-bearing selection.

    Priority order, and why:
      1. flip-proven cases — they have demonstrated sensitivity to pipeline change,
         which is exactly what the T1 iteration loop exists to detect;
      2. family coverage — a smoke set that skips a family cannot see a regression
         confined to it;
      3. constant-pass canonical cases — cheap catastrophic-regression guards,
         ranked by how many frozen rubric IDs they cover.
    Constant-fail cases are reported but not selected: they detect improvement, not
    regression, and a T1 smoke set is a regression instrument.
    """
    cases = group["cases"]
    current_smoke = [c for c in cases if c["smokeTagged"]]
    size = target_size if target_size is not None else max(len(current_smoke), 1)

    proven = sorted(
        (c for c in cases if c["discriminating"]),
        key=lambda c: (-c["flips"], -c["arms"], c["caseId"]),
    )
    selected: list[dict[str, Any]] = []
    selected_ids: set[str] = set()
    families_covered: set[str] = set()

    def take(case: dict[str, Any]) -> None:
        if case["caseId"] in selected_ids:
            return
        selected.append(case)
        selected_ids.add(case["caseId"])
        if case["family"]:
            families_covered.add(case["family"])

    for case in proven:
        if len(selected) >= size:
            break
        take(case)

    all_families = {c["family"] for c in cases if c["family"]}
    for family in sorted(all_families - families_covered):
        pool = sorted(
            (
                c
                for c in cases
                if c["family"] == family and c["caseId"] not in selected_ids
            ),
            key=lambda c: (
                0 if c["constantPass"] else 1,
                -c["flips"],
                -len(c["rubricIds"]),
                c["caseId"],
            ),
        )
        if pool and len(selected) < size:
            take(pool[0])

    fillers = sorted(
        (
            c
            for c in cases
            if c["caseId"] not in selected_ids and c["constantPass"]
        ),
        key=lambda c: (-len(c["rubricIds"]), -c["arms"], c["caseId"]),
    )
    for case in fillers:
        if len(selected) >= size:
            break
        take(case)

    return {
        "targetSize": size,
        "selected": [c["caseId"] for c in selected],
        "selectedDetail": [
            {
                "caseId": c["caseId"],
                "family": c["family"],
                "flips": c["flips"],
                "arms": c["arms"],
                "why": (
                    "flip-proven"
                    if c["discriminating"]
                    else ("family-coverage" if c["constantPass"] else "constant-fail")
                ),
            }
            for c in selected
        ],
        "provenOnly": [c["caseId"] for c in proven],
        "provenCount": len(proven),
    }


def render_markdown(analysis: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append("# Smoke-tag discriminating-power audit")
    lines.append("")
    lines.append(
        "Deterministic, zero-model-spend audit of the frozen grading evidence. "
        "Produced by `eval/l2/tools/smoke_audit.py`."
    )
    lines.append("")
    lines.append("**This audit does not edit corpus tags.** Corpora are SHA-locked and a tag")
    lines.append("revision is a corpus governance act; what follows is a recommendation for a")
    lines.append("human to ratify.")
    lines.append("")
    lines.append("## Method")
    lines.append("")
    lines.append(
        f"- Mined **{analysis['reportCount']}** report artifacts "
        f"(**{analysis['uniqueReportCount']}** unique by content SHA-256; duplicates are "
        "the same run copied into more than one evidence directory)."
    )
    lines.append(
        "- A case **flips** when its strict pass/fail outcome disagrees with its own "
        "majority across arms. `flips = min(passes, fails)` over the arms that observed it."
    )
    lines.append(
        "- A case is **discriminating** (flip-proven) when it both passed and failed across "
        "arms: it has demonstrated sensitivity to pipeline change, which is what the T1 "
        "iteration loop exists to detect."
    )
    lines.append(
        "- **Constant-pass** cases have never been observed failing; they are cheap "
        "catastrophic-regression guards but carry no proven sensitivity. **Constant-fail** "
        "cases detect improvement, not regression, so they are reported but not recommended "
        "for a T1 smoke set."
    )
    lines.append(
        "- Arms from a concurrent session's in-flight grading directory are excluded from the "
        "metrics and listed separately, so a half-finished chain cannot move a recommendation."
    )
    lines.append("")

    for group in analysis["groups"]:
        if group["armCount"] < 2:
            # A single arm cannot demonstrate a flip.
            continue
        version = group["corpusVersion"] or "unversioned"
        lines.append(f"## Corpus `{version}` — session `{group['sessionId']}`")
        lines.append("")
        lines.append(
            f"- Corpus file: `{group['corpusPath'] or 'NOT RESOLVED — tags unavailable'}`"
        )
        if group["discoveryInstrument"]:
            lines.append(
                "- **Frozen discovery instrument, not a tier-tagged regression corpus.** "
                "Its arms are deliberately different pipeline variants, so a flip here "
                "measures sensitivity to pipeline content rather than generation drift."
            )
        counts = group["caseCounts"]
        counts_txt = (
            f"{counts[0]}"
            if len(counts) == 1
            else f"{', '.join(str(c) for c in counts)} (pooled across profile widths)"
        )
        lines.append(
            f"- Profile case count(s): {counts_txt}; {group['armCount']} distinct behavioral arms "
            f"(from {group['rawArmCount']} artifacts); "
            f"{len(group['cases'])} distinct case IDs with evidence."
        )
        collapsed_total = sum(len(a.get("collapsedFrom", [])) for a in group["arms"])
        if collapsed_total:
            lines.append(
                f"- {collapsed_total} artifact(s) collapsed as behaviorally identical to another "
                "arm (same outcome on every case); they are counted once so a copied or "
                "re-serialized run cannot inflate a flip count."
            )
        if group["inFlightArms"]:
            lines.append(
                f"- Excluded in-flight arms (concurrent session): "
                + ", ".join(f"`{a}`" for a in group["inFlightArms"])
            )
        lines.append("")

        cases = group["cases"]
        proven = [c for c in cases if c["discriminating"]]
        const_pass = [c for c in cases if c["constantPass"]]
        const_fail = [c for c in cases if c["constantFail"]]
        tainted = [c for c in cases if c["errorTaintedArms"] > 0]
        lines.append(
            f"**Summary:** {len(proven)} flip-proven, {len(const_pass)} constant-pass, "
            f"{len(const_fail)} constant-fail, {len(tainted)} with at least one error-tainted arm."
        )
        lines.append("")

        lines.append("### Per-case flip counts")
        lines.append("")
        lines.append(
            "| case | family | variant | smoke-tagged | arms | pass | fail | flips | flip rate | evidence quality |"
        )
        lines.append("|---|---|---|---|---:|---:|---:|---:|---:|---|")
        for c in sorted(cases, key=lambda c: (-c["flips"], -c["arms"], c["caseId"])):
            quality = "clean"
            if c["errorTaintedArms"] > 0:
                quality = f"{c['errorTaintedArms']} arm(s) error-tainted"
            elif c["unstableArms"] > 0:
                quality = f"{c['unstableArms']} arm(s) unstable at k"
            if c["constantPass"]:
                quality += "; constant-pass"
            elif c["constantFail"]:
                quality += "; constant-fail"
            rate = (c["flips"] / c["arms"]) if c["arms"] else 0.0
            lines.append(
                f"| `{c['caseId']}` | {c['family'] or '?'} | {c['variant'] or '?'} | "
                f"{'yes' if c['smokeTagged'] else 'no'} | {c['arms']} | {c['passes']} | "
                f"{c['fails']} | {c['flips']} | {rate:.2f} | {quality} |"
            )
        lines.append("")
        lines.append(
            "> **Arm counts are not comparable across rows.** A case probed only by "
            "full-profile runs has fewer arms than a canonical case also probed by smoke "
            "runs, so it has had fewer chances to flip. Read the flip *rate* alongside the "
            "raw count."
        )
        lines.append("")

        rec = recommend_smoke_set(group)
        current = [c["caseId"] for c in cases if c["smokeTagged"]]
        recommended = rec["selected"]
        lines.append("### Recommended minimal load-bearing smoke set")
        lines.append("")
        lines.append(
            f"Size target {rec['targetSize']} (the current smoke tag count, for comparability). "
            f"{rec['provenCount']} case(s) are flip-proven in this corpus."
        )
        if rec["provenCount"] > rec["targetSize"]:
            lines.append("")
            lines.append(
                f"**Size tension:** {rec['provenCount']} flip-proven cases cannot fit in a "
                f"{rec['targetSize']}-case smoke set. Either the smoke profile grows, or "
                f"{rec['provenCount'] - rec['targetSize']} proven-sensitive case(s) stay invisible "
                "to the T1 loop. That is a tier-budget decision, not something this audit can settle."
            )
        lines.append("")
        lines.append("| case | family | flips | arms | why selected |")
        lines.append("|---|---|---:|---:|---|")
        for d in rec["selectedDetail"]:
            lines.append(
                f"| `{d['caseId']}` | {d['family'] or '?'} | {d['flips']} | {d['arms']} | {d['why']} |"
            )
        lines.append("")

        if current:
            dead = [
                c["caseId"]
                for c in cases
                if c["smokeTagged"] and not c["discriminating"]
            ]
            promote = [
                c["caseId"]
                for c in proven
                if not c["smokeTagged"]
            ]
            by_id = {c["caseId"]: c for c in cases}

            def variant_counts(ids: list[str]) -> dict[str, int]:
                out: dict[str, int] = {}
                for cid in ids:
                    v = (by_id.get(cid) or {}).get("variant") or "?"
                    out[v] = out.get(v, 0) + 1
                return out

            cur_variants = variant_counts(current)
            rec_variants = variant_counts(recommended)
            lines.append("### Delta against the current smoke tags")
            lines.append("")
            lines.append(
                f"- Currently smoke-tagged: {len(current)} case(s), variant mix "
                + ", ".join(f"{k}={v}" for k, v in sorted(cur_variants.items()))
                + "."
            )
            lines.append(
                "- Recommended set variant mix: "
                + ", ".join(f"{k}={v}" for k, v in sorted(rec_variants.items()))
                + "."
            )
            if set(cur_variants) == {"canonical"}:
                lines.append(
                    "- **T1 blind spot:** the current smoke set is entirely `canonical`. Trap "
                    "and paraphrase resistance is what `full` certifies, and smoke cannot see it "
                    "at all, so a trap/paraphrase-only regression is structurally invisible to "
                    "the iteration loop."
                )
            lines.append(
                f"- Smoke-tagged but **not** flip-proven ({len(dead)}): "
                + (", ".join(f"`{i}`" for i in dead) or "none")
                + " — no observed sensitivity; candidates to demote or to keep only as "
                "catastrophic-regression guards."
            )
            lines.append(
                f"- Flip-proven but **not** smoke-tagged ({len(promote)}): "
                + (", ".join(f"`{i}`" for i in promote) or "none")
                + " — proven sensitive and invisible to the T1 loop; candidates to promote."
            )
            dropped = [i for i in current if i not in recommended]
            added = [i for i in recommended if i not in current]
            lines.append(
                f"- Recommendation vs current tags: drop {len(dropped)}, add {len(added)}."
            )
            if dropped:
                dropped_pass = [i for i in dropped if (by_id.get(i) or {}).get("constantPass")]
                dropped_fail = [i for i in dropped if (by_id.get(i) or {}).get("constantFail")]
                dropped_other = [
                    i
                    for i in dropped
                    if i not in dropped_pass and i not in dropped_fail
                ]
                if dropped_pass:
                    lines.append(
                        "  - drop (constant-pass, no observed sensitivity): "
                        + ", ".join(f"`{i}`" for i in dropped_pass)
                    )
                if dropped_fail:
                    lines.append(
                        "  - drop (constant-fail — a known gap, not a regression detector): "
                        + ", ".join(f"`{i}`" for i in dropped_fail)
                        + ". Keep one as an improvement canary if the gap is being worked; "
                        "a regression instrument is the wrong home for it."
                    )
                if dropped_other:
                    lines.append(
                        "  - drop (flip-proven but outranked at this size): "
                        + ", ".join(f"`{i}`" for i in dropped_other)
                    )
            if added:
                lines.append("  - add: " + ", ".join(f"`{i}`" for i in added))
        else:
            lines.append(
                "- Corpus tags were not resolvable from the corpus file, so no delta against "
                "current smoke tags is computed."
            )
        lines.append("")

        if tainted:
            lines.append(
                "> **Evidence-quality caveat:** "
                f"{len(tainted)} case(s) have at least one arm whose runs included non-behavioral "
                "errors. Those arms' strict outcomes are not clean behavioral evidence; re-run "
                "before treating a flip on them as pipeline signal."
            )
            lines.append("")

    lines.append("## Scope and limits")
    lines.append("")
    lines.append(
        "- Flip counts measure observed sensitivity across the arms that exist. A case with "
        "one arm, or with arms that never stressed the relevant behavior, cannot show a flip "
        "— absence of a flip is not proof of insensitivity."
    )
    lines.append(
        "- Cross-corpus-version comparisons are excluded by construction: arms are grouped by "
        "`(corpusVersion, sessionId)`, so a corpus revision never mixes with its predecessor "
        "(docs/eval-tiers.md rule 3). Smoke-profile and full-profile runs of the same corpus "
        "are pooled, because they observe the same case population."
    )
    lines.append(
        "- A flip measures sensitivity to **checkpoint and pipeline variation**, not "
        "necessarily to a regression: the arms pool different candidates (baseline, cold, hot, "
        "and several generations) as well as different generations of the same candidate. That "
        "is the right question for smoke-set selection — can this case move at all? — but a "
        "flip here is not itself evidence that a regression occurred."
    )
    lines.append(
        "- Artifacts that agree on every case outcome are collapsed into one arm, so a run "
        "copied or re-serialized into a second evidence directory cannot inflate a flip count."
    )
    lines.append(
        "- k differs across arms (k=1 chains and k=3 arbitration). Strict pass at k=1 is a "
        "noisier instrument than at k=3, so a k=1 flip is weaker evidence than a k=3 flip."
    )
    lines.append("")
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-root", default=".")
    parser.add_argument("--out-dir", default="worklog/evidence/smoke-audit")
    args = parser.parse_args()

    repo_root = os.path.abspath(args.repo_root)
    analysis = analyze(repo_root)

    out_dir = os.path.join(repo_root, args.out_dir)
    os.makedirs(out_dir, exist_ok=True)

    json_path = os.path.join(out_dir, "audit.json")
    with open(json_path, "w", encoding="utf-8") as fh:
        json.dump(analysis, fh, indent=2, sort_keys=True)
        fh.write("\n")

    md_path = os.path.join(out_dir, "report.md")
    with open(md_path, "w", encoding="utf-8") as fh:
        fh.write(render_markdown(analysis))

    print(f"reports mined: {analysis['reportCount']} ({analysis['uniqueReportCount']} unique)")
    print(f"corpus groups: {len(analysis['groups'])}")
    print(f"wrote {os.path.relpath(md_path, repo_root)}")
    print(f"wrote {os.path.relpath(json_path, repo_root)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
