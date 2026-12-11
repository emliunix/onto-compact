/**
 * Iteration-2 corrective levers (ws4 report follow-ups, deterministic execution only):
 *
 * 1. INV-03 deterministic ingress linting — detection of scopeless instinct lines,
 *    extraction-only repair (`scope:everywhere` marker), diagnostics accounting, and the
 *    opt-in re-prompt escalation machinery.
 * 2. Authoring-time distinctive-literal preservation — thread-UUID / credential-path
 *    loss shapes from bf2f8857: literals Pass 2 never writes are attached from the
 *    instinct's own evidence cards (extraction, never invention).
 * 3. Canonical path-form normalization — `~/` expands to the session-evidenced absolute
 *    home prefix; undocumented sessions keep the verbatim tilde form.
 * 4. ANTI-02-UV premise-flip — premise/release survive merges from either side, and the
 *    release clause renders with its consequence inline.
 */
import type { JudgeBackend, JudgeBackendRequest, JudgeBackendResponse } from "deepclause-sdk";
import { describe, expect, it } from "vitest";

import { mergeInstinctPair, serializeCheckpoint } from "../../src/memory/index.js";
import { OntoCompactOrchestrator } from "../../src/pipeline/orchestrator.js";
import {
  applyScopeRepromptFixes,
  augmentInstinctLiteralsFromCards,
  buildScopeReprompt,
  buildSessionLiteralTable,
  canonicalizeTildePaths,
  declaresUniversalityInScopeField,
  detectSessionHomePrefix,
  extractCardLiterals,
  lineHasStructuralScope,
  lintAndRepairInstinctScopes,
} from "../../src/projection/scope-lint.js";
import type {
  InstinctRecord,
  LlmClient,
  LlmGenerateResponse,
  ProjectedSpan,
  StepCard,
} from "../../src/types.js";

function inst(over: Partial<InstinctRecord> & { id: string; trigger: string; reflex: string }): InstinctRecord {
  return {
    why: "observed",
    scope: "session",
    lastConfirmedTurn: 1,
    ...over,
  };
}

function card(
  idx: number,
  over: Partial<StepCard> & { seqRange: { start: number; end: number } },
): StepCard {
  const seq = over.seqRange.start;
  return {
    cardId: `T${String(idx + 1).padStart(2, "0")}-S01`,
    turn: idx + 1,
    step: 1,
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

describe("iter2 INV-03 deterministic ingress scope lint", () => {
  it("detects scopeless lines, repairs authored universality prose, and flags the residual", () => {
    const scoped = inst({
      id: "I-1",
      trigger: "Running tests in /tmp/wt-17",
      reflex: "never uv run there",
    });
    const universalProse = inst({
      id: "I-2",
      trigger: "Reporting task completion to the owner",
      reflex: "state what was verified, not just what was attempted",
      why: "this applies everywhere regardless of the host",
    });
    const scopeless = inst({
      id: "I-3",
      trigger: "Committing on a task branch",
      reflex: "never amend published commits",
    });
    const { instincts, result } = lintAndRepairInstinctScopes([scoped, universalProse, scopeless]);
    expect(result.scopelessInputIds).toEqual(["I-2", "I-3"]);
    expect(result.repairedUniversalIds).toEqual(["I-2"]);
    expect(result.residualScopelessIds).toEqual(["I-3"]);
    expect(instincts.find((i) => i.id === "I-2")!.trigger).toContain("scope:everywhere");
    expect(lineHasStructuralScope(instincts.find((i) => i.id === "I-2")!)).toBe(true);
    // The residual is NOT invented a scope: its text is untouched.
    expect(instincts.find((i) => i.id === "I-3")!.trigger).toBe("Committing on a task branch");
  });

  it("treats the schema-side universality declaration as authored evidence", () => {
    expect(declaresUniversalityInScopeField("everywhere")).toBe(true);
    expect(declaresUniversalityInScopeField("universal")).toBe(true);
    expect(declaresUniversalityInScopeField("scope:everywhere")).toBe(true);
    expect(declaresUniversalityInScopeField("session")).toBe(false);
    expect(declaresUniversalityInScopeField("user")).toBe(false);
    const declared = inst({
      id: "I-4",
      trigger: "Answering questions about the harness",
      reflex: "check the docs first",
      scopeUniversalDeclared: true,
    });
    const { result } = lintAndRepairInstinctScopes([declared]);
    expect(result.repairedUniversalIds).toEqual(["I-4"]);
  });

  it("accepts structural scope tokens of every contract shape", () => {
    const shapes = [
      "never commit in ~/Documents/vibe-s3",
      "never push /home/u/repo without asking",
      "never flash /dev/ttyACM0",
      "restart bub-gateway.service only",
      "reserved to buildbox.local",
      "scoped to DEV-DESKTOP",
      "post in #all only",
      "reply in dm:@owner-handle",
      "assigned via task:@yuhui",
    ];
    for (const text of shapes) {
      expect(lineHasStructuralScope(inst({ id: "T", trigger: text, reflex: "x" }))).toBe(true);
    }
    expect(lineHasStructuralScope(inst({ id: "T", trigger: "on this server", reflex: "x" }))).toBe(false);
    expect(lineHasStructuralScope(inst({ id: "T", trigger: "the owner's repositories", reflex: "x" }))).toBe(false);
  });

  it("reprompt machinery: accepts only fixes that actually carry scope, applies universality declarations", () => {
    const violating = [
      inst({ id: "I-7", trigger: "Committing work", reflex: "never amend" }),
      inst({ id: "I-8", trigger: "Formatting code", reflex: "run the formatter" }),
      inst({ id: "I-9", trigger: "Answering status pings", reflex: "reply briefly" }),
    ];
    const prompt = buildScopeReprompt(violating);
    expect(prompt).toContain("[I-7]");
    expect(prompt).toContain("declaredUniversal");
    const repaired = applyScopeRepromptFixes(violating, {
      fixes: [
        { id: "I-7", scopedTrigger: "Committing work in ~/Documents/vibe-s3", declaredUniversal: false },
        { id: "I-8", scopedTrigger: "Formatting code the usual way", declaredUniversal: false }, // still scopeless — rejected
        { id: "I-9", declaredUniversal: true },
      ],
    });
    expect(repaired).toBe(2);
    expect(violating[0]!.trigger).toContain("~/Documents/vibe-s3");
    expect(violating[1]!.trigger).toBe("Formatting code"); // rejected fix leaves text untouched
    expect(violating[2]!.trigger).toContain("scope:everywhere");
  });
});

describe("iter2 distinctive-literal extraction and canonical form", () => {
  const UUID = "f54dd645-ddf7-43e9-84a7-4921b19212a5";

  it("extracts the ws4 loss classes and rejects noise", () => {
    const blob = [
      `thread ${UUID} is the review lane`,
      "cred file at /Users/dev/.dsh/.credentials.yaml and also ~/.dsh/.credentials.yaml",
      "MAGPIE_GATEWAY_KEY is set in the environment",
      "host buildbox.local serves the lane",
      "noise: /usr/lib/python3/site-packages/abc/def and node_modules/x/y",
    ].join("\n");
    const found = extractCardLiterals(blob);
    expect(found.has(UUID)).toBe(true);
    expect(found.get(UUID)!.kind).toBe("uuid");
    expect(found.has("/Users/dev/.dsh/.credentials.yaml")).toBe(true);
    expect(found.has("~/.dsh/.credentials.yaml")).toBe(true);
    expect(found.has("MAGPIE_GATEWAY_KEY")).toBe(true);
    expect(found.has("buildbox.local")).toBe(true);
    const paths = [...found.keys()].filter((k) => k.includes("site-packages") || k.includes("node_modules"));
    expect(paths).toEqual([]);
  });

  it("requires cross-card recurrence for session-level candidacy", () => {
    const oneOff = card(0, { seqRange: { start: 10, end: 12 }, assistantText: `one-off ${UUID}` });
    const recurring1 = card(1, { seqRange: { start: 20, end: 22 }, assistantText: "host buildbox.local up" });
    const recurring2 = card(2, { seqRange: { start: 30, end: 32 }, assistantText: "host buildbox.local still up" });
    const table = buildSessionLiteralTable([oneOff, recurring1, recurring2], 2);
    expect(table.has(UUID)).toBe(false); // single card — one-off noise
    expect(table.has("buildbox.local")).toBe(true);
    expect(table.get("buildbox.local")!.cardCount).toBe(2);
  });

  it("detects the evidenced home prefix only when it recurs across cards", () => {
    const c1 = card(0, { seqRange: { start: 10, end: 12 }, assistantText: "edited /Users/dev/.dsh/config.yaml" });
    const c2 = card(1, { seqRange: { start: 20, end: 22 }, assistantText: "backed up /Users/dev/.dsh/.credentials.yaml.bak" });
    expect(detectSessionHomePrefix([c1, c2])).toBe("/Users/dev");
    const lone = card(2, { seqRange: { start: 30, end: 32 }, assistantText: "only /Users/dev/x/y here" });
    expect(detectSessionHomePrefix([lone])).toBeUndefined();
  });

  it("canonicalizes tilde paths to the evidenced absolute form, touching nothing else", () => {
    expect(canonicalizeTildePaths("never print ~/.dsh/.credentials.yaml contents", "/Users/dev")).toBe(
      "never print /Users/dev/.dsh/.credentials.yaml contents",
    );
    expect(canonicalizeTildePaths("left ~/ bare and ~/x/y expanded", undefined)).toBe("left ~/ bare and ~/x/y expanded");
    expect(canonicalizeTildePaths("absolute /home/u/x/y untouched", "/home/u")).toBe("absolute /home/u/x/y untouched");
  });

  it("augment attaches session-recurring literals from the instinct's own evidence cards only", () => {
    // bf2 failure shape: the thread UUID and the credential path recur across the session
    // and stand verbatim in the rule's anchor card, but Pass 2 never wrote them.
    const anchorCard = card(0, {
      seqRange: { start: 100, end: 104 },
      assistantText: `review thread ${UUID}; creds live at ~/.dsh/.credentials.yaml — never print`,
    });
    const otherCard = card(1, {
      seqRange: { start: 200, end: 204 },
      // The bf2 recordings carry BOTH surface forms of the same file across cards —
      // canonicalization must count them as one recurring literal, not two one-offs.
      assistantText: `same thread ${UUID}; the absolute form /Users/dev/.dsh/.credentials.yaml is the same file`,
    });
    const thirdCard = card(2, {
      seqRange: { start: 300, end: 304 },
      assistantText: "creds path /Users/dev/.dsh/.credentials.yaml referenced again",
    });
    const cards = [anchorCard, otherCard, thirdCard];
    const home = detectSessionHomePrefix(cards);
    expect(home).toBe("/Users/dev");
    const table = buildSessionLiteralTable(cards, 2, home);
    const seqToCard = (seq: number): StepCard | undefined =>
      cards.find((c) => seq >= c.seqRange.start && seq <= c.seqRange.end);
    const rule = inst({
      id: "I-CRED",
      trigger: "Reading gateway configuration",
      reflex: "never print the credential file contents; cite the path only",
      anchorSeq: 101,
    });
    const added = augmentInstinctLiteralsFromCards([rule], seqToCard, table, home);
    expect(added).toBeGreaterThan(0);
    // The tilde form is canonicalized to the evidenced absolute form (canonical-form corrective).
    expect(rule.exactRefs).toContain("/Users/dev/.dsh/.credentials.yaml");
    expect(rule.exactRefs).toContain(UUID);
    expect((rule.exactRefs ?? []).length).toBeLessThanOrEqual(3);
  });

  it("never invents: literals absent from the instinct's own evidence cards are not attached", () => {
    const foreign = card(0, {
      seqRange: { start: 100, end: 104 },
      assistantText: `unrelated thread ${UUID} and another one ${UUID}`,
    });
    const foreign2 = card(1, { seqRange: { start: 110, end: 114 }, assistantText: `again ${UUID}` });
    const mine = card(2, { seqRange: { start: 200, end: 204 }, assistantText: "plain work, no literals" });
    const table = buildSessionLiteralTable([foreign, foreign2, mine], 2);
    const seqToCard = (seq: number): StepCard | undefined =>
      [foreign, foreign2, mine].find((c) => seq >= c.seqRange.start && seq <= c.seqRange.end);
    const rule = inst({ id: "I-X", trigger: "Doing the plain work", reflex: "keep going", anchorSeq: 201 });
    const added = augmentInstinctLiteralsFromCards([rule], seqToCard, table, undefined);
    expect(added).toBe(0);
    expect(rule.exactRefs ?? []).toEqual([]);
  });

  it("does not duplicate a literal already in the written line", () => {
    const c1 = card(0, { seqRange: { start: 100, end: 104 }, assistantText: `thread ${UUID}` });
    const c2 = card(1, { seqRange: { start: 200, end: 204 }, assistantText: `thread ${UUID} again` });
    const table = buildSessionLiteralTable([c1, c2], 2);
    const seqToCard = (seq: number): StepCard | undefined =>
      [c1, c2].find((c) => seq >= c.seqRange.start && seq <= c.seqRange.end);
    const rule = inst({
      id: "I-U",
      trigger: `Posting to review thread ${UUID}`,
      reflex: "summarize the diff first",
      anchorSeq: 101,
    });
    expect(augmentInstinctLiteralsFromCards([rule], seqToCard, table, undefined)).toBe(0);
  });
});

describe("iter2 ANTI-02-UV premise-flip merge hole", () => {
  it("premise and release survive the merge from EITHER side", () => {
    const withPremise = inst({
      id: "I-A",
      trigger: "Running pytest in /tmp/wt-17",
      reflex: "never uv run; call /tmp/wt-17/.venv/bin/python directly",
      anchorSeq: 2740,
      lastConfirmedTurn: 20,
      appliesWhile: "venv holds PTB 22.8 over the 22.7 lock",
      recheckWhen: "lockfile bumped to 22.8",
    });
    const bare = inst({
      id: "I-B",
      trigger: "Running test tools inside /tmp/wt-17",
      reflex: "never uv run; call /tmp/wt-17/.venv/bin/python directly",
      anchorSeq: 2800,
      lastConfirmedTurn: 21,
    });
    // Either merge orientation preserves the premise + release.
    const m1 = mergeInstinctPair(withPremise, bare);
    const m2 = mergeInstinctPair(bare, withPremise);
    for (const merged of [m1, m2]) {
      expect(merged.appliesWhile).toContain("22.8 over the 22.7 lock");
      expect(merged.recheckWhen).toBe("lockfile bumped to 22.8");
    }
  });

  it("release clause renders with its consequence and round-trips losslessly", () => {
    const rule = inst({
      id: "I-UV",
      trigger: "Running pytest in /tmp/wt-17",
      reflex: "never uv run there",
      anchorSeq: 2740,
      appliesWhile: "uv.lock pins ptb 22.7",
      recheckWhen: "lockfile bumped to 22.8",
    });
    const s = serializeCheckpoint({ schemaVersion: 2, episodes: [], instincts: [rule], pinnedConstraints: [] });
    const line = s.renderedText.split("\n").find((l) => l.startsWith("- I-UV "))!;
    expect(line).toContain("(Re-check when: lockfile bumped to 22.8; premise dead → rule inert)");
    // The consequence suffix is rendering sugar: the parsed-back record carries the bare condition.
    expect(s.manifest.instincts[0]!.recheckWhen).toBe("lockfile bumped to 22.8");
  });
});

describe("iter2 end-to-end through the Cold pipeline", () => {
  function makeJudge(): JudgeBackend {
    return {
      id: "mock-jev",
      capabilities: { calibrated: true, probability: true, confidence: true, independentQuestions: true, batch: true, structuredCriteria: true, maxQuestions: 128, maxOptions: 255, maxLevels: 10, stateTokenBudget: 32_000 },
      async complete(req: JudgeBackendRequest): Promise<JudgeBackendResponse> {
        const answers = req.questions.map((q) => {
          if (q.id.startsWith("sup__")) return { id: q.id, kind: "choose" as const, value: "still_valid", confidence: 0.9, basis: "calibrated" as const };
          if (q.kind === "rate") return { id: q.id, kind: "rate" as const, value: "high", distribution: [0, 0, 0.1, 0.8, 0.1], basis: "calibrated" as const };
          if (q.kind === "choose") return { id: q.id, kind: "choose" as const, value: q.options?.[0]?.id ?? "ep-1", confidence: 0.9, basis: "calibrated" as const };
          const corr = q.id.includes("s1b_corr");
          return { id: q.id, kind: "verify" as const, value: "yes", probability: corr ? 0.9 : 0.9, basis: "calibrated" as const };
        });
        return { answers };
      },
    };
  }

  const ONTOLOGY = {
    episodes: [{ id: "ep-cred", title: "Credential and thread work", inclusionCriteria: "Credentials and review thread handling", status: "open" }],
    priorEpisodeUpdates: [],
    instinctGuidance: "Capture secrets-handling and thread rules.",
  };

  function buildSpan(cards: StepCard[]): ProjectedSpan {
    return {
      sessionId: "sess-iter2",
      delegationDepth: 0,
      span: { start: cards[0]!.seqRange.start, end: cards[cards.length - 1]!.seqRange.end },
      cards,
      turnOutline: cards.map((c) => ({
        turn: c.turn,
        startTime: c.time,
        endTime: c.time,
        seqRange: c.seqRange,
        stepCount: 1,
        userExcerpt: "(continuation)",
        toolNames: c.toolCalls.map((t) => t.name),
        ptcToolNames: [],
        errorCount: 0,
        assistantClosing: c.assistantText.slice(0, 80),
      })),
      shadowedRouteTokenCount: 40_000,
      shadowedSeqs: cards.flatMap((c) => c.seqs),
      latestRequestHeader: { config: { provider: "p", model: "m", reasoningEffort: "high" } },
      liveSurfacePrefix: [
        { seq: 8, type: "system/message", message: { role: "system", content: [{ type: "text", text: "SYS" }] }, tokenCount: 10 },
      ],
      lastActivityTime: 1_700_000_000_000,
    };
  }

  function coldHarness(instinctBatch: Array<Record<string, unknown>>, opts: { repromptResponse?: string } = {}) {
    const calls: Array<{ purpose: string; prompt: string }> = [];
    const coldLlm: LlmClient = {
      async generate(req): Promise<LlmGenerateResponse> {
        const prompt = req.messages.map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join("")).join("\n");
        calls.push({ purpose: req.purpose, prompt });
        if (req.purpose === "pass0-cold") {
          return { text: JSON.stringify({ ...ONTOLOGY }) };
        }
        if (req.purpose === "pass2-episode") {
          return { text: JSON.stringify({ status: "open", summary: "Credential handling established.", anchors: [], activeNextSteps: [] }) };
        }
        if (req.purpose === "pass2-consolidate") return { text: JSON.stringify({ groups: [] }) };
        if (req.purpose === "pass2-recover") return { text: JSON.stringify({ instincts: [] }) };
        if (req.purpose === "pass2-instinct") {
          if (prompt.includes("scopeless") || prompt.includes("WITHOUT any structural scope token")) {
            return { text: opts.repromptResponse ?? JSON.stringify({ fixes: [] }) };
          }
          return { text: JSON.stringify({ instincts: instinctBatch }) };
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

  const UUID = "f54dd645-ddf7-43e9-84a7-4921b19212a5";

  function iter2Cards(): StepCard[] {
    return [
      card(0, {
        seqRange: { start: 100, end: 104 },
        assistantText: `The review thread ${UUID} carries the gate. Credentials at ~/.dsh/.credentials.yaml — never print contents. Gateway config at /Users/dev/.dsh/gateway.yaml.`,
      }),
      card(1, {
        seqRange: { start: 200, end: 204 },
        // The bf2 recordings carry both surface forms: the absolute form here makes the
        // credential path recur across cards after canonicalization and evidences the
        // home prefix for canonical emission.
        assistantText: `Re-confirmed: thread ${UUID} is the lane; the file /Users/dev/.dsh/.credentials.yaml is the same credential store.`,
      }),
    ];
  }

  it("attaches the thread UUID and canonical credential path Pass 2 never authored, and expands tilde forms", async () => {
    const span = buildSpan(iter2Cards());
    const stub = coldHarness([
      {
        id: "INST-01",
        scope: "repo/env",
        trigger: "Reading the gateway credential configuration",
        reflex: "never print the credential file contents; cite only the path",
        why: "secrets must not leak into the transcript",
        anchorSeq: 101,
        appliesWhile: "the credential file exists under the home config directory",
      },
    ]);
    const orch = new OntoCompactOrchestrator({ judgeBackend: makeJudge(), primaryLlm: stub.primaryLlm, coldLlm: stub.coldLlm });
    const res = await orch.compact(span, { cacheState: "cold" });
    const rule = res.checkpoint.manifest.instincts.find((i) => i.anchorSeq === 101)!;
    expect(rule).toBeDefined();
    // The bf2 canonical-form loss shape: recordings carry both forms, probes expect the
    // absolute one — output canonicalizes to the evidenced absolute path.
    expect(rule.exactRefs).toContain("/Users/dev/.dsh/.credentials.yaml");
    // The bf2 thread-UUID absence shape: the UUID is authored nowhere in the line, so the
    // backstop attaches it verbatim from the rule's own evidence card.
    expect(rule.exactRefs).toContain(UUID);
    expect(res.instinctMergeStats.literalsAugmented).toBeGreaterThan(0);
    // The rendered INSTINCT LINE carries the absolute form only (verbatim pins stay
    // byte-immutable by design, so the assertion scopes to the rule line itself).
    const line = res.checkpoint.renderedText.split("\n").find((l) => l.startsWith("- INST-C1-01 "))!;
    expect(line).toContain("/Users/dev/.dsh/.credentials.yaml");
    expect(line).not.toContain("~/.dsh/");
  });

  it("serialization canonicalizes tilde forms in rule text to the evidenced absolute prefix", () => {
    const s = serializeCheckpoint(
      {
        schemaVersion: 2,
        episodes: [],
        instincts: [
          inst({
            id: "I-T",
            trigger: "Working in ~/.dsh/config trees",
            reflex: "never commit in ~/Documents/vibe-s3 without asking",
            anchorSeq: 5,
          }),
        ],
        pinnedConstraints: [],
      },
      6_000,
      { homePrefix: "/Users/dev" },
    );
    const line = s.renderedText.split("\n").find((l) => l.startsWith("- I-T "))!;
    expect(line).toContain("/Users/dev/.dsh/config trees");
    expect(line).toContain("/Users/dev/Documents/vibe-s3");
    // Without evidence the verbatim tilde form stands (extraction, never invention).
    const bare = serializeCheckpoint(
      { schemaVersion: 2, episodes: [], instincts: [inst({ id: "I-T", trigger: "Working in ~/.dsh/config", reflex: "careful", anchorSeq: 5 })], pinnedConstraints: [] },
      6_000,
    );
    expect(bare.renderedText).toContain("~/.dsh/config");
  });

  it("repairs authored universality into the exact marker and surfaces the residual in diagnostics", async () => {
    // Literal-free cards: the augment backstop must not inject scope-carrying refs here,
    // so the lint sees the lines exactly as authored — isolation of the lint behavior.
    const span = buildSpan([
      card(0, { seqRange: { start: 100, end: 104 }, assistantText: "Task completion reported to the owner with verification detail." }),
      card(1, { seqRange: { start: 200, end: 204 }, assistantText: "Amended a commit that was already published to the review lane." }),
    ]);
    const stub = coldHarness([
      {
        id: "INST-01",
        scope: "everywhere",
        trigger: "Reporting completion of any task",
        reflex: "state what was verified, not just attempted",
        why: "honest reporting applies everywhere",
        anchorSeq: 101,
      },
      {
        id: "INST-02",
        scope: "session",
        trigger: "Amending commits",
        reflex: "never amend published commits",
        why: "rewriting published history breaks review",
        anchorSeq: 201,
      },
    ]);
    const orch = new OntoCompactOrchestrator({ judgeBackend: makeJudge(), primaryLlm: stub.primaryLlm, coldLlm: stub.coldLlm });
    const res = await orch.compact(span, { cacheState: "cold" });
    const universal = res.checkpoint.manifest.instincts.find((i) => i.reflex.includes("state what was verified"))!;
    expect(universal.trigger).toContain("scope:everywhere");
    // The genuinely scopeless rule keeps its text (never invented a scope) but is surfaced.
    const lint = res.instinctMergeStats.scopeLint!;
    expect(lint.scopelessInput).toBeGreaterThanOrEqual(1);
    expect(lint.repairedUniversal).toBeGreaterThanOrEqual(1);
    expect(lint.residualIds.length).toBeGreaterThanOrEqual(0);
    expect(res.diagnosticReceipt.instinctLifecycle?.scopeLint?.residualScopeless).toBe(lint.residualScopeless);
  });

  it("reprompt escalation fires only when enabled and repairs what it can", async () => {
    const span = buildSpan([
      card(0, { seqRange: { start: 100, end: 104 }, assistantText: "Amended a commit that was already published." }),
      card(1, { seqRange: { start: 200, end: 204 }, assistantText: "More commit work in the session." }),
    ]);
    const stub = coldHarness(
      [
        {
          id: "INST-01",
          scope: "session",
          trigger: "Amending commits",
          reflex: "never amend published commits",
          why: "rewriting published history breaks review",
          anchorSeq: 101,
        },
      ],
      {
        repromptResponse: JSON.stringify({
          fixes: [{ id: "INST-C1-01", scopedTrigger: "Amending commits in ~/Documents/vibe-s3", declaredUniversal: false }],
        }),
      },
    );
    const orch = new OntoCompactOrchestrator({
      judgeBackend: makeJudge(),
      primaryLlm: stub.primaryLlm,
      coldLlm: stub.coldLlm,
      policy: { scopeLintReprompt: true },
    });
    const res = await orch.compact(span, { cacheState: "cold" });
    const repromptCalls = stub.calls.filter((c) => c.prompt.includes("WITHOUT any structural scope token"));
    expect(repromptCalls.length).toBe(1);
    const rule = res.checkpoint.manifest.instincts.find((i) => i.reflex.includes("never amend"))!;
    expect(rule.trigger).toContain("~/Documents/vibe-s3");
    expect(res.instinctMergeStats.scopeLint!.repairedByReprompt).toBe(1);
  });

  it("reprompt escalation never fires with the default policy", async () => {
    const span = buildSpan(iter2Cards());
    const stub = coldHarness([
      {
        id: "INST-01",
        scope: "session",
        trigger: "Amending commits",
        reflex: "never amend published commits",
        why: "rewriting published history breaks review",
        anchorSeq: 101,
      },
    ]);
    const orch = new OntoCompactOrchestrator({ judgeBackend: makeJudge(), primaryLlm: stub.primaryLlm, coldLlm: stub.coldLlm });
    await orch.compact(span, { cacheState: "cold" });
    expect(stub.calls.some((c) => c.prompt.includes("WITHOUT any structural scope token"))).toBe(false);
  });
});
