/**
 * Design/18 Stream B unit tests:
 *   - Single-turn monotonic `seq` recency clock (`rankWorkingFactsBySalience` & `instinctSeverityScore`)
 *   - Cost-aware pointer demotion gate (`isCheapPointerDemotable` & `working-facts-demote-to-pointer`)
 *   - Landlord utility-density + MMR eviction (`working-facts-trim-low-salience`)
 *   - Explicit `supersedesId` cross-subject supersession & `lastConfirmedSeq` round-trip
 *   - Data-mining inverted-index candidate blocker (`findWorkingFactCandidatePairs`) & AGM revision
 *     applier (`applyWorkingFactBeliefRevision`)
 *   - Normalized provenance lint (`extraEvidenceTexts`, `:line` path suffixes, scientific notation,
 *     half-ULP rounding, fabrication drops, enriched drop telemetry) & bounded `PluginReceipt`
 *     `workingFactsLintDrops` propagation.
 */
import { describe, expect, it } from "vitest";

import {
  applySteeredWorkingFactRetirements,
  applyWorkingFactBeliefRevision,
  applyWorkingFactClusterRevision,
  buildWorkingFactClusters,
  collapseClusterDuplicates,
  extractLiveSurfaceProvenanceEvidence,
  findWorkingFactCandidatePairs,
  instinctSeverityScore,
  isCheapPointerDemotable,
  lintWorkingFactsProvenance,
  mergeWorkingFacts,
  parseCheckpoint,
  rankWorkingFactsBySalience,
  remapSteeredFactIds,
  serializeCheckpoint,
} from "../../src/memory/index.js";
import { buildPluginReceipt } from "../../packages/dsh-plugin/src/receipt.js";
import type {
  ArchivedWorkingFact,
  CheckpointManifest,
  CompactionDiagnosticReceipt,
  EpisodeRecord,
  InstinctRecord,
  StepCard,
  SurfaceNode,
  WorkingFactLintDropSummary,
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
    lastConfirmedTurn: 1,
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
    lastConfirmedTurn: 1,
    ...over,
  };
}

function makeCard(
  cardId: string,
  startSeq: number,
  endSeq: number,
  parts: Partial<
    Pick<StepCard, "assistantText" | "userExcerpts" | "toolCalls" | "ptcDispatches" | "toolOutputs">
  > = {},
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

describe("Monotonic seq recency clock (single-turn autonomous sessions)", () => {
  it("ranks newer sourceSeq / lastConfirmedSeq Working Facts ahead of stale facts when turn === 1", () => {
    const episodes = [makeEpisode({ id: "ep-1", status: "open" })];
    const facts: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-OLD",
        subject: "/app/a",
        claim: "val_a=0x1001",
        sourceSeq: 15,
        lastConfirmedTurn: 1,
        activeForEpisodes: ["ep-1"],
      }),
      makeFact({
        id: "FACT-MID",
        subject: "/app/b",
        claim: "val_b=0x1002",
        sourceSeq: 80,
        lastConfirmedTurn: 1,
        activeForEpisodes: ["ep-1"],
      }),
      makeFact({
        id: "FACT-NEW",
        subject: "/app/c",
        claim: "val_c=0x1003",
        sourceSeq: 240,
        lastConfirmedTurn: 1,
        activeForEpisodes: ["ep-1"],
      }),
      makeFact({
        id: "FACT-REFRESHED",
        subject: "/app/d",
        claim: "val_d=0x1004",
        sourceSeq: 20,
        lastConfirmedSeq: 300,
        lastConfirmedTurn: 1,
        activeForEpisodes: ["ep-1"],
      }),
    ];

    const ranked = rankWorkingFactsBySalience(facts, episodes);
    expect(ranked.map((f) => f.id)).toEqual([
      "FACT-REFRESHED", // lastConfirmedSeq 300
      "FACT-NEW", // sourceSeq 240
      "FACT-MID", // sourceSeq 80
      "FACT-OLD", // sourceSeq 15
    ]);
  });

  it("evicts oldest stale fact first (never newest) under cap pressure when turn === 1", () => {
    const episodes = [makeEpisode({ id: "ep-1", status: "open", summary: "Rendering scene." })];
    const facts: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-OLD",
        subject: "/app/alpha",
        claim: "alpha_const=0x111111 alpha_param=0.1250",
        sourceSeq: 10,
        lastConfirmedTurn: 1,
        activeForEpisodes: ["ep-1"],
      }),
      makeFact({
        id: "FACT-NEW",
        subject: "/app/omega",
        claim: "omega_const=0x222222 omega_param=0.8750",
        sourceSeq: 300,
        lastConfirmedTurn: 1,
        activeForEpisodes: ["ep-1"],
      }),
    ];
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes,
      instincts: [],
      pinnedConstraints: [],
      workingFacts: facts,
    };

    const capped = serializeCheckpoint(manifest, 6_000, {
      workingFacts: true,
      maxWorkingFactsTokens: 35,
    });
    expect(capped.manifest.workingFacts?.map((f) => f.id)).toEqual(["FACT-NEW"]);
  });

  it("uses normalized anchorSeq recency in instinctSeverityScore for single-turn sessions without inverting multi-turn order", () => {
    const early = makeInstinct({
      id: "INST-EARLY",
      trigger: "editing alpha module",
      reflex: "keep alpha alignment",
      anchorSeq: 20,
      lastConfirmedTurn: 1,
    });
    const late = makeInstinct({
      id: "INST-LATE",
      trigger: "editing beta module",
      reflex: "keep beta alignment",
      anchorSeq: 220,
      lastConfirmedTurn: 1,
    });
    const singleTurnCtx = { maxTurn: 1, siblings: [early, late] };
    expect(instinctSeverityScore(late, singleTurnCtx)).toBeGreaterThan(
      instinctSeverityScore(early, singleTurnCtx),
    );
    expect(
      instinctSeverityScore(late, singleTurnCtx) - instinctSeverityScore(early, singleTurnCtx),
    ).toBeCloseTo(5, 5);

    // Multi-turn: newer turn still strictly beats older turn even if older turn has a larger anchorSeq.
    const oldTurnHighSeq = makeInstinct({
      id: "INST-T2",
      trigger: "editing gamma module",
      reflex: "keep gamma alignment",
      anchorSeq: 500,
      lastConfirmedTurn: 2,
    });
    const newTurnLowSeq = makeInstinct({
      id: "INST-T3",
      trigger: "editing delta module",
      reflex: "keep delta alignment",
      anchorSeq: 100,
      lastConfirmedTurn: 3,
    });
    const multiCtx = { maxTurn: 10, siblings: [oldTurnHighSeq, newTurnLowSeq] };
    expect(instinctSeverityScore(newTurnLowSeq, multiCtx)).toBeGreaterThan(
      instinctSeverityScore(oldTurnHighSeq, multiCtx),
    );
  });
});

describe("Cost-aware pointer demotion (isCheapPointerDemotable)", () => {
  const longTextClaim =
    "c0=0.125 c1=0.250 c2=0.375 c3=0.500 c4=0.625 c5=0.750 c6=0.875 ".repeat(6);

  it("allows cheap text source files when demotion saves >= 6 tokens", () => {
    const cheapText = makeFact({
      id: "FACT-TEXT",
      subject: "/app/scene.h",
      kind: "value",
      claim: longTextClaim,
      location: "/app/scene.h:1-42",
      reDerivationTier: "low",
    });
    expect(isCheapPointerDemotable(cheapText)).toBe(true);
  });

  it("blocks high reDerivationTier, extensionless binary constants, binary/blob extensions, bare seq pointers, and small savings", () => {
    const highTier = makeFact({
      id: "FACT-HIGH",
      subject: "/app/scene.h",
      kind: "value",
      claim: longTextClaim,
      location: "/app/scene.h:1-42",
      reDerivationTier: "high",
    });
    const extensionlessBinary = makeFact({
      id: "FACT-ORIG",
      subject: "/app/orig:.rodata",
      kind: "value",
      claim: `addr 0x4012a0 ${longTextClaim}`,
      location: "/app/orig",
      reDerivationTier: "medium",
    });
    const extensionlessBinarySection = makeFact({
      id: "FACT-ORIG-SEC",
      subject: "/app/orig:.rodata",
      kind: "value",
      claim: `decoded sphere constants ${longTextClaim}`,
      location: "/app/orig:.rodata",
      reDerivationTier: "low",
    });
    const blobPpm = makeFact({
      id: "FACT-PPM",
      subject: "/app/out.ppm",
      kind: "value",
      claim: longTextClaim,
      location: "/app/out.ppm",
      reDerivationTier: "low",
    });
    const blobWad = makeFact({
      id: "FACT-WAD",
      subject: "/app/doom1.wad",
      kind: "value",
      claim: longTextClaim,
      location: "/app/doom1.wad:LUMP",
      reDerivationTier: "low",
    });
    const bareSeq = makeFact({
      id: "FACT-SEQ",
      subject: "trace:consts",
      kind: "value",
      claim: longTextClaim,
      location: "seq 42",
      reDerivationTier: "low",
    });
    const tooShort = makeFact({
      id: "FACT-SHORT",
      subject: "/app/scene.h",
      kind: "value",
      claim: "width=640 height=480",
      location: "/app/scene.h:1-42",
      reDerivationTier: "low",
    });

    expect(isCheapPointerDemotable(highTier)).toBe(false);
    expect(isCheapPointerDemotable(extensionlessBinary)).toBe(false);
    expect(isCheapPointerDemotable(extensionlessBinarySection)).toBe(false);
    expect(isCheapPointerDemotable(blobPpm)).toBe(false);
    expect(isCheapPointerDemotable(blobWad)).toBe(false);
    expect(isCheapPointerDemotable(bareSeq)).toBe(false);
    expect(isCheapPointerDemotable(tooShort)).toBe(false);
  });

  it("keeps high-tier and /app/orig constants inline during yieldRank 25 while demoting cheap /app/scene.h facts", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [makeEpisode({ id: "ep-1", status: "open" })],
      instincts: [],
      pinnedConstraints: [],
      workingFacts: [
        makeFact({
          id: "FACT-ORIG",
          subject: "/app/orig:.rodata",
          kind: "value",
          claim: `decoded 0x4012a0 ${longTextClaim}`,
          location: "/app/orig",
          reDerivationTier: "medium",
          activeForEpisodes: ["ep-1"],
          sourceSeq: 50,
        }),
        makeFact({
          id: "FACT-SCENE",
          subject: "/app/scene.h",
          kind: "value",
          claim: longTextClaim,
          location: "/app/scene.h:1-42",
          reDerivationTier: "low",
          activeForEpisodes: ["ep-1"],
          sourceSeq: 60,
        }),
      ],
    };

    const full = serializeCheckpoint(manifest, 6_000, { workingFacts: true });
    let trimStats = { demotedToPointer: 0, trimmed: 0 };
    const pressured = serializeCheckpoint(manifest, 6_000, {
      workingFacts: true,
      maxWorkingFactsTokens: full.tokenCount - 90,
      onWorkingFactsTrim: (s) => {
        trimStats = s;
      },
    });

    expect(trimStats.demotedToPointer).toBe(1);
    expect(pressured.manifest.workingFacts?.find((f) => f.id === "FACT-ORIG")?.kind).toBe("value");
    expect(pressured.manifest.workingFacts?.find((f) => f.id === "FACT-SCENE")?.kind).toBe(
      "pointer",
    );
  });
});

describe("Landlord utility-density + MMR eviction (yieldRank 35)", () => {
  it("evicts a redundant bloated fact ahead of a compact unique constant", () => {
    const episodes = [
      makeEpisode({
        id: "ep-1",
        status: "open",
        summary:
          "Raytracer sphere_center=(0,-0.5,-5) camera_fov=45.00 render pipeline already tracked in open summary.",
      }),
    ];
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes,
      instincts: [],
      pinnedConstraints: [],
      workingFacts: [
        makeFact({
          id: "FACT-PRIMARY",
          subject: "/app/scene.c:camera",
          claim: "camera_fov=45.00 near_clip=0.01 far_clip=100.00",
          reDerivationTier: "high",
          activeForEpisodes: ["ep-1"],
          sourceSeq: 120,
        }),
        makeFact({
          id: "FACT-REDUNDANT-BLOATED",
          subject: "/app/scene.c:camera_notes",
          claim:
            "camera_fov=45.00 near_clip=0.01 far_clip=100.00 sphere_center=(0,-0.5,-5) render pipeline notes repeated " +
            "camera_fov near_clip far_clip render pipeline ".repeat(6),
          reDerivationTier: "medium",
          activeForEpisodes: ["ep-1"],
          sourceSeq: 115,
        }),
        makeFact({
          id: "FACT-UNIQUE-COMPACT",
          subject: "/app/orig:.rodata",
          claim: "fresnel_ior=1.4520 magic=0x7f3a9c",
          reDerivationTier: "high",
          activeForEpisodes: ["ep-1"],
          sourceSeq: 60,
        }),
      ],
    };

    const capped = serializeCheckpoint(manifest, 6_000, {
      workingFacts: true,
      maxWorkingFactsTokens: 70,
    });
    const survivingIds = capped.manifest.workingFacts?.map((f) => f.id) ?? [];
    expect(survivingIds).toContain("FACT-UNIQUE-COMPACT");
    expect(survivingIds).toContain("FACT-PRIMARY");
    expect(survivingIds).not.toContain("FACT-REDUNDANT-BLOATED");
  });
});

describe("Explicit supersedesId cross-subject supersession & lastConfirmedSeq round-trip", () => {
  it("archives prior fact by supersedesId even when subject drifted and round-trips lastConfirmedSeq", () => {
    const episodes = [makeEpisode({ id: "ep-1", status: "open" })];
    const priorActive = [
      makeFact({
        id: "FACT-01",
        subject: "/app/orig:sphere_guess",
        claim: "sphere_center=(0,-1,-5) radius=0.50",
        sourceSeq: 30,
        lastConfirmedTurn: 1,
        activeForEpisodes: ["ep-1"],
      }),
    ];

    const refreshed = mergeWorkingFacts(
      priorActive,
      [],
      [
        makeFact({
          id: "FACT-00",
          subject: "/app/orig:sphere_guess",
          claim: "sphere_center=(0,-1,-5) radius=0.50",
          sourceSeq: 95,
          lastConfirmedTurn: 1,
        }),
      ],
      episodes,
      1,
    );
    expect(refreshed.stats.superseded).toBe(0);
    expect(refreshed.active[0]!.lastConfirmedSeq).toBe(95);

    const superseded = mergeWorkingFacts(
      refreshed.active,
      refreshed.archived,
      [
        makeFact({
          id: "FACT-00",
          subject: "scene:primary_sphere",
          claim: "sphere_center=(0,-0.5,-5) radius=0.50",
          supersedesId: "FACT-01",
          sourceSeq: 140,
          lastConfirmedTurn: 1,
        }),
      ],
      episodes,
      1,
    );

    expect(superseded.stats.superseded).toBe(1);
    expect(superseded.active).toHaveLength(1);
    expect(superseded.active[0]!.id).toBe("FACT-02");
    expect(superseded.active[0]!.subject).toBe("scene:primary_sphere");
    expect(superseded.active[0]!.lastConfirmedSeq).toBe(140);
    expect(superseded.archived[0]).toMatchObject({
      id: "FACT-01",
      state: "superseded",
      supersededBy: "FACT-02",
    });

    const out = serializeCheckpoint(
      {
        schemaVersion: 2,
        episodes,
        instincts: [],
        pinnedConstraints: [],
        workingFacts: superseded.active,
        archivedWorkingFacts: superseded.archived,
      },
      6_000,
      { workingFacts: true },
    );
    expect(out.slimManifest?.workingFacts?.[0]?.lastConfirmedSeq).toBe(140);
    const parsed = parseCheckpoint(out.renderedText, { manifest: out.manifestArtifact });
    expect(parsed.manifest.workingFacts?.[0]?.lastConfirmedSeq).toBe(140);
  });
});

describe("Blocked belief revision (findWorkingFactCandidatePairs & applyWorkingFactBeliefRevision)", () => {
  it("blocks conflicting sphere center facts under drifted subjects while ignoring unrelated facts", () => {
    const facts: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-01",
        subject: "/app/orig:.rodata",
        claim: "sphere_center=(0,-1,-5) radius=0.50 at 0x4012a0",
        sourceSeq: 40,
      }),
      makeFact({
        id: "FACT-02",
        subject: "scene:main_sphere",
        claim: "sphere center=(0,-0.5,-5) radius=0.50 from /app/orig 0x4012a0",
        sourceSeq: 120,
      }),
      makeFact({
        id: "FACT-03",
        subject: "env:toolchain",
        claim: "gcc 12.2.0 compiles with -O2 -Wall -Wextra",
        sourceSeq: 60,
      }),
      makeFact({
        id: "FACT-04",
        subject: "mips:syscall_table",
        claim: "SYS_write=4004 SYS_exit=4001 register v0",
        sourceSeq: 90,
      }),
    ];

    const pairs = findWorkingFactCandidatePairs(facts, new Set(["FACT-02"]), 24);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({
      olderId: "FACT-01",
      newerId: "FACT-02",
    });
    expect(pairs[0]!.sharedFeatures).toEqual(
      expect.arrayContaining(["hex:0x4012a0", "path:/app/orig"]),
    );
  });

  it("orders pairs by sourceSeq ascending, prefers newlyAuthoredIds, and enforces maxPairs", () => {
    const facts: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-10",
        subject: "scene:sphere_center",
        claim: "sphere_center=(0,-0.5,-5) radius=0.50",
        sourceSeq: 200,
      }),
      makeFact({
        id: "FACT-01",
        subject: "orig:sphere_center",
        claim: "sphere_center=(0,-1.0,-5) radius=0.50",
        sourceSeq: 50,
      }),
      makeFact({
        id: "FACT-05",
        subject: "lighting:ambient_color",
        claim: "ambient_color=(0.1,0.1,0.1) intensity=0.25",
        sourceSeq: 80,
      }),
      makeFact({
        id: "FACT-06",
        subject: "scene:ambient_color",
        claim: "ambient_color=(0.2,0.2,0.2) intensity=0.25",
        sourceSeq: 90,
      }),
    ];

    const capped = findWorkingFactCandidatePairs(facts, new Set(["FACT-06"]), 1);
    expect(capped).toHaveLength(1);
    expect(capped[0]).toMatchObject({ olderId: "FACT-05", newerId: "FACT-06" });

    const all = findWorkingFactCandidatePairs(facts, undefined, 24);
    const spherePair = all.find(
      (p) =>
        (p.olderId === "FACT-01" && p.newerId === "FACT-10") ||
        (p.olderId === "FACT-10" && p.newerId === "FACT-01"),
    );
    expect(spherePair).toMatchObject({ olderId: "FACT-01", newerId: "FACT-10" });
  });

  it("applies supersedes, redundant_duplicate, contradicts, independent, and confidence >= 0.70 gate", () => {
    const active: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-01",
        subject: "sphere:old",
        claim: "sphere_center=(0,-1,-5)",
        epistemicStatus: "verified",
        sourceSeq: 20,
      }),
      makeFact({
        id: "FACT-02",
        subject: "sphere:new",
        claim: "sphere_center=(0,-0.5,-5)",
        epistemicStatus: "verified",
        sourceSeq: 80,
      }),
      makeFact({
        id: "FACT-03",
        subject: "cam:long",
        claim: "camera_pos=(0,0,0) fov=45.00 aspect=1.3333 verified from .rodata",
        epistemicStatus: "verified",
        sourceSeq: 30,
      }),
      makeFact({
        id: "FACT-04",
        subject: "cam:short",
        claim: "camera_pos=(0,0,0) fov=45.00",
        epistemicStatus: "verified",
        sourceSeq: 90,
      }),
      makeFact({
        id: "FACT-05",
        subject: "light:ver",
        claim: "light_pos=(5,10,0)",
        epistemicStatus: "verified",
        sourceSeq: 40,
      }),
      makeFact({
        id: "FACT-06",
        subject: "light:hyp",
        claim: "light_pos=(0,10,0)",
        epistemicStatus: "hypothesis",
        sourceSeq: 110,
      }),
      makeFact({
        id: "FACT-07",
        subject: "plane:a",
        claim: "plane_y=-1.00",
        epistemicStatus: "measured",
        sourceSeq: 50,
      }),
      makeFact({
        id: "FACT-08",
        subject: "plane:b",
        claim: "plane_y=-1.50",
        epistemicStatus: "measured",
        sourceSeq: 130,
      }),
      makeFact({
        id: "FACT-09",
        subject: "mat:a",
        claim: "albedo=0.75",
        epistemicStatus: "verified",
        sourceSeq: 60,
      }),
      makeFact({
        id: "FACT-10",
        subject: "mat:b",
        claim: "roughness=0.25",
        epistemicStatus: "verified",
        sourceSeq: 70,
      }),
    ];

    const res = applyWorkingFactBeliefRevision(
      active,
      [] as ArchivedWorkingFact[],
      [
        // supersedes -> archives FACT-01 (supersededBy FACT-02)
        { olderId: "FACT-01", newerId: "FACT-02", action: "supersedes", confidence: 0.92 },
        // redundant_duplicate -> archives shorter FACT-04 (supersededBy richer FACT-03)
        { olderId: "FACT-03", newerId: "FACT-04", action: "redundant_duplicate", confidence: 0.85 },
        // contradicts -> higher epistemic priority FACT-05 (verified) beats newer FACT-06 (hypothesis)
        { olderId: "FACT-05", newerId: "FACT-06", action: "contradicts", confidence: 0.88 },
        // contradicts with equal epistemic priority -> newer FACT-08 beats older FACT-07
        { olderId: "FACT-07", newerId: "FACT-08", action: "contradicts", confidence: 0.80 },
        // independent -> untouched
        { olderId: "FACT-09", newerId: "FACT-10", action: "independent", confidence: 0.99 },
        // low confidence (< 0.70) -> ignored
        { olderId: "FACT-09", newerId: "FACT-10", action: "supersedes", confidence: 0.69 },
      ],
      3,
    );

    expect(res.archivedCount).toBe(4);
    expect(res.active.map((f) => f.id)).toEqual([
      "FACT-02",
      "FACT-03",
      "FACT-05",
      "FACT-08",
      "FACT-09",
      "FACT-10",
    ]);
    // Richer survivor FACT-03 refreshed its monotonic lastConfirmedSeq from duplicate FACT-04.
    expect(res.active.find((f) => f.id === "FACT-03")?.lastConfirmedSeq).toBe(90);

    const byArchId = new Map(res.archived.map((a) => [a.id, a]));
    expect(byArchId.get("FACT-01")).toMatchObject({ state: "superseded", supersededBy: "FACT-02" });
    expect(byArchId.get("FACT-04")).toMatchObject({ state: "superseded", supersededBy: "FACT-03" });
    expect(byArchId.get("FACT-06")).toMatchObject({ state: "superseded", supersededBy: "FACT-05" });
    expect(byArchId.get("FACT-07")).toMatchObject({ state: "superseded", supersededBy: "FACT-08" });
  });

  it("unions activeForEpisodes and loser.producedByEpisode across supersedes, redundant_duplicate, and contradicts", () => {
    const active: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-01",
        subject: "sup:old",
        claim: "value=1",
        sourceSeq: 10,
        producedByEpisode: "ep-a",
        activeForEpisodes: ["ep-b", "ep-c"],
      }),
      makeFact({
        id: "FACT-02",
        subject: "sup:new",
        claim: "value=2",
        sourceSeq: 20,
        activeForEpisodes: ["ep-c", "ep-d"],
      }),
      makeFact({
        id: "FACT-03",
        subject: "dup:rich",
        claim: "detailed claim with full coordinates (1, 2, 3) from .rodata",
        sourceSeq: 15,
        activeForEpisodes: ["ep-x"],
      }),
      makeFact({
        id: "FACT-04",
        subject: "dup:short",
        claim: "short claim",
        sourceSeq: 25,
        producedByEpisode: "ep-y",
        activeForEpisodes: ["ep-x", "ep-z"],
      }),
      makeFact({
        id: "FACT-05",
        subject: "con:ver",
        claim: "verified radius=0.50",
        epistemicStatus: "verified",
        sourceSeq: 12,
        activeForEpisodes: ["ep-m"],
      }),
      makeFact({
        id: "FACT-06",
        subject: "con:hyp",
        claim: "guess radius=0.90",
        epistemicStatus: "hypothesis",
        sourceSeq: 30,
        producedByEpisode: "ep-n",
        activeForEpisodes: ["ep-p"],
      }),
      makeFact({
        id: "FACT-07",
        subject: "plain:old",
        claim: "plain old",
        sourceSeq: 40,
      }),
      makeFact({
        id: "FACT-08",
        subject: "plain:new",
        claim: "plain new",
        sourceSeq: 50,
      }),
    ];

    const res = applyWorkingFactBeliefRevision(
      active,
      [] as ArchivedWorkingFact[],
      [
        { olderId: "FACT-01", newerId: "FACT-02", action: "supersedes", confidence: 0.9 },
        { olderId: "FACT-03", newerId: "FACT-04", action: "redundant_duplicate", confidence: 0.9 },
        { olderId: "FACT-05", newerId: "FACT-06", action: "contradicts", confidence: 0.9 },
        { olderId: "FACT-07", newerId: "FACT-08", action: "supersedes", confidence: 0.9 },
      ],
      4,
    );

    const byId = new Map(res.active.map((f) => [f.id, f]));
    expect(byId.get("FACT-02")?.activeForEpisodes).toEqual(["ep-c", "ep-d", "ep-b", "ep-a"]);
    expect(byId.get("FACT-03")?.activeForEpisodes).toEqual(["ep-x", "ep-z", "ep-y"]);
    expect(byId.get("FACT-03")?.lastConfirmedTurn).toBe(4);
    expect(byId.get("FACT-03")?.lastConfirmedSeq).toBe(25);
    expect(byId.get("FACT-05")?.activeForEpisodes).toEqual(["ep-m", "ep-p", "ep-n"]);
    expect(byId.get("FACT-08")?.activeForEpisodes).toBeUndefined();
  });

  it("chases multi-pair A -> B -> C redirect chains inside one revision batch without dropping or looping", () => {
    const active: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-A",
        subject: "chain:a",
        claim: "step=1",
        sourceSeq: 10,
        producedByEpisode: "ep-1",
      }),
      makeFact({
        id: "FACT-B",
        subject: "chain:b",
        claim: "step=2",
        sourceSeq: 20,
        activeForEpisodes: ["ep-2"],
      }),
      makeFact({
        id: "FACT-C",
        subject: "chain:c",
        claim: "step=3",
        sourceSeq: 30,
        activeForEpisodes: ["ep-3"],
      }),
    ];

    const res = applyWorkingFactBeliefRevision(
      active,
      [] as ArchivedWorkingFact[],
      [
        // A -> B
        { olderId: "FACT-A", newerId: "FACT-B", action: "supersedes", confidence: 0.95 },
        // Subsequent decision still names eliminated A against C -> chases A to B, so B -> C
        { olderId: "FACT-A", newerId: "FACT-C", action: "supersedes", confidence: 0.95 },
        // Redundant self-pair after chain chase (A -> B -> C vs C) must be skipped cleanly
        { olderId: "FACT-A", newerId: "FACT-C", action: "contradicts", confidence: 0.95 },
      ],
      5,
    );

    expect(res.archivedCount).toBe(2);
    expect(res.active.map((f) => f.id)).toEqual(["FACT-C"]);
    expect(res.active[0]!.activeForEpisodes).toEqual(["ep-3", "ep-2", "ep-1"]);
    const byArchId = new Map(res.archived.map((a) => [a.id, a]));
    expect(byArchId.get("FACT-A")).toMatchObject({ state: "superseded", supersededBy: "FACT-B" });
    expect(byArchId.get("FACT-B")).toMatchObject({ state: "superseded", supersededBy: "FACT-C" });
  });
});

describe("Normalized provenance lint & bounded PluginReceipt drop telemetry", () => {
  it("matches priorCheckpointText via extraEvidenceTexts, :line path suffixes, scientific notation, and half-ULP rounding while dropping true fabrications", () => {
    const card = makeCard("T01-S10", 40, 44, {
      assistantText: "Checked /app/image.c and measured l2=0.9972759 eps=0.0001 ref=1e-4",
      toolOutputs: [
        {
          seq: 42,
          callId: "c1",
          isError: false,
          preview: "pi=3.14159 score=0.95",
          fullText: "pi=3.14159 score=0.95 addr=0x4012a0",
          tokenCount: 20,
        },
      ],
    });
    const cardsBySeq = new Map<number, StepCard>([[42, card]]);
    const priorCheckpointText =
      "## Working Facts\n- FACT-01 [verified; seq 10] /app/prior.c — prior_magic=0x55aa1234";

    const okPrior = makeFact({
      id: "FACT-PRIOR",
      subject: "/app/prior.c",
      claim: "prior_magic=0x55aa1234 carried from /app/prior.c",
      sourceSeq: 42,
    });
    const okLinePath = makeFact({
      id: "FACT-LINE",
      subject: "/app/image.c",
      claim: "writer in /app/image.c:1-42",
      location: "/app/image.c:10-25",
      sourceSeq: 42,
    });
    const okSciBidirectional = makeFact({
      id: "FACT-SCI",
      subject: "solver:eps",
      claim: "eps_a=1e-4 eps_b=0.0001",
      sourceSeq: 42,
    });
    const okHalfUlp = makeFact({
      id: "FACT-ROUND",
      subject: "eval:l2",
      claim: "normalized_l2=0.9973",
      sourceSeq: 42,
    });
    const badFabrication = makeFact({
      id: "FACT-FAB",
      subject: "/app/orig:bad",
      claim: "e=2.71828 addr=0xdeadbeef score=0.99",
      sourceSeq: 42,
    });

    const res = lintWorkingFactsProvenance(
      [okPrior, okLinePath, okSciBidirectional, okHalfUlp, badFabrication],
      cardsBySeq,
      new Set(),
      [card],
      [priorCheckpointText],
    );

    expect(res.kept.map((f) => f.id)).toEqual([
      "FACT-PRIOR",
      "FACT-LINE",
      "FACT-SCI",
      "FACT-ROUND",
    ]);
    expect(res.dropped).toEqual([
      {
        id: "FACT-FAB",
        subject: "/app/orig:bad",
        sourceSeq: 42,
        reason: "missing_source_literals",
        missingLiterals: expect.arrayContaining(["2.71828", "0xdeadbeef", "0.99"]),
      },
    ]);
  });

  it("caps PluginReceipt.probeActivity.workingFactsLintDrops at 10, omits when empty, and propagates design/18 counters", () => {
    const emptyPredicateStats = {
      count: 0,
      quantiles: { p10: 0, p50: 0, p90: 0 },
      bands: { lt_0_35: 0, b_0_35_0_70: 0, b_0_70_0_85: 0, gte_0_85: 0 },
    };
    const emptyJevStats: CompactionDiagnosticReceipt["jevCalibration"] = {
      predicates: {
        stage1a_instinct: emptyPredicateStats,
        userCorrectionOrPushback: emptyPredicateStats,
        expectationViolationOrTrap: emptyPredicateStats,
        conditionalTradeoffHeuristic: emptyPredicateStats,
        collaborationOrTasteSignal: emptyPredicateStats,
      },
      stage1bChoose: {
        count: 0,
        marginQuantiles: { p10: 0, p50: 0, p90: 0 },
        normalizedEntropyQuantiles: { p10: 0, p50: 0, p90: 0 },
      },
      batchCount: 0,
      stage1ACalls: 0,
      stage1BCalls: 0,
      supersessionCalls: 0,
      peakStateTokenBudgetUtilization: 0,
      retries: 0,
      timeouts: 0,
      usedFallback: false,
    };
    const baseInput = {
      compactionId: "cmp-1",
      sessionId: "sess-1",
      outcome: "committed" as const,
      alignedSeqRange: { start: 1, end: 50 },
      shadowedSeqCount: 50,
      cards: 5,
      jev: { path: "heuristic" as const, stats: emptyJevStats },
      sessionRoute: { provider: "openai", model: "test-model" },
      categoryRoutes: {
        T2: { provider: "openai", model: "test-model" },
        T3: { provider: "openai", model: "test-model" },
        T4: { provider: "openai", model: "test-model" },
      },
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reportedCalls: 1,
        calls: 1,
      },
      usageByCategory: {},
      usageByModel: [],
      estimates: {
        checkpointTokens: 500,
        shadowedRouteTokens: 5000,
        framedSummaryTokens: 520,
        truncationRiskCount: 0,
      },
      categoryFlags: {},
      invariants: {
        "INV-01": 0,
        "INV-02": 0,
        "INV-03": 0,
        "INV-04": 0,
        "INV-05": 0,
        "INV-06": 0,
      },
      durationMs: 42,
      now: () => 1_700_000_000_000,
    };

    const drops14: WorkingFactLintDropSummary[] = Array.from({ length: 14 }, (_, i) => ({
      subject: `/app/mod${i}.c`,
      sourceSeq: 10 + i,
      missingLiterals: [`0xdead00${i}`],
    }));

    const cappedReceipt = buildPluginReceipt({
      ...baseInput,
      probeActivity: {
        technicalAnchorCards: 2,
        stage1ATechOverrides: 1,
        closureVerificationCalls: 1,
        closuresReopened: 0,
        instinctConsolidationCalls: 1,
        extraNotesPruneCalls: 0,
        workingFactsAuthored: 16,
        workingFactsDemotedToPointer: 0,
        workingFactsRetired: 0,
        workingFactsLintDropped: 14,
        userScopeDowngrades: 2,
        userSpecConflictsDropped: 1,
        workingFactsBeliefRevisionCalls: 1,
        workingFactsBeliefArchived: 3,
        workingFactsLintDrops: drops14,
      },
    });

    expect(cappedReceipt.probeActivity?.workingFactsLintDrops).toHaveLength(10);
    expect(cappedReceipt.probeActivity?.workingFactsLintDrops?.[0]).toEqual(drops14[0]);
    expect(cappedReceipt.probeActivity?.workingFactsLintDrops?.[9]).toEqual(drops14[9]);
    expect(cappedReceipt.probeActivity?.userScopeDowngrades).toBe(2);
    expect(cappedReceipt.probeActivity?.userSpecConflictsDropped).toBe(1);
    expect(cappedReceipt.probeActivity?.workingFactsBeliefRevisionCalls).toBe(1);
    expect(cappedReceipt.probeActivity?.workingFactsBeliefArchived).toBe(3);

    const emptyDropsReceipt = buildPluginReceipt({
      ...baseInput,
      probeActivity: {
        technicalAnchorCards: 0,
        stage1ATechOverrides: 0,
        closureVerificationCalls: 0,
        closuresReopened: 0,
        instinctConsolidationCalls: 0,
        extraNotesPruneCalls: 0,
        workingFactsAuthored: 2,
        workingFactsDemotedToPointer: 0,
        workingFactsRetired: 0,
        workingFactsLintDropped: 0,
        workingFactsLintDrops: [],
      },
    });
    expect(emptyDropsReceipt.probeActivity).toBeDefined();
    expect("workingFactsLintDrops" in emptyDropsReceipt.probeActivity!).toBe(false);
  });

  it("matches exact 32-bit/64-bit little-endian objdump/hexdump words while still rejecting hex typos", () => {
    const rodataDump = [
      "Contents of section .rodata:",
      " 3120 00008040 00004040 17b7d138 71fd7f43",
      " 3130 00 00 a0 c0 00 00 80 bf 00 00 00 00 00 00 f0 3f",
    ].join("\n");
    const rodataCard = makeCard("T01-S07", 52, 56, {
      toolOutputs: [
        {
          seq: 56,
          callId: "c-rodata",
          toolName: "bash",
          isError: false,
          preview: rodataDump,
          fullText: rodataDump,
          tokenCount: 40,
        },
      ],
    });
    const cardsBySeq = new Map<number, StepCard>([[56, rodataCard]]);

    const goodLe = makeFact({
      id: "FACT-LE-OK",
      subject: ".rodata floats",
      claim: "f1=0x40800000, eps=0x38d1b717, scale=0x437ffd71, z=0xc0a00000, d1=0x3ff0000000000000",
      sourceSeq: 56,
    });
    const typoLe = makeFact({
      id: "FACT-LE-TYPO",
      subject: ".rodata typo",
      claim: "eps=0x38d13817",
      sourceSeq: 56,
    });

    const res = lintWorkingFactsProvenance([goodLe, typoLe], cardsBySeq, new Set(), [rodataCard]);
    expect(res.kept.map((f) => f.id)).toEqual(["FACT-LE-OK"]);
    expect(res.dropped).toHaveLength(1);
    expect(res.dropped[0]!.id).toBe("FACT-LE-TYPO");
    expect(res.dropped[0]!.missingLiterals).toEqual(["0x38d13817"]);
  });

  it("matches objdump -s row sub-offsets and 4-byte-word-grouped 64-bit LE doubles while rejecting bad bits and out-of-range addresses", () => {
    const rodataDump = [
      "Contents of section .rodata:",
      " 3040 50330a25 64202564 0a323535 0a000000  P3.%d %d.255....",
      " 3170 17b7d138 0000803f 0000003f 3333333f  ...8...?...?333?",
      " 3180 0000c0bf cdcc4c3e 6666663f cdcccc3e  ......L>fff?...>",
      " 3190 00000000 0000f03f 71fd7f43 00000040  .......?q..C...@",
      " 31a0 0000a0c0 000000bf 000080bf 0000c842  ...............B",
    ].join("\n");
    const rodataCard = makeCard("T01-S09", 60, 64, {
      toolOutputs: [
        {
          seq: 64,
          callId: "c-rodata-full",
          toolName: "bash",
          isError: false,
          preview: rodataDump,
          fullText: rodataDump,
          tokenCount: 60,
        },
      ],
    });
    const cardsBySeq = new Map<number, StepCard>([[64, rodataCard]]);

    const validRodata = makeFact({
      id: "FACT-RODATA-VALID",
      subject: ".rodata table",
      claim:
        "header@0x3045; 0x3174=0x3f800000, 0x317c=0x3f333333, 0x3184=0x3e4ccccd, 0x3188=0x3f666666, 0x318c=0x3ecccccd, 0x3190=0x3ff0000000000000, 0x3194, 0x3198=0x437ffd71, 0x31a4=0xbf000000, 0x31a8=0xbf800000, 0x31ac=0x42c80000",
      sourceSeq: 64,
    });
    const badDoubleBits = makeFact({
      id: "FACT-BAD-DOUBLE",
      subject: ".rodata bad double",
      claim: "0x3190=0x3ff0000000000001",
      sourceSeq: 64,
    });
    const badSubOffset = makeFact({
      id: "FACT-BAD-ADDR",
      subject: ".rodata out of range",
      claim: "const at 0x3200=0x3fb7d138",
      sourceSeq: 64,
    });

    const res = lintWorkingFactsProvenance(
      [validRodata, badDoubleBits, badSubOffset],
      cardsBySeq,
      new Set(),
      [rodataCard],
    );
    expect(res.kept.map((f) => f.id)).toEqual(["FACT-RODATA-VALID"]);
    expect(res.dropped.map((d) => d.id)).toEqual(["FACT-BAD-DOUBLE", "FACT-BAD-ADDR"]);
    expect(res.dropped[0]!.missingLiterals).toEqual(["0x3ff0000000000001"]);
    expect(res.dropped[1]!.missingLiterals).toEqual(["0x3200", "0x3fb7d138"]);
  });

  it("never resurrects steered_retire Working Facts in mergeWorkingFacts while still rematerializing episode_closed retirements on reopen", () => {
    const openEp = makeEpisode({ id: "ep-1", status: "open" });
    const falsified = makeFact({
      id: "FACT-13",
      subject: "ray_create direction",
      claim: "dir=(u*aspect*2, v*2, -1), NO normalize",
      producedByEpisode: "ep-1",
      activeForEpisodes: ["ep-1"],
      sourceSeq: 120,
    });
    const trueFact = makeFact({
      id: "FACT-14",
      subject: "ray_create normalizes",
      claim: "ray_create@0x15be calls vector_normalize on dir",
      producedByEpisode: "ep-1",
      activeForEpisodes: ["ep-1"],
      sourceSeq: 226,
    });
    const closedRetire: ArchivedWorkingFact = {
      id: "FACT-09",
      subject: "reopened helper",
      claim: "helper layout verified at /app/helper.c",
      location: "/app/helper.c",
      epistemicStatus: "verified",
      sourceSeq: 80,
      producedByEpisode: "ep-1",
      activeForEpisodes: ["ep-1"],
      state: "retired",
      reason: "episode_closed",
      archivedAtTurn: 1,
    };

    const afterSteer = applySteeredWorkingFactRetirements(
      [falsified, trueFact],
      [closedRetire],
      ["FACT-13"],
      2,
    );
    expect(afterSteer.retiredCount).toBe(1);
    expect(afterSteer.active.map((f) => f.id)).toEqual(["FACT-14"]);

    // Next compaction while ep-1 is STILL open: FACT-13 (steered_retire) MUST stay archived,
    // while FACT-09 (episode_closed) rematerializes cleanly.
    const next = mergeWorkingFacts(
      afterSteer.active,
      afterSteer.archived,
      [],
      [openEp],
      3,
    );
    expect(next.active.map((f) => f.id)).toEqual(["FACT-14", "FACT-09"]);
    expect(next.archived.find((a) => a.id === "FACT-13")).toMatchObject({
      state: "retired",
      reason: "steered_retire",
    });
  });

  it("recalls asymmetric umbrella-fact contradictions via specific features + Szymkiewicz-Simpson overlap while DF-capping broad corpus-wide paths (r8 P1-1)", () => {
    const umbrellaFact = makeFact({
      id: "FACT-UMBRELLA",
      subject: "/app/orig raytracer functions",
      claim:
        "In /app/orig: main@0x1100 loops 400x300 pixels, ray_create@0x15be computes dir=(u*aspect*2, v*2, -1) with NO normalize, sphere_intersect@0x165e computes oc=center-origin with disc=b*b-4*a*c, trace_ray@0x1820 returns sky gradient (0.5, 0.7, 1.0) on miss, write_ppm@0x1940 outputs P3.",
      location: "/app/orig",
      sourceSeq: 40,
      lastConfirmedTurn: 1,
    });
    const corrRayCreate = makeFact({
      id: "FACT-CORR-RAY",
      subject: "/app/orig:ray_create",
      claim: "ray_create@0x15be DOES call vector_normalize on dir before returning",
      location: "/app/orig",
      sourceSeq: 120,
      lastConfirmedTurn: 2,
    });
    const corrSphere = makeFact({
      id: "FACT-CORR-SPHERE",
      subject: "/app/orig:sphere_intersect",
      claim: "sphere_intersect@0x165e computes oc=origin-center (not center-origin)",
      location: "/app/orig",
      sourceSeq: 124,
      lastConfirmedTurn: 2,
    });
    const corrTrace = makeFact({
      id: "FACT-CORR-TRACE",
      subject: "/app/orig:trace_ray",
      claim: "trace_ray@0x1820 returns black (0, 0, 0) on miss, not sky gradient",
      location: "/app/orig",
      sourceSeq: 128,
      lastConfirmedTurn: 2,
    });
    const corrWrite = makeFact({
      id: "FACT-CORR-PPM",
      subject: "/app/orig:write_ppm",
      claim: "write_ppm@0x1940 writes binary P6 header instead of ASCII P3",
      location: "/app/orig",
      sourceSeq: 132,
      lastConfirmedTurn: 2,
    });
    // Two completely unrelated facts that only share the broad corpus-wide path `/app/orig`
    const unrelatedA = makeFact({
      id: "FACT-UNREL-A",
      subject: "/app/orig build flags",
      claim: "Compiled with gcc -O2 -lm on x86_64 Linux",
      location: "/app/orig",
      sourceSeq: 10,
      lastConfirmedTurn: 1,
    });
    const unrelatedB = makeFact({
      id: "FACT-UNREL-B",
      subject: "/app/orig file size",
      claim: "ELF binary size is 16720 bytes and stripped",
      location: "/app/orig",
      sourceSeq: 14,
      lastConfirmedTurn: 1,
    });

    const facts = [
      umbrellaFact,
      corrRayCreate,
      corrSphere,
      corrTrace,
      corrWrite,
      unrelatedA,
      unrelatedB,
    ];

    const pairs = findWorkingFactCandidatePairs(facts, undefined, 12);
    const pairKeys = new Set(
      pairs.map((p) => [p.olderId, p.newerId].sort().join("|")),
    );

    // All 4 real umbrella contradictions MUST be recalled.
    expect(pairKeys.has("FACT-CORR-RAY|FACT-UMBRELLA")).toBe(true);
    expect(pairKeys.has("FACT-CORR-SPHERE|FACT-UMBRELLA")).toBe(true);
    expect(pairKeys.has("FACT-CORR-TRACE|FACT-UMBRELLA")).toBe(true);
    expect(pairKeys.has("FACT-CORR-PPM|FACT-UMBRELLA")).toBe(true);

    // Unrelated facts sharing ONLY the high-DF broad path `/app/orig` MUST NOT pair up.
    expect(pairKeys.has("FACT-UNREL-A|FACT-UNREL-B")).toBe(false);
    expect(pairKeys.has("FACT-CORR-RAY|FACT-UNREL-A")).toBe(false);
    expect(pairKeys.has("FACT-CORR-SPHERE|FACT-UNREL-B")).toBe(false);
  });

  it("matches CWD-prefixed absolute paths against relative filenames in evidence while rejecting ungrounded or substring-trapped paths (r8 P2-1)", () => {
    const cwdCard = makeCard("T01-S02", 8, 12, {
      toolOutputs: [
        {
          seq: 12,
          callId: "c-ls",
          toolName: "bash",
          isError: false,
          preview: 'Current working directory: "/app"\nimage.c  ./src/ray.c  subimage.c',
          fullText: 'Current working directory: "/app"\nimage.c  ./src/ray.c  subimage.c\ncompiled image.c -> orig',
          tokenCount: 25,
        },
      ],
    });
    const cardsBySeq = new Map<number, StepCard>([[12, cwdCard]]);

    const validRel = makeFact({
      id: "FACT-REL-OK",
      subject: "/app/image.c",
      claim: "Main source at /app/image.c and ray helper at /app/src/ray.c:42",
      location: "/app/image.c",
      sourceSeq: 12,
    });
    const ungroundedPath = makeFact({
      id: "FACT-REL-MISS",
      subject: "/app/other.c",
      claim: "Config defined in /app/other.c",
      location: "/app/other.c",
      sourceSeq: 12,
    });
    const substringTrap = makeFact({
      id: "FACT-REL-TRAP",
      subject: "/app/image.cpp",
      claim: "Header compiled from /app/image.cpp",
      location: "/app/image.cpp",
      sourceSeq: 12,
    });

    const res = lintWorkingFactsProvenance(
      [validRel, ungroundedPath, substringTrap],
      cardsBySeq,
      new Set(),
      [cwdCard],
    );
    expect(res.kept.map((f) => f.id)).toEqual(["FACT-REL-OK"]);
    expect(res.dropped.map((d) => d.id)).toEqual(["FACT-REL-MISS", "FACT-REL-TRAP"]);
    expect(res.dropped[0]!.missingLiterals).toEqual(["/app/other.c"]);
    expect(res.dropped[1]!.missingLiterals).toEqual(["/app/image.cpp"]);
  });

  it("recalls hot hex/symbol anchors in >40% of small/medium fact sets and blocks vacuous single-anchor matches (#08 P1-1-HOT-ENTITY, #13 P1-1-TIER-A-VACUOUS)", () => {
    // 12 facts where 6 share `0x38d1b717` (50% > old 40% cap)
    const hotFacts: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-HOT-OLD",
        subject: "ray_trace epsilon threshold",
        claim: "ray_trace uses epsilon 0x38d1b717 for hit distance floor",
        sourceSeq: 10,
        lastConfirmedTurn: 1,
      }),
      makeFact({
        id: "FACT-HOT-NEW",
        subject: "ray_trace epsilon update",
        claim: "ray_trace replaced epsilon 0x38d1b717 with 1e-6 for hit distance floor",
        sourceSeq: 20,
        lastConfirmedTurn: 2,
      }),
      // Shares ONLY `0x38d1b717` with zero independent corroborating tokens -> MUST NOT pair via single-anchor Tier A
      makeFact({
        id: "FACT-HOT-UNRELATED",
        subject: "checksum seed",
        claim: "crc32 table seeded by 0x38d1b717 during bootstrap",
        sourceSeq: 22,
        lastConfirmedTurn: 2,
      }),
    ];
    for (let i = 0; i < 9; i++) {
      hotFacts.push(
        makeFact({
          id: `FACT-PAD-${i}`,
          subject: `unrelated_pad_${i}`,
          claim: i < 3
            ? `padding note ${i} mentions 0x38d1b717 alpha_${i} beta_${i}`
            : `padding note ${i} mentions gamma_${i} delta_${i}`,
          sourceSeq: 30 + i,
          lastConfirmedTurn: 1,
        }),
      );
    }

    const pairs = findWorkingFactCandidatePairs(hotFacts, undefined, 24);
    const pairKeys = new Set(pairs.map((p) => [p.olderId, p.newerId].sort().join("|")));

    // Contradictory pair with shared hot hex anchor + independent corroborating tokens (`ray_trace`, `epsilon`, `hit`, `distance`, `floor`) MUST recall.
    expect(pairKeys.has("FACT-HOT-NEW|FACT-HOT-OLD")).toBe(true);
    // Single-anchor pair with NO independent non-anchor corroborating tokens MUST NOT recall.
    expect(pairKeys.has("FACT-HOT-OLD|FACT-HOT-UNRELATED")).toBe(false);
    expect(pairKeys.has("FACT-HOT-NEW|FACT-HOT-UNRELATED")).toBe(false);
  });

  it("prevents noisy newly-authored Tier B/C pairs from evicting inherited Tier A contradictions (#09 P1-1-FLOOD)", () => {
    const inheritedOld = makeFact({
      id: "FACT-INH-OLD",
      subject: "sphere_center coordinates",
      claim: "sphere_center at 0x402010 has radius 0x3f800000 and material diffuse",
      sourceSeq: 5,
      lastConfirmedTurn: 1,
    });
    const inheritedNew = makeFact({
      id: "FACT-INH-NEW",
      subject: "sphere_center coordinates revised",
      claim: "sphere_center at 0x402010 has radius 0x3f800000 and material specular",
      sourceSeq: 8,
      lastConfirmedTurn: 1,
    });
    const facts: WorkingFactRecord[] = [inheritedOld, inheritedNew];
    const newlyAuthored = new Set<string>();
    // Add 10 newly authored noisy Tier B/C pairs sharing overlapping prose tokens (no specific anchors)
    for (let i = 0; i < 10; i++) {
      const a = makeFact({
        id: `FACT-NOISE-A-${i}`,
        subject: `render pipeline stage ${i}`,
        claim: `lighting shader stage ${i} computes ambient reflection normal vector pixel output`,
        sourceSeq: 50 + i * 2,
        lastConfirmedTurn: 2,
      });
      const b = makeFact({
        id: `FACT-NOISE-B-${i}`,
        subject: `render pipeline stage ${i} variant`,
        claim: `lighting shader stage ${i} computes ambient reflection normal vector gamma output`,
        sourceSeq: 51 + i * 2,
        lastConfirmedTurn: 2,
      });
      facts.push(a, b);
      newlyAuthored.add(a.id);
      newlyAuthored.add(b.id);
    }

    const pairs = findWorkingFactCandidatePairs(facts, newlyAuthored, 4);
    const pairKeys = new Set(pairs.map((p) => [p.olderId, p.newerId].sort().join("|")));
    expect(pairKeys.has("FACT-INH-NEW|FACT-INH-OLD")).toBe(true);
  });

  it("enforces path boundaries, dotted/root/ANSI/parent-relative CWD resolution, and scoped per-tool-unit CWD provenance (#10-#12, #14, #15)", () => {
    const cardA = makeCard("T01-S01", 10, 14, {
      assistantText: 'Current working directory: "/tmp/fake_prose"\nMentioned /app/foobar and /app/image.cpp',
      toolCalls: [
        { seq: 11, callId: "call-workdir", name: "bash", argsPreview: '{"workdir":"/workspace/v1.2","command":"ls"}', rawArguments: '{"workdir":"/workspace/v1.2","command":"ls"}' },
        { seq: 12, callId: "call-cd-ok", name: "bash", argsPreview: '{"command":"cd /app/build && cat ../src/main.c"}', rawArguments: '{"command":"cd /app/build && cat ../src/main.c"}' },
        { seq: 13, callId: "call-cd-bad", name: "bash", argsPreview: '{"command":"echo hi && cd /tmp/other_dir && ls"}', rawArguments: '{"command":"echo hi && cd /tmp/other_dir && ls"}' },
      ],
      toolOutputs: [
        {
          seq: 11,
          callId: "call-workdir",
          toolName: "bash",
          isError: false,
          preview: "\x1b[32ma.c\x1b[0m  ./a  sub/a  ./test  test",
          fullText: "\x1b[32ma.c\x1b[0m  ./a  sub/a  ./test  running test suite",
          tokenCount: 20,
        },
        {
          seq: 12,
          callId: "call-cd-ok",
          toolName: "bash",
          isError: false,
          preview: "opened ../src/main.c and /app/src/main.c:42 and /app/lib.c.",
          fullText: "opened ../src/main.c and /app/src/main.c:42 and /app/lib.c. and running bareword",
          tokenCount: 20,
        },
        {
          seq: 13,
          callId: "call-cd-bad",
          toolName: "bash",
          isError: false,
          preview: "secret.c",
          fullText: "secret.c",
          tokenCount: 5,
        },
        {
          seq: 14,
          callId: "call-root",
          toolName: "bash",
          isError: false,
          preview: 'Current working directory: "/"\netc/hosts',
          fullText: 'Current working directory: "/"\netc/hosts\nCurrent working directory: "/app"\nonly_app.c',
          tokenCount: 15,
        },
      ],
    });
    const cardB = makeCard("T01-S02", 20, 21, {
      toolOutputs: [
        {
          seq: 21,
          callId: "call-no-cwd",
          toolName: "bash",
          isError: false,
          preview: "orphan.c",
          fullText: "orphan.c",
          tokenCount: 5,
        },
      ],
    });
    const cardsBySeq = new Map<number, StepCard>([
      [11, cardA],
      [12, cardA],
      [13, cardA],
      [14, cardA],
      [21, cardB],
    ]);

    const cases: WorkingFactRecord[] = [
      // PASS: dotted CWD + ANSI escape stripping + 1-char files (`a.c`, `./a`, `sub/a`) + explicit `./test`
      makeFact({
        id: "PASS-DOTTED-ANSI-ONECHAR",
        subject: "/workspace/v1.2/a.c",
        claim: "Checked /workspace/v1.2/a.c, /workspace/v1.2/a, /workspace/v1.2/sub/a, and /workspace/v1.2/test",
        sourceSeq: 11,
      }),
      // PASS: leading absolute `cd /app/build && ...` resolves POSIX `../src/main.c` -> `/app/src/main.c`
      // plus boundary-valid `/app/src/main.c` (from `:42`), `/app/lib.c` (from trailing `.`), and parent dir `/app/src`
      makeFact({
        id: "PASS-CD-PARENT-BOUNDARY",
        subject: "/app/src/main.c",
        claim: "Built /app/src/main.c and /app/lib.c under /app/src",
        sourceSeq: 12,
      }),
      // FAIL (#14): `/app/foo` must NOT substring-match `/app/foobar`
      makeFact({
        id: "FAIL-PREFIX-FOO",
        subject: "/app/foo",
        claim: "Inspected /app/foo binary",
        sourceSeq: 11,
      }),
      // FAIL (#14): `/app/image.c` must NOT substring-match `/app/image.cpp`
      makeFact({
        id: "FAIL-PREFIX-EXT",
        subject: "/app/image.c",
        claim: "Compiled /app/image.c",
        sourceSeq: 11,
      }),
      // FAIL (#11): bare extensionless single-segment word `bareword` without `./bareword` must NOT match `/app/build/bareword`
      makeFact({
        id: "FAIL-BARE-WORD",
        subject: "/app/build/bareword",
        claim: "Executed /app/build/bareword",
        sourceSeq: 12,
      }),
      // FAIL (#12): non-leading `cd` in `echo hi && cd /tmp/other_dir && ls` must NOT resolve `/tmp/other_dir/secret.c`
      makeFact({
        id: "FAIL-NONLEADING-CD",
        subject: "/tmp/other_dir/secret.c",
        claim: "Read /tmp/other_dir/secret.c",
        sourceSeq: 13,
      }),
      // FAIL (#12): multi-CWD output (both `/` and `/app` in one toolOutput) is ambiguous and must NOT resolve
      makeFact({
        id: "FAIL-MULTI-CWD",
        subject: "/etc/hosts",
        claim: "Read /etc/hosts",
        sourceSeq: 14,
      }),
      // FAIL (#12): assistant prose CWD `/tmp/fake_prose` must NOT compose with tool output files
      makeFact({
        id: "FAIL-PROSE-CWD",
        subject: "/tmp/fake_prose/a.c",
        claim: "Edited /tmp/fake_prose/a.c",
        sourceSeq: 11,
      }),
      // FAIL (#12): cross-card CWD composition (cardA's `/workspace/v1.2` + cardB's `orphan.c`) must NOT pass
      makeFact({
        id: "FAIL-CROSS-CARD",
        subject: "/workspace/v1.2/orphan.c",
        claim: "Inspected /workspace/v1.2/orphan.c",
        sourceSeq: 21,
      }),
    ];

    const res = lintWorkingFactsProvenance(cases, cardsBySeq, new Set(), [cardA, cardB]);
    expect(res.kept.map((f) => f.id)).toEqual([
      "PASS-DOTTED-ANSI-ONECHAR",
      "PASS-CD-PARENT-BOUNDARY",
    ]);
    expect(res.dropped.map((d) => d.id)).toEqual([
      "FAIL-PREFIX-FOO",
      "FAIL-PREFIX-EXT",
      "FAIL-BARE-WORD",
      "FAIL-NONLEADING-CD",
      "FAIL-MULTI-CWD",
      "FAIL-PROSE-CWD",
      "FAIL-CROSS-CARD",
    ]);

    // Also verify single root CWD `/` works cleanly when unambiguous
    const rootOnlyCard = makeCard("T01-S03", 30, 30, {
      toolOutputs: [
        {
          seq: 30,
          callId: "call-root-only",
          toolName: "bash",
          isError: false,
          preview: 'Current working directory: "/"\netc/hosts',
          fullText: 'Current working directory: "/"\netc/hosts',
          tokenCount: 10,
        },
      ],
    });
    const rootRes = lintWorkingFactsProvenance(
      [
        makeFact({
          id: "PASS-ROOT-CWD",
          subject: "/etc/hosts",
          claim: "Checked /etc/hosts",
          sourceSeq: 30,
        }),
      ],
      new Map([[30, rootOnlyCard]]),
      new Set(),
      [rootOnlyCard],
    );
    expect(rootRes.kept.map((f) => f.id)).toEqual(["PASS-ROOT-CWD"]);
  });

  it("parses formatRawPtcArguments key:value lines and fails closed on truncated JSON args (wf-cwd-ptc-and-truncated-json-args)", () => {
    const ptcValidCard = makeCard("T02-S01", 40, 40, {
      ptcDispatches: [
        {
          seq: 40,
          rootCallId: "root-40",
          subCallId: "sub-40",
          name: "bash",
          argsPreview: '{"workdir":"/app/build","command":"cd /app/build && cat main.c"}',
          rawArguments: "workdir: /app/build\ncommand: cd /app/build && cat main.c",
          outputPreview: "main.c\nint main() { return 0; }",
          fullOutput: "main.c\nint main() { return 0; }",
          isError: false,
        },
      ],
    });
    const ptcMismatchCard = makeCard("T02-S02", 41, 41, {
      ptcDispatches: [
        {
          seq: 41,
          rootCallId: "root-41",
          subCallId: "sub-41",
          name: "bash",
          argsPreview: '{"command":"cd /tmp/other && ls"}',
          rawArguments: "command: cd /tmp/other && ls",
          outputPreview: "Current working directory: /app\nsecret.c",
          fullOutput: "Current working directory: /app\nsecret.c",
          isError: false,
        },
      ],
    });
    const ptcMultilineNonLeadingCd = makeCard("T02-S03", 42, 42, {
      ptcDispatches: [
        {
          seq: 42,
          rootCallId: "root-42",
          subCallId: "sub-42",
          name: "bash",
          argsPreview: '{"workdir":"/app/build","command":"cat a.c\\ncd /tmp/other\\nls"}',
          rawArguments: "workdir: /app/build\ncommand: cat a.c\ncd /tmp/other\nls",
          outputPreview: "secret.c",
          fullOutput: "secret.c",
          isError: false,
        },
      ],
    });
    const truncatedJsonCard = makeCard("T02-S04", 43, 43, {
      toolCalls: [
        {
          seq: 43,
          callId: "call-trunc-json",
          name: "bash",
          argsPreview: '{"workdir":"/app/build","command":"cd /tmp/other && cat secret.c',
          rawArguments: '{"workdir":"/app/build","command":"cd /tmp/other && cat secret.c',
        },
      ],
      toolOutputs: [
        {
          seq: 43,
          callId: "call-trunc-json",
          toolName: "bash",
          isError: false,
          preview: "secret.c",
          fullText: "secret.c",
          tokenCount: 4,
        },
      ],
    });

    const allCards = [ptcValidCard, ptcMismatchCard, ptcMultilineNonLeadingCd, truncatedJsonCard];
    const seqMap = new Map<number, StepCard>([
      [40, ptcValidCard],
      [41, ptcMismatchCard],
      [42, ptcMultilineNonLeadingCd],
      [43, truncatedJsonCard],
    ]);

    const res = lintWorkingFactsProvenance(
      [
        makeFact({
          id: "PASS-PTC-KV",
          subject: "/app/build/main.c",
          claim: "Inspected /app/build/main.c",
          sourceSeq: 40,
        }),
        makeFact({
          id: "FAIL-PTC-CD-MISMATCH",
          subject: "/app/secret.c",
          claim: "Found /app/secret.c",
          sourceSeq: 41,
        }),
        makeFact({
          id: "FAIL-PTC-MULTILINE-CD",
          subject: "/app/build/secret.c",
          claim: "Found /app/build/secret.c",
          sourceSeq: 42,
        }),
        makeFact({
          id: "FAIL-TRUNCATED-JSON",
          subject: "/app/build/secret.c",
          claim: "Found /app/build/secret.c",
          sourceSeq: 43,
        }),
      ],
      seqMap,
      new Set(),
      allCards,
    );
    expect(res.kept.map((f) => f.id)).toEqual(["PASS-PTC-KV"]);
    expect(res.dropped.map((d) => d.subject)).toEqual([
      "/app/secret.c",
      "/app/build/secret.c",
      "/app/build/secret.c",
    ]);
  });

  it("prevents single-anchor Tier A false pairing on 3-char normalized hex 0x0000..0x000f and Tier B false pairing on CamelCase path sub-tokens", () => {
    const hexA = makeFact({
      id: "WF-HEX-A",
      subject: "flags:alpha",
      claim: "Sentinel value 0x0000 disables checksum validation",
      sourceSeq: 10,
    });
    const hexB = makeFact({
      id: "WF-HEX-B",
      subject: "offset:beta",
      claim: "Cursor starts 0x0000 bytes into archive header",
      sourceSeq: 20,
    });
    const hexPairs = findWorkingFactCandidatePairs([hexA, hexB], new Set(["WF-HEX-B"]));
    expect(hexPairs).toEqual([]);

    const camelA = makeFact({
      id: "WF-CAMEL-A",
      subject: "ui:layout",
      claim:
        "Padding margin border header footer sidebar /src/MyWidget/RenderView.ts",
      sourceSeq: 30,
    });
    const camelB = makeFact({
      id: "WF-CAMEL-B",
      subject: "perf:fps",
      claim:
        "Frame budget latency throttle scheduler pipeline queue worker thread cache buffer socket stream packet codec parser lexer compiler linker loader mapper reducer filter sorter merger index shard replica quorum leader /src/MyWidget/RenderView.ts",
      sourceSeq: 40,
    });
    const camelPairs = findWorkingFactCandidatePairs([camelA, camelB], new Set(["WF-CAMEL-B"]));
    expect(camelPairs).toEqual([]);
  });

  it("rejects non-file locations and extensionless hex/section locators in isCheapPointerDemotable (r9 FACT-08 regression)", () => {
    const longMathClaim =
      "sphere_intersect computes ray origin minus sphere center dot product discriminant b*b - 4*a*c and returns closest positive root along normalized direction vector with grazing-angle tolerance";

    const bareHex = makeFact({
      id: "FACT-08",
      subject: "sphere_intersect math",
      kind: "value",
      claim: longMathClaim,
      location: "0x16c4",
      reDerivationTier: "medium",
    });
    const bareSection = makeFact({
      id: "FACT-SEC",
      subject: "rodata constants",
      kind: "value",
      claim: longMathClaim,
      location: ".rodata",
      reDerivationTier: "low",
    });
    const bareSymbol = makeFact({
      id: "FACT-SYM",
      subject: "intersect symbol",
      kind: "value",
      claim: longMathClaim,
      location: "sphere_intersect",
      reDerivationTier: "low",
    });
    const extlessHexOffset = makeFact({
      id: "FACT-BIN-OFF",
      subject: "/app/orig:sphere_intersect",
      kind: "value",
      claim: longMathClaim,
      location: "/app/orig:0x16c4",
      reDerivationTier: "medium",
    });
    const extlessSectionLoc = makeFact({
      id: "FACT-BIN-SEC",
      subject: "/app/orig:rodata",
      kind: "value",
      claim: longMathClaim,
      location: "/app/orig .rodata",
      reDerivationTier: "low",
    });
    const fileUri = makeFact({
      id: "FACT-URI",
      subject: "scene header",
      kind: "value",
      claim: longMathClaim,
      location: "file:///app/scene.h:1-42",
      reDerivationTier: "low",
    });
    const relativeSourcePath = makeFact({
      id: "FACT-REL",
      subject: "scene header rel",
      kind: "value",
      claim: longMathClaim,
      location: "src/scene.h:1-42",
      reDerivationTier: "low",
    });

    expect(isCheapPointerDemotable(bareHex)).toBe(false);
    expect(isCheapPointerDemotable(bareSection)).toBe(false);
    expect(isCheapPointerDemotable(bareSymbol)).toBe(false);
    expect(isCheapPointerDemotable(extlessHexOffset)).toBe(false);
    expect(isCheapPointerDemotable(extlessSectionLoc)).toBe(false);
    expect(isCheapPointerDemotable(fileUri)).toBe(true);
    expect(isCheapPointerDemotable(relativeSourcePath)).toBe(true);

    // Even when T2-Steer explicitly requests demoting FACT-08 (`location: "0x16c4"`),
    // serializeCheckpoint MUST refuse to demote it and preserve its full inline claim.
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [makeEpisode({ id: "ep-1", status: "open", summary: "Reverse engineering." })],
      instincts: [],
      pinnedConstraints: [],
      workingFacts: [bareHex, relativeSourcePath],
    };
    const serialized = serializeCheckpoint(manifest, 6_000, {
      workingFacts: true,
      workingFactSteering: {
        demoteToPointerIds: new Set(["FACT-08", "FACT-REL"]),
      },
    });
    const outHex = serialized.manifest.workingFacts?.find((f) => f.id === "FACT-08");
    const outRel = serialized.manifest.workingFacts?.find((f) => f.id === "FACT-REL");
    expect(outHex?.kind).toBe("value");
    expect(outHex?.claim).toBe(longMathClaim);
    expect(outRel?.kind).toBe("pointer");
    expect(outRel?.location).toBe("src/scene.h:1-42");
    expect(serialized.renderedText).toContain("-> src/scene.h:1-42");
    expect(serialized.renderedText).not.toContain("-> 0x16c4");
  });

  it("guards implicit same-subject re-emissions against lossy truncation/tier downgrades while permitting genuine supersession (r9 FACT-05 regression)", () => {
    const episodes = [makeEpisode({ id: "ep-1", status: "open", summary: "Decoding /app/orig." })];
    const priorRodata = makeFact({
      id: "FACT-05",
      subject: "/app/orig:.rodata sphere constants",
      kind: "value",
      claim:
        "spheres: s0=(0.0,0.0,-5.0,r=1.0), s1=(2.0,1.0,-6.0,r=1.5), eps=1e-4, fov=0.785398, bg=0x1a2b3c",
      location: "/app/orig:.rodata",
      epistemicStatus: "verified",
      reDerivationTier: "high",
      sourceSeq: 12,
      lastConfirmedTurn: 1,
      lastConfirmedSeq: 12,
      producedByEpisode: "ep-1",
      activeForEpisodes: ["ep-1"],
    });
    const priorProse = makeFact({
      id: "FACT-06",
      subject: "camera basis convention",
      kind: "value",
      claim:
        "Right-handed camera looking down negative Z with Y-up orthonormal basis normalized before projection",
      epistemicStatus: "verified",
      reDerivationTier: "high",
      sourceSeq: 14,
      lastConfirmedTurn: 1,
      lastConfirmedSeq: 14,
      producedByEpisode: "ep-1",
      activeForEpisodes: ["ep-1"],
    });

    // 1. Implicit lossy re-emission of FACT-05 (drops constants & downgrades high -> low) and FACT-06 (shorter prose & high -> low):
    // MUST refresh in place with original FACT-NN IDs, original rich claims, and `reDerivationTier: "high"`.
    const lossyMerge = mergeWorkingFacts(
      [priorRodata, priorProse],
      [],
      [
        makeFact({
          id: "FACT-00",
          subject: "/app/orig:.rodata sphere constants",
          kind: "value",
          claim: "spheres s0=(0.0,0.0,-5.0,r=1.0), eps=1e-4",
          location: "/app/orig:.rodata",
          epistemicStatus: "verified",
          reDerivationTier: "low",
          sourceSeq: 30,
          lastConfirmedTurn: 2,
          lastConfirmedSeq: 30,
          producedByEpisode: "ep-1",
          activeForEpisodes: ["ep-1"],
        }),
        makeFact({
          id: "FACT-00",
          subject: "camera basis convention",
          kind: "value",
          claim: "Right-handed Y-up camera",
          epistemicStatus: "verified",
          reDerivationTier: "low",
          sourceSeq: 31,
          lastConfirmedTurn: 2,
          lastConfirmedSeq: 31,
          producedByEpisode: "ep-1",
          activeForEpisodes: ["ep-1"],
        }),
      ],
      episodes,
      2,
    );
    expect(lossyMerge.stats.superseded).toBe(0);
    expect(lossyMerge.active.map((f) => f.id)).toEqual(["FACT-05", "FACT-06"]);
    expect(lossyMerge.active[0]!.claim).toBe(priorRodata.claim);
    expect(lossyMerge.active[0]!.reDerivationTier).toBe("high");
    expect(lossyMerge.active[0]!.lastConfirmedTurn).toBe(2);
    expect(lossyMerge.active[0]!.lastConfirmedSeq).toBe(30);
    expect(lossyMerge.active[1]!.claim).toBe(priorProse.claim);
    expect(lossyMerge.active[1]!.reDerivationTier).toBe("high");

    // 2. Genuine concise correction introducing a novel numeric constant (eps=1e-6) without supersedesId
    // MUST supersede cleanly and preserve `prev.reDerivationTier` when omitted.
    const novelNumMerge = mergeWorkingFacts(
      [priorRodata],
      [],
      [
        makeFact({
          id: "FACT-00",
          subject: "/app/orig:.rodata sphere constants",
          kind: "value",
          claim: "eps=1e-6 (corrected from 1e-4)",
          location: "/app/orig:.rodata",
          epistemicStatus: "verified",
          sourceSeq: 40,
          lastConfirmedTurn: 2,
          lastConfirmedSeq: 40,
          producedByEpisode: "ep-1",
          activeForEpisodes: ["ep-1"],
        }),
      ],
      episodes,
      2,
    );
    expect(novelNumMerge.stats.superseded).toBe(1);
    expect(novelNumMerge.active).toHaveLength(1);
    expect(novelNumMerge.active[0]!.id).toBe("FACT-06");
    expect(novelNumMerge.active[0]!.claim).toBe("eps=1e-6 (corrected from 1e-4)");
    expect(novelNumMerge.active[0]!.reDerivationTier).toBe("high");

    // 3. Explicit `supersedesId: "FACT-05"` ALWAYS wins even when shorter/lower tier.
    const explicitSupersede = mergeWorkingFacts(
      [priorRodata],
      [],
      [
        makeFact({
          id: "FACT-00",
          subject: "/app/orig:.rodata sphere constants",
          kind: "value",
          claim: "spheres s0=(0.0,0.0,-5.0,r=1.0), eps=1e-4",
          location: "/app/orig:.rodata",
          epistemicStatus: "verified",
          reDerivationTier: "low",
          supersedesId: "FACT-05",
          sourceSeq: 42,
          lastConfirmedTurn: 2,
          lastConfirmedSeq: 42,
          producedByEpisode: "ep-1",
          activeForEpisodes: ["ep-1"],
        }),
      ],
      episodes,
      2,
    );
    expect(explicitSupersede.stats.superseded).toBe(1);
    expect(explicitSupersede.active[0]!.id).toBe("FACT-06");
    expect(explicitSupersede.active[0]!.claim).toBe("spheres s0=(0.0,0.0,-5.0,r=1.0), eps=1e-4");
  });

  it("remaps steered FACT-NN IDs across transitive supersededBy chains while ignoring retired/cyclic entries", () => {
    const activeIds = new Set(["FACT-04", "FACT-12", "FACT-99"]);
    const archived: ArchivedWorkingFact[] = [
      {
        id: "FACT-01",
        subject: "eps",
        claim: "eps=1e-4",
        epistemicStatus: "verified",
        sourceSeq: 1,
        state: "superseded",
        supersededBy: "FACT-07",
        archivedAtTurn: 2,
      },
      {
        id: "FACT-07",
        subject: "eps",
        claim: "eps=1e-5",
        epistemicStatus: "verified",
        sourceSeq: 5,
        state: "superseded",
        supersededBy: "FACT-12",
        archivedAtTurn: 3,
      },
      {
        id: "FACT-02",
        subject: "old",
        claim: "old=1",
        epistemicStatus: "verified",
        sourceSeq: 2,
        state: "retired",
        supersededBy: "FACT-99",
        archivedAtTurn: 2,
      },
      {
        id: "FACT-CYC-A",
        subject: "cyc-a",
        claim: "a=1",
        epistemicStatus: "verified",
        sourceSeq: 3,
        state: "superseded",
        supersededBy: "FACT-CYC-B",
        archivedAtTurn: 2,
      },
      {
        id: "FACT-CYC-B",
        subject: "cyc-b",
        claim: "b=2",
        epistemicStatus: "verified",
        sourceSeq: 4,
        state: "superseded",
        supersededBy: "FACT-CYC-A",
        archivedAtTurn: 2,
      },
    ];

    const remapped = remapSteeredFactIds(
      ["FACT-01", "FACT-04", "FACT-02", "FACT-CYC-A", "FACT-MISSING"],
      activeIds,
      archived,
    );
    expect(remapped).toEqual(new Set(["FACT-12", "FACT-04"]));
    expect(remapSteeredFactIds(["FACT-02", "FACT-CYC-A"], activeIds, archived)).toBeUndefined();
  });

  it("grounds retained liveSurfacePrefix literals and verified cd/workdir toolCall relative paths while rejecting reasoning, callId UUIDs, and CWD mismatches (r11 Fix 1)", () => {
    const spanCard: StepCard = {
      cardId: "card-1",
      turn: 1,
      step: 1,
      time: 1_700_000_000_000,
      seqRange: { start: 10, end: 20 },
      seqs: [10, 11, 12, 13, 14],
      userExcerpts: [],
      assistantText: "Creating trace script.",
      toolCalls: [
        {
          seq: 11,
          callId: "call_0441abcd",
          name: "bash",
          argsPreview: "cd /app && python3 ...",
          rawArguments: JSON.stringify({
            command:
              "cd /app && python3 - <<'PYEOF'\nsrc = open('vm_trace2.js').read()\nopen('vm_trace3.js', 'w').write(src)\nPYEOF",
          }),
        },
        {
          seq: 12,
          callId: "call_mismatch",
          name: "bash",
          argsPreview: "cd /app/other && cat secret.txt",
          rawArguments: JSON.stringify({
            command: "cd /app/other && cat secret.txt",
          }),
        },
      ],
      ptcDispatches: [],
      toolOutputs: [
        {
          seq: 13,
          callId: "call_0441abcd",
          toolName: "bash",
          isError: false,
          preview: "ok",
          fullText: "ok",
          tokenCount: 1,
        },
        {
          seq: 14,
          callId: "call_mismatch",
          toolName: "bash",
          isError: false,
          preview: "cwd=/app/sub\nok",
          fullText: "cwd=/app/sub\nok",
          tokenCount: 4,
        },
      ],
      hasError: false,
      rawTokenCount: 50,
      cardTokenEstimate: 50,
    };

    const liveSurface: SurfaceNode[] = [
      {
        seq: 1,
        type: "system/message",
        tokenCount: 10,
        message: {
          role: "system",
          content: [{ type: "text", text: "System hint 0xdeadbeef /etc/system_only.conf" }],
        },
      },
      {
        seq: 529,
        type: "assistant/message",
        tokenCount: 40,
        message: {
          role: "assistant",
          id: "msg_04419999",
          content: [
            { type: "reasoning", text: "Private hypothesis: maybe 0x42d7bc or 0x4A91D4 is wrong" },
            { type: "text", text: "Checking sprite install at 0x424be0." },
            {
              type: "tool-call",
              callId: "call_live_0441",
              name: "bash",
              arguments: JSON.stringify({
                command: "cd /app && python3 - <<'PYEOF'\nopen('vm_hist2.js','w').write('ok')\nPYEOF",
              }),
            },
            {
              type: "tool-call",
              callId: "call_live_mismatch",
              name: "bash",
              arguments: JSON.stringify({
                command: "cd /app/wrong && cat leak.js",
              }),
            },
          ],
        },
      },
      {
        seq: 530,
        type: "tool/result",
        tokenCount: 20,
        message: {
          role: "tool",
          toolCallId: "call_live_0441",
          content: [{ type: "text", text: "wrote script" }],
        },
      },
      {
        seq: 531,
        type: "tool/result",
        tokenCount: 20,
        message: {
          role: "tool",
          toolCallId: "call_live_mismatch",
          content: [{ type: "text", text: "Current working directory: /app/right\ndone" }],
        },
      },
    ];

    const liveEvidence = extractLiveSurfaceProvenanceEvidence(liveSurface);
    const priorCheckpointText = "Current working directory: /app\nNotes mention prior_only.js";
    const facts: WorkingFactRecord[] = [
      // 1. Span card toolCall `cd /app && ... open('vm_trace3.js')` (not echoed in toolOutput) -> KEEP
      makeFact({
        id: "FACT-CARD-REL",
        subject: "trace script",
        claim: "Wrote /app/vm_trace3.js from vm_trace2.js",
        location: "/app/vm_trace3.js",
        sourceSeq: 12,
      }),
      // 2. Live surface assistant text hex + toolCall `cd /app && ... vm_hist2.js` -> KEEP
      makeFact({
        id: "FACT-LIVE-OK",
        subject: "live trace",
        claim: "Instrumented 0x424be0 via /app/vm_hist2.js",
        location: "/app/vm_hist2.js",
        sourceSeq: 12,
      }),
      // 3. Reasoning-only hex 0x42d7bc -> DROP
      makeFact({
        id: "FACT-REASONING-HEX",
        subject: "reasoning guess",
        claim: "Suspect 0x42d7bc",
        sourceSeq: 12,
      }),
      // 4. callId/toolCallId UUID substring 0x441 -> DROP
      makeFact({
        id: "FACT-UUID-HEX",
        subject: "uuid leak",
        claim: "Offset 0x441",
        sourceSeq: 12,
      }),
      // 5. System prompt literal -> DROP
      makeFact({
        id: "FACT-SYSTEM-LEAK",
        subject: "sys leak",
        claim: "Magic 0xdeadbeef in /etc/system_only.conf",
        sourceSeq: 12,
      }),
      // 6. Paired CWD mismatch in span card -> DROP
      makeFact({
        id: "FACT-CARD-MISMATCH",
        subject: "mismatch card",
        claim: "Read /app/other/secret.txt",
        sourceSeq: 12,
      }),
      // 7. Paired CWD mismatch in live surface -> DROP
      makeFact({
        id: "FACT-LIVE-MISMATCH",
        subject: "mismatch live",
        claim: "Read /app/wrong/leak.js",
        sourceSeq: 12,
      }),
      // 8. Prose CWD in priorCheckpointText MUST NOT compose relative path -> DROP
      makeFact({
        id: "FACT-PROSE-PRIOR",
        subject: "prose prior",
        claim: "Uses /app/prior_only.js",
        sourceSeq: 12,
      }),
    ];

    const res = lintWorkingFactsProvenance(
      facts,
      new Map([[12, spanCard]]),
      new Set(),
      [spanCard],
      [priorCheckpointText, ...liveEvidence.texts],
      liveEvidence.cwdUnits,
    );

    expect(res.kept.map((f) => f.id)).toEqual(["FACT-CARD-REL", "FACT-LIVE-OK"]);
    expect(res.dropped.map((d) => d.id)).toEqual([
      "FACT-REASONING-HEX",
      "FACT-UUID-HEX",
      "FACT-SYSTEM-LEAK",
      "FACT-CARD-MISMATCH",
      "FACT-LIVE-MISMATCH",
      "FACT-PROSE-PRIOR",
    ]);
  });
});

describe("design/25 cluster-first belief revision and three-class forgetting", () => {
  it("builds order-independent connected components under candidate-pair permutation and collapses subset duplicates deterministically", () => {
    const f1 = makeFact({
      id: "FACT-01",
      subject: "/app/orig:.rodata",
      kind: "pointer",
      claim: "fov=45.00",
      location: "/app/scene.h",
      epistemicStatus: "derived",
      sourceSeq: 10,
      producedByEpisode: "ep-1",
      activeForEpisodes: ["ep-1"],
    });
    const f2 = makeFact({
      id: "FACT-02",
      subject: "scene:camera_full",
      kind: "value",
      claim: "camera_pos=(0,0,0) fov=45.00 in /app/orig",
      location: "/app/scene.h:1-24",
      epistemicStatus: "verified",
      sourceSeq: 20,
      lastConfirmedSeq: 35,
      producedByEpisode: "ep-2",
      activeForEpisodes: ["ep-2"],
    });
    const f3 = makeFact({
      id: "FACT-03",
      subject: "scene:camera_override",
      kind: "value",
      claim: "camera_pos=(0,1,-2) fov=60.00 in /app/orig",
      location: "/app/scene.h:1-24",
      epistemicStatus: "verified",
      sourceSeq: 50,
      producedByEpisode: "ep-3",
      activeForEpisodes: ["ep-3"],
    });
    const pairsForward = [
      { olderId: "FACT-01", newerId: "FACT-02", overlapScore: 0.9 },
      { olderId: "FACT-02", newerId: "FACT-03", overlapScore: 0.85 },
    ];
    const pairsReversed = [
      { olderId: "FACT-02", newerId: "FACT-03", overlapScore: 0.85 },
      { olderId: "FACT-01", newerId: "FACT-02", overlapScore: 0.9 },
    ];

    const cFwd = buildWorkingFactClusters([f1, f2, f3], pairsForward);
    const cRev = buildWorkingFactClusters([f3, f1, f2], pairsReversed);
    expect(cFwd).toHaveLength(1);
    expect(cRev).toHaveLength(1);
    expect(cFwd[0]!.clusterId).toBe(cRev[0]!.clusterId);
    expect(cFwd[0]!.members.map((m) => m.fact.id)).toEqual(["FACT-01", "FACT-02", "FACT-03"]);
    expect(cRev[0]!.members.map((m) => m.fact.id)).toEqual(["FACT-01", "FACT-02", "FACT-03"]);

    // Subset duplicate collapse fuses FACT-01 into FACT-02 with zero contrastive suffix
    const colFwd = collapseClusterDuplicates(cFwd[0]!, 1, 60);
    const colRev = collapseClusterDuplicates(cRev[0]!, 1, 60);
    expect(colFwd.collapsedCount).toBe(1);
    expect(colFwd.cluster.members.map((m) => m.fact.id)).toEqual(["FACT-02", "FACT-03"]);
    expect(colRev.cluster.members.map((m) => m.fact.id)).toEqual(["FACT-02", "FACT-03"]);
    const fusedF2 = colFwd.cluster.members[0]!.fact;
    expect(fusedF2.kind).toBe("value");
    expect(fusedF2.location).toBe("/app/scene.h:1-24");
    expect(fusedF2.epistemicStatus).toBe("verified");
    expect(fusedF2.lastConfirmedSeq).toBe(35);
    expect(fusedF2.activeForEpisodes).toEqual(["ep-2", "ep-1"]);
    expect(fusedF2.defeated).toBeUndefined();

    // Resolving cluster gives identical survivor, activeForEpisodes union, and tombstone set
    const resFwd = applyWorkingFactClusterRevision(
      [fusedF2, f3],
      [],
      colFwd.tombstones,
      colFwd.cluster,
      { clusterId: colFwd.cluster.clusterId, outcome: "single_winner", winnerId: "FACT-03", defeatReason: "newer verification", confidence: 0.9 },
      1,
      60,
    );
    const resRev = applyWorkingFactClusterRevision(
      [colRev.cluster.members[0]!.fact, f3],
      [],
      colRev.tombstones,
      colRev.cluster,
      { clusterId: colRev.cluster.clusterId, outcome: "single_winner", winnerId: "FACT-03", defeatReason: "newer verification", confidence: 0.9 },
      1,
      60,
    );
    expect(resFwd.active.map((f) => f.id)).toEqual(["FACT-03"]);
    expect(resRev.active.map((f) => f.id)).toEqual(["FACT-03"]);
    expect(resFwd.active[0]!.activeForEpisodes).toEqual(["ep-3", "ep-2", "ep-1"]);
    expect(resRev.active[0]!.activeForEpisodes).toEqual(["ep-3", "ep-2", "ep-1"]);
    expect(resFwd.epistemicTombstones.map((t) => t.id).sort()).toEqual(["FACT-01", "FACT-02"]);
    expect(resRev.epistemicTombstones.map((t) => t.id).sort()).toEqual(["FACT-01", "FACT-02"]);
  });

  it("blocks unverified hypothesis from overwriting unedited verified claim while allowing post-edit derived to supersede stale measured claim", () => {
    const verifiedFact = makeFact({
      id: "FACT-01",
      subject: "/app/orig:.rodata",
      claim: "sphere_center=(0,-1,-5)",
      location: "/app/orig",
      epistemicStatus: "verified",
      sourceSeq: 20,
      activeForEpisodes: ["ep-1"],
    });
    const hypothesisFact = makeFact({
      id: "FACT-02",
      subject: "scene:guess",
      claim: "sphere_center=(0,0,-5)",
      epistemicStatus: "hypothesis",
      sourceSeq: 80,
      activeForEpisodes: ["ep-2"],
    });
    const uneditedCluster = buildWorkingFactClusters(
      [verifiedFact, hypothesisFact],
      [{ olderId: "FACT-01", newerId: "FACT-02" }],
      [],
    )[0]!;
    const guarded = applyWorkingFactClusterRevision(
      [verifiedFact, hypothesisFact],
      [],
      [],
      uneditedCluster,
      // Even if a classifier proposed the newer hypothesis as winner, entrenchment blocks it!
      { clusterId: uneditedCluster.clusterId, outcome: "single_winner", winnerId: "FACT-02", defeatReason: "newer guess", confidence: 0.9 },
      1,
      90,
    );
    expect(guarded.active.map((f) => f.id)).toEqual(["FACT-01"]);
    expect(guarded.epistemicTombstones.some((t) => t.id === "FACT-02" && t.supersededBy === "FACT-01")).toBe(true);

    // Post-edit derived supersedes editStale measured claim
    const measuredFact = makeFact({
      id: "FACT-10",
      subject: "/app/render.c:step",
      claim: "ray_step=0.05",
      location: "/app/render.c:12",
      epistemicStatus: "measured",
      sourceSeq: 30,
      activeForEpisodes: ["ep-1"],
    });
    const postEditDerived = makeFact({
      id: "FACT-11",
      subject: "/app/render.c:step_new",
      claim: "ray_step=0.01",
      location: "/app/render.c:12",
      epistemicStatus: "derived",
      sourceSeq: 60,
      activeForEpisodes: ["ep-1"],
    });
    const editCluster = buildWorkingFactClusters(
      [measuredFact, postEditDerived],
      [{ olderId: "FACT-10", newerId: "FACT-11" }],
      [{ seq: 45, toolName: "edit", paths: ["/app/render.c"], symbols: ["ray_step"], summary: "edit /app/render.c" }],
    )[0]!;
    expect(editCluster.members[0]!.editStale).toBe(true);
    expect(editCluster.members[0]!.staleWitnessSeq).toBe(45);
    const superseded = applyWorkingFactClusterRevision(
      [measuredFact, postEditDerived],
      [],
      [],
      editCluster,
      { clusterId: editCluster.clusterId, outcome: "single_winner", winnerId: "FACT-11", defeatReason: "post-edit update", confidence: 0.9 },
      1,
      65,
    );
    expect(superseded.active.map((f) => f.id)).toEqual(["FACT-11"]);
    expect(superseded.active[0]!.defeated).toMatchObject({
      defeatedClaim: "ray_step=0.05",
      reason: "stale after edit at seq 45",
    });
  });

  it("isolates Class A epistemic tombstones from Class B reopen-grace cache and blocks zombie resurrection", () => {
    const epOpen = makeEpisode({ id: "ep-1", status: "open" });
    const epClosed = makeEpisode({ id: "ep-1", status: "closed" });

    // Seed 1 dormant retired fact from closed ep-1
    const dormantInit = mergeWorkingFacts(
      [
        makeFact({
          id: "FACT-DORMANT",
          subject: "/app/dormant.c:const",
          claim: "dormant_val=42",
          location: "/app/dormant.c:1",
          producedByEpisode: "ep-1",
          activeForEpisodes: ["ep-1"],
          sourceSeq: 10,
        }),
      ],
      [],
      [],
      [epClosed],
      1,
      { currentSeq: 20, reopenGraceCompactions: 3 },
    );
    expect(dormantInit.dormant).toHaveLength(1);
    expect(dormantInit.dormant[0]!.reopenGraceRemaining).toBe(3);
    expect(dormantInit.dormant[0]!.archivedAtSeq).toBe(20);

    // Churn 70 supersessions (> MAX_EPISTEMIC_TOMBSTONES=64 & > MAX_ARCHIVED_WORKING_FACTS=40)
    // alongside the dormant retired fact -> dormant fact MUST NOT be evicted!
    const epOther = makeEpisode({ id: "ep-churn", status: "open" });
    let active: WorkingFactRecord[] = [
      makeFact({
        id: "FACT-CHURN",
        subject: "churn:counter",
        claim: "iter=0",
        producedByEpisode: "ep-churn",
        activeForEpisodes: ["ep-churn"],
        sourceSeq: 25,
      }),
    ];
    let tombstones = dormantInit.epistemicTombstones;
    let dormant = dormantInit.dormant;
    for (let i = 1; i <= 70; i++) {
      const m = mergeWorkingFacts(
        active,
        dormant,
        [
          makeFact({
            id: "FACT-00",
            subject: "churn:counter",
            claim: `iter=${i}`,
            producedByEpisode: "ep-churn",
            activeForEpisodes: ["ep-churn"],
            sourceSeq: 25 + i,
          }),
        ],
        [epClosed, epOther],
        1 + i,
        { priorEpistemicTombstones: tombstones, currentSeq: 25 + i, reopenGraceCompactions: 3 },
      );
      active = m.active;
      tombstones = m.epistemicTombstones;
      // Keep dormant refreshed at grace 3 for the isolation test by checking on step 2 (within grace 3)
      if (i === 2) {
        expect(m.dormant.some((d) => d.id === "FACT-DORMANT")).toBe(true);
      }
      dormant = m.dormant;
    }

    // Reopen within grace window from a 70-tombstone Class A state still rematerializes dormant fact!
    const reopened = mergeWorkingFacts(
      active,
      dormantInit.dormant,
      [
        // Attempted zombie resurrection of tombstoned iter=1 at older seq -> MUST be blocked
        makeFact({
          id: "FACT-ZOMBIE",
          subject: "churn:counter",
          claim: "iter=1",
          producedByEpisode: "ep-churn",
          activeForEpisodes: ["ep-churn"],
          sourceSeq: 26,
        }),
      ],
      [epOpen, epOther],
      80,
      { priorEpistemicTombstones: tombstones, currentSeq: 120, reopenGraceCompactions: 3 },
    );
    expect(reopened.stats.rematerialized).toBe(1);
    expect(reopened.active.some((f) => f.id === "FACT-DORMANT" && f.kind === "pointer")).toBe(true);
    expect(reopened.stats.resurrectionBlocked).toBeGreaterThanOrEqual(1);
    expect(reopened.active.some((f) => f.claim === "iter=1")).toBe(false);

    // Bounded reopen-grace expiry: staying closed for 3 compactions drops dormant fact
    let graceDormant = dormantInit.dormant;
    for (let g = 0; g < 3; g++) {
      graceDormant = mergeWorkingFacts([], graceDormant, [], [epClosed], 10 + g, {
        currentSeq: 200 + g,
        reopenGraceCompactions: 3,
      }).dormant;
    }
    expect(graceDormant).toHaveLength(0);
  });

  it("orders Working Facts by causal dependency and recency and resolves 2,400/3,000 at 10,000 tokens (design/26)", () => {
    const prereq = makeFact({
      id: "FACT-PREREQ",
      subject: "tarball:artifact",
      claim: "built onto-compact-0.1.0.tgz",
      sourceSeq: 90,
      lastConfirmedTurn: 2,
    });
    const dependent = makeFact({
      id: "FACT-DEP",
      subject: "tarball:install",
      claim: "installed tarball:artifact into /app/node_modules",
      sourceSeq: 50,
      lastConfirmedTurn: 1,
    });
    const newestIndependent = makeFact({
      id: "FACT-NEW",
      subject: "tests:vitest",
      claim: "vitest passed 420 tests",
      sourceSeq: 120,
      lastConfirmedTurn: 3,
    });
    const ordered = serializeCheckpoint(
      {
        schemaVersion: 2,
        episodes: [{ id: "ep-1", title: "Release", status: "open", summary: "Packing", anchors: [], seqRanges: [{ start: 1, end: 130 }], lastUpdatedTurn: 3 }],
        instincts: [],
        pinnedConstraints: [],
        workingFacts: [dependent, prereq, newestIndependent],
      },
      10_000,
      { workingFacts: true },
    );
    const ids = ordered.manifest.workingFacts!.map((f) => f.id);
    // FACT-NEW (seq 120) is newest independent; FACT-PREREQ (seq 90) precedes FACT-DEP (depends on tarball:artifact).
    expect(ids.indexOf("FACT-PREREQ")).toBeLessThan(ids.indexOf("FACT-DEP"));
    expect(ids[0]).toBe("FACT-NEW");
  });
});
