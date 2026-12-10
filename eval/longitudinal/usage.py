"""Explicit token-usage normalization; never infer provider semantics."""
from __future__ import annotations

from typing import Any

from .model import NormalizedUsage, UsageSemantics


def _nonnegative_int(value: Any, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{field} must be numeric")
    if value < 0 or int(value) != value:
        raise ValueError(f"{field} must be a non-negative integer")
    return int(value)


def _get(raw: dict[str, Any], *names: str, default: Any = None) -> Any:
    for name in names:
        if name in raw:
            return raw[name]
    return default


def normalize_usage(
    raw: dict[str, Any], semantics: UsageSemantics | str
) -> NormalizedUsage:
    """Normalize DSH and replay usage without double-counting cached input.

    ``dsh_anthropic``: ``inputTokens`` is already the uncached portion;
    ``cacheReadTokens`` is added to obtain total input.

    ``replay_prompt_inclusive``: ``prompt_tokens`` (or an explicitly inclusive
    ``inputTokens``) includes ``cached_tokens``/``cacheReadTokens``; the cached
    portion is subtracted exactly once to obtain uncached input.
    """

    try:
        semantics = UsageSemantics(semantics)
    except ValueError as exc:
        raise ValueError(f"explicit supported usage semantics required, got {semantics!r}") from exc
    if not isinstance(raw, dict):
        raise TypeError("usage must be an object")

    cache_read = _nonnegative_int(
        _get(raw, "cacheReadTokens", "cached_tokens", default=0), "cacheReadTokens"
    )
    cache_write = _nonnegative_int(
        _get(raw, "cacheWriteTokens", default=0), "cacheWriteTokens"
    )
    output = _nonnegative_int(_get(raw, "outputTokens", "completion_tokens", default=0), "outputTokens")
    cache_reported = "cacheReadTokens" in raw or "cached_tokens" in raw
    details = raw.get("prompt_tokens_details")
    if isinstance(details, dict) and "cached_tokens" in details:
        cache_read = _nonnegative_int(details["cached_tokens"], "prompt_tokens_details.cached_tokens")
        cache_reported = True

    if semantics is UsageSemantics.DSH_ANTHROPIC:
        uncached = _nonnegative_int(_get(raw, "inputTokens", default=0), "inputTokens")
        total_input = uncached + cache_read
    else:
        inclusive = _nonnegative_int(
            _get(raw, "prompt_tokens", "inputTokens", default=0), "prompt_tokens"
        )
        if cache_read > inclusive:
            raise ValueError("cacheReadTokens cannot exceed inclusive prompt input")
        uncached = inclusive - cache_read
        total_input = inclusive

    return NormalizedUsage(
        semantics=semantics.value,
        uncached_input_tokens=uncached,
        cache_read_tokens=cache_read,
        total_input_tokens=total_input,
        output_tokens=output,
        cache_write_tokens=cache_write,
        cache_read_reported=cache_reported,
    )
