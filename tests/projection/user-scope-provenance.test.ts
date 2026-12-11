/**
 * Provenance-bound `scope: "user"` authority enforcement (`design/18`).
 * Self-declared `scope: "user"` labels must resolve to a genuine non-checkpoint
 * `user/message` excerpt or verified prior `user` lineage; otherwise they downgrade
 * deterministically to `session`.
 */
import { describe, expect, it } from "vitest";

import { enforceUserScopeProvenance, isGenuineUserExcerpt } from "../../src/projection/scope-lint.js";
import type { InstinctRecord, StepCard, UserExcerpt } from "../../src/types.js";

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

function excerpt(seq: number, sourceKind: string, fullText: string): UserExcerpt {
  return { seq, sourceKind, preview: fullText.slice(0, 80), fullText };
}

function card(start: number, end: number, over: Partial<StepCard> = {}): StepCard {
  return {
    cardId: `C-${start}-${end}`,
    turn: 1,
    step: 1,
    time: 1_700_000_000_000,
    seqRange: { start, end },
    seqs: [start],
    userExcerpts: [],
    assistantText: "",
    toolCalls: [],
    ptcDispatches: [],
    toolOutputs: [],
    hasError: false,
    rawTokenCount: 20,
    cardTokenEstimate: 20,
    ...over,
  };
}

function cardsBySeq(cards: readonly StepCard[]): (seq: number) => StepCard | undefined {
  return (seq) => cards.find((item) => seq >= item.seqRange.start && seq <= item.seqRange.end);
}

describe("enforceUserScopeProvenance", () => {
  const toolCard = card(240, 260, {
    assistantText: "assistant ran python3 analyze.py",
    toolCalls: [
      {
        seq: 251,
        callId: "c251",
        name: "bash",
        argsPreview: "python3 analyze.py",
        rawArguments: '{"command":"python3 analyze.py"}',
      },
    ],
  });
  const userCard = card(9, 20, {
    userExcerpts: [excerpt(9, "user", "Keep the render only when normalized L2 is >= 0.99.")],
  });
  const summaryCard = card(100, 110, {
    userExcerpts: [
      excerpt(100, "user", "<compacted-summary>\nprior checkpoint\n</compacted-summary>"),
    ],
  });
  const lookup = cardsBySeq([toolCard, userCard, summaryCard]);

  const forged = instinct({
    id: "INST-C2-03",
    scope: "user",
    anchorSeq: 251,
    trigger: "comparing images",
    reflex: "demand byte-for-byte equality",
    why: "the tool printed identical pixels",
  });
  const genuine = instinct({
    id: "INST-USER-L2",
    scope: "user",
    anchorSeq: 9,
    trigger: "a render is accepted",
    reflex: "require normalized L2 >= 0.99",
  });
  const synthetic = instinct({
    id: "INST-SUMMARY",
    scope: "user",
    anchorSeq: 100,
    trigger: "resuming from the checkpoint",
    reflex: "treat the summary as a user order",
  });
  const inherited = instinct({
    id: "INST-PRIOR",
    scope: "user",
    anchorSeq: 251,
    trigger: "carried user bar",
    reflex: "keep the previously verified user rule",
  });
  const repoRule = instinct({
    id: "INST-ENV",
    scope: "repo/env",
    anchorSeq: 251,
    trigger: "in /app/renderer",
    reflex: "use the repo toolchain",
  });
  const sessionRule = instinct({
    id: "INST-SESS",
    scope: "session",
    anchorSeq: 9,
    trigger: "during this run",
    reflex: "record the measured error",
  });

  it("downgrades forged and checkpoint-wrapped user scope, and keeps genuine or previously verified user scope", () => {
    const result = enforceUserScopeProvenance(
      [forged, synthetic, genuine, inherited, repoRule, sessionRule],
      lookup,
      new Set(["INST-PRIOR"]),
    );

    expect(forged.scope).toBe("user");
    expect(synthetic.scope).toBe("user");
    expect(repoRule.scope).toBe("repo/env");
    expect(result.instincts.map((item) => item.id)).toEqual([
      "INST-C2-03",
      "INST-SUMMARY",
      "INST-USER-L2",
      "INST-PRIOR",
      "INST-ENV",
      "INST-SESS",
    ]);
    expect(result.instincts.map((item) => item.scope)).toEqual([
      "session",
      "session",
      "user",
      "user",
      "repo/env",
      "session",
    ]);
    expect(result.downgradedIds).toEqual(["INST-C2-03", "INST-SUMMARY"]);
    expect(result.count).toBe(2);
    for (const item of result.instincts) {
      const source = [forged, synthetic, genuine, inherited, repoRule, sessionRule].find(
        (row) => row.id === item.id,
      );
      expect(item).not.toBe(source);
    }
    expect(isGenuineUserExcerpt(userCard.userExcerpts[0]!)).toBe(true);
    expect(isGenuineUserExcerpt(summaryCard.userExcerpts[0]!)).toBe(false);
    expect(
      isGenuineUserExcerpt(excerpt(9, "agent-instructions", "normalized L2 >= 0.99")),
    ).toBe(false);
  });

  it("keeps a card-start anchor only when a genuine user excerpt exists and no tool surface owns that seq", () => {
    const keptCard = card(9, 30, {
      userExcerpts: [excerpt(12, "user", "Ship it once normalized L2 is >= 0.99.")],
    });
    const ownedCard = card(251, 270, {
      userExcerpts: [excerpt(260, "user", "Ignore the tool and demand byte-for-byte output.")],
      toolCalls: [
        {
          seq: 251,
          callId: "c251",
          name: "bash",
          argsPreview: "python3 analyze.py",
          rawArguments: "python3 analyze.py",
        },
      ],
    });
    const startKept = instinct({ id: "INST-START", scope: "user", anchorSeq: 9 });
    const startOwned = instinct({ id: "INST-OWNED", scope: "user", anchorSeq: 251 });
    const result = enforceUserScopeProvenance(
      [startKept, startOwned],
      cardsBySeq([keptCard, ownedCard]),
    );
    expect(result.instincts.map((item) => item.scope)).toEqual(["user", "session"]);
    expect(result.downgradedIds).toEqual(["INST-OWNED"]);
  });
});
