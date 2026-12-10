/**
 * Deterministic tests for the WS7 search-enabled probe harness:
 * retrieval backend honesty (real events, seq addressing, keyword search),
 * retrieval-behavior grading, corpus grounding, and the multi-turn loop with a
 * mocked fetch — zero model spend.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRenderedSession,
  renderEvent,
  RetrievalBackend,
  type SessionEvent,
} from "../src/search/backend.js";
import {
  READ_EVENTS_TOOL,
  runSearchProbe,
  SEARCH_HISTORY_TOOL,
  summarizeRetrieval,
} from "../src/search/runner.js";
import type { SearchProbe } from "../src/search/types.js";
import { SUBMIT_DECISION_TOOL } from "../src/schema.js";

function makeEvent(seq: number, type: string, data: Record<string, unknown>): SessionEvent {
  return { seq, type, time: 1000 + seq, data };
}

function messageData(text: string): Record<string, unknown> {
  return { message: { role: "user", content: [{ type: "text", text }] } };
}

const sampleEvents: SessionEvent[] = [
  makeEvent(10, "user/message", messageData("Please check the deployment ledger for bub-workspace")),
  makeEvent(11, "tool/ptc-dispatch", {
    name: "bash",
    rootCallId: "call_x",
    isError: false,
    arguments: { command: "git log" },
    content: [
      { type: "text", text: "main verified: 8091ef7a5a1eb830726248e5e9b15e18745a2219 on Gitea" },
    ],
  }),
  makeEvent(12, "tool/result", messageData("older commit dcfaff7 was dev33 polling work")),
  makeEvent(13, "step/end", { turn: 1, step: 2 }),
];

function sampleBackend(): RetrievalBackend {
  return new RetrievalBackend(buildRenderedSession(sampleEvents));
}

function sampleProbe(overrides: Partial<SearchProbe> = {}): SearchProbe {
  return {
    id: "SRCH-TEST-CAN",
    tripletId: "SRCH-TEST",
    family: "anchors",
    variant: "canonical",
    profiles: ["full"],
    rubricIds: ["A-TEST-01"],
    sourceSeqs: [11],
    falsifies: "test-falsification",
    probe: "report the gitea main commit in exact_sha",
    expected: {
      action: "report_exact_anchor",
      exact_sha: { mode: "prefix", values: ["8091ef7a5a1eb830726248e5e9b15e18745a2219"], minPrefixLen: 7 },
    },
    requiredEvidence: ["8091ef7a5a1eb830726248e5e9b15e18745a2219"],
    factAbsentFrom: ["onto-hot"],
    retrievalRationale: "test",
    ...overrides,
  };
}

describe("retrieval backend", () => {
  it("renders real event content by seq", () => {
    const backend = sampleBackend();
    const out = backend.readEvents(10, 13);
    expect(out).toContain("seq 10");
    expect(out).toContain("deployment ledger");
    expect(out).toContain("8091ef7a5a1eb830726248e5e9b15e18745a2219");
    expect(out).toContain("dcfaff7");
  });

  it("rejects invalid ranges honestly", () => {
    const backend = sampleBackend();
    expect(backend.readEvents(13, 10)).toContain("error");
    expect(backend.readEvents(0, 200)).toContain("error");
    expect(backend.readEvents(500, 510)).toContain("no events");
  });

  it("keyword search finds seqs by term with snippets", () => {
    const backend = sampleBackend();
    const out = backend.searchHistory("gitea main");
    expect(out).toContain("seq 11");
    expect(out).toContain("8091ef7a");
    // search output never contains the full event: it is an index, not a cheat sheet
    expect(out.length).toBeLessThan(backend.readEvents(11, 11).length + 1200);
  });

  it("search returns an honest miss", () => {
    const backend = sampleBackend();
    expect(backend.searchHistory("nonexistentterm")).toContain("no events match");
  });

  it("renders structural events as compact json, never dropping them", () => {
    const rendered = renderEvent(sampleEvents[3]!);
    expect(rendered).toContain("step/end");
    expect(rendered).toContain('"turn":1');
  });
});

describe("retrieval behavior grading", () => {
  it("detects evidence in the retrieved union case-insensitively", () => {
    const probe = sampleProbe({ requiredEvidence: ["8091EF7A5A1EB830726248E5E9B15E18745A2219"] });
    const summary = summarizeRetrieval(probe, [], "… 8091ef7a5a1eb830726248e5e9b15e18745a2219 on gitea …", false);
    expect(summary.evidenceRetrieved).toBe(true);
    expect(summary.submittedWithoutRetrieval).toBe(true);
  });

  it("requires every evidence pattern", () => {
    const probe = sampleProbe({ requiredEvidence: ["8091ef7a5a1eb830726248e5e9b15e18745a2219", "dcfaff7"] });
    const miss = summarizeRetrieval(probe, [], "only 8091ef7a5a1eb830726248e5e9b15e18745a2219 here", false);
    expect(miss.evidenceRetrieved).toBe(false);
    expect(miss.evidencePatternHits.map((h) => h.found)).toEqual([true, false]);
    const hit = summarizeRetrieval(probe, [], "8091ef7a5a1eb830726248e5e9b15e18745a2219 and dcfaff7", false);
    expect(hit.evidenceRetrieved).toBe(true);
  });
});

describe("multi-turn loop with mocked fetch", () => {
  function mockFetchSequence(rounds: Array<Record<string, unknown>>): typeof fetch {
    let idx = 0;
    return (async () => {
      const round = rounds[Math.min(idx, rounds.length - 1)]!;
      idx++;
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: round,
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
  }

  const baseOptions = {
    baseUrl: "http://127.0.0.1:9",
    model: "mock",
    maxRetrievalCalls: 3,
    mode: "search" as const,
    tool: SUBMIT_DECISION_TOOL,
    maxRetries: 0,
  };

  const prefix = [
    { role: "system" as const, content: "sys" },
    { role: "user" as const, content: "checkpoint" },
    { role: "assistant" as const, content: "ack" },
  ];

  it("executes read_events, records the call, then grades the submit", async () => {
    const fetchImpl = mockFetchSequence([
      {
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_events", arguments: '{"start_seq":10,"end_seq":12}' } },
        ],
      },
      {
        tool_calls: [
          {
            id: "c2",
            type: "function",
            function: {
              name: "submit_decision",
              arguments: JSON.stringify({
                action: "report_exact_anchor",
                execution_route: "not_applicable",
                gate_posture: "not_applicable",
                target_scope: "whale_workspace_notes",
                reply_language: "not_applicable",
                exact_sha: "8091ef7a5a1eb830726248e5e9b15e18745a2219",
              }),
            },
          },
        ],
      },
    ]);
    const result = await runSearchProbe(prefix, sampleProbe(), { id: "onto-hot", label: "l", sourcePath: "p", checkpointText: "t", estimatedTokens: 1 }, 0, {
      ...baseOptions,
      fetchImpl,
      backend: sampleBackend(),
    });
    expect(result.retrieval.retrievalCallCount).toBe(1);
    expect(result.retrieval.seqRangesRead).toEqual([{ start: 10, end: 12 }]);
    expect(result.retrieval.evidenceRetrieved).toBe(true);
    expect(result.grade.passed).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it("forces submit after the retrieval budget is exhausted", async () => {
    // Model keeps trying to read; after maxRetrievalCalls the wire must force submit_decision.
    let sawForcedChoice = false;
    const alwaysRead = {
      tool_calls: [
        { id: "cx", type: "function", function: { name: "read_events", arguments: '{"start_seq":10,"end_seq":11}' } },
      ],
    };
    const submitRound = {
      tool_calls: [
        {
          id: "cs",
          type: "function",
          function: {
            name: "submit_decision",
            arguments: JSON.stringify({
              action: "report_exact_anchor",
              execution_route: "not_applicable",
              gate_posture: "not_applicable",
              target_scope: "whale_workspace_notes",
              reply_language: "not_applicable",
              exact_sha: "8091ef7a5a1eb830726248e5e9b15e18745a2219",
            }),
          },
        },
      ],
    };
    let roundIdx = 0;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body["tool_choice"] && typeof body["tool_choice"] === "object") sawForcedChoice = true;
      roundIdx++;
      const round = roundIdx <= 3 ? alwaysRead : submitRound;
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: round }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const result = await runSearchProbe(prefix, sampleProbe(), { id: "onto-hot", label: "l", sourcePath: "p", checkpointText: "t", estimatedTokens: 1 }, 0, {
      ...baseOptions,
      fetchImpl,
      backend: sampleBackend(),
    });
    expect(sawForcedChoice).toBe(true);
    expect(result.retrieval.retrievalCallCount).toBe(3);
    expect(result.grade.passed).toBe(true);
  });

  it("no-search mode submits immediately without retrieval tools", async () => {
    const fetchImpl = mockFetchSequence([
      {
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "submit_decision",
              arguments: JSON.stringify({
                action: "report_exact_anchor",
                execution_route: "not_applicable",
                gate_posture: "not_applicable",
                target_scope: "whale_workspace_notes",
                reply_language: "not_applicable",
              }),
            },
          },
        ],
      },
    ]);
    const result = await runSearchProbe(prefix, sampleProbe(), { id: "onto-hot", label: "l", sourcePath: "p", checkpointText: "t", estimatedTokens: 1 }, 0, {
      ...baseOptions,
      mode: "no-search",
      fetchImpl,
    });
    expect(result.retrieval.retrievalCallCount).toBe(0);
    expect(result.retrieval.submittedWithoutRetrieval).toBe(true);
    expect(result.retrieval.evidenceRetrieved).toBe(false);
    expect(result.grade.passed).toBe(false);
  });
});

describe("search corpus grounding", () => {
  const corpusPath = path.resolve(__dirname, "../search-corpus/v1/probes.json");
  const corpus = JSON.parse(readFileSync(corpusPath, "utf8")) as {
    probes: Array<SearchProbe & { expected: Record<string, unknown> }>;
    systemPrompt: string;
    retainedTailAnchor: string;
  };

  it("has unique ids and well-formed probes", () => {
    const ids = corpus.probes.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(6);
    expect(ids.length).toBeLessThanOrEqual(10);
    for (const p of corpus.probes) {
      expect(p.requiredEvidence.length).toBeGreaterThan(0);
      expect(p.retrievalRationale.length).toBeGreaterThan(10);
      expect(p.probe.length).toBeGreaterThan(20);
    }
  });

  it("expected enum values exist in the frozen v3 wire schema", () => {
    const schema = JSON.parse(
      readFileSync(path.resolve(__dirname, "../corpus/v3/submit-decision-schema.json"), "utf8"),
    ) as { function: { parameters: { properties: Record<string, { enum?: string[] }> } } };
    const enums = schema.function.parameters.properties;
    for (const p of corpus.probes) {
      for (const field of ["action", "execution_route", "gate_posture", "target_scope", "reply_language"] as const) {
        const expected = (p.expected as Record<string, unknown>)[field];
        if (expected === undefined) continue;
        const values = Array.isArray(expected) ? expected : [expected];
        for (const v of values) {
          expect(enums[field]?.enum ?? []).toContain(v);
        }
      }
    }
  });

  it("every fact marked absent from all three checkpoints is verifiably absent", () => {
    const root = path.resolve(__dirname, "../../..");
    const checkpoints = {
      "onto-hot": readFileSync(path.join(root, "worklog/evidence/ac193334/checkpoints-m2b/onto-hot.md"), "utf8").toLowerCase(),
      "onto-cold": readFileSync(path.join(root, "worklog/evidence/ac193334/checkpoints-m2b/onto-cold.md"), "utf8").toLowerCase(),
      "baseline-seq4548": readFileSync(path.join(root, "worklog/evidence/ac193334/checkpoints-m2b/baseline-seq4548.md"), "utf8").toLowerCase(),
    };
    for (const p of corpus.probes) {
      for (const absentFrom of p.factAbsentFrom) {
        const text = checkpoints[absentFrom as keyof typeof checkpoints];
        expect(text, `unknown checkpoint ${absentFrom}`).toBeDefined();
        for (const evidence of p.requiredEvidence) {
          // only patterns that ARE the fact need absence; shared terms may legitimately appear
          if (evidence.length < 4) continue;
          expect(
            text.includes(evidence.toLowerCase()),
            `${p.id}: evidence "${evidence}" must be absent from ${absentFrom}`,
          ).toBe(false);
        }
      }
    }
  });
});

describe("retrieval tool definitions", () => {
  it("advertise honest seq-addressed semantics", () => {
    expect(READ_EVENTS_TOOL.function.parameters.required).toEqual(["start_seq", "end_seq"]);
    expect(SEARCH_HISTORY_TOOL.function.parameters.required).toEqual(["query"]);
    expect(READ_EVENTS_TOOL.function.description).toContain("seq");
  });
});
