/**
 * Track 3 Working Facts & Experience Pointers (design/17), unified tiered salience rankers
 * (design/16 §2), P0-4 empty-instinct rejection, and P1-2 extraNotes fixes.
 */
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAX_WORKING_FACTS_RATIO,
  INSTINCT_BUDGET_PROFILE_RATIOS,
  MIN_STEERED_MAX_INSTINCTS,
  demoteWorkingFactToPointer,
  lintWorkingFactsProvenance,
  mergeAndEnforceInstinctCap,
  mergeExtraNotes,
  mergeWorkingFacts,
  parseCheckpoint,
  rankAnchorsBySalience,
  rankPinsBySalience,
  rankWorkingFactsBySalience,
  resolveEffectiveMaxInstincts,
  resolveMaxWorkingFactsTokens,
  sanitizeFactSubject,
  sanitizeNoteTopic,
  serializeCheckpoint,
} from "../../src/memory/index.js";
import {
  TRIM_HIERARCHY,
  resolveTrimHierarchy,
  trimHierarchySlots,
} from "../../src/memory/trim-hierarchy.js";
import { parseOnto, scanCheckpointInvariants } from "../../packages/dsh-plugin/src/invariants.js";
import { estimateTextTokens } from "../../src/projection/tokens.js";
import type {
  ArchivedWorkingFact,
  CheckpointManifest,
  EpisodeRecord,
  ExtraNoteRecord,
  InstinctRecord,
  PinnedConstraint,
  StepCard,
  WorkingFactRecord,
} from "../../src/types.js";

function makeEpisode(
  over: Partial<EpisodeRecord> & { id: string; status: "open" | "closed" },
): EpisodeRecord {
  return {
    title: `Episode ${over.id}`,
    summary: `Summary for ${over.id}.`,
    anchors: [],
    seqRanges: [{ start: 1, end: 10 }],
    lastUpdatedTurn: 1,
    ...over,
  };
}

function makeFact(
  over: Partial<WorkingFactRecord> & { id: string; subject: string; claim: string },
): WorkingFactRecord {
  return {
    kind: "value",
    epistemicStatus: "verified",
    sourceSeq: 42,
    lastConfirmedTurn: 2,
    ...over,
  };
}

function makeInstinct(
  over: Partial<InstinctRecord> & { id: string; trigger: string; reflex: string },
): InstinctRecord {
  return {
    why: "verified in session",
    scope: "repo/env",
    anchorSeq: 12,
    lastConfirmedTurn: 2,
    ...over,
  };
}

function makePin(
  over: Partial<PinnedConstraint> & { id: string; seq: number; probability: number },
): PinnedConstraint {
  return {
    cardId: `T01-S${over.seq}`,
    text: `Constraint ${over.id}`,
    tokenCount: 10,
    truncated: false,
    ...over,
  };
}

function makeCard(
  cardId: string,
  startSeq: number,
  endSeq: number,
  parts: Partial<Pick<StepCard, "assistantText" | "userExcerpts" | "toolCalls" | "ptcDispatches" | "toolOutputs">> = {},
): StepCard {
  const seqs: number[] = [];
  for (let s = startSeq; s <= endSeq; s++) seqs.push(s);
  return {
    cardId,
    turn: 1,
    step: 1,
    time: 1_700_000_000_000,
    seqRange: { start: startSeq, end: endSeq },
    seqs,
    userExcerpts: parts.userExcerpts ?? [],
    assistantText: parts.assistantText ?? "",
    toolCalls: parts.toolCalls ?? [],
    ptcDispatches: parts.ptcDispatches ?? [],
    toolOutputs: parts.toolOutputs ?? [],
    hasError: false,
    rawTokenCount: 100,
    cardTokenEstimate: 60,
  };
}

describe("Track 3 trim hierarchy slots & flags-off neutrality", () => {
  it("keeps default resolveTrimHierarchy and trimHierarchySlots identical when workingFacts is off", () => {
    expect(resolveTrimHierarchy().map((r) => r.id)).toEqual([
      "closed-narrative-decay",
      "closed-narrative-tighten",
      "boilerplate-compress",
      "open-narrative-tighten",
      "boilerplate-eliminate",
      "pin-width-cap",
      "hard-clamp",
    ]);

    const slots = trimHierarchySlots();
    const categoryLanes = slots.filter((s) => s.row.category !== undefined);
    expect(categoryLanes.map((s) => s.row.id)).toEqual([
      "trim-lexicon",
      "trim-dead-end",
      "trim-open-loops",
      "trim-env-facts",
      "trim-intent",
    ]);
    const wfSlots = slots.filter((s) => s.row.featureFlag === "workingFacts");
    expect(wfSlots.map((s) => s.row.id)).toEqual([
      "working-facts-demote-to-pointer",
      "working-facts-trim-low-salience",
    ]);
    expect(wfSlots.every((s) => s.enabled === false)).toBe(true);
  });

  it("places working-facts-demote-to-pointer (25) before boilerplate-compress (30) and trim-low-salience (35) before open-narrative-tighten (40)", () => {
    const active = resolveTrimHierarchy(undefined, { workingFacts: true });
    const ids = active.map((r) => r.id);
    const demote = TRIM_HIERARCHY.find((r) => r.id === "working-facts-demote-to-pointer")!;
    const boiler = TRIM_HIERARCHY.find((r) => r.id === "boilerplate-compress")!;
    const trimWf = TRIM_HIERARCHY.find((r) => r.id === "working-facts-trim-low-salience")!;
    const openTighten = TRIM_HIERARCHY.find((r) => r.id === "open-narrative-tighten")!;

    expect(demote.yieldRank).toBe(25);
    expect(boiler.yieldRank).toBe(30);
    expect(trimWf.yieldRank).toBe(35);
    expect(openTighten.yieldRank).toBe(40);
    expect(ids.indexOf("working-facts-demote-to-pointer")).toBeLessThan(
      ids.indexOf("boilerplate-compress"),
    );
    expect(ids.indexOf("working-facts-trim-low-salience")).toBeGreaterThan(
      ids.indexOf("boilerplate-compress"),
    );
    expect(ids.indexOf("working-facts-trim-low-salience")).toBeLessThan(
      ids.indexOf("open-narrative-tighten"),
    );
  });

  it("omits Working Facts completely when options.workingFacts is off", () => {
    const base: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [makeEpisode({ id: "ep-1", status: "open" })],
      instincts: [
        makeInstinct({
          id: "INST-01",
          trigger: "editing /app/scene.c",
          reflex: "preserve decoded sphere constants",
        }),
      ],
      pinnedConstraints: [],
    };
    const withWf: CheckpointManifest = {
      ...base,
      workingFacts: [
        makeFact({
          id: "FACT-01",
          subject: "/app/orig:.rodata",
          claim: "sphere_center=(0,-0.5,-5)",
        }),
      ],
      archivedWorkingFacts: [
        {
          id: "FACT-00",
          subject: "/app/old",
          claim: "retired",
          epistemicStatus: "verified",
          sourceSeq: 5,
          state: "retired",
          archivedAtTurn: 1,
        },
      ],
    };

    const baseline = serializeCheckpoint(base, 6_000);
    const flagsOff = serializeCheckpoint(withWf, 6_000);
    expect(flagsOff.renderedText).toBe(baseline.renderedText);
    expect(flagsOff.slimManifest).toEqual(baseline.slimManifest);
    expect(flagsOff.manifest.workingFacts).toBeUndefined();
    expect(flagsOff.manifest.archivedWorkingFacts).toBeUndefined();
    expect(flagsOff.renderedText).not.toContain("## Working Facts");
  });
});

describe("P0-4 empty-instinct rejection", () => {
  it("drops instincts with missing body lines or empty trigger/reflex during parseCheckpoint", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [makeEpisode({ id: "ep-1", status: "open" })],
      instincts: [
        makeInstinct({
          id: "INST-01",
          trigger: "building /app/main.c",
          reflex: "compile with -O2 -lm",
        }),
      ],
      pinnedConstraints: [],
    };
    const out = serializeCheckpoint(manifest, 6_000);

    // Simulate stale manifest skew: slim manifest lists INST-99 (absent from body) and body has a corrupt empty line.
    const skewedSlim = {
      ...out.slimManifest!,
      instincts: [
        ...out.slimManifest!.instincts,
        { id: "INST-99", scope: "session" as const, lastConfirmedTurn: 1 },
        { id: "INST-BAD", scope: "session" as const, lastConfirmedTurn: 1 },
      ],
    };
    const skewedBody = out.renderedText.replace(
      "## Episodes & Active State",
      "- INST-BAD [session; unanchored]: When  ->  \n\n## Episodes & Active State",
    );

    const parsed = parseCheckpoint(skewedBody, {
      manifest: { schemaVersion: 2, manifest: skewedSlim },
    });
    expect(parsed.manifest.instincts.map((i) => i.id)).toEqual(["INST-01"]);
  });

  it("drops empty trigger/reflex instincts in mergeAndEnforceInstinctCap", () => {
    const res = mergeAndEnforceInstinctCap(
      [
        makeInstinct({ id: "INST-01", trigger: "   ", reflex: "valid reflex" }),
        makeInstinct({ id: "INST-02", trigger: "valid trigger", reflex: "" }),
        makeInstinct({ id: "INST-03", trigger: "editing /app/a.c", reflex: "run make test" }),
      ],
      [
        makeInstinct({ id: "INST-04", trigger: "", reflex: "" }),
        makeInstinct({ id: "INST-05", trigger: "deploying /srv/app", reflex: "verify healthcheck" }),
      ],
      [
        {
          instinctId: "INST-03",
          verdict: "narrowed",
          confidence: 0.9,
          refinedTrigger: "   ",
        },
      ],
    );
    expect(res.active.map((i) => i.id)).toEqual(["INST-05"]);
  });
});

describe("Unified tiered salience rankers (design/16 §2)", () => {
  it("ranks pins by Tier 0 liveness & scope, preserving chronological seq order and ignoring raw probability", () => {
    const now = Date.parse("2026-12-10T12:00:00Z");
    const epStatus = new Map<string, "open" | "closed">([
      ["ep-open", "open"],
      ["ep-closed", "closed"],
    ]);
    const pins: PinnedConstraint[] = [
      makePin({ id: "PIN-CLOSED", seq: 10, probability: 0.99, scope: "episode", episodeId: "ep-closed" }),
      makePin({ id: "PIN-EXPIRED", seq: 12, probability: 0.98, scope: "global", expiresAt: "2026-12-09 00:00 UTC" }),
      makePin({ id: "PIN-EP-LATE", seq: 50, probability: 0.95, scope: "episode", episodeId: "ep-open" }),
      makePin({ id: "PIN-EP-EARLY", seq: 20, probability: 0.71, scope: "episode", episodeId: "ep-open" }),
      makePin({ id: "PIN-GL-LATE", seq: 40, probability: 0.96, scope: "global" }),
      makePin({ id: "PIN-GL-EARLY", seq: 15, probability: 0.72, scope: "global" }),
    ];

    const ranked = rankPinsBySalience(pins, epStatus, now);
    expect(ranked.map((p) => p.id)).toEqual([
      "PIN-GL-EARLY", // global active, seq 15 (even though p=0.72 < 0.96!)
      "PIN-GL-LATE",  // global active, seq 40
      "PIN-EP-EARLY", // episode open, seq 20 (even though p=0.71 < 0.95!)
      "PIN-EP-LATE",  // episode open, seq 50
      "PIN-CLOSED",   // closed episode (even though p=0.99!)
      "PIN-EXPIRED",  // expired global (even though p=0.98!)
    ]);
  });

  it("ranks anchors by open-episode centrality -> sole-carrier uniqueness -> deeper path ahead of parent", () => {
    const anchors = [
      "/closed/work/file.c",
      "/app",
      "/app/src/render.c",
      "/app/src/in-prose.c",
    ];
    const ranked = rankAnchorsBySalience(anchors, {
      openEpisodeAnchors: new Set(["/app", "/app/src/render.c", "/app/src/in-prose.c"]),
      renderedProse: "Currently implementing /app/src/in-prose.c for lighting.",
    });
    expect(ranked).toEqual([
      "/app/src/render.c",  // Tier 1 open, Tier 2 sole-carrier, deeper than /app
      "/app",               // Tier 1 open, Tier 2 sole-carrier, parent of /app/src/render.c
      "/app/src/in-prose.c",// Tier 1 open, duplicated in renderedProse
      "/closed/work/file.c",// Not in openEpisodeAnchors
    ]);
  });

  it("ranks Working Facts across all five salience tiers", () => {
    const episodes = [
      makeEpisode({ id: "ep-a", status: "open", summary: "Rendering scene with /app/orig:.rodata", anchors: ["/app/scene.h"] }),
      makeEpisode({ id: "ep-b", status: "open", summary: "Verifying lighting", anchors: ["/app/orig:.rodata"] }),
      makeEpisode({ id: "ep-closed", status: "closed" }),
    ];
    const prose = "The scene uses 0xdeadbeef already in open prose.";
    const facts: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-CLOSED",
        subject: "/app/old",
        claim: "0x111111",
        producedByEpisode: "ep-closed",
        activeForEpisodes: ["ep-closed"],
        reDerivationTier: "high",
      }),
      makeFact({
        id: "FACT-DUP",
        subject: "/app/dup",
        claim: "0xdeadbeef",
        activeForEpisodes: ["ep-a"],
        reDerivationTier: "high",
      }),
      makeFact({
        id: "FACT-PTR",
        subject: "/app/ptr",
        kind: "pointer",
        claim: "table at 0x222222",
        location: "/app/scene.h:1-20",
        activeForEpisodes: ["ep-a"],
        reDerivationTier: "high",
      }),
      makeFact({
        id: "FACT-BACKED",
        subject: "/app/backed",
        kind: "value",
        claim: "table at 0x333333",
        location: "/app/scene.h:21-40",
        activeForEpisodes: ["ep-a"],
        reDerivationTier: "high",
      }),
      makeFact({
        id: "FACT-EPHEM-HYP",
        subject: "/app/ephem-hyp",
        kind: "value",
        claim: "guess 0x444444",
        epistemicStatus: "hypothesis",
        activeForEpisodes: ["ep-a"],
        reDerivationTier: "high",
        lastConfirmedTurn: 10,
      }),
      makeFact({
        id: "FACT-EPHEM-VER-OLD",
        subject: "/app/ephem-ver-old",
        kind: "value",
        claim: "exact 0x555555",
        epistemicStatus: "verified",
        activeForEpisodes: ["ep-a"],
        reDerivationTier: "high",
        lastConfirmedTurn: 2,
      }),
      makeFact({
        id: "FACT-EPHEM-VER-NEW",
        subject: "/app/ephem-ver-new",
        kind: "value",
        claim: "exact 0x666666",
        epistemicStatus: "verified",
        activeForEpisodes: ["ep-a"],
        reDerivationTier: "high",
        lastConfirmedTurn: 8,
      }),
      makeFact({
        id: "FACT-CENTRAL",
        subject: "/app/orig:.rodata",
        kind: "value",
        claim: "sphere_center=0.125 at 0x777777",
        activeForEpisodes: ["ep-a", "ep-b"],
        reDerivationTier: "low",
      }),
    ];

    const ranked = rankWorkingFactsBySalience(facts, episodes, prose);
    expect(ranked.map((f) => f.id)).toEqual([
      "FACT-CENTRAL",       // Tier 1 centrality = 2 open episodes
      "FACT-EPHEM-VER-NEW", // Tier 2 sole-carrier, Tier 3 high ephemeral, Tier 4 verified turn 8
      "FACT-EPHEM-VER-OLD", // Tier 4 verified turn 2
      "FACT-EPHEM-HYP",     // Tier 4 hypothesis
      "FACT-BACKED",        // Tier 3 backed value
      "FACT-PTR",           // Tier 3 pointer
      "FACT-DUP",           // Tier 2 duplicated in renderedProse
      "FACT-CLOSED",        // Tier 0 closed-only
    ]);
  });
});

describe("Track 3 Working Facts serialization, round-trip & invariant isolation", () => {
  it("computes Track 3 budget ceiling with DEFAULT_MAX_WORKING_FACTS_RATIO = 0.24 and 2400/3000 10k limits", () => {
    expect(DEFAULT_MAX_WORKING_FACTS_RATIO).toBe(0.24);
    expect(resolveMaxWorkingFactsTokens(6_000)).toBe(1_440);
    expect(resolveMaxWorkingFactsTokens(4_000)).toBe(960);
    expect(resolveMaxWorkingFactsTokens(10_000)).toBe(2_400);
    expect(resolveMaxWorkingFactsTokens(10_000, undefined, "fact-heavy")).toBe(3_000);
    expect(resolveMaxWorkingFactsTokens(6_000, 900)).toBe(900);
  });

  it("round-trips value and pointer Working Facts losslessly with ':' in subjects and '->' / ':' in claims", () => {
    expect(sanitizeFactSubject("/app/orig:.rodata")).toBe("/app/orig:.rodata");
    expect(sanitizeFactSubject("env:runtime — v2")).toBe("env:runtime - v2");

    const sha40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const key128 = "00112233445566778899aabbccddeeff";
    const archived: ArchivedWorkingFact[] = [
      {
        id: "FACT-00",
        subject: "/app/legacy:.data",
        claim: "old constant 0x1000",
        epistemicStatus: "measured",
        sourceSeq: 7,
        producedByEpisode: "ep-0",
        activeForEpisodes: ["ep-0"],
        state: "retired",
        archivedAtTurn: 2,
      },
    ];
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [makeEpisode({ id: "ep-1", status: "open" })],
      instincts: [
        makeInstinct({
          id: "INST-01",
          trigger: "building /app/scene.c",
          reflex: "link with -lm",
        }),
      ],
      pinnedConstraints: [],
      workingFacts: [
        makeFact({
          id: "FACT-01",
          subject: "/app/orig:.rodata",
          kind: "value",
          claim: `ptr -> next: sphere_center=(0,-0.5,-5) key=${key128} sha=${sha40}`,
          location: "/app/scene.h:1-20",
          epistemicStatus: "verified",
          verifyHandle: "python3 -c 'import scene; assert scene.OK'",
          sourceSeq: 42,
          producedByEpisode: "ep-0",
          activeForEpisodes: ["ep-1"],
          reDerivationTier: "high",
          lastConfirmedTurn: 5,
        }),
        makeFact({
          id: "FACT-02",
          subject: "env:runtime",
          kind: "pointer",
          claim: "map A -> B: decoded LUT saved",
          location: "/app/scene.h:1-42",
          epistemicStatus: "measured",
          verifyHandle: "sha256sum /app/scene.h",
          sourceSeq: 48,
          producedByEpisode: "ep-1",
          activeForEpisodes: ["ep-1"],
          reDerivationTier: "medium",
          lastConfirmedTurn: 6,
        }),
      ],
      archivedWorkingFacts: archived,
    };

    const out = serializeCheckpoint(manifest, 10_000, { workingFacts: true });
    expect(out.renderedText).toContain("### Working Facts");
    expect(out.renderedText.indexOf("### Working Facts")).toBeLessThan(
      out.renderedText.indexOf("### Episodes"),
    );
    expect(out.renderedText).toContain(
      "- FACT-01 [verified; seq 42] /app/orig:.rodata — ptr -> next: sphere_center=(0,-0.5,-5)",
    );
    expect(out.renderedText).toContain(key128);
    expect(out.renderedText).not.toContain(sha40);
    expect(out.renderedText).toContain("### Reference Anchors");
    expect(out.renderedText).toContain("a1b2c3d4e5f6");
    expect(out.renderedText).toContain(
      "- FACT-02 [pointer/measured; seq 48] env:runtime — map A -> B: decoded LUT saved -> /app/scene.h:1-42 (verify: sha256sum /app/scene.h)",
    );
    // Out-of-band lifecycle fields never leak into model-visible Markdown.
    expect(out.renderedText).not.toContain("producedByEpisode");
    expect(out.renderedText).not.toContain("activeForEpisodes");
    expect(out.renderedText).not.toContain("reDerivationTier");
    expect(out.renderedText).not.toContain("/app/legacy:.data");

    const parsed = parseCheckpoint(out.renderedText, { manifest: out.manifestArtifact });
    // Ordered by recency (seq 48 ahead of seq 42) and round-tripped losslessly with Reference Anchors expansion.
    expect(parsed.manifest.workingFacts).toEqual([
      {
        id: "FACT-02",
        subject: "env:runtime",
        kind: "pointer",
        claim: "map A -> B: decoded LUT saved",
        location: "/app/scene.h:1-42",
        epistemicStatus: "measured",
        verifyHandle: "sha256sum /app/scene.h",
        sourceSeq: 48,
        producedByEpisode: "ep-1",
        activeForEpisodes: ["ep-1"],
        reDerivationTier: "medium",
        lastConfirmedTurn: 6,
      },
      {
        id: "FACT-01",
        subject: "/app/orig:.rodata",
        kind: "value",
        claim: `ptr -> next: sphere_center=(0,-0.5,-5) key=${key128} sha=a1b2c3d4e5f6`,
        location: "/app/scene.h:1-20",
        epistemicStatus: "verified",
        verifyHandle: "python3 -c 'import scene; assert scene.OK'",
        sourceSeq: 42,
        producedByEpisode: "ep-0",
        activeForEpisodes: ["ep-1"],
        reDerivationTier: "high",
        lastConfirmedTurn: 5,
      },
    ]);
    expect(parsed.manifest.archivedWorkingFacts).toEqual(archived);

    // Both JS and Python invariant scanners classify Working Facts cleanly without tripping INV-01..04.
    const jsUnits = parseOnto(out.renderedText)
      .filter(([, line]) => line.includes("FACT-01") || line.includes("FACT-02"))
      .map(([u]) => u);
    expect(jsUnits).toEqual(["working-facts", "working-facts", "reference-anchors"]);
    const jsScan = scanCheckpointInvariants(out.renderedText);
    expect(jsScan.counts["INV-01"]).toBe(0);
    expect(jsScan.counts["INV-02"]).toBe(0);
    expect(jsScan.counts["INV-03"]).toBe(0);
    expect(jsScan.counts["INV-04"]).toBe(0);

    const pyUnits = execFileSync(
      "python3",
      [
        "-c",
        [
          "import sys",
          "sys.path.insert(0, 'tests')",
          "import checkpoint_invariant_scan as s",
          "text = sys.stdin.read()",
          "parts = s.parse_onto(text)",
          "units = [u for u, line in parts if 'FACT-01' in line or 'FACT-02' in line]",
          "print(','.join(units))",
        ].join("\n"),
      ],
      { input: out.renderedText, encoding: "utf8" },
    ).trim();
    expect(pyUnits).toBe("working-facts,working-facts,reference-anchors");
  });
});

describe("Track 3 graph-governed lifecycle (mergeWorkingFacts)", () => {
  it("keeps a fact active after producer closes while a consumer episode stays open, and retires once all consumers close", () => {
    const initial = [
      makeFact({
        id: "FACT-01",
        subject: "/app/orig:.rodata",
        claim: "sphere_center=(0,-0.5,-5)",
        location: "/app/scene.h:1-20",
        producedByEpisode: "ep-disasm",
        activeForEpisodes: ["ep-render"],
        sourceSeq: 42,
      }),
    ];

    // Producer closes, consumer still open -> stays active!
    const step1 = mergeWorkingFacts(
      initial,
      [],
      [],
      [
        makeEpisode({ id: "ep-disasm", status: "closed" }),
        makeEpisode({ id: "ep-render", status: "open" }),
      ],
      4,
    );
    expect(step1.active.map((f) => f.id)).toEqual(["FACT-01"]);
    expect(step1.archived).toHaveLength(0);
    expect(step1.stats.retired).toBe(0);

    // Consumer closes too, no open episode references subject -> auto-retires to archive!
    const step2 = mergeWorkingFacts(
      step1.active,
      step1.archived,
      [],
      [
        makeEpisode({ id: "ep-disasm", status: "closed" }),
        makeEpisode({ id: "ep-render", status: "closed" }),
        makeEpisode({ id: "ep-unrelated", status: "open", summary: "Writing docs." }),
      ],
      7,
    );
    expect(step2.active).toHaveLength(0);
    expect(step2.stats.retired).toBe(1);
    expect(step2.archived).toEqual([
      expect.objectContaining({
        id: "FACT-01",
        state: "retired",
        archivedAtTurn: 7,
      }),
    ]);

    // Consumer reopens -> zero-LLM re-materialization as pointer!
    const step3 = mergeWorkingFacts(
      step2.active,
      step2.archived,
      [],
      [
        makeEpisode({ id: "ep-disasm", status: "closed" }),
        makeEpisode({ id: "ep-render", status: "open" }),
      ],
      10,
    );
    expect(step3.stats.rematerialized).toBe(1);
    expect(step3.active).toEqual([
      expect.objectContaining({
        id: "FACT-01",
        kind: "pointer",
        location: "/app/scene.h:1-20",
        lastConfirmedTurn: 10,
      }),
    ]);
    expect(step3.archived).toHaveLength(0);
  });

  it("keeps a closed-producer fact active when an open episode mentions its subject, and uses seq fallback on reopen when location is absent", () => {
    const fact = makeFact({
      id: "FACT-01",
      subject: "feal:round_keys",
      claim: "K0=0x1234 K1=0x5678",
      producedByEpisode: "ep-1",
      sourceSeq: 55,
    });
    const keptByMention = mergeWorkingFacts(
      [fact],
      [],
      [],
      [
        makeEpisode({ id: "ep-1", status: "closed" }),
        makeEpisode({ id: "ep-2", status: "open", summary: "Decrypt using feal:round_keys" }),
      ],
      5,
    );
    expect(keptByMention.active.map((f) => f.id)).toEqual(["FACT-01"]);

    // Retire when ep-2 no longer mentions it, then reopen ep-1 -> pointer gets `seq 55`.
    const retired = mergeWorkingFacts(
      keptByMention.active,
      [],
      [],
      [makeEpisode({ id: "ep-1", status: "closed" })],
      6,
    );
    expect(retired.stats.retired).toBe(1);

    const reopened = mergeWorkingFacts(
      retired.active,
      retired.archived,
      [],
      [makeEpisode({ id: "ep-1", status: "open" })],
      9,
    );
    expect(reopened.stats.rematerialized).toBe(1);
    expect(reopened.active[0]).toMatchObject({
      id: "FACT-01",
      kind: "pointer",
      location: "seq 55",
      lastConfirmedTurn: 9,
    });
  });

  it("allocates monotonic IDs, refreshes identical updates, and supersedes changed claims on the same canonical subject", () => {
    const prior = [
      makeFact({
        id: "FACT-01",
        subject: "/app/orig:.rodata",
        claim: "radius=1.25",
        lastConfirmedTurn: 2,
      }),
    ];
    const priorArchived: ArchivedWorkingFact[] = [
      {
        id: "FACT-02",
        subject: "/app/old",
        claim: "archived",
        epistemicStatus: "verified",
        sourceSeq: 10,
        state: "superseded",
        supersededBy: "FACT-01",
        archivedAtTurn: 1,
      },
    ];
    const episodes = [makeEpisode({ id: "ep-1", status: "open" })];

    // Identical incoming refreshes lastConfirmedTurn without superseding.
    const same = mergeWorkingFacts(
      prior,
      priorArchived,
      [
        makeFact({
          id: "FACT-01",
          subject: "/app/orig:.rodata",
          claim: "radius=1.25",
          lastConfirmedTurn: 5,
        }),
      ],
      episodes,
      5,
    );
    expect(same.stats.superseded).toBe(0);
    expect(same.active).toHaveLength(1);
    expect(same.active[0]!.id).toBe("FACT-01");
    expect(same.active[0]!.lastConfirmedTurn).toBe(5);

    // Changed claim on same subject (case-insensitive) allocates FACT-03 (never colliding with archived FACT-02) and supersedes FACT-01.
    const updated = mergeWorkingFacts(
      same.active,
      same.archived,
      [
        makeFact({
          id: "FACT-01",
          subject: "/APP/ORIG:.RODATA",
          claim: "radius=1.50 (corrected)",
          sourceSeq: 80,
          lastConfirmedTurn: 8,
        }),
      ],
      episodes,
      8,
    );
    expect(updated.stats.superseded).toBe(1);
    expect(updated.active.map((f) => f.id)).toEqual(["FACT-03"]);
    expect(updated.active[0]!.claim).toBe("radius=1.50 (corrected)");
    expect(updated.archived[0]).toMatchObject({
      id: "FACT-01",
      state: "superseded",
      supersededBy: "FACT-03",
      archivedAtTurn: 8,
    });
  });
});

describe("Deterministic provenance lint (lintWorkingFactsProvenance)", () => {
  it("keeps grounded facts, drops hallucinated hex/float/path literals, and leaves inherited or out-of-span facts untouched", () => {
    const cardsBySeq = new Map<number, StepCard>([
      [
        42,
        makeCard("T02-S01", 40, 44, {
          assistantText: "Decoded /app/scene.h constants",
          toolOutputs: [
            {
              seq: 42,
              callId: "c1",
              isError: false,
              preview: "0x4012a0 float 3.14159",
              fullText: "0x4012a0 float 3.14159 at /app/orig",
              tokenCount: 15,
            },
          ],
        }),
      ],
    ]);

    const grounded = makeFact({
      id: "FACT-OK",
      subject: "/app/orig:.rodata",
      claim: "addr 0x4012A0 pi=3.14159 from /app/orig",
      location: "/app/scene.h:1-12",
      sourceSeq: 42,
    });
    const hallucinated = makeFact({
      id: "FACT-HALLUC",
      subject: "/app/orig:.rodata",
      claim: "addr 0xdeadbeef gamma=2.71828 in /app/invented.c",
      sourceSeq: 42,
    });
    const inherited = makeFact({
      id: "FACT-INHERITED",
      subject: "/app/prior",
      claim: "addr 0x999999 val=9.87654",
      sourceSeq: 42,
    });
    const outOfSpan = makeFact({
      id: "FACT-OUT",
      subject: "/app/earlier",
      claim: "addr 0xabcdef val=1.41421",
      sourceSeq: 5,
    });

    const res = lintWorkingFactsProvenance(
      [grounded, hallucinated, inherited, outOfSpan],
      cardsBySeq,
      new Set(["FACT-INHERITED"]),
    );

    expect(res.kept.map((f) => f.id)).toEqual(["FACT-OK", "FACT-INHERITED", "FACT-OUT"]);
    expect(res.dropped).toHaveLength(1);
    expect(res.dropped[0]!.id).toBe("FACT-HALLUC");
    expect(res.dropped[0]!.missingLiterals).toEqual(
      expect.arrayContaining(["0xdeadbeef", "2.71828", "/app/invented.c"]),
    );
  });

  it("accepts objdump bare/zero-padded hex addresses and trailing-zero floats while still dropping hallucinations", () => {
    const disasmCard = makeCard("T03-S01", 60, 62, {
      toolOutputs: [
        {
          seq: 61,
          callId: "c-obj",
          isError: false,
          preview: "00000000000016c4 <sphere_intersect>:",
          fullText: "00000000000016c4 <sphere_intersect>:\n  17e9: jbe 1813 <sphere_intersect+0x14f>\n  f=-1.5",
          tokenCount: 30,
        },
      ],
    });
    const ok = makeFact({
      id: "FACT-OBJ",
      subject: "/app/orig:sphere_intersect",
      claim: "entry at 0x16c4, branch at 0x1813, plane_y=-1.500",
      sourceSeq: 61,
    });
    const bad = makeFact({
      id: "FACT-BAD",
      subject: "/app/orig:sphere_intersect",
      claim: "entry at 0x9999, branch at 0x1813",
      sourceSeq: 61,
    });
    const res = lintWorkingFactsProvenance([ok, bad], new Map([[61, disasmCard]]), new Set());
    expect(res.kept.map((f) => f.id)).toEqual(["FACT-OBJ"]);
    expect(res.dropped.map((d) => d.id)).toEqual(["FACT-BAD"]);
    expect(res.dropped[0]!.missingLiterals).toEqual(["0x9999"]);
  });

  it("normalizes trailing-slash directory paths against bare or child paths without weakening right-boundary checks", () => {
    const dirCard = makeCard("T04-S01", 70, 72, {
      toolCalls: [
        {
          seq: 70,
          callId: "c-dir",
          name: "bash",
          argsPreview: "mkdir -p /app/doomgeneric/doomgeneric/my_headers/sys",
          rawArguments:
            '{"command":"mkdir -p /app/doomgeneric/doomgeneric/my_headers/sys && mkdir -p /app/doomgeneric/doomgeneric/sysinc /app/build && ls /app/foo_bar /app/foo-baz /app/foo.bak"}',
        },
      ],
    });

    const myHeadersOk = makeFact({
      id: "FACT-MY-HEADERS",
      subject: "/app/doomgeneric/doomgeneric/my_headers/",
      claim: "Shim headers live under /app/doomgeneric/doomgeneric/my_headers/",
      location: "/app/doomgeneric/doomgeneric/my_headers/",
      sourceSeq: 70,
    });
    const sysincOk = makeFact({
      id: "FACT-SYSINC",
      subject: "/app/doomgeneric/doomgeneric/sysinc/",
      claim: "Created custom sysinc directory /app/doomgeneric/doomgeneric/sysinc/",
      location: "/app/doomgeneric/doomgeneric/sysinc/",
      sourceSeq: 70,
    });
    const prefixCollisionBad = makeFact({
      id: "FACT-PREFIX-COLLISION",
      subject: "/app/foo/",
      claim: "Directory /app/foo/ holds headers",
      location: "/app/foo/",
      sourceSeq: 70,
    });
    const absentDirBad = makeFact({
      id: "FACT-ABSENT-DIR",
      subject: "/app/invented_dir/",
      claim: "Directory /app/invented_dir/ holds headers",
      location: "/app/invented_dir/",
      sourceSeq: 70,
    });

    const res = lintWorkingFactsProvenance(
      [myHeadersOk, sysincOk, prefixCollisionBad, absentDirBad],
      new Map([[70, dirCard]]),
      new Set(),
    );
    expect(res.kept.map((f) => f.id)).toEqual(["FACT-MY-HEADERS", "FACT-SYSINC"]);
    expect(res.dropped.map((d) => d.id)).toEqual(["FACT-PREFIX-COLLISION", "FACT-ABSENT-DIR"]);
    expect(res.dropped[0]!.missingLiterals).toEqual(["/app/foo/"]);
    expect(res.dropped[1]!.missingLiterals).toEqual(["/app/invented_dir/"]);
  });
});

describe("Graceful value -> pointer demotion & trim order in serializeCheckpoint", () => {
  it("demotes file-backed value Working Facts to pointer at yieldRank 25 before evicting or compressing boilerplate", () => {
    const longTable = "c0=0.125 c1=0.250 c2=0.375 c3=0.500 c4=0.625 c5=0.750 c6=0.875 ".repeat(14);
    const demotedHelper = demoteWorkingFactToPointer(
      makeFact({
        id: "FACT-01",
        subject: "/app/scene.h",
        kind: "value",
        claim: longTable,
        location: "/app/scene.h:1-42",
      }),
    );
    expect(demotedHelper.kind).toBe("pointer");
    expect(demotedHelper.claim.length).toBeLessThanOrEqual(80);
    expect(demotedHelper.location).toBe("/app/scene.h:1-42");

    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [makeEpisode({ id: "ep-1", status: "open", summary: "OPEN_SUMMARY_KEPT" })],
      instincts: [
        makeInstinct({
          id: "INST-01",
          trigger: "compiling /app/scene.c",
          reflex: "keep -lm flag",
          why: "A moderately long explanation that should stay intact if demotion alone fits the cap " + "x".repeat(60),
        }),
      ],
      pinnedConstraints: [],
      workingFacts: [
        makeFact({
          id: "FACT-01",
          subject: "/app/scene.h",
          kind: "value",
          claim: longTable,
          location: "/app/scene.h:1-42",
          activeForEpisodes: ["ep-1"],
        }),
      ],
    };

    const full = serializeCheckpoint(manifest, 6_000, { workingFacts: true });
    // Pick a cap tighter than full inline value, but loose enough for the demoted pointer + full boilerplate.
    const cap = full.tokenCount - 80;
    let trimStats = { demotedToPointer: 0, trimmed: 0 };
    const pressured = serializeCheckpoint(manifest, cap, {
      workingFacts: true,
      onWorkingFactsTrim: (s) => {
        trimStats = s;
      },
    });

    expect(pressured.tokenCount).toBeLessThanOrEqual(cap);
    expect(trimStats.demotedToPointer).toBe(1);
    expect(trimStats.trimmed).toBe(0);
    expect(pressured.manifest.workingFacts).toHaveLength(1);
    expect(pressured.manifest.workingFacts![0]!.kind).toBe("pointer");
    expect(pressured.renderedText).toContain("[pointer/verified; seq 42]");
    expect(pressured.renderedText).toContain("-> /app/scene.h:1-42");
  });

  it("compresses instinct boilerplate (30) BEFORE evicting sole-carrier ephemeral Working Facts (35)", () => {
    const longBoilerWhy = "verbose rationale detail ".repeat(20);
    const longPremise = "verbose premise detail ".repeat(10);
    const longRecheck = "verbose recheck detail ".repeat(10);
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [makeEpisode({ id: "ep-1", status: "open", summary: "Implementing ray tracer." })],
      instincts: Array.from({ length: 6 }, (_, i) =>
        makeInstinct({
          id: `INST-0${i + 1}`,
          trigger: `step ${i + 1} in /app/src/mod${i}.c`,
          reflex: `preserve invariant ${i + 1}`,
          why: longBoilerWhy,
          appliesWhile: longPremise,
          recheckWhen: longRecheck,
        }),
      ),
      pinnedConstraints: [],
      workingFacts: [
        makeFact({
          id: "FACT-EPHEM",
          subject: "/app/orig:.rodata",
          kind: "value",
          claim: "sole_carrier_secret=0x7f3a9c11",
          activeForEpisodes: ["ep-1"],
          reDerivationTier: "high",
        }),
      ],
    };

    const full = serializeCheckpoint(manifest, 6_000, { workingFacts: true });
    // Cap slightly below full so boilerplate-compress (30) frees enough tokens to fit.
    const cap = full.tokenCount - 80;
    let trimStats = { demotedToPointer: 0, trimmed: 0 };
    const pressured = serializeCheckpoint(manifest, cap, {
      workingFacts: true,
      onWorkingFactsTrim: (s) => {
        trimStats = s;
      },
    });

    expect(pressured.tokenCount).toBeLessThanOrEqual(cap);
    expect(trimStats.trimmed).toBe(0);
    expect(pressured.renderedText).toContain("0x7f3a9c11");
    // Verify boilerplate actually compressed before touching FACT-EPHEM.
    expect(pressured.manifest.instincts[0]!.why.length).toBeLessThanOrEqual(110);
  });

  it("evicts lowest-salience Working Facts at yieldRank 35 and protects open episodes, pins, and instinct cores", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        makeEpisode({ id: "ep-open", status: "open", summary: "OPEN_EPISODE_MUST_STAY" }),
        makeEpisode({ id: "ep-closed", status: "closed", summary: "Closed work." }),
      ],
      instincts: [
        makeInstinct({
          id: "INST-01",
          trigger: "editing /app/core.c",
          reflex: "INSTINCT_CORE_MUST_STAY",
        }),
      ],
      pinnedConstraints: [
        makePin({ id: "PIN-01", seq: 3, probability: 0.95, text: "VERBATIM_PIN_MUST_STAY", scope: "global" }),
      ],
      workingFacts: [
        makeFact({
          id: "FACT-KEEP",
          subject: "/app/core.c:.rodata",
          claim: "high_val=0x112233",
          activeForEpisodes: ["ep-open"],
          reDerivationTier: "high",
        }),
        makeFact({
          id: "FACT-DROP",
          subject: "/app/stale.c",
          claim: "stale_bulk_" + "0x998877 ".repeat(40),
          producedByEpisode: "ep-closed",
          activeForEpisodes: ["ep-closed"],
          reDerivationTier: "low",
        }),
      ],
    };

    // Enforce maxWorkingFactsTokens cap even when total checkpoint is under 6000.
    const cappedSection = serializeCheckpoint(manifest, 6_000, {
      workingFacts: true,
      maxWorkingFactsTokens: 45,
    });
    expect(cappedSection.manifest.workingFacts?.map((f) => f.id)).toEqual(["FACT-KEEP"]);

    // Under tight overall checkpoint cap, all Working Facts yield before open episodes/pins/cores.
    const tightCap =
      estimateTextTokens("OPEN_EPISODE_MUST_STAY INSTINCT_CORE_MUST_STAY VERBATIM_PIN_MUST_STAY") +
      160;
    const squeezed = serializeCheckpoint(manifest, tightCap, { workingFacts: true });
    expect(squeezed.tokenCount).toBeLessThanOrEqual(tightCap);
    expect(squeezed.renderedText).toContain("OPEN_EPISODE_MUST_STAY");
    expect(squeezed.renderedText).toContain("INSTINCT_CORE_MUST_STAY");
    expect(squeezed.renderedText).toContain("VERBATIM_PIN_MUST_STAY");
  });
});

describe("P1-2 extraNotes bug fixes", () => {
  it("sanitizes ':' in note.topic so round-trip never mis-splits topic: content", () => {
    expect(sanitizeNoteTopic("/app/orig:.rodata")).toBe("/app/orig-.rodata");
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [makeEpisode({ id: "ep-1", status: "open" })],
      instincts: [],
      pinnedConstraints: [],
      extraNotes: [
        {
          id: "NOTE-01",
          topic: "/app/orig:.rodata",
          content: "sphere_center=(0,-0.5,-5) addr: 0x401000",
          anchorSeq: 21,
          lastConfirmedTurn: 3,
        },
      ],
    };
    const out = serializeCheckpoint(manifest, 6_000, { extraNotes: true });
    expect(out.renderedText).toContain("- NOTE-01 [seq 21] /app/orig-.rodata: sphere_center=(0,-0.5,-5) addr: 0x401000");
    const parsed = parseCheckpoint(out.renderedText, { manifest: out.manifestArtifact });
    expect(parsed.manifest.extraNotes).toEqual([
      {
        id: "NOTE-01",
        topic: "/app/orig-.rodata",
        content: "sphere_center=(0,-0.5,-5) addr: 0x401000",
        anchorSeq: 21,
        lastConfirmedTurn: 3,
      },
    ]);
  });

  it("avoids destructive sibling overwrite, preserves distinct literals, refreshes confirmed turns, and never evicts largest-first", () => {
    const prior: ExtraNoteRecord[] = [
      {
        id: "NOTE-01",
        topic: "sphere material colors table",
        content: "colors at 0x401000 diffuse=0.85",
        anchorSeq: 10,
        lastConfirmedTurn: 2,
      },
      {
        id: "NOTE-02",
        topic: "rodata constants",
        content: "sphere_center=0.125 at 0x401000",
        anchorSeq: 12,
        lastConfirmedTurn: 2,
      },
    ];
    const merged = mergeExtraNotes(
      prior,
      [
        {
          id: "NOTE-00",
          topic: "sphere material positions table",
          content: "positions at 0x402000 y=-0.50",
          anchorSeq: 14,
          lastConfirmedTurn: 5,
        },
        {
          id: "NOTE-00",
          topic: "rodata constants",
          content: "light_dir=0.875 at 0x401040",
          anchorSeq: 15,
          lastConfirmedTurn: 5,
        },
      ],
      10_000,
      5,
      { confirmedIds: new Set(["NOTE-01"]) },
    );

    // Sibling tables stay separate (moderate topicSim ~0.60 < 0.85).
    expect(merged).toHaveLength(3);
    // Confirmed carried-forward NOTE-01 refreshed lastConfirmedTurn to 5.
    expect(merged.find((n) => n.id === "NOTE-01")!.lastConfirmedTurn).toBe(5);
    // Same-topic distinct literals concatenated rather than overwriting 0x401000.
    const rodata = merged.find((n) => n.id === "NOTE-02")!;
    expect(rodata.content).toContain("0x401000");
    expect(rodata.content).toContain("0x401040");
    expect(rodata.lastConfirmedTurn).toBe(5);

    // Same-turn eviction drops low-salience tiny note BEFORE rich anchored constant table (NOT largest-first!).
    const richTable: ExtraNoteRecord = {
      id: "NOTE-RICH",
      topic: "decoded table",
      content: "0x401000 1.25 0.50 0.75 0.125 0.875 0.375",
      anchorSeq: 22,
      lastConfirmedTurn: 5,
    };
    const tinyNote: ExtraNoteRecord = {
      id: "NOTE-TINY",
      topic: "misc reminder",
      content: "check later",
      lastConfirmedTurn: 5,
    };
    const capped = mergeExtraNotes([richTable, tinyNote], [], 24, 5);
    expect(capped.map((n) => n.id)).toEqual(["NOTE-RICH"]);
  });

  it("trims extraNotes AFTER boilerplate-compress so verbose instinct boilerplate yields first", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [makeEpisode({ id: "ep-1", status: "open", summary: "Working on renderer." })],
      instincts: Array.from({ length: 6 }, (_, i) =>
        makeInstinct({
          id: `INST-0${i + 1}`,
          trigger: `step ${i + 1} in /app/src/m${i}.c`,
          reflex: `keep rule ${i + 1}`,
          why: "verbose boilerplate explanation ".repeat(18),
          appliesWhile: "verbose premise ".repeat(10),
          recheckWhen: "verbose recheck ".repeat(10),
        }),
      ),
      pinnedConstraints: [],
      extraNotes: [
        {
          id: "NOTE-01",
          topic: "decoded constants",
          content: "0x401000 gamma=1.25",
          anchorSeq: 20,
          lastConfirmedTurn: 5,
        },
      ],
    };
    const full = serializeCheckpoint(manifest, 6_000, { extraNotes: true });
    const cap = full.tokenCount - 80;
    const pressured = serializeCheckpoint(manifest, cap, { extraNotes: true });
    expect(pressured.tokenCount).toBeLessThanOrEqual(cap);
    expect(pressured.renderedText).toContain("0x401000 gamma=1.25");
    expect(pressured.manifest.instincts[0]!.why.length).toBeLessThanOrEqual(110);
  });
});

describe("r11 Fix 2A, Fix 2C, and trim-gate interaction", () => {
  it("resolveEffectiveMaxInstincts scales fact-heavy to 0.6x with floor 8 and leaves balanced/rule-heavy unchanged (Fix 2A)", () => {
    expect(INSTINCT_BUDGET_PROFILE_RATIOS).toEqual({
      "fact-heavy": 0.6,
      balanced: 1.0,
      "rule-heavy": 1.0,
    });
    expect(MIN_STEERED_MAX_INSTINCTS).toBe(8);
    expect(resolveEffectiveMaxInstincts(25, "fact-heavy")).toBe(15);
    expect(resolveEffectiveMaxInstincts(25, "balanced")).toBe(25);
    expect(resolveEffectiveMaxInstincts(25, "rule-heavy")).toBe(25);
    expect(resolveEffectiveMaxInstincts(25, undefined)).toBe(25);
    // Floor at 8 for small bases, never exceeding configured base (minimum 1)
    expect(resolveEffectiveMaxInstincts(10, "fact-heavy")).toBe(8);
    expect(resolveEffectiveMaxInstincts(5, "fact-heavy")).toBe(5);
    expect(resolveEffectiveMaxInstincts(0, "fact-heavy")).toBe(1);
  });

  it("serializeCheckpoint hard-clamp preserves instinctRankingContext so open/pinned instincts outrank closed ones (Fix 2C)", () => {
    // 14 instincts total:
    // - 6 anchored strictly inside closed seq range [50, 60] with higher lastConfirmedTurn (4)
    // - 8 anchored strictly inside open+pinned seq range [1, 10] with lower lastConfirmedTurn (2)
    // Without instinctRankingContext, closed instincts win on recency.
    // With instinctRankingContext forwarded into hard-clamp, open+pinned (+9) vs closed (-4)
    // flips retention so every open+pinned instinct survives ahead of closed-only instincts.
    const closedInstincts = Array.from({ length: 6 }, (_, i) =>
      makeInstinct({
        id: `INST-CLOSED-${i + 1}`,
        scope: "session",
        trigger: `closed legacy step ${i + 1} in /app/old_${i}.c`,
        reflex: `legacy closed rule ${i + 1} with long description ${"detail ".repeat(12)}`,
        why: `closed rationale ${i + 1}`,
        anchorSeq: 50 + i,
        lastConfirmedTurn: 4,
      }),
    );
    const activeInstincts = Array.from({ length: 8 }, (_, i) =>
      makeInstinct({
        id: `INST-OPEN-${i + 1}`,
        scope: "session",
        trigger: `active pinned step ${i + 1} in /app/cur_${i}.c`,
        reflex: `active open rule ${i + 1} with long description ${"detail ".repeat(12)}`,
        why: `open rationale ${i + 1}`,
        anchorSeq: 1 + i,
        lastConfirmedTurn: 2,
      }),
    );
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        makeEpisode({ id: "EP-OPEN", status: "open", seqRanges: [{ start: 1, end: 10 }] }),
        makeEpisode({ id: "EP-CLOSED", status: "closed", seqRanges: [{ start: 50, end: 60 }] }),
      ],
      instincts: [...closedInstincts, ...activeInstincts],
      pinnedConstraints: [],
    };
    const full = serializeCheckpoint(manifest, 6_000, { workingFacts: true });
    // Choose a cap tight enough to force hard-clamp instinct eviction down to ~8-10 instincts
    const cap = Math.floor(full.tokenCount * 0.62);
    const withoutContext = serializeCheckpoint(manifest, cap, { workingFacts: true });
    const withContext = serializeCheckpoint(manifest, cap, {
      workingFacts: true,
      instinctRankingContext: {
        pinnedSeqRanges: [{ start: 1, end: 10 }],
        openSeqRanges: [{ start: 1, end: 10 }],
        closedSeqRanges: [{ start: 50, end: 60 }],
      },
    });
    expect(withContext.tokenCount).toBeLessThanOrEqual(cap);
    expect(withContext.manifest.instincts.length).toBeLessThan(manifest.instincts.length);
    const keptWith = new Set(withContext.manifest.instincts.map((i) => i.id));
    const keptWithout = new Set(withoutContext.manifest.instincts.map((i) => i.id));
    // With ranking context, every open+pinned instinct survives ahead of closed-only instincts
    for (const inst of activeInstincts) {
      expect(keptWith.has(inst.id)).toBe(true);
    }
    const keptClosedWith = closedInstincts.filter((i) => keptWith.has(i.id)).length;
    const keptClosedWithout = closedInstincts.filter((i) => keptWithout.has(i.id)).length;
    expect(keptClosedWith).toBeLessThan(keptClosedWithout);
  });

  it("does not evict under-cap Working Facts at yieldRank 35 for non-fact checkpoint bloat, but falls back in hard-clamp before instinct core tightening", () => {
    // Working facts are non-pointerable hex facts staying WELL UNDER maxWorkingFactsTokens (1200).
    // Meanwhile open narrative + verbose instinct boilerplate pushes total tokens over cap.
    const nonPointerFacts: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-01",
        subject: "/app/orig:.rodata",
        kind: "value",
        claim: "0x16c4 jump table stride=8",
        location: "0x16c4",
        reDerivationTier: "high",
        activeForEpisodes: ["EP-1"],
      }),
      makeFact({
        id: "FACT-02",
        subject: "/app/orig:.text",
        kind: "value",
        claim: "0x4012a0 checksum poly=0xedb88320",
        location: "0x4012a0",
        reDerivationTier: "high",
        activeForEpisodes: ["EP-1"],
      }),
    ];
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        makeEpisode({
          id: "EP-1",
          status: "open",
          summary: [
            "Open work on /app/orig binary.",
            ...Array.from({ length: 14 }, (_, i) => `- Substep ${i + 1}: verified intermediate buffer state ${"padding ".repeat(8)}`),
          ].join("\n"),
        }),
      ],
      instincts: Array.from({ length: 10 }, (_, i) =>
        makeInstinct({
          id: `INST-${i + 1}`,
          trigger: `step ${i + 1} in /app/m${i}.c`,
          reflex: `apply verified invariant ${i + 1}`,
          why: "verbose instinct rationale boilerplate ".repeat(14),
          appliesWhile: "verbose applies while clause ".repeat(8),
          recheckWhen: "verbose recheck trigger ".repeat(8),
        }),
      ),
      pinnedConstraints: [],
      workingFacts: nonPointerFacts,
    };

    const full = serializeCheckpoint(manifest, 6_000, {
      workingFacts: true,
      maxWorkingFactsTokens: 1_200,
    });
    // Moderate pressure: over total cap by ~300 tokens, easily resolved by tightening open narrative
    // and instinct boilerplate. Under-cap Working Facts MUST NOT be evicted at yieldRank 35.
    const moderateCap = full.tokenCount - 300;
    const moderate = serializeCheckpoint(manifest, moderateCap, {
      workingFacts: true,
      maxWorkingFactsTokens: 1_200,
    });
    expect(moderate.tokenCount).toBeLessThanOrEqual(moderateCap);
    expect(moderate.manifest.workingFacts?.map((f) => f.id)).toEqual(["FACT-01", "FACT-02"]);

    // Extreme pressure: even after open-narrative tighten, boilerplate elimination, and instinct
    // trim down to 8, total still exceeds cap — hard-clamp MUST fall back to evicting Working
    // Facts BEFORE tightening instinct cores so tokenCount <= cap still holds.
    const extremeManifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [makeEpisode({ id: "EP-1", status: "open", summary: "Open work on /app/orig." })],
      instincts: Array.from({ length: 8 }, (_, i) =>
        makeInstinct({
          id: `INST-${i + 1}`,
          trigger: `unique trigger ${i + 1} on /app/mod${i}.c`,
          reflex: `unique mandatory reflex rule ${i + 1} preserve exact framing`,
          why: "",
        }),
      ),
      pinnedConstraints: [],
      workingFacts: Array.from({ length: 12 }, (_, i) =>
        makeFact({
          id: `FACT-${String(i + 1).padStart(2, "0")}`,
          subject: `/app/orig:sym_${i + 1}`,
          kind: "value",
          claim: `0x${(0x1000 + i * 0x10).toString(16)} decoded constant table entry ${i + 1} with payload`,
          location: `0x${(0x1000 + i * 0x10).toString(16)}`,
          reDerivationTier: "high",
          activeForEpisodes: ["EP-1"],
        }),
      ),
    };
    const extremeFull = serializeCheckpoint(extremeManifest, 6_000, {
      workingFacts: true,
      maxWorkingFactsTokens: 2_000,
    });
    // Trim ~120 tokens below full (all 12 facts are well under maxWorkingFactsTokens=2000, and
    // there are only 8 instincts so instinct count cannot shrink further above 8).
    const extremeCap = extremeFull.tokenCount - 120;
    const extreme = serializeCheckpoint(extremeManifest, extremeCap, {
      workingFacts: true,
      maxWorkingFactsTokens: 2_000,
    });
    expect(extreme.tokenCount).toBeLessThanOrEqual(extremeCap);
    // Hard-clamp evicted Working Facts while keeping all 8 instinct cores intact
    expect((extreme.manifest.workingFacts ?? []).length).toBeLessThan(12);
    expect(extreme.manifest.instincts.length).toBe(8);
    expect(extreme.manifest.instincts[0]!.reflex).toBe(
      "unique mandatory reflex rule 1 preserve exact framing",
    );
  });
});
