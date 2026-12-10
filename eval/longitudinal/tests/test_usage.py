from __future__ import annotations

import pytest

from eval.longitudinal.model import NOT_MEASURED, NormalizedUsage, UsageSemantics, not_measured
from eval.longitudinal.usage import normalize_usage


def test_dsh_input_is_uncached_and_cache_read_is_separate() -> None:
    """Native seq4567: 8,382 + 148,416 + 7,298 = reported total 164,096."""
    usage = normalize_usage(
        {"inputTokens": 8_382, "cacheReadTokens": 148_416, "outputTokens": 7_298},
        UsageSemantics.DSH_ANTHROPIC,
    )
    assert usage.uncached_input_tokens == 8_382
    assert usage.cache_read_tokens == 148_416
    assert usage.total_input_tokens == 156_798
    assert usage.total_input_tokens + usage.output_tokens == 164_096
    assert usage.cache_read_ratio == pytest.approx(148_416 / 156_798)


def test_replay_inclusive_prompt_subtracts_cached_tokens_exactly_once() -> None:
    usage = normalize_usage(
        {
            "prompt_tokens": 156_798,
            "prompt_tokens_details": {"cached_tokens": 148_416},
            "completion_tokens": 7_298,
        },
        UsageSemantics.REPLAY_PROMPT_INCLUSIVE,
    )
    assert usage.uncached_input_tokens == 8_382
    assert usage.cache_read_tokens == 148_416
    assert usage.total_input_tokens == 156_798


def test_replay_explicit_inclusive_input_tokens_is_supported() -> None:
    usage = normalize_usage(
        {"inputTokens": 100, "cacheReadTokens": 80, "outputTokens": 5},
        UsageSemantics.REPLAY_PROMPT_INCLUSIVE,
    )
    assert usage.uncached_input_tokens == 20
    assert usage.total_input_tokens == 100


def test_semantics_must_be_explicit_and_valid() -> None:
    with pytest.raises(ValueError, match="explicit"):
        normalize_usage({"inputTokens": 100, "cacheReadTokens": 80}, "guess")  # type: ignore[arg-type]


def test_inclusive_replay_rejects_impossible_cache_count() -> None:
    with pytest.raises(ValueError, match="cannot exceed"):
        normalize_usage(
            {"prompt_tokens": 10, "cached_tokens": 11},
            UsageSemantics.REPLAY_PROMPT_INCLUSIVE,
        )


def test_missing_cache_telemetry_is_not_a_zero_ratio() -> None:
    usage = normalize_usage({"inputTokens": 10}, UsageSemantics.DSH_ANTHROPIC)
    assert usage.cache_read_tokens == 0
    assert usage.cache_read_reported is False
    assert usage.cache_read_ratio is None


def test_not_measured_is_a_stable_value_object() -> None:
    assert NOT_MEASURED == "NOT_MEASURED"
    assert not_measured("no live sequence")["status"] == NOT_MEASURED
    assert isinstance(
        NormalizedUsage("dsh_anthropic", 1, 0, 1, 0), NormalizedUsage
    )
