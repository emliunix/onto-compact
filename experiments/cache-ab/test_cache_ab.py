"""Deterministic offline tests for cache_ab. All HTTP responses are synthetic mocks."""
from __future__ import annotations

import copy
import datetime as dt
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import cache_ab as ab


def synthetic_manifest() -> dict:
    manifest = json.loads(Path(__file__).with_name("manifest.json").read_text(encoding="utf-8"))
    manifest["fixture"]["fullLiveUpToSeq"] = 60
    manifest["fixture"]["interiorRange"] = {"start": 9, "end": 30}
    return manifest


def event(seq: int, kind: str, message: dict | None = None, **extra) -> dict:
    data = extra.pop("data", {})
    if message is not None:
        data = {**data, "message": message}
    return {"seq": seq, "time": seq, "type": kind, "data": data, **extra}


def text(role: str, value: str) -> dict:
    return {"role": role, "content": [{"type": "text", "text": value}]}


def synthetic_events() -> list[dict]:
    return [
        event(
            1,
            "request/header",
            data={
                "header": {
                    "config": {
                        "provider": "magpie-anthropic",
                        "model": "zcode/GLM-5.4",
                        "reasoningEffort": "high",
                    },
                    "tools": [{"name": "synthetic_tool", "description": "generic", "parameters": {"type": "object"}}],
                }
            },
        ),
        event(2, "system/message", text("system", "synthetic system"), surfaceOp="append"),
        event(3, "user/message", text("user", "outside interior"), surfaceOp="append"),
        event(
            10,
            "assistant/message",
            {
                "role": "assistant",
                "content": [
                    {"type": "reasoning", "text": "not sent"},
                    {"type": "tool-call", "name": "synthetic_tool", "arguments": "{}"},
                ],
            },
            surfaceOp="append",
        ),
        event(
            11,
            "tool/result",
            {"role": "tool", "toolCallId": "call-1", "content": [{"type": "text", "text": "earlier result"}]},
            surfaceOp="append",
        ),
        event(20, "user/message", text("user", "inside interior"), surfaceOp="append"),
        event(21, "assistant/message", text("assistant", "inside answer"), surfaceOp="append"),
        event(50, "user/message", text("user", "tail outside interior"), surfaceOp="append"),
        # This prune replacement must not displace original seq 11 in the full-live arm.
        event(
            55,
            "tool/result",
            text("tool", "pruned stub"),
            surfaceOp="replace",
            sourceEventSeqs=[11],
        ),
        # Fork/seed marker. The projector ignores non-string surfaceOp values.
        event(
            56,
            "tool/result",
            text("tool", "dict marker must not replace the original"),
            surfaceOp={"op": "replace", "startSeq": 11, "endSeq": 11},
        ),
    ]


def prepared_base() -> tuple[dict, ab.BaseRequest]:
    manifest = synthetic_manifest()
    return manifest, ab.build_base_request(manifest, synthetic_events())


def prepared(variant: str = "control", *, route_model: str | None = None) -> ab.PreparedRequest:
    manifest, base = prepared_base()
    return ab.prepare_request(base, variant, manifest, route_model=route_model)


def request_sections(request: ab.PreparedRequest) -> dict:
    prefix = request.prefix_projection["messages"]
    body_messages = request.body["messages"]
    if body_messages[: len(prefix)] != prefix:
        raise AssertionError("request body prefix diverged from the prefix projection")
    return {
        "model": request.body.get("model"),
        "reasoning_effort": request.body.get("reasoning_effort"),
        "temperature": request.body.get("temperature"),
        "max_tokens": request.body.get("max_tokens"),
        "tools": request.body.get("tools"),
        "provider": request.prefix_projection.get("provider"),
        "system": [message for message in prefix if message.get("role") == "system"],
        "prefix_messages": [message for message in prefix if message.get("role") != "system"],
        "suffix": body_messages[len(prefix) :],
    }


def success(cached=80, *, include_cache=True, raw_usage=None, model="zcode/GLM-5.4") -> ab.HttpResponse:
    usage = raw_usage if raw_usage is not None else {
        "prompt_tokens": 100,
        "completion_tokens": 2,
        "total_tokens": 102,
        **({"prompt_tokens_details": {"cached_tokens": cached, "cache_write_tokens": 20}} if include_cache else {}),
    }
    payload = {
        "model": model,
        "choices": [{"finish_reason": "stop", "message": {"content": "OK"}}],
        "usage": usage,
    }
    return ab.HttpResponse(200, json.dumps(payload).encode("utf-8"))


class MockTransport:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls: list[tuple[str, dict, bytes, float]] = []

    def __call__(self, url, headers, body, timeout_s):
        self.calls.append((url, headers, body, timeout_s))
        if not self.responses:
            raise AssertionError("Unexpected extra HTTP request")
        response = self.responses.pop(0)
        return response(body) if callable(response) else response


def clock_ms():
    value = 0
    while True:
        yield value
        value += 7


def after_reset() -> dt.datetime:
    return dt.datetime(2026, 12, 1, 22, 28, 43, tzinfo=dt.timezone.utc)


class DigestAndTransformationTests(unittest.TestCase):
    def test_canonical_known_answer_and_identical_bytes(self):
        raw = b'{"a":"\xc3\xa9","b":1}'
        self.assertEqual(ab.canonical_json_bytes({"b": 1, "a": "é"}), raw)
        self.assertEqual(
            ab.sha256_bytes(raw),
            "aa58fba8483623bed37c1b02edfccbdd9a53123837c20bfa4cb4049993a2872e",
        )
        first = prepared()
        second = prepared()
        self.assertEqual(first.body_bytes, second.body_bytes)
        self.assertEqual(first.request_sha256, second.request_sha256)
        self.assertEqual(first.prefix_bytes, second.prefix_bytes)
        self.assertEqual(first.prefix_sha256, second.prefix_sha256)

    def test_surface_preserves_original_tool_result_and_flattens_reasoning(self):
        _, base = prepared_base()
        self.assertIn(11, base.prefix_seqs)
        self.assertNotIn(55, base.prefix_seqs)
        tool_messages = [m for m in base.prefix_messages if m["role"] == "tool"]
        self.assertEqual(len(tool_messages), 1)
        self.assertEqual(tool_messages[0]["content"], "earlier result")
        assistant = next(m for m in base.prefix_messages if m["role"] == "assistant")
        self.assertEqual(assistant["content"], "[tool-call synthetic_tool({})]")
        self.assertNotIn("not sent", assistant["content"])

    def test_control_is_identical_and_all_requests_have_bounded_output(self):
        base_request = prepared()
        control = prepared("control")
        self.assertEqual(base_request.request_sha256, control.request_sha256)
        for name in ab.VARIANT_ORDER[:-1]:
            request = prepared(name)
            self.assertEqual(request.body["max_tokens"], 16)
            self.assertLessEqual(request.body["max_tokens"], 16)

    def test_reasoning_changes_only_reasoning(self):
        baseline, changed = prepared(), prepared("reasoning_change")
        self.assertEqual(baseline.body["reasoning_effort"], "high")
        self.assertEqual(changed.body["reasoning_effort"], "low")
        for key in set(baseline.body) | set(changed.body):
            if key != "reasoning_effort":
                self.assertEqual(baseline.body[key], changed.body[key], key)
        self.assertEqual(baseline.prefix_seqs, changed.prefix_seqs)
        self.assertNotEqual(baseline.prefix_sha256, changed.prefix_sha256)

    def test_tools_change_only_first_declaration_description(self):
        baseline, changed = prepared(), prepared("tools_change")
        self.assertEqual(baseline.body["messages"], changed.body["messages"])
        self.assertEqual(baseline.body["model"], changed.body["model"])
        self.assertEqual(baseline.body["reasoning_effort"], changed.body["reasoning_effort"])
        self.assertEqual(len(baseline.body["tools"]), len(changed.body["tools"]))
        self.assertEqual(
            changed.body["tools"][0]["description"],
            baseline.body["tools"][0]["description"] + "[cache-ab-tools-v1]",
        )
        baseline_tool = copy.deepcopy(baseline.body["tools"][0])
        changed_tool = copy.deepcopy(changed.body["tools"][0])
        baseline_tool.pop("description")
        changed_tool.pop("description")
        self.assertEqual(baseline_tool, changed_tool)

    def test_system_change_only_system_content(self):
        baseline, changed = prepared(), prepared("system_change")
        baseline_non_system = [m for m in baseline.body["messages"] if m["role"] != "system"]
        changed_non_system = [m for m in changed.body["messages"] if m["role"] != "system"]
        self.assertEqual(baseline_non_system, changed_non_system)
        baseline_system = next(m for m in baseline.body["messages"] if m["role"] == "system")
        changed_system = next(m for m in changed.body["messages"] if m["role"] == "system")
        self.assertEqual(changed_system["content"], baseline_system["content"] + "[cache-ab-system-v1]")
        self.assertEqual(baseline.body["tools"], changed.body["tools"])

    def test_prune_removes_exactly_earliest_tool_result(self):
        baseline, changed = prepared(), prepared("earlier_tool_result_prune")
        self.assertEqual(set(baseline.prefix_seqs) - set(changed.prefix_seqs), {11})
        self.assertEqual(len(baseline.prefix_messages if hasattr(baseline, 'prefix_messages') else baseline.prefix_projection["messages"]) - changed.prefix_message_count, 1)
        self.assertNotIn(11, changed.prefix_seqs)
        self.assertEqual(changed.suffix_message_count, baseline.suffix_message_count)
        self.assertEqual(baseline.body["tools"], changed.body["tools"])
        self.assertEqual(baseline.body["reasoning_effort"], changed.body["reasoning_effort"])

    def test_interior_cut_retains_system_and_shadowed_span_only(self):
        baseline, changed = prepared(), prepared("interior_cut")
        self.assertNotEqual(baseline.request_sha256, changed.request_sha256)
        self.assertTrue(all(seq == 2 or 9 <= seq <= 30 for seq in changed.prefix_seqs if seq is not None))
        self.assertNotIn(3, changed.prefix_seqs)
        self.assertNotIn(50, changed.prefix_seqs)
        self.assertIn(11, changed.prefix_seqs)
        self.assertEqual(changed.suffix_message_count, baseline.suffix_message_count)
        self.assertEqual(baseline.body["tools"], changed.body["tools"])
        self.assertEqual(baseline.body["reasoning_effort"], changed.body["reasoning_effort"])
        self.assertEqual(
            [m for m in baseline.prefix_projection["messages"] if m["role"] == "system"],
            [m for m in changed.prefix_projection["messages"] if m["role"] == "system"],
        )

    def test_suffix_append_preserves_original_prefix_and_probe(self):
        baseline, changed = prepared(), prepared("suffix_append")
        self.assertEqual(baseline.prefix_bytes, changed.prefix_bytes)
        self.assertEqual(baseline.prefix_sha256, changed.prefix_sha256)
        self.assertNotEqual(baseline.request_sha256, changed.request_sha256)
        self.assertEqual(
            changed.body["messages"][: len(baseline.body["messages"])],
            baseline.body["messages"],
        )
        self.assertEqual(len(changed.body["messages"]), len(baseline.body["messages"]) + 1)
        self.assertEqual(changed.body["messages"][-1]["content"], "[cache-ab-system-v1]" if False else "Cache A/B trailing suffix v1. Reply with exactly OK.")

    def test_each_mutation_changes_only_its_intended_section(self):
        baseline = prepared()
        expected = {
            "reasoning_change": "reasoning_effort",
            "tools_change": "tools",
            "system_change": "system",
            "earlier_tool_result_prune": "prefix_messages",
            "interior_cut": "prefix_messages",
            "suffix_append": "suffix",
        }
        base_sections = request_sections(baseline)
        self.assertEqual(baseline.request_sha256, ab.sha256_bytes(baseline.body_bytes))
        self.assertEqual(baseline.prefix_sha256, ab.sha256_bytes(baseline.prefix_bytes))
        identical = prepared("control")
        self.assertEqual(identical.body_bytes, baseline.body_bytes)
        self.assertEqual(request_sections(identical), base_sections)
        for name, changed_key in expected.items():
            mutated = prepared(name)
            diff = [
                key for key, value in request_sections(mutated).items() if value != base_sections[key]
            ]
            self.assertEqual(diff, [changed_key], name)
            self.assertNotEqual(mutated.request_sha256, baseline.request_sha256, name)
            if changed_key == "suffix":
                self.assertEqual(mutated.prefix_sha256, baseline.prefix_sha256)
            else:
                self.assertNotEqual(mutated.prefix_sha256, baseline.prefix_sha256, name)

    def test_uniform_model_override_is_not_an_intra_run_factor(self):
        manifest, base = prepared_base()
        overridden = ab.apply_baseline_model(base, "cursor/grok-4.7@256k")
        control = ab.prepare_request(overridden, "control", manifest)
        reasoning = ab.prepare_request(overridden, "reasoning_change", manifest)
        recorded = prepared("control")
        self.assertEqual(control.body["model"], "cursor/grok-4.7@256k")
        self.assertEqual(reasoning.body["model"], control.body["model"])
        self.assertEqual(
            [key for key, value in request_sections(control).items() if value != request_sections(recorded)[key]],
            ["model"],
        )
        self.assertEqual(
            [key for key, value in request_sections(reasoning).items() if value != request_sections(control)[key]],
            ["reasoning_effort"],
        )
        for rejected in ("auto/grok-4.7", "cursor/gemini-3", "", "auto/router"):
            with self.assertRaises(ab.HarnessError):
                ab.apply_baseline_model(base, rejected)

    def test_output_token_cap_cannot_be_raised(self):
        manifest, base = prepared_base()
        base.body["max_tokens"] = 17
        with self.assertRaises(ab.HarnessError):
            ab.prepare_request(base, "control", manifest)
        file_manifest = json.loads(Path(__file__).with_name("manifest.json").read_text(encoding="utf-8"))
        file_manifest["probe"]["maxOutputTokens"] = 32
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "manifest.json"
            path.write_text(json.dumps(file_manifest), encoding="utf-8")
            with self.assertRaises(ab.HarnessError):
                ab.load_manifest(path)

    def test_optional_route_changes_only_explicit_model(self):
        baseline, changed = prepared(), prepared("route_change", route_model="zcode/GLM-5.3")
        self.assertEqual(changed.body["model"], "zcode/GLM-5.3")
        for key in set(baseline.body) | set(changed.body):
            if key != "model":
                self.assertEqual(baseline.body[key], changed.body[key], key)
        for model in (None, "zcode/GLM-5.4", "auto/router"):
            with self.assertRaises(ab.HarnessError):
                prepared("route_change", route_model=model)


class ScheduleGuardTests(unittest.TestCase):
    def test_manifest_and_default_variant_guards(self):
        manifest = synthetic_manifest()
        ab.load_manifest(Path(__file__).with_name("manifest.json"))
        self.assertEqual(manifest["defaultVariants"], list(ab.VARIANT_ORDER[:-1]))
        self.assertEqual(ab.CONCURRENCY, 1)
        self.assertEqual(ab.MAX_RETRIES, 0)
        self.assertEqual(manifest["deferredLive"]["model"], "cursor/grok-4.7@256k")
        with mock.patch.object(ab, "CONCURRENCY", 2):
            with self.assertRaises(ab.HarnessError):
                ab.validate_schedule(["control"], 2, route_model=None, baseline_model="zcode/GLM-5.4")

    def test_rejects_nine_variants_three_repetitions_and_over_24_requests(self):
        with self.assertRaises(ab.HarnessError):
            ab.validate_schedule(list(ab.VARIANT_ORDER) + ["control"], 2, route_model=None, baseline_model="zcode/GLM-5.4")
        with self.assertRaises(ab.HarnessError):
            ab.validate_schedule(["control"], 3, route_model=None, baseline_model="zcode/GLM-5.4")
        with mock.patch.object(ab, "MAX_TOTAL_REQUESTS", 5):
            with self.assertRaises(ab.HarnessError):
                ab.validate_schedule(["control", "tools_change"], 2, route_model=None, baseline_model="zcode/GLM-5.4")

    def test_route_is_never_implicit(self):
        with self.assertRaises(ab.HarnessError):
            ab.validate_schedule(["control"], 2, route_model="zcode/GLM-5.3", baseline_model="zcode/GLM-5.4")
        ab.validate_schedule(
            ["route_change"], 2, route_model="zcode/GLM-5.3", baseline_model="zcode/GLM-5.4"
        )

    def test_live_time_gate_fires_before_transport(self):
        manifest, base = prepared_base()
        requests = ab.prepare_schedule(base, manifest, ["control"], 2)
        transport = MockTransport([success()])
        with self.assertRaises(ab.HarnessError):
            ab.run_live(
                manifest,
                requests,
                repetitions=2,
                base_url="http://127.0.0.1:3425",
                api_key=None,
                transport=transport,
                monotonic_ms=lambda: 0,
                now=lambda: dt.datetime(2026, 12, 1, 22, 28, 41, tzinfo=dt.timezone.utc),
            )
        self.assertEqual(len(transport.calls), 0)

    def test_output_scope_guard(self):
        root = Path("/repo")
        with self.assertRaises(ab.HarnessError):
            ab.safe_output_path(root, Path("/tmp/cache-ab.json"))


class MockedTransportTests(unittest.TestCase):
    def run_schedule(self, requests, responses, repetitions=2):
        transport = MockTransport(responses)
        ticks = clock_ms()
        result = ab.execute_schedule(
            requests,
            repetitions=repetitions,
            base_url="http://127.0.0.1:3425",
            api_key=None,
            timeout_ms=90_000,
            transport=transport,
            monotonic_ms=lambda: next(ticks),
        )
        return result, transport

    def test_warmup_then_two_identical_measured_probes_serially(self):
        manifest, base = prepared_base()
        requests = ab.prepare_schedule(base, manifest, ["control", "tools_change"], 2)
        result, transport = self.run_schedule(requests, [success(0), success(80), success(90), success(0), success(70), success(70)])
        self.assertEqual(len(transport.calls), 6)
        self.assertEqual(result["concurrency"], 1)
        self.assertEqual(result["maxRetries"], 0)
        for index, request in enumerate(requests):
            bodies = [call[2] for call in transport.calls[index * 3 : index * 3 + 3]]
            self.assertEqual(bodies, [request.body_bytes] * 3)
            record = result["variants"][index]
            self.assertEqual(record["warmUp"]["phase"], "warmup")
            self.assertEqual([p["phase"] for p in record["measured"]], ["measured", "measured"])
            self.assertTrue(all(p["requestSha256"] == request.request_sha256 for p in [record["warmUp"], *record["measured"]]))
        self.assertEqual(result["variants"][0]["cacheReadRatio"], 0.85)
        self.assertEqual(result["variants"][1]["cacheReadRatio"], 0.7)

    def test_missing_telemetry_is_not_zero_or_a_verdict(self):
        manifest, base = prepared_base()
        requests = ab.prepare_schedule(base, manifest, ["control"], 2)
        result, transport = self.run_schedule(requests, [success(include_cache=False)] * 3)
        record = result["variants"][0]
        self.assertIsNone(record["cacheReadRatio"])
        self.assertEqual(record["mechanismVerdict"], ab.NOT_MEASURED)
        self.assertEqual(result["cacheTelemetry"]["status"], "UNAVAILABLE")
        self.assertEqual(len(transport.calls), 3)

    def test_all_zero_telemetry_is_inconclusive_not_proven_miss(self):
        manifest, base = prepared_base()
        requests = ab.prepare_schedule(base, manifest, ["control", "reasoning_change"], 2)
        result, _ = self.run_schedule(requests, [success(0)] * 6)
        self.assertEqual(result["cacheTelemetry"]["status"], "INCONCLUSIVE_ALL_ZERO")
        for record in result["variants"]:
            self.assertEqual(record["cacheReadRatio"], 0.0)
            self.assertEqual(record["mechanismVerdict"], "INCONCLUSIVE_ALL_ZERO")

    def test_warmup_only_telemetry_does_not_create_measured_ratio(self):
        manifest, base = prepared_base()
        requests = ab.prepare_schedule(base, manifest, ["control"], 2)
        result, _ = self.run_schedule(requests, [success(100), success(include_cache=False), success(include_cache=False)])
        record = result["variants"][0]
        self.assertIsNone(record["cacheReadRatio"])
        self.assertEqual(record["telemetry"]["eligibleMeasuredProbes"], 0)
        self.assertEqual(record["mechanismVerdict"], ab.NOT_MEASURED)

    def test_mixed_and_malformed_telemetry_are_partial_or_ineligible(self):
        manifest, base = prepared_base()
        requests = ab.prepare_schedule(base, manifest, ["control"], 2)
        result, _ = self.run_schedule(
            requests,
            [success(0), success(50), success(raw_usage={"prompt_tokens": 100, "prompt_tokens_details": {"cached_tokens": None}})],
        )
        record = result["variants"][0]
        self.assertEqual(record["cacheReadRatio"], 0.5)
        self.assertEqual(record["telemetry"]["capability"], "PARTIAL")
        self.assertEqual(record["telemetry"]["eligibleMeasuredProbes"], 1)
        self.assertIn("MALFORMED", record["telemetry"]["measuredCacheStatuses"])

    def test_cache_field_aliases_are_normalized(self):
        usage = ab.normalize_usage({
            "input_tokens": 20,
            "output_tokens": 3,
            "total_tokens": 23,
            "cache_read_input_tokens": 5,
            "cache_creation_input_tokens": 15,
        })
        self.assertEqual(usage["inputTokens"], 20)
        self.assertEqual(usage["cacheReadTokens"], 5)
        self.assertEqual(usage["cacheWriteTokens"], 15)
        self.assertEqual(usage["cacheReadStatus"], "OK")

    def test_insufficient_quota_warmup_stops_immediately_with_reset(self):
        manifest, base = prepared_base()
        requests = ab.prepare_schedule(base, manifest, ["control", "tools_change"], 2)
        quota = ab.HttpResponse(429, b'{"error":{"code":"insufficient_quota","resetAt":"2026-12-01T22:28:42Z"}}')
        result, transport = self.run_schedule(requests, [quota])
        self.assertEqual(len(transport.calls), 1)
        self.assertEqual(result["status"], "DEFERRED_INSUFFICIENT_QUOTA")
        self.assertEqual(result["deferredResetAt"], "2026-12-01T22:28:42Z")
        self.assertEqual(result["variants"][0]["status"], "ABORTED_INSUFFICIENT_QUOTA")
        self.assertEqual(result["variants"][1]["status"], "NOT_RUN_FAIL_STOP")
        self.assertFalse(result["variants"][0]["warmUp"]["error"]["retryAttempted"])

    def test_insufficient_quota_measured_stops_before_retry_or_next_variant(self):
        manifest, base = prepared_base()
        requests = ab.prepare_schedule(base, manifest, ["control", "tools_change"], 2)
        quota = ab.HttpResponse(429, b'{"error":{"type":"insufficient_quota","reset_at":1764690522000}}')
        result, transport = self.run_schedule(requests, [success(0), quota])
        self.assertEqual(len(transport.calls), 2)
        self.assertEqual(len(result["variants"][0]["measured"]), 1)
        self.assertEqual(result["status"], "DEFERRED_INSUFFICIENT_QUOTA")
        self.assertNotEqual(result["deferredResetAt"], "NOT_PROVIDED")
        self.assertEqual(result["variants"][1]["status"], "NOT_RUN_FAIL_STOP")

    def test_quota_reset_missing_and_malformed_are_explicit(self):
        self.assertEqual(ab.classify_http_error(429, b'{"error":{"code":"insufficient_quota"}}')["resetAt"], "NOT_PROVIDED")
        self.assertEqual(ab.classify_http_error(429, b'{"error":{"code":"insufficient_quota","resetAt":"soon"}}')["resetAt"], "MALFORMED")

    def test_non_quota_and_malformed_429_never_retry_or_misclassify(self):
        for body in (b'{"error":{"code":"rate_limit"}}', b'not-json'):
            manifest, base = prepared_base()
            requests = ab.prepare_schedule(base, manifest, ["control", "tools_change"], 2)
            result, transport = self.run_schedule(requests, [ab.HttpResponse(429, body)])
            self.assertEqual(len(transport.calls), 1)
            self.assertEqual(result["status"], "ABORTED_ERROR")
            self.assertIsNone(result["deferredResetAt"])
            self.assertEqual(result["variants"][0]["warmUp"]["error"]["kind"], "RATE_LIMIT" if body.startswith(b'{') else "RATE_LIMIT")

    def test_run_live_enforces_explicit_baseline_route(self):
        manifest, base = prepared_base()
        requests = ab.prepare_schedule(base, manifest, ["control"], 1)
        for model in ("auto/router", "auto/gemini-4-neon"):
            mutated = copy.deepcopy(requests[0])
            mutated.body["model"] = model
            with self.assertRaises(ab.HarnessError):
                ab.run_live(
                    manifest,
                    [mutated],
                    repetitions=1,
                    base_url="http://127.0.0.1:3425",
                    api_key=None,
                    transport=MockTransport([]),
                    monotonic_ms=lambda: 0,
                    now=after_reset,
                )


class OfflinePlanTests(unittest.TestCase):
    def test_offline_plan_marks_every_live_value_not_measured(self):
        manifest, base = prepared_base()
        requests = ab.prepare_schedule(base, manifest, manifest["defaultVariants"], 2)
        plan = ab.offline_plan(manifest, requests, 2)
        self.assertEqual(plan["selectedRequestCount"], 21)
        self.assertEqual(plan["liveStatus"], "NOT_RUN_OFFLINE")
        for record in plan["variants"]:
            self.assertEqual(record["cacheReadRatio"], ab.NOT_MEASURED)
            self.assertEqual(record["mechanismVerdict"], ab.NOT_MEASURED)
            self.assertEqual(record["status"], "NOT_RUN_OFFLINE")

    def test_fixture_hash_verification(self):
        manifest = synthetic_manifest()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = root / "worklog/evidence/ac193334/synthetic.jsonl"
            fixture.parent.mkdir(parents=True)
            fixture.write_bytes(b"{}\n")
            manifest["fixture"].update({"path": "worklog/evidence/ac193334/synthetic.jsonl", "bytes": 3, "sha256": ab.sha256_bytes(b"{}\n")})
            self.assertEqual(ab._verify_fixture(root, manifest["fixture"]), fixture.resolve())
            manifest["fixture"]["sha256"] = "0" * 64
            with self.assertRaises(ab.HarnessError):
                ab._verify_fixture(root, manifest["fixture"])


if __name__ == "__main__":
    unittest.main()
