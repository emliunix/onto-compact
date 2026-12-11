/**
 * WS-B2 instinct evidence-fidelity lint (goals/03 dead-end screen corrective).
 *
 * The fixtures abstract the measured INST-H2-06 / INST-H2-07 shapes: an anchor citing a
 * passive `subagent-settled` harness notice instead of the parse-error evidence, and causal
 * `why` clauses whose text appears nowhere in the session evidence. All content here is
 * session-generic — the shapes are quoted, never the session literals.
 */
import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";
import { describe, expect, it } from "vitest";

import {
  buildSpanEvidenceIndex,
  lintAndRepairInstinctEvidence,
} from "../../src/projection/scope-lint.js";
import { OntoCompactOrchestrator } from "../../src/pipeline/orchestrator.js";
import { serializeCheckpoint } from "../../src/memory/index.js";
import { estimateTextTokens } from "../../src/projection/tokens.js";
import type {
  InstinctRecord,
  LlmClient,
  LlmGenerateResponse,
  ProjectedSpan,
  StepCard,
} from "../../src/types.js";

function inst(over: Partial<InstinctRecord> & { id: string; trigger: string; reflex: string }): InstinctRecord {
  return {
    why: "observed",
    scope: "session",
    lastConfirmedTurn: 1,
    ...over,
  };
}

function card(
  idx: number,
  over: Partial<StepCard> & { seqRange: { start: number; end: number } },
): StepCard {
  return {
    cardId: `T${String(idx + 1).padStart(2, "0")}-S01`,
    turn: idx + 1,
    step: 1,
    time: 1_700_000_000_000 + idx * 1000,
    seqs: Array.from({ length: over.seqRange.end - over.seqRange.start + 1 }, (_, i) => over.seqRange.start + i),
    userExcerpts: [],
    assistantText: "",
    toolCalls: [],
    ptcDispatches: [],
    toolOutputs: [],
    hasError: false,
    rawTokenCount: 300,
    cardTokenEstimate: 0,
    ...over,
  };
}

function errorOutput(seq: number, text: string): StepCard["toolOutputs"][number] {
  return {
    seq,
    callId: `c_${seq}`,
    toolName: "run_code",
    isError: true,
    preview: text,
    fullText: text,
    tokenCount: estimateTextTokens(text),
  };
}

const PARSE_ERROR = "Error: code run failed (exception): Expected ',', got 'import'";

/** INST-H2-07 shape: the parse-error dead end and a settled-subagent notice. */
function runCodeCards(): StepCard[] {
  return [
    card(0, {
      seqRange: { start: 230, end: 239 },
      toolOutputs: [errorOutput(236, PARSE_ERROR)],
      assistantText:
        "A syntax error in my JS string: the nested quoting broke the string literal. " +
        "Let me write the script to a file first and run it with the shell instead.",
      hasError: true,
    }),
    card(1, {
      seqRange: { start: 280, end: 289 },
      userExcerpts: [
        {
          seq: 285,
          sourceKind: "subagent-settled",
          preview: "Background subagent plan-review finished.",
          fullText:
            "Background subagent plan-review-17 finished and will do no further work unless you send it more. It sent you a message.",
        },
      ],
      assistantText: "The reviewer settled; incorporating its corrections now.",
    }),
  ];
}

function seqToCardFactory(cards: StepCard[]): (seq: number) => StepCard | undefined {
  return (seq) => cards.find((c) => seq >= c.seqRange.start && seq <= c.seqRange.end);
}

describe("instinct evidence-fidelity lint — anchors", () => {
  it("re-anchors a notice-citing instinct onto the evidence of its own lesson (INST-H2-07 shape)", () => {
    const cards = runCodeCards();
    const rule = inst({
      id: "I-PARSE",
      trigger: "Composing run_code programs that embed Python or shell code",
      reflex: `write the script to a file first; a stray quote makes the whole program fail to parse ("Expected ',', got 'import'")`,
      why: "the nested quoting broke the string literal",
      anchorSeq: 285, // the subagent-settled notice — the measured mis-citation
    });
    const { instincts, result } = lintAndRepairInstinctEvidence(
      [rule],
      seqToCardFactory(cards),
      buildSpanEvidenceIndex(cards),
    );
    expect(result.anchorsRepaired).toEqual([{ id: "I-PARSE", fromSeq: 285, toSeq: 236 }]);
    const repaired = instincts[0]!;
    expect(repaired.anchorSeq).toBe(236);
    // The mis-cited notice is retained as secondary evidence, never erased from the audit.
    expect(repaired.evidenceSeqs).toContain(285);
    expect(result.residualNoticeAnchorIds).toEqual([]);
  });

  it("never fabricates a seq: a notice anchor with no evidence candidate is a residual, text untouched", () => {
    const cards = runCodeCards();
    const rule = inst({
      id: "I-UNRELATED",
      trigger: "Choosing a serialization format for the metrics export",
      reflex: "prefer newline-delimited records",
      why: "unrelated lesson",
      anchorSeq: 285,
    });
    const { instincts, result } = lintAndRepairInstinctEvidence(
      [rule],
      seqToCardFactory(cards),
      buildSpanEvidenceIndex(cards),
    );
    expect(result.residualNoticeAnchorIds).toEqual(["I-UNRELATED"]);
    expect(result.anchorsRepaired).toEqual([]);
    expect(instincts[0]!.anchorSeq).toBe(285);
  });

  it("counts anchors outside the span as diagnostic-only and leaves the line untouched", () => {
    const cards = runCodeCards();
    const rule = inst({
      id: "I-LEGACY",
      trigger: "Working in an older span",
      reflex: "keep the prior rule",
      why: "the justification is a pure paraphrase with zero overlap anywhere",
      anchorSeq: 9999,
    });
    const { instincts, result } = lintAndRepairInstinctEvidence(
      [rule],
      seqToCardFactory(cards),
      buildSpanEvidenceIndex(cards),
    );
    expect(result.anchorOutsideSpanIds).toEqual(["I-LEGACY"]);
    expect(instincts[0]!.anchorSeq).toBe(9999);
    // Unverifiable is not unsupported: prior-compaction lineage keeps its authored clause.
    expect(instincts[0]!.why).toContain("pure paraphrase");
    expect(result.whyDroppedIds).toEqual([]);
  });

  it("re-verifies refs against the re-anchored evidence and drops what only the wrong card carried", () => {
    const cards = runCodeCards();
    const rule = inst({
      id: "I-REFS",
      trigger: "Composing run_code programs that embed Python or shell code",
      reflex: `write the script to a file first; a stray quote makes the whole program fail to parse ("Expected ',', got 'import'")`,
      why: "the nested quoting broke the string literal",
      anchorSeq: 285,
      // The second ref stands ONLY in the notice card's assistant text — after the
      // re-anchor it still resolves inside the notice card (kept as evidence), so refs
      // surviving there do not count as wrong-card carry. Use a token no card carries.
      exactRefs: [PARSE_ERROR, "metrics-export-pipeline-v2"],
    });
    const { instincts, result } = lintAndRepairInstinctEvidence(
      [rule],
      seqToCardFactory(cards),
      buildSpanEvidenceIndex(cards),
    );
    expect(result.refsDroppedByReanchor).toBe(1);
    expect(instincts[0]!.exactRefs).toEqual([PARSE_ERROR]);
  });

  it("re-anchors on a snake_case mechanism token shared verbatim with the error (INST-H2-06 shape)", () => {
    // The H2-06 frozen shape: the core paraphrases the failure but the mechanism token
    // stands verbatim in both. The mis-cited seq is an unrelated passing test result.
    const editError =
      'Error: code run failed (exception): ToolCallError: old_string matched 2 times in "/tmp/worktree/tests/test_polling.py"';
    const cards = [
      card(0, {
        seqRange: { start: 430, end: 439 },
        toolOutputs: [errorOutput(436, editError)],
        hasError: true,
      }),
      card(1, {
        seqRange: { start: 500, end: 509 },
        toolOutputs: [
          {
            seq: 504,
            callId: "c_504",
            toolName: "run_code",
            isError: false,
            preview: "All checks passed!",
            fullText: "All checks passed! 1 file left unchanged",
            tokenCount: 10,
          },
        ],
      }),
    ];
    const rule = inst({
      id: "I-EDIT",
      trigger: "Editing with an old_string recalled from memory",
      reflex: "never retry the same edit blind when old_string is not found or matched more than once",
      why: "the multi-edit program aborts at the first failure",
      anchorSeq: 504,
    });
    const { instincts, result } = lintAndRepairInstinctEvidence(
      [rule],
      seqToCardFactory(cards),
      buildSpanEvidenceIndex(cards),
    );
    expect(result.anchorsRepaired).toEqual([{ id: "I-EDIT", fromSeq: 504, toSeq: 436 }]);
    expect(instincts[0]!.anchorSeq).toBe(436);
  });

  it("shallow worktree paths never spend as literals (the H2-21 no-candidate shape)", () => {
    const cards = [
      card(0, {
        seqRange: { start: 430, end: 439 },
        assistantText: "Working in /tmp/task-wt with the venv active.",
      }),
      card(1, {
        seqRange: { start: 500, end: 509 },
        userExcerpts: [
          {
            seq: 505,
            sourceKind: "subagent-settled",
            preview: "Background subagent review finished.",
            fullText: "Background subagent review finished and will do no further work.",
          },
        ],
      }),
    ];
    const rule = inst({
      id: "I-UV",
      trigger: "Running tests in /tmp/task-wt",
      reflex: "invoke the venv python directly; never sync the lockfile there",
      why: "the sync would downgrade the live version",
      anchorSeq: 505,
    });
    const { instincts, result } = lintAndRepairInstinctEvidence(
      [rule],
      seqToCardFactory(cards),
      buildSpanEvidenceIndex(cards),
    );
    // `/tmp/task-wt` is a place, not a mechanism: no re-anchor, the notice stays residual.
    expect(result.anchorsRepaired).toEqual([]);
    expect(result.residualNoticeAnchorIds).toEqual(["I-UV"]);
    expect(instincts[0]!.anchorSeq).toBe(505);
  });
});

describe("instinct evidence-fidelity lint — causal clauses", () => {
  it("keeps a why-clause with extraction support in the instinct's own evidence", () => {
    const cards = runCodeCards();
    const rule = inst({
      id: "I-SUPPORTED",
      trigger: "Composing run_code programs that embed shell code",
      reflex: "write the script to a file first",
      why: "the nested quoting broke the string literal",
      anchorSeq: 236,
    });
    const { instincts, result } = lintAndRepairInstinctEvidence(
      [rule],
      seqToCardFactory(cards),
      buildSpanEvidenceIndex(cards),
    );
    expect(result.whyDroppedIds).toEqual([]);
    expect(result.whyExtractedIds).toEqual([]);
    expect(instincts[0]!.why).toBe("the nested quoting broke the string literal");
  });

  it("drops a causal clause that appears nowhere in the evidence (INST-H2-09 shape)", () => {
    const cards = runCodeCards();
    const rule = inst({
      id: "I-INVENTED",
      trigger: "Composing run_code programs that embed shell code",
      reflex: "write the script to a file first",
      why: "sorting by modification time picked the wrong artifact twice in a row",
      anchorSeq: 236,
    });
    const { instincts, result } = lintAndRepairInstinctEvidence(
      [rule],
      seqToCardFactory(cards),
      buildSpanEvidenceIndex(cards),
    );
    expect(result.whyDroppedIds).toEqual(["I-INVENTED"]);
    expect(instincts[0]!.why).toBe("");
  });

  it("replaces an unsupported clause with a verbatim evidence extraction where one exists", () => {
    const cards = [
      card(0, {
        seqRange: { start: 230, end: 239 },
        assistantText:
          "Retrying failed. The committed lockfile predates the worktree submodule pin, so every sync attempt fails. " +
          "I will invoke the venv binaries directly from now on.",
        toolOutputs: [errorOutput(236, "lockfile needs to be updated")],
        hasError: true,
      }),
    ];
    const rule = inst({
      id: "I-EXTRACT",
      trigger: "Running test tools inside the task worktree",
      reflex: "invoke the venv binaries directly; never sync there",
      // Diluted paraphrase: the mechanism tokens overlap the evidence sentence but the
      // authored clause as a whole does not carry enough support to stand as written.
      why: "the sync attempts kept failing mysteriously because the lockfile lagged the submodule pin over repeated retries",
      anchorSeq: 236,
    });
    const { instincts, result } = lintAndRepairInstinctEvidence(
      [rule],
      seqToCardFactory(cards),
      buildSpanEvidenceIndex(cards),
    );
    expect(result.whyExtractedIds).toEqual(["I-EXTRACT"]);
    expect(instincts[0]!.why).toContain("lockfile predates the worktree submodule pin");
    expect(instincts[0]!.why).not.toContain("mysterious ways");
  });

  it("the placeholder default is not a justification and always drops", () => {
    const cards = runCodeCards();
    const rule = inst({
      id: "I-PLACEHOLDER",
      trigger: "Composing run_code programs that embed shell code",
      reflex: "write the script to a file first",
      why: "Observed in session evidence.",
      anchorSeq: 236,
    });
    const { instincts, result } = lintAndRepairInstinctEvidence(
      [rule],
      seqToCardFactory(cards),
      buildSpanEvidenceIndex(cards),
    );
    expect(result.whyDroppedIds).toContain("I-PLACEHOLDER");
    expect(instincts[0]!.why).toBe("");
  });

  it("a dropped why-clause leaves no empty (Why:) in the rendered line and round-trips", () => {
    const rule = inst({
      id: "I-BARE",
      trigger: "Composing run_code programs that embed shell code",
      reflex: "write the script to a file first",
      why: "",
      anchorSeq: 236,
    });
    const out = serializeCheckpoint(
      { schemaVersion: 2, episodes: [], instincts: [rule], pinnedConstraints: [] },
      6_000,
    );
    const line = out.renderedText.split("\n").find((l) => l.startsWith("- I-BARE "))!;
    expect(line).toBeDefined();
    expect(line).not.toContain("(Why:");
    expect(out.manifest.instincts[0]!.why).toBe("");
  });
});

// ---------------------------------------------------------------------------
// End-to-end through the Cold pipeline
// ---------------------------------------------------------------------------

function makeJudge(): JudgeBackend {
  return {
    id: "mock-jev",
    capabilities: { calibrated: true, probability: true, confidence: true, independentQuestions: true, batch: true, structuredCriteria: true, maxQuestions: 128, maxOptions: 255, maxLevels: 10, stateTokenBudget: 32_000 },
    async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
      const answers = req.questions.map((q) => {
        if (q.id.startsWith("sup__")) return { id: q.id, kind: "choose" as const, value: "still_valid", confidence: 0.9, basis: "calibrated" as const };
        if (q.kind === "rate") return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const };
        if (q.kind === "choose") return { id: q.id, kind: "choose" as const, value: q.options?.[0]?.id ?? "ep-1", confidence: 0.9, basis: "calibrated" as const };
        return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.9, basis: "calibrated" as const };
      });
      return { answers };
    },
  };
}

const ONTOLOGY = {
  episodes: [{ id: "ep-work", title: "Program repair work", inclusionCriteria: "run_code repair work", status: "open" }],
  priorEpisodeUpdates: [],
  instinctGuidance: "Capture runtime traps.",
};

function buildSpan(cards: StepCard[]): ProjectedSpan {
  return {
    sessionId: "sess-evidence-lint",
    delegationDepth: 0,
    span: { start: cards[0]!.seqRange.start, end: cards[cards.length - 1]!.seqRange.end },
    cards,
    turnOutline: cards.map((c) => ({
      turn: c.turn,
      startTime: c.time,
      endTime: c.time,
      seqRange: c.seqRange,
      stepCount: 1,
      userExcerpt: "(continuation)",
      toolNames: c.toolCalls.map((t) => t.name),
      ptcToolNames: [],
      errorCount: c.hasError ? 1 : 0,
      assistantClosing: c.assistantText.slice(0, 80),
    })),
    shadowedRouteTokenCount: 40_000,
    shadowedSeqs: cards.flatMap((c) => c.seqs),
    latestRequestHeader: { config: { provider: "p", model: "m", reasoningEffort: "high" } },
    liveSurfacePrefix: [
      { seq: 8, type: "system/message", message: { role: "system", content: [{ type: "text", text: "SYS" }] }, tokenCount: 10 },
    ],
    lastActivityTime: 1_700_000_000_000,
  };
}

function coldHarness(instinctBatch: Array<Record<string, unknown>>) {
  const coldLlm: LlmClient = {
    async generate(req): Promise<LlmGenerateResponse> {
      if (req.purpose === "pass0-cold") return { text: JSON.stringify({ ...ONTOLOGY }) };
      if (req.purpose === "pass2-episode") {
        return { text: JSON.stringify({ status: "open", summary: "Program repair established.", anchors: [], activeNextSteps: [] }) };
      }
      if (req.purpose === "pass2-consolidate") return { text: JSON.stringify({ groups: [] }) };
      if (req.purpose === "pass2-recover") return { text: JSON.stringify({ instincts: [] }) };
      if (req.purpose === "pass2-instinct") return { text: JSON.stringify({ instincts: instinctBatch }) };
      return { text: "{}" };
    },
  };
  const primaryLlm: LlmClient = {
    async generate(): Promise<LlmGenerateResponse> {
      throw new Error("cold mode must never call the primary model");
    },
  };
  return { coldLlm, primaryLlm };
}

describe("evidence lint end-to-end through the Cold pipeline", () => {
  it("a notice-cited anchor is re-anchored before serialization and the receipt carries the repair", async () => {
    const span = buildSpan(runCodeCards());
    const stub = coldHarness([
      {
        id: "INST-01",
        scope: "session",
        trigger: "Composing run_code programs that embed Python or shell code",
        reflex: `write the script to a file first; a stray quote makes the whole program fail to parse ("Expected ',', got 'import'")`,
        why: "the nested quoting broke the string literal",
        anchorSeq: 285,
      },
    ]);
    const orch = new OntoCompactOrchestrator({ judgeBackend: makeJudge(), primaryLlm: stub.primaryLlm, coldLlm: stub.coldLlm });
    const res = await orch.compact(span, { cacheState: "cold" });
    const rule = res.checkpoint.manifest.instincts.find((i) => i.reflex.includes("fail to parse"))!;
    expect(rule).toBeDefined();
    expect(rule.anchorSeq).toBe(236);
    const lint = res.instinctMergeStats.evidenceLint!;
    expect(lint.anchorsRepaired).toBe(1);
    expect(res.diagnosticReceipt.instinctLifecycle?.evidenceLint?.anchorsRepaired).toBe(1);
    // The rendered line cites the evidence seq, not the notice.
    const line = res.checkpoint.renderedText.split("\n").find((l) => l.includes("fail to parse"))!;
    expect(line).toContain("seq 236");
    expect(line).not.toContain("seq 285");
  });

  it("an invented causal clause is dropped before serialization and counted in the receipt", async () => {
    const span = buildSpan(runCodeCards());
    const stub = coldHarness([
      {
        id: "INST-01",
        scope: "session",
        trigger: "Composing run_code programs that embed shell code",
        reflex: "write the script to a file first",
        why: "sorting by modification time picked the wrong artifact twice in a row",
        anchorSeq: 236,
      },
    ]);
    const orch = new OntoCompactOrchestrator({ judgeBackend: makeJudge(), primaryLlm: stub.primaryLlm, coldLlm: stub.coldLlm });
    const res = await orch.compact(span, { cacheState: "cold" });
    const rule = res.checkpoint.manifest.instincts.find((i) => i.reflex.includes("write the script"))!;
    expect(rule.why).toBe("");
    const line = res.checkpoint.renderedText.split("\n").find((l) => l.includes("write the script"))!;
    expect(line).not.toContain("(Why:");
    expect(res.diagnosticReceipt.instinctLifecycle?.evidenceLint?.whyDropped).toBe(1);
  });
});
