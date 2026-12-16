import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";
import { describe, expect, it } from "vitest";

import {
  buildOverlappingWindows,
  computeChooseDistributionMetrics,
  extractPinText,
  isPassiveNotificationBanner,
  JEV_HARD_MAX_QUESTIONS,
  JEV_HARD_STATE_TOKEN_BUDGET,
  JevScanner,
  sanitizeEpisodeMenu,
} from "../../src/jev/index.js";
import { estimateTextTokens } from "../../src/projection/tokens.js";
import type { Pass0Ontology, StepCard } from "../../src/types.js";

function makeSyntheticCard(index: number, overrides: Partial<StepCard> = {}): StepCard {
  const turn = Math.floor(index / 10) + 1;
  const step = (index % 10) + 1;
  const cardId = `T${String(turn).padStart(2, "0")}-S${String(step).padStart(2, "0")}`;
  const seq = 10 + index * 5;
  return {
    cardId,
    turn,
    step,
    time: 1_700_000_000_000 + index * 1000,
    seqRange: { start: seq, end: seq + 3 },
    seqs: [seq, seq + 1, seq + 2, seq + 3],
    userExcerpts: [],
    assistantText: `Step ${index} working on task.`,
    toolCalls: [{ seq: seq + 1, callId: `c_${index}`, name: "bash", argsPreview: "ls", rawArguments: "{\"command\":\"ls\"}" }],
    ptcDispatches: [],
    toolOutputs: [{ seq: seq + 2, callId: `c_${index}`, toolName: "bash", isError: false, preview: "ok", fullText: "ok", tokenCount: 5 }],
    hasError: false,
    rawTokenCount: 250,
    cardTokenEstimate: 120,
    ...overrides,
  };
}

const SAMPLE_ONTOLOGY: Pass0Ontology = {
  episodes: [
    { id: "noise", title: "Noise", inclusionCriteria: "Should be stripped!", status: "closed" },
    { id: "ep-17", title: "Task #17 Polling", inclusionCriteria: "Telegram polling fix", status: "open" },
    { id: "ep-15", title: "Task #15 Handoff", inclusionCriteria: "Handoff 1214", status: "open" },
    { id: "ep-ops", title: "Session Ops", inclusionCriteria: "Safety gates & Raft norms", status: "closed" },
  ],
  priorEpisodeUpdates: [],
  instinctGuidance: "Watch for user corrections, traps, and hard constraints.",
  cacheState: "cold",
};

describe("jev-scanner", () => {
  it("strips 'noise' from Stage 1B choose menu", () => {
    const clean = sanitizeEpisodeMenu(SAMPLE_ONTOLOGY.episodes);
    expect(clean.map((e) => e.id)).toEqual(["ep-17", "ep-15", "ep-ops"]);
  });

  it("packs 357 cards into overlapping 2-card windows obeying <=128 questions and <=32k state budget", () => {
    const cards = Array.from({ length: 357 }, (_, i) => makeSyntheticCard(i));
    const s1aWindows = buildOverlappingWindows(cards, 2, 400);
    expect(s1aWindows.length).toBeGreaterThanOrEqual(6);
    expect(s1aWindows.reduce((s, w) => s + w.targetCards.length, 0)).toBe(357);

    for (let i = 0; i < s1aWindows.length; i++) {
      const w = s1aWindows[i]!;
      expect(w.targetCards.length * 2).toBeLessThanOrEqual(JEV_HARD_MAX_QUESTIONS);
      expect(w.estimatedStateTokens).toBeLessThanOrEqual(JEV_HARD_STATE_TOKEN_BUDGET);
      if (i > 0) {
        expect(w.contextCards).toHaveLength(2);
        const prevTargets = s1aWindows[i - 1]!.targetCards;
        expect(w.contextCards[0]!.cardId).toBe(prevTargets[prevTargets.length - 2]!.cardId);
        expect(w.contextCards[1]!.cardId).toBe(prevTargets[prevTargets.length - 1]!.cardId);
      }
    }

    const s1bWindows = buildOverlappingWindows(cards.slice(0, 120), 5, 400);
    for (const w of s1bWindows) {
      expect(w.targetCards.length * 5).toBeLessThanOrEqual(JEV_HARD_MAX_QUESTIONS);
      expect(w.estimatedStateTokens).toBeLessThanOrEqual(JEV_HARD_STATE_TOKEN_BUDGET);
    }
  });

  it("enforces instinct-overrides-noise precedence, pin caps (<=300 / <=2000), borderline index, and no noise option", async () => {
    const cards: StepCard[] = [
      // Card 0: low/noise keep_value, low instinct -> dropped
      makeSyntheticCard(0, { assistantText: "Dismissed reminder" }),
      // Card 1: rated noise by Stage 1A, YET high instinct prob -> MUST override drop!
      makeSyntheticCard(1, {
        userExcerpts: [
          {
            seq: 15,
            sourceKind: "user",
            preview: "Never run uv run in /tmp/systemf-task-17 because it downgrades ptb 22.8 to 22.7",
            fullText: "Never run uv run in /tmp/systemf-task-17 because it downgrades ptb 22.8 to 22.7. " + "EXTRA_RULE ".repeat(400),
          },
        ],
      }),
      // Cards 2..12: many high-confidence pins to verify total pin cap <= 2,000 tokens
      ...Array.from({ length: 11 }, (_, idx) =>
        makeSyntheticCard(idx + 2, {
          userExcerpts: [
            {
              seq: 30 + idx * 5,
              sourceKind: "user",
              preview: `Hard constraint #${idx}`,
              fullText: `Hard constraint #${idx}: ` + "MUST_OBEY_DIRECTIVE ".repeat(150),
            },
          ],
        }),
      ),
      // Card 13: borderline confidence -> indexed for Pass 3
      makeSyntheticCard(13, { assistantText: "Ambiguous step between #17 and #15" }),
    ];

    const observedRequests: JudgeBackendRequest[] = [];
    const mockBackend: JudgeBackend = {
      id: "mock-jev",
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
        observedRequests.push(req);
        expect(req.questions.length).toBeLessThanOrEqual(128);
        expect(estimateTextTokens(JSON.stringify(req.state))).toBeLessThanOrEqual(32_000);

        const answers = req.questions.map((q) => {
          if (q.kind === "choose") {
            // Assert `noise` is NEVER in Stage 1B choose options
            expect((q.options ?? []).some((o) => o.id === "noise")).toBe(false);
            if (q.id.endsWith(cards[13]!.cardId)) {
              return { id: q.id, kind: "choose" as const, value: "ep-17", confidence: 0.51, basis: "calibrated" as const };
            }
            return { id: q.id, kind: "choose" as const, value: "ep-17", confidence: 0.9, basis: "calibrated" as const };
          }
          if (q.kind === "rate") {
            if (q.id.endsWith(cards[0]!.cardId) || q.id.endsWith(cards[1]!.cardId)) {
              return { id: q.id, kind: "rate" as const, value: "noise", distribution: [0.9, 0.1, 0, 0, 0], basis: "calibrated" as const };
            }
            return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const };
          }
          // verify
          if (q.id === `s1a_instinct__${cards[0]!.cardId}`) {
            return { id: q.id, kind: "verify" as const, value: "no", probability: 0.05, basis: "calibrated" as const };
          }
          if (q.id.includes(cards[1]!.cardId)) {
            return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.94, basis: "calibrated" as const };
          }
          if (q.id.includes(cards[13]!.cardId)) {
            return { id: q.id, kind: "verify" as const, value: "no", probability: 0.52, basis: "calibrated" as const };
          }
          return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.91, basis: "calibrated" as const };
        });

        return { answers };
      },
    };

    const scanner = new JevScanner({
      judgeBackend: mockBackend,
      maxPinTokens: 300,
      maxTotalPinTokens: 2_000,
    });
    const res = await scanner.scanCards(cards, SAMPLE_ONTOLOGY);

    expect(res.stats.usedFallback).toBe(false);
    expect(res.droppedCardIds).toEqual([cards[0]!.cardId]);
    // Card 1 was rated noise in Stage 1A yet survived due to instinct override!
    expect(res.stage1A.get(cards[1]!.cardId)?.overrideNoiseByInstinct).toBe(true);
    expect(res.keptCardIds).toContain(cards[1]!.cardId);
    expect(res.instinctCardIds).toContain(cards[1]!.cardId);

    // Pin caps strictly enforced
    expect(res.pinnedConstraints.length).toBeGreaterThan(0);
    let totalPinTok = 0;
    for (const pin of res.pinnedConstraints) {
      expect(pin.tokenCount).toBeLessThanOrEqual(300);
      totalPinTok += pin.tokenCount;
    }
    expect(totalPinTok).toBeLessThanOrEqual(2_000);
    // Oversized card 1 pin was paraphrased without ellipsis and includes a seq pointer
    const card1Pin = res.pinnedConstraints.find((p) => p.cardId === cards[1]!.cardId);
    expect(card1Pin?.truncated).toBe(true);
    expect(card1Pin?.text).toContain("[paraphrased; full text at seq 15]");
    expect(card1Pin?.text).not.toContain("...");
    expect(card1Pin?.text).not.toContain("…");
    expect(card1Pin?.text).not.toContain("[truncated");

    // Borderline card 13 recorded for Pass 3
    expect(res.borderlineCards.some((b) => b.cardId === cards[13]!.cardId)).toBe(true);
    expect(observedRequests.length).toBeGreaterThanOrEqual(2);
  });

  it("degrades gracefully via deterministic heuristic fallback on JEV HTTP 429 and timeout", async () => {
    const cards = [
      makeSyntheticCard(0, { assistantText: "system.cleaner .raftbackupignore dismiss", toolOutputs: [] }),
      makeSyntheticCard(1, {
        hasError: true,
        userExcerpts: [{ seq: 20, sourceKind: "user", preview: "Never touch /dev/ttyACM0", fullText: "Never touch /dev/ttyACM0" }],
      }),
    ];

    for (const errMsg of ["Jev request failed (429): rate limit", "Jev request timed out after 30000ms"]) {
      const failingBackend: JudgeBackend = {
        id: "failing-jev",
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
        async complete() {
          throw new Error(errMsg);
        },
      };

      const scanner = new JevScanner({ judgeBackend: failingBackend });
      const res = await scanner.scanCards(cards, SAMPLE_ONTOLOGY);

      expect(res.stats.usedFallback).toBe(true);
      expect(res.stats.fallbackReason).toContain(errMsg);
      expect(res.keptCardIds).toContain(cards[1]!.cardId);
      expect(res.instinctCardIds).toContain(cards[1]!.cardId);
    }
  });

  it("excludes passive inbox notification banners from verbatim hard-constraint pins and computes choose margin/entropy", async () => {
    expect(
      isPassiveNotificationBanner(
        '[Inbox notice:\nInbox update: 1 message pending your read across all conversations\n  read: inbox read --target "dm:1"]',
      ),
    ).toBe(true);
    expect(isPassiveNotificationBanner("Never force-push or amend commits on shared branches.")).toBe(
      false,
    );

    const metrics = computeChooseDistributionMetrics([0.8, 0.15, 0.05], 3, 0.8);
    expect(metrics.margin).toBeCloseTo(0.65, 4);
    expect(metrics.normalizedEntropy).toBeGreaterThan(0);
    expect(metrics.normalizedEntropy).toBeLessThan(1);

    const bannerCard = makeSyntheticCard(0, {
      userExcerpts: [
        {
          seq: 100,
          sourceKind: "user",
          preview: "[Inbox notice: Inbox update: 1 message pending]",
          fullText:
            '[Inbox notice:\nInbox update: 1 message pending your read across all conversations\n  read: inbox read --target "dm:1"\n]',
        },
      ],
      assistantText: "",
    });
    const realDirectiveCard = makeSyntheticCard(1, {
      userExcerpts: [
        {
          seq: 110,
          sourceKind: "user",
          preview: "Never push without explicit owner approval.",
          fullText: "Never push without explicit owner approval.",
        },
      ],
      assistantText: "Understood.",
    });

    const highProbBackend: JudgeBackend = {
      id: "mock-jev-pins",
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
        const answers = req.questions.map((q) => {
          if (q.kind === "rate") {
            return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const };
          }
          if (q.kind === "choose") {
            return { id: q.id, kind: "choose" as const, value: "ep-17", confidence: 0.85, distribution: [0.85, 0.1, 0.05], basis: "calibrated" as const };
          }
          return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.93, basis: "calibrated" as const };
        });
        return { answers };
      },
    };

    const scanner = new JevScanner({ judgeBackend: highProbBackend });
    const res = await scanner.scanCards([bannerCard, realDirectiveCard], SAMPLE_ONTOLOGY);
    expect(res.pinnedConstraints.some((p) => p.cardId === bannerCard.cardId)).toBe(false);
    expect(res.pinnedConstraints.some((p) => p.cardId === realDirectiveCard.cardId)).toBe(true);
    const cls = res.stage1B.get(realDirectiveCard.cardId);
    expect(cls?.episodeMargin).toBeCloseTo(0.75, 4);
    expect(cls?.episodeNormalizedEntropy).toBeGreaterThan(0);
  });

  it("extracts verbatim owner/privacy/approval gates from Code-Mode PTC payloads while rejecting passive banners and tracebacks", () => {
    const ptcGateCard = makeSyntheticCard(2, {
      userExcerpts: [
        {
          seq: 200,
          sourceKind: "user",
          preview: "[Inbox notice: Inbox update: 1 message pending]",
          fullText:
            '[Inbox notice:\nInbox update: 1 message pending your read across all conversations\n  read: inbox read --target "#team:#99"\n]',
        },
      ],
      assistantText: "",
      ptcDispatches: [
        {
          seq: 205,
          rootCallId: "rc-2",
          subCallId: "rc-2:1",
          name: "subagent",
          argsPreview: "Fix database crash on handoff",
          rawArguments:
            "description: Fix database crash on handoff\nprompt: Open the production SQLite database strictly read-only (mode=ro) and never leak private message text into reports, tests, or commits. Wait for explicit approval before deploying.",
          isError: false,
          outputPreview: "started subagent worker-99",
          fullOutput: "started subagent worker-99",
        },
      ],
    });

    const extracted = extractPinText(ptcGateCard, 200);
    expect(extracted).toBeDefined();
    expect(extracted?.seq).toBe(205);
    expect(extracted?.text).toContain("read-only (mode=ro)");
    expect(extracted?.text).toContain("never leak private message text");
    expect(extracted?.text).not.toContain("Inbox update: 1 message pending");

    const tracebackOnlyCard = makeSyntheticCard(3, {
      userExcerpts: [],
      assistantText: "",
      toolOutputs: [
        {
          seq: 210,
          callId: "c3",
          toolName: "bash",
          isError: true,
          preview: "Traceback (most recent call last): File \"app.py\" AssertionError: failed",
          fullText:
            'Traceback (most recent call last):\n  File "app.py", line 10\nAssertionError: expected 1 got 2',
          tokenCount: 30,
        },
      ],
    });
    expect(extractPinText(tracebackOnlyCard, 200)).toBeUndefined();
  });

  it("degrades per-window on max_tokens_exceeded instead of silently zeroing the scan", async () => {
    // bf2f8857 regression shape: the instinct-dense session blew one JEV request and the
    // whole stage-1B funnel went silent (0 choose calls) even though the other windows were
    // servable. A window failure must degrade only its own cards — counted and detailed in
    // stats — while every other window still classifies through the live backend.
    const cards = Array.from({ length: 40 }, (_, i) =>
      makeSyntheticCard(i, {
        userExcerpts:
          i % 5 === 0
            ? [{ seq: 10 + i * 5, sourceKind: "user", preview: "Never amend", fullText: "Never amend or force-push shared branches" }]
            : [],
      }),
    );

    let callCount = 0;
    let failedWindows = 0;
    const flakyBackend: JudgeBackend = {
      id: "flaky-jev",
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
        callCount++;
        // Fail exactly the first stage-1B window (the bf2f8857 shape: stage 1A served,
        // the first fine-routing batch blew the provider cap), serve everything else.
        const isStage1B = req.questions.some((q) => q.id.startsWith("s1b_"));
        if (isStage1B && failedWindows === 0) {
          failedWindows++;
          throw new Error("Jev request failed (400): max_tokens_exceeded");
        }
        const answers = req.questions.map((q) => {
          if (q.kind === "rate") {
            return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.7, 0.2], basis: "calibrated" as const };
          }
          if (q.kind === "choose") {
            return { id: q.id, kind: "choose" as const, value: q.options?.[0]?.id ?? "ep-17", confidence: 0.85, distribution: [0.8, 0.1, 0.1], basis: "calibrated" as const };
          }
          return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.85, basis: "calibrated" as const };
        });
        return { answers };
      },
    };

    const scanner = new JevScanner({ judgeBackend: flakyBackend });
    const res = await scanner.scanCards(cards, SAMPLE_ONTOLOGY);

    // The failure is visible, counted, and never silent — but NOT a whole-scan fallback.
    expect(failedWindows).toBe(1);
    expect(res.stats.windowFailures1B).toBe(1);
    expect(res.stats.windowFailures1A ?? 0).toBe(0);
    expect(res.stats.windowFailureDetail).toContain("max_tokens_exceeded");
    expect(res.stats.usedFallback).toBe(false);
    // Live windows still ran: every surviving card got a stage-1A entry, and stage-1B choose
    // telemetry exists for the live-classified cards (the funnel is not silently zero).
    expect(res.stats.stage1ACalls).toBeGreaterThan(0);
    expect(res.stats.stage1BCalls).toBeGreaterThan(0);
    expect(res.keptCardIds.length).toBeGreaterThan(0);
    // Cards in the failed window still classified (heuristic) rather than vanishing.
    expect(res.stage1A.size).toBe(40);
    // The degraded window's cards carry heuristic classifications (episode routing present),
    // and the served window's cards carry live choose telemetry.
    const degradedCls = [...res.stage1B.values()].filter((c) => c.episodeConfidence < 0.65 || c.episodeMargin === 0);
    expect(degradedCls.length).toBeGreaterThan(0);
  });

  it("reports usedFallback when zero JEV requests succeed (fully degraded scan)", async () => {
    const cards = [
      makeSyntheticCard(0, {
        userExcerpts: [{ seq: 20, sourceKind: "user", preview: "Never touch /dev/ttyACM0", fullText: "Never touch /dev/ttyACM0" }],
      }),
    ];
    const deadBackend: JudgeBackend = {
      id: "dead-jev",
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
      async complete() {
        throw new Error("Jev request failed (400): max_tokens_exceeded");
      },
    };
    const scanner = new JevScanner({ judgeBackend: deadBackend });
    const res = await scanner.scanCards(cards, SAMPLE_ONTOLOGY);
    expect(res.stats.usedFallback).toBe(true);
    expect(res.stats.fallbackReason).toContain("max_tokens_exceeded");
    expect(res.stats.windowFailures1A).toBeGreaterThanOrEqual(1);
    // Even fully degraded, the card classified heuristically — nothing silently zeroes.
    expect(res.stage1A.size).toBe(1);
  });

  it("accounts for JSON-serialization inflation when packing windows near the state budget", () => {
    // Regression guard for the bf2f8857 blowout: cardTokenEstimate measures plain text, but
    // the wire state JSON-escapes the card body and wraps it in envelope keys. A card whose
    // raw estimate is just under the old budget must no longer pack headroom-free.
    const bigCard = makeSyntheticCard(0, { cardTokenEstimate: 8_000 });
    const windows = buildOverlappingWindows([bigCard, makeSyntheticCard(1, { cardTokenEstimate: 8_000 })], 2, 400);
    // 2 × (8000*1.15+40) + 400 header + context ≈ 19k — under budget, so both fit one window,
    // but the estimate must exceed the naive 2×(8000+24) = 16,448 the old packing produced.
    expect(windows[0]!.estimatedStateTokens).toBeGreaterThan(16_500);
    expect(windows[0]!.estimatedStateTokens).toBeLessThanOrEqual(JEV_HARD_STATE_TOKEN_BUDGET);
  });

  it("failClosed throws on missing backend, Stage 1A/1B errors, and supersession errors without heuristic fallback", async () => {
    const cards = [makeSyntheticCard(0)];
    const missing = new JevScanner({ failClosed: true });
    await expect(missing.scanCards(cards, SAMPLE_ONTOLOGY)).rejects.toThrow(/failClosed/);
    await expect(
      missing.evaluateInstinctSupersession(
        [
          {
            id: "INST-1",
            scope: "session",
            trigger: "testing /app/a",
            reflex: "keep it",
            why: "test",
            anchorSeq: 1,
            lastConfirmedTurn: 1,
          },
        ],
        "delta",
        cards,
      ),
    ).rejects.toThrow(/failClosed/);

    const deadBackend: JudgeBackend = {
      id: "dead-jev-strict",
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
      async complete() {
        throw new Error("JEV 429 rate limited");
      },
    };
    const strict = new JevScanner({ judgeBackend: deadBackend, failClosed: true });
    await expect(strict.scanCards(cards, SAMPLE_ONTOLOGY)).rejects.toThrow(/JEV 429 rate limited/);
    await expect(
      strict.evaluateInstinctSupersession(
        [
          {
            id: "INST-1",
            scope: "session",
            trigger: "testing /app/a",
            reflex: "keep it",
            why: "test",
            anchorSeq: 1,
            lastConfirmedTurn: 1,
          },
        ],
        "delta",
        cards,
      ),
    ).rejects.toThrow(/JEV 429 rate limited/);
  });

  it("accumulates provider-reported JudgeUsage across Stage 1A, Stage 1B, and supersession", async () => {
    const cards = [makeSyntheticCard(0), makeSyntheticCard(1)];
    const usageBackend: JudgeBackend = {
      id: "usage-jev",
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
      async complete(req) {
        const answers = req.questions.map((q) => {
          if (q.kind === "rate") {
            return { id: q.id, kind: "rate" as const, value: "high", score: 0.9, confidence: 0.9, basis: "calibrated" as const };
          }
          if (q.kind === "choose") {
            const opts = q.options ?? [];
            return {
              id: q.id,
              kind: "choose" as const,
              value: opts[0]?.id ?? "ep-1",
              confidence: 0.9,
              basis: "calibrated" as const,
              distribution: opts.map((_, i) => (i === 0 ? 0.9 : 0.1 / Math.max(1, opts.length - 1))),
            };
          }
          return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.9, confidence: 0.9, basis: "calibrated" as const };
        });
        return {
          answers,
          model: "jev-1.13.0",
          usage: { inputTokens: 120, outputTokens: 15, totalTokens: 135 },
        };
      },
    };
    const scanner = new JevScanner({ judgeBackend: usageBackend, failClosed: true });
    const scan = await scanner.scanCards(cards, SAMPLE_ONTOLOGY);
    expect(scan.stats.totalCalls).toBe(2); // 1A + 1B
    expect(scan.stats.usage).toEqual({
      inputTokens: 240,
      outputTokens: 30,
      totalTokens: 270,
      reportedCalls: 2,
      model: "jev-1.13.0",
    });

    const sup = await scanner.evaluateInstinctSupersession(
      [
        {
          id: "INST-1",
          scope: "session",
          trigger: "testing /app/a",
          reflex: "keep it",
          why: "test",
          anchorSeq: 1,
          lastConfirmedTurn: 1,
        },
      ],
      "delta",
      cards,
    );
    expect(sup.calls).toBe(1);
    expect(sup.usage).toEqual({
      inputTokens: 120,
      outputTokens: 15,
      totalTokens: 135,
      reportedCalls: 1,
      model: "jev-1.13.0",
    });
  });

  it("treats zero-card scans as a clean no-op without usedFallback even under failClosed", async () => {
    let calls = 0;
    const strictBackend: JudgeBackend = {
      id: "unused-strict-jev",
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
      async complete() {
        calls += 1;
        throw new Error("should not be called when cards is empty");
      },
    };

    const strictScanner = new JevScanner({ judgeBackend: strictBackend, failClosed: true });
    const strictRes = await strictScanner.scanCards([], SAMPLE_ONTOLOGY);
    expect(calls).toBe(0);
    expect(strictRes.stats.usedFallback).toBe(false);
    expect(strictRes.stats.fallbackReason).toBeUndefined();
    expect(strictRes.stats.totalCalls).toBe(0);
    expect(strictRes.stats.stage1ACalls).toBe(0);
    expect(strictRes.stats.stage1BCalls).toBe(0);
    expect(strictRes.stats.windowFailures1A ?? 0).toBe(0);
    expect(strictRes.stats.windowFailures1B ?? 0).toBe(0);
    expect(strictRes.stage1A.size).toBe(0);
    expect(strictRes.stage1B.size).toBe(0);
    expect(strictRes.keptCardIds).toEqual([]);
    expect(strictRes.droppedCardIds).toEqual([]);
    expect(strictRes.instinctCardIds).toEqual([]);
    expect(strictRes.pinnedConstraints).toEqual([]);
    expect(strictRes.borderlineCards).toEqual([]);

    const lenientScanner = new JevScanner({ judgeBackend: strictBackend, failClosed: false });
    const lenientRes = await lenientScanner.scanCards([], SAMPLE_ONTOLOGY);
    expect(calls).toBe(0);
    expect(lenientRes.stats.usedFallback).toBe(false);
    expect(lenientRes.stats.fallbackReason).toBeUndefined();
    expect(lenientRes.stats.totalCalls).toBe(0);
  });

  it("buildOverlappingWindows returns [] only for empty cards and always schedules >=1 window for non-empty cards", () => {
    expect(buildOverlappingWindows([], 2, 200)).toEqual([]);
    const oversized = makeSyntheticCard(0, { cardTokenEstimate: 50_000 });
    expect(buildOverlappingWindows([oversized], 2, 200).length).toBe(1);
    // Guard against non-finite or tiny parameters never degenerating to 0 windows / infinite loop.
    expect(buildOverlappingWindows([oversized], Number.NaN, 200, Number.NaN, Number.NaN).length).toBe(1);
    expect(buildOverlappingWindows([oversized], 500, 200, 1, 10).length).toBe(1);
  });

  it("sends evidence-driven general engineering JEV prompts without hardcoded multi-agent/worktree/owner-lead priors", async () => {
    const requests: JudgeBackendRequest[] = [];
    const backend: JudgeBackend = {
      id: "audit-jev",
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
        requests.push(req);
        return {
          answers: req.questions.map((q) =>
            q.kind === "rate"
              ? { id: q.id, kind: "rate" as const, value: "high", confidence: 0.9, basis: "calibrated" as const }
              : q.kind === "choose"
                ? { id: q.id, kind: "choose" as const, value: "ep-17", confidence: 0.9, basis: "calibrated" as const }
                : { id: q.id, kind: "verify" as const, value: "no", probability: 0.2, confidence: 0.85, basis: "calibrated" as const },
          ),
        };
      },
    };

    const scanner = new JevScanner({ judgeBackend: backend });
    await scanner.scanCards([makeSyntheticCard(0)], SAMPLE_ONTOLOGY);

    const wireText = JSON.stringify(requests);
    expect(wireText).not.toContain("branch/worktree setup");
    expect(wireText).not.toContain("dm:@lead");
    expect(wireText).not.toContain("dm:@owner-handle");
    expect(wireText).not.toContain("shared worktree/venv");
    expect(wireText).toContain("decoded constants/ABI/layout specs");
    expect(wireText).toContain("do not infer an approval gate unless the card explicitly states one");
  });

  it("rejects sub-0.85 pins (0.62 and 0.70/0.42 backdoors removed) and lifts 380-char clamp with zero ellipsis", async () => {
    const cards: StepCard[] = [
      // Card 0: scores 0.62 on userCorrectionOrPushback (previously admitted by 0.62 backdoor)
      makeSyntheticCard(0, {
        userExcerpts: [
          {
            seq: 100,
            sourceKind: "user",
            preview: "Prefer tabs over spaces in this file.",
            fullText: "Prefer tabs over spaces in this file.",
          },
        ],
      }),
      // Card 1: scores 0.75 collab + 0.45 correction (previously admitted by 0.70/0.42 backdoor)
      makeSyntheticCard(1, {
        userExcerpts: [
          {
            seq: 110,
            sourceKind: "user",
            preview: "Never merge PRs without review in this repo.",
            fullText: "Never merge PRs without review in this repo.",
          },
        ],
      }),
      // Card 2: scores 0.73 on userCorrectionOrPushback (< 0.85)
      makeSyntheticCard(2, {
        userExcerpts: [
          {
            seq: 120,
            sourceKind: "user",
            preview: "Do not skip unit tests.",
            fullText: "Do not skip unit tests.",
          },
        ],
      }),
      // Card 3: scores 0.88 (>= 0.85) -> admitted verbatim without ellipsis
      makeSyntheticCard(3, {
        userExcerpts: [
          {
            seq: 130,
            sourceKind: "user",
            preview: "Never push to origin or amend published commits.",
            fullText: "Never push to origin or amend published commits.",
          },
        ],
      }),
    ];

    const backend: JudgeBackend = {
      id: "pin-threshold-jev",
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
            if (q.kind === "rate") {
              return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const };
            }
            if (q.kind === "choose") {
              return { id: q.id, kind: "choose" as const, value: "ep-17", confidence: 0.9, basis: "calibrated" as const };
            }
            if (q.id === `s1a_instinct__${cards[0]!.cardId}` || q.id === `s1b_corr__${cards[0]!.cardId}`) {
              return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.62, basis: "calibrated" as const };
            }
            if (q.id === `s1b_collab__${cards[1]!.cardId}`) {
              return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.75, basis: "calibrated" as const };
            }
            if (q.id === `s1a_instinct__${cards[1]!.cardId}` || q.id === `s1b_corr__${cards[1]!.cardId}`) {
              return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.45, basis: "calibrated" as const };
            }
            if (q.id === `s1a_instinct__${cards[2]!.cardId}` || q.id === `s1b_corr__${cards[2]!.cardId}`) {
              return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.73, basis: "calibrated" as const };
            }
            if (q.id.includes(cards[3]!.cardId)) {
              return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.88, basis: "calibrated" as const };
            }
            return { id: q.id, kind: "verify" as const, value: "no", probability: 0.2, basis: "calibrated" as const };
          }),
        };
      },
    };

    const scanner = new JevScanner({ judgeBackend: backend });
    const res = await scanner.scanCards(cards, SAMPLE_ONTOLOGY);

    expect(res.pinnedConstraints.map((p) => p.cardId)).toEqual([cards[3]!.cardId]);
    expect(res.pinnedConstraints[0]!.truncated).toBe(false);
    expect(res.pinnedConstraints[0]!.text).not.toContain("...");
    expect(res.pinnedConstraints[0]!.text).not.toContain("…");

    // Verify 380-char clamp is lifted and default maxPinTokens = 300 allows >380 chars intact with zero ellipsis
    const longRule =
      "Never run destructive database migrations against production clusters without explicit owner approval, " +
      "and never expose private credentials or message text in commits, logs, test fixtures, or reports; " +
      "always run read-only verification first and keep every worktree strictly isolated from main checkout " +
      "so concurrent agent edits cannot collide across branches or corrupt active build artifacts on disk.";
    expect(longRule.length).toBeGreaterThan(380);
    const longAgentCard = makeSyntheticCard(4, {
      userExcerpts: [
        {
          seq: 140,
          sourceKind: "agent-instructions",
          preview: "Long instructions",
          fullText: `${longRule}\n${longRule.replace("production", "staging")}`,
        },
      ],
      assistantText: "",
    });
    const extracted = extractPinText(longAgentCard);
    expect(extracted).toBeDefined();
    expect(extracted!.text.length).toBeGreaterThan(500);
    expect(extracted!.text).not.toContain("...");
    expect(extracted!.text).not.toContain("…");
  });

  it("unifies JevScanner default maxTotalPinTokens to 1,000 alongside maxPinTokens = 300", async () => {
    // 4 cards each carrying a ~270-token verbatim directive (~1,080 tokens total) -> 3 fit inside 1,000.
    const longClause = "Never deploy or mutate production data without explicit owner signoff; verify backups first. ".repeat(11).trim();
    const cards = Array.from({ length: 4 }, (_, idx) =>
      makeSyntheticCard(idx + 1, {
        userExcerpts: [
          {
            seq: 100 + idx * 10,
            sourceKind: "user",
            preview: `Directive ${idx + 1}`,
            fullText: `Rule-${idx + 1}: ${longClause}`,
          },
        ],
        assistantText: "",
      }),
    );
    const scanner = new JevScanner({
      judgeBackend: {
        id: "pin-cap-jev",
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
        async complete(req) {
          return {
            answers: req.questions.map((q) => {
              if (q.kind === "choose") {
                return { id: q.id, kind: "choose" as const, value: "ep-1", confidence: 0.9, basis: "calibrated" as const, distribution: [0.9, 0.1] };
              }
              return { id: q.id, kind: "verify" as const, value: "yes", probability: 0.92, basis: "calibrated" as const };
            }),
          };
        },
      },
    });
    const res = await scanner.scanCards(cards, SAMPLE_ONTOLOGY);
    const totalTokens = res.pinnedConstraints.reduce((sum, p) => sum + p.tokenCount, 0);
    expect(totalTokens).toBeLessThanOrEqual(1_000);
    expect(res.pinnedConstraints.length).toBeLessThan(4);
    for (const pin of res.pinnedConstraints) {
      expect(pin.text).not.toContain("...");
      expect(pin.text).not.toContain("…");
    }
  });
});
