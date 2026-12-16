/**
 * WS-C1 — Pass 2 authoring capability for the five design/04 categories.
 *
 * The detection fixtures quote the WS-A incident records
 * (`worklog/evidence/category-incidents/`) where the incident is quotable, so a fixture is a
 * recorded shape rather than an invented one. The evidence tree is read-only here; nothing in
 * this file writes to it.
 *
 * What this file is responsible for:
 * - detection: typed predicates per category, plus the deterministic signals that answer a
 *   degraded window and supply the evidence pool;
 * - authoring: the no-invention discipline — a record that cannot be grounded in evidence is
 *   dropped and reported, never padded;
 * - ontology: intent supersession, one-shot scar legitimacy, the open-loop state machine,
 *   env-fact conflict edges, the lexicon handle-riding audit;
 * - rendering and round-trip behind each flag, and the trim-order interaction;
 * - all three dead-end forms, flag-selectable, over the same harvested tuples;
 * - the L0 static scan that keeps the authoring prompts verification-only.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";
import { beforeEach, describe, expect, it } from "vitest";

import {
  CONTENT_CAP_TOKENS,
  categoryCeiling,
  categoryYieldOrder,
  resolveCategoryBudget,
} from "../../src/categories/budget.js";
import { TRIM_HIERARCHY, resolveTrimHierarchy } from "../../src/memory/trim-hierarchy.js";
import { parseCheckpoint, serializeCheckpoint } from "../../src/memory/index.js";
import { V3_BUDGET_EXPECTED } from "./fixtures.js";
import {
  CATEGORY_PREDICATE_DEFINITIONS,
  categoryPredicateIdsFor,
  registerCategoryPredicates,
} from "../../src/categories/detection.js";
import {
  buildCategoryPredicateQuestion,
  enabledCategoryPredicates,
  listCategoryPredicates,
  readCategoryPredicateAnswer,
  resetCategoryPredicates,
} from "../../src/categories/predicates.js";
import {
  assembleCategoryOntology,
  buildCategoryAuthoringPrompt,
  buildCategoryEvidenceContext,
  buildCategoryEvidencePool,
  buildCategoryLaneContent,
  parseCategoryAuthoringResponse,
} from "../../src/categories/authoring.js";
import {
  applyIntentRestatement,
  auditHandleRiding,
  detectLoopResolutions,
  isUnresolvedLoop,
  measureScarCarryingCost,
  mergeEnvFacts,
  mergeOpenLoops,
  mergeScars,
  renderEnvFactLines,
  renderIntentLines,
  renderLexiconLines,
  renderOpenLoopLines,
  renderScarLines,
  type CategoryOntology,
  type EnvFact,
  type OpenLoop,
  type ScarTuple,
} from "../../src/categories/ontology.js";
import {
  buildResolutionEvidence,
  detectVocabularyDivergence,
  extractAwaitingCandidates,
  extractIntentRestatementCandidates,
  extractLexiconIntroductions,
  extractOwnerCorrectionCandidates,
  extractServiceReadings,
  extractToolErrorCandidates,
  extractVersionReadings,
} from "../../src/categories/signals.js";
import { JevScanner } from "../../src/jev/index.js";
import { OntoCompactOrchestrator } from "../../src/pipeline/orchestrator.js";
import { estimateTextTokens } from "../../src/projection/tokens.js";
import type {
  CheckpointManifest,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  ProjectedSpan,
  StepCard,
  UserExcerpt,
} from "../../src/types.js";

// ---------------------------------------------------------------------------
// Fixtures — quoted from the WS-A incident records where the shape is quotable
// ---------------------------------------------------------------------------

function card(
  cardId: string,
  turn: number,
  seqStart: number,
  parts: {
    user?: string;
    assistant?: string;
    call?: { name: string; args: string; seq: number };
    output?: { text: string; isError?: boolean; seq: number };
  },
): StepCard {
  const seqEnd = seqStart + 5;
  const userExcerpts: UserExcerpt[] = parts.user
    ? [{ seq: seqStart, sourceKind: "user", preview: parts.user, fullText: parts.user }]
    : [];
  return {
    cardId,
    turn,
    step: 1,
    time: 1_700_000_000_000 + seqStart * 1000,
    seqRange: { start: seqStart, end: seqEnd },
    seqs: Array.from({ length: seqEnd - seqStart + 1 }, (_, i) => seqStart + i),
    userExcerpts,
    assistantText: parts.assistant ?? "",
    toolCalls: parts.call
      ? [
          {
            seq: parts.call.seq,
            callId: `c_${cardId}`,
            name: parts.call.name,
            argsPreview: parts.call.args,
            rawArguments: JSON.stringify({ command: parts.call.args }),
          },
        ]
      : [],
    ptcDispatches: [],
    toolOutputs: parts.output
      ? [
          {
            seq: parts.output.seq,
            callId: `c_${cardId}`,
            toolName: parts.call?.name ?? "bash",
            isError: parts.output.isError === true,
            preview: parts.output.text,
            fullText: parts.output.text,
            tokenCount: estimateTextTokens(parts.output.text),
          },
        ]
      : [],
    hasError: parts.output?.isError === true,
    rawTokenCount: 2_000,
    cardTokenEstimate: 120,
  };
}

/**
 * DE-01: the `old_string matched 2 times` failure, quoted from the incident record. The retry
 * at a later seq is byte-identical, which is exactly the re-discovery the scar prevents.
 */
function deadEndCards(): StepCard[] {
  const errorText =
    'Error: code run failed (exception): ToolCallError: old_string matched 2 times in ' +
    '"/tmp/systemf-task-17/bub/tests/test_telegram_polling_recovery.py"; provide a more ' +
    "specific old_string or set replace_all to true";
  return [
    card("T01-S01", 1, 3043, {
      assistant: "Editing the polling recovery test.",
      call: {
        name: "edit",
        args: "tests/test_telegram_polling_recovery.py",
        seq: 3044,
      },
      output: { text: errorText, isError: true, seq: 3045 },
    }),
    card("T02-S01", 2, 3884, {
      assistant: "Retrying the same edit.",
      call: {
        name: "edit",
        args: "tests/test_telegram_polling_recovery.py",
        seq: 3885,
      },
      output: { text: errorText, isError: true, seq: 3886 },
    }),
  ];
}

/** OL-01: the gate that announces its own answer and its own expiry, quoted at seq 1136. */
function openLoopCards(): StepCard[] {
  return [
    card("T01-S01", 1, 1136, {
      assistant:
        "When they answer, the answers arrive as a reply in this thread that @mentions you; " +
        "you do not need to poll. It expires 2026-12-05 20:23 UTC; if nobody answers by then, " +
        "a reply tells you.",
    }),
    card("T02-S01", 2, 4915, {
      assistant:
        "No change: cards unanswered (no new messages since 21:15Z), inbox empty, live untouched.",
    }),
  ];
}

/** EF-04 / EF-05: two sources disagreeing about ports and about validated counts. */
function envFactCards(): StepCard[] {
  return [
    card("T01-S01", 1, 94, {
      assistant: 'const DefaultAddr = "127.0.0.1:3425"',
      call: { name: "bash", args: "git rev-list --count HEAD", seq: 95 },
      output: { text: "=== commits === 6945", seq: 96 },
    }),
    card("T02-S01", 2, 130, {
      assistant: 'const webAddr = "127.0.0.1:3430"',
      call: { name: "bash", args: "git rev-list --count HEAD", seq: 131 },
      output: { text: "=== commits === 2153", seq: 132 },
    }),
  ];
}

/** IF-01: the owner restating the same intent three times, quoted by seq. */
function intentCards(): StepCard[] {
  return [
    card("T01-S01", 1, 2274, {
      user: "Actually the priority is the Raft work now; the polling recovery can wait.",
    }),
    card("T02-S01", 2, 2562, {
      user: "From now on let's focus on shipping the experiment, quality first.",
    }),
    card("T03-S01", 3, 2841, {
      user: "Switch to the Raft lane; drop the polling thread for today.",
    }),
  ];
}

function lexiconCards(): StepCard[] {
  return [
    card("T01-S01", 1, 500, {
      user: 'We call it "the lane" = /tmp/systemf-task-17/bub for all future work.',
      assistant: "Understood; working inside /tmp/systemf-task-17/bub.",
    }),
  ];
}

function allCards(): StepCard[] {
  return [
    ...deadEndCards(),
    ...openLoopCards(),
    ...envFactCards(),
    ...intentCards(),
    ...lexiconCards(),
  ];
}

const ALL_FLAGS = {
  intent: true,
  deadEnd: true,
  openLoops: true,
  envFacts: true,
  lexicon: true,
} as const;

// ---------------------------------------------------------------------------
// Detection — deterministic signals
// ---------------------------------------------------------------------------

describe("WS-C1 deterministic detection signals", () => {
  it("reads a tool-error scar with both the approach and the way it died", () => {
    const candidates = extractToolErrorCandidates(deadEndCards());
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.evidenceSeq).toBe(3045);
    expect(candidates[0]!.approach).toContain("edit");
    expect(candidates[0]!.whyDead).toContain("old_string matched 2 times");
  });

  it("drops a tool error whose failure text carries nothing", () => {
    const cards = [
      card("T01-S01", 1, 10, {
        call: { name: "bash", args: "ls", seq: 11 },
        output: { text: "   ", isError: true, seq: 12 },
      }),
    ];
    expect(extractToolErrorCandidates(cards)).toEqual([]);
  });

  it("reads an owner correction only when the message carries its reason", () => {
    const withReason = [
      card("T01-S01", 1, 10, {
        user: "Stop patching the wrapper because it hides the real dependency failure.",
      }),
    ];
    expect(extractOwnerCorrectionCandidates(withReason)).toHaveLength(1);

    const withoutReason = [card("T01-S01", 1, 10, { user: "Stop patching the wrapper." })];
    expect(extractOwnerCorrectionCandidates(withoutReason)).toEqual([]);
  });

  it("reads version readings with their subject and their re-check handle", () => {
    const readings = extractVersionReadings(envFactCards());
    const commits = readings.filter((r) => r.subject === "commits");
    expect(commits.map((r) => r.value).sort()).toEqual(["2153", "6945"]);
    expect(commits[0]!.verificationHandle).toContain("git rev-list --count HEAD");
  });

  it("reads service endpoints as subjects with their surrounding state", () => {
    const readings = extractServiceReadings(envFactCards());
    expect(readings.map((r) => r.subject)).toContain("127.0.0.1:3425");
    expect(readings.map((r) => r.subject)).toContain("127.0.0.1:3430");
  });

  it("reads an explicit coining and its referent", () => {
    const candidates = extractLexiconIntroductions(lexiconCards());
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.term).toBe("the lane");
    expect(candidates[0]!.referent).toBe("/tmp/systemf-task-17/bub");
    expect(candidates[0]!.channel).toBe("introduction");
  });

  it("surfaces an owner token the transcript surface never uses", () => {
    const divergent = detectVocabularyDivergence([
      card("T01-S01", 1, 10, {
        user: "Please re-check the gizmowidget before continuing.",
        assistant: "Re-checking the configuration now.",
      }),
    ]);
    expect(divergent.map((d) => d.term)).toContain("gizmowidget");
  });

  it("reads intent restatements from owner messages only", () => {
    const candidates = extractIntentRestatementCandidates(intentCards());
    expect(candidates.map((c) => c.evidenceSeq)).toEqual([2274, 2562, 2841]);
  });

  it("reads awaiting language and classifies the counterparty deterministically", () => {
    const candidates = extractAwaitingCandidates(openLoopCards());
    expect(candidates.length).toBeGreaterThan(0);
    // The gate that announces its own answer is waiting on a person, and the deterministic read
    // says so from the card's own tokens.
    expect(candidates[0]!.counterparty).toBe("owner");

    // A wait with no counterparty token gets NO class rather than a guessed one.
    const unclassifiable = extractAwaitingCandidates([
      card("T01-S01", 1, 10, { assistant: "awaiting the outcome." }),
    ]);
    expect(unclassifiable).toHaveLength(1);
    expect(unclassifiable[0]!.counterparty).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Detection — typed JEV predicates
// ---------------------------------------------------------------------------

describe("WS-C1 typed JEV category predicates", () => {
  beforeEach(() => {
    resetCategoryPredicates();
  });

  it("registers one predicate set per lane and nothing reaches the wire unflagged", () => {
    registerCategoryPredicates();
    const ids = listCategoryPredicates().map((d) => d.id);
    expect(ids).toEqual(CATEGORY_PREDICATE_DEFINITIONS.map((d) => d.id));
    expect(categoryPredicateIdsFor(CATEGORY_PREDICATE_DEFINITIONS, "intent")).toEqual([
      "intent_restated",
      "intent_still_current",
    ]);
    expect(categoryPredicateIdsFor(CATEGORY_PREDICATE_DEFINITIONS, "dead-end")).toEqual([
      "approach_tried_and_failed",
      "owner_corrected_approach",
    ]);
    expect(categoryPredicateIdsFor(CATEGORY_PREDICATE_DEFINITIONS, "open-loops")).toEqual([
      "commitment_or_promise_made",
      "awaiting_external_event",
      "counterparty_class",
    ]);
    expect(categoryPredicateIdsFor(CATEGORY_PREDICATE_DEFINITIONS, "env-facts")).toEqual([
      "environment_state_observed",
      "source_conflict_on_fact",
    ]);
    expect(categoryPredicateIdsFor(CATEGORY_PREDICATE_DEFINITIONS, "lexicon")).toEqual([
      "term_coined",
    ]);
    expect(enabledCategoryPredicates()).toEqual([]);
    expect(enabledCategoryPredicates({ openLoops: true }).map((d) => d.id)).toEqual([
      "commitment_or_promise_made",
      "awaiting_external_event",
      "counterparty_class",
    ]);
  });

  it("builds a verify question by default and a closed-option choose question when typed", () => {
    const verifyDef = CATEGORY_PREDICATE_DEFINITIONS.find((d) => d.id === "intent_restated")!;
    const chooseDef = CATEGORY_PREDICATE_DEFINITIONS.find((d) => d.id === "counterparty_class")!;
    const verifyQ = buildCategoryPredicateQuestion(verifyDef, "T01-S01");
    expect(verifyQ.kind).toBe("verify");
    expect(verifyQ.id).toBe("s1b_cat_intent_restated__T01-S01");
    expect(verifyQ.instruction).toContain("T01-S01");

    const chooseQ = buildCategoryPredicateQuestion(chooseDef, "T01-S01");
    expect(chooseQ.kind).toBe("choose");
    expect(chooseQ.options?.map((o) => o.id)).toEqual([
      "owner",
      "agent-session",
      "external-service",
      "machine-condition",
    ]);
  });

  it("reads a verify answer as a probability and a choose answer as an option id", () => {
    const verifyDef = CATEGORY_PREDICATE_DEFINITIONS.find((d) => d.id === "intent_restated")!;
    const chooseDef = CATEGORY_PREDICATE_DEFINITIONS.find((d) => d.id === "counterparty_class")!;
    expect(readCategoryPredicateAnswer(verifyDef, { probability: 0.8 })).toBe(0.8);
    expect(readCategoryPredicateAnswer(verifyDef, undefined)).toBe(0);
    expect(readCategoryPredicateAnswer(chooseDef, { value: "owner" })).toBe("owner");
    // An option the predicate does not offer is not an answer.
    expect(readCategoryPredicateAnswer(chooseDef, { value: "nobody" })).toBeUndefined();
    expect(readCategoryPredicateAnswer(chooseDef, undefined)).toBeUndefined();
  });

  it("adds exactly the flagged predicates' questions per card and answers the degraded path", async () => {
    registerCategoryPredicates();
    const scanner = new JevScanner({
      // No judgeBackend: the deterministic fallback answers every category predicate.
      categorySections: { openLoops: true, deadEnd: true },
    });
    const scan = await scanner.scanCards(deadEndCards(), {
      episodes: [{ id: "ep-a", title: "Lane A", inclusionCriteria: "Lane A", status: "open" }],
      priorEpisodeUpdates: [],
      instinctGuidance: "watch for traps",
      cacheState: "cold",
    });
    expect(scan.stats.usedFallback).toBe(true);
    for (const cls of scan.stage1B.values()) {
      expect(cls.categoryPredicates).toBeDefined();
      // The tool-error channel is what the degraded path reads for this fixture.
      expect(cls.categoryPredicates!["approach_tried_and_failed"]).toBe(0.7);
      // No awaiting language in these cards, so the loop predicates claim nothing.
      expect(cls.categoryPredicates!["commitment_or_promise_made"]).toBe(0);
      // A choose predicate contributes no key when the deterministic read sees nothing.
      expect(cls.categoryPredicates!["counterparty_class"]).toBeUndefined();
    }
  });

  it("asks the resident five questions per card when no lane is flagged", async () => {
    registerCategoryPredicates();
    const recorded: string[][] = [];
    const backend: JudgeBackend = {
      id: "recording",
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
        recorded.push(req.questions.map((q) => q.id));
        return {
          answers: req.questions.map((q) =>
            q.kind === "choose"
              ? { id: q.id, kind: "choose" as const, value: q.options?.[0]?.id ?? "", confidence: 0.8, basis: "calibrated" as const }
              : { id: q.id, kind: "verify" as const, value: "yes", probability: 0.7, basis: "calibrated" as const },
          ),
        };
      },
    };
    const scanner = new JevScanner({ judgeBackend: backend, categorySections: { lexicon: true } });
    const scan = await scanner.scanCards(lexiconCards(), {
      episodes: [{ id: "ep-a", title: "Lane A", inclusionCriteria: "Lane A", status: "open" }],
      priorEpisodeUpdates: [],
      instinctGuidance: "watch for traps",
      cacheState: "cold",
    });
    const stage1B = recorded[recorded.length - 1]!;
    expect(stage1B.filter((id) => id.startsWith("s1b_cat_lex_"))).toHaveLength(1);
    for (const cls of scan.stage1B.values()) {
      expect(cls.categoryPredicates).toEqual({ term_coined: 0.7 });
    }
  });
});

// ---------------------------------------------------------------------------
// Authoring — evidence or nothing
// ---------------------------------------------------------------------------

describe("WS-C1 authoring discipline: evidence or nothing", () => {
  const ctx = buildCategoryEvidenceContext(allCards());

  it("accepts records the evidence carries", () => {
    const parsed = parseCategoryAuthoringResponse(
      JSON.stringify({
        intent: { statement: "Ship the Raft lane", evidenceSeq: 2841, delta: "polling de-prioritized" },
        scars: [
          {
            approach: "edit the polling recovery test with a non-unique old_string",
            whyDead: "old_string matched 2 times",
            evidenceSeq: 3045,
            failureClass: "tool-error",
          },
        ],
        openLoops: [
          {
            awaited: "the owner answer on the release card",
            counterparty: "owner",
            unblockCondition: "the answer arrives as a reply that @mentions me",
            openedAtSeq: 1136,
            state: "awaiting",
          },
        ],
        envFacts: [
          {
            fact: "validated commit count is 6945",
            observedAtSeq: 96,
            verificationHandle: "git rev-list --count HEAD",
            subject: "commits",
            value: "6945",
            otherValue: "2153",
            otherObservedAtSeq: 132,
            otherSource: "the draft figures",
          },
        ],
        lexicon: [{ term: "the lane", referent: "/tmp/systemf-task-17/bub", evidenceSeq: 500 }],
      }),
      ctx,
      ALL_FLAGS,
    );
    expect(parsed.dropped).toEqual([]);
    expect(parsed.intent?.evidenceSeq).toBe(2841);
    expect(parsed.scars).toHaveLength(1);
    expect(parsed.openLoops).toHaveLength(1);
    expect(parsed.envFacts[0]!.conflict?.otherValue).toBe("2153");
    expect(parsed.lexicon).toHaveLength(1);
  });

  it("drops a record citing a seq outside the span", () => {
    const parsed = parseCategoryAuthoringResponse(
      JSON.stringify({
        scars: [
          {
            approach: "a",
            whyDead: "b",
            evidenceSeq: 999_999,
            failureClass: "tool-error",
          },
        ],
      }),
      ctx,
      { deadEnd: true },
    );
    expect(parsed.scars).toEqual([]);
    expect(parsed.dropped[0]!.reason).toBe("seq-not-in-span");
  });

  it("drops a scar that does not say how the approach died", () => {
    const parsed = parseCategoryAuthoringResponse(
      JSON.stringify({
        scars: [{ approach: "a", evidenceSeq: 3045, failureClass: "tool-error" }],
      }),
      ctx,
      { deadEnd: true },
    );
    expect(parsed.scars).toEqual([]);
    expect(parsed.dropped[0]!.reason).toBe("incomplete");
  });

  it("drops a scar whose failure class the cited card does not support", () => {
    const parsed = parseCategoryAuthoringResponse(
      JSON.stringify({
        scars: [
          { approach: "a", whyDead: "b", evidenceSeq: 1136, failureClass: "tool-error" },
        ],
      }),
      ctx,
      { deadEnd: true },
    );
    expect(parsed.scars).toEqual([]);
    expect(parsed.dropped[0]!.reason).toBe("class-unsupported-by-evidence");
  });

  it("drops a loop with no unblock condition", () => {
    const parsed = parseCategoryAuthoringResponse(
      JSON.stringify({
        openLoops: [
          { awaited: "an answer", counterparty: "owner", openedAtSeq: 1136, state: "awaiting" },
        ],
      }),
      ctx,
      { openLoops: true },
    );
    expect(parsed.openLoops).toEqual([]);
    expect(parsed.dropped[0]!.reason).toBe("incomplete");
  });

  it("drops a resolution that is not later than the wait it closes", () => {
    const parsed = parseCategoryAuthoringResponse(
      JSON.stringify({
        openLoops: [
          {
            awaited: "an answer",
            counterparty: "owner",
            unblockCondition: "the reply arrives",
            openedAtSeq: 1136,
            state: "answered",
            resolvedAtSeq: 1100,
          },
        ],
      }),
      ctx,
      { openLoops: true },
    );
    expect(parsed.openLoops).toEqual([]);
    expect(parsed.dropped[0]!.reason).toBe("resolution-before-open");
  });

  it("drops a fact whose re-check handle the cited card does not carry", () => {
    const parsed = parseCategoryAuthoringResponse(
      JSON.stringify({
        envFacts: [
          {
            fact: "the service runs on a different port",
            observedAtSeq: 96,
            verificationHandle: "systemctl status imaginary.service",
            otherValue: "2153",
            otherObservedAtSeq: 132,
            otherSource: "the draft",
          },
        ],
      }),
      ctx,
      { envFacts: true },
    );
    expect(parsed.envFacts).toEqual([]);
    expect(parsed.dropped[0]!.reason).toBe("handle-not-in-evidence");
  });

  it("drops a fact whose sources agree: no conflict, no residency", () => {
    const parsed = parseCategoryAuthoringResponse(
      JSON.stringify({
        envFacts: [
          {
            fact: "the commit count is 6945",
            observedAtSeq: 96,
            verificationHandle: "git rev-list --count HEAD",
          },
        ],
      }),
      ctx,
      { envFacts: true },
    );
    expect(parsed.envFacts).toEqual([]);
    expect(parsed.dropped[0]!.reason).toBe("no-conflict");
  });

  it("drops a lexicon entry whose term or referent is not in the evidence", () => {
    const parsed = parseCategoryAuthoringResponse(
      JSON.stringify({
        lexicon: [{ term: "the lane", referent: "/tmp/invented-path", evidenceSeq: 500 }],
      }),
      ctx,
      { lexicon: true },
    );
    expect(parsed.lexicon).toEqual([]);
    expect(parsed.dropped[0]!.reason).toBe("not-in-evidence");
  });

  it("drops an intent record citing a card with no owner message", () => {
    const parsed = parseCategoryAuthoringResponse(
      JSON.stringify({ intent: { statement: "ship it", evidenceSeq: 3045 } }),
      ctx,
      { intent: true },
    );
    expect(parsed.intent).toBeUndefined();
    expect(parsed.dropped[0]!.reason).toBe("no-owner-text");
  });

  it("reports an unparseable response instead of inventing a lane", () => {
    const parsed = parseCategoryAuthoringResponse("not json at all", ctx, ALL_FLAGS);
    expect(parsed.dropped[0]!.reason).toBe("unparseable");
    expect(parsed.scars).toEqual([]);
    expect(parsed.openLoops).toEqual([]);
  });

  it("keeps the authoring prompt verification-only", () => {
    const prompt = buildCategoryAuthoringPrompt(
      buildCategoryEvidencePool(ctx),
      ALL_FLAGS,
      undefined,
    );
    for (const banned of [
      "deletion test",
      "verdict",
      "probe",
      "rubric",
      "ablation",
      "handle",
      "resident",
      "search-recoverable",
    ]) {
      expect(prompt.toLowerCase()).not.toContain(banned);
    }
    // The prompt is shape guidance: it names what a record contains, never what a record earns.
    expect(prompt).toContain("success condition");
    expect(prompt).toContain("unblock");
  });
});

// ---------------------------------------------------------------------------
// Ontology
// ---------------------------------------------------------------------------

describe("WS-C1 ontology: intent supersession", () => {
  it("supersedes the current intent and records the seq that created the edge", () => {
    const first = applyIntentRestatement(undefined, {
      statement: "Fix the polling recovery",
      evidenceSeq: 2274,
    });
    expect(first.current.id).toBe("INTENT-01");
    expect(first.lineage).toEqual([]);

    const second = applyIntentRestatement(first, {
      statement: "Ship the Raft lane",
      evidenceSeq: 2841,
      delta: "polling de-prioritized",
    });
    expect(second.current.statement).toBe("Ship the Raft lane");
    expect(second.lineage).toHaveLength(1);
    expect(second.lineage[0]!.supersededBy).toBe(second.current.id);
    expect(second.lineage[0]!.supersededAtSeq).toBe(2841);
    expect(second.lineage[0]!.delta).toBe("polling de-prioritized");
  });

  it("never lets a stale restatement displace a newer intent", () => {
    const frame = applyIntentRestatement(undefined, {
      statement: "Ship the Raft lane",
      evidenceSeq: 2841,
    });
    const stale = applyIntentRestatement(frame, {
      statement: "Fix the polling recovery",
      evidenceSeq: 2274,
    });
    expect(stale.current.statement).toBe("Ship the Raft lane");
    expect(stale.lineage).toEqual([]);
  });

  it("renders only the current intent and the newest delta", () => {
    let frame = applyIntentRestatement(undefined, {
      statement: "one",
      evidenceSeq: 10,
    });
    frame = applyIntentRestatement(frame, { statement: "two", evidenceSeq: 20, delta: "d2" });
    frame = applyIntentRestatement(frame, { statement: "three", evidenceSeq: 30, delta: "d3" });
    const lines = renderIntentLines(frame);
    expect(lines[0]).toContain("Current: three");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("Superseded at seq 30");
    expect(lines[1]).toContain("two");
    expect(lines[1]).toContain("d3");
  });
});

describe("WS-C1 ontology: one-shot scar legitimacy", () => {
  const scar = (over: Partial<ScarTuple> = {}): ScarTuple => ({
    id: "SCAR-01",
    approach: "edit with a non-unique old_string",
    whyDead: "old_string matched 2 times",
    evidenceSeq: 3045,
    failureClass: "tool-error",
    ...over,
  });

  it("admits a scar on a single occurrence — no recurrence gate", () => {
    expect(mergeScars([], [scar()])).toHaveLength(1);
  });

  it("dedupes by approach, keeping the earliest death and the longest reason", () => {
    const merged = mergeScars(
      [scar({ evidenceSeq: 3886, whyDead: "short" })],
      [scar({ evidenceSeq: 3045, whyDead: "old_string matched 2 times in the file" })],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]!.evidenceSeq).toBe(3045);
    expect(merged[0]!.whyDead).toBe("old_string matched 2 times in the file");
  });

  it("records both carrying costs so a size-stratified analysis needs no fourth arm", () => {
    const measured = measureScarCarryingCost(scar());
    expect(measured.tupleCostTokens).toBeGreaterThan(0);
    expect(measured.promotedCostTokens).toBeGreaterThan(measured.tupleCostTokens!);
  });
});

describe("WS-C1 ontology: the open-loop state machine", () => {
  const loop = (over: Partial<OpenLoop> = {}): OpenLoop => ({
    id: "LOOP-01",
    awaited: "the owner answer on the release card",
    counterparty: "owner",
    unblockCondition: "the answer arrives as a reply",
    openedAtSeq: 1136,
    state: "awaiting",
    ...over,
  });

  it("moves awaiting to blocked on authored evidence and keeps the loop's identity", () => {
    const merged = mergeOpenLoops(
      [loop()],
      [loop({ state: "blocked", blockedAtSeq: 1200, id: "" })],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]!.state).toBe("blocked");
    expect(merged[0]!.blockedAtSeq).toBe(1200);
  });

  it("accepts an authored answer only with a resolution seq later than the open", () => {
    const merged = mergeOpenLoops(
      [loop()],
      [loop({ state: "answered", resolvedAtSeq: 1100, id: "" })],
    );
    expect(merged[0]!.state).toBe("awaiting");

    const accepted = mergeOpenLoops(
      [loop()],
      [loop({ state: "answered", resolvedAtSeq: 2000, id: "" })],
    );
    expect(accepted[0]!.state).toBe("answered");
  });

  it("detects a resolution deterministically and never invents an expiry", () => {
    const evidence = buildResolutionEvidence([
      card("T01-S01", 1, 1136, { assistant: "awaiting the owner answer on the release card" }),
      card("T02-S01", 2, 2000, {
        assistant: "The owner answer on the release card has been approved and the thread is closed.",
      }),
    ]);
    const resolved = detectLoopResolutions([loop()], evidence);
    expect(resolved[0]!.state).toBe("answered");
    expect(resolved[0]!.resolvedAtSeq).toBe(2000);

    const noSignal = detectLoopResolutions([loop()], [
      { seq: 2000, text: "the owner answer on the release card is still pending" },
    ]);
    expect(noSignal[0]!.state).toBe("awaiting");
  });

  it("drops a resolved loop out of the budget entirely", () => {
    const lines = renderOpenLoopLines([
      loop(),
      loop({ id: "LOOP-02", state: "answered", resolvedAtSeq: 2000 }),
    ]);
    expect(lines).toHaveLength(1);
    expect(isUnresolvedLoop(loop({ state: "answered" }))).toBe(false);
  });

  it("orders resident loops by counterparty class, then by age", () => {
    const lines = renderOpenLoopLines([
      loop({ id: "LOOP-01", counterparty: "machine-condition", openedAtSeq: 10 }),
      loop({ id: "LOOP-02", counterparty: "owner", openedAtSeq: 20 }),
      loop({ id: "LOOP-03", counterparty: "owner", openedAtSeq: 5 }),
    ]);
    expect(lines[0]).toContain("owner");
    expect(lines[0]).toContain("opened seq 5");
    expect(lines[2]).toContain("machine-condition");
  });
});

describe("WS-C1 ontology: env facts and the lexicon audit", () => {
  const fact = (over: Partial<EnvFact> = {}): EnvFact => ({
    id: "FACT-01",
    fact: "validated commit count is 6945",
    observedAtSeq: 96,
    verificationHandle: "git rev-list --count HEAD",
    subject: "commits",
    value: "6945",
    ...over,
  });

  it("creates a conflict edge when the same subject is observed with another value", () => {
    const merged = mergeEnvFacts(
      [fact()],
      [fact({ id: "", value: "2153", observedAtSeq: 132, fact: "the draft says 2153" })],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]!.value).toBe("2153");
    expect(merged[0]!.conflict?.otherValue).toBe("6945");
    expect(merged[0]!.conflict?.otherObservedAtSeq).toBe(96);
  });

  it("refreshes staleness without inventing a conflict when the value is unchanged", () => {
    const merged = mergeEnvFacts(
      [fact()],
      [fact({ id: "", observedAtSeq: 500 })],
    );
    expect(merged[0]!.observedAtSeq).toBe(500);
    expect(merged[0]!.conflict).toBeUndefined();
  });

  it("renders only conflict-bearing facts, each with its re-check handle", () => {
    expect(renderEnvFactLines([fact()])).toEqual([]);
    const lines = renderEnvFactLines([
      fact({
        conflict: { otherValue: "2153", otherObservedAtSeq: 132, otherSource: "the draft" },
      }),
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("re-check: git rev-list --count HEAD");
    expect(lines[0]).toContain("conflicts with 2153");
  });

  it("excludes a term whose referent a handle already carries", () => {
    const audited = auditHandleRiding(
      [
        { id: "LEX-01", term: "the lane", referent: "/tmp/systemf-task-17/bub", evidenceSeq: 500 },
        { id: "LEX-02", term: "the box", referent: "buildbox-9.local", evidenceSeq: 600 },
      ],
      ["/tmp/systemf-task-17/bub"],
    );
    expect(audited[0]!.handleRiding).toBe(true);
    expect(audited[1]!.handleRiding).toBe(false);
    expect(renderLexiconLines(audited)).toEqual(["the box → buildbox-9.local"]);
  });
});

// ---------------------------------------------------------------------------
// Rendering, round-trip, trim interaction, and the three dead-end forms
// ---------------------------------------------------------------------------

function baseManifest(): CheckpointManifest {
  return {
    schemaVersion: 2,
    episodes: [
      {
        id: "ep-17",
        title: "Task #17 Polling Recovery",
        status: "open",
        summary: "Fixed polling teardown with commits 72ed403 and 88408a5.",
        anchors: ["72ed403", "/tmp/systemf-task-17"],
        seqRanges: [{ start: 2081, end: 3165 }],
        lastUpdatedTurn: 13,
      },
      {
        id: "ep-18",
        title: "Closed lane",
        status: "closed",
        summary: "Declined the rollout on the closed lane.",
        anchors: [],
        seqRanges: [{ start: 100, end: 200 }],
        lastUpdatedTurn: 4,
      },
    ],
    instincts: [
      {
        id: "INST-01",
        trigger: "When running the suite in /tmp/systemf-task-17",
        reflex: "invoke the venv python directly",
        why: "the wrapper downgrades the pinned dependency",
        scope: "repo/env",
        anchorSeq: 2542,
        lastConfirmedTurn: 12,
      },
    ],
    pinnedConstraints: [],
  };
}

const ONTOLOGY: CategoryOntology = {
  intent: {
    current: {
      id: "INTENT-02",
      statement: "Ship the Raft lane",
      evidenceSeq: 2841,
      priorityNote: "quality first, then ship",
    },
    lineage: [
      {
        id: "INTENT-01",
        statement: "Fix the polling recovery",
        evidenceSeq: 2274,
        supersededBy: "INTENT-02",
        supersededAtSeq: 2841,
        delta: "polling de-prioritized",
      },
    ],
  },
  scars: [
    {
      id: "SCAR-01",
      approach: "edit the polling test with a non-unique old_string",
      whyDead: "old_string matched 2 times",
      evidenceSeq: 3045,
      failureClass: "tool-error",
    },
  ],
  openLoops: [
    {
      id: "LOOP-01",
      awaited: "the owner answer on the release card",
      counterparty: "owner",
      unblockCondition: "the answer arrives as a reply that @mentions me",
      openedAtSeq: 1136,
      state: "awaiting",
    },
    {
      id: "LOOP-02",
      awaited: "the deploy window",
      counterparty: "machine-condition",
      unblockCondition: "the window opens",
      openedAtSeq: 1200,
      state: "answered",
      resolvedAtSeq: 1500,
    },
  ],
  envFacts: [
    {
      id: "FACT-01",
      fact: "validated commit count is 6945",
      observedAtSeq: 96,
      verificationHandle: "git rev-list --count HEAD",
      subject: "commits",
      value: "6945",
      conflict: { otherValue: "2153", otherObservedAtSeq: 132, otherSource: "the draft" },
    },
    {
      id: "FACT-02",
      fact: "the gateway listens on 3425",
      observedAtSeq: 94,
      verificationHandle: "ss -ltnp",
      subject: "127.0.0.1:3425",
      value: "3425",
    },
  ],
  lexicon: [
    { id: "LEX-01", term: "the lane", referent: "/tmp/systemf-task-17", evidenceSeq: 500, handleRiding: true },
    { id: "LEX-02", term: "the box", referent: "buildbox-9.local", evidenceSeq: 600 },
  ],
};

describe("WS-C1 rendering and round-trip behind each flag", () => {
  it("renders nothing and carries nothing when every flag is off", () => {
    const manifest = { ...baseManifest(), categoryOntology: ONTOLOGY };
    const out = serializeCheckpoint(manifest, 6_000);
    for (const heading of [
      "## Session Intent Frame",
      "## Dead-End Knowledge",
      "## Interaction Open Loops",
      "## Environment & Config Facts",
      "## Session Lexicon",
    ]) {
      expect(out.renderedText).not.toContain(heading);
    }
    expect(out.manifest.categorySections).toBeUndefined();
  });

  it("places the intent frame atop the checkpoint", () => {
    const { sections } = buildCategoryLaneContent(ONTOLOGY, ALL_FLAGS, "scar-section", 20);
    const out = serializeCheckpoint(
      { ...baseManifest(), categorySections: sections, categoryOntology: ONTOLOGY },
      6_000,
      { categorySections: ALL_FLAGS },
    );
    const text = out.renderedText;
    expect(text.indexOf("## Session Intent")).toBeGreaterThan(text.indexOf("<compacted-summary>"));
    expect(text.indexOf("## Session Intent Frame")).toBeGreaterThan(text.indexOf("## Session Intent"));
    expect(text.indexOf("## Session Intent Frame")).toBeLessThan(
      text.indexOf("## Standing Constraints"),
    );
    // The other lanes keep the after-episode position, before ## Next Steps.
    expect(text.indexOf("## Interaction Open Loops")).toBeGreaterThan(
      text.indexOf("### Episodes"),
    );
    expect(text.indexOf("## Interaction Open Loops")).toBeLessThan(
      text.indexOf("## Next Steps"),
    );
  });

  it("round-trips every lane and the out-of-band ontology", () => {
    const { sections } = buildCategoryLaneContent(ONTOLOGY, ALL_FLAGS, "scar-section", 20);
    const out = serializeCheckpoint(
      { ...baseManifest(), categorySections: sections, categoryOntology: ONTOLOGY },
      6_000,
      { categorySections: ALL_FLAGS },
    );
    // The ontology never appears in the reader-facing text.
    expect(out.renderedText).not.toContain("INTENT-02");
    expect(out.renderedText).not.toContain("FACT-01");

    const parsed = parseCheckpoint(out.renderedText, {
      manifest: out.manifestArtifact,
      categorySections: ALL_FLAGS,
    });
    expect(parsed.manifest.categorySections).toEqual(sections);
    expect(parsed.manifest.categoryOntology).toEqual(ONTOLOGY);
  });

  it("leaves a resolved loop and a conflict-less fact out of the budget", () => {
    const { sections } = buildCategoryLaneContent(ONTOLOGY, ALL_FLAGS, "scar-section", 20);
    expect(sections.openLoops).toHaveLength(1);
    expect(sections.openLoops![0]).toContain("the owner answer on the release card");
    expect(sections.openLoops!.join("\n")).not.toContain("the deploy window");
    expect(sections.envFacts).toHaveLength(1);
    expect(sections.envFacts![0]).toContain("6945");
    expect(sections.lexicon).toEqual(["the box → buildbox-9.local"]);
  });

  it("keeps a lane's spend inside its ceiling when enforcement is on", () => {
    const fat: CategoryOntology = {
      ...ONTOLOGY,
      scars: Array.from({ length: 40 }, (_, i) => ({
        id: `SCAR-${i + 1}`,
        approach: `approach number ${i + 1} that was tried and did not work in this environment`,
        whyDead: `it failed with a long and specific mechanism description number ${i + 1}`,
        evidenceSeq: 100 + i,
        failureClass: "tool-error" as const,
      })),
    };
    const { sections } = buildCategoryLaneContent(fat, { deadEnd: true }, "scar-section", 20);
    const enforced = serializeCheckpoint(
      { ...baseManifest(), categorySections: sections, categoryOntology: fat },
      6_000,
      { categorySections: { deadEnd: true }, enforceCategoryCeilings: true },
    );
    expect(enforced.categorySpend!.byCategory["dead-end"]).toBeLessThanOrEqual(300);
  });

  it("yields a provisional lane before an ablation-backed row under cap pressure", () => {
    const dense = baseManifest();
    dense.instincts = Array.from({ length: 6 }, (_, i) => ({
      id: `INST-${String(i + 1).padStart(2, "0")}`,
      trigger: `When running step ${i + 1} of the migration lane in /srv/work/lane-${i + 1}/src`,
      reflex: `do not re-run the incremental build; drop the cache directory and rebuild from the pinned toolchain`,
      why: `the incremental build silently links the previous lane's object files, producing ${i + 1} misattributed failures`,
      scope: "repo/env" as const,
      anchorSeq: 1000 + i * 37,
      lastConfirmedTurn: 30 - i,
    }));
    const { sections } = buildCategoryLaneContent(ONTOLOGY, ALL_FLAGS, "scar-section", 20);
    const manifest = { ...dense, categorySections: sections, categoryOntology: ONTOLOGY };
    const roomy = serializeCheckpoint(manifest, 6_000, { categorySections: ALL_FLAGS });
    const tight = serializeCheckpoint(manifest, 500, { categorySections: ALL_FLAGS });
    expect(tight.tokenCount).toBeLessThanOrEqual(500);
    // Every instinct core survives at the tight cap while the provisional lanes give way.
    expect(tight.renderedText).toContain("INST-01");
    expect(tight.renderedText).toContain("INST-06");
    expect(roomy.renderedText).toContain("## Session Lexicon");
    expect(tight.renderedText).not.toContain("## Session Lexicon");
  });
});

describe("WS-C1 the three dead-end forms, flag-selectable", () => {
  it("renders form 1 as its own scar-tuple section", () => {
    const { sections, scarInstincts } = buildCategoryLaneContent(
      ONTOLOGY,
      { deadEnd: true },
      "scar-section",
      20,
    );
    expect(scarInstincts).toEqual([]);
    expect(sections.deadEnd).toEqual(renderScarLines(ONTOLOGY.scars!));
  });

  it("renders form 2 as a cheap second instinct lane with no lifecycle boilerplate", () => {
    const { sections, scarInstincts } = buildCategoryLaneContent(
      ONTOLOGY,
      { deadEnd: true },
      "instinct-lane",
      20,
    );
    expect(sections.deadEnd).toBeUndefined();
    expect(scarInstincts).toHaveLength(1);
    const record = scarInstincts[0]!;
    expect(record.category).toBe("dead_end_scar");
    expect(record.appliesWhile).toBeUndefined();
    expect(record.recheckWhen).toBeUndefined();
  });

  it("renders form 3 as a full instinct line, paying the boilerplate", () => {
    const { scarInstincts } = buildCategoryLaneContent(
      ONTOLOGY,
      { deadEnd: true },
      "relaxed-recurrence",
      20,
    );
    const record = scarInstincts[0]!;
    expect(record.appliesWhile).toBeDefined();
    expect(record.recheckWhen).toBeDefined();
  });

  it("carries the same harvested tuples in all three forms", () => {
    const forms = ["scar-section", "instinct-lane", "relaxed-recurrence"] as const;
    const scarIds = forms.map((form) => {
      const content = buildCategoryLaneContent(ONTOLOGY, { deadEnd: true }, form, 20);
      return content.sections.deadEnd
        ? content.sections.deadEnd.length
        : content.scarInstincts.length;
    });
    expect(new Set(scarIds).size).toBe(1);
  });

  it("authors no dead-end lane at all when the form is unset", () => {
    const { sections, scarInstincts } = buildCategoryLaneContent(
      ONTOLOGY,
      { deadEnd: true },
      undefined,
      20,
    );
    expect(sections.deadEnd).toBeUndefined();
    expect(scarInstincts).toEqual([]);
  });

  it("serializes a form-2 scar as an instinct line without lifecycle clauses", () => {
    const { scarInstincts } = buildCategoryLaneContent(
      ONTOLOGY,
      { deadEnd: true },
      "instinct-lane",
      20,
    );
    const out = serializeCheckpoint(
      { ...baseManifest(), instincts: [...baseManifest().instincts, ...scarInstincts] },
      6_000,
    );
    const scarLine = out.renderedText
      .split("\n")
      .find((line) => line.includes("SCAR-01"))!;
    expect(scarLine).toBeDefined();
    expect(scarLine).not.toContain("Applies while:");
    expect(scarLine).not.toContain("Re-check when:");
  });
});

// ---------------------------------------------------------------------------
// Ontology assembly from an authoring response
// ---------------------------------------------------------------------------

describe("WS-C1 ontology assembly", () => {
  it("folds an authoring response into a prior ontology and reports transitions", () => {
    const ctx = buildCategoryEvidenceContext(allCards());
    const authored = parseCategoryAuthoringResponse(
      JSON.stringify({
        openLoops: [
          {
            awaited: "the owner answer on the release card",
            counterparty: "owner",
            unblockCondition: "the answer arrives as a reply",
            openedAtSeq: 1136,
            state: "answered",
            resolvedAtSeq: 4915,
          },
        ],
      }),
      ctx,
      { openLoops: true },
    );
    const result = assembleCategoryOntology(
      {
        openLoops: [
          {
            id: "LOOP-01",
            awaited: "the owner answer on the release card",
            counterparty: "owner",
            unblockCondition: "the answer arrives as a reply",
            openedAtSeq: 1136,
            state: "awaiting",
          },
        ],
      },
      authored,
      ctx,
      { openLoops: true },
      [],
    );
    expect(result.ontology.openLoops).toHaveLength(1);
    expect(result.ontology.openLoops![0]!.state).toBe("answered");
    expect(result.loopTransitions).toEqual([
      { id: "LOOP-01", from: "awaiting", to: "answered", seq: 4915 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// L0 — verification-only discipline
// ---------------------------------------------------------------------------

/**
 * Strip comments before scanning, so a doc comment that explains WHY the discipline exists
 * does not itself trip the check. The scan is over code and string literals only.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .map((line) => {
      // A `//` that is not inside a string literal starts a line comment. URLs inside strings
      // keep their `//` because the quote scan below stops the cut.
      let inSingle = false;
      let inDouble = false;
      let inTick = false;
      for (let i = 0; i < line.length - 1; i++) {
        const ch = line[i]!;
        if (ch === "'" && !inDouble && !inTick) inSingle = !inSingle;
        else if (ch === '"' && !inSingle && !inTick) inDouble = !inDouble;
        else if (ch === "`" && !inSingle && !inDouble) inTick = !inTick;
        else if (ch === "/" && line[i + 1] === "/" && !inSingle && !inDouble && !inTick) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n");
}

/**
 * Every string and template literal in a source file. The discipline is about what the writer
 * is TAUGHT, and what the writer is taught lives in string literals — a `verdict` identifier in
 * the supersession code is not a prompt, and scanning it would make the gate cry wolf.
 */
function stringLiterals(source: string): string {
  const out: string[] = [];
  const re = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
  for (const match of source.matchAll(re)) out.push(match[0]);
  return out.join("\n");
}

/** The modules that build what the writer is taught: prompts, predicates, and repair heuristics. */
const PROMPT_MODULES = [
  "pipeline/orchestrator.ts",
  "pipeline/prompts.ts",
  "jev/scan.ts",
  "jev/probes.ts",
  "jev/heuristic.ts",
  "jev/scanner.ts",
  "categories/authoring.ts",
  "categories/detection.ts",
  "categories/predicates.ts",
  "projection/scope-lint.ts",
] as const;

/**
 * The words a prompt must not carry. The contract's handle/verdict taxonomy sense is banned; the
 * addressable-handle sense (`dm:@user handle`) is authoring guidance the contract's own amendment
 * introduced, so only the taxonomy phrases are listed.
 */
const BANNED: Array<{ name: string; re: RegExp }> = [
  { name: "deletion test", re: /deletion[- ]test/i },
  { name: "ablation", re: /\bablation\b/i },
  { name: "rubric", re: /\brubric\b/i },
  { name: "probe", re: /\bprobe\b/i },
  { name: "verdict", re: /\bverdict\b/i },
  { name: "searchable fact", re: /searchable[- ]fact/i },
  { name: "search-recoverable", re: /search[- ]recoverab/i },
  { name: "residency", re: /\bresidency\b/i },
  { name: "submit_decision", re: /submit_decision/i },
  { name: "noise band", re: /noise (band|floor)/i },
  { name: "k=3", re: /\bk\s*=\s*3\b/ },
  { name: "checkpoint handle", re: /checkpoint handle/i },
  { name: "handles and verdicts", re: /handles? and verdicts?/i },
];

describe("WS-C1 L0 verification-only discipline", () => {
  /**
   * design/03: "no writer prompt, JEV predicate, or fallback heuristic in `src/` names the
   * deletion test, verdict, or handle vocabulary". The scan therefore covers the modules that
   * BUILD prompts and predicates — not the whole package, where the same words legitimately name
   * a scoring type (`replay.ts`'s rubric anchors) or describe a trim row's rationale.
   */
  it("keeps the audit vocabulary out of every prompt and predicate builder", () => {
    const srcRoot = path.resolve(process.cwd(), "src");
    const violations: string[] = [];
    for (const name of PROMPT_MODULES) {
      const code = stringLiterals(stripComments(readFileSync(path.join(srcRoot, name), "utf8")));
      for (const { name: label, re } of BANNED) {
        if (re.test(code)) violations.push(`src/${name} carries banned audit vocabulary '${label}'`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("distributes the design/26 v3 10,000-token budget and reorders pin-width-cap below boilerplate-eliminate", () => {
    expect(CONTENT_CAP_TOKENS).toBe(10_000);
    const budget = resolveCategoryBudget({}, 10_000);
    expect(budget.cap).toBe(10_000);
    expect(budget.allocated).toBe(10_000);
    expect(budget.unallocated).toBe(0);
    for (const [id, spec] of Object.entries(V3_BUDGET_EXPECTED.rows)) {
      const row = budget.rows.find((r) => r.id === id);
      expect(row, `missing v3 row ${id}`).toBeDefined();
      expect(row!.tokens).toBe(spec.tokens);
      expect(row!.evidenceGrade).toBe(spec.evidenceGrade);
      expect(row!.resident).toBe(spec.resident);
      expect(row!.yieldRank).toBe(spec.yieldRank);
    }
    expect(categoryCeiling(budget, "working-facts")).toBe(2_400);
    expect(categoryCeiling(budget, "extra-notes")).toBe(500);
    expect(categoryCeiling(budget, "next-steps")).toBe(550);
    expect(categoryCeiling(budget, "current-state-episodes")).toBe(1_400);
    expect(categoryCeiling(budget, "pins")).toBe(1_000);
    expect(categoryYieldOrder(budget)[0]).toBe("extra-notes");

    const hierarchy = resolveTrimHierarchy().map((r) => r.id);
    expect(hierarchy.indexOf("boilerplate-eliminate")).toBeLessThan(
      hierarchy.indexOf("pin-width-cap"),
    );
    expect(TRIM_HIERARCHY.find((r) => r.id === "hard-clamp")!.yieldRank).toBeGreaterThan(
      TRIM_HIERARCHY.find((r) => r.id === "pin-width-cap")!.yieldRank,
    );
  });
});

// ---------------------------------------------------------------------------
// End to end through the orchestrator
// ---------------------------------------------------------------------------

function categorySpan(): ProjectedSpan {
  const cards = allCards();
  return {
    sessionId: "sess-ws-c1",
    delegationDepth: 0,
    span: { start: 94, end: 3886 },
    cards,
    turnOutline: cards.map((c) => ({
      turn: c.turn,
      startTime: c.time,
      endTime: c.time + 1000,
      seqRange: c.seqRange,
      stepCount: 1,
      userExcerpt: c.userExcerpts[0]?.preview ?? "",
      toolNames: c.toolCalls.map((t) => t.name),
      ptcToolNames: [],
      errorCount: c.hasError ? 1 : 0,
      assistantClosing: c.assistantText.slice(0, 60),
    })),
    shadowedRouteTokenCount: 60_000,
    shadowedSeqs: cards.flatMap((c) => c.seqs),
    latestRequestHeader: {
      config: { provider: "magpie-anthropic", model: "zcode/GLM-5.4", reasoningEffort: "high" },
    },
    liveSurfacePrefix: [
      {
        seq: 1,
        type: "system/message",
        message: { role: "system", content: [{ type: "text", text: "SYS" }] },
        tokenCount: 20,
      },
    ],
    lastActivityTime: 1_700_000_060_000,
  };
}

function categoryJudge(): JudgeBackend {
  return {
    id: "mock-jev-c1",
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
        answers: req.questions.map((q) =>
          q.kind === "choose"
            ? {
                id: q.id,
                kind: "choose" as const,
                value: q.options?.[0]?.id ?? "",
                confidence: 0.8,
                basis: "calibrated" as const,
              }
            : q.kind === "rate"
              ? { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const }
              : { id: q.id, kind: "verify" as const, value: "yes", probability: 0.8, basis: "calibrated" as const },
        ),
      };
    },
  };
}

function categoryLlms(categoryResponse: string | undefined): {
  coldLlm: LlmClient;
  coldCalls: LlmGenerateRequest[];
} {
  const coldCalls: LlmGenerateRequest[] = [];
  const coldLlm: LlmClient = {
    async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      coldCalls.push(req);
      if (req.purpose === "pass2-categories") {
        return { text: categoryResponse ?? "{}", usage: { inputTokens: 100, outputTokens: 100 } };
      }
      if (req.purpose === "pass0-cold") {
        return {
          text: JSON.stringify({
            episodes: [{ id: "ep-17", title: "Lane 17", inclusionCriteria: "Lane 17", status: "open" }],
            priorEpisodeUpdates: [],
            instinctGuidance: "watch for traps",
          }),
        };
      }
      if (req.purpose === "pass2-episode") {
        return {
          text: JSON.stringify({
            title: "Lane 17",
            status: "open",
            summary: "Work in /tmp/systemf-task-17.",
            anchors: ["/tmp/systemf-task-17"],
          }),
        };
      }
      return { text: JSON.stringify({ instincts: [] }) };
    },
  };
  return { coldLlm, coldCalls };
}

describe("WS-C1 end to end", () => {
  const span = categorySpan();

  it("makes no authoring call and adds no field at default policy", async () => {
    const { coldLlm, coldCalls } = categoryLlms("{}");
    const orch = new OntoCompactOrchestrator({
      judgeBackend: categoryJudge(),
      primaryLlm: { async generate() { return { text: "{}" }; } },
      coldLlm,
      now: () => span.lastActivityTime + 1_000,
    });
    const result = await orch.compact(span, { cacheState: "cold" });
    expect(coldCalls.some((r) => r.purpose === "pass2-categories")).toBe(false);
    expect(result.checkpoint.manifest.categorySections).toBeUndefined();
    expect(result.checkpoint.manifest.categoryOntology).toBeUndefined();
    expect(result.diagnosticReceipt.categoryAuthoring).toBeUndefined();
  });

  it("authors, validates, renders and reports when a lane is flagged on", async () => {
    const response = JSON.stringify({
      scars: [
        {
          approach: "edit the polling test with a non-unique old_string",
          whyDead: "old_string matched 2 times",
          evidenceSeq: 3045,
          failureClass: "tool-error",
        },
        {
          approach: "an invented approach",
          whyDead: "an invented reason",
          evidenceSeq: 999_999,
          failureClass: "tool-error",
        },
      ],
    });
    const { coldLlm, coldCalls } = categoryLlms(response);
    const orch = new OntoCompactOrchestrator({
      judgeBackend: categoryJudge(),
      primaryLlm: { async generate() { return { text: "{}" }; } },
      coldLlm,
      now: () => span.lastActivityTime + 1_000,
      policy: { categorySections: { deadEnd: true }, deadEndForm: "scar-section" },
    });
    const result = await orch.compact(span, { cacheState: "cold" });

    expect(coldCalls.filter((r) => r.purpose === "pass2-categories")).toHaveLength(1);
    expect(result.checkpoint.renderedText).toContain("## Dead-End Knowledge");
    expect(result.checkpoint.renderedText).toContain("old_string matched 2 times");
    expect(result.checkpoint.renderedText).not.toContain("an invented approach");
    expect(result.checkpoint.manifest.categoryOntology?.scars).toHaveLength(1);

    const receipt = result.diagnosticReceipt.categoryAuthoring!;
    expect(receipt.lanes).toEqual(["dead-end"]);
    expect(receipt.deadEndForm).toBe("scar-section");
    expect(receipt.authoringCallRan).toBe(true);
    expect(receipt.accepted["dead-end"]).toBe(1);
    expect(receipt.dropped.some((d) => d.reason === "seq-not-in-span")).toBe(true);
    expect(receipt.evidenceCandidates["dead-end"]).toBeGreaterThan(0);
  });

  it("promotes scars into the instinct track for the two lane forms", async () => {
    const response = JSON.stringify({
      scars: [
        {
          approach: "edit the polling test with a non-unique old_string",
          whyDead: "old_string matched 2 times",
          evidenceSeq: 3045,
          failureClass: "tool-error",
        },
      ],
    });
    for (const form of ["instinct-lane", "relaxed-recurrence"] as const) {
      const { coldLlm } = categoryLlms(response);
      const orch = new OntoCompactOrchestrator({
        judgeBackend: categoryJudge(),
        primaryLlm: { async generate() { return { text: "{}" }; } },
        coldLlm,
        now: () => span.lastActivityTime + 1_000,
        policy: { categorySections: { deadEnd: true }, deadEndForm: form },
      });
      const result = await orch.compact(span, { cacheState: "cold" });
      expect(result.checkpoint.renderedText).not.toContain("## Dead-End Knowledge");
      expect(result.checkpoint.renderedText).toContain("SCAR-01");
      expect(result.diagnosticReceipt.categoryAuthoring!.deadEndForm).toBe(form);
    }
  });

  it("sends no prompt carrying the audit vocabulary", async () => {
    const { coldLlm } = categoryLlms("{}");
    const orch = new OntoCompactOrchestrator({
      judgeBackend: categoryJudge(),
      primaryLlm: { async generate() { return { text: "{}" }; } },
      coldLlm,
      now: () => span.lastActivityTime + 1_000,
      policy: { categorySections: ALL_FLAGS, deadEndForm: "scar-section" },
    });
    const result = await orch.compact(span, { cacheState: "cold" });
    const sent = [...result.primaryLlmRequests, ...result.coldLlmRequests];
    expect(sent.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const req of sent) {
      const text = [
        req.system ?? "",
        ...req.messages.flatMap((m) =>
          m.content.map((block) => (block.type === "text" ? block.text : "")),
        ),
      ].join("\n");
      for (const { name, re } of BANNED) {
        if (re.test(text)) violations.push(`${req.purpose} prompt carries '${name}'`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("distributes the design/26 v3 10,000-token budget and reorders pin-width-cap below boilerplate-eliminate", () => {
    expect(CONTENT_CAP_TOKENS).toBe(10_000);
    const budget = resolveCategoryBudget({}, 10_000);
    expect(budget.cap).toBe(10_000);
    expect(budget.allocated).toBe(10_000);
    expect(budget.unallocated).toBe(0);
    for (const [id, spec] of Object.entries(V3_BUDGET_EXPECTED.rows)) {
      const row = budget.rows.find((r) => r.id === id);
      expect(row, `missing v3 row ${id}`).toBeDefined();
      expect(row!.tokens).toBe(spec.tokens);
      expect(row!.evidenceGrade).toBe(spec.evidenceGrade);
      expect(row!.resident).toBe(spec.resident);
      expect(row!.yieldRank).toBe(spec.yieldRank);
    }
    expect(categoryCeiling(budget, "working-facts")).toBe(2_400);
    expect(categoryCeiling(budget, "extra-notes")).toBe(500);
    expect(categoryCeiling(budget, "next-steps")).toBe(550);
    expect(categoryCeiling(budget, "current-state-episodes")).toBe(1_400);
    expect(categoryCeiling(budget, "pins")).toBe(1_000);
    expect(categoryYieldOrder(budget)[0]).toBe("extra-notes");

    const hierarchy = resolveTrimHierarchy().map((r) => r.id);
    expect(hierarchy.indexOf("boilerplate-eliminate")).toBeLessThan(
      hierarchy.indexOf("pin-width-cap"),
    );
    expect(TRIM_HIERARCHY.find((r) => r.id === "hard-clamp")!.yieldRank).toBeGreaterThan(
      TRIM_HIERARCHY.find((r) => r.id === "pin-width-cap")!.yieldRank,
    );
  });
});
