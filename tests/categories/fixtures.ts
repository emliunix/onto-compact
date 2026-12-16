/**
 * WS-C0 neutrality fixtures: the deterministic inputs the behavior-neutrality gate
 * serializes, parses, and scans both before and after the scaffolding lands.
 *
 * Every builder here is pure and content-agnostic — no session, host, or repository
 * literal — so the golden artifact (`tests/data/ws-c0-neutrality-golden.json`) is
 * reproducible from this file alone.
 */
import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";

import type {
  CheckpointManifest,
  EpisodeRecord,
  InstinctRecord,
  Pass0Ontology,
  PinnedConstraint,
  StepCard,
} from "../../src/types.js";
import type { UuidEvidenceIndex } from "../../src/projection/scope-lint.js";

export function simpleManifest(): CheckpointManifest {
  return {
    schemaVersion: 2,
    episodes: [
      {
        id: "ep-17",
        title: "Task #17 Polling Recovery",
        status: "open",
        summary:
          "Fixed polling teardown with commits 72ed403 and 88408a5.\nAwaiting independent review before live install.",
        anchors: ["72ed403", "88408a5", "/tmp/work-task-17"],
        seqRanges: [{ start: 2081, end: 3165 }],
        lastUpdatedTurn: 13,
      },
    ],
    instincts: [
      {
        id: "INST-01",
        trigger: "Running the test suite in /tmp/work-task-17",
        reflex: "Invoke .venv/bin/python directly; never run the wrapper",
        why: "the wrapper silently downgrades the pinned dependency",
        scope: "repo/env",
        anchorSeq: 2542,
        lastConfirmedTurn: 12,
        category: "repo_harness_trap",
        appliesWhile: "the lockfile pins 22.7 and the environment runs 22.8",
        recheckWhen: "lockfile bumped",
        exactRefs: ["/tmp/work-task-17/.venv/bin/python", "22.8"],
      },
    ],
    pinnedConstraints: [
      {
        id: "PIN-01",
        cardId: "T12-S01",
        seq: 2098,
        probability: 0.95,
        text: "Commit/push only when asked;\nnever force/rebase/amend.",
        tokenCount: 15,
        truncated: false,
      },
    ],
    crossEpisodeDependencies: ["Keep #15 strictly isolated from #17 worktree"],
    activeNextSteps: ["Wait for the independent review on #17"],
  };
}

/** Over-budget on purpose: forces every rung of the trim ladder, including the hard clamp. */
export function denseManifest(): CheckpointManifest {
  const instincts: InstinctRecord[] = Array.from({ length: 25 }, (_, i) => ({
    id: `INST-${String(i + 1).padStart(2, "0")}`,
    trigger: `When the agent reaches step ${i + 1} of the migration lane in /srv/work/lane-${i + 1}/src and the build cache reports a stale artifact`,
    reflex: `do not re-run the incremental build; drop the cache directory first and rebuild from the pinned toolchain`,
    why: `the incremental build silently links the previous lane's object files, which produced ${i + 1} misattributed failures`,
    scope: i % 3 === 0 ? "user" : i % 3 === 1 ? "repo/env" : "session",
    anchorSeq: 1000 + i * 37,
    ...(i % 4 === 0 ? { provisional: true } : {}),
    lastConfirmedTurn: 30 - i,
    category: i % 2 === 0 ? "repo_harness_trap" : "collaboration_norm",
    ...(i % 2 === 0
      ? {
          appliesWhile: `the lane-${i + 1} toolchain stays pinned at revision ${i + 1}.4 and the cache directory is writable`,
          recheckWhen: `the lane-${i + 1} toolchain revision moves or the cache is disabled`,
        }
      : {}),
    exactRefs: [
      `/srv/work/lane-${i + 1}/src/cache`,
      `revision-${i + 1}.4`,
      `lane-${i + 1}`,
    ],
  }));

  const pinnedConstraints: PinnedConstraint[] = Array.from({ length: 7 }, (_, i) => ({
    id: `PIN-${String(i + 1).padStart(2, "0")}`,
    cardId: `T${String(i + 1).padStart(2, "0")}-S01`,
    seq: 900 + i * 11,
    probability: 0.97 - i * 0.01,
    text: `Never publish lane-${i + 1} artifacts without an explicit owner approval gate; the approval is per-lane and never carries across lanes.`,
    tokenCount: 40,
    truncated: false,
    scope: i % 2 === 0 ? "global" : "episode",
    ...(i % 2 === 1 ? { episodeId: `ep-${i + 1}` } : {}),
  }));

  const episodes: EpisodeRecord[] = [
    {
      id: "ep-1",
      title: "Lane 1 migration",
      status: "open",
      summary: Array.from(
        { length: 12 },
        (_, i) =>
          `Open narrative line ${i + 1}: the migration lane carries ${i + 1} pending sub-steps and an unresolved review question.`,
      ).join("\n"),
      anchors: Array.from({ length: 30 }, (_, i) => `/srv/work/lane-1/src/module-${i}/index.ts`),
      seqRanges: [{ start: 100, end: 900 }],
      lastUpdatedTurn: 30,
    },
    {
      id: "ep-2",
      title: "Lane 2 handoff",
      status: "open",
      summary: "Handoff pending.\nSecond line of open narrative.",
      anchors: ["/srv/work/lane-2", "lane-2"],
      seqRanges: [{ start: 901, end: 1400 }],
      lastUpdatedTurn: 28,
    },
    {
      id: "ep-3",
      title: "Lane 3 closure",
      status: "closed",
      summary: Array.from(
        { length: 14 },
        (_, i) => `Closed narrative line ${i + 1}: the lane was retired after the decision at seq ${300 + i}.`,
      ).join("\n"),
      anchors: Array.from({ length: 20 }, (_, i) => `/srv/work/lane-3/src/closed-${i}.ts`),
      seqRanges: [
        { start: 1401, end: 1600 },
        { start: 1601, end: 1800 },
      ],
      lastUpdatedTurn: 20,
    },
    {
      id: "ep-4",
      title: "Lane 4 closure",
      status: "closed",
      summary: "Small closed decision: declined the lane-4 rollout.",
      anchors: ["/srv/work/lane-4"],
      seqRanges: [{ start: 1801, end: 1803 }],
      lastUpdatedTurn: 19,
    },
  ];

  return {
    schemaVersion: 2,
    episodes,
    instincts,
    pinnedConstraints,
    crossEpisodeDependencies: Array.from(
      { length: 6 },
      (_, i) => `Lane ${i + 1} depends on the lane-${i + 2} worktree root staying untouched`,
    ),
    activeNextSteps: Array.from(
      { length: 6 },
      (_, i) => `Next step ${i + 1}: finish the lane-${i + 1} verification before the review`,
    ),
    supersededInstincts: Array.from({ length: 4 }, (_, i) => ({
      id: `INST-OLD-${i + 1}`,
      trigger: `Retired trigger ${i + 1}`,
      anchorSeq: 400 + i,
      supersededBy: `INST-${String(i + 1).padStart(2, "0")}`,
      evidenceSeq: 410 + i,
      supersededAtTurn: 10 + i,
    })),
  };
}

/** Tilde paths + a bare UUID prefix: exercises the canonicalization options. */
export function tildeUuidManifest(): CheckpointManifest {
  return {
    schemaVersion: 2,
    episodes: [
      {
        id: "ep-9",
        title: "Thread follow-up",
        status: "open",
        summary: "Thread f54dd645 follow-up is open.",
        anchors: ["f54dd645", "~/work/thread/deep/file.ts", "~/work/thread"],
        seqRanges: [{ start: 10, end: 40 }],
        lastUpdatedTurn: 3,
      },
    ],
    instincts: [
      {
        id: "INST-09",
        trigger: "When resuming the thread f54dd645 work",
        reflex: "read ~/work/thread/deep/file.ts before editing the shallow parent",
        why: "the shallow parent is a stale mirror",
        scope: "session",
        anchorSeq: 12,
        lastConfirmedTurn: 3,
      },
    ],
    pinnedConstraints: [],
  };
}

export const TILDE_UUID_INDEX: UuidEvidenceIndex = {
  byPrefix: new Map([["f54dd645", "f54dd645-ddf7-4a1e-9c0b-6a5f1c2d3e4f"]]),
  standaloneBare: new Set<string>(),
};

/** A foreign `dsh-compaction-basic` style summary: the manifest-less parse path. */
export const LEGACY_BASIC_TEXT = [
  "<compacted-summary>",
  "## Summary",
  "The session worked on lane migration and a review handoff.",
  "Anchors: /srv/work/lane-1/src/index.ts and commit 72ed403.",
  "</compacted-summary>",
].join("\n");

/** A checkpoint whose embedded manifest block is truncated mid-JSON. */
export const CORRUPT_MANIFEST_TEXT = [
  "<compacted-summary>",
  "## Active Instincts & Constraints",
  "- INST-01 [session; seq 12]: When X -> Y (Why: Z)",
  "```json onto-compact-manifest",
  '{"schemaVersion": 2, "episodes": [',
  "```",
  "</compacted-summary>",
].join("\n");

export interface SerializeCase {
  name: string;
  manifest: CheckpointManifest;
  cap: number;
  options?: { homePrefix?: string | undefined; uuidIndex?: UuidEvidenceIndex | undefined };
}

export const V3_BUDGET_EXPECTED = {
  cap: 10_000,
  rows: {
    "extra-notes": { tokens: 500, evidenceGrade: "provisional", resident: true, yieldRank: 10 },
    lexicon: { tokens: 0, evidenceGrade: "provisional", resident: false, yieldRank: 11 },
    "dead-end": { tokens: 0, evidenceGrade: "provisional", resident: false, yieldRank: 12 },
    "open-loops": { tokens: 0, evidenceGrade: "provisional", resident: false, yieldRank: 13 },
    "env-facts": { tokens: 0, evidenceGrade: "provisional", resident: false, yieldRank: 14 },
    "current-state-episodes": { tokens: 1_400, evidenceGrade: "provisional", resident: true, yieldRank: 20 },
    "verdicts-boilerplate": { tokens: 900, evidenceGrade: "ablation-backed", resident: true, yieldRank: 30 },
    handles: { tokens: 900, evidenceGrade: "ablation-backed", resident: true, yieldRank: 70 },
    "working-facts": { tokens: 2_400, evidenceGrade: "provisional", resident: true, yieldRank: 75 },
    "next-steps": { tokens: 550, evidenceGrade: "provisional", resident: true, yieldRank: 80 },
    pins: { tokens: 1_000, evidenceGrade: "provisional", resident: true, yieldRank: 85 },
    verdicts: { tokens: 2_000, evidenceGrade: "ablation-backed", resident: true, yieldRank: 90 },
    intent: { tokens: 350, evidenceGrade: "density-inferred", resident: true, yieldRank: 95 },
  },
} as const;

export function serializeCases(): SerializeCase[] {
  return [
    { name: "simple@6000", manifest: simpleManifest(), cap: 6_000 },
    { name: "dense@6000", manifest: denseManifest(), cap: 6_000 },
    { name: "dense@1800", manifest: denseManifest(), cap: 1_800 },
    { name: "dense@700", manifest: denseManifest(), cap: 700 },
    { name: "dense@220", manifest: denseManifest(), cap: 220 },
    { name: "tilde-uuid@6000", manifest: tildeUuidManifest(), cap: 6_000 },
    {
      name: "tilde-uuid@6000+canonical",
      manifest: tildeUuidManifest(),
      cap: 6_000,
      options: { homePrefix: "/home/agent", uuidIndex: TILDE_UUID_INDEX },
    },
  ];
}

// ---------------------------------------------------------------------------
// JEV wire fixtures
// ---------------------------------------------------------------------------

export function makeJevCards(count = 6): StepCard[] {
  return Array.from({ length: count }, (_, index) => {
    const turn = Math.floor(index / 3) + 1;
    const step = (index % 3) + 1;
    const seq = 10 + index * 5;
    return {
      cardId: `T${String(turn).padStart(2, "0")}-S${String(step).padStart(2, "0")}`,
      turn,
      step,
      time: 1_700_000_000_000 + index * 1000,
      seqRange: { start: seq, end: seq + 3 },
      seqs: [seq, seq + 1, seq + 2, seq + 3],
      userExcerpts:
        index % 2 === 0
          ? [
              {
                seq,
                sourceKind: "user",
                preview: `Directive ${index}: never publish without an approval gate`,
                fullText: `Directive ${index}: never publish without an approval gate`,
              },
            ]
          : [],
      assistantText: `Step ${index} working on the lane.`,
      toolCalls: [
        {
          seq: seq + 1,
          callId: `c_${index}`,
          name: "bash",
          argsPreview: "ls",
          rawArguments: '{"command":"ls"}',
        },
      ],
      ptcDispatches: [],
      toolOutputs: [
        {
          seq: seq + 2,
          callId: `c_${index}`,
          toolName: "bash",
          isError: index === 3,
          preview: "ok",
          fullText: "ok",
          tokenCount: 5,
        },
      ],
      hasError: index === 3,
      rawTokenCount: 250,
      cardTokenEstimate: 120,
    } satisfies StepCard;
  });
}

export const JEV_ONTOLOGY: Pass0Ontology = {
  episodes: [
    { id: "noise", title: "Noise", inclusionCriteria: "Should be stripped", status: "closed" },
    { id: "ep-a", title: "Lane A", inclusionCriteria: "Lane A migration", status: "open" },
    { id: "ep-b", title: "Lane B", inclusionCriteria: "Lane B handoff", status: "open" },
  ],
  priorEpisodeUpdates: [],
  instinctGuidance: "Watch for corrections, traps, and hard constraints.",
  cacheState: "cold",
};

export interface RecordedJevRequest {
  questionIds: string[];
  questions: unknown;
  stateTokens: number;
}

/**
 * A deterministic recording backend: answers are a pure function of the question id, so the
 * recorded wire shape and the resulting classification are byte-stable across runs.
 */
export function recordingBackend(
  recorded: RecordedJevRequest[],
  estimateTokens: (text: string) => number,
): JudgeBackend {
  return {
    id: "recording-jev",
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
      recorded.push({
        questionIds: req.questions.map((q) => q.id),
        questions: req.questions,
        stateTokens: estimateTokens(JSON.stringify(req.state)),
      });
      const answers = req.questions.map((q) => {
        if (q.kind === "choose") {
          return {
            id: q.id,
            kind: "choose" as const,
            value: "ep-a",
            confidence: 0.82,
            distribution: [0.82, 0.18],
            basis: "calibrated" as const,
          };
        }
        if (q.kind === "rate") {
          return {
            id: q.id,
            kind: "rate" as const,
            value: "high",
            distribution: [0, 0, 0.1, 0.8, 0.1],
            basis: "calibrated" as const,
          };
        }
        return {
          id: q.id,
          kind: "verify" as const,
          value: "yes",
          probability: 0.73,
          basis: "calibrated" as const,
        };
      });
      return { answers };
    },
  };
}
