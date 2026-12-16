/**
 * Step 2 (design/15 Decisions 3 & 6): opt-in extra notes, JEV probes, and H4/H14/H16.
 * Default-off flags must not change resident prompts, wires, or checkpoints.
 */
import { execFileSync } from "node:child_process";
import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";
import { describe, expect, it } from "vitest";

import {
  clearMismatchedPremises,
  isGlobalSafetyPinText,
  mergeExtraNotes,
  parseCheckpoint,
  reflexesCompatible,
  resolveMaxExtraNotesTokens,
  serializeCheckpoint,
  shortenDigestTokens,
} from "../../src/memory/index.js";
import { JevScanner } from "../../src/jev/index.js";
import { OntoCompactOrchestrator } from "../../src/pipeline/orchestrator.js";
import { parseOnto, scanCheckpointInvariants } from "../../packages/dsh-plugin/src/invariants.js";
import {
  buildSpanEvidenceIndex,
  lintAndRepairInstinctEvidence,
  lintTokens,
} from "../../src/projection/scope-lint.js";
import { estimateTextTokens } from "../../src/projection/tokens.js";
import type {
  CheckpointManifest,
  EpisodeRecord,
  ExtraNoteRecord,
  InstinctRecord,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  ProjectedSpan,
  StepCard,
} from "../../src/types.js";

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

function note(over: Partial<ExtraNoteRecord> & { id: string; topic: string; content: string }): ExtraNoteRecord {
  return { lastConfirmedTurn: 1, ...over };
}

function inst(over: Partial<InstinctRecord> & { id: string; trigger: string; reflex: string }): InstinctRecord {
  return { why: "because the session showed it", scope: "session", lastConfirmedTurn: 2, ...over };
}

function card(id: string, seq: number, text: string): StepCard {
  return {
    cardId: id,
    turn: 1,
    step: 1,
    time: 1_700_000_000_000,
    seqRange: { start: seq, end: seq + 2 },
    seqs: [seq, seq + 1, seq + 2],
    userExcerpts: [],
    assistantText: text,
    toolCalls: [],
    ptcDispatches: [],
    toolOutputs: [],
    hasError: false,
    rawTokenCount: 80,
    cardTokenEstimate: 40,
  };
}

describe("H4 / H14 / H16", () => {
  it("keeps 32-hex constants and still collapses 40- and 64-hex digests", () => {
    const key128 = "00112233445566778899aabbccddeeff";
    const sha40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const sha64 = "c3c4f5a6b7d8e9f0123456789abcdef0123456789abcdef0123456789abcdef0";
    expect(key128).toHaveLength(32);
    expect(shortenDigestTokens(`key ${key128} stays`)).toBe(`key ${key128} stays`);
    expect(shortenDigestTokens(`sha ${sha40} end`)).toBe("sha a1b2c3d4e5f6 end");
    expect(shortenDigestTokens(`sha ${sha64} end`)).toBe("sha c3c4f5a6b7d8 end");
  });

  it("treats general engineering opposites as incompatible reflexes", () => {
    expect(reflexesCompatible("load little-endian words", "store big-endian words")).toBe(false);
    expect(reflexesCompatible("keep the unoptimized -O0 binary", "ship the -O2 release build")).toBe(false);
    expect(reflexesCompatible("open the database read-only", "mutate stored rows")).toBe(false);
    expect(reflexesCompatible("enable tracing", "disable tracing")).toBe(false);
    expect(isGlobalSafetyPinText("private tape of the room")).toBe(false);
    expect(isGlobalSafetyPinText("open sqlite mode=ro")).toBe(false);
    expect(isGlobalSafetyPinText("never touch the credential file")).toBe(true);
  });

  it("extracts CJK why tokens so ungrounded clauses are not vacuously kept", () => {
    expect(lintTokens("编译器陷阱")).toEqual(expect.arrayContaining(["编译", "译器", "器陷", "陷阱", "编译器陷阱"]));
    const grounded = "编译器在调试构建里保留了浮点常量";
    const invented = "这是凭空编造的无关理由";
    const seq = 40;
    const cards = [
      card("T01-S01", seq, grounded),
    ];
    const index = buildSpanEvidenceIndex(cards);
    const seqToCard = (s: number) => cards.find((c) => s >= c.seqRange.start && s <= c.seqRange.end);
    const kept = lintAndRepairInstinctEvidence(
      [inst({ id: "I-KEEP", trigger: "When reading /app/src/image.c", reflex: "Keep the decoded gamma", why: grounded, anchorSeq: seq, scope: "repo/env" })],
      seqToCard,
      index,
    );
    expect(kept.result.whyDroppedIds).not.toContain("I-KEEP");
    expect(kept.instincts[0]!.why).toBe(grounded);
    const dropped = lintAndRepairInstinctEvidence(
      [inst({ id: "I-DROP", trigger: "When reading /app/src/image.c", reflex: "Keep the decoded gamma", why: invented, anchorSeq: seq, scope: "repo/env" })],
      seqToCard,
      index,
    );
    expect(dropped.result.whyDroppedIds).toContain("I-DROP");
    expect(dropped.instincts[0]!.why).toBe("");
  });
});

describe("extra notes", () => {
  it("dedups by topic, assigns monotonic ids, and drops the oldest past the token cap", () => {
    const prior = [
      note({ id: "NOTE-01", topic: "gamma table", content: "1.0", lastConfirmedTurn: 1, anchorSeq: 4 }),
      note({ id: "NOTE-02", topic: "round key", content: "k0", lastConfirmedTurn: 2 }),
    ];
    const merged = mergeExtraNotes(
      prior,
      [note({ id: "NOTE-00", topic: "gamma table", content: "1.0 1.25 0.5", anchorSeq: 9 })],
      10_000,
      5,
    );
    expect(merged.map((n) => n.id)).toEqual(["NOTE-01", "NOTE-02"]);
    expect(merged[0]!.content).toBe("1.0 1.25 0.5");
    expect(merged[0]!.lastConfirmedTurn).toBe(5);
    expect(merged[0]!.anchorSeq).toBe(9);
    const capped = mergeExtraNotes(
      [
        note({ id: "NOTE-01", topic: "old", content: "x".repeat(400), lastConfirmedTurn: 1 }),
        note({ id: "NOTE-02", topic: "new", content: "short", lastConfirmedTurn: 9 }),
      ],
      [],
      20,
      9,
    );
    expect(capped.map((n) => n.id)).toEqual(["NOTE-02"]);
    expect(resolveMaxExtraNotesTokens(10_000)).toBe(500);
    expect(resolveMaxExtraNotesTokens(30_000)).toBe(1_500);
    expect(resolveMaxExtraNotesTokens(2_000)).toBe(100);
    expect(resolveMaxExtraNotesTokens(10_000, 200)).toBe(200);
  });

  it("evicts older anchorSeq first on single-turn (turn === 1) tie-breaks regardless of salience", () => {
    const merged = mergeExtraNotes(
      [
        note({
          id: "NOTE-01",
          topic: "older anchored",
          content: "addr 0x12345678 constant 3.14159",
          lastConfirmedTurn: 1,
          anchorSeq: 10,
        }),
        note({
          id: "NOTE-02",
          topic: "unanchored",
          content: "plain note without anchor",
          lastConfirmedTurn: 1,
        }),
        note({
          id: "NOTE-03",
          topic: "newer anchored",
          content: "plain newer note",
          lastConfirmedTurn: 1,
          anchorSeq: 50,
        }),
      ],
      [],
      15,
      1,
    );
    expect(merged.map((n) => n.id)).toEqual(["NOTE-03"]);
  });

  it("round-trips notes, omits them by default, and yields them before open episodes", () => {
    const sha40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        {
          id: "ep-open",
          title: "Open work",
          status: "open",
          summary: "OPEN_SUMMARY_MUST_SURVIVE",
          anchors: ["/app/src/image.c"],
          seqRanges: [{ start: 1, end: 4 }],
          lastUpdatedTurn: 3,
        },
      ],
      instincts: [
        inst({
          id: "INST-01",
          trigger: "When editing /app/src/image.c",
          reflex: "Keep the decoded gamma table",
          scope: "repo/env",
          anchorSeq: 2,
        }),
      ],
      pinnedConstraints: [],
      extraNotes: [
        note({
          id: "NOTE-01",
          topic: "rodata",
          content: `gamma floats plus digest ${sha40}`,
          anchorSeq: 42,
          lastConfirmedTurn: 7,
        }),
      ],
    };
    const off = serializeCheckpoint(manifest, 6_000);
    expect(off.renderedText).not.toContain("## Extra Notes");
    expect(off.manifest.extraNotes).toBeUndefined();
    expect(off.slimManifest?.extraNotes).toBeUndefined();

    const on = serializeCheckpoint(manifest, 6_000, { extraNotes: true });
    expect(on.renderedText).toContain("## Extra Notes");
    expect(on.renderedText).toContain("- NOTE-01 [seq 42] rodata:");
    expect(on.renderedText).not.toContain(sha40);
    expect(on.renderedText.indexOf("## Episodes & Active State")).toBeLessThan(on.renderedText.indexOf("## Extra Notes"));
    const parsed = parseCheckpoint(on.renderedText, { manifest: on.manifestArtifact });
    expect(parsed.manifest.extraNotes).toEqual([
      expect.objectContaining({
        id: "NOTE-01",
        topic: "rodata",
        anchorSeq: 42,
        lastConfirmedTurn: 7,
      }),
    ]);
    expect(parsed.manifest.extraNotes![0]!.content).not.toContain(sha40);

    const bulky = "NOTE_BODY_".repeat(80);
    const pressured = serializeCheckpoint(
      {
        ...manifest,
        extraNotes: [
          note({ id: "NOTE-01", topic: "old", content: bulky, lastConfirmedTurn: 1 }),
          note({ id: "NOTE-02", topic: "new", content: bulky, lastConfirmedTurn: 4 }),
        ],
      },
      estimateTextTokens("OPEN_SUMMARY_MUST_SURVIVE") + 800,
      { extraNotes: true },
    );
    expect(pressured.renderedText).toContain("OPEN_SUMMARY_MUST_SURVIVE");
    expect(pressured.renderedText).toContain("Keep the decoded gamma table");
    expect(pressured.manifest.extraNotes ?? []).toHaveLength(0);
    expect(pressured.renderedText).not.toContain("## Extra Notes");
  });

  it("classifies Extra Notes in both INV scanners and still flags 40-hex leaks", () => {
    const body = [
      "<compacted-summary>",
      "## Episodes & Active State",
      "### ep-1 — Parser (closed; seq 1..2)",
      "Fixed the parser.",
      "## Extra Notes",
      "- NOTE-01 [seq 4] rodata: key aabbccddeeff00112233445566778899aabbccdd",
      "</compacted-summary>",
    ].join("\n");
    const parts = parseOnto(body);
    expect(parts.filter(([, line]) => line.includes("NOTE-01")).map(([unit]) => unit)).toEqual(["extra-notes"]);
    expect(parts.some(([unit]) => unit === "closed-episode-narrative" && unit.includes("NOTE"))).toBe(false);
    const scan = scanCheckpointInvariants(body);
    expect(scan.counts["INV-01"]).toBe(1);
    expect(scan.counts["INV-02"]).toBe(0);
    expect(scan.counts["INV-03"]).toBe(0);
    const py = execFileSync(
      "python3",
      [
        "-c",
        [
          "import sys",
          "sys.path.insert(0, 'tests')",
          "import checkpoint_invariant_scan as s",
          "text = sys.stdin.read()",
          "parts = s.parse_onto(text)",
          "units = [u for u, line in parts if 'NOTE-01' in line]",
          "print(','.join(units))",
        ].join("\n"),
      ],
      { input: body, encoding: "utf8" },
    ).trim();
    expect(py).toBe("extra-notes");
  });
});

describe("JEV probes", () => {
  it("keeps prior notes without a judge and drops absorbed notes in one accounted batch", async () => {
    const prior = [
      note({ id: "NOTE-01", topic: "done", content: "finished table" }),
      note({ id: "NOTE-02", topic: "live", content: "parity equations" }),
    ];
    const heuristic = new JevScanner();
    const kept = await heuristic.evaluateExtraNotesCarryForward(prior, "progress", []);
    expect(kept).toMatchObject({ calls: 0, questions: 0, notes: prior });
    const empty = await heuristic.evaluateExtraNotesCarryForward([], "progress", []);
    expect(empty.calls).toBe(0);

    const seen: string[] = [];
    const backend: JudgeBackend = {
      id: "notes",
      capabilities: CAPS,
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        seen.push(...req.questions.map((q) => q.id));
        return {
          answers: req.questions.map((q) => ({
            id: q.id,
            kind: "verify" as const,
            value: q.id.endsWith("NOTE-02") ? "yes" : "no",
            probability: q.id.endsWith("NOTE-02") ? 0.8 : 0.2,
            basis: "calibrated" as const,
          })),
          usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14 },
          model: "judge-test",
        };
      },
    };
    const scanner = new JevScanner({ judgeBackend: backend });
    const res = await scanner.evaluateExtraNotesCarryForward(prior, "new episode", [card("T01-S01", 1, "tail")]);
    expect(seen).toEqual(["note_keep__NOTE-01", "note_keep__NOTE-02"]);
    expect(res.notes.map((n) => n.id)).toEqual(["NOTE-02"]);
    expect(res.calls).toBe(1);
    expect(res.questions).toBe(2);
    expect(res.usage).toMatchObject({ inputTokens: 11, outputTokens: 3, totalTokens: 14, reportedCalls: 1 });
  });

  it("reopens an unverified closure and keeps a verified one", async () => {
    const episodes: EpisodeRecord[] = [
      {
        id: "ep-a",
        title: "A",
        status: "closed",
        summary: "PRE_DECAY_A",
        anchors: [],
        seqRanges: [{ start: 1, end: 3 }],
        lastUpdatedTurn: 1,
      },
      {
        id: "ep-b",
        title: "B",
        status: "closed",
        summary: "PRE_DECAY_B",
        anchors: [],
        seqRanges: [{ start: 4, end: 6 }],
        lastUpdatedTurn: 1,
      },
    ];
    const buckets = new Map<string, string[]>([
      ["ep-a", ["T01-S01"]],
      ["ep-b", ["T01-S02"]],
    ]);
    const cards = new Map<string, StepCard>([
      ["T01-S01", card("T01-S01", 1, "still failing")],
      ["T01-S02", card("T01-S02", 4, "verified")],
    ]);
    const backend: JudgeBackend = {
      id: "close",
      capabilities: CAPS,
      async complete(req): Promise<JudgeBackendResponse> {
        expect(req.questions.every((q) => q.kind === "choose")).toBe(true);
        expect(estimateTextTokens(JSON.stringify(req.state))).toBeLessThanOrEqual(24_000);
        return {
          answers: req.questions.map((q) => ({
            id: q.id,
            kind: "choose" as const,
            value: q.id.endsWith("ep-b") ? "verified_complete" : "in_progress_or_failing",
            confidence: q.id.endsWith("ep-b") ? 0.91 : 0.88,
            basis: "calibrated" as const,
          })),
          usage: { inputTokens: 5, outputTokens: 2 },
        };
      },
    };
    const scanner = new JevScanner({ judgeBackend: backend, jevProbes: { closureVerification: true } });
    const res = await scanner.verifyEpisodeClosures(episodes, cards, buckets);
    expect(res.calls).toBe(1);
    expect(res.questions).toBe(2);
    const byId = new Map(res.decisions.map((d) => [d.id, d]));
    expect(byId.get("ep-a")!.verdict).toBe("in_progress_or_failing");
    expect(byId.get("ep-b")!.confidence).toBeGreaterThanOrEqual(0.7);
  });

  it("flags technical cards without feeding pin or instinct selection", async () => {
    const tech = card("T01-S01", 10, "decoded rodata float 1.25 at 0x80001234");
    const plain = card("T01-S02", 20, "edited the readme");
    const ontology = {
      episodes: [{ id: "ep-1", title: "Work", inclusionCriteria: "the work", status: "open" as const }],
      priorEpisodeUpdates: [],
      instinctGuidance: "none",
      cacheState: "cold" as const,
    };
    const recorded: string[][] = [];
    const backend: JudgeBackend = {
      id: "tech",
      capabilities: CAPS,
      async complete(req): Promise<JudgeBackendResponse> {
        recorded.push(req.questions.map((q) => q.id));
        return {
          answers: req.questions.map((q) => {
            if (q.kind === "rate") {
              return { id: q.id, kind: "rate" as const, value: "high", basis: "calibrated" as const };
            }
            if (q.kind === "choose") {
              return { id: q.id, kind: "choose" as const, value: "ep-1", confidence: 0.9, basis: "calibrated" as const };
            }
            const prob = q.id.startsWith("s1b_tech__T01-S01") ? 0.92 : 0.1;
            return { id: q.id, kind: "verify" as const, value: prob >= 0.7 ? "yes" : "no", probability: prob, basis: "calibrated" as const };
          }),
        };
      },
    };
    const off = new JevScanner({ judgeBackend: backend });
    recorded.length = 0;
    const offScan = await off.scanCards([tech, plain], ontology);
    expect(recorded.some((ids) => ids.some((id) => id.startsWith("s1b_tech__")))).toBe(false);
    for (const cls of offScan.stage1B.values()) expect(cls.technicalAnchorProb).toBeUndefined();

    recorded.length = 0;
    const on = new JevScanner({ judgeBackend: backend, jevProbes: { technicalAnchor: true } });
    const onScan = await on.scanCards([tech, plain], ontology);
    expect(recorded.some((ids) => ids.includes("s1b_tech__T01-S01"))).toBe(true);
    const techCls = onScan.stage1B.get("T01-S01")!;
    const plainCls = onScan.stage1B.get("T01-S02")!;
    expect(techCls.technicalAnchorProb).toBeGreaterThanOrEqual(0.7);
    expect(plainCls.technicalAnchorProb).toBeLessThan(0.7);
    expect(techCls.isHardConstraintPin).toBe(plainCls.isHardConstraintPin);
    expect(techCls.isInstinctBearing).toBe(plainCls.isInstinctBearing);
  });

  it("replaces T4 consolidation, drops platitudes, merges same_rule pairs, and clears a bad premise", async () => {
    const platitude = inst({
      id: "INST-C1-01",
      trigger: "When writing code in general",
      reflex: "Be careful and write clean code",
      scope: "session",
    });
    const userRule = inst({
      id: "INST-C1-02",
      trigger: "When pushing /app",
      reflex: "Never push without the stated review",
      scope: "user",
      anchorSeq: 10,
    });
    const left = inst({
      id: "INST-C1-03",
      trigger: "When decoding the gamma table in /app/src/image.c",
      reflex: "Record float 1.25 from the table",
      appliesWhile: "table still at 0x8000",
      recheckWhen: "layout changes",
      scope: "repo/env",
      anchorSeq: 12,
    });
    const right = inst({
      id: "INST-C1-04",
      trigger: "When decoding gamma table values in /app/src/image.c",
      reflex: "Record float 1.25 from that table",
      appliesWhile: "unrelated host gate",
      scope: "repo/env",
      anchorSeq: 13,
    });
    const backend: JudgeBackend = {
      id: "cons",
      capabilities: CAPS,
      async complete(req): Promise<JudgeBackendResponse> {
        return {
          answers: req.questions.map((q) => {
            if (q.id.startsWith("learn__")) {
              const low = q.id.endsWith("INST-C1-01");
              return { id: q.id, kind: "verify" as const, probability: low ? 0.1 : 0.9, basis: "calibrated" as const };
            }
            if (q.id.startsWith("same__")) {
              const pair = q.id.includes("INST-C1-03") && q.id.includes("INST-C1-04");
              return { id: q.id, kind: "verify" as const, probability: pair ? 0.9 : 0.1, basis: "calibrated" as const };
            }
            return { id: q.id, kind: "verify" as const, probability: 0.2, basis: "calibrated" as const };
          }),
          usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
        };
      },
    };
    const scanner = new JevScanner({ judgeBackend: backend, jevProbes: { instinctConsolidation: true } });
    const evidenceById = new Map<string, string>([
      ["INST-C1-01", "[T01-S01] seq=10..10 ASSISTANT: Always write clean code."],
      ["INST-C1-03", "[T01-S03] seq=12..12 OUT: ELF header shows big-endian MIPS."],
      ["INST-C1-04", "[T01-S04] seq=13..13 OUT: Verified big-endian byte order on binary."],
    ]);
    const jev = await scanner.evaluateInstinctConsolidation(
      [platitude, userRule, left, right],
      new Set(),
      evidenceById,
    );
    expect("unavailable" in jev).toBe(false);
    if ("unavailable" in jev) return;
    expect(jev.kept.map((i) => i.id)).not.toContain("INST-C1-01");
    expect(jev.kept.map((i) => i.id)).toContain("INST-C1-02");
    expect(jev.calls).toBe(1);
    expect(jev.questions).toBeGreaterThan(0);
    expect(jev.questions).toBeLessThanOrEqual(128);
    const mergedGroup = jev.groups.find((g) => g.includes("INST-C1-03") && g.includes("INST-C1-04"));
    expect(mergedGroup).toBeDefined();
    const cleared = clearMismatchedPremises(
      jev.kept.filter((i) => i.id !== "INST-C1-04"),
      jev.groups,
      jev.premiseProbs,
    );
    const survivor = cleared.find((i) => i.id === "INST-C1-03");
    expect(survivor?.appliesWhile).toBeUndefined();
    expect(survivor?.recheckWhen).toBeUndefined();
  });
});

describe("orchestrator wiring stays default-neutral", () => {
  function span(): ProjectedSpan {
    const text = "Keep gamma 1.25 from /app/src/image.c";
    const one = card("T01-S01", 10, text);
    one.userExcerpts = [
      { seq: 10, sourceKind: "user", preview: "Inspect /app/src/image.c", fullText: "Inspect /app/src/image.c" },
    ];
    one.cardTokenEstimate = 90;
    one.rawTokenCount = 400;
    return {
      sessionId: "sess-step2",
      delegationDepth: 0,
      span: { start: 10, end: 12 },
      cards: [one],
      turnOutline: [
        {
          turn: 1,
          startTime: 1_700_000_000_000,
          endTime: 1_700_000_010_000,
          seqRange: { start: 10, end: 12 },
          stepCount: 1,
          userExcerpt: "Inspect /app/src/image.c",
          toolNames: [],
          ptcToolNames: [],
          errorCount: 0,
          assistantClosing: "noted",
        },
      ],
      shadowedRouteTokenCount: 20_000,
      shadowedSeqs: [10, 11, 12],
      liveSurfacePrefix: [
        {
          seq: 10,
          type: "user/message",
          message: { role: "user", content: [{ type: "text", text: "Inspect /app/src/image.c" }] },
          tokenCount: 20,
        },
      ],
      lastActivityTime: 1_700_000_000_000,
      priorCheckpointText: [
        "<compacted-summary>",
        "## Extra Notes",
        "- NOTE-01 old: stale constant",
        "</compacted-summary>",
      ].join("\n"),
      priorCheckpointManifest: {
        schemaVersion: 2,
        manifest: {
          schemaVersion: 2,
          episodes: [],
          instincts: [],
          pinnedConstraints: [],
          extraNotes: [{ id: "NOTE-01", lastConfirmedTurn: 1 }],
        },
      },
    };
  }

  function coldLlm(calls: LlmGenerateRequest[]): LlmClient {
    return {
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        calls.push(req);
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-1", title: "Gamma", inclusionCriteria: "gamma table", status: "closed" }],
              priorEpisodeUpdates: [],
              instinctGuidance: "keep constants",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          return {
            text: JSON.stringify({
              title: "Gamma",
              status: "closed",
              summary: "PRE_DECAY gamma 1.25 still unverified",
              anchors: ["/app/src/image.c"],
              extraNotes: [{ topic: "gamma", content: "float 1.25", anchorSeq: 11 }],
            }),
          };
        }
        if (req.purpose === "pass2-consolidate") {
          return { text: JSON.stringify({ groups: [] }) };
        }
        return {
          text: JSON.stringify({
            instincts: [
              {
                id: "INST-01",
                scope: "session",
                trigger: "When writing code in general",
                reflex: "Be careful and write clean code",
                why: "style",
                anchorSeq: 11,
              },
              {
                id: "INST-02",
                scope: "repo/env",
                trigger: "When decoding /app/src/image.c",
                reflex: "Record float 1.25",
                why: "the table says 1.25",
                anchorSeq: 11,
                appliesWhile: "wrong host",
              },
            ],
          }),
        };
      },
    };
  }

  function judge(): JudgeBackend {
    return {
      id: "wire",
      capabilities: CAPS,
      async complete(req): Promise<JudgeBackendResponse> {
        return {
          answers: req.questions.map((q) => {
            if (q.kind === "rate") return { id: q.id, kind: "rate" as const, value: "high", basis: "calibrated" as const };
            if (q.id.startsWith("close__")) {
              return { id: q.id, kind: "choose" as const, value: "in_progress_or_failing", confidence: 0.95, basis: "calibrated" as const };
            }
            if (q.id.startsWith("s1b_ep__")) {
              return { id: q.id, kind: "choose" as const, value: "ep-1", confidence: 0.9, basis: "calibrated" as const };
            }
            if (q.id.startsWith("note_keep__")) {
              return { id: q.id, kind: "verify" as const, probability: 0.1, basis: "calibrated" as const };
            }
            const instruction = typeof q.instruction === "string" ? q.instruction : "";
            if (q.id.startsWith("learn__")) {
              return {
                id: q.id,
                kind: "verify" as const,
                probability: instruction.includes("writing code in general") ? 0.05 : 0.9,
                basis: "calibrated" as const,
              };
            }
            if (q.id.startsWith("prem__")) {
              return { id: q.id, kind: "verify" as const, probability: 0.1, basis: "calibrated" as const };
            }
            const prob = q.id.startsWith("s1b_tech__") ? 0.93 : q.id.startsWith("s1a_instinct__") || q.id.startsWith("s1b_corr__") ? 0.9 : 0.2;
            return { id: q.id, kind: "verify" as const, probability: prob, basis: "calibrated" as const };
          }),
          usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
        };
      },
    };
  }

  it("leaves pass2 prompts untouched unless extraNotes is on, and wires probes", async () => {
    const plainCalls: LlmGenerateRequest[] = [];
    const plain = new OntoCompactOrchestrator({
      policy: { coldWakeTimeoutMs: 30_000, hotFallbackWorkBudgetMs: 60_000 },
      primaryLlm: coldLlm([]),
      coldLlm: coldLlm(plainCalls),
      judgeBackend: judge(),
    });
    await plain.compact(span(), { cacheState: "cold" });
    const plainEpisode = plainCalls.find((c) => c.purpose === "pass2-episode")!;
    const plainText = JSON.stringify(plainEpisode);
    expect(plainText).not.toContain("EXTRA NOTES");
    expect(plainText).not.toContain("extraNotes");
    expect(plainCalls.some((c) => c.purpose === "pass2-consolidate")).toBe(true);

    const probeCalls: LlmGenerateRequest[] = [];
    const probed = new OntoCompactOrchestrator({
      policy: {
        coldWakeTimeoutMs: 30_000,
        hotFallbackWorkBudgetMs: 60_000,
        extraNotes: true,
        jevProbes: { closureVerification: true, technicalAnchor: true, instinctConsolidation: true },
      },
      primaryLlm: coldLlm([]),
      coldLlm: coldLlm(probeCalls),
      judgeBackend: judge(),
    });
    const result = await probed.compact(span(), { cacheState: "cold" });
    const episodePrompt = JSON.stringify(probeCalls.find((c) => c.purpose === "pass2-episode"));
    expect(episodePrompt).toContain("EXTRA NOTES");
    expect(episodePrompt).toContain("[verified-fact]");
    expect(probeCalls.some((c) => c.purpose === "pass2-consolidate")).toBe(false);
    expect(result.checkpoint.renderedText).toContain("## Extra Notes");
    expect(result.checkpoint.renderedText).toContain("float 1.25");
    expect(result.checkpoint.renderedText).not.toContain("stale constant");
    expect(result.checkpoint.manifest.episodes.some((ep) => ep.status === "closed" && ep.summary.includes("PRE_DECAY"))).toBe(false);
    expect(result.scan.stats.totalCalls).toBeGreaterThan(0);
    expect(result.scan.stats.usage?.totalTokens).toBeGreaterThan(0);
    expect(result.diagnosticReceipt.jevCalibration.usage?.reportedCalls).toBeGreaterThan(0);
  });
});
