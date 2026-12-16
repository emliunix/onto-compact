/**
 * Calibrated JEV witness-in-state batches for bipartite user-spec conflict detection
 * and blocked Working-Fact belief revision (`design/18`).
 */
import type { JudgeAnswer, JudgeBackend, JudgeBackendRequest, JudgeQuestion } from "deepclause-sdk";
import { describe, expect, it } from "vitest";

import {
  JEV_MAX_STATE_TOKENS,
  JEV_SAFE_STATE_TOKEN_BUDGET,
  JevScanner,
} from "../../src/jev/index.js";
import { estimateTextTokens } from "../../src/projection/tokens.js";
import type {
  InstinctRecord,
  WorkingFactCandidatePair,
  WorkingFactCluster,
  WorkingFactRecord,
  WorkingFactRevisionAction,
} from "../../src/types.js";

function capabilities(calibrated: boolean): JudgeBackend["capabilities"] {
  return {
    calibrated,
    probability: true,
    confidence: true,
    independentQuestions: true,
    batch: true,
    structuredCriteria: true,
    maxQuestions: 128,
    maxOptions: 255,
    maxLevels: 10,
    stateTokenBudget: 32_000,
  };
}

function instinct(
  over: Partial<InstinctRecord> & { id: string; scope: InstinctRecord["scope"] },
): InstinctRecord {
  return {
    trigger: over.trigger ?? `trigger ${over.id}`,
    reflex: over.reflex ?? `reflex ${over.id}`,
    why: over.why ?? `why ${over.id}`,
    lastConfirmedTurn: 1,
    ...over,
  };
}

function fact(
  over: Partial<WorkingFactRecord> & { id: string; claim: string },
): WorkingFactRecord {
  return {
    subject: over.subject ?? over.id,
    kind: "value",
    epistemicStatus: "verified",
    sourceSeq: 1,
    lastConfirmedTurn: 1,
    ...over,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("expected JSON object");
  }
  return value as Record<string, unknown>;
}

function recordingBackend(
  calibrated: boolean,
  answer: (question: JudgeQuestion, request: JudgeBackendRequest) => JudgeAnswer,
): { backend: JudgeBackend; requests: JudgeBackendRequest[] } {
  const requests: JudgeBackendRequest[] = [];
  const backend: JudgeBackend = {
    id: "design18-mock",
    capabilities: capabilities(calibrated),
    async complete(request) {
      requests.push(request);
      return {
        model: "jev-mock",
        usage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 },
        answers: request.questions.map((question) => answer(question, request)),
      };
    },
  };
  return { backend, requests };
}

describe("evaluateUserSpecConflicts", () => {
  const verified = instinct({
    id: "INST-USER-L2",
    scope: "user",
    anchorSeq: 9,
    trigger: "a path-traced image is accepted",
    reflex: "require normalized L2 >= 0.99",
    why: "the user stated the acceptance bar",
    exactRefs: ["USER_SPEC_REF_LEAK"],
  });
  const byteForByte = instinct({
    id: "INST-BYTE",
    scope: "session",
    anchorSeq: 251,
    trigger: "comparing the rendered image",
    reflex: "demand byte-for-byte equality",
    exactRefs: ["CANDIDATE_REF_LEAK"],
  });
  const orthogonal = instinct({
    id: "INST-ORTH",
    scope: "repo/env",
    anchorSeq: 40,
    trigger: "building inside /app/renderer",
    reflex: "use the repo toolchain pin",
  });
  const below = instinct({
    id: "INST-LOW",
    scope: "session",
    anchorSeq: 80,
    trigger: "logging the sample count",
    reflex: "print the sample count next to the image",
  });
  const atThreshold = instinct({
    id: "INST-HIGH",
    scope: "session",
    anchorSeq: 90,
    trigger: "checking the image",
    reflex: "reject anything short of exact pixel equality",
  });
  const probabilities: Record<string, number> = {
    "user_conflict__INST-BYTE": 0.88,
    "user_conflict__INST-ORTH": 0.12,
    "user_conflict__INST-LOW": 0.74,
    "user_conflict__INST-HIGH": 0.75,
  };

  function verifiedList(): InstinctRecord[] {
    return [verified];
  }

  function candidateList(): InstinctRecord[] {
    return [byteForByte, orthogonal, below, atThreshold];
  }

  it("drops candidates at probability >= 0.75 and keeps the orthogonal and sub-threshold ones", async () => {
    const { backend, requests } = recordingBackend(true, (question) => ({
      id: question.id,
      kind: "verify",
      value: (probabilities[question.id] ?? 0) >= 0.75 ? "yes" : "no",
      probability: probabilities[question.id] ?? 0,
      basis: "calibrated",
    }));
    const scanner = new JevScanner({ judgeBackend: backend });
    const result = await scanner.evaluateUserSpecConflicts(verifiedList(), candidateList());
    expect("unavailable" in result).toBe(false);
    if ("unavailable" in result) return;

    expect(requests).toHaveLength(1);
    expect(result.calls).toBe(1);
    expect(result.questions).toBe(4);
    expect(result.droppedIds).toEqual(["INST-BYTE", "INST-HIGH"]);
    expect(result.kept.map((item) => item.id)).toEqual(["INST-ORTH", "INST-LOW"]);
    expect(result.decisions.map((decision) => [decision.id, decision.probability, decision.dropped])).toEqual([
      ["INST-BYTE", 0.88, true],
      ["INST-ORTH", 0.12, false],
      ["INST-LOW", 0.74, false],
      ["INST-HIGH", 0.75, true],
    ]);
    expect(result.usage).toEqual({
      inputTokens: 11,
      outputTokens: 5,
      totalTokens: 16,
      reportedCalls: 1,
      model: "jev-mock",
    });
    expect(byteForByte.scope).toBe("session");
    expect(result.kept[0]).not.toBe(orthogonal);

    const request = requests[0]!;
    expect(request.questions.map((question) => question.id)).toEqual([
      "user_conflict__INST-BYTE",
      "user_conflict__INST-ORTH",
      "user_conflict__INST-LOW",
      "user_conflict__INST-HIGH",
    ]);
    expect(request.questions.every((question) => question.kind === "verify")).toBe(true);
    expect(request.questions[0]!.instruction).toContain("byte-for-byte");
    expect(request.questions[0]!.instruction).toContain("0.99");

    const state = asRecord(request.state);
    expect(Object.keys(state).sort()).toEqual(["candidates", "verifiedUserSpecs"]);
    const specs = state["verifiedUserSpecs"] as Array<Record<string, unknown>>;
    const candidates = state["candidates"] as Array<Record<string, unknown>>;
    expect(specs.map((row) => row["id"])).toEqual(["INST-USER-L2"]);
    expect(Object.keys(specs[0]!).sort()).toEqual(["anchorSeq", "id", "reflex", "trigger", "why"]);
    expect(candidates.map((row) => row["scope"])).toEqual(["session", "repo/env", "session", "session"]);
    expect(Object.keys(candidates[0]!).sort()).toEqual([
      "anchorSeq",
      "id",
      "reflex",
      "scope",
      "trigger",
      "why",
    ]);
    const serialized = JSON.stringify(request.state);
    expect(serialized).not.toContain("USER_SPEC_REF_LEAK");
    expect(serialized).not.toContain("CANDIDATE_REF_LEAK");
    expect(estimateTextTokens(serialized)).toBeLessThanOrEqual(JEV_MAX_STATE_TOKENS);
  });

  it("performs zero JEV calls when either side is empty", async () => {
    let calls = 0;
    const backend: JudgeBackend = {
      id: "design18-empty",
      capabilities: capabilities(true),
      async complete() {
        calls += 1;
        throw new Error("JEV must not be called");
      },
    };
    const scanner = new JevScanner({ judgeBackend: backend });
    const noVerified = await scanner.evaluateUserSpecConflicts([], candidateList());
    const noCandidates = await scanner.evaluateUserSpecConflicts(verifiedList(), []);
    expect(calls).toBe(0);
    for (const result of [noVerified, noCandidates]) {
      expect("unavailable" in result).toBe(false);
      if ("unavailable" in result) continue;
      expect(result.calls).toBe(0);
      expect(result.questions).toBe(0);
      expect(result.droppedIds).toEqual([]);
    }
    if ("unavailable" in noVerified) return;
    expect(noVerified.kept.map((item) => item.id)).toEqual(candidateList().map((item) => item.id));
    if ("unavailable" in noCandidates) return;
    expect(noCandidates.kept).toEqual([]);
  });

  it("reports unavailable when the backend is missing or not calibrated", async () => {
    const missing = await new JevScanner().evaluateUserSpecConflicts(verifiedList(), candidateList());
    expect(missing).toEqual({
      unavailable: true,
      reason: "No JEV judgeBackend configured",
    });

    let calls = 0;
    const uncalibrated: JudgeBackend = {
      id: "design18-uncalibrated",
      capabilities: capabilities(false),
      async complete() {
        calls += 1;
        throw new Error("uncalibrated backend must not be called");
      },
    };
    const result = await new JevScanner({ judgeBackend: uncalibrated }).evaluateUserSpecConflicts(
      verifiedList(),
      candidateList(),
    );
    expect(calls).toBe(0);
    expect(result).toEqual({
      unavailable: true,
      reason: "JEV judgeBackend is not calibrated",
    });
  });
});

describe("evaluateWorkingFactBeliefRevision", () => {
  function choose(value: WorkingFactRevisionAction, confidence: number): JudgeAnswer {
    return { id: "unused", kind: "choose", value, confidence, basis: "calibrated" };
  }

  it("labels each relation and collapses confidence below 0.70 to independent", async () => {
    const pairs: WorkingFactCandidatePair[] = [
      { olderId: "OLD-SUP", newerId: "NEW-SUP" },
      { olderId: "OLD-DUP", newerId: "NEW-DUP" },
      { olderId: "OLD-CON", newerId: "NEW-CON" },
      { olderId: "OLD-IND", newerId: "NEW-IND" },
      { olderId: "OLD-LOW", newerId: "NEW-LOW" },
      { olderId: "OLD-EDGE", newerId: "NEW-EDGE" },
    ];
    const facts = pairs.flatMap((pair) => [
      fact({ id: pair.olderId, subject: pair.olderId, claim: `older ${pair.olderId}`, sourceSeq: 10 }),
      fact({ id: pair.newerId, subject: pair.newerId, claim: `newer ${pair.newerId}`, sourceSeq: 20 }),
    ]);
    const scripted = new Map<string, JudgeAnswer>([
      ["NEW-SUP", choose("supersedes", 0.91)],
      ["NEW-DUP", choose("redundant_duplicate", 0.8)],
      ["NEW-CON", choose("contradicts", 0.77)],
      ["NEW-IND", choose("independent", 0.95)],
      ["NEW-LOW", choose("supersedes", 0.69)],
      ["NEW-EDGE", choose("contradicts", 0.7)],
    ]);
    const { backend, requests } = recordingBackend(true, (question) => {
      const matched = [...scripted.entries()].find(([id]) => question.id.includes(id));
      if (matched === undefined) throw new Error(`unexpected question ${question.id}`);
      return { ...matched[1], id: question.id };
    });
    const result = await new JevScanner({ judgeBackend: backend }).evaluateWorkingFactBeliefRevision(
      facts,
      pairs,
    );

    expect(requests).toHaveLength(1);
    expect(result.calls).toBe(1);
    expect(result.questions).toBe(6);
    expect(result.pairsConsidered).toBe(6);
    expect(result.decisions).toEqual([
      { olderId: "OLD-SUP", newerId: "NEW-SUP", action: "supersedes", confidence: 0.91 },
      { olderId: "OLD-DUP", newerId: "NEW-DUP", action: "redundant_duplicate", confidence: 0.8 },
      { olderId: "OLD-CON", newerId: "NEW-CON", action: "contradicts", confidence: 0.77 },
      { olderId: "OLD-IND", newerId: "NEW-IND", action: "independent", confidence: 0.95 },
      { olderId: "OLD-LOW", newerId: "NEW-LOW", action: "independent", confidence: 0.69 },
      { olderId: "OLD-EDGE", newerId: "NEW-EDGE", action: "contradicts", confidence: 0.7 },
    ]);
    expect(result.usage).toEqual({
      inputTokens: 11,
      outputTokens: 5,
      totalTokens: 16,
      reportedCalls: 1,
      model: "jev-mock",
    });
    const question = requests[0]!.questions[0]!;
    expect(question.kind).toBe("choose");
    expect(question.options?.map((option) => option.id)).toEqual([
      "supersedes",
      "redundant_duplicate",
      "contradicts",
      "independent",
    ]);
    expect(question.instruction).toContain("functional update");
    expect(question.instruction).toContain("restates");
    expect(question.instruction).toContain("incompatible values");
    expect(question.instruction).toContain("distinct");
  });

  it("caps adjudication at the top 24 overlapping pairs and witnesses only their facts", async () => {
    const pairs: WorkingFactCandidatePair[] = Array.from({ length: 30 }, (_, index) => ({
      olderId: `F${index}`,
      newerId: `F${index + 1}`,
      overlapScore: index,
    }));
    const facts: WorkingFactRecord[] = [
      ...Array.from({ length: 31 }, (_, index) =>
        fact({
          id: `F${index}`,
          subject: `sphere-${index}`,
          claim: index === 6 ? "center (0,-0.5,-5)" : `claim ${index}`,
          sourceSeq: index,
          ...(index === 6
            ? { location: "/src/image.c:1-42", verifyHandle: "VERIFY_HANDLE_LEAK" }
            : {}),
        }),
      ),
      fact({
        id: "F-BYSTANDER",
        subject: "unused sphere",
        claim: "BYSTANDER_CLAIM_ZZZ",
        sourceSeq: 99,
        verifyHandle: "BYSTANDER_HANDLE",
      }),
    ];
    const { backend, requests } = recordingBackend(true, (question) => ({
      id: question.id,
      kind: "choose",
      value: "independent",
      confidence: 0.9,
      basis: "calibrated",
    }));
    const result = await new JevScanner({ judgeBackend: backend }).evaluateWorkingFactBeliefRevision(
      facts,
      pairs,
    );

    expect(result.calls).toBe(1);
    expect(result.questions).toBe(24);
    expect(result.pairsConsidered).toBe(24);
    expect(result.decisions).toHaveLength(24);
    expect(result.decisions.every((decision) => decision.action === "independent")).toBe(true);

    const state = asRecord(requests[0]!.state);
    const witnessed = state["facts"] as Array<Record<string, unknown>>;
    const sentPairs = state["pairs"] as Array<Record<string, unknown>>;
    const factIds = witnessed.map((row) => row["id"]);
    expect(sentPairs).toHaveLength(24);
    expect(factIds).not.toContain("F0");
    expect(factIds).not.toContain("F-BYSTANDER");
    expect(factIds).toContain("F6");
    expect(factIds).toContain("F30");
    expect(witnessed.find((row) => row["id"] === "F6")).toMatchObject({
      subject: "sphere-6",
      kind: "value",
      claim: "center (0,-0.5,-5)",
      epistemicStatus: "verified",
      sourceSeq: 6,
      location: "/src/image.c:1-42",
    });
    const serialized = JSON.stringify(requests[0]!.state);
    expect(serialized).not.toContain("BYSTANDER_CLAIM_ZZZ");
    expect(serialized).not.toContain("VERIFY_HANDLE_LEAK");
    expect(serialized).not.toContain("BYSTANDER_HANDLE");
    expect(estimateTextTokens(serialized)).toBeLessThanOrEqual(JEV_SAFE_STATE_TOKEN_BUDGET);
    expect(estimateTextTokens(serialized)).toBeLessThanOrEqual(JEV_MAX_STATE_TOKENS);
    const sentNewer = new Set(sentPairs.map((pair) => pair["newerId"]));
    expect(sentNewer.has("F1")).toBe(false);
    expect(sentNewer.has("F30")).toBe(true);
  });

  it("performs zero JEV calls when there are no pairs", async () => {
    let calls = 0;
    const backend: JudgeBackend = {
      id: "design18-no-pairs",
      capabilities: capabilities(true),
      async complete() {
        calls += 1;
        throw new Error("JEV must not be called");
      },
    };
    const result = await new JevScanner({ judgeBackend: backend }).evaluateWorkingFactBeliefRevision(
      [fact({ id: "F1", claim: "center (0,-1,-5)" })],
      [],
    );
    expect(calls).toBe(0);
    expect(result).toEqual({
      decisions: [],
      calls: 0,
      questions: 0,
      latencyMs: 0,
      pairsConsidered: 0,
    });
  });

  it("keeps a single oversized claim inside the witness budget", async () => {
    const marker = "MIDDLE_SECRET_SHOULD_CLIP";
    const claimText = `${"x".repeat(80_000)}${marker}${"y".repeat(80_000)}`;
    const { backend, requests } = recordingBackend(true, (question) => ({
      id: question.id,
      kind: "choose",
      value: "supersedes",
      confidence: 0.93,
      basis: "calibrated",
    }));
    const result = await new JevScanner({ judgeBackend: backend }).evaluateWorkingFactBeliefRevision(
      [
        fact({ id: "OLD", claim: "center (0,-1,-5)", sourceSeq: 4, location: "/src/scene.c" }),
        fact({ id: "NEW", claim: claimText, sourceSeq: 18 }),
        fact({ id: "OTHER", claim: "BYSTANDER_CLAIM_ZZZ", sourceSeq: 3 }),
      ],
      [{ olderId: "OLD", newerId: "NEW", overlapScore: 0.8, sharedTokens: ["center"] }],
    );
    expect(result.calls).toBe(1);
    expect(result.decisions).toEqual([
      { olderId: "OLD", newerId: "NEW", action: "supersedes", confidence: 0.93 },
    ]);
    const serialized = JSON.stringify(requests[0]!.state);
    const state = asRecord(requests[0]!.state);
    const ids = (state["facts"] as Array<Record<string, unknown>>).map((row) => row["id"]);
    expect(ids).toEqual(["OLD", "NEW"]);
    expect(serialized).not.toContain(marker);
    expect(serialized).not.toContain("BYSTANDER_CLAIM_ZZZ");
    expect(estimateTextTokens(serialized)).toBeLessThanOrEqual(JEV_SAFE_STATE_TOKEN_BUDGET);
    expect(estimateTextTokens(serialized)).toBeLessThanOrEqual(JEV_MAX_STATE_TOKENS);
  });
});

describe("evaluateWorkingFactClusterRevision (design/25 listwise cluster probe)", () => {
  it("dispatches one listwise JEV call per cluster sorted chronologically by seq with epistemicStatus and editStale flags", async () => {
    const cluster: WorkingFactCluster = {
      clusterId: "CL-F1",
      members: [
        // Intentionally unsorted input order to prove probe sorts chronologically by seq
        {
          fact: fact({
            id: "F3",
            subject: "scene:sphere",
            claim: "sphere_center=(0,-0.25,-5)",
            epistemicStatus: "derived",
            sourceSeq: 90,
          }),
          editStale: false,
        },
        {
          fact: fact({
            id: "F1",
            subject: "orig:sphere",
            claim: "sphere_center=(0,-1,-5)",
            epistemicStatus: "measured",
            sourceSeq: 20,
            location: "/app/scene.c:10",
          }),
          editStale: true,
          staleWitnessSeq: 50,
          staleWitnessSummary: "edit(/app/scene.c)",
        },
        {
          fact: fact({
            id: "F2",
            subject: "scene:sphere_v2",
            claim: "sphere_center=(0,-0.5,-5)",
            epistemicStatus: "verified",
            sourceSeq: 40,
          }),
          editStale: true,
          staleWitnessSeq: 50,
        },
      ],
      pairs: [
        { olderId: "F1", newerId: "F2" },
        { olderId: "F2", newerId: "F3" },
      ],
    };

    const { backend, requests } = recordingBackend(true, (question) => ({
      id: question.id,
      kind: "choose",
      value: "single_winner__F3__post_edit_update",
      confidence: 0.91,
      basis: "calibrated",
    }));

    const result = await new JevScanner({ judgeBackend: backend }).evaluateWorkingFactClusterRevision(
      cluster,
    );
    expect(requests).toHaveLength(1);
    expect(result.calls).toBe(1);
    expect(result.questions).toBe(1);
    expect(result.clustersConsidered).toBe(1);
    expect(result.decisions).toEqual([
      {
        clusterId: "CL-F1",
        outcome: "single_winner",
        winnerId: "F3",
        defeatReason: "post-edit update",
        confidence: 0.91,
      },
    ]);

    const state = asRecord(requests[0]!.state);
    const witnessed = state["facts"] as Array<Record<string, unknown>>;
    expect(witnessed.map((w) => w["id"])).toEqual(["F1", "F2", "F3"]);
    expect(witnessed[0]).toMatchObject({
      id: "F1",
      epistemicStatus: "measured",
      sourceSeq: 20,
      editStale: true,
      staleWitnessSeq: 50,
    });
    expect(witnessed[2]).toMatchObject({
      id: "F3",
      epistemicStatus: "derived",
      sourceSeq: 90,
      editStale: false,
    });
    const q = requests[0]!.questions[0]!;
    expect(q.kind).toBe("choose");
    expect(q.options?.some((o) => o.id === "unresolved_conflict")).toBe(true);
    expect(q.options?.some((o) => o.id === "orthogonal_siblings")).toBe(true);
  });

  it("supports unresolved_conflict, orthogonal_siblings, confidence < 0.70 fallback, and uncalibrated zero-call guard", async () => {
    const cluster: WorkingFactCluster = {
      clusterId: "CL-PAIR",
      members: [
        { fact: fact({ id: "A", claim: "timeout=5s", epistemicStatus: "measured", sourceSeq: 10 }), editStale: false },
        { fact: fact({ id: "B", claim: "timeout=10s", epistemicStatus: "measured", sourceSeq: 20 }), editStale: false },
      ],
      pairs: [{ olderId: "A", newerId: "B" }],
    };

    const conflictMock = recordingBackend(true, (q) => ({
      id: q.id,
      kind: "choose",
      value: "unresolved_conflict",
      confidence: 0.85,
      basis: "calibrated",
    }));
    const conflictRes = await new JevScanner({
      judgeBackend: conflictMock.backend,
    }).evaluateWorkingFactClusterRevision(cluster);
    expect(conflictRes.decisions[0]).toEqual({
      clusterId: "CL-PAIR",
      outcome: "unresolved_conflict",
      confidence: 0.85,
    });

    const lowConfMock = recordingBackend(true, (q) => ({
      id: q.id,
      kind: "choose",
      value: "single_winner__B__newer_verification",
      confidence: 0.69,
      basis: "calibrated",
    }));
    const lowConfRes = await new JevScanner({
      judgeBackend: lowConfMock.backend,
    }).evaluateWorkingFactClusterRevision(cluster);
    expect(lowConfRes.decisions[0]!.outcome).toBe("orthogonal_siblings");

    let uncalCalls = 0;
    const uncalibrated: JudgeBackend = {
      id: "uncal-cluster",
      capabilities: capabilities(false),
      async complete() {
        uncalCalls++;
        throw new Error("must not call uncalibrated");
      },
    };
    const uncalRes = await new JevScanner({
      judgeBackend: uncalibrated,
    }).evaluateWorkingFactClusterRevision(cluster);
    expect(uncalCalls).toBe(0);
    expect(uncalRes.calls).toBe(0);
    expect(uncalRes.decisions[0]!.outcome).toBe("orthogonal_siblings");
  });
});
