import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildTurnOutline,
  formatTurnOutline,
  loadDshSessionFile,
  parseDshJsonl,
  projectSessionSpan,
  serializeStepCardForJev,
} from "../../src/projection/projector.js";
import { estimateTextTokens } from "../../src/projection/tokens.js";

import type { StepCard } from "../../src/types.js";

const AC193334_PATH = path.resolve(
  process.cwd(),
  "worklog/evidence/ac193334/session.v4.jsonl.zstd",
);

describe("projector", () => {
  it("projects synthetic PTC events and strips raw reasoning from classifier cards", () => {
    const jsonl = [
      JSON.stringify({
        type: "session",
        version: 4,
        id: "sess-1",
        createdAt: 1000,
        cwd: "/tmp/test",
        delegationDepth: 0,
      }),
      JSON.stringify({
        type: "system/message",
        seq: 1,
        time: 1001,
        surfaceOp: "append",
        data: { turn: 1, step: 1, message: { role: "system", content: [{ type: "text", text: "System prompt" }] } },
      }),
      JSON.stringify({
        type: "request/header",
        seq: 2,
        time: 1002,
        data: {
          header: {
            config: { provider: "magpie-anthropic", model: "zcode/GLM-5.4", reasoningEffort: "high" },
            tools: [{ name: "run_code", description: "Execute code" }],
          },
        },
      }),
      JSON.stringify({ type: "turn/start", seq: 3, time: 1003, data: { turn: 1 } }),
      JSON.stringify({ type: "step/start", seq: 4, time: 1004, data: { turn: 1, step: 1 } }),
      JSON.stringify({
        type: "user/message",
        seq: 5,
        time: 1005,
        surfaceOp: "append",
        data: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Never run uv run in task-17" }] },
      }),
      JSON.stringify({
        type: "assistant/message",
        seq: 6,
        time: 1006,
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "assistant",
            content: [
              { type: "reasoning", text: "SECRET_BLOATED_REASONING ".repeat(500) },
              { type: "text", text: "Understood, using venv python directly." },
              { type: "tool-call", callId: "call_1", name: "run_code", arguments: "{\"code\":\"await tools.bash(...)\"}" },
            ],
          },
        },
      }),
      JSON.stringify({
        type: "tool/call",
        seq: 7,
        time: 1007,
        data: { turn: 1, step: 1, callId: "call_1", name: "run_code", arguments: "{\"code\":\"await tools.bash(...)\"}" },
      }),
      JSON.stringify({
        type: "tool/ptc-dispatch",
        seq: 8,
        time: 1008,
        data: {
          rootCallId: "call_1",
          parentCallId: "call_1",
          subCallId: "call_1:ptc:1",
          name: "bash",
          arguments: { command: "pytest -q" },
          isError: false,
          content: [{ type: "text", text: "21 passed" }],
        },
      }),
      JSON.stringify({
        type: "tool/result",
        seq: 9,
        time: 1009,
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "tool",
            toolCallId: "call_1",
            content: [{ type: "text", text: "A".repeat(4000) }],
          },
        },
      }),
    ].join("\n");

    const parsed = parseDshJsonl(jsonl);
    const span = projectSessionSpan(parsed, { startSeq: 5, endSeq: 9 });

    expect(span.cards).toHaveLength(1);
    const card = span.cards[0]!;
    expect(card.cardId).toBe("T01-S01");
    expect(card.assistantText).toBe("Understood, using venv python directly.");
    expect(card.assistantText).not.toContain("SECRET_BLOATED_REASONING");
    expect(serializeStepCardForJev(card)).not.toContain("SECRET_BLOATED_REASONING");
    expect(card.ptcDispatches).toHaveLength(1);
    expect(card.ptcDispatches[0]!.name).toBe("bash");
    expect(card.toolOutputs[0]!.preview).toContain("truncated; see seq 9");
    expect(card.rawTokenCount).toBeGreaterThan(3000);
    expect(card.cardTokenEstimate).toBeLessThan(400);
    expect(span.latestRequestHeader?.config.reasoningEffort).toBe("high");
    expect(span.turnOutline).toHaveLength(1);
  });

  it.skipIf(!existsSync(AC193334_PATH))(
    "projects exact 357 step cards and 240 PTC dispatches on real ac193334 (seq 9..3209)",
    () => {
      const session = loadDshSessionFile(AC193334_PATH);
      const span = projectSessionSpan(session, { startSeq: 9, endSeq: 3209 });

      expect(span.cards).toHaveLength(357);
      expect(span.turnOutline).toHaveLength(14);

      const totalPtc = span.cards.reduce((sum, c) => sum + c.ptcDispatches.length, 0);
      expect(totalPtc).toBe(240);

      // Classifier cards must exclude 311k tokens of raw reasoning blocks.
      const totalClassifierTokens = span.cards.reduce((sum, c) => sum + c.cardTokenEstimate, 0);
      expect(totalClassifierTokens).toBeLessThan(120_000);
      expect(span.shadowedRouteTokenCount).toBeGreaterThan(600_000);

      // Cold-cache turn outline must fit cleanly in one cheap request.
      const outlineText = formatTurnOutline(buildTurnOutline(span.cards), 6_000);
      expect(estimateTextTokens(outlineText)).toBeLessThanOrEqual(6_050);

      // Wire-parity header captured accurately from session.
      expect(span.latestRequestHeader?.config.model).toBe("zcode/GLM-5.4");
      expect(span.latestRequestHeader?.config.reasoningEffort).toBe("high");
      expect(span.liveSurfacePrefix.some((n) => n.pruned)).toBe(false);

      // Turn 14 spans 107 steps with a mid-turn task switch and must emit multiple intra-turn segments.
      const turn14 = span.turnOutline.find((e) => e.turn === 14);
      expect(turn14?.segments?.length ?? 0).toBeGreaterThanOrEqual(4);
      expect(outlineText).toContain("Turn 14 [seg ");
    },
  );

  it("segments long or multi-topic turns into chronological intra-turn outline segments", () => {
    const makeCard = (
      step: number,
      seq: number,
      overrides: Partial<StepCard> = {},
    ): StepCard => ({
      cardId: `T05-S${String(step).padStart(2, "0")}`,
      turn: 5,
      step,
      time: 1_700_000_000_000 + step * 1000,
      seqRange: { start: seq, end: seq + 3 },
      seqs: [seq, seq + 1, seq + 2, seq + 3],
      userExcerpts: [],
      assistantText: "",
      toolCalls: [],
      ptcDispatches: [],
      toolOutputs: [],
      hasError: false,
      rawTokenCount: 200,
      cardTokenEstimate: 60,
      ...overrides,
    });

    const cards: StepCard[] = [
      makeCard(1, 100, {
        ptcDispatches: [
          {
            seq: 101,
            rootCallId: "r1",
            subCallId: "r1:1",
            name: "bash",
            argsPreview: "git worktree add /tmp/repo-task-101 task/fix-101",
            rawArguments: "description: Create worktree for #team:#101\ncommand: git worktree add /tmp/repo-task-101 task/fix-101",
            isError: false,
            outputPreview: "HEAD at abc1234",
            fullOutput: "HEAD at abc1234",
          },
        ],
      }),
      makeCard(2, 110, { assistantText: "Implementing fix in /tmp/repo-task-101." }),
      makeCard(3, 120, { assistantText: "Tests green for #team:#101." }),
      makeCard(4, 130, {
        userExcerpts: [
          {
            seq: 130,
            sourceKind: "agent-message",
            preview: "Reviewer message on #team:#101: approved.",
            fullText: "Reviewer message on #team:#101: approved.",
          },
        ],
      }),
      makeCard(5, 140, {
        ptcDispatches: [
          {
            seq: 141,
            rootCallId: "r5",
            subCallId: "r5:1",
            name: "bash",
            argsPreview: "git worktree add /tmp/repo-task-202 task/fix-202",
            rawArguments: "description: Start #team:#202 in separate worktree\ncommand: git worktree add /tmp/repo-task-202 task/fix-202",
            isError: false,
            outputPreview: "Ready /tmp/repo-task-202",
            fullOutput: "Ready /tmp/repo-task-202",
          },
          {
            seq: 142,
            rootCallId: "r5",
            subCallId: "r5:2",
            name: "subagent",
            argsPreview: "Investigate timeout regression for #team:#202",
            rawArguments: "description: Investigate timeout regression for #team:#202",
            isError: false,
            outputPreview: "started subagent worker-202",
            fullOutput: "started subagent worker-202",
          },
        ],
      }),
    ];

    const outline = buildTurnOutline(cards);
    expect(outline).toHaveLength(1);
    const entry = outline[0]!;
    expect(entry.segments).toBeDefined();
    expect(entry.segments!.length).toBeGreaterThanOrEqual(2);

    const lastSeg = entry.segments![entry.segments!.length - 1]!;
    expect(lastSeg.seqRange).toEqual({ start: 140, end: 143 });
    expect(lastSeg.topicAnchors).toContain("/tmp/repo-task-202");
    expect(lastSeg.topicAnchors).toContain("task/fix-202");
    expect(lastSeg.topicAnchors).toContain("subagent:worker-202");

    const rendered = formatTurnOutline(outline, 4_000);
    expect(rendered).toContain("Turn 5 [seg 1/");
    expect(rendered).toContain("subagent:worker-202");
    expect(rendered).toContain("/tmp/repo-task-202");
  });

  it("excludes compact-checkpoint and <compacted-summary> messages from StepCard userExcerpts while keeping the latest priorCheckpointText", () => {
    const jsonl = [
      JSON.stringify({
        type: "session",
        version: 4,
        id: "sess-ckpt-exclude",
        createdAt: 1000,
        cwd: "/app",
        delegationDepth: 0,
      }),
      JSON.stringify({
        type: "system/message",
        seq: 1,
        time: 1001,
        surfaceOp: "append",
        data: { turn: 1, step: 1, message: { role: "system", content: [{ type: "text", text: "System prompt" }] } },
      }),
      JSON.stringify({ type: "turn/start", seq: 2, time: 1002, data: { turn: 1 } }),
      JSON.stringify({
        type: "user/message",
        seq: 10,
        time: 1010,
        surfaceOp: "append",
        data: {
          role: "user",
          source: { kind: "compact-checkpoint" },
          content: [{ type: "text", text: "<compacted-summary>\nC1_OLDER_CHECKPOINT\n</compacted-summary>" }],
        },
      }),
      JSON.stringify({
        type: "user/message",
        seq: 20,
        time: 1020,
        surfaceOp: "append",
        data: {
          role: "user",
          source: { kind: "user" },
          content: [{ type: "text", text: "Preamble\n<compacted-summary>\nC2_LATEST_CHECKPOINT\n</compacted-summary>" }],
        },
      }),
      JSON.stringify({
        type: "user/message",
        seq: 25,
        time: 1025,
        surfaceOp: "append",
        data: {
          role: "user",
          source: { kind: "user" },
          content: [{ type: "text", text: "Compile /app/doom for mips1 without FPU." }],
        },
      }),
      JSON.stringify({ type: "step/start", seq: 26, time: 1026, data: { turn: 1, step: 1 } }),
      JSON.stringify({
        type: "assistant/message",
        seq: 27,
        time: 1027,
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 1,
          message: { role: "assistant", content: [{ type: "text", text: "Building doomgeneric_mips now." }] },
        },
      }),
    ].join("\n");

    const parsed = parseDshJsonl(jsonl);
    const span = projectSessionSpan(parsed, { startSeq: 10, endSeq: 27 });

    // Latest checkpoint wins (C2, not C1)
    expect(span.priorCheckpointText).toContain("C2_LATEST_CHECKPOINT");
    expect(span.priorCheckpointText).not.toContain("C1_OLDER_CHECKPOINT");
    // Checkpoint messages are still accounted for in shadowedSeqs and route token count
    expect(span.shadowedSeqs).toEqual([10, 20, 25, 27]);
    expect(span.shadowedRouteTokenCount).toBeGreaterThan(30);
    // Neither checkpoint text nor its seq may leak into StepCard userExcerpts or seqs
    expect(span.cards).toHaveLength(1);
    const card = span.cards[0]!;
    expect(card.userExcerpts.map((u) => u.seq)).toEqual([25]);
    expect(card.userExcerpts[0]!.fullText).toBe("Compile /app/doom for mips1 without FPU.");
    expect(card.seqs).not.toContain(10);
    expect(card.seqs).not.toContain(20);
    expect(serializeStepCardForJev(card)).not.toContain("<compacted-summary>");
    expect(serializeStepCardForJev(card)).not.toContain("C2_LATEST_CHECKPOINT");
  });

  it("projects zero StepCards from a checkpoint-only span while preserving priorCheckpointText and route tokens", () => {
    const jsonl = [
      JSON.stringify({
        type: "session",
        version: 4,
        id: "sess-ckpt-only",
        createdAt: 1000,
        cwd: "/app",
        delegationDepth: 0,
      }),
      JSON.stringify({
        type: "user/message",
        seq: 225,
        time: 2000,
        surfaceOp: "replace",
        data: {
          role: "user",
          source: { kind: "compact-checkpoint" },
          content: [{ type: "text", text: "<compacted-summary>\n## Episodes\n### ep-1 — Build MIPS (open; seq 1..100)\n</compacted-summary>" }],
        },
      }),
    ].join("\n");

    const parsed = parseDshJsonl(jsonl);
    const span = projectSessionSpan(parsed, { startSeq: 225, endSeq: 225, shadowedSeqs: [225] });

    expect(span.cards).toHaveLength(0);
    expect(span.shadowedSeqs).toEqual([225]);
    expect(span.shadowedRouteTokenCount).toBeGreaterThan(0);
    expect(span.priorCheckpointText).toContain("Build MIPS");
  });

  it("correlates non-surface tool/call and tool/ptc-dispatch events into StepCards under live shadowedSeqs", () => {
    const bigCSource = `${"/* header */\n".repeat(45)}const float eps = 0.001f;\n`;
    const jsonl = [
      JSON.stringify({
        type: "session",
        version: 4,
        id: "sess-live-toolcalls",
        createdAt: 1000,
        cwd: "/app",
        delegationDepth: 0,
      }),
      JSON.stringify({
        type: "turn/start",
        seq: 1,
        time: 1001,
        data: { turn: 1 },
      }),
      JSON.stringify({
        type: "user/message",
        seq: 2,
        time: 1002,
        surfaceOp: "append",
        data: {
          message: { role: "user", content: [{ type: "text", text: "Reconstruct /app/image.c" }] },
        },
      }),
      JSON.stringify({
        type: "step/start",
        seq: 3,
        time: 1003,
        data: { step: 1 },
      }),
      JSON.stringify({
        type: "assistant/message",
        seq: 4,
        time: 1004,
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Writing /app/image.c" },
              { type: "tool-call", id: "call_write_1", name: "write", arguments: JSON.stringify({ path: "/app/image.c", content: bigCSource }) },
            ],
          },
        },
      }),
      // Non-surface tool/call event (absent from surface shadowedSeqs)
      JSON.stringify({
        type: "tool/call",
        seq: 5,
        time: 1005,
        data: {
          turn: 1,
          step: 1,
          callId: "call_write_1",
          name: "write",
          arguments: JSON.stringify({ path: "/app/image.c", content: bigCSource }),
        },
      }),
      // Non-surface PTC dispatch correlated via rootCallId
      JSON.stringify({
        type: "tool/ptc-dispatch",
        seq: 6,
        time: 1006,
        data: {
          rootCallId: "call_write_1",
          subCallId: "call_write_1:1",
          name: "bash",
          arguments: { command: "gcc -O2 /app/image.c -lm" },
          isError: false,
          content: [{ type: "text", text: "compiled ok" }],
        },
      }),
      JSON.stringify({
        type: "tool/result",
        seq: 7,
        time: 1007,
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "tool",
            toolCallId: "call_write_1",
            content: [{ type: "text", text: "wrote /app/image.c" }],
          },
        },
      }),
      // Step 2: assistant/message with inline tool-call block and NO separate tool/call event
      JSON.stringify({
        type: "step/start",
        seq: 8,
        time: 1008,
        data: { step: 2 },
      }),
      JSON.stringify({
        type: "assistant/message",
        seq: 9,
        time: 1009,
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 2,
          message: {
            role: "assistant",
            content: [
              { type: "tool-call", id: "call_inline_2", name: "bash", arguments: '{"command":"cmp /app/image.ppm /tmp/out.ppm"}' },
            ],
          },
        },
      }),
      JSON.stringify({
        type: "tool/result",
        seq: 10,
        time: 1010,
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 2,
          message: {
            role: "tool",
            toolCallId: "call_inline_2",
            content: [{ type: "text", text: "identical" }],
          },
        },
      }),
      // Out-of-span step 3 whose tool/call must NOT leak into the span
      JSON.stringify({
        type: "step/start",
        seq: 11,
        time: 1011,
        data: { step: 3 },
      }),
      JSON.stringify({
        type: "assistant/message",
        seq: 12,
        time: 1012,
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 3,
          message: {
            role: "assistant",
            content: [
              { type: "tool-call", id: "call_outside_3", name: "bash", arguments: '{"command":"echo outside"}' },
            ],
          },
        },
      }),
      JSON.stringify({
        type: "tool/call",
        seq: 13,
        time: 1013,
        data: {
          turn: 1,
          step: 3,
          callId: "call_outside_3",
          name: "bash",
          arguments: '{"command":"echo outside"}',
        },
      }),
    ].join("\n");

    const parsed = parseDshJsonl(jsonl);
    // Live hook form: shadowedSeqs contains ONLY surface nodes [2, 4, 7, 9, 10] (no seq 5, 6, 13).
    const span = projectSessionSpan(parsed, {
      startSeq: 2,
      endSeq: 10,
      liveUpToSeq: 13,
      shadowedSeqs: [2, 4, 7, 9, 10],
    });

    expect(span.shadowedSeqs).toEqual([2, 4, 7, 9, 10]);
    expect(span.cards).toHaveLength(2);
    // Card 1 received correlated tool/call seq 5 (with full >400-char arguments) and PTC seq 6.
    expect(span.cards[0]!.toolCalls).toHaveLength(1);
    expect(span.cards[0]!.toolCalls[0]!.seq).toBe(5);
    expect(span.cards[0]!.toolCalls[0]!.rawArguments).toContain("0.001f");
    expect(span.cards[0]!.ptcDispatches).toHaveLength(1);
    expect(span.cards[0]!.ptcDispatches[0]!.seq).toBe(6);
    // Card 2 fell back cleanly to the inline tool-call block on assistant/message seq 9.
    expect(span.cards[1]!.toolCalls).toHaveLength(1);
    expect(span.cards[1]!.toolCalls[0]!.callId).toBe("call_inline_2");
    expect(span.cards[1]!.toolCalls[0]!.rawArguments).toContain("cmp /app/image.ppm");
    // Out-of-span tool/call seq 13 did not leak.
    expect(span.cards.flatMap((c) => c.toolCalls).some((tc) => tc.callId === "call_outside_3")).toBe(false);
  });
});
