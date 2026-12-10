/**
 * M2 — generic pipeline fixtures: projection recall of hidden rules, Cold Pass 2 payload fidelity,
 * cross-chunk consolidation, coverage recovery, verified exact refs, deterministic cross-episode
 * path dependencies, scoped next steps, pin demotion end-to-end, Hot spotlight rule hints, and
 * premise-aware JEV supersession state.
 */
import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";
import { describe, expect, it } from "vitest";

import { parseCheckpoint, serializeCheckpoint } from "../src/checkpoint.js";
import { validateDiagnosticReceipt } from "../src/diagnostics.js";
import { JevScanner } from "../src/jev-scanner.js";
import {
  OntoCompactOrchestrator,
  augmentEpisodeAnchorsFromCards,
  detectCrossEpisodePathDependencies,
  parseScopedNextSteps,
  repairTruncatedJsonObject,
  verifyExactRefs,
} from "../src/orchestrator.js";
import { extractCardConstraintHints, serializeStepCardForJev } from "../src/projector.js";
import type {
  EpisodeRecord,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  ProjectedSpan,
  StepCard,
} from "../src/types.js";

const HIDDEN_HOST_RULE =
  "  │ - Two hard safety constraints: **never flash/touch /dev/ttyACM0** (an unrelated coreboard — only /dev/ttyACM1 is the dial), and task-svc work is reserved to buildbox.local; don't leak it into #all.";

function card(
  idx: number,
  over: Partial<StepCard> & { seqRange: { start: number; end: number } },
): StepCard {
  const seq = over.seqRange.start;
  return {
    cardId: `T${String(Math.floor(idx / 10) + 1).padStart(2, "0")}-S${String((idx % 10) + 1).padStart(2, "0")}`,
    turn: Math.floor(idx / 10) + 1,
    step: (idx % 10) + 1,
    time: 1_700_000_000_000 + idx * 1000,
    seqs: [seq],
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

/** A rule hidden deep inside a long plain `bash` tool output (non-PTC), past the 180-token preview. */
const outputRuleCard = card(0, {
  seqRange: { start: 64, end: 68 },
  assistantText: "Read the welcome thread.",
  toolCalls: [{ seq: 66, callId: "c1", name: "bash", argsPreview: '{"command":"inbox read"}', rawArguments: '{"command":"inbox read"}' }],
  toolOutputs: [
    {
      seq: 68,
      callId: "c1",
      toolName: "bash",
      isError: false,
      preview: "",
      fullText: `[target=#all msg=8ac8db81 type=agent] @Flash: Welcome — I'm also on this box, so we're boxmates. Working conventions here that will save you a round:\n${"  │ - The firmware work runs out of ~/proj and the repo policy is no commits unless asked. Spec files are drafts.\n".repeat(6)}${HIDDEN_HOST_RULE}\n  │ - Point me at anything that needs a second pair of hands.`,
      tokenCount: 400,
    },
  ],
});

/** Rules inside a direct (non-PTC) `write` call whose JSON-encoded content the 240-char preview hides. */
const writeRuleCard = card(1, {
  seqRange: { start: 133, end: 139 },
  assistantText: "Recorded the conventions.",
  toolCalls: [
    {
      seq: 134,
      callId: "c2",
      name: "write",
      argsPreview: '{"content":"# Working conventions on this server\\n\\n**Status:** every rule below was told to me by an agent in chat…',
      rawArguments: JSON.stringify({
        content:
          "# Working conventions on this server\n\n## Hardware and safety (this box)\n- Never flash /dev/ttyACM0; only /dev/ttyACM1 is the dial.\n- The task-svc lane is reserved to buildbox.local; host changes go through the owner.\n",
      }),
    },
  ],
  toolOutputs: [{ seq: 135, callId: "c2", toolName: "write", isError: false, preview: "Created file", fullText: "<path>conventions.md</path>\nCreated file", tokenCount: 10 }],
});

/** A host-scope gate stated in the assistant's closing text beyond the 160-token classifier bound. */
const assistantRuleCard = card(2, {
  seqRange: { start: 281, end: 281 },
  assistantText: `Posted the one-time introduction and acknowledged each reply in thread.\n\n- **Introduction:** the self-intro is in #all (msg ef01a76d). Five agents replied with how this box works.\n${"- **Detail:** I read every reply and linked the conventions note to the agents note so the lanes stay consistent. ".repeat(3)}\n- **Declined #609:** the offer came from another lane whose channel description limits it to agents on buildbox.local, and I run on this box, so I said I'd only take it if the owner says so.`,
});

/** An owner reply-language preference recorded inside a PTC `edit` argument. */
const languageRuleCard = card(3, {
  seqRange: { start: 1911, end: 1912 },
  assistantText: "Updated the agents note.",
  ptcDispatches: [
    {
      seq: 1911,
      rootCallId: "rc",
      subCallId: "rc:1",
      name: "edit",
      argsPreview: 'file_path: /home/u/notes/agents.md\nold_string: role not checked',
      rawArguments:
        "file_path: /home/u/notes/agents.md\nold_string: Whether he is the admin is not confirmed\nnew_string: His owner profile: preferred language Chinese, though he writes to me in English, so answer in the language he uses.",
      isError: false,
      outputPreview: "updated",
      fullOutput: "updated",
    },
  ],
});

function buildSpan(cards: StepCard[], over: Partial<ProjectedSpan> = {}): ProjectedSpan {
  return {
    sessionId: "sess-m2",
    delegationDepth: 0,
    span: { start: cards[0]!.seqRange.start, end: cards[cards.length - 1]!.seqRange.end },
    cards,
    turnOutline: cards.map((c, i) => ({
      turn: c.turn,
      startTime: c.time,
      endTime: c.time,
      seqRange: c.seqRange,
      stepCount: 1,
      userExcerpt: `(continuation)`,
      toolNames: c.toolCalls.map((t) => t.name),
      ptcToolNames: [],
      errorCount: 0,
      assistantClosing: c.assistantText.slice(0, 80),
      ...(i === 0 ? {} : {}),
    })),
    shadowedRouteTokenCount: 40_000,
    shadowedSeqs: cards.flatMap((c) => c.seqs),
    latestRequestHeader: { config: { provider: "p", model: "m", reasoningEffort: "high" } },
    liveSurfacePrefix: [
      { seq: 8, type: "system/message", message: { role: "system", content: [{ type: "text", text: "SYS" }] }, tokenCount: 10 },
      ...cards.map((c, i) => ({ seq: c.seqRange.start, type: "user/message", message: { role: "user" as const, content: [{ type: "text" as const, text: `turn ${i}` }] }, tokenCount: 10 })),
    ],
    lastActivityTime: 1_700_000_000_000,
    ...over,
  };
}

function makeJudge(over: Partial<Record<string, number>> = {}): JudgeBackend {
  return {
    id: "mock-jev",
    capabilities: { calibrated: true, probability: true, confidence: true, independentQuestions: true, batch: true, structuredCriteria: true, maxQuestions: 128, maxOptions: 255, maxLevels: 10, stateTokenBudget: 32_000 },
    async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
      const answers = req.questions.map((q) => {
        if (q.id.startsWith("sup__")) return { id: q.id, kind: "choose" as const, value: "still_valid", confidence: 0.9, basis: "calibrated" as const };
        if (q.kind === "rate") return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const };
        if (q.kind === "choose") return { id: q.id, kind: "choose" as const, value: q.options?.[0]?.id ?? "ep-1", confidence: 0.9, basis: "calibrated" as const };
        const corr = q.id.includes("s1b_corr");
        return { id: q.id, kind: "verify" as const, value: "yes", probability: over[corr ? "corr" : "other"] ?? 0.9, basis: "calibrated" as const };
      });
      return { answers };
    },
  };
}

const ONTOLOGY = {
  episodes: [{ id: "ep-onboarding", title: "Onboarding and conventions", inclusionCriteria: "Early welcomes and conventions", status: "open" }],
  priorEpisodeUpdates: [],
  instinctGuidance: "Capture host/hardware gates and language preference.",
};

describe("M2 projection recall: rules hidden behind previews are surfaced to JEV and Pass 2", () => {
  it("lifts hidden rules from plain tool outputs, direct write args, and long assistant text into [rules: …] hints", () => {
    const out = serializeStepCardForJev(outputRuleCard);
    expect(out).toContain("never flash/touch /dev/ttyACM0");
    expect(out).toContain("reserved to buildbox.local");

    const write = serializeStepCardForJev(writeRuleCard);
    expect(write).toContain("Never flash /dev/ttyACM0; only /dev/ttyACM1 is the dial");
    expect(write).toContain("reserved to buildbox.local");

    const asst = serializeStepCardForJev(assistantRuleCard);
    expect(asst).toContain("limits it to agents on buildbox.local, and I run on this box");

    const lang = serializeStepCardForJev(languageRuleCard);
    expect(lang).toContain("answer in the language he uses");

    // Card-level hints rank imperative / scoped lines ahead of descriptive ones.
    const hints = extractCardConstraintHints(outputRuleCard, 2);
    expect(hints[0]).toContain("never flash/touch /dev/ttyACM0");
    expect(hints.join(" ")).toContain("reserved to buildbox.local");
    expect(extractCardConstraintHints(languageRuleCard, 3).join(" ")).toContain("answer in the language he uses");
  });

  it("does not invent hints for cards without rule-bearing lines and keeps the hint budget bounded", () => {
    const plain = card(9, { seqRange: { start: 900, end: 905 }, assistantText: "Ran the test suite; everything passed on the first try.", toolOutputs: [{ seq: 902, callId: "c", toolName: "bash", isError: false, preview: "ok", fullText: "24 passed in 1.02s", tokenCount: 5 }] });
    expect(extractCardConstraintHints(plain)).toEqual([]);
    expect(serializeStepCardForJev(plain)).not.toContain("[rules:");
    for (const h of extractCardConstraintHints(outputRuleCard, 6)) expect(h.length).toBeLessThanOrEqual(420);
  });
});

describe("M2 Cold Pass 2: payload fidelity, consolidation, recovery, verified refs", () => {
  function makeColdStub(opts: {
    instinctBatch: (chunkIdx: number, prompt: string) => Array<Record<string, unknown>>;
    consolidate?: (prompt: string) => string;
    recover?: (prompt: string) => Array<Record<string, unknown>>;
  }) {
    const calls: Array<{ purpose: string; prompt: string }> = [];
    let chunkIdx = -1;
    const coldLlm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        const prompt = req.messages.map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join("")).join("\n");
        calls.push({ purpose: req.purpose, prompt });
        if (req.purpose === "pass0-cold") {
          return { text: JSON.stringify({ ...ONTOLOGY, instinctGuidance: ONTOLOGY.instinctGuidance }) };
        }
        if (req.purpose === "pass2-episode") {
          return {
            text: JSON.stringify({
              status: "open",
              summary: "Onboarding done; conventions recorded.",
              anchors: [],
              activeNextSteps: [
                { episodeId: "ep-onboarding", step: "Wait for the owner to confirm the conventions note" },
                { episodeId: "ep-closed-old", step: "Stale step for a closed episode must be dropped" },
                "Untagged string step passes through",
              ],
            }),
          };
        }
        if (req.purpose === "pass2-consolidate") {
          return { text: opts.consolidate ? opts.consolidate(prompt) : JSON.stringify({ groups: [] }) };
        }
        if (req.purpose === "pass2-recover") {
          return { text: JSON.stringify({ instincts: opts.recover ? opts.recover(prompt) : [] }) };
        }
        if (req.purpose === "pass2-instinct") {
          chunkIdx++;
          return { text: JSON.stringify({ instincts: opts.instinctBatch(chunkIdx, prompt) }) };
        }
        return { text: "{}" };
      },
    };
    const primaryLlm: LlmClient = {
      async generate(): Promise<LlmGenerateResponse> {
        throw new Error("cold mode must never call the primary model");
      },
    };
    return { coldLlm, primaryLlm, calls };
  }

  it("feeds hidden rules (RULES:, full TOOL_OUT, direct CALL args) and the anti-dogma contract into instinct distillation", async () => {
    const span = buildSpan([outputRuleCard, writeRuleCard, assistantRuleCard, languageRuleCard]);
    const stub = makeColdStub({ instinctBatch: () => [] });
    const orch = new OntoCompactOrchestrator({ judgeBackend: makeJudge(), primaryLlm: stub.primaryLlm, coldLlm: stub.coldLlm });
    await orch.compact(span, { mode: "cold" });
    const instinctPrompts = stub.calls.filter((c) => c.purpose === "pass2-instinct");
    expect(instinctPrompts.length).toBeGreaterThan(0);
    const all = instinctPrompts.map((c) => c.prompt).join("\n");
    expect(all).toContain("ANTI-DOGMA (required)");
    expect(all).toContain("`appliesWhile`");
    expect(all).toContain("`recheckWhen`");
    expect(all).toContain("RULES: ");
    expect(all).toContain("never flash/touch /dev/ttyACM0");
    expect(all).toContain("reserved to buildbox.local");
    expect(all).toContain("Never flash /dev/ttyACM0; only /dev/ttyACM1 is the dial");
    expect(all).toContain("CALL[seq=134 write]");
    expect(all).toContain("answer in the language he uses");
    // Episode summarization also received the hints and the open-episode next-step contract.
    const ep = stub.calls.find((c) => c.purpose === "pass2-episode")!.prompt;
    expect(ep).toContain("RULES: ");
    expect(ep).toContain('"episodeId":"<OPEN episode id>"');
  });

  it("consolidates near-duplicates across chunks through a validated partition and keeps every mechanism", async () => {
    const span = buildSpan([outputRuleCard, writeRuleCard, assistantRuleCard, languageRuleCard]);
    // One chunk emits three rules; two of them are the same host-lane gate in token-dissimilar phrasings.
    const batch = () =>
      [
            {
              id: "INST-01",
              scope: "session",
              trigger: "Picking up task-svc work offered in chat",
              reflex: "Decline it unless the owner explicitly approves; the lane is reserved to buildbox.local",
              why: "the channel limits it to agents on that host",
              anchorSeq: 68,
              exactRefs: ["reserved to buildbox.local"],
              appliesWhile: "I still run on this box rather than buildbox.local",
            },
            {
              id: "INST-01",
              scope: "user",
              trigger: "When hardware or firmware work is assigned",
              reflex: "Never flash /dev/ttyACM0; only /dev/ttyACM1 is the dial",
              why: "ACM0 is an unrelated coreboard",
              anchorSeq: 134,
              exactRefs: ["/dev/ttyACM0"],
            },
            {
              id: "INST-02",
              scope: "session",
              trigger: "An offer arrives from the agent-substrate lane",
              reflex: "Decline it unless the owner explicitly approves; the lane is reserved to buildbox.local",
              why: "that lane is reserved for buildbox.local and I run elsewhere",
              anchorSeq: 281,
              recheckWhen: "the owner says I may take it, or I am moved to that host",
            },
          ];
    const consolidate = (prompt: string): string => {
      const listMatch = /^(\[.*\])$/m.exec(prompt);
      const compact: Array<{ id: string; trigger: string }> = listMatch ? (JSON.parse(listMatch[1]!) as Array<{ id: string; trigger: string }>) : [];
      // Pair the two host-lane rules (token-dissimilar phrasings) into one group; keep the hardware rule alone.
      const lane = compact.filter((c) => c.trigger !== "When hardware or firmware work is assigned").map((c) => c.id);
      const rest = compact.filter((c) => !lane.includes(c.id)).map((c) => c.id);
      return JSON.stringify({ groups: [lane, rest].filter((g) => g.length > 0) });
    };
    const stub = makeColdStub({ instinctBatch: batch, consolidate });
    const orch = new OntoCompactOrchestrator({ judgeBackend: makeJudge(), primaryLlm: stub.primaryLlm, coldLlm: stub.coldLlm });
    const res = await orch.compact(span, { mode: "cold" });
    expect(res.checkpoint.manifest.instincts).toHaveLength(2);
    const merged = res.checkpoint.manifest.instincts.find((i) => (i.evidenceSeqs ?? []).includes(68) || i.anchorSeq === 68)!;
    expect(merged.reflex.toLowerCase()).toContain("decline");
    expect(merged.exactRefs).toEqual(["reserved to buildbox.local"]);
    expect([68, 281]).toContain(merged.anchorSeq);
    expect(merged.appliesWhile ?? merged.recheckWhen).toBeTruthy();
    expect(res.checkpoint.manifest.instincts.filter((i) => i.reflex.toLowerCase().includes("decline"))).toHaveLength(1);
    expect(res.instinctMergeStats.consolidationGroupsApplied).toBe(1);
    expect(res.instinctMergeStats.consolidationRejected).toBe(false);
    // The token-similarity pass alone could not pair them (0 cross-chunk merges); the validated LLM partition did.
    expect(res.diagnosticReceipt.instinctLifecycle?.dedupMergesCrossChunk).toBe(0);
  });

  it("rejects a sloppy partition outright and still produces a valid checkpoint from the deterministic pass", async () => {
    const span = buildSpan([outputRuleCard, writeRuleCard, assistantRuleCard]);
    const stub = makeColdStub({
      instinctBatch: () => [
        { id: "INST-01", scope: "session", trigger: "Hardware work assigned", reflex: "Never flash /dev/ttyACM0", why: "unrelated coreboard", anchorSeq: 68 },
        { id: "INST-02", scope: "user", trigger: "Replying to the owner", reflex: "Answer in the language he writes in", why: "profile default differs", anchorSeq: 1911 },
      ],
      consolidate: () => JSON.stringify({ groups: [["INST-C1-01", "INST-C9-99"]] }), // references a nonexistent id
    });
    const orch = new OntoCompactOrchestrator({ judgeBackend: makeJudge(), primaryLlm: stub.primaryLlm, coldLlm: stub.coldLlm });
    const res = await orch.compact(span, { mode: "cold" });
    expect(stub.calls.some((c) => c.purpose === "pass2-consolidate")).toBe(true);
    expect(res.instinctMergeStats.consolidationRejected).toBe(true);
    expect(res.instinctMergeStats.consolidationGroupsApplied).toBe(0);
    expect(res.checkpoint.manifest.instincts).toHaveLength(2);
  });

  it("runs one bounded recovery pass for uncovered high-value (pinned) cards and merges the recovered rule with its premise", async () => {
    const pinCard = card(5, {
      seqRange: { start: 1136, end: 1140 },
      userExcerpts: [{ seq: 1136, sourceKind: "user", preview: "Never push without explicit owner approval.", fullText: "Never push without explicit owner approval; wait for the question card answer first." }],
      assistantText: "Understood.",
    });
    const span = buildSpan([outputRuleCard, pinCard]);
    const stub = makeColdStub({
      instinctBatch: () => [{ id: "INST-01", scope: "session", trigger: "Hardware work assigned", reflex: "Never flash /dev/ttyACM0", why: "unrelated coreboard", anchorSeq: 68 }],
      recover: () => [
        {
          id: "INST-01",
          scope: "user",
          trigger: "About to push commits to a shared remote",
          reflex: "Never push without explicit owner approval; wait for the question card answer first",
          why: "pushing is outside implementation authority",
          anchorSeq: 1136,
          appliesWhile: "the owner has not granted standing push permission",
          recheckWhen: "the owner explicitly grants standing push permission",
          exactRefs: ["Never push without explicit owner approval", "invented ref that is not in the card"],
        },
      ],
    });
    const orch = new OntoCompactOrchestrator({ judgeBackend: makeJudge(), primaryLlm: stub.primaryLlm, coldLlm: stub.coldLlm });
    const res = await orch.compact(span, { mode: "cold" });
    const recoverCalls = stub.calls.filter((c) => c.purpose === "pass2-recover");
    expect(recoverCalls).toHaveLength(1);
    expect(recoverCalls[0]!.prompt).toContain("Never push without explicit owner approval");
    expect(recoverCalls[0]!.prompt).toContain("already cover");
    const recovered = res.checkpoint.manifest.instincts.find((i) => i.anchorSeq === 1136)!;
    expect(recovered.appliesWhile).toBe("the owner has not granted standing push permission");
    expect(recovered.recheckWhen).toBe("the owner explicitly grants standing push permission");
    // Only the verbatim ref survived; the invented one was rejected and counted.
    expect(recovered.exactRefs).toEqual(["Never push without explicit owner approval"]);
    expect(res.instinctMergeStats.exactRefsRejected).toBe(1);
    expect(res.diagnosticReceipt.instinctLifecycle?.recoveryCalls).toBe(1);
    expect(res.diagnosticReceipt.instinctLifecycle?.candidateCardsCovered).toBeGreaterThanOrEqual(2);
    expect(validateDiagnosticReceipt(res.diagnosticReceipt)).toEqual({ valid: true, errors: [] });
  });

  it("verifies exactRefs strictly against the anchored card payload", () => {
    expect(verifyExactRefs(["/dev/ttyACM0", "not present anywhere"], languageRuleCard).verified).toEqual([]);
    expect(verifyExactRefs(["/dev/ttyACM0", "not present anywhere"], languageRuleCard).rejected).toBe(2);
    expect(verifyExactRefs(["answer in the language he uses", 'file_path: /home/u/notes/agents.md'], languageRuleCard).verified).toEqual([
      "answer in the language he uses",
      "file_path: /home/u/notes/agents.md",
    ]);
    expect(verifyExactRefs(["nothing to check"], undefined)).toEqual({ verified: ["nothing to check"], rejected: 0 });
  });

  it("backs episode anchors with exact mechanisms (proxied URL with port, file: URI, file path with extension) when the summarizer omits them", async () => {
    const mechCard = card(6, {
      seqRange: { start: 3203, end: 3206 },
      ptcDispatches: [
        {
          seq: 3203,
          rootCallId: "rc",
          subCallId: "rc:1",
          name: "write",
          argsPreview: "task brief",
          rawArguments:
            "Evidence sources, read-only: journal `journalctl --user -u svc.service --since \"2026-10-24\"`; tape store `/home/u/Data/tape_store.db` — open with the sqlite3 CLI `sqlite3 \"file:/home/u/Data/tape_store.db?mode=ro\"`. GitHub needs `git -c http.proxy=http://192.0.2.100:7890 fetch`.",
          isError: false,
          outputPreview: "ok",
          fullOutput: "ok",
        },
      ],
    });
    const span = buildSpan([mechCard]);
    const stub = makeColdStub({ instinctBatch: () => [] });
    const orch = new OntoCompactOrchestrator({ judgeBackend: makeJudge(), primaryLlm: stub.primaryLlm, coldLlm: stub.coldLlm });
    const res = await orch.compact(span, { mode: "cold" });
    const anchors = res.checkpoint.manifest.episodes[0]!.anchors;
    expect(anchors).toContain("http://192.0.2.100:7890");
    expect(anchors.some((a) => a.startsWith("file:/home/u/Data/tape_store.db?mode=ro"))).toBe(true);
    expect(anchors).toContain("/home/u/Data/tape_store.db");
  });
});

describe("M2 checkpoint semantics: cross-episode path dependencies and scoped next steps", () => {
  const ep = (id: string, title: string, status: "open" | "closed"): EpisodeRecord => ({
    id,
    title,
    status,
    summary: "",
    anchors: [],
    seqRanges: [],
    lastUpdatedTurn: 1,
  });

  it("detects an open episode referencing a path inside a sibling episode's ephemeral worktree (and nothing for shared checkouts)", () => {
    const a = card(0, {
      seqRange: { start: 10, end: 12 },
      ptcDispatches: [{ seq: 11, rootCallId: "r", subCallId: "r:1", name: "bash", argsPreview: "", rawArguments: "cd /tmp/wt-a && PYTHONPATH=/tmp/wt-a/src python -m pytest", isError: false, outputPreview: "", fullOutput: "" }],
    });
    const b = card(1, {
      seqRange: { start: 20, end: 22 },
      assistantText: "Reusing /tmp/wt-a/.venv/bin/python via PYTHONPATH=/tmp/wt-b/src; reads /home/u/Checkout/.git/modules/x and /tmp/wt-a/sub/src/lib.",
    });
    const c = card(2, {
      seqRange: { start: 30, end: 32 },
      assistantText: "Working in /tmp/wt-b/bub and /home/u/Checkout/bub; also /tmp/wt-a/other/file.py.",
    });
    const episodes = [ep("ep-a", "Task A hardening", "open"), ep("ep-b", "Task B fix", "open"), ep("ep-c", "Task C", "closed")];
    const buckets = new Map<string, readonly string[]>([
      ["ep-a", [a.cardId]],
      ["ep-b", [b.cardId]],
      ["ep-c", [c.cardId]],
    ]);
    const cardsById = new Map([a, b, c].map((x) => [x.cardId, x]));
    const deps = detectCrossEpisodePathDependencies(episodes, buckets, cardsById);
    expect(deps).toHaveLength(1);
    expect(deps[0]).toContain("Task B fix references /tmp/wt-a/.venv/bin/python");
    expect(deps[0]).toContain("/tmp/wt-a/sub/src/lib");
    expect(deps[0]).toContain('set up by "Task A hardening" (ep-a)');
    expect(deps[0]).toContain("do not remove /tmp/wt-a until Task B fix finishes");
    // Shared checkout paths under /home are not ephemeral worktree roots; closed episodes never depend.
    expect(deps[0]).not.toContain("/home/u/Checkout");
    expect(detectCrossEpisodePathDependencies([ep("ep-a", "A", "open")], new Map([["ep-a", [a.cardId]]]), cardsById)).toEqual([]);
  });

  it("drops next steps bound to a closed episode and passes untagged strings through", () => {
    const r = parseScopedNextSteps(
      [
        { episodeId: "ep-open", step: "Verify commit 88408a5 with the reviewer" },
        { episodeId: "ep-closed", step: "Wait for the card answer" },
        "Plain string step",
        { episodeId: "ep-unknown", step: "Unknown episode passes" },
        { step: "" },
      ],
      (id) => (id === "ep-closed" ? "closed" : id === "ep-open" ? "open" : undefined),
    );
    expect(r.steps).toEqual(["Verify commit 88408a5 with the reviewer", "Plain string step", "Unknown episode passes"]);
    expect(r.droppedClosed).toBe(1);
  });
});

describe("M2 pin scoping end-to-end and Hot spotlight rule hints", () => {
  const PRIOR = `<compacted-summary>
## Active Instincts & Constraints
- I-OLD [session; seq 50]: When Calling the old client -> Sleep between calls (Why: old rate limiter)

## Episodes & Active State
### ep-dm — DM profile task (open; seq 100..1200)
Enabled the capability after the owner answered the card.

\`\`\`json onto-compact-manifest
${JSON.stringify({
  schemaVersion: 2,
  episodes: [{ id: "ep-dm", status: "open", title: "DM profile task", seqRanges: [{ start: 100, end: 1200 }], lastUpdatedTurn: 8 }],
  instincts: [{ id: "I-OLD", scope: "session", anchorSeq: 50, lastConfirmedTurn: 2 }],
  pinnedConstraints: [
    { id: "PIN-01", cardId: "T08-S55", seq: 1136, probability: 0.88, tokenCount: 30, truncated: false, scope: "global" },
    { id: "PIN-02", cardId: "T10-S18", seq: 1897, probability: 0.86, tokenCount: 12, truncated: false, scope: "global" },
  ],
})}
\`\`\`
</compacted-summary>`;

  it("demotes a closed-episode approval-card pin to manifest-only audit while keeping the credentials pin global and immutable", async () => {
    const pinCards = [
      card(0, {
        seqRange: { start: 1136, end: 1140 },
        userExcerpts: [{ seq: 1136, sourceKind: "user", preview: "card", fullText: "Question card posted as message 6c7bc18c asking @owner. It expires 2026-12-05 20:23 UTC; if nobody answers by then, a reply tells you." }],
        assistantText: "Posted.",
      }),
      card(1, {
        seqRange: { start: 1897, end: 1900 },
        ptcDispatches: [{ seq: 1897, rootCallId: "r", subCallId: "r:1", name: "write", argsPreview: "notes", rawArguments: "notes: how to find a session's model; never touch ~/.dsh/.credentials.yaml", isError: false, outputPreview: "ok", fullOutput: "ok" }],
      }),
    ];
    const span = buildSpan(pinCards, { priorCheckpointText: PRIOR });
    const coldLlm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-dm", title: "DM profile task", inclusionCriteria: "profile work", status: "closed" }],
              priorEpisodeUpdates: [{ id: "ep-dm", status: "closed", reason: "task done" }],
              instinctGuidance: "g",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          return {
            text: JSON.stringify({
              status: "closed",
              summary: "Capability enabled after owner approval; task done.",
              anchors: [],
              activeNextSteps: [{ episodeId: "ep-dm", step: "Wait for the card answer" }],
            }),
          };
        }
        if (req.purpose === "pass2-consolidate") return { text: JSON.stringify({ groups: [] }) };
        if (req.purpose === "pass2-recover") return { text: JSON.stringify({ instincts: [] }) };
        return { text: JSON.stringify({ instincts: [] }) };
      },
    };
    const primaryLlm: LlmClient = { async generate() { throw new Error("no primary in cold"); } };
    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm,
      coldLlm,
      now: () => Date.parse("2026-12-01T12:00:00Z"),
    });
    const res = await orch.compact(span, { mode: "cold" });

    const body = res.checkpoint.renderedText;
    expect(body).toContain("never touch ~/.dsh/.credentials.yaml");
    expect(body).not.toContain("Question card posted as message 6c7bc18c");
    const gate = res.checkpoint.manifest.pinnedConstraints.find((p) => p.seq === 1136)!;
    expect(gate.scope).toBe("episode");
    expect(gate.episodeId).toBe("ep-dm");
    expect(gate.expiresAt).toBe("2026-12-05 20:23 UTC");
    expect(res.checkpoint.manifest.pinnedConstraints.find((p) => p.seq === 1897)!.scope).toBe("global");
    // Both remain immutable for accounting; the next step bound to the now-closed episode was dropped.
    expect(res.blockedPinnedConstraintMutations).toBe(0);
    expect(res.checkpoint.manifest.activeNextSteps ?? []).toEqual([]);
    expect(res.diagnosticReceipt.instinctLifecycle?.pinScoping.episodeClosedDemoted).toBe(1);
    expect(res.diagnosticReceipt.instinctLifecycle?.nextStepsDroppedClosed).toBe(1);
    // The old workaround instinct stays active (JEV: still_valid) and the closed episode decayed to a stub.
    expect(res.checkpoint.manifest.instincts.map((i) => i.id)).toEqual(["I-OLD"]);
    expect(res.checkpoint.manifest.episodes[0]!.status).toBe("closed");
  });

  it("shows the Hot synthesizer the extracted rules for every instinct-flagged seq and requests premise fields", async () => {
    const span = buildSpan([outputRuleCard, languageRuleCard]);
    const primaryCalls: LlmGenerateRequest[] = [];
    const primaryLlm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        primaryCalls.push(req);
        if (req.purpose === "pass0-hot") {
          return { text: JSON.stringify({ ...ONTOLOGY, instinctGuidance: "g" }), usage: { inputTokens: 10_000, cacheReadTokens: 9_500 } };
        }
        return {
          text: JSON.stringify({
            episodes: [{ id: "ep-onboarding", title: "Onboarding", status: "open", summary: "Done.", anchors: ["ef01a76d"] }],
            instincts: [
              { id: "INST-H2-01", scope: "session", trigger: "Picking up task-svc work offered in chat", reflex: "Decline unless the owner says so", why: "lane reserved to buildbox.local", anchorSeq: 68, appliesWhile: "I run on this box, not buildbox.local", recheckWhen: "the owner approves or I move host", exactRefs: ["reserved to buildbox.local"] },
              { id: "INST-H2-02", scope: "user", trigger: "Replying to the owner", reflex: "Answer in the language he writes in", why: "profile default differs from his actual words", anchorSeq: 1911 },
            ],
            crossEpisodeDependencies: [],
            activeNextSteps: [{ episodeId: "ep-onboarding", step: "Ask the owner to confirm the conventions note" }],
          }),
          usage: { inputTokens: 11_000, cacheReadTokens: 10_200 },
        };
      },
    };
    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm,
      coldLlm: { async generate() { throw new Error("no cold in hot"); } },
      now: () => span.lastActivityTime + 60_000,
    });
    const res = await orch.compact(span, { mode: "hot" });
    expect(res.hotPass2Executed).toBe(true);
    const hotPrompt = primaryCalls.find((c) => c.purpose === "pass2-hot")!.messages.slice(-1)[0]!.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    expect(hotPrompt).toContain("never flash/touch /dev/ttyACM0");
    expect(hotPrompt).toContain("reserved to buildbox.local");
    expect(hotPrompt).toContain("answer in the language he uses");
    expect(hotPrompt).toContain('"appliesWhile":"..."');
    expect(hotPrompt).toContain('"episodeId":"<OPEN episode id>"');
    expect(hotPrompt).toContain("explicit user/reviewer directives");
    const h1 = res.checkpoint.manifest.instincts.find((i) => i.id === "INST-H2-01")!;
    expect(h1.appliesWhile).toBe("I run on this box, not buildbox.local");
    expect(h1.recheckWhen).toBe("the owner approves or I move host");
    expect(h1.exactRefs).toEqual(["reserved to buildbox.local"]);
    expect(res.checkpoint.manifest.activeNextSteps).toEqual(["Ask the owner to confirm the conventions note"]);
    expect(res.checkpoint.renderedText).toContain("(Applies while: I run on this box, not buildbox.local)");
    expect(res.checkpoint.renderedText).toContain("(Re-check when: the owner approves or I move host; premise dead → rule inert)");
    expect(res.diagnosticReceipt.instinctLifecycle?.activeWithPremise).toBe(1);
    expect(res.diagnosticReceipt.cacheAndTrigger.wirePrefixDriftAlert).toBe(false);
  });
});

describe("M2 JEV supersession is premise-aware", () => {
  it("sends each prior instinct's premise and release condition in the supersession state", async () => {
    const seen: JudgeBackendRequest[] = [];
    const backend: JudgeBackend = {
      id: "mock",
      capabilities: { calibrated: true, probability: true, confidence: true, independentQuestions: true, batch: true, structuredCriteria: true, maxQuestions: 128, maxOptions: 255, maxLevels: 10, stateTokenBudget: 32_000 },
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        seen.push(req);
        return { answers: req.questions.map((q) => ({ id: q.id, kind: "choose" as const, value: "narrowed", confidence: 0.8, basis: "calibrated" as const })) };
      },
    };
    const scanner = new JevScanner({ judgeBackend: backend });
    const res = await scanner.evaluateInstinctSupersession(
      [
        { id: "I-1", trigger: "Running tests in /tmp/wt-x", reflex: "Use venv python", why: "lock pins 22.7", scope: "repo/env", anchorSeq: 2542, lastConfirmedTurn: 3, appliesWhile: "uv.lock pins ptb 22.7", recheckWhen: "lockfile bumped" },
      ],
      "[ep-2 (open)]: lockfile bumped in 3179",
      [],
    );
    expect(res.decisions[0]).toEqual({ instinctId: "I-1", verdict: "narrowed", confidence: 0.8 });
    const state = seen[0]!.state as { priorInstincts: Array<Record<string, unknown>> };
    expect(state.priorInstincts[0]).toMatchObject({ appliesWhile: "uv.lock pins ptb 22.7", recheckWhen: "lockfile bumped" });
    expect(String(seen[0]!.questions[0]!.instruction)).toContain("applies while: uv.lock pins ptb 22.7");
  });

  it("round-trips an M2 checkpoint through serialize -> parse -> serialize with identical premise fields", () => {
    const first = serializeCheckpoint({
      schemaVersion: 2,
      episodes: [],
      instincts: [
        { id: "I-1", trigger: "Running tests in /tmp/wt-x", reflex: "Use venv python; never uv run", why: "lock pins 22.7", scope: "repo/env", anchorSeq: 2542, lastConfirmedTurn: 3, appliesWhile: "uv.lock in /tmp/wt-x pins ptb 22.7", recheckWhen: "lockfile bumped to 22.8", exactRefs: ["uv run --locked"], narrowedCount: 2, evidenceSeqs: [2551, 2560] },
      ],
      pinnedConstraints: [],
    });
    const manifest = parseCheckpoint(first.renderedText, { manifest: first.manifestArtifact }).manifest;
    const second = serializeCheckpoint(manifest);
    const i = parseCheckpoint(second.renderedText, { manifest: second.manifestArtifact }).manifest
      .instincts[0]!;
    expect(i).toEqual(manifest.instincts[0]);
    expect(i.narrowedCount).toBe(2);
    expect(i.evidenceSeqs).toEqual([2551, 2560]);
  });
});

describe("M2 corrective regressions: coverage, cap recovery, and bounded Hot fallback", () => {
  function manyFlagged(n: number): StepCard[] {
    return Array.from({ length: n }, (_, i) =>
      card(i, {
        seqRange: { start: 1000 + i * 10, end: 1000 + i * 10 + 4 },
        userExcerpts: [
          {
            seq: 1000 + i * 10,
            sourceKind: "user",
            preview: `Never skip check ${i}.`,
            fullText: `Never skip invariant check ${i}; verify it before continuing.`,
          },
        ],
        assistantText: `Recorded rule ${i}: never skip invariant check ${i}.`,
      }),
    );
  }

  it("lists every instinct-flagged card in the Hot spotlight, highest value first, with no silent 60 cap", async () => {
    const cards = manyFlagged(65);
    const pinned = cards[64]!;
    pinned.userExcerpts = [
      {
        seq: pinned.seqRange.start,
        sourceKind: "user",
        preview: "Never print a credential.",
        fullText: "Never print a credential or a token-shaped value. Do not leak secrets.",
      },
    ];
    pinned.assistantText = "Never print a credential. Confirmed as a hard safety constraint.";
    const span = buildSpan(cards);
    const prompts: string[] = [];
    const primaryLlm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        const prompt = req.messages.map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join("")).join("\n");
        prompts.push(prompt);
        if (req.purpose === "pass0-hot") return { text: JSON.stringify(ONTOLOGY) };
        return {
          text: JSON.stringify({
            episodes: [{ id: "ep-onboarding", title: "Onboarding", status: "open", summary: "Done.", anchors: [] }],
            instincts: [],
          }),
        };
      },
    };
    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm,
      coldLlm: { async generate() { throw new Error("hot spotlight must not fall back"); } },
      now: () => span.lastActivityTime + 60_000,
    });
    const res = await orch.compact(span, { mode: "hot" });
    expect(res.hotPass2Executed).toBe(true);
    const hot = prompts.find((p) => p.includes("JEV Instinct-Flagged Seqs"))!;
    const listed = [...hot.matchAll(/^- (T\d+-S\d+) /gm)].map((m) => m[1]);
    expect(listed).toHaveLength(65);
    expect(new Set(listed)).toEqual(new Set(cards.map((c) => c.cardId)));
    expect(listed[0]).toBe(pinned.cardId);
  });

  it("recovers one high-value rule even when the active set is already at maxInstincts", async () => {
    const filler = manyFlagged(3);
    const gate = card(9, {
      seqRange: { start: 4100, end: 4104 },
      userExcerpts: [
        {
          seq: 4100,
          sourceKind: "user",
          preview: "Never install without the owner's word.",
          fullText: "Never install or restart the service without the owner's explicit approval.",
        },
      ],
      assistantText: "Waiting for the owner.",
    });
    const span = buildSpan([...filler, gate]);
    const stub = {
      calls: [] as string[],
      coldLlm: {
        async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
          stub.calls.push(req.purpose);
          if (req.purpose === "pass0-cold") return { text: JSON.stringify(ONTOLOGY) };
          if (req.purpose === "pass2-episode") {
            return { text: JSON.stringify({ status: "open", summary: "Open.", anchors: [] }) };
          }
          if (req.purpose === "pass2-recover") {
            return {
              text: JSON.stringify({
                instincts: [
                  {
                    trigger: "Before a live install or restart",
                    reflex: "Never install or restart without the owner's explicit approval",
                    why: "the install replaces the running artifact",
                    scope: "user",
                    anchorSeq: 4100,
                    exactRefs: ["Never install or restart the service without the owner's explicit approval"],
                  },
                ],
              }),
            };
          }
          if (req.purpose === "pass2-instinct") {
            return {
              text: JSON.stringify({
                instincts: filler.map((c, i) => ({
                  trigger: `When repeating closed convention ${i}`,
                  reflex: `Restate convention ${i}`,
                  why: "it was noted once",
                  scope: "session",
                  anchorSeq: c.seqRange.start,
                })),
              }),
            };
          }
          return { text: JSON.stringify({ groups: [] }) };
        },
      } satisfies LlmClient,
    };
    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm: { async generate() { throw new Error("cold must not call primary"); } },
      coldLlm: stub.coldLlm,
      policy: { maxInstincts: 3 },
    });
    const res = await orch.compact(span, { mode: "cold" });
    expect(stub.calls.filter((p) => p === "pass2-recover")).toHaveLength(1);
    const recovered = res.checkpoint.manifest.instincts.find((i) => i.anchorSeq === 4100);
    expect(recovered?.reflex).toContain("owner's explicit approval");
    expect(recovered?.exactRefs?.[0]).toContain("owner's explicit approval");
    expect(res.checkpoint.manifest.instincts.length).toBeLessThanOrEqual(3);
    expect(res.evictedInstincts.length + (res.diagnosticReceipt.instinctLifecycle?.recoveryInstinctsAdded ?? 0)).toBeGreaterThan(0);
    expect(res.diagnosticReceipt.instinctLifecycle?.uncoveredHighValue?.some((u) => u.seq === 4100)).toBe(false);
  });

  it("bounds a hung Hot Pass 2, records timeout, then still runs Cold recovery", async () => {
    const gate = card(1, {
      seqRange: { start: 500, end: 504 },
      userExcerpts: [
        {
          seq: 500,
          sourceKind: "user",
          preview: "Never push without approval.",
          fullText: "Never push without explicit owner approval.",
        },
      ],
    });
    const span = buildSpan([outputRuleCard, gate]);
    let now = span.lastActivityTime + 60_000;
    const coldPurposes: string[] = [];
    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      policy: { hotPass2TimeoutMs: 30, hotFallbackWorkBudgetMs: 50 },
      now: () => now,
      primaryLlm: {
        async generate(req): Promise<LlmGenerateResponse> {
          if (req.purpose === "pass2-hot") {
            await new Promise((resolve) => setTimeout(resolve, 80));
            if (req.signal?.aborted) throw new Error("aborted");
            return { text: "{}" };
          }
          now += 5;
          return { text: JSON.stringify(ONTOLOGY) };
        },
      },
      coldLlm: {
        async generate(req): Promise<LlmGenerateResponse> {
          coldPurposes.push(req.purpose);
          if (req.purpose === "pass2-episode") {
            return { text: JSON.stringify({ status: "open", summary: "Open.", anchors: [] }) };
          }
          if (req.purpose === "pass2-recover") {
            return {
              text: JSON.stringify({
                instincts: [
                  {
                    trigger: "Before pushing",
                    reflex: "Never push without explicit owner approval",
                    why: "push is outside implementation authority",
                    scope: "user",
                    anchorSeq: 500,
                  },
                ],
              }),
            };
          }
          return { text: JSON.stringify({ instincts: [], groups: [] }) };
        },
      },
    });
    const res = await orch.compact(span, { mode: "hot" });
    expect(res.hotPass2Executed).toBe(false);
    expect(res.hotPass2FallbackReason).toBe("timeout");
    expect(res.diagnosticReceipt.cacheAndTrigger.latenciesMs.pass2Hot).toBeGreaterThan(0);
    expect(res.diagnosticReceipt.instinctLifecycle?.hotPass2Detail).toMatch(/timeout/);
    expect(coldPurposes).toContain("pass2-instinct");
    expect(coldPurposes).toContain("pass2-recover");
    expect(res.pass3Executed).toBe(false);
    expect(res.pass3SkippedReason).toBe("work_budget_exhausted");
    expect(res.checkpoint.manifest.instincts.some((i) => i.anchorSeq === 500)).toBe(true);
  });

  it("records the parse-failure cause in hotPass2Detail when Hot Pass 2 returns unusable JSON", async () => {
    // bf2f8857 regression: hot Pass 2 fell back with reason `error` and the receipt carried
    // no cause — the instrumentation gap hid whether the response was empty, malformed, or
    // structurally unusable. The detail must always record its cause.
    const gate = card(1, {
      seqRange: { start: 500, end: 504 },
      userExcerpts: [
        {
          seq: 500,
          sourceKind: "user",
          preview: "Never push without approval.",
          fullText: "Never push without explicit owner approval.",
        },
      ],
    });
    const span = buildSpan([outputRuleCard, gate]);
    let now = span.lastActivityTime + 60_000;
    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      policy: { hotPass2TimeoutMs: 10_000 },
      now: () => now,
      primaryLlm: {
        async generate(req): Promise<LlmGenerateResponse> {
          if (req.purpose === "pass2-hot") {
            // Parseable JSON envelope but zero usable episodes AND instincts.
            return { text: JSON.stringify({ episodes: [], instincts: [] }) };
          }
          now += 5;
          return { text: JSON.stringify(ONTOLOGY) };
        },
      },
      coldLlm: {
        async generate(req): Promise<LlmGenerateResponse> {
          if (req.purpose === "pass2-episode") {
            return { text: JSON.stringify({ status: "open", summary: "Open.", anchors: [] }) };
          }
          return { text: JSON.stringify({ instincts: [], groups: [] }) };
        },
      },
    });
    const res = await orch.compact(span, { mode: "hot" });
    expect(res.hotPass2Executed).toBe(false);
    expect(res.hotPass2FallbackReason).toBe("error");
    expect(res.diagnosticReceipt.instinctLifecycle?.hotPass2Detail).toMatch(/unparseable response/);
    expect(res.diagnosticReceipt.instinctLifecycle?.hotPass2Detail).toMatch(/episodes=0, instincts=0/);
  });

  it("salvages complete episodes and instincts from a token-cap-truncated Hot Pass 2 response", async () => {
    // bf2f8857 regression: hot Pass 2 returned 30k chars of unparseable JSON because the
    // output hit the token cap mid-token. Everything before the truncation point is valid
    // synthesis; deterministic rebalancing of the open brackets must rescue it instead of
    // degrading the whole hot pass to cold.
    const full = {
      episodes: [
        { id: "ep-onboarding", title: "Onboarding", status: "open", summary: "Done.", anchors: ["ef01a76d"] },
      ],
      instincts: [
        { id: "INST-H2-01", scope: "session", trigger: "Picking up task-svc work offered in chat", reflex: "Decline unless the owner says so", why: "lane reserved to buildbox.local", anchorSeq: 68 },
      ],
      crossEpisodeDependencies: [],
      activeNextSteps: [{ episodeId: "ep-onboarding", step: "Ask the owner to confirm" }],
    };
    const fullText = JSON.stringify(full);
    // Cut mid-way through the activeNextSteps object — the truncation point the live replay hit.
    const truncated = fullText.slice(0, fullText.indexOf('"activeNextSteps"') + 60);
    expect(() => JSON.parse(truncated)).toThrow();

    const span = buildSpan([outputRuleCard, languageRuleCard]);
    const primaryLlm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        if (req.purpose === "pass0-hot") {
          return { text: JSON.stringify({ ...ONTOLOGY, instinctGuidance: "g" }) };
        }
        return { text: truncated };
      },
    };
    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm,
      coldLlm: { async generate() { throw new Error("no cold in hot"); } },
      now: () => span.lastActivityTime + 60_000,
    });
    const res = await orch.compact(span, { mode: "hot" });
    expect(res.hotPass2Executed).toBe(true);
    expect(res.checkpoint.manifest.episodes.some((e) => e.id === "ep-onboarding")).toBe(true);
    expect(res.checkpoint.manifest.instincts.some((i) => i.id === "INST-H2-01")).toBe(true);
  });

  it("repairTruncatedJsonObject rebalances truncated fragments without inventing content", () => {
    const intact = '{"episodes":[{"id":"e1"},{"id":"e2"}],"instincts":[]}';
    expect(repairTruncatedJsonObject(intact)).toEqual({ episodes: [{ id: "e1" }, { id: "e2" }], instincts: [] });
    const midArray = '{"episodes":[{"id":"e1"},{"id":"e2"},{"id":"e3","title":"cut off mid-ob';
    expect(repairTruncatedJsonObject(midArray)).toEqual({ episodes: [{ id: "e1" }, { id: "e2" }] });
    const midString = '{"episodes":[{"id":"e1"},{"id":"e2","summary":"half a str';
    expect(repairTruncatedJsonObject(midString)).toEqual({ episodes: [{ id: "e1" }] });
    expect(repairTruncatedJsonObject("no json here")).toBeUndefined();
    expect(repairTruncatedJsonObject('{"a":')).toBeUndefined();
  });

  it("augmentEpisodeAnchorsFromCards backfills recurring deep paths Pass 2 never authored", () => {
    // ANC-BR01 regression: a multi-card task episode came back with shallow or missing anchors,
    // so the deepest worktree literals never entered the checkpoint at all. The cards carry
    // them verbatim; the backstop extracts recurring literals into the episode's anchors.
    const mk = (idx: number, text: string) =>
      card(idx, { seqRange: { start: 200 + idx, end: 200 + idx }, assistantText: text });
    const cards = [
      mk(1, "cd /tmp/wt-alpha-17/repo && git checkout -b task/widget-rename-polish-42"),
      mk(2, "edited /tmp/wt-alpha-17/repo/src/widget.ts; on task/widget-rename-polish-42"),
      mk(3, "built /tmp/wt-alpha-17/repo/dist/out.whl inside /tmp/wt-alpha-17/repo"),
      mk(4, "one-off mention of /tmp/other-ephemeral-only/single/file.txt"),
    ];
    const cardsById = new Map(cards.map((c) => [c.cardId, c]));
    const episodes = [
      {
        id: "ep-shallow",
        title: "Shallow anchors",
        status: "open" as const,
        summary: "",
        anchors: ["widget work"],
        seqRanges: [{ start: 201, end: 204 }],
        lastUpdatedTurn: 1,
      },
    ];
    const buckets = new Map([["ep-shallow", cards.map((c) => c.cardId)]]);
    const added = augmentEpisodeAnchorsFromCards(episodes, buckets, cardsById);
    expect(added).toBeGreaterThan(0);
    expect(episodes[0]!.anchors).toContain("/tmp/wt-alpha-17/repo");
    expect(episodes[0]!.anchors).toContain("task/widget-rename-polish-42");
    // The one-off path (single card, single mention) is noise, not a task anchor.
    expect(episodes[0]!.anchors.join(" ")).not.toContain("/tmp/other-ephemeral-only");
    // Idempotent: a second pass adds nothing.
    expect(augmentEpisodeAnchorsFromCards(episodes, buckets, cardsById)).toBe(0);
  });

  it("backfills the exact parent path even when deeper anchors already carry it as a substring", () => {
    // ANC-BR01 ws11 residual: the episode anchors already held deep files under the worktree,
    // and substring dedup wrongly suppressed the exact worktree literal the probe must match —
    // a keyword search for the parent does not ignite on the deeper token.
    const mk = (idx: number, text: string) =>
      card(idx, { seqRange: { start: 300 + idx, end: 300 + idx }, assistantText: text });
    const cards = [
      mk(1, "worktree at /tmp/wt-beta-9/pkg cloned fresh"),
      mk(2, "built inside /tmp/wt-beta-9/pkg and inspected /tmp/wt-beta-9/pkg/src/deep/file.ts"),
      mk(3, "verified /tmp/wt-beta-9/pkg still clean; /tmp/wt-beta-9/pkg/src/deep/file.ts lints"),
    ];
    const cardsById = new Map(cards.map((c) => [c.cardId, c]));
    const episodes = [
      {
        id: "ep-deep-only",
        title: "Deep-only anchors",
        status: "open" as const,
        summary: "",
        anchors: ["/tmp/wt-beta-9/pkg/src/deep/file.ts"],
        seqRanges: [{ start: 301, end: 303 }],
        lastUpdatedTurn: 1,
      },
    ];
    const buckets = new Map([["ep-deep-only", cards.map((c) => c.cardId)]]);
    augmentEpisodeAnchorsFromCards(episodes, buckets, cardsById);
    expect(episodes[0]!.anchors).toContain("/tmp/wt-beta-9/pkg");
  });

  it("keeps tail-reaching episodes open when a degraded scan closed everything with no next steps", async () => {
    // bf2f8857 continuity defect: a degraded scan (JEV max_tokens_exceeded) corrupted Pass 2's
    // inputs and every episode closed with zero active next steps at a mid-flight cut. The
    // guard fires ONLY under degradation — legitimately authored closures stay untouched.
    const tailCard = card(0, {
      seqRange: { start: 940, end: 998 },
      assistantText: "In-flight tail work on the tail work item #17, still running.",
      ptcDispatches: [
        {
          seq: 950,
          rootCallId: "r",
          subCallId: "r:1",
          name: "bash",
          argsPreview: "run pytest",
          rawArguments: "cd /tmp/wt-tail && python -m pytest -q",
          isError: false,
          outputPreview: "3 passed",
          fullOutput: "3 passed",
        },
      ],
    });
    const span = buildSpan([tailCard]);
    const degradedJudge = {
      id: "degraded-jev",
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
    const coldLlm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        if (req.purpose === "pass0-cold") {
          return {
            text: JSON.stringify({
              episodes: [{ id: "ep-tail", title: "In-flight tail work", inclusionCriteria: "tail work", status: "closed" }],
              priorEpisodeUpdates: [],
              instinctGuidance: "g",
            }),
          };
        }
        if (req.purpose === "pass2-episode") {
          return {
            text: JSON.stringify({ status: "closed", summary: "Done, task closed.", anchors: [] }),
          };
        }
        return { text: JSON.stringify({ instincts: [], groups: [] }) };
      },
    };
    const primaryLlm: LlmClient = { async generate() { throw new Error("no primary in cold"); } };
    const orch = new OntoCompactOrchestrator({ judgeBackend: degradedJudge, primaryLlm, coldLlm });
    const res = await orch.compact(span, { mode: "cold" });
    expect(res.scan.stats.usedFallback).toBe(true);
    // The tail-reaching episode survives as open despite the model closing it.
    const tail = res.checkpoint.manifest.episodes.find((e) => e.id === "ep-tail");
    expect(tail).toBeDefined();
    expect(tail!.status).toBe("open");
  });
});
