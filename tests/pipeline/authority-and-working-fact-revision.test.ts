/**
 * End-to-end pipeline integration tests for `design/18`:
 *   - Provenance-bound `scope: "user"` downgrade + calibrated JEV bipartite user-spec conflict drop
 *   - Prompt hygiene (no threshold-escalation coaching)
 *   - Single-turn (`turn === 1`) recency & cost-aware binary vs source-file pointer demotion
 *   - C1 -> C2 drifted-subject Working-Fact contradiction collapsed by blocked JEV belief revision
 *   - Bounded `PRIOR ACTIVE WORKING FACTS` context + `supersedesId` direct replacement
 *   - `extraNotes: true` + `workingFacts: true` open-world overflow framing vs backward prompt
 */
import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";
import { describe, expect, it } from "vitest";

import { serializeCheckpoint } from "../../src/memory/index.js";
import {
  extractEditStalenessWitnesses,
  OntoCompactOrchestrator,
} from "../../src/pipeline/orchestrator.js";
import {
  buildColdPass2EpisodePrompt,
  buildColdPass2InstinctPrompt,
  buildPass2RecoverPrompt,
} from "../../src/pipeline/prompts.js";
import type {
  CheckpointManifest,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  ProjectedSpan,
  StepCard,
  WorkingFactRecord,
} from "../../src/types.js";

function makeCard(
  cardId: string,
  turn: number,
  step: number,
  startSeq: number,
  endSeq: number,
  over: Partial<StepCard> = {},
): StepCard {
  const seqs: number[] = [];
  for (let s = startSeq; s <= endSeq; s++) seqs.push(s);
  return {
    cardId,
    turn,
    step,
    time: 1_700_000_000_000 + step * 1_000,
    seqRange: { start: startSeq, end: endSeq },
    seqs,
    userExcerpts: [],
    assistantText: "",
    toolCalls: [],
    ptcDispatches: [],
    toolOutputs: [],
    hasError: false,
    rawTokenCount: 2_500,
    cardTokenEstimate: 120,
    ...over,
  };
}

function makeSpan(cards: StepCard[], over: Partial<ProjectedSpan> = {}): ProjectedSpan {
  const start = cards[0]!.seqRange.start;
  const end = cards[cards.length - 1]!.seqRange.end;
  const shadowedSeqs = cards.flatMap((c) => c.seqs);
  return {
    sessionId: "sess-design18-int",
    delegationDepth: 0,
    span: { start, end },
    shadowedSeqs,
    shadowedRouteTokenCount: 30_000,
    cards,
    turnOutline: [
      {
        turn: 1,
        seqRange: { start, end },
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_050_000,
        userExcerpt: cards[0]!.userExcerpts[0]?.preview ?? "autonomous task",
        toolNames: ["bash"],
        ptcToolNames: [],
        errorCount: 0,
        stepCount: cards.length,
        assistantClosing: "progressing",
      },
    ],
    liveSurfacePrefix: [],
    lastActivityTime: 1_700_000_050_000,
    ...over,
  };
}

describe("design/18 pipeline integration", () => {
  it("downgrades forged assistant-anchored [user; seq 251] instinct and drops user-spec threshold conflict via JEV", async () => {
    const userCard = makeCard("T01-S01", 1, 1, 9, 12, {
      userExcerpts: [
        {
          seq: 9,
          sourceKind: "user",
          preview: "Accept render when normalized L2 >= 0.99.",
          fullText: "Accept /app/render.ppm when normalized L2 >= 0.99 against /app/orig.",
        },
      ],
      assistantText: "Understood: target normalized L2 >= 0.99 for /app/render.ppm.",
    });
    const toolCard = makeCard("T01-S02", 1, 2, 248, 255, {
      assistantText: "Running /app/analyze.py on /app/render.ppm.",
      toolCalls: [
        {
          seq: 251,
          callId: "c251",
          name: "bash",
          argsPreview: "python3 /app/analyze.py",
          rawArguments: '{"command":"python3 /app/analyze.py"}',
        },
      ],
      toolOutputs: [
        {
          seq: 252,
          callId: "c251",
          toolName: "bash",
          isError: false,
          preview: "L2=0.9942; 3 pixels differ",
          fullText: "L2=0.9942; 3 pixels differ in /app/render.ppm",
          tokenCount: 15,
        },
      ],
    });
    const span = makeSpan([userCard, toolCard]);

    const conflictAsked: string[] = [];
    const judge: JudgeBackend = {
      id: "design18-conflict-judge",
      capabilities: {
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
      },
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        return {
          answers: req.questions.map((q) => {
            if (q.id.startsWith("user_conflict__")) {
              conflictAsked.push(q.id);
              const isTightening =
                typeof q.instruction === "string" &&
                q.instruction.includes("Demand byte-for-byte pixel equality");
              return {
                id: q.id,
                kind: "verify" as const,
                value: isTightening ? "yes" : "no",
                probability: isTightening ? 0.94 : 0.05,
                basis: "calibrated" as const,
              };
            }
            if (q.kind === "rate") {
              return { id: q.id, kind: "rate" as const, value: "high", levelIndex: 3, score: 0.75, confidence: 0.9, basis: "calibrated" as const };
            }
            if (q.kind === "choose") {
              return { id: q.id, kind: "choose" as const, value: "ep-render", confidence: 0.9, basis: "calibrated" as const };
            }
            if (q.id.endsWith("__pin")) {
              return { id: q.id, kind: "verify" as const, probability: 0.2, confidence: 0.9, basis: "calibrated" as const };
            }
            return { id: q.id, kind: "verify" as const, probability: 0.85, confidence: 0.9, basis: "calibrated" as const };
          }),
        };
      },
    };

    const llm: LlmClient = {
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-render", title: "Path Tracing", inclusionCriteria: "Render task", status: "open" }],
              priorEpisodeUpdates: [],
              instinctGuidance: "Preserve user L2 threshold.",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          return {
            text: JSON.stringify({
              title: "Path Tracing",
              status: "open",
              summary: "Reached L2=0.9942 on /app/render.ppm.",
              anchors: ["/app/render.ppm", "/app/analyze.py"],
            }),
          };
        }
        if (req.purpose === "pass2-instinct") {
          return {
            text: JSON.stringify({
              instincts: [
                {
                  id: "INST-USER-L2",
                  scope: "user",
                  trigger: "Accepting /app/render.ppm",
                  reflex: "Require normalized L2 >= 0.99 against /app/orig",
                  why: "Accept /app/render.ppm when normalized L2 >= 0.99 against /app/orig",
                  anchorSeq: 9,
                },
                {
                  id: "INST-C2-03",
                  scope: "user",
                  trigger: "Comparing /app/render.ppm",
                  reflex: "Demand byte-for-byte pixel equality against /app/orig",
                  why: "3 pixels differ in /app/render.ppm",
                  anchorSeq: 251,
                },
                {
                  id: "INST-ORTH",
                  scope: "repo/env",
                  trigger: "Running /app/analyze.py",
                  reflex: "Invoke via python3 /app/analyze.py",
                  why: "python3 /app/analyze.py prints L2 metric",
                  anchorSeq: 251,
                },
              ],
            }),
          };
        }
        return { text: JSON.stringify({ groups: [] }) };
      },
    };

    const orch = new OntoCompactOrchestrator({
      judgeBackend: judge,
      primaryLlm: llm,
      coldLlm: llm,
    });
    const res = await orch.compact(span, { cacheState: "cold" });

    // Forged [user; seq 251] was downgraded to session (userScopeDowngrades=1),
    // then evaluated against verified INST-USER-L2 and dropped (userSpecConflictsDropped=1).
    expect(conflictAsked.length).toBeGreaterThanOrEqual(1);
    expect(res.diagnosticReceipt.probeActivity?.userScopeDowngrades).toBe(1);
    expect(res.diagnosticReceipt.probeActivity?.userSpecConflictsDropped).toBe(1);
    const reflexes = res.checkpoint.manifest.instincts.map((i) => i.reflex);
    expect(reflexes).toContain("Require normalized L2 >= 0.99 against /app/orig");
    expect(reflexes).toContain("Invoke via python3 /app/analyze.py");
    expect(reflexes).not.toContain("Demand byte-for-byte pixel equality against /app/orig");
    expect(
      res.checkpoint.manifest.instincts.find(
        (i) => i.reflex === "Require normalized L2 >= 0.99 against /app/orig",
      )?.scope,
    ).toBe("user");
  });

  it("audits instinct prompts so no threshold-escalation coaching exists and scope:user is provenance-bound", () => {
    const instPrompt = buildColdPass2InstinctPrompt("Preserve specs.", 10, "payload");
    const recPrompt = buildPass2RecoverPrompt("- none", "payload", 5);
    expect(instPrompt).not.toContain("Before closing");
    expect(recPrompt).not.toContain("Before closing");
    expect(instPrompt).toContain("genuine `USER[user ...]`");
    expect(instPrompt).toContain("NEVER escalate or tighten");
  });

  it("collapses C1->C2 drifted-subject Working-Fact contradictions via blocked JEV belief revision and supports supersedesId + PRIOR ACTIVE WORKING FACTS", async () => {
    // Seed C1 prior manifest with 35 facts (to test bounded PRIOR ACTIVE WORKING FACTS <= 30)
    // plus FACT-01 sphere_center=(0,-1,-5) and FACT-02 to be superseded via supersedesId.
    const priorFacts: WorkingFactRecord[] = [
      {
        id: "FACT-01",
        subject: "/app/orig:.rodata",
        kind: "value",
        claim: "sphere_center=(0,-1,-5) radius=0.50 at 0x4012a0",
        epistemicStatus: "verified",
        sourceSeq: 12,
        producedByEpisode: "ep-render",
        activeForEpisodes: ["ep-render"],
        reDerivationTier: "high",
        lastConfirmedTurn: 1,
      },
      {
        id: "FACT-02",
        subject: "camera:draft_fov",
        kind: "value",
        claim: "camera_fov=60.00",
        epistemicStatus: "derived",
        sourceSeq: 15,
        producedByEpisode: "ep-render",
        activeForEpisodes: ["ep-render"],
        lastConfirmedTurn: 1,
      },
      ...Array.from({ length: 33 }, (_, i) => ({
        id: `FACT-${String(i + 3).padStart(2, "0")}`,
        subject: `/app/mod${i}.c:const`,
        kind: "value" as const,
        claim: `const_${i}=0x${(0x2000 + i).toString(16)}`,
        epistemicStatus: "verified" as const,
        sourceSeq: 16 + i,
        producedByEpisode: "ep-render",
        activeForEpisodes: ["ep-render"],
        lastConfirmedTurn: 1,
      })),
    ];
    const priorManifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        {
          id: "ep-render",
          title: "Path Tracing",
          status: "open",
          summary: "Reverse-engineering /app/orig.",
          anchors: ["/app/orig"],
          seqRanges: [{ start: 1, end: 50 }],
          lastUpdatedTurn: 1,
        },
      ],
      instincts: [],
      pinnedConstraints: [],
      workingFacts: priorFacts,
    };
    const priorCkpt = serializeCheckpoint(priorManifest, 6_000, {
      workingFacts: true,
      maxWorkingFactsTokens: 2_400,
    });

    const c2Card = makeCard("T01-S10", 1, 10, 110, 120, {
      assistantText: "Decoded sphere center=(0,-0.5,-5) radius=0.50 at 0x4012a0 in /app/orig and fov=45.00.",
      toolOutputs: [
        {
          seq: 115,
          callId: "c115",
          toolName: "bash",
          isError: false,
          preview: "0x4012a0: (0,-0.5,-5) radius=0.50 fov=45.00",
          fullText: "/app/orig 0x4012a0 sphere center=(0,-0.5,-5) radius=0.50 fov=45.00",
          tokenCount: 20,
        },
      ],
    });
    const span = makeSpan([c2Card], {
      priorCheckpointText: priorCkpt.renderedText,
      priorCheckpointManifest: priorCkpt.manifestArtifact,
    });

    const revisionAsked: string[] = [];
    const judge: JudgeBackend = {
      id: "design18-rev-judge",
      capabilities: {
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
      },
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        return {
          answers: req.questions.map((q) => {
            if (q.id.startsWith("wf_cluster__")) {
              const stateFacts = ((req.state as Record<string, unknown>)["facts"] as Array<Record<string, unknown>>) ?? [];
              for (const f of stateFacts) {
                revisionAsked.push(String(f["id"] ?? ""));
              }
              const winner = stateFacts.find((f) => String(f["claim"] ?? "").includes("(0,-0.5,-5)"));
              return {
                id: q.id,
                kind: "choose" as const,
                value: winner
                  ? `single_winner__${String(winner["id"])}__newer_verification`
                  : "orthogonal_siblings",
                confidence: 0.92,
                basis: "calibrated" as const,
              };
            }
            if (q.kind === "rate") {
              return { id: q.id, kind: "rate" as const, value: "high", levelIndex: 3, score: 0.75, confidence: 0.9, basis: "calibrated" as const };
            }
            if (q.kind === "choose") {
              return { id: q.id, kind: "choose" as const, value: "ep-render", confidence: 0.9, basis: "calibrated" as const };
            }
            return { id: q.id, kind: "verify" as const, probability: 0.1, confidence: 0.9, basis: "calibrated" as const };
          }),
        };
      },
    };

    const episodePrompts: string[] = [];
    const llm: LlmClient = {
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-render", title: "Path Tracing", inclusionCriteria: "Render", status: "open" }],
              priorEpisodeUpdates: [],
              instinctGuidance: "Keep specs.",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          episodePrompts.push(req.messages[0]!.content.map((b) => (b.type === "text" ? b.text : "")).join(""));
          return {
            text: JSON.stringify({
              title: "Path Tracing",
              status: "open",
              summary: "Updated sphere center and camera fov.",
              anchors: ["/app/orig"],
              workingFacts: [
                {
                  // Drifted subject vs FACT-01 (/app/orig:.rodata), same entity + 0x4012a0 -> blocked for JEV revision!
                  subject: "scene:main_sphere",
                  kind: "value",
                  claim: "sphere center=(0,-0.5,-5) radius=0.50 from /app/orig 0x4012a0",
                  epistemicStatus: "verified",
                  sourceSeq: 115,
                  producedByEpisode: "ep-render",
                  activeForEpisodes: ["ep-render"],
                  reDerivationTier: "high",
                },
                {
                  // Explicit supersedesId replacing FACT-02 across drifted subject
                  subject: "scene:camera_fov",
                  kind: "value",
                  claim: "fov=45.00",
                  epistemicStatus: "verified",
                  sourceSeq: 115,
                  producedByEpisode: "ep-render",
                  activeForEpisodes: ["ep-render"],
                  supersedesId: "FACT-02",
                },
                {
                  // Fabricated constant to verify workingFactsLintDrops receipt propagation
                  subject: "/app/orig:bogus",
                  kind: "value",
                  claim: "fake_magic=0xbadc0de9",
                  epistemicStatus: "derived",
                  sourceSeq: 115,
                  producedByEpisode: "ep-render",
                },
              ],
            }),
          };
        }
        return { text: JSON.stringify({ instincts: [] }) };
      },
    };

    const orch = new OntoCompactOrchestrator({
      policy: { workingFacts: true, maxWorkingFactsTokens: 2_400 },
      judgeBackend: judge,
      primaryLlm: llm,
      coldLlm: llm,
    });
    const res = await orch.compact(span, { cacheState: "cold" });

    // PRIOR ACTIVE WORKING FACTS was passed and bounded to <= 30 entries
    expect(episodePrompts[0]).toContain("PRIOR ACTIVE WORKING FACTS");
    const listedPrior = [...episodePrompts[0]!.matchAll(/^- FACT-\d+ \[/gm)];
    expect(listedPrior.length).toBeLessThanOrEqual(30);
    expect(listedPrior.length).toBeGreaterThan(0);

    // Blocked cluster JEV belief revision collapsed FACT-01 ((0,-1,-5)) in favor of newer (0,-0.5,-5)
    // and preserved a contrastive defeat clause + Class A epistemic tombstone.
    expect(revisionAsked.some((id) => id === "FACT-01")).toBe(true);
    expect(res.diagnosticReceipt.probeActivity?.workingFactsBeliefRevisionCalls).toBe(1);
    expect(res.diagnosticReceipt.probeActivity?.workingFactsBeliefArchived).toBe(1);
    const activeFacts = res.checkpoint.manifest.workingFacts ?? [];
    expect(activeFacts.some((f) => f.id === "FACT-01")).toBe(false);
    const winnerFact = activeFacts.find((f) => f.claim.includes("(0,-0.5,-5)"));
    expect(winnerFact).toBeDefined();
    expect(winnerFact?.defeated).toBeDefined();
    expect(res.checkpoint.renderedText).toContain("replaces sphere_center=(0,-1,-5)");
    // Explicit supersedesId archived FACT-02 directly into Class A epistemicTombstones
    expect(activeFacts.some((f) => f.id === "FACT-02")).toBe(false);
    expect(activeFacts.some((f) => f.claim.includes("fov=45.00"))).toBe(true);
    expect(res.checkpoint.manifest.epistemicTombstones?.some((a) => a.id === "FACT-01" && a.reason === "superseded")).toBe(true);
    expect(res.checkpoint.manifest.epistemicTombstones?.some((a) => a.id === "FACT-02" && a.reason === "superseded")).toBe(true);
    expect(res.checkpoint.manifest.archivedWorkingFacts).toBeUndefined();
    // Fabricated literal drop surfaced on probeActivity.workingFactsLintDrops
    expect(res.diagnosticReceipt.probeActivity?.workingFactsLintDropped).toBe(1);
    expect(res.diagnosticReceipt.probeActivity?.workingFactsLintDrops).toEqual([
      {
        subject: "/app/orig:bogus",
        sourceSeq: 115,
        missingLiterals: ["0xbadc0de9"],
      },
    ]);
  });

  it("frames extraNotes as an open-world overflow sensor after WORKING FACTS when both flags are on, while preserving legacy prompt when workingFacts is off", () => {
    const baseInput = {
      epDef: { id: "ep-1", title: "Task", inclusionCriteria: "Work", status: "open" as const },
      otherOpen: [],
      factIds: ["T01-S01"],
      lengthDirective: "Keep concise.",
      cardsPayload: "### T01-S01",
    };

    const bothOn = buildColdPass2EpisodePrompt({
      ...baseInput,
      workingFactsEnabled: true,
      extraNotesEnabled: true,
      extraNotesFocus: "Capture cross-cutting mental model only",
    });
    const wfIdx = bothOn.indexOf("WORKING FACTS");
    const enIdx = bothOn.indexOf("EXTRA NOTES");
    expect(wfIdx).toBeGreaterThan(-1);
    expect(enIdx).toBeGreaterThan(wfIdx);
    expect(bothOn).toContain("primarily in workingFacts");
    expect(bothOn).toContain("open-world overflow sensor");
    expect(bothOn).toContain("fits NONE of Episodes, Instincts, OR Working Facts");
    expect(bothOn).toContain("NEVER duplicate constants, formulas, specs, or pointers already in `workingFacts`");
    expect(bothOn).toContain("Capture cross-cutting mental model only");

    const wfOff = buildColdPass2EpisodePrompt({
      ...baseInput,
      workingFactsEnabled: false,
      extraNotesEnabled: true,
    });
    expect(wfOff).not.toContain("WORKING FACTS");
    expect(wfOff).not.toContain("open-world overflow sensor");
    expect(wfOff).toContain("dynamic residual knowledge NOT already captured in the episode summary or in behavioral instincts");
  });

  it("preserves high-tier binary facts as values while demoting cheap source facts under single-turn (turn===1) multi-compaction cap pressure", async () => {
    const priorFacts: WorkingFactRecord[] = [
      {
        id: "FACT-01",
        subject: "/app/orig:.rodata_camera",
        kind: "value",
        claim: "cam_pos=(0,1.25,-4.5) fov=45.00 width=640 height=480 max_depth=8 from objdump 0x4012a0",
        location: "/app/orig:0x4012a0",
        epistemicStatus: "verified",
        sourceSeq: 50,
        producedByEpisode: "ep-render",
        activeForEpisodes: ["ep-render"],
        reDerivationTier: "high",
        lastConfirmedTurn: 1,
        lastConfirmedSeq: 50,
      },
      {
        id: "FACT-02",
        subject: "/app/render.c:helper",
        kind: "value",
        claim: "vec3_dot helper in /app/render.c returns a.x*b.x + a.y*b.y + a.z*b.z with inline static qualifier and extra verbose notes " + "padding ".repeat(35),
        location: "/app/render.c:12-20",
        epistemicStatus: "verified",
        sourceSeq: 52,
        producedByEpisode: "ep-render",
        activeForEpisodes: ["ep-render"],
        reDerivationTier: "low",
        lastConfirmedTurn: 1,
        lastConfirmedSeq: 52,
      },
      {
        id: "FACT-03",
        subject: "/app/render.c:write_ppm",
        kind: "value",
        claim: "write_ppm writes P6 header followed by clamped RGB bytes into /app/render.ppm with gamma encoding and extra verbose notes " + "padding ".repeat(35),
        location: "/app/render.c:24-48",
        epistemicStatus: "verified",
        sourceSeq: 55,
        producedByEpisode: "ep-render",
        activeForEpisodes: ["ep-render"],
        reDerivationTier: "low",
        lastConfirmedTurn: 1,
        lastConfirmedSeq: 55,
      },
    ];
    const priorManifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        {
          id: "ep-render",
          title: "Path Tracing",
          status: "open",
          summary: "Reverse-engineering /app/orig.",
          anchors: ["/app/orig", "/app/render.c"],
          seqRanges: [{ start: 1, end: 80 }],
          lastUpdatedTurn: 1,
        },
      ],
      instincts: [],
      pinnedConstraints: [],
      workingFacts: priorFacts,
    };
    const priorCkpt = serializeCheckpoint(priorManifest, 6_000, {
      workingFacts: true,
      maxWorkingFactsTokens: 2_400,
    });
    const c2Card = makeCard("T01-S20", 1, 20, 210, 220, {
      assistantText: "Decoded sphere radius=0.75 at 0x401400 in /app/orig using objdump -s /app/orig and verified .rodata constants.",
      toolCalls: [
        {
          seq: 214,
          callId: "c215",
          name: "bash",
          argsPreview: "objdump -s -j .rodata /app/orig",
          rawArguments: '{"command":"objdump -s -j .rodata /app/orig"}',
        },
      ],
      toolOutputs: [
        {
          seq: 215,
          callId: "c215",
          toolName: "bash",
          isError: false,
          preview: "/app/orig 0x401400 radius=0.75",
          fullText: "/app/orig 0x401400 radius=0.75",
          tokenCount: 10,
        },
      ],
    });
    const span = makeSpan([c2Card], {
      priorCheckpointText: priorCkpt.renderedText,
      priorCheckpointManifest: priorCkpt.manifestArtifact,
    });
    const llm: LlmClient = {
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-render", title: "Path Tracing", inclusionCriteria: "Render", status: "open" }],
              priorEpisodeUpdates: [],
              instinctGuidance: "",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          return {
            text: JSON.stringify({
              title: "Path Tracing",
              status: "open",
              summary: "Continued reverse-engineering /app/orig scene geometry.",
              anchors: ["/app/orig"],
              workingFacts: [
                {
                  subject: "orig:rodata_sphere",
                  kind: "value",
                  claim: "sphere radius=0.75 at 0x401400 in /app/orig",
                  location: "/app/orig",
                  epistemicStatus: "verified",
                  sourceSeq: 215,
                  producedByEpisode: "ep-render",
                  reDerivationTier: "high",
                },
              ],
            }),
          };
        }
        return { text: JSON.stringify({ instincts: [] }) };
      },
    };
    const orch = new OntoCompactOrchestrator({
      policy: { workingFacts: true, maxWorkingFactsTokens: 200 },
      primaryLlm: llm,
      coldLlm: llm,
    });
    const res = await orch.compact(span, { cacheState: "cold" });
    const facts = res.checkpoint.manifest.workingFacts ?? [];
    const binCamera = facts.find((f) => f.subject === "/app/orig:.rodata_camera");
    const binSphere = facts.find((f) => f.subject === "orig:rodata_sphere");
    expect(binCamera?.kind).toBe("value");
    expect(binSphere?.kind).toBe("value");
    // At least one cheap source-file fact demoted to pointer rather than demoting high-tier binary facts
    const demotedSrc = facts.filter((f) => f.subject.startsWith("/app/render.c:") && f.kind === "pointer");
    expect(demotedSrc.length).toBeGreaterThanOrEqual(1);
    expect(res.diagnosticReceipt.probeActivity?.workingFactsDemotedToPointer).toBeGreaterThanOrEqual(1);
  });

  it("extracts edit-staleness witnesses from span edits, resolves 3-fact cluster in 1 call before eviction, and renders unresolved_conflict markers", async () => {
    const priorFacts: WorkingFactRecord[] = [
      {
        id: "FACT-01",
        subject: "/app/scene.c:step",
        kind: "value",
        claim: "ray_step=0.05 in /app/scene.c",
        location: "/app/scene.c:10",
        epistemicStatus: "measured",
        sourceSeq: 15,
        producedByEpisode: "ep-render",
        activeForEpisodes: ["ep-render"],
        lastConfirmedTurn: 1,
      },
      {
        id: "FACT-02",
        subject: "net:timeout_a",
        kind: "value",
        claim: "retry_budget=3 on worker_pool",
        epistemicStatus: "measured",
        sourceSeq: 18,
        producedByEpisode: "ep-render",
        activeForEpisodes: ["ep-render"],
        lastConfirmedTurn: 1,
      },
    ];
    const priorManifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        {
          id: "ep-render",
          title: "Scene Tuning",
          status: "open",
          summary: "Tuning /app/scene.c and worker_pool.",
          anchors: ["/app/scene.c"],
          seqRanges: [{ start: 1, end: 25 }],
          lastUpdatedTurn: 1,
        },
      ],
      instincts: [],
      pinnedConstraints: [],
      workingFacts: priorFacts,
    };
    const priorCkpt = serializeCheckpoint(priorManifest, 6_000, {
      workingFacts: true,
      maxWorkingFactsTokens: 2_400,
    });

    const editCard = makeCard("T01-S05", 1, 5, 50, 55, {
      assistantText: "Edited /app/scene.c to reduce ray_step and observed new retry_budget=5 on worker_pool.",
      toolCalls: [
        {
          seq: 50,
          callId: "c50",
          name: "edit",
          argsPreview: '{"file_path":"/app/scene.c"}',
          rawArguments: '{"file_path":"/app/scene.c","old_string":"0.05","new_string":"0.01"}',
        },
      ],
      toolOutputs: [
        {
          seq: 52,
          callId: "c50",
          toolName: "edit",
          isError: false,
          preview: "Updated /app/scene.c",
          fullText: "Updated /app/scene.c ray_step=0.01 and retry_budget=5 on worker_pool",
          tokenCount: 15,
        },
      ],
    });
    const witnesses = extractEditStalenessWitnesses([editCard]);
    expect(witnesses).toHaveLength(1);
    expect(witnesses[0]!.paths).toContain("/app/scene.c");
    expect(witnesses[0]!.seq).toBe(50);

    const span = makeSpan([editCard], {
      priorCheckpointText: priorCkpt.renderedText,
      priorCheckpointManifest: priorCkpt.manifestArtifact,
    });

    const clusterStates: Array<Record<string, unknown>> = [];
    const judge: JudgeBackend = {
      id: "design25-cluster-judge",
      capabilities: {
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
      },
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        return {
          answers: req.questions.map((q) => {
            if (q.id.startsWith("wf_cluster__")) {
              const stateObj = req.state as Record<string, unknown>;
              clusterStates.push(stateObj);
              const facts = (stateObj["facts"] as Array<Record<string, unknown>>) ?? [];
              const hasRay = facts.some((f) => String(f["claim"] ?? "").includes("ray_step"));
              if (hasRay) {
                const newest = facts[facts.length - 1]!;
                return {
                  id: q.id,
                  kind: "choose" as const,
                  value: `single_winner__${String(newest["id"])}__post_edit_update`,
                  confidence: 0.93,
                  basis: "calibrated" as const,
                };
              }
              return {
                id: q.id,
                kind: "choose" as const,
                value: "unresolved_conflict",
                confidence: 0.88,
                basis: "calibrated" as const,
              };
            }
            if (q.kind === "rate") {
              return { id: q.id, kind: "rate" as const, value: "high", levelIndex: 3, score: 0.75, confidence: 0.9, basis: "calibrated" as const };
            }
            if (q.kind === "choose") {
              return { id: q.id, kind: "choose" as const, value: "ep-render", confidence: 0.9, basis: "calibrated" as const };
            }
            return { id: q.id, kind: "verify" as const, probability: 0.1, confidence: 0.9, basis: "calibrated" as const };
          }),
        };
      },
    };

    const llm: LlmClient = {
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-render", title: "Scene Tuning", inclusionCriteria: "Scene", status: "open" }],
              priorEpisodeUpdates: [],
              instinctGuidance: "",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          return {
            text: JSON.stringify({
              title: "Scene Tuning",
              status: "open",
              summary: "Edited /app/scene.c ray_step and observed retry_budget=5.",
              anchors: ["/app/scene.c"],
              workingFacts: [
                {
                  subject: "scene:ray_step_updated",
                  kind: "value",
                  claim: "ray_step=0.01 in /app/scene.c",
                  location: "/app/scene.c:10",
                  epistemicStatus: "derived",
                  sourceSeq: 52,
                  producedByEpisode: "ep-render",
                },
                {
                  subject: "net:timeout_b",
                  kind: "value",
                  claim: "retry_budget=5 on worker_pool",
                  epistemicStatus: "measured",
                  sourceSeq: 52,
                  producedByEpisode: "ep-render",
                },
              ],
            }),
          };
        }
        return { text: JSON.stringify({ instincts: [] }) };
      },
    };

    const orch = new OntoCompactOrchestrator({
      policy: { workingFacts: true, maxWorkingFactsTokens: 2_400 },
      judgeBackend: judge,
      primaryLlm: llm,
      coldLlm: llm,
    });
    const res = await orch.compact(span, { cacheState: "cold" });

    expect(clusterStates).toHaveLength(2);
    const rayCluster = clusterStates.find((s) =>
      ((s["facts"] as Array<Record<string, unknown>>) ?? []).some((f) => String(f["claim"]).includes("ray_step")),
    )!;
    const rayFacts = rayCluster["facts"] as Array<Record<string, unknown>>;
    expect(rayFacts[0]).toMatchObject({ id: "FACT-01", editStale: true, staleWitnessSeq: 50 });
    expect(rayFacts[1]).toMatchObject({ epistemicStatus: "derived", editStale: false });

    const finalFacts = res.checkpoint.manifest.workingFacts ?? [];
    expect(finalFacts.some((f) => f.id === "FACT-01")).toBe(false);
    const rayWinner = finalFacts.find((f) => f.claim.includes("ray_step=0.01"))!;
    expect(rayWinner.defeated?.reason).toContain("stale after edit at seq 50");
    expect(res.checkpoint.renderedText).toContain("replaces ray_step=0.05 in /app/scene.c: stale after edit at seq 50");

    // Unresolved conflict kept BOTH competing retry_budget claims with CONFLICT + seq anchors
    const timeoutFacts = finalFacts.filter((f) => f.claim.includes("retry_budget="));
    expect(timeoutFacts).toHaveLength(2);
    expect(res.checkpoint.renderedText).toContain("(CONFLICT: seq 18 vs");
    expect(res.checkpoint.renderedText).toContain("(CONFLICT: seq 52 vs");
  });
});
