"""Unit tests for eval/e2e/dsh/scorecard.py (design/14 Total Cost vs Pass/Fail scorecard)."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _load_scorecard():
    spec = importlib.util.spec_from_file_location("e2e_scorecard", ROOT / "eval" / "e2e" / "dsh" / "scorecard.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    import sys
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")


def test_scorecard_control_hybrid_and_void_429(tmp_path: Path) -> None:
    sc = _load_scorecard()

    # 1. Control trial (Arm 0): PASS, no plugin receipts, warm-cache Flash summarization
    ctrl_dir = tmp_path / "ctrl"
    ctrl_dir.mkdir()
    (ctrl_dir / "result.json").write_text(
        json.dumps({"verifier_result": {"rewards": {"reward": 1.0}}}),
        encoding="utf-8",
    )
    _write_jsonl(
        ctrl_dir / "dsh-home" / "sessions" / "s1" / "session.v4.jsonl",
        [
            {"type": "turn/start", "time": 1_000, "data": {"turn": 1}},
            {
                "type": "assistant/message",
                "time": 2_000,
                "data": {
                    "message": {"source": {"provider": "magpie-lan", "model": "zcode/GLM-5.3-Flash"}},
                    "usage": {"inputTokens": 500, "cacheReadTokens": 10_000, "outputTokens": 200},
                },
            },
            {"type": "compaction/start", "time": 3_000, "data": {"compactionId": "c1"}},
            {
                "type": "compaction/summary",
                "time": 8_000,
                "data": {
                    "compactionId": "c1",
                    "provider": "magpie-lan",
                    "model": "zcode/GLM-5.3-Flash",
                    "usage": {"inputTokens": 1_000, "cacheReadTokens": 40_000, "outputTokens": 900},
                },
            },
            {"type": "compaction/end", "time": 8_500, "data": {"compactionId": "c1"}},
            {"type": "turn/end", "time": 11_000, "data": {"turn": 1}},
        ],
    )

    # 2. Hybrid Treatment trial (Arm 2): PASS, v2 receipt splitting T3 Flash + T4 GLM-5.4 + T1 JEV
    hyb_dir = tmp_path / "hyb"
    hyb_dir.mkdir()
    (hyb_dir / "result.json").write_text(
        json.dumps({"verifier_result": {"rewards": {"reward": 1.0}}}),
        encoding="utf-8",
    )
    _write_jsonl(
        hyb_dir / "dsh-home" / "sessions" / "s2" / "session.v4.jsonl",
        [
            {"type": "turn/start", "time": 10_000, "data": {"turn": 1}},
            {
                "type": "assistant/message",
                "time": 12_000,
                "data": {
                    "message": {"source": {"provider": "magpie-lan", "model": "zcode/GLM-5.3-Flash"}},
                    "usage": {"inputTokens": 300, "cacheReadTokens": 6_000, "outputTokens": 150},
                },
            },
            {"type": "compaction/start", "time": 13_000, "data": {"compactionId": "c2"}},
            {"type": "compaction/summary", "time": 18_000, "data": {"compactionId": "c2"}},
            {"type": "compaction/end", "time": 19_000, "data": {"compactionId": "c2"}},
            {"type": "turn/end", "time": 22_000, "data": {"turn": 1}},
        ],
    )
    _write_jsonl(
        hyb_dir / "dsh-home" / "onto-compact" / "diagnostics" / "onto-compact-receipts.jsonl",
        [
            {
                "schemaVersion": 2,
                "compactionId": "c2",
                "durationMs": 6000,
                "jev": {
                    "path": "typesafe",
                    "stage1ACalls": 1,
                    "stage1BCalls": 2,
                    "supersessionCalls": 0,
                    "usage": {"inputTokens": 900, "outputTokens": 60, "totalTokens": 960, "reportedCalls": 3, "model": "jev-1.13.0"},
                },
                "usageByModel": [
                    {"provider": "magpie-lan", "model": "zcode/GLM-5.3-Flash", "inputTokens": 4_000, "cacheReadTokens": 0, "cacheWriteTokens": 0, "outputTokens": 700, "totalTokens": 4_700, "calls": 3, "reportedCalls": 3},
                    {"provider": "magpie-lan", "model": "zcode/GLM-5.4", "inputTokens": 2_500, "cacheReadTokens": 0, "cacheWriteTokens": 0, "outputTokens": 600, "totalTokens": 3_100, "calls": 2, "reportedCalls": 2},
                    {"provider": "typesafe", "model": "jev-1.13.0", "inputTokens": 900, "cacheReadTokens": 0, "cacheWriteTokens": 0, "outputTokens": 60, "totalTokens": 960, "calls": 3, "reportedCalls": 3},
                ],
            }
        ],
    )

    # 3. Rate-limited trial: marked VOID
    void_dir = tmp_path / "void"
    void_dir.mkdir()
    _write_jsonl(
        void_dir / "session.v4.jsonl",
        [
            {"type": "turn/start", "time": 1_000, "data": {"turn": 1}},
            {"type": "compaction/start", "time": 2_000, "data": {"compactionId": "c3"}},
            {"type": "compaction/end", "time": 3_000, "data": {"compactionId": "c3", "error": "HTTP 429 code 1302"}},
        ],
    )

    m_ctrl = sc.analyze_trial("path-tracing", "Arm 0", ctrl_dir)
    assert m_ctrl.status == "PASS"
    assert m_ctrl.steps == 1
    assert m_ctrl.active_sec == 10.0
    assert m_ctrl.compaction_sec == 5.5
    assert m_ctrl.compactions_ok == 1 and m_ctrl.compactions_err == 0
    assert m_ctrl.compaction_llm_models[0].model == "zcode/GLM-5.3-Flash"
    assert m_ctrl.compaction_llm_models[0].cache_read_tokens == 40_000

    m_hyb = sc.analyze_trial("path-tracing", "Arm 2", hyb_dir)
    assert m_hyb.status == "PASS"
    assert m_hyb.jev_calls == 3
    assert m_hyb.jev_usage_reported is True
    assert m_hyb.jev_input_tokens == 900 and m_hyb.jev_output_tokens == 60
    assert {m.model: m.input_tokens for m in m_hyb.compaction_llm_models} == {
        "zcode/GLM-5.3-Flash": 4_000,
        "zcode/GLM-5.4": 2_500,
    }

    m_void = sc.analyze_trial("path-tracing", "Arm 1", void_dir)
    assert m_void.status == "VOID"
    assert m_void.void_reason and "429" in m_void.void_reason

    md = sc.render_markdown([m_ctrl, m_hyb, m_void])
    assert "| `path-tracing` | Arm 0 | **PASS**" in md
    assert "| `path-tracing` | Arm 2 | **PASS**" in md
    assert "3× / 900 in / 60 out" in md
    assert "**VOID**" in md
