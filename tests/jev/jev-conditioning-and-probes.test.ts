/**
 * Design 16 Stream 1 verification:
 * - P0-4: Inverted `shadowedSeqs` (`start > end`) manifest binding & route-token preservation
 * - P1-1: Wider `OUT` preview (600 chars), `extractHiddenTechnicalFactHint`, Stage 1A tech protection
 * - Rule J1: Deterministic chronological `seq` pin ordering (no cross-window raw probability sort)
 * - Rule J2: Witness-in-state sufficiency for `evaluateInstinctConsolidation`, confidence >= 0.70
 *   gate + `stateChangeCards` for `evaluateInstinctSupersession`, and multi-batch chunking with
 *   `contentCap >= 600` for `verifyEpisodeClosures`.
 */
import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";
import { describe, expect, it } from "vitest";

import { JevScanner, hasSubstantiveTechnicalPayload } from "../../src/jev/index.js";
import { OntoCompactOrchestrator } from "../../src/pipeline/orchestrator.js";
import { serializeCheckpoint } from "../../src/memory/index.js";
import {
  extractHiddenTechnicalFactHint,
  parseDshJsonl,
  projectSessionSpan,
  serializeStepCardForJev,
} from "../../src/projection/projector.js";
import { estimateTextTokens } from "../../src/projection/tokens.js";
import type {
  CheckpointManifest,
  EpisodeRecord,
  InstinctRecord,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  Pass0Ontology,
  ProjectedSpan,
  StepCard,
} from "../../src/types.js";
import { MANIFEST_JOURNAL_RECORD_TYPE } from "../../src/types.js";

const CAPS = {
  calibrated: true,
  probability: true,
  confidence: true,
  independentQuestions: true,
  batch: true,
  structuredCriteria: true,
  maxQuestions: 128,
  maxOptions: 255,
  maxLevels: 10,
  stateTokenBudget: 32_000,
} as const;

const ONTOLOGY: Pass0Ontology = {
  episodes: [
    { id: "ep-decode", title: "Binary Decode", inclusionCriteria: "Decode constants and structs", status: "open" },
    { id: "ep-build", title: "Build & Verify", inclusionCriteria: "Compile and run tests", status: "open" },
  ],
  priorEpisodeUpdates: [],
  instinctGuidance: "Preserve verified constraints and traps.",
  cacheState: "cold",
};

function makeCard(index: number, overrides: Partial<StepCard> = {}): StepCard {
  const turn = Math.floor(index / 10) + 1;
  const step = (index % 10) + 1;
  const cardId = `T${String(turn).padStart(2, "0")}-S${String(step).padStart(2, "0")}`;
  const seq = 10 + index * 10;
  return {
    cardId,
    turn,
    step,
    time: 1_700_000_000_000 + index * 1000,
    seqRange: { start: seq, end: seq + 3 },
    seqs: [seq, seq + 1, seq + 2, seq + 3],
    userExcerpts: [],
    assistantText: `Step ${index} progress.`,
    toolCalls: [],
    ptcDispatches: [],
    toolOutputs: [],
    hasError: false,
    rawTokenCount: 200,
    cardTokenEstimate: 80,
    ...overrides,
  };
}

function makeInstinct(overrides: Partial<InstinctRecord> & { id: string }): InstinctRecord {
  return {
    trigger: "Running build in /app/work",
    reflex: "Pass -O2 to cc in /app/work",
    why: "verified in /app/work",
    scope: "repo/env",
    anchorSeq: 20,
    lastConfirmedTurn: 2,
    ...overrides,
  };
}

describe("design/16 P0-4 — inverted shadowedSeqs manifest skew & seq preservation", () => {
  it("binds priorCheckpointManifest to seq 499 (<= liveUpToSeq 550) and preserves seq 497 when startSeq > endSeq", () => {
    const staleManifest = {
      schemaVersion: 2,
      manifest: {
        schemaVersion: 2,
        compactionId: "cmp-0",
        episodes: [{ id: "ep-stale-c0", status: "open", lastUpdatedTurn: 1 }],
        instincts: [],
        pinnedConstraints: [],
      },
    };
    const freshManifest = {
      schemaVersion: 2,
      manifest: {
        schemaVersion: 2,
        compactionId: "cmp-1",
        episodes: [{ id: "ep-fresh-c1", status: "open", lastUpdatedTurn: 5 }],
        instincts: [],
        pinnedConstraints: [],
      },
    };
    const futureManifest = {
      schemaVersion: 2,
      manifest: {
        schemaVersion: 2,
        compactionId: "cmp-2",
        episodes: [{ id: "ep-future-c2", status: "open", lastUpdatedTurn: 9 }],
        instincts: [],
        pinnedConstraints: [],
      },
    };

    const jsonl = [
      JSON.stringify({ type: "session", version: 4, id: "sess-p04", createdAt: 1000, cwd: "/app", delegationDepth: 0 }),
      JSON.stringify({
        type: "system/message",
        seq: 1,
        time: 1001,
        surfaceOp: "append",
        data: { message: { role: "system", content: [{ type: "text", text: "System prompt" }] } },
      }),
      // Earlier C0 compaction and stale manifest at seq 419 (<= 484)
      JSON.stringify({ type: "turn/start", seq: 339, time: 1339, data: { turn: 3 } }),
      JSON.stringify({
        type: "user/message",
        seq: 340,
        time: 1340,
        surfaceOp: "append",
        data: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Continue decoding /app/bin" }] },
      }),
      JSON.stringify({ type: "step/start", seq: 349, time: 1349, data: { turn: 3, step: 1 } }),
      JSON.stringify({
        type: "assistant/message",
        seq: 350,
        time: 1350,
        surfaceOp: "append",
        data: { turn: 3, step: 1, message: { role: "assistant", content: [{ type: "text", text: "Inspecting .rodata table." }] } },
      }),
      JSON.stringify({
        type: "compaction/summary",
        seq: 418,
        time: 1418,
        data: { compactionId: "cmp-0", summary: [{ type: "text", text: "<compacted-summary>\nC0_STALE\n</compacted-summary>" }] },
      }),
      JSON.stringify({
        type: MANIFEST_JOURNAL_RECORD_TYPE,
        seq: 419,
        time: 1419,
        data: staleManifest,
      }),
      JSON.stringify({ type: "step/start", seq: 479, time: 1479, data: { turn: 3, step: 2 } }),
      JSON.stringify({
        type: "assistant/message",
        seq: 480,
        time: 1480,
        surfaceOp: "append",
        data: { turn: 3, step: 2, message: { role: "assistant", content: [{ type: "text", text: "Found offset 0x400." }] } },
      }),
      JSON.stringify({
        type: "tool/result",
        seq: 484,
        time: 1484,
        surfaceOp: "append",
        data: { turn: 3, step: 2, message: { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "0x400: 1.25" }] } },
      }),
      // C1 compaction replacement lands newer seq 497 at position 1 (before 340..484), followed by summary 498 & manifest 499
      JSON.stringify({
        type: "user/message",
        seq: 497,
        time: 1497,
        surfaceOp: { op: "replace", startSeq: 2, endSeq: 338 },
        data: {
          role: "user",
          source: { kind: "compact-checkpoint" },
          content: [{ type: "text", text: `<compacted-summary>\nC1_FRESH_CHECKPOINT ${"details ".repeat(40)}\n</compacted-summary>` }],
        },
      }),
      JSON.stringify({
        type: "compaction/summary",
        seq: 498,
        time: 1498,
        data: { compactionId: "cmp-1", summary: [{ type: "text", text: "<compacted-summary>\nC1_FRESH_CHECKPOINT\n</compacted-summary>" }] },
      }),
      JSON.stringify({
        type: MANIFEST_JOURNAL_RECORD_TYPE,
        seq: 499,
        time: 1499,
        data: freshManifest,
      }),
      // Live tail after C1 (up to liveUpToSeq = 550)
      JSON.stringify({
        type: "assistant/message",
        seq: 550,
        time: 1550,
        surfaceOp: "append",
        data: { turn: 4, step: 1, message: { role: "assistant", content: [{ type: "text", text: "Tail message" }] } },
      }),
      // Future event BEYOND liveUpToSeq = 550 (must NEVER be scanned)
      JSON.stringify({
        type: MANIFEST_JOURNAL_RECORD_TYPE,
        seq: 600,
        time: 1600,
        data: futureManifest,
      }),
    ].join("\n");

    const parsed = parseDshJsonl(jsonl);
    const invertedShadowed = [497, 340, 350, 480, 484];
    const span = projectSessionSpan(parsed, {
      shadowedSeqs: invertedShadowed,
      startSeq: 497,
      endSeq: 484,
      liveUpToSeq: 550,
    });

    // Must bind to fresh seq 499 manifest (NOT stale 419, NOT future 600)
    expect(span.priorCheckpointManifest).toEqual(freshManifest);
    expect(span.priorCheckpointSeq).toBe(497);
    expect(span.priorCheckpointCompactionId).toBe("cmp-1");
    expect(span.priorCheckpointText).toContain("C1_FRESH_CHECKPOINT");

    // Must NOT drop seq 497 or corrupt shadowedRouteTokenCount
    expect(span.shadowedSeqs).toEqual(invertedShadowed);
    const without497 = projectSessionSpan(parsed, {
      shadowedSeqs: [340, 350, 480, 484],
      startSeq: 340,
      endSeq: 484,
      liveUpToSeq: 550,
    });
    expect(span.shadowedRouteTokenCount).toBeGreaterThan(without497.shadowedRouteTokenCount + 20);

    // Span range normalized (never inverted start > end)
    expect(span.span.start).toBeLessThanOrEqual(span.span.end);
    expect(span.span).toEqual({ start: 340, end: 497 });

    // Checkpoint seq 497 never leaks into StepCards
    expect(span.cards).toHaveLength(2);
    for (const c of span.cards) {
      expect(c.seqs).not.toContain(497);
      expect(c.userExcerpts.some((u) => u.seq === 497)).toBe(false);
    }
  });
});

describe("design/16 P1-1 — wider OUT preview, technical-fact hints, and Stage 1A tech protection", () => {
  it("widens OUT preview to 600 chars and emits [facts: ...] for hidden constants/rodata lines", () => {
    const mediumOutput = `${"header ".repeat(50)}MID_MARKER_450_CHARS_IN`;
    expect(mediumOutput.length).toBeGreaterThan(260);
    expect(mediumOutput.length).toBeLessThan(600);

    const mediumCard = makeCard(0, {
      toolOutputs: [
        {
          seq: 12,
          callId: "c0",
          toolName: "bash",
          isError: false,
          preview: mediumOutput,
          fullText: mediumOutput,
          tokenCount: 100,
        },
      ],
    });
    const serializedMedium = serializeStepCardForJev(mediumCard);
    expect(serializedMedium).toContain("MID_MARKER_450_CHARS_IN");
    // No hidden text -> no [facts: ...] appended
    expect(serializedMedium).not.toContain("[facts:");

    const fullDisasm = [
      "Section dump start:",
      "padding line ".repeat(35),
      ".rodata offset 0x00401200: gamma = 2.20, fov = 45.0, stride = 64",
      "struct PixelLayout { uint32_t magic = 0xdeadbeef; double scale = 0.374; };",
      "padding tail ".repeat(35),
    ].join("\n");
    const shortPreview = "Section dump start:\n... [truncated] ...";
    const factHint = extractHiddenTechnicalFactHint(fullDisasm, shortPreview);
    expect(factHint).toBeDefined();
    expect(factHint!).toContain("0x00401200");
    expect(factHint!).toContain("2.20");
    expect(factHint!.length).toBeLessThanOrEqual(245);

    const longCard = makeCard(1, {
      toolOutputs: [
        {
          seq: 22,
          callId: "c1",
          toolName: "bash",
          isError: false,
          preview: shortPreview,
          fullText: fullDisasm,
          tokenCount: 400,
        },
      ],
    });
    const serializedLong = serializeStepCardForJev(longCard);
    expect(serializedLong).toContain("[facts:");
    expect(serializedLong).toContain("0x00401200");

    // Plain prose with no technical indicators emits no [facts:]
    expect(extractHiddenTechnicalFactHint("plain text\n".repeat(40), "plain text")).toBeUndefined();
  });

  it("protects Stage 1A low/noise cards carrying substantive technical payloads when technicalAnchor is enabled", async () => {
    const techReadCard = makeCard(0, {
      assistantText: "Read binary .rodata section.",
      toolOutputs: [
        {
          seq: 12,
          callId: "c0",
          toolName: "bash",
          isError: false,
          preview: "objdump -s -j .rodata bin",
          fullText:
            "Contents of section .rodata:\n 402000 0x3f800000 0x40200000 0x41200000\n gamma = 2.20, scale = 0.374, bias = 1.50",
          tokenCount: 60,
        },
      ],
    });
    const plainReadCard = makeCard(1, {
      assistantText: "Listed directory.",
      toolOutputs: [
        {
          seq: 22,
          callId: "c1",
          toolName: "bash",
          isError: false,
          preview: "README.md\nsrc/",
          fullText: "README.md\nsrc/",
          tokenCount: 8,
        },
      ],
    });
    const bannerCard = makeCard(2, {
      assistantText: "",
      userExcerpts: [
        {
          seq: 30,
          sourceKind: "user",
          preview: "[Inbox notice: Inbox update: 1 message pending]",
          fullText: "[Inbox notice:\nInbox update: 1 message pending your read across all conversations\n]",
        },
      ],
    });

    expect(hasSubstantiveTechnicalPayload(techReadCard)).toBe(true);
    expect(hasSubstantiveTechnicalPayload(plainReadCard)).toBe(false);
    expect(hasSubstantiveTechnicalPayload(bannerCard)).toBe(false);

    const lowScoringBackend: JudgeBackend = {
      id: "low-s1a-jev",
      capabilities: CAPS,
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        return {
          answers: req.questions.map((q) => {
            if (q.kind === "rate") {
              return { id: q.id, kind: "rate" as const, value: "low", distribution: [0.1, 0.8, 0.1, 0, 0], basis: "calibrated" as const };
            }
            if (q.kind === "choose") {
              return { id: q.id, kind: "choose" as const, value: "ep-decode", confidence: 0.9, basis: "calibrated" as const };
            }
            if (q.id.startsWith("s1b_tech__")) {
              return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.93, basis: "calibrated" as const };
            }
            return { id: q.id, kind: "verify" as const, value: "no", probability: 0.1, basis: "calibrated" as const };
          }),
        };
      },
    };

    // Flag off: all three low-scored cards drop, no stage1ATechOverrides field on stats
    const scannerOff = new JevScanner({ judgeBackend: lowScoringBackend });
    const scanOff = await scannerOff.scanCards([techReadCard, plainReadCard, bannerCard], ONTOLOGY);
    expect(scanOff.keptCardIds).toEqual([]);
    expect(scanOff.stats.stage1ATechOverrides).toBeUndefined();

    // Flag on: techReadCard is protected from Stage 1A drop and reaches Stage 1B
    const scannerOn = new JevScanner({
      judgeBackend: lowScoringBackend,
      jevProbes: { technicalAnchor: true },
    });
    const scanOn = await scannerOn.scanCards([techReadCard, plainReadCard, bannerCard], ONTOLOGY);
    expect(scanOn.keptCardIds).toEqual([techReadCard.cardId]);
    expect(scanOn.droppedCardIds).toEqual([plainReadCard.cardId, bannerCard.cardId]);
    expect(scanOn.stage1A.get(techReadCard.cardId)?.survivedStage1A).toBe(true);
    expect(scanOn.stage1B.get(techReadCard.cardId)?.technicalAnchorProb).toBeGreaterThanOrEqual(0.9);
    expect(scanOn.stats.stage1ATechOverrides).toBe(1);
  });
});

describe("design/16 Rule J1 — no cross-window raw probability pin ranking", () => {
  it("preserves chronological seq order in pinnedConstraints even when a later card has higher raw probability", async () => {
    const earlierCard = makeCard(0, {
      seqRange: { start: 20, end: 23 },
      seqs: [20, 21, 22, 23],
      userExcerpts: [
        {
          seq: 20,
          sourceKind: "user",
          preview: "Never run rm -rf on /app/build artifacts without approval.",
          fullText: "Never run rm -rf on /app/build artifacts without approval.",
        },
      ],
    });
    const laterCard = makeCard(1, {
      seqRange: { start: 200, end: 203 },
      seqs: [200, 201, 202, 203],
      userExcerpts: [
        {
          seq: 200,
          sourceKind: "user",
          preview: "Always compile /app/mips with -msoft-float and -mips1.",
          fullText: "Always compile /app/mips with -msoft-float and -mips1.",
        },
      ],
    });

    const backend: JudgeBackend = {
      id: "rule-j1-jev",
      capabilities: CAPS,
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        return {
          answers: req.questions.map((q) => {
            if (q.kind === "rate") {
              return { id: q.id, kind: "rate" as const, value: "critical", basis: "calibrated" as const };
            }
            if (q.kind === "choose") {
              return { id: q.id, kind: "choose" as const, value: "ep-build", confidence: 0.9, basis: "calibrated" as const };
            }
            // Give laterCard a MUCH higher raw probability (0.99) than earlierCard (0.86)
            const prob = q.id.includes(laterCard.cardId) ? 0.99 : 0.86;
            return { id: q.id, kind: "verify" as const, value: "yes", probability: prob, basis: "calibrated" as const };
          }),
        };
      },
    };

    const scanner = new JevScanner({ judgeBackend: backend });
    const scan = await scanner.scanCards([laterCard, earlierCard], ONTOLOGY);
    expect(scan.pinnedConstraints.map((p) => p.seq)).toEqual([20, 200]);
    expect(scan.pinnedConstraints[0]!.probability).toBeCloseTo(0.86, 2);
    expect(scan.pinnedConstraints[1]!.probability).toBeCloseTo(0.99, 2);
  });
});

describe("design/16 Rule J2 — witness-in-state sufficiency across JEV probes", () => {
  it("never issues witness-free learn__ questions in evaluateInstinctConsolidation, attaches evidence when supplied, and keeps 3-arg compatibility", async () => {
    const instA = makeInstinct({
      id: "INST-A",
      trigger: "Building /app/src/render.c",
      reflex: "Link with -lm for render.c in /app/src",
      appliesWhile: "render.c uses powf",
      recheckWhen: "powf removed",
    });
    const instB = makeInstinct({
      id: "INST-B",
      trigger: "Building /app/src/render.c",
      reflex: "Always link -lm when compiling render.c in /app/src",
    });
    const platitude = makeInstinct({
      id: "INST-PLAT",
      trigger: "Writing code",
      reflex: "Keep code clean",
      scope: "session",
    });

    const recorded: JudgeBackendRequest[] = [];
    const backend: JudgeBackend = {
      id: "rule-j2-cons",
      capabilities: CAPS,
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        recorded.push(req);
        return {
          answers: req.questions.map((q) => {
            if (q.id === "learn__INST-PLAT") {
              return { id: q.id, kind: "verify" as const, value: "no", probability: 0.1, basis: "calibrated" as const };
            }
            if (q.id.startsWith("same__")) {
              return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.9, basis: "calibrated" as const };
            }
            return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.9, basis: "calibrated" as const };
          }),
        };
      },
    };

    const scanner = new JevScanner({ judgeBackend: backend, jevProbes: { instinctConsolidation: true } });

    // 1. Without evidenceById (3-arg legacy call with AbortSignal): ZERO learn__ questions; same__ & prem__ still run; all kept
    const controller = new AbortController();
    const unwitnessed = await scanner.evaluateInstinctConsolidation(
      [instA, instB, platitude],
      new Set(),
      controller.signal,
    );
    expect("unavailable" in unwitnessed).toBe(false);
    if ("unavailable" in unwitnessed) return;
    const req1 = recorded[0]!;
    expect(req1.questions.some((q) => q.id.startsWith("learn__"))).toBe(false);
    expect(req1.questions.some((q) => q.id.startsWith("same__"))).toBe(true);
    expect(req1.questions.some((q) => q.id.startsWith("prem__"))).toBe(true);
    expect(unwitnessed.kept.map((i) => i.id)).toEqual(["INST-A", "INST-B", "INST-PLAT"]);

    // 2. With evidenceById for INST-A and INST-PLAT only: learn__ runs ONLY for witnessed items and attaches evidence in state
    recorded.length = 0;
    const evidence = new Map<string, string>([
      ["INST-A", "gcc render.c failed with undefined reference to powf; adding -lm fixed link."],
      ["INST-PLAT", "Routine ls output with no rule."],
    ]);
    const witnessed = await scanner.evaluateInstinctConsolidation(
      [instA, instB, platitude],
      new Set(),
      evidence,
      controller.signal,
    );
    expect("unavailable" in witnessed).toBe(false);
    if ("unavailable" in witnessed) return;
    const req2 = recorded[0]!;
    const learnIds = req2.questions.filter((q) => q.id.startsWith("learn__")).map((q) => q.id);
    expect(learnIds).toEqual(["learn__INST-A", "learn__INST-PLAT"]);
    expect(learnIds).not.toContain("learn__INST-B");
    const stateInstincts = (req2.state as { instincts: Array<{ id: string; evidence?: string }> }).instincts;
    expect(stateInstincts.find((i) => i.id === "INST-A")?.evidence).toContain("powf");
    expect(stateInstincts.find((i) => i.id === "INST-B")?.evidence).toBeUndefined();
    expect(witnessed.kept.map((i) => i.id)).toEqual(["INST-A", "INST-B"]);
  });

  it("gates supersession narrowed/superseded verdicts on confidence >= 0.70 and includes stateChangeCards in state", async () => {
    const p1 = makeInstinct({ id: "INST-LOW-SUP" });
    const p2 = makeInstinct({ id: "INST-LOW-NAR" });
    const p3 = makeInstinct({ id: "INST-HIGH-SUP" });
    const p4 = makeInstinct({ id: "INST-MOCK-UNDEF" });

    const instinctCard = makeCard(0, { assistantText: "Instinct card" });
    const editTestCard = makeCard(1, { assistantText: "Fixed upstream bug; pytest 12 passed" });

    const recorded: JudgeBackendRequest[] = [];
    const backend: JudgeBackend = {
      id: "rule-j2-sup",
      capabilities: CAPS,
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        recorded.push(req);
        return {
          answers: [
            { id: "sup__INST-LOW-SUP", kind: "choose", value: "superseded", confidence: 0.55, basis: "calibrated" },
            { id: "sup__INST-LOW-NAR", kind: "choose", value: "narrowed", confidence: 0.69, basis: "calibrated" },
            { id: "sup__INST-HIGH-SUP", kind: "choose", value: "superseded", confidence: 0.72, basis: "calibrated" },
            // Mock backend omitting confidence defaults to 0.75 (>= 0.70)
            { id: "sup__INST-MOCK-UNDEF", kind: "choose", value: "narrowed", basis: "calibrated" },
          ],
        };
      },
    };

    const scanner = new JevScanner({ judgeBackend: backend });
    const res = await scanner.evaluateInstinctSupersession(
      [p1, p2, p3, p4],
      "Upstream bug fixed and tests pass.",
      [instinctCard],
      [instinctCard, editTestCard],
    );

    const byId = new Map(res.decisions.map((d) => [d.instinctId, d]));
    expect(byId.get("INST-LOW-SUP")?.verdict).toBe("still_valid");
    expect(byId.get("INST-LOW-SUP")?.confidence).toBeCloseTo(0.55, 2);
    expect(byId.get("INST-LOW-NAR")?.verdict).toBe("still_valid");
    expect(byId.get("INST-HIGH-SUP")?.verdict).toBe("superseded");
    expect(byId.get("INST-MOCK-UNDEF")?.verdict).toBe("narrowed");
    expect(byId.get("INST-MOCK-UNDEF")?.confidence).toBeCloseTo(0.75, 2);

    const sentState = recorded[0]!.state as {
      newlyFlaggedCards: Array<{ cardId: string }>;
      stateChangeCards?: Array<{ cardId: string }>;
    };
    expect(sentState.newlyFlaggedCards.map((c) => c.cardId)).toEqual([instinctCard.cardId]);
    // Deduped against newlyFlaggedCards
    expect(sentState.stateChangeCards?.map((c) => c.cardId)).toEqual([editTestCard.cardId]);
  });

  it("chunks many closing episodes in verifyEpisodeClosures instead of crushing contentCap below 600", async () => {
    const episodeCount = 16;
    const episodes: EpisodeRecord[] = [];
    const cardsById = new Map<string, StepCard>();
    const buckets = new Map<string, string[]>();

    for (let e = 0; e < episodeCount; e += 1) {
      const epId = `ep-${String(e + 1).padStart(2, "0")}`;
      episodes.push({
        id: epId,
        title: `Episode ${e + 1}`,
        status: "closed",
        summary: `Completed workstream ${e + 1} with verification evidence. ` + "verified ".repeat(40),
        anchors: [`/app/ep-${e + 1}`],
        seqRanges: [{ start: e * 100 + 1, end: e * 100 + 50 }],
        lastUpdatedTurn: e + 1,
      });
      const ids: string[] = [];
      for (let k = 0; k < 5; k += 1) {
        const cid = `T${String(e + 1).padStart(2, "0")}-S${String(k + 1).padStart(2, "0")}`;
        const denseOutput = `EP${e + 1}_CARD${k + 1}_DATA ` + "0xdeadbeef 1.2500 verification_pass ".repeat(25);
        cardsById.set(
          cid,
          makeCard(e * 10 + k, {
            cardId: cid,
            userExcerpts: [
              {
                seq: e * 100 + k * 5,
                sourceKind: "user",
                preview: `User verification criteria for ${epId} step ${k + 1}: ` + "check_criterion ".repeat(25),
                fullText: `User verification criteria for ${epId} step ${k + 1}: ` + "check_criterion ".repeat(25),
              },
            ],
            assistantText: `Running verification suite for ${epId} step ${k + 1}. ` + "details ".repeat(90),
            toolOutputs: Array.from({ length: 4 }, (_, tIdx) => ({
              seq: e * 100 + k * 5 + tIdx + 1,
              callId: `c_${e}_${k}_${tIdx}`,
              toolName: "bash",
              isError: false,
              preview: denseOutput,
              fullText: denseOutput,
              tokenCount: 250,
            })),
          }),
        );
        ids.push(cid);
      }
      buckets.set(epId, ids);
    }

    const batchRequests: JudgeBackendRequest[] = [];
    const backend: JudgeBackend = {
      id: "rule-j2-close-chunk",
      capabilities: CAPS,
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        batchRequests.push(req);
        return {
          answers: req.questions.map((q) => ({
            id: q.id,
            kind: "choose" as const,
            value: "verified_complete",
            confidence: 0.92,
            basis: "calibrated" as const,
          })),
          model: "jev-1.13.0",
          usage: { inputTokens: 1000, outputTokens: 20, totalTokens: 1020 },
        };
      },
    };

    const scanner = new JevScanner({ judgeBackend: backend, jevProbes: { closureVerification: true } });
    const res = await scanner.verifyEpisodeClosures(episodes, cardsById, buckets);

    expect(batchRequests.length).toBeGreaterThanOrEqual(2);
    expect(res.calls).toBe(batchRequests.length);
    expect(res.questions).toBe(episodeCount);
    expect(res.decisions).toHaveLength(episodeCount);
    expect(res.usage).toEqual({
      inputTokens: 1000 * batchRequests.length,
      outputTokens: 20 * batchRequests.length,
      totalTokens: 1020 * batchRequests.length,
      reportedCalls: batchRequests.length,
      model: "jev-1.13.0",
    });

    for (const req of batchRequests) {
      expect(estimateTextTokens(JSON.stringify(req.state))).toBeLessThanOrEqual(24_000);
      const eps = (req.state as { episodes: Array<{ cards: Array<{ content: string }> }> }).episodes;
      for (const ep of eps) {
        for (const c of ep.cards) {
          // Cards must NOT be crushed down to 280 tokens
          expect(estimateTextTokens(c.content)).toBeGreaterThan(320);
        }
      }
    }
  });
});

describe("design/16 & design/17 orchestrator integration (P0-1, P0-2, Rule J1, P1-3, Track 3)", () => {
  it("feeds existing open summary (P0-1), lifts 180-tok tool output cap (P0-2), scopes pins before eviction (Rule J1), runs cross-compaction witnessed consolidation (P1-3), and wires Track 3 workingFacts + provenance lint", async () => {
    const priorManifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        {
          id: "ep-closed-c1",
          title: "C1 closed workstream",
          status: "closed",
          summary: "Finished initial exploration.",
          anchors: ["/app/setup.sh"],
          seqRanges: [{ start: 1, end: 5 }],
          lastUpdatedTurn: 1,
        },
        {
          id: "ep-open-ray",
          title: "Reconstruct ray tracer",
          status: "open",
          summary: "PRIOR_RODATA_TABLE: sphere_center=(0,-0.5,-5), plane_y=-1.5, light=norm(1,1,-1)",
          anchors: ["/app/orig"],
          seqRanges: [{ start: 6, end: 15 }],
          lastUpdatedTurn: 2,
        },
      ],
      instincts: [
        {
          id: "INST-C1-01",
          scope: "repo/env",
          trigger: "When compiling /app/image.c",
          reflex: "Link with -lm for sqrtf",
          why: "gcc failed with undefined reference to sqrtf",
          anchorSeq: 12,
          lastConfirmedTurn: 2,
        },
      ],
      pinnedConstraints: [
        {
          id: "PIN-01",
          cardId: "T01-S01",
          seq: 4,
          probability: 0.99,
          text: "[agent-message seq 4] Temporary task brief for closed ep-closed-c1: " + "detail ".repeat(45),
          tokenCount: 160,
          truncated: false,
          scope: "episode",
          episodeId: "ep-closed-c1",
        },
      ],
    };
    const priorCkpt = serializeCheckpoint(priorManifest, 6_000);

    const middleMarker = "MIDDLE_RODATA_FLOAT_0x401200_GAMMA_2.250";
    const bigDisasm = [
      "Disassembly start:",
      "movss xmm0, DWORD PTR [rip+0x1200] ; padding ".repeat(22),
      `${middleMarker}: plane_y=-1.500, fov=45.000`,
      "movaps xmm1, xmm0 ; trailing ".repeat(22),
    ].join("\n");
    expect(estimateTextTokens(bigDisasm)).toBeGreaterThan(260);

    const c2CardDisasm = makeCard(0, {
      cardId: "T03-S01",
      turn: 3,
      step: 1,
      seqRange: { start: 30, end: 32 },
      seqs: [30, 31, 32],
      assistantText: "Dumped .rodata table from /app/orig.",
      toolOutputs: [
        {
          seq: 31,
          callId: "c-dis",
          toolName: "bash",
          isError: false,
          preview: bigDisasm.slice(0, 200),
          fullText: bigDisasm,
          tokenCount: estimateTextTokens(bigDisasm),
        },
      ],
      rawTokenCount: 1_200,
    });

    const c2CardGlobalPin = makeCard(1, {
      cardId: "T03-S02",
      turn: 3,
      step: 2,
      seqRange: { start: 33, end: 35 },
      seqs: [33, 34, 35],
      userExcerpts: [
        {
          seq: 33,
          sourceKind: "user",
          preview: "NEVER print secrets or credentials and NEVER force-push to main.",
          fullText: "NEVER print secrets or credentials and NEVER force-push to main.",
        },
      ],
      assistantText: "Understood: never print secrets or force-push.",
      rawTokenCount: 1_200,
    });

    const span: ProjectedSpan = {
      sessionId: "sess-d16-int",
      delegationDepth: 0,
      span: { start: 30, end: 35 },
      cards: [c2CardDisasm, c2CardGlobalPin],
      turnOutline: [],
      priorCheckpointText: priorCkpt.renderedText,
      priorCheckpointManifest: priorCkpt.manifestArtifact,
      shadowedRouteTokenCount: 5_000,
      shadowedSeqs: [30, 31, 32, 33, 34, 35],
      liveSurfacePrefix: [],
      lastActivityTime: 1_000,
    };

    const episodePrompts: string[] = [];
    const consolidationRequests: JudgeBackendRequest[] = [];

    const judgeBackend: JudgeBackend = {
      id: "d16-int-judge",
      capabilities: CAPS,
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        if (req.questions.some((q) => q.id.startsWith("same__") || q.id.startsWith("learn__"))) {
          consolidationRequests.push(req);
        }
        return {
          answers: req.questions.map((q) => {
            if (q.id.startsWith("s1a_keep__")) {
              return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const };
            }
            if (q.id.startsWith("s1a_instinct__")) {
              const p = q.id.endsWith("T03-S02") ? 0.88 : 0.2;
              return { id: q.id, kind: "verify" as const, probability: p, basis: "calibrated" as const };
            }
            if (q.id.startsWith("s1b_ep__")) {
              return { id: q.id, kind: "choose" as const, value: "ep-open-ray", confidence: 0.95, basis: "calibrated" as const };
            }
            if (q.id.startsWith("s1b_corr__")) {
              const p = q.id.endsWith("T03-S02") ? 0.88 : 0.1;
              return { id: q.id, kind: "verify" as const, probability: p, basis: "calibrated" as const };
            }
            if (q.id.startsWith("s1b_tech__")) {
              const p = q.id.endsWith("T03-S01") ? 0.95 : 0.1;
              return { id: q.id, kind: "verify" as const, probability: p, basis: "calibrated" as const };
            }
            if (q.id.startsWith("sup__")) {
              return { id: q.id, kind: "choose" as const, value: "still_valid", confidence: 0.9, basis: "calibrated" as const };
            }
            if (q.id.startsWith("same__")) {
              return { id: q.id, kind: "verify" as const, probability: 0.92, basis: "calibrated" as const };
            }
            if (q.id.startsWith("learn__")) {
              return { id: q.id, kind: "verify" as const, probability: 0.9, basis: "calibrated" as const };
            }
            return { id: q.id, kind: "verify" as const, probability: 0.1, basis: "calibrated" as const };
          }),
          model: "jev-1.13.0",
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        };
      },
    };

    const coldLlm: LlmClient = {
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        const promptText = req.messages.map((m) => JSON.stringify(m.content)).join("\n");
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [
                {
                  id: "ep-open-ray",
                  title: "Reconstruct ray tracer",
                  status: "open",
                  inclusionCriteria: "Disassembly and ray tracer reconstruction",
                },
              ],
              priorEpisodeUpdates: [{ id: "ep-closed-c1", status: "closed" }],
              instinctGuidance: "Capture build and safety rules.",
            }),
            usage: { inputTokens: 50, outputTokens: 30 },
          };
        }
        if (req.purpose === "pass2-episode") {
          episodePrompts.push(promptText);
          return {
            text: JSON.stringify({
              title: "Reconstruct ray tracer",
              status: "open",
              summary: "Updated ray tracer with verified .rodata constants.",
              anchors: ["/app/orig"],
              activeNextSteps: ["Implement /app/image.c"],
              workingFacts: [
                {
                  subject: "/app/orig:.rodata",
                  kind: "value",
                  claim: "plane_y=-1.500, fov=45.000 at 0x401200",
                  epistemicStatus: "verified",
                  sourceSeq: 31,
                  producedByEpisode: "ep-open-ray",
                  activeForEpisodes: ["ep-open-ray"],
                  reDerivationTier: "high",
                },
                {
                  subject: "/app/orig:.hallucinated",
                  kind: "value",
                  claim: "fabricated constant 0xdead9999 and 9.876",
                  epistemicStatus: "verified",
                  sourceSeq: 31,
                  producedByEpisode: "ep-open-ray",
                  activeForEpisodes: ["ep-open-ray"],
                },
              ],
            }),
            usage: { inputTokens: 100, outputTokens: 60 },
          };
        }
        // pass2-instinct
        return {
          text: JSON.stringify({
            instincts: [
              {
                id: "INST-C2-01",
                scope: "repo/env",
                trigger: "When compiling /app/image.c",
                reflex: "Pass -lm to gcc for sqrtf",
                why: "gcc failed with undefined reference to sqrtf",
                anchorSeq: 31,
              },
            ],
          }),
          usage: { inputTokens: 80, outputTokens: 40 },
        };
      },
    };

    const orchestrator = new OntoCompactOrchestrator({
      policy: {
        // Tight enough that only ONE of the two pins fits; live global C2 pin (p=0.88) MUST win
        // over closed C1 episode pin (p=0.99)!
        maxTotalPinTokens: 170,
        workingFacts: true,
        jevProbes: {
          technicalAnchor: true,
          instinctConsolidation: true,
        },
      },
      judgeBackend,
      primaryLlm: coldLlm,
      coldLlm,
    });

    const result = await orchestrator.compact(span, {
      cacheState: "cold",
      compactionId: "cmp-c2-int",
    });

    // P0-1: Cold Pass-2 received PRIOR VERIFIED SUMMARY for the open episode
    expect(episodePrompts).toHaveLength(1);
    expect(episodePrompts[0]).toContain("PRIOR VERIFIED SUMMARY");
    expect(episodePrompts[0]).toContain("PRIOR_RODATA_TABLE");

    // P0-2: Technical-anchor non-error tool output was NOT truncated at 180 tokens — middle marker survived!
    expect(episodePrompts[0]).toContain(middleMarker);

    // Rule J1: Live global C2 pin (seq 33, p=0.88) beat closed C1 episode pin (seq 4, p=0.99)!
    expect(result.checkpoint.manifest.pinnedConstraints.some((p) => p.seq === 33)).toBe(true);
    expect(result.checkpoint.manifest.pinnedConstraints.some((p) => p.seq === 4)).toBe(false);

    // P1-3 + Rule J2: instinctConsolidation ran across prior (INST-C1-01) + distilled (INST-C2-01)
    // and supplied session evidence witness for the in-span instinct while omitting witness-free learn__ for prior!
    expect(consolidationRequests).toHaveLength(1);
    const consState = consolidationRequests[0]!.state as {
      instincts: Array<{ id: string; evidence?: string }>;
    };
    expect(consState.instincts.map((i) => i.id)).toEqual(
      expect.arrayContaining(["INST-C1-01", "INST-C2-01"]),
    );
    const c2Entry = consState.instincts.find((i) => i.id === "INST-C2-01");
    expect(c2Entry?.evidence).toContain("T03-S01");
    const c1LearnQ = consolidationRequests[0]!.questions.find((q) => q.id === "learn__INST-C1-01");
    expect(c1LearnQ).toBeUndefined();

    // Track 3 Working Facts: verified fact survived, hallucinated constant dropped by provenance lint!
    expect(result.checkpoint.renderedText).toContain("## Working Facts");
    expect(result.checkpoint.renderedText).toContain("/app/orig:.rodata");
    expect(result.checkpoint.renderedText).not.toContain("0xdead9999");
    expect(result.checkpoint.manifestArtifact.manifest.compactionId).toBe("cmp-c2-int");
    expect(result.diagnosticReceipt.probeActivity).toMatchObject({
      technicalAnchorCards: 1,
      instinctConsolidationCalls: 1,
      workingFactsAuthored: 2,
      workingFactsLintDropped: 1,
    });
  });
});
