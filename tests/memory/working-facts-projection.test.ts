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
  findWorkingFactCandidatePairs,
  instinctSeverityScore,
  isCheapPointerDemotable,
  lintWorkingFactsProvenance,
  mergeWorkingFacts,
  parseCheckpoint,
  rankWorkingFactsBySalience,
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
});
