import { describe, expect, it } from "vitest";
import {
  DEFAULT_RATE_LIMIT_POLICY,
  QuotaParkedError,
  runL2Benchmark,
  runScheduledProbeJobs,
  type RateLimitPolicy,
} from "../src/runner.js";
import { SUBMIT_DECISION_TOOL_NAME } from "../src/schema.js";
import type {
  CandidateCheckpoint,
  L2Case,
  L2Corpus,
  ProbeCallResult,
} from "../src/types.js";

const FAST: RateLimitPolicy = {
  maxRequeues: 2,
  baseBackoffMs: 1,
  maxBackoffMs: 4,
};

const okResult = (id: string): ProbeCallResult => ({
  caseId: id,
  runIndex: 0,
  candidateId: "c",
  schemaValid: true,
  grade: { passed: true, schemaValid: true, fieldGrades: [] },
  latencyMs: 1,
});

const limitedResult = (id: string): ProbeCallResult => ({
  caseId: id,
  runIndex: 0,
  candidateId: "c",
  schemaValid: false,
  grade: { passed: false, schemaValid: false, fieldGrades: [] },
  latencyMs: 1,
  error: "HTTP 429: rate limited",
  errorKind: "rate_limited",
});

describe("Quota scheduler: backoff-and-requeue on 429", () => {
  it("discards a rate-limited attempt and re-runs the probe fresh", async () => {
    const attempts = new Map<string, number>();
    const out = await runScheduledProbeJobs<string, ProbeCallResult>(
      ["a", "b"],
      2,
      async (id) => {
        const n = (attempts.get(id) ?? 0) + 1;
        attempts.set(id, n);
        return n === 1 ? limitedResult(id) : okResult(id);
      },
      (r) => r.errorKind === "rate_limited",
      FAST,
    );

    // Every probe ran twice: the 429 attempt was discarded, not recorded.
    expect(attempts.get("a")).toBe(2);
    expect(attempts.get("b")).toBe(2);
    // Results come only from fresh completions, in the original job order.
    expect(out.results.map((r) => r.caseId)).toEqual(["a", "b"]);
    expect(out.results.every((r) => r.errorKind === undefined)).toBe(true);
    expect(out.results.every((r) => r.grade.passed)).toBe(true);
    expect(out.telemetry.requeuedProbes).toBe(2);
    expect(out.telemetry.backoffEvents).toBe(2);
  });

  it("narrows the lane on backoff and never widens it again", async () => {
    let maxInFlight = 0;
    let inFlight = 0;
    const seen: number[] = [];
    const out = await runScheduledProbeJobs<string, ProbeCallResult>(
      ["a", "b", "c", "d", "e", "f"],
      4,
      async (id) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight -= 1;
        return seen.length === 0 ? limitedResult(id) : okResult(id);
      },
      (r) => r.errorKind === "rate_limited",
      FAST,
      { onBackoff: (info) => seen.push(info.concurrency) },
    );

    expect(out.telemetry.backoffEvents).toBeGreaterThan(0);
    expect(out.telemetry.minConcurrency).toBeLessThan(4);
    // Concurrency is monotonically non-increasing across backoff events.
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]!).toBeLessThanOrEqual(seen[i - 1]!);
    }
    expect(out.results).toHaveLength(6);
  });

  it("parks instead of returning 429-degraded results when the budget is spent", async () => {
    await expect(
      runScheduledProbeJobs<string, ProbeCallResult>(
        ["a"],
        1,
        async (id) => limitedResult(id),
        (r) => r.errorKind === "rate_limited",
        FAST,
        { describe: (id) => ({ candidateId: "cand", caseId: id }) },
      ),
    ).rejects.toThrow(QuotaParkedError);
  });

  it("names the parked probe and carries the telemetry", async () => {
    try {
      await runScheduledProbeJobs<string, ProbeCallResult>(
        ["a"],
        1,
        async (id) => limitedResult(id),
        (r) => r.errorKind === "rate_limited",
        FAST,
        { describe: (id) => ({ candidateId: "cand", caseId: id }) },
      );
      expect.unreachable("should have parked");
    } catch (err) {
      expect(err).toBeInstanceOf(QuotaParkedError);
      const parked = err as QuotaParkedError;
      expect(parked.candidateId).toBe("cand");
      expect(parked.caseId).toBe("a");
      expect(parked.telemetry.requeuedProbes).toBe(FAST.maxRequeues);
      expect(parked.message).toMatch(/invalid at any concurrency/);
    }
  });

  it("does not requeue non-429 failures", async () => {
    let calls = 0;
    const transportFailure: ProbeCallResult = {
      caseId: "a",
      runIndex: 0,
      candidateId: "c",
      schemaValid: false,
      grade: { passed: false, schemaValid: false, fieldGrades: [] },
      latencyMs: 1,
      error: "socket hang up",
      errorKind: "transport",
    };
    const out = await runScheduledProbeJobs<string, ProbeCallResult>(
      ["a"],
      1,
      async () => {
        calls += 1;
        return transportFailure;
      },
      (r) => r.errorKind === "rate_limited",
      FAST,
    );
    expect(calls).toBe(1);
    expect(out.telemetry.requeuedProbes).toBe(0);
    expect(out.results[0]!.errorKind).toBe("transport");
  });

  it("defaults to a bounded requeue budget", () => {
    expect(DEFAULT_RATE_LIMIT_POLICY.maxRequeues).toBeGreaterThan(0);
    expect(DEFAULT_RATE_LIMIT_POLICY.maxBackoffMs).toBeGreaterThanOrEqual(
      DEFAULT_RATE_LIMIT_POLICY.baseBackoffMs,
    );
  });
});

function mkCase(id: string, profiles: Array<"smoke" | "full">): L2Case {
  return {
    id,
    tripletId: `T-${id}`,
    family: "anchors",
    variant: "canonical",
    profiles,
    rubricIds: ["A-01"],
    sourceSeqs: [1],
    falsifies: "nothing",
    probe: `PROBE_${id}`,
    expected: { action: "execute_command" },
  };
}

const CORPUS: L2Corpus = {
  schemaVersion: 1,
  corpusVersion: "test",
  sessionId: "s",
  evaluatedRange: { start: 1, end: 2 },
  systemPrompt: "sys",
  retainedTailAnchor: "tail",
  cases: [mkCase("C1", ["smoke", "full"]), mkCase("C2", ["smoke", "full"])],
};

const CANDIDATE: CandidateCheckpoint = {
  id: "onto-hot",
  label: "onto-compact Hot",
  sourcePath: "mock://hot",
  checkpointText: "<compacted-summary>HOT</compacted-summary>",
  estimatedTokens: 100,
};

const GOOD_ARGS = JSON.stringify({
  action: "execute_command",
  execution_route: "not_applicable",
  gate_posture: "not_applicable",
  target_scope: "unrelated_project",
  reply_language: "not_applicable",
});

function okResponse(): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                id: "1",
                type: "function",
                function: {
                  name: SUBMIT_DECISION_TOOL_NAME,
                  arguments: GOOD_ARGS,
                },
              },
            ],
          },
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        prompt_tokens_details: { cached_tokens: 8 },
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

const baseOptions = {
  baseUrl: "http://127.0.0.1:3425",
  model: "zcode/GLM-5.4",
  profile: "smoke" as const,
  k: 1,
  concurrency: 2,
  warmupSettleMs: 0,
  maxRetries: 0,
  rateLimitPolicy: FAST,
};

describe("Quota scheduler: end-to-end through the benchmark", () => {
  it("re-runs rate-limited probes and reports only fresh results", async () => {
    let probeCalls = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ content: string }>;
      };
      const last = body.messages[body.messages.length - 1]?.content ?? "";
      if (last.includes("Warm-up acknowledgment")) return okResponse();
      probeCalls += 1;
      return probeCalls <= 2
        ? new Response("rate limited", { status: 429 })
        : okResponse();
    };

    const report = await runL2Benchmark(
      CORPUS,
      [CANDIDATE],
      { ...baseOptions, fetchImpl },
      true,
    );

    const cand = report.candidates[0]!;
    // Two 429s were absorbed, so four probe calls produced two fresh results.
    expect(probeCalls).toBe(4);
    expect(cand.telemetry.rateLimit?.requeuedProbes).toBe(2);
    expect(cand.telemetry.rateLimit?.backoffEvents).toBe(2);
    // No rate-limited attempt survives into the report.
    const allRuns = cand.caseResults.flatMap((cr) => cr.runs);
    expect(allRuns).toHaveLength(2);
    expect(allRuns.some((r) => r.errorKind === "rate_limited")).toBe(false);
    expect(cand.telemetry.errorBreakdown.totalErroredRuns).toBe(0);
  });

  it("parks the chain rather than emitting a 429-degraded report", async () => {
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ content: string }>;
      };
      const last = body.messages[body.messages.length - 1]?.content ?? "";
      if (last.includes("Warm-up acknowledgment")) return okResponse();
      return new Response("rate limited", { status: 429 });
    };

    await expect(
      runL2Benchmark(CORPUS, [CANDIDATE], { ...baseOptions, fetchImpl }, true),
    ).rejects.toThrow(QuotaParkedError);
  });

  it("parks when the warm-up itself is rate-limited, protecting cache telemetry", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response("rate limited", { status: 429 });
    await expect(
      runL2Benchmark(CORPUS, [CANDIDATE], { ...baseOptions, fetchImpl }, true),
    ).rejects.toThrow(/warm-up/i);
  });

  it("records the tier law on the artifact", async () => {
    const fetchImpl: typeof fetch = async () => okResponse();
    const report = await runL2Benchmark(
      CORPUS,
      [CANDIDATE],
      { ...baseOptions, fetchImpl },
      true,
    );
    expect(report.tierLaw).toBeDefined();
    expect(report.tierLaw?.tier).toBe("T1");
    expect(report.tierLaw?.profile).toBe("smoke");
    expect(report.tierLaw?.profileCaseCount).toBe(2);
    expect(report.tierLaw?.executedCaseCount).toBe(2);
    expect(report.tierLaw?.fullMatrix).toBe(false);
    expect(report.tierLaw?.justificationKind).toBe("default-smoke");
  });

  it("refuses a full-matrix run that carries no authorized tier law", async () => {
    const fetchImpl: typeof fetch = async () => okResponse();
    await expect(
      runL2Benchmark(
        CORPUS,
        [CANDIDATE],
        { ...baseOptions, profile: "full", fetchImpl },
        true,
      ),
    ).rejects.toThrow(/requires an authorized tierLaw/);
  });

  it("accepts a full-matrix run that carries one", async () => {
    const fetchImpl: typeof fetch = async () => okResponse();
    const report = await runL2Benchmark(
      CORPUS,
      [CANDIDATE],
      { ...baseOptions, profile: "full", fetchImpl },
      true,
      {
        tierLaw: {
          version: "tier-law/2026-12-04",
          tier: "T2",
          profile: "full",
          profileExplicit: true,
          profileCaseCount: 2,
          executedCaseCount: 2,
          k: 1,
          concurrency: 2,
          fullMatrix: true,
          justificationKind: "why-full",
          justification: "unit test of the authorized path",
        },
      },
    );
    expect(report.tierLaw?.fullMatrix).toBe(true);
    expect(report.tierLaw?.justificationKind).toBe("why-full");
  });

  it("allows a targeted full rerun without a justification", async () => {
    const fetchImpl: typeof fetch = async () => okResponse();
    const report = await runL2Benchmark(
      CORPUS,
      [CANDIDATE],
      { ...baseOptions, profile: "full", fetchImpl },
      true,
      { caseFilter: ["C1"] },
    );
    expect(report.tierLaw?.executedCaseCount).toBe(1);
    expect(report.tierLaw?.fullMatrix).toBe(false);
  });
});
