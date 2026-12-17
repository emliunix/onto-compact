import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  allocateNonCollidingInstinctId,
  assertShrinkInvariant,
  buildManifestJournalRecord,
  DEFAULT_MAX_EPISODES,
  decayClosedSummary,
  deduplicateBullets,
  extractDistinctiveLiterals,
  extractObservedStateNow,
  extractScopeKeys,
  filterStaleCrossEpisodeDependencies,
  mergeAndEnforceInstinctCap,
  mergeEpisodes,
  mergeInstinctPair,
  orderAnchorsByDistinctiveness,
  parseCheckpoint,
  pruneCompletedNextSteps,
  scopeKeyRelation,
  selectDistinctiveAnchors,
  serializeCheckpoint,
  shortenDigestTokens,
  ShrinkInvariantError,
} from "../../src/memory/index.js";
import { estimateFramedSummaryTokens, trimAtBoundary } from "../../src/projection/tokens.js";
import type {
  CheckpointManifest,
  EpisodeRecord,
  InstinctRecord,
  SupersessionDecision,
  WorkingFactRecord,
} from "../../src/types.js";

const BASELINE_SUMMARY_PATH = path.resolve(
  process.cwd(),
  "worklog/evidence/ac193334/baseline-summary.json",
);

describe("checkpoint", () => {
  it("round-trips a manifest-free <compacted-summary> against its out-of-band slim manifest v2 (zero prose duplication)", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        {
          id: "ep-17",
          title: "Task #17 Telegram Polling Recovery",
          status: "open",
          summary: "Fixed polling teardown with commits 72ed403 and 88408a5.\nAwaiting independent review before live install.",
          anchors: ["72ed403", "88408a5", "/tmp/systemf-task-17"],
          seqRanges: [{ start: 2081, end: 3165 }],
          lastUpdatedTurn: 13,
        },
      ],
      instincts: [
        {
          id: "INST-01",
          trigger: "Running pytest in /tmp/systemf-task-17",
          reflex: "Invoke .venv/bin/python directly; never run uv run",
          why: "uv run silently downgrades ptb 22.8 back to lockfile 22.7",
          scope: "repo/env",
          anchorSeq: 2542,
          lastConfirmedTurn: 12,
          category: "repo_harness_trap",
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
      activeNextSteps: ["Wait for GLM-Ali review on #17"],
    };

    const serialized = serializeCheckpoint(manifest);
    expect(serialized.renderedText).toContain("<compacted-summary>");
    expect(serialized.renderedText).toContain("## Session Intent");
    expect(serialized.renderedText).toContain("## Standing Constraints");
    expect(serialized.renderedText).toContain("### Pinned Constraints");
    expect(serialized.renderedText).toContain("### Active Instincts");
    expect(serialized.renderedText).toContain("## Current State");
    expect(serialized.renderedText).toContain("### Episodes");
    expect(serialized.renderedText).toContain("## Next Steps");
    // Macro-frame ordering: Session Intent -> Standing Constraints -> Current State -> Next Steps
    const iIntent = serialized.renderedText.indexOf("## Session Intent");
    const iStanding = serialized.renderedText.indexOf("## Standing Constraints");
    const iCurrent = serialized.renderedText.indexOf("## Current State");
    const iNext = serialized.renderedText.indexOf("## Next Steps");
    expect(iIntent).toBeGreaterThan(-1);
    expect(iIntent).toBeLessThan(iStanding);
    expect(iStanding).toBeLessThan(iCurrent);
    expect(iCurrent).toBeLessThan(iNext);
    // The manifest left the checkpoint: no machine-readable block in the reader-facing text.
    expect(serialized.renderedText).not.toContain("onto-compact-manifest");
    expect(serialized.renderedText).not.toContain("schemaVersion");

    // The out-of-band artifact carries metadata ONLY (no duplicated prose, anchors, or instinct text).
    const rawManifestJson = JSON.stringify(serialized.manifestArtifact);
    expect(serialized.manifestArtifact.schemaVersion).toBe(2);
    expect(rawManifestJson).toContain('"schemaVersion":2');
    expect(rawManifestJson).not.toContain("Fixed polling teardown");
    expect(rawManifestJson).not.toContain("silently downgrades");
    expect(rawManifestJson).not.toContain("Commit/push only when asked");
    expect(rawManifestJson).not.toContain("/tmp/systemf-task-17");

    const parsed = parseCheckpoint(serialized.renderedText, {
      manifest: serialized.manifestArtifact,
    });
    expect(parsed.isLegacyFallback).toBe(false);
    expect(parsed.manifestSource).toBe("journal");
    expect(parsed.manifest.schemaVersion).toBe(2);
    expect(parsed.manifest.episodes).toEqual(manifest.episodes);
    expect(parsed.manifest.instincts).toEqual(manifest.instincts);
    expect(parsed.manifest.pinnedConstraints).toEqual(manifest.pinnedConstraints);
    expect(parsed.manifest.crossEpisodeDependencies).toEqual(manifest.crossEpisodeDependencies);
    expect(parsed.manifest.activeNextSteps).toEqual(manifest.activeNextSteps);

    // The journal record the live plugin commits carries exactly the same payload.
    const record = buildManifestJournalRecord(serialized.manifestArtifact);
    expect(record.type).toBe("plugin:onto-compact/manifest");
    expect(parseCheckpoint(serialized.renderedText, { manifest: record }).manifest).toEqual(
      parsed.manifest,
    );

    // A legacy / foreign checkpoint that still embeds the block parses unchanged, and the
    // out-of-band manifest wins whenever both are present.
    const legacyText = [
      serialized.renderedText.replace("</compacted-summary>", ""),
      "```json onto-compact-manifest",
      JSON.stringify(serialized.slimManifest),
      "```",
      "</compacted-summary>",
    ].join("\n");
    const embedded = parseCheckpoint(legacyText);
    expect(embedded.isLegacyFallback).toBe(false);
    expect(embedded.manifestSource).toBe("embedded");
    expect(embedded.manifest.instincts).toEqual(manifest.instincts);
    expect(parseCheckpoint(legacyText, { manifest: serialized.manifestArtifact }).manifestSource).toBe(
      "journal",
    );

    // An unusable out-of-band manifest never throws and never silently wins.
    const corrupt = parseCheckpoint(legacyText, { manifest: { schemaVersion: 9 } });
    expect(corrupt.manifestCorrupt).toBe(true);
    expect(corrupt.manifestSource).toBe("embedded");
  });

  it("falls back cleanly without throwing on corrupt or truncated manifest JSON", () => {
    const corrupt = [
      "<compacted-summary>",
      "## Episodes & Active State",
      "Work in progress on commit 88408a5 in /tmp/worktree-17.",
      "```json onto-compact-manifest",
      '{"schemaVersion":2,"episodes":[{"id":"ep-1"',
      "```",
      "</compacted-summary>",
    ].join("\n");

    const parsed = parseCheckpoint(corrupt);
    expect(parsed.isLegacyFallback).toBe(true);
    expect(parsed.manifestCorrupt).toBe(true);
    expect(parsed.manifestSource).toBe("legacy-fallback");
    expect(parsed.manifest.episodes).toHaveLength(1);
    expect(parsed.manifest.episodes[0]!.summary).toContain("88408a5");
  });

  it("falls back cleanly when given a legacy dsh-compaction-basic summary without a manifest", () => {
    const legacyText = existsSync(BASELINE_SUMMARY_PATH)
      ? (() => {
          const j = JSON.parse(readFileSync(BASELINE_SUMMARY_PATH, "utf8")) as {
            compactionSummaryEvent?: { summary?: Array<{ text?: string }> };
            summaryText?: string;
          };
          return (
            j.summaryText ??
            j.compactionSummaryEvent?.summary?.map((b) => b.text ?? "").join("\n") ??
            "Legacy summary mentioning commit 88408a5 and /tmp/systemf-task-17."
          );
        })()
      : "Legacy summary mentioning commit 88408a5 and /tmp/systemf-task-17.";

    const parsed = parseCheckpoint(legacyText);
    expect(parsed.isLegacyFallback).toBe(true);
    expect(parsed.manifestSource).toBe("legacy-fallback");
    expect(parsed.manifest.episodes).toHaveLength(1);
    expect(parsed.manifest.episodes[0]!.id).toBe("legacy-prior-summary");
    expect(parsed.manifest.episodes[0]!.status).toBe("open");
    expect(parsed.manifest.instincts).toEqual([]);
  });

  it("decays closed episodes to 2-line stubs and cleanly reopens closed -> reopened episodes", () => {
    const prior: EpisodeRecord[] = [
      {
        id: "ep-old",
        title: "Old Closed Episode",
        status: "open",
        summary: "Line 1 summary\nLine 2 detail\nLine 3 more detail\nLine 4 extra detail",
        anchors: ["sha1111", "sha2222"],
        seqRanges: [{ start: 10, end: 100 }],
        lastUpdatedTurn: 3,
      },
      {
        id: "ep-reopen",
        title: "Previously Closed Task",
        status: "closed",
        summary: "Initial work done.\n[Closed stub — drill-down seqs: 110..200]",
        anchors: ["abc1234"],
        seqRanges: [{ start: 110, end: 200 }],
        lastUpdatedTurn: 5,
      },
    ];

    const incoming: EpisodeRecord[] = [
      {
        id: "ep-reopen",
        title: "Previously Closed Task",
        status: "open",
        summary: "Follow-up bug found in turn 12; patch applied.",
        anchors: ["def5678"],
        seqRanges: [{ start: 500, end: 560 }],
        lastUpdatedTurn: 12,
      },
    ];

    const merged = mergeEpisodes(
      prior,
      incoming,
      [
        { id: "ep-old", status: "closed" },
        { id: "ep-reopen", status: "reopened" },
      ],
      12,
    );

    const oldEp = merged.find((e) => e.id === "ep-old")!;
    expect(oldEp.status).toBe("closed");
    expect(oldEp.summary.split("\n")).toHaveLength(2);
    expect(oldEp.summary).toContain("10..100");

    const reopened = merged.find((e) => e.id === "ep-reopen")!;
    expect(reopened.status).toBe("open");
    expect(reopened.anchors).toEqual(["abc1234", "def5678"]);
    expect(reopened.seqRanges).toEqual([
      { start: 110, end: 200 },
      { start: 500, end: 560 },
    ]);
  });

  it("handles 3-way supersession (still_valid, narrowed, superseded) and strict cap eviction priority", () => {
    const prior: InstinctRecord[] = [
      {
        id: "I-OBS",
        trigger: "Old broken workaround for API v1",
        reflex: "Sleep 5s between calls",
        why: "Rate limiter bug in v1",
        scope: "session",
        anchorSeq: 50,
        lastConfirmedTurn: 2,
      },
      {
        id: "I-NARROW",
        trigger: "Running git submodule update",
        reflex: "Never run submodule update anywhere",
        why: "Missing local commits",
        scope: "repo/env",
        anchorSeq: 80,
        lastConfirmedTurn: 4,
      },
      {
        id: "I-USER",
        trigger: "Responding to owner",
        reflex: "Match owner language in thread",
        why: "Owner writes English despite zh profile",
        scope: "user",
        anchorSeq: 120,
        lastConfirmedTurn: 1,
      },
      {
        id: "I-PROV",
        trigger: "Unanchored provisional guess",
        reflex: "Maybe check cache headers",
        why: "Pass 3 hunch",
        scope: "user",
        provisional: true,
        lastConfirmedTurn: 99,
      },
      {
        id: "I-SESS-OLD",
        trigger: "Old session scratch quirk",
        reflex: "Check /tmp/foo",
        why: "Temporary file",
        scope: "session",
        anchorSeq: 90,
        lastConfirmedTurn: 1,
      },
    ];

    const decisions: SupersessionDecision[] = [
      { instinctId: "I-OBS", verdict: "superseded", confidence: 0.95 },
      {
        instinctId: "I-NARROW",
        verdict: "narrowed",
        confidence: 0.88,
        refinedTrigger: "Creating linked worktrees of systemf with bub submodule",
        refinedReflex: "Use .git/modules/bub worktree add; upstream repos without local commits are fine",
        refinedWhy: "Only local tape_exp commits are missing from GitHub origin",
      },
      { instinctId: "I-USER", verdict: "still_valid", confidence: 0.97 },
      { instinctId: "I-PROV", verdict: "still_valid", confidence: 0.8 },
      { instinctId: "I-SESS-OLD", verdict: "still_valid", confidence: 0.8 },
    ];

    // Add 3 more instincts with maxInstincts = 5 -> must evict I-PROV first, then I-SESS-OLD!
    const incoming: InstinctRecord[] = [
      {
        id: "I-NEW-1",
        trigger: "Editing files via tools.edit",
        reflex: "Re-read exact lines first",
        why: "old_string match fails from memory",
        scope: "repo/env",
        anchorSeq: 400,
        lastConfirmedTurn: 10,
      },
      {
        id: "I-NEW-2",
        trigger: "Logging task exception in loguru",
        reflex: "Use logger.opt(exception=err)",
        why: "exc_info is ignored outside except block",
        scope: "repo/env",
        anchorSeq: 410,
        lastConfirmedTurn: 11,
      },
      {
        id: "I-NEW-3",
        trigger: "Fresh session note",
        reflex: "Check status twice",
        why: "Recent flake",
        scope: "session",
        anchorSeq: 420,
        lastConfirmedTurn: 12,
      },
    ];

    const result = mergeAndEnforceInstinctCap(prior, incoming, decisions, 5);
    expect(result.supersededIds).toEqual(["I-OBS"]);
    expect(result.active).toHaveLength(5);

    // Narrowed instinct was refined, NOT dropped
    const narrowed = result.active.find((i) => i.id === "I-NARROW");
    expect(narrowed).toBeDefined();
    expect(narrowed!.reflex).toContain(".git/modules/bub");

    // Eviction strictly removed provisional first, then oldest session; kept user & repo/env!
    expect(result.evicted.map((e) => e.id)).toEqual(["I-PROV", "I-SESS-OLD"]);
    expect(result.active.some((i) => i.id === "I-USER")).toBe(true);
    expect(result.active.some((i) => i.id === "I-NEW-1")).toBe(true);
    expect(result.active.some((i) => i.id === "I-NEW-2")).toBe(true);
  });

  it("enforces strict shrink invariant (framedSummaryTokenCount < shadowedRouteTokenCount)", () => {
    expect(() => assertShrinkInvariant(1000, 1001)).not.toThrow();
    expect(() => assertShrinkInvariant(1000, 1000)).toThrow(ShrinkInvariantError);
    expect(() => assertShrinkInvariant(1500, 1000)).toThrow(ShrinkInvariantError);
  });

  it("guarantees serialized checkpoint stays within <= 6,000-token budget even with dense manifests", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 1,
      episodes: Array.from({ length: 8 }, (_, i) => ({
        id: `ep-${i + 1}`,
        title: `Episode ${i + 1} Detailed Title`,
        status: i < 5 ? ("closed" as const) : ("open" as const),
        summary: `Detailed narrative for episode ${i + 1}. `.repeat(35),
        anchors: Array.from({ length: 18 }, (_, j) => `anchor-${i}-${j}-88408a56e51cbb18`),
        seqRanges: [{ start: i * 100 + 1, end: i * 100 + 99 }],
        lastUpdatedTurn: i + 1,
      })),
      instincts: Array.from({ length: 25 }, (_, i) => ({
        id: `INST-${i + 1}`,
        trigger: `When performing intricate engineering workflow step number ${i + 1} in repo`,
        reflex: `Always apply precise mitigation strategy ${i + 1} and verify invariants explicitly`,
        why: `Because skipping check ${i + 1} silently corrupts downstream state or downgrades dependencies`,
        scope: i % 3 === 0 ? ("user" as const) : i % 3 === 1 ? ("repo/env" as const) : ("session" as const),
        anchorSeq: 100 + i * 10,
        lastConfirmedTurn: i + 1,
      })),
      pinnedConstraints: Array.from({ length: 8 }, (_, i) => ({
        id: `PIN-${i + 1}`,
        cardId: `T01-S0${i + 1}`,
        seq: 50 + i,
        probability: 0.92,
        text: `Verbatim owner directive #${i + 1}: `.repeat(25),
        tokenCount: 150,
        truncated: false,
      })),
    };

    const serialized = serializeCheckpoint(manifest, 6_000);
    expect(serialized.tokenCount).toBeLessThanOrEqual(6_000);
    // The cap is content-only: the out-of-band manifest is measured but never spends it.
    expect(serialized.tokenBreakdown?.manifest).toBeLessThan(1_000);
    expect(serialized.tokenBreakdown!.total).toBe(serialized.tokenCount);
    // `total` prices the reader-facing text exactly, manifest excluded.
    expect(serialized.tokenBreakdown!.total).toBe(
      estimateFramedSummaryTokens(serialized.renderedText),
    );
    const reparsed = parseCheckpoint(serialized.renderedText, {
      manifest: serialized.manifestArtifact,
    });
    expect(reparsed.isLegacyFallback).toBe(false);
    expect(reparsed.manifest.schemaVersion).toBe(2);
  });

  it("trims closed-episode stubs and dense fields on clean word/sentence boundaries (zero mid-word cutoffs) and deduplicates bullets", () => {
    const longSummary =
      "Completed initial workspace setup and recorded local memory and notes files across the repository. " +
      "Verified all diagnostic helper commands and spawned background verification subagents before handing off to review.";
    const stub = decayClosedSummary(longSummary, [{ start: 10, end: 180 }], 125);
    const firstLine = stub.split("\n")[0]!;
    expect(firstLine.length).toBeLessThanOrEqual(125);
    // Clean sentence boundary ends with '.' and never truncates mid-word like 'fi' or 'subag'
    expect(firstLine).toBe(
      "Completed initial workspace setup and recorded local memory and notes files across the repository.",
    );
    expect(stub).toContain("[Closed stub — drill-down seqs: 10..180]");

    const wordTrimmed = trimAtBoundary(
      "Investigated asynchronous connection teardown behavior across concurrent subagent workers in isolation",
      60,
    );
    expect(wordTrimmed.length).toBeLessThanOrEqual(60);
    expect(wordTrimmed.endsWith("…")).toBe(true);
    // The token immediately before '…' must be a complete word from the source string
    const lastWord = wordTrimmed.slice(0, -1).split(/\s+/).pop()!;
    expect(
      "Investigated asynchronous connection teardown behavior across concurrent subagent workers in isolation"
        .split(/\s+/),
    ).toContain(lastWord);

    const deduped = deduplicateBullets([
      "Task B reuses /tmp/task-a/.venv/bin/python so /tmp/task-a must stay until Task B finishes.",
      "Task B reuses /tmp/task-a/.venv/bin/python so /tmp/task-a must stay until Task B finishes!",
      "Task A waits on independent review and explicit owner approval.",
    ]);
    expect(deduped).toHaveLength(2);
  });

  it("boilerplate eliminates in full before any instinct core is truncated (INV-06 ordering)", () => {
    // ws6 regression shape: long cores + full lifecycle boilerplate. Under budget pressure the
    // cores must survive UNTRUNCATED while recheckWhen drops, appliesWhile tightens then drops,
    // and eviction runs — the old order truncated cores first and left boilerplate intact.
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: Array.from({ length: 4 }, (_, i) => ({
        id: `ep-${i + 1}`,
        title: `Episode ${i + 1}`,
        status: "closed" as const,
        summary: `closed narrative padding ${i + 1} `.repeat(30),
        anchors: [`/tmp/worktree-${i}`],
        seqRanges: [{ start: i * 100 + 1, end: i * 100 + 50 }],
        lastUpdatedTurn: i + 1,
      })),
      instincts: Array.from({ length: 9 }, (_, i) => ({
        id: `INST-${i + 1}`,
        trigger:
          `Verifying claim number ${i + 1} inside the scoped worktree /tmp/task-worktree-${i} ` +
          `while the host gate on this box still applies`,
        reflex:
          `Check the claim at the commit it names and state the population over which the count ` +
          `was taken before reporting number ${i + 1} back to the owning channel thread`,
        why: `tree/line-object mismatches mislead reviewers in this repo harness ${i + 1}`,
        scope: "user" as const,
        anchorSeq: 100 + i * 10,
        lastConfirmedTurn: i + 1,
        appliesWhile: "the server norms still apply and nothing has superseded the verification discipline",
        recheckWhen: "owner or leads supersede the norm",
        narrowedCount: 1,
        evidenceSeqs: [150],
      })),
      pinnedConstraints: [],
    };

    // The cap is content-only (the manifest is out-of-band), so pressure starts lower.
    const s = serializeCheckpoint(manifest, 1_200);
    expect(s.tokenCount).toBeLessThanOrEqual(1_200);

    for (const inst of s.manifest.instincts) {
      // No core truncation anywhere: the ellipsis never lands inside a surviving core.
      expect(inst.trigger).not.toMatch(/(…|\.\.\.)\s*$/);
      expect(inst.reflex).not.toMatch(/(…|\.\.\.)\s*$/);
      // Full boilerplate elimination precedes cores: release conditions and premises are gone.
      expect(inst.recheckWhen).toBeUndefined();
      expect(inst.appliesWhile).toBeUndefined();
    }
    // Cores that survive are the complete sentences the author wrote.
    for (const inst of s.manifest.instincts) {
      expect(inst.trigger).toContain("/tmp/task-worktree-");
      expect(inst.reflex).toContain("state the population");
    }
    const parsed = parseCheckpoint(s.renderedText, { manifest: s.manifestArtifact });
    expect(parsed.isLegacyFallback).toBe(false);
  });

  it("budget trim order: closed narrative yields first (the manifest is out-of-band), then boilerplate and open narrative, before any core reflex or episode header line", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: Array.from({ length: 6 }, (_, i) => ({
        id: `ep-${i + 1}`,
        title: `Episode ${i + 1} with a fairly descriptive title line`,
        status: i < 4 ? ("closed" as const) : ("open" as const),
        summary: `Narrative prose padding for episode ${i + 1} that carries no irreplaceable directive. `.repeat(18),
        anchors: [
          `c8f311ec45564c121df4c0d2db824c2c73f2c719-${i}`,
          `/tmp/worktree-${i}`,
        ],
        seqRanges: [
          { start: i * 400 + 1, end: i * 400 + 120 },
          { start: i * 400 + 200, end: i * 400 + 320 },
        ],
        lastUpdatedTurn: i + 1,
      })),
      instincts: Array.from({ length: 10 }, (_, i) => ({
        id: `INST-${i + 1}`,
        trigger: `Handling scoped engineering workflow number ${i + 1} inside the active worktree`,
        reflex: `Apply the exact recorded mitigation ${i + 1} and verify before continuing`,
        why: `skipping mitigation ${i + 1} silently corrupts downstream state in this repo harness`,
        scope: "user" as const,
        anchorSeq: 100 + i * 10,
        lastConfirmedTurn: i + 1,
        appliesWhile: "the lockfile still pins the old dependency version inside this worktree and nothing replaced it",
        recheckWhen: "the lockfile is bumped or the worktree is recreated",
        narrowedCount: 2,
        evidenceSeqs: [150, 160],
      })),
      pinnedConstraints: [],
      supersededInstincts: Array.from({ length: 6 }, (_, i) => ({
        id: `INST-OLD-${i}`,
        trigger: `retired rule ${i}`,
        supersededAtTurn: 3,
      })),
    };

    const s = serializeCheckpoint(manifest, 3_000);
    expect(s.tokenCount).toBeLessThanOrEqual(3_000);

    // No manifest in the reader-facing text at all — the whole cap is content.
    expect(s.renderedText).not.toContain("onto-compact-manifest");

    // Audit-only metadata is out-of-band, so it no longer yields to the budget: it survives
    // intact in the artifact (dropping it would weaken the cross-compaction resurrection guard).
    const raw = JSON.stringify(s.manifestArtifact);
    expect(raw).toContain("supersededInstincts");
    expect(raw).toContain('"narrowedCount":2');
    expect(raw).toContain('"evidenceSeqs":[150,160]');
    // The slim manifest never duplicates the title/seqRanges already carried by the body header.
    expect(raw).not.toContain('"seqRanges"');
    expect(raw).not.toContain('"title"');

    // Closed episodes yield their narrative first: only stub lines remain under pressure.
    for (let i = 0; i < 4; i++) {
      expect(s.renderedText).toContain(`### ep-${i + 1} `);
    }
    expect(s.renderedText).toContain("[Closed stub — drill-down seqs:");

    // Every instinct core reflex survives at the cap; nothing trims cores before prose.
    for (let i = 0; i < 10; i++) {
      expect(s.renderedText).toContain(`INST-${i + 1} [user; seq`);
    }

    // Long digests are collapsed to lookup-width prefixes, never sliced mid-token.
    expect(s.renderedText).toContain("c8f311ec4556");
    expect(s.renderedText).not.toContain("c8f311ec45564c121df4c0d2db824c2c73f2c719");

    // Per-segment diagnostics are measured and reported.
    expect(s.tokenBreakdown).toBeDefined();
    expect(s.tokenBreakdown!.total).toBe(s.tokenCount);
    expect(s.tokenBreakdown!.manifest).toBeLessThan(1_000);

    // The trimmed output still parses as a v2 checkpoint (round-trip stays total).
    const parsed = parseCheckpoint(s.renderedText, { manifest: s.manifestArtifact });
    expect(parsed.isLegacyFallback).toBe(false);
    expect(parsed.manifest.episodes).toHaveLength(6);
    expect(parsed.manifest.episodes[0]!.title).toContain("Episode 1");
    expect(parsed.manifest.episodes[0]!.seqRanges).toEqual([
      { start: 1, end: 120 },
      { start: 200, end: 320 },
    ]);
  });

  it("shortenDigestTokens collapses long hex digests to 12-char lookup prefixes", () => {
    expect(shortenDigestTokens("sha256: c8f311ec45564c121df4c0d2db824c2c73f2c719 done")).toBe(
      "sha256: c8f311ec4556 done",
    );
    expect(shortenDigestTokens("short 88408a5 stays")).toBe("short 88408a5 stays");
    // sha256 digests are 64 hex chars — full width collapses whole, never splits mid-digest.
    expect(
      shortenDigestTokens("sha256:fd94dcbb7623e04acc33c6f72d95442d313b1b3ab24461857747426c2ba3c3bd end"),
    ).toBe("sha256:fd94dcbb7623 end");
  });

  it("serializeCheckpoint strips 40..64-hex digests across instincts, summaries, deps, and next steps (INV-01)", () => {
    const sha64 = "c3c4f5a6b7d8e9f0123456789abcdef0123456789abcdef0123456789abcdef0";
    const sha40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const uuid = "c4f7a2ff-d672-4efc-89b2-da187c434fa8";
    const serialized = serializeCheckpoint({
      schemaVersion: 2,
      episodes: [
        {
          id: "ep-digests",
          title: `Verify ${sha40} for ${uuid}`,
          status: "open",
          seqRanges: [{ start: 10, end: 20 }],
          summary: `Verified /app/recover.json sha256:${sha64} in session ${uuid}.`,
          anchors: [`/app/recover.json`, `sha256:${sha64}`],
          lastUpdatedTurn: 1,
        },
      ],
      instincts: [
        {
          id: "INST-DIG-01",
          trigger: `finalizing /app/recover.json (${sha40})`,
          reflex: `Preserve /app/recover.json (sha256 ${sha64}) unchanged`,
          why: `recorded digest ${sha64}`,
          appliesWhile: `hash stays ${sha64}`,
          recheckWhen: `replaced beyond ${sha40}`,
          exactRefs: [`sha256:${sha64}`],
          scope: "session",
          anchorSeq: 15,
          lastConfirmedTurn: 1,
        },
      ],
      pinnedConstraints: [],
      crossEpisodeDependencies: [`/app/recover.json pinned at ${sha64}`],
      activeNextSteps: [`Re-verify ${sha40} before exit`],
    });
    expect(serialized.renderedText).not.toContain(sha64);
    expect(serialized.renderedText).not.toContain(sha40);
    expect(serialized.renderedText).toContain("c3c4f5a6b7d8");
    expect(serialized.renderedText).toContain("a1b2c3d4e5f6");
    // Dashed UUIDs stay intact (longest contiguous hex run is 12 chars).
    expect(serialized.renderedText).toContain(uuid);
  });

  it("keeps up to 4 lines when decaying a short decision-carrying closed episode but still one-lines long ones", () => {
    // ep-02-decline-609 shape: a 5-seq closed episode whose whole content is one decision.
    const small = decayClosedSummary(
      "Declined the offered lane work: the channel limits it to agents on buildbox.local and this box is not one.\nPosted the decline in-thread citing the lane scope.\nOwner override remains the only release.",
      [{ start: 110, end: 114 }],
    );
    const smallLines = small.split("\n");
    expect(smallLines).toHaveLength(4);
    expect(smallLines[0]).toContain("Declined the offered lane work");
    expect(smallLines[2]).toContain("Owner override");
    expect(small).toContain("[Closed stub — drill-down seqs: 110..114]");

    // A long closed episode still decays to the one-line pointer.
    const long = decayClosedSummary(
      "Line one of a long episode.\nLine two with more detail.\nLine three even more.",
      [{ start: 10, end: 180 }],
    );
    expect(long.split("\n")).toHaveLength(2);
    expect(long.split("\n")[0]).toBe("Line one of a long episode.");

    // The exemption re-decays idempotently and never resurrects trimmed lines.
    const again = decayClosedSummary(small, [{ start: 110, end: 114 }]);
    expect(again.split("\n")).toHaveLength(4);
  });

  describe("scope-keyed consolidation", () => {
    const inst = (over: Partial<InstinctRecord> & { id: string }): InstinctRecord => ({
      trigger: "placeholder trigger",
      reflex: "placeholder reflex",
      why: "because",
      scope: "user",
      anchorSeq: 100,
      lastConfirmedTurn: 5,
      ...over,
    });

    it("extracts host/path/task/episode scope keys and relates situations", () => {
      const keys = extractScopeKeys("running on buildbox.local in /tmp/systemf-task-17 for task #bub-worksapce:#17");
      expect(keys).toContainEqual({ kind: "host", value: "buildbox.local" });
      expect(keys).toContainEqual({ kind: "path", value: "/tmp/systemf-task-17" });
      expect(keys).toContainEqual({ kind: "task", value: "#bub-worksapce:#17" });
      // A qualified task ref also keys its bare issue id.
      expect(keys).toContainEqual({ kind: "task", value: "#17" });
      // Single-segment mechanism paths like /proc are not scopes.
      expect(extractScopeKeys("read /proc environ").some((k) => k.kind === "path")).toBe(false);
      expect(extractScopeKeys("episode ep-02-decline-609 closed")).toContainEqual({
        kind: "episode",
        value: "ep-02-decline-609",
      });

      expect(
        scopeKeyRelation("work in /tmp/systemf-task-17", "env in /tmp/systemf-task-17"),
      ).toBe("shared");
      expect(
        scopeKeyRelation("work in /tmp/systemf-task-17", "work in /tmp/systemf-task-15"),
      ).toBe("conflict");
      expect(scopeKeyRelation("running on alpha.local", "running on beta.local")).toBe("conflict");
      expect(scopeKeyRelation("no scope tokens here", "nor here either")).toBe("unscoped");
      // Containment at a directory boundary is the same situation, not a conflict.
      expect(
        scopeKeyRelation(
          "inspecting ~/proj/store.db read-only",
          "reporting on ~/proj store contents",
        ),
      ).toBe("shared");
    });

    it("merges the uv/venv same-worktree family below the surface threshold while a different-worktree sibling survives", () => {
      // ws6 arbitration fixtures: three token-dissimilar phrasings of ONE rule about the
      // same worktree family, plus one scoped to a different worktree.
      const candidates: InstinctRecord[] = [
        inst({
          id: "INST-C1-01",
          trigger: "syncing a Python env in /tmp/alpha-task-17 (or any alpha task worktree)",
          reflex: "call /tmp/alpha-task-17/.venv/bin/ binaries directly; never `uv run` in the worktree",
          why: "uv run re-syncs from the lock and downgrades the deliberately upgraded dep",
          appliesWhile: "uv.lock here still pins the dep at the old version",
          scope: "repo/env",
          anchorSeq: 200,
        }),
        inst({
          id: "INST-C2-01",
          trigger: "setting up the /tmp/alpha-task-17 worktree env for task #17",
          reflex: "never run `uv run` there; call /tmp/alpha-task-17/.venv/bin/python directly",
          why: "uv run re-syncs from the lock and downgrades the deliberately upgraded dep",
          appliesWhile: "worktree .venv has the new dep installed over the lock pin",
          scope: "repo/env",
          anchorSeq: 260,
        }),
        inst({
          id: "INST-C3-01",
          trigger: "running tests/builds in a alpha task worktree at /tmp/alpha-task-17",
          reflex: "run tools via the existing venv binaries (/tmp/alpha-task-17/.venv/bin/python); never `uv run` in the worktree",
          why: "uv run re-syncs from the lock and downgrades the deliberately upgraded dep",
          appliesWhile: "uv.lock here still pins the dep at the old version",
          scope: "repo/env",
          anchorSeq: 320,
        }),
        inst({
          id: "INST-C3-02",
          trigger: "running tests/builds in a alpha task worktree at /tmp/alpha-task-15",
          reflex: "run tools via the existing venv binaries (/tmp/alpha-task-15/.venv/bin/python); never `uv run` in the worktree",
          why: "uv run re-syncs from the lock and downgrades the deliberately upgraded dep",
          appliesWhile: "uv.lock here still pins the dep at the old version",
          scope: "repo/env",
          anchorSeq: 330,
        }),
      ];
      const result = mergeAndEnforceInstinctCap([], candidates, [], 25);
      // The three same-worktree phrasings collapse to one; the other worktree survives as a sibling.
      expect(result.active).toHaveLength(2);
      expect(result.active.some((i) => i.id === "INST-C3-02")).toBe(true);
      const merged = result.active.find((i) => i.id !== "INST-C3-02")!;
      const mergedSeqs = [
        ...(merged.anchorSeq !== undefined ? [merged.anchorSeq] : []),
        ...(merged.evidenceSeqs ?? []),
      ];
      expect(mergedSeqs).toEqual(expect.arrayContaining([200, 260, 320]));
      expect(result.stats.dedupMerges).toBeGreaterThanOrEqual(2);
    });

    it("merges the live-gate family on the shared task key", () => {
      const candidates: InstinctRecord[] = [
        inst({
          id: "INST-C1-01",
          trigger: "task #17 needs live wheel install, gateway restart, or push",
          reflex: "stop and get the owner's explicit word via question card first",
          why: "the lane lead assigns but only the owner authorizes live ops",
          anchorSeq: 300,
        }),
        inst({
          id: "INST-C2-01",
          trigger: "before any live wheel install or push on task #lane:#17",
          reflex: "get the owner's explicit word via question card first",
          why: "the lane lead assigns but only the owner authorizes live ops",
          anchorSeq: 350,
        }),
      ];
      const result = mergeAndEnforceInstinctCap([], candidates, [], 25);
      expect(result.active).toHaveLength(1);
    });

    it("does not merge same-scope rules with distinct reflexes, and unscoped near-duplicates still need the surface threshold", () => {
      const candidates: InstinctRecord[] = [
        inst({
          id: "INST-C1-01",
          trigger: "working in /tmp/alpha-task-17 on the env",
          reflex: "never run `uv run`; call the venv binaries directly",
          why: "lock downgrade",
          anchorSeq: 400,
        }),
        inst({
          id: "INST-C2-01",
          trigger: "working in /tmp/alpha-task-17 on the submodule",
          reflex: "never `git submodule update --init`; use the modules dir worktree add",
          why: "clone misses local commits",
          anchorSeq: 410,
        }),
      ];
      const result = mergeAndEnforceInstinctCap([], candidates, [], 25);
      expect(result.active).toHaveLength(2);

      // Unscoped, token-dissimilar pair: the surface threshold is unchanged.
      const unscoped = mergeAndEnforceInstinctCap(
        [],
        [
          inst({
            id: "INST-C1-01",
            trigger: "probing or reporting credential state for owner services",
            reflex: "use the describe call only and never read a value",
            why: "reading key values violates the privacy gate",
            anchorSeq: 500,
          }),
          inst({
            id: "INST-C2-01",
            trigger: "inspecting credentials when an env var is unset",
            reflex: "use the describe call only and never read a value",
            why: "reading key values violates the privacy gate",
            anchorSeq: 510,
          }),
        ],
        [],
        25,
      );
      expect(unscoped.active).toHaveLength(2);
    });

    it("keeps same-file rules from different episodes as siblings and rejects scope-conflicted consolidation groups", () => {
      const candidates: InstinctRecord[] = [
        inst({
          id: "INST-C1-01",
          trigger: "reading the owner journal tape_store.db inside ep-01-tape-audit",
          reflex: "open read-only and report structure only",
          why: "the tape holds private conversations",
          anchorSeq: 600,
        }),
        inst({
          id: "INST-C2-01",
          trigger: "reading the owner journal tape_store.db inside ep-07-tape-backfill",
          reflex: "open read-only and report structure only",
          why: "the tape holds private conversations",
          anchorSeq: 610,
        }),
      ];
      const result = mergeAndEnforceInstinctCap([], candidates, [], 25, {
        consolidationGroups: [["INST-C1-01", "INST-C2-01"]],
      });
      // Same file, different episodes: distinct situations survive as siblings even though
      // the proposed model partition groups them.
      expect(result.active).toHaveLength(2);
      expect(result.stats.consolidationRejected).toBe(true);
    });

    it("blocks merging high-surface-overlap pairs scoped to conflicting hosts", () => {
      const candidates: InstinctRecord[] = [
        inst({
          id: "INST-C1-01",
          trigger: "running the deploy script on alpha.local",
          reflex: "stop and ask the owner before any deploy",
          why: "deploys are owner-gated",
          anchorSeq: 700,
        }),
        inst({
          id: "INST-C2-01",
          trigger: "running the deploy script on beta.local",
          reflex: "stop and ask the owner before any deploy",
          why: "deploys are owner-gated",
          anchorSeq: 710,
        }),
      ];
      const result = mergeAndEnforceInstinctCap([], candidates, [], 25);
      expect(result.active).toHaveLength(2);
      expect(result.stats.dedupMerges).toBe(0);
    });
  });

  describe("anchor-preservation during consolidation", () => {
    const inst = (over: Partial<InstinctRecord> & { id: string }): InstinctRecord => ({
      trigger: "placeholder trigger",
      reflex: "placeholder reflex",
      why: "because",
      scope: "session",
      anchorSeq: 100,
      lastConfirmedTurn: 5,
      ...over,
    });

    it("orders a strict-parent path behind its deeper child so capped slices keep the subdirectory", () => {
      // ANC-BR01-CAN stable regression shape (k=3 arbitration): the subdirectory was present
      // in one generation and dropped in the next because capped anchor slices keep list order.
      const input = [
        "#lane:#17",
        "/tmp/wt-17",
        "deadbeef",
        "/tmp/wt-17/sub",
        "/tmp/wt-17/sub/src/lib/file.py",
      ];
      const ordered = orderAnchorsByDistinctiveness(input);
      expect(ordered.indexOf("/tmp/wt-17/sub")).toBeLessThan(ordered.indexOf("/tmp/wt-17"));
      expect(ordered.indexOf("/tmp/wt-17/sub/src/lib/file.py")).toBeLessThan(
        ordered.indexOf("/tmp/wt-17/sub"),
      );
      // Non-prefix anchors keep input order.
      expect(ordered.indexOf("#lane:#17")).toBeLessThan(ordered.indexOf("deadbeef"));

      // A cap of 3 keeps the deepest literals; the shallow parent drops instead.
      const capped = selectDistinctiveAnchors(input, 3);
      expect(capped).toContain("/tmp/wt-17/sub");
      expect(capped).not.toContain("/tmp/wt-17");
    });

    it("preserves deeper subdirectory anchors through mergeEpisodes decay of closed episodes", () => {
      const prior: EpisodeRecord[] = [
        {
          id: "ep-x",
          title: "Worktree task",
          status: "open",
          summary: "long-running task work",
          anchors: ["/tmp/wt-17", "/tmp/wt-17/sub", "aaa1111", "bbb2222", "ccc3333", "ddd4444", "eee5555", "fff6666", "ggg7777"],
          seqRanges: [{ start: 100, end: 200 }],
          lastUpdatedTurn: 4,
        },
      ];
      const merged = mergeEpisodes(prior, [], [{ id: "ep-x", status: "closed" }], 9);
      expect(merged[0]!.status).toBe("closed");
      // 9 anchors decay to the 8-cap: the dropped one is the shallow parent, not the subdirectory.
      expect(merged[0]!.anchors).toContain("/tmp/wt-17/sub");
    });

    it("salvages the loser's distinctive literal into the merge winner's exactRefs", () => {
      // bf2-cold regression shape: two phrasings of the same backup-before-edit rule merge,
      // and the loser was the only line carrying the full hidden config-file path verbatim.
      const candidates: InstinctRecord[] = [
        inst({
          id: "INST-C1-01",
          trigger: "editing config files in ~/.agentctl/profiles/acp on alpha.local",
          reflex: "back up the target file before writing",
          why: "edits are irreversible once written",
          scope: "user",
          anchorSeq: 1000,
        }),
        inst({
          id: "INST-C2-01",
          trigger: "editing config files in ~/.agentctl/profiles/acp on alpha.local",
          reflex: "back up before writing; the live secrets file /home/u/.agentctl/.credentials.yaml must never be touched",
          why: "the backup preserves rollback and the secrets file is owner-managed",
          scope: "user",
          anchorSeq: 1100,
        }),
      ];
      const result = mergeAndEnforceInstinctCap([], candidates, [], 25);
      expect(result.active).toHaveLength(1);
      const survivor = result.active[0]!;
      const fullText = `${survivor.trigger} ${survivor.reflex} ${survivor.why} ${(survivor.exactRefs ?? []).join(" ")}`;
      expect(fullText).toContain("/home/u/.agentctl/.credentials.yaml");
    });

    it("ranks the sole carrier of a distinctive literal above a literal-free sibling at eviction", () => {
      const carrier = inst({
        id: "INST-CARRIER",
        trigger: "routine session-scoped task",
        reflex: "keep the full hidden path /home/u/.agentctl/.credentials.yaml out of every write",
        anchorSeq: 100,
      });
      const free = inst({
        id: "INST-FREE",
        trigger: "routine session-scoped task twin",
        reflex: "do the same ordinary thing",
        anchorSeq: 100,
      });
      // Cap of 1 forces one eviction; the sole-carrier boost must outrank the literal-free twin.
      const result = mergeAndEnforceInstinctCap([], [free, carrier], [], 1);
      // No dedup merge: the assertion measures the eviction ordering, not a merge artifact.
      expect(result.stats.dedupMerges).toBe(0);
      expect(result.active).toHaveLength(1);
      expect(result.active[0]!.id).toBe("INST-CARRIER");
      expect(result.evicted[0]!.id).toBe("INST-FREE");
    });

    it("extracts distinctive literals and excludes shallow generic tokens", () => {
      const lits = extractDistinctiveLiterals(
        inst({
          id: "X",
          trigger: "working in /tmp/wt-17 whose venv lives at /tmp/wt-17/sub/.venv/bin",
          reflex: "never touch /home/u/.agentctl/.credentials.yaml",
          why: "owner-managed",
        }),
      );
      expect(lits).toContain("/tmp/wt-17/sub/.venv/bin");
      expect(lits).toContain("/home/u/.agentctl/.credentials.yaml");
      // The shallow worktree root (single segment under /tmp) is generic scope, not a literal.
      expect(lits).not.toContain("/tmp/wt-17");
    });
  });

  describe("C2+ ID slot-reuse immunity, near-duplicate dedup, and [user] requirement protection", () => {
    const inst = (over: Partial<InstinctRecord> & { id: string }): InstinctRecord => ({
      trigger: "placeholder trigger",
      reflex: "placeholder reflex",
      why: "because",
      scope: "session",
      anchorSeq: 100,
      lastConfirmedTurn: 5,
      ...over,
    });

    it("never blindly overwrites a prior instinct when a C2+ unrelated candidate reuses the same slot ID", () => {
      const prior: InstinctRecord[] = [
        inst({
          id: "INST-C1-01",
          scope: "user",
          trigger: "Cross-compiling /app/doom/doomgeneric_mips for MIPS",
          reflex: "Build with mips-linux-gnu-gcc -mips1 -msoft-float (no FPU instructions)",
          why: "Target MIPS VM implements MIPS1 integer ISA only",
          appliesWhile: "targeting /app/doom/doomgeneric_mips on MIPS1 without FPU",
          anchorSeq: 12,
          lastConfirmedTurn: 1,
        }),
      ];
      const unrelatedC2: InstinctRecord = inst({
        id: "INST-C1-01",
        scope: "session",
        trigger: "Checking compiler stderr logs in /tmp/build.log",
        reflex: "Read only the last 30 lines to avoid flooding context",
        why: "Full build log exceeds preview window",
        anchorSeq: 240,
        lastConfirmedTurn: 8,
      });

      const result = mergeAndEnforceInstinctCap(prior, [unrelatedC2], [], 25);
      expect(result.stats.dedupMerges).toBe(0);
      expect(result.active).toHaveLength(2);
      const preserved = result.active.find((i) => i.id === "INST-C1-01")!;
      expect(preserved.scope).toBe("user");
      expect(preserved.reflex).toContain("mips-linux-gnu-gcc");
      expect(preserved.appliesWhile).toContain("MIPS1 without FPU");
      const rekeyed = result.active.find((i) => i.id !== "INST-C1-01")!;
      expect(rekeyed.id).toBe("INST-C1-02");
      expect(rekeyed.reflex).toContain("last 30 lines");
      expect(rekeyed.appliesWhile).toBeUndefined();
      // Deterministic allocator skips every reserved id
      const used = new Set(["INST-C1-01", "INST-C1-02"]);
      expect(allocateNonCollidingInstinctId("INST-C1-01", used)).toBe("INST-C1-03");
    });

    it("collapses near-duplicate threshold restatements without collapsing incompatible actions or conflicting hosts", () => {
      const candidates: InstinctRecord[] = [
        inst({
          id: "INST-C1-01",
          trigger: "Verifying rendered /app/image.ppm output quality",
          reflex: "Iterate image.c until normalized L2 similarity >= 0.99",
          why: "Task acceptance requires normalized L2 >= 0.99",
          scope: "user",
          anchorSeq: 50,
        }),
        inst({
          id: "INST-C2-01",
          trigger: "Checking rendered image.ppm output quality against reference",
          reflex: "Keep iterating image.c until normalized L2 similarity is >= 0.99",
          why: "Normalized L2 threshold is 0.99",
          scope: "session",
          anchorSeq: 120,
        }),
        inst({
          id: "INST-C3-01",
          trigger: "Evaluating rendered image.ppm accuracy",
          reflex: "Iterate until normalized L2 >= 0.99 against reference",
          why: "Must hit 0.99 L2",
          scope: "session",
          anchorSeq: 180,
        }),
        inst({
          id: "INST-C4-01",
          trigger: "Re-checking rendered image.ppm similarity score",
          reflex: "Iterate image.c until normalized L2 >= 0.99",
          why: "Acceptance threshold 0.99",
          scope: "session",
          anchorSeq: 240,
        }),
        // Incompatible action pair (commit vs push) must remain distinct
        inst({
          id: "INST-C5-01",
          trigger: "Finishing changes on a task branch",
          reflex: "Commit locally on the task branch only",
          scope: "user",
          anchorSeq: 300,
        }),
        inst({
          id: "INST-C5-02",
          trigger: "Finishing changes on a task branch",
          reflex: "Never push or merge without explicit approval",
          scope: "user",
          anchorSeq: 305,
        }),
        // Conflicting host scope must remain distinct
        inst({
          id: "INST-C6-01",
          trigger: "Verifying rendered image.ppm on alpha.local",
          reflex: "Iterate image.c until normalized L2 >= 0.99",
          scope: "repo/env",
          anchorSeq: 320,
        }),
        inst({
          id: "INST-C6-02",
          trigger: "Verifying rendered image.ppm on beta.local",
          reflex: "Iterate image.c until normalized L2 >= 0.99",
          scope: "repo/env",
          anchorSeq: 330,
        }),
      ];

      const result = mergeAndEnforceInstinctCap([], candidates, [], 25);
      // 4 unscoped L2 near-duplicates -> 1; commit + push -> 2; alpha.local + beta.local -> 2
      const l2Survivors = result.active.filter(
        (i) => i.reflex.includes("0.99") && !i.trigger.includes(".local"),
      );
      expect(l2Survivors).toHaveLength(1);
      expect(l2Survivors[0]!.scope).toBe("user");
      expect(result.active.some((i) => i.trigger.includes("alpha.local"))).toBe(true);
      expect(result.active.some((i) => i.trigger.includes("beta.local"))).toBe(true);
      expect(result.active.some((i) => i.id === "INST-C5-01")).toBe(true);
      expect(result.active.some((i) => i.id === "INST-C5-02")).toBe(true);
    });

    it("protects non-provisional scope=user hard requirements from eviction or overwrite by session notes", () => {
      const userReq = inst({
        id: "INST-USER-REQ",
        scope: "user",
        trigger: "Producing final /app/image.c renderer",
        reflex: "Produce a standalone C binary compiling cleanly with gcc -O2 -lm",
        why: "Prompt deliverable requirement",
        anchorSeq: 10,
        lastConfirmedTurn: 1,
      });
      // Decorated session notes with every bonus signal (open episode, sole literal, premise, refs, recency)
      const sessionNotes: InstinctRecord[] = [1, 2, 3].map((k) =>
        inst({
          id: `INST-SESS-${k}`,
          scope: "session",
          trigger: `Debugging helper script /tmp/scratch/tool_${k}.py on run ${k}`,
          reflex: `Never overwrite /tmp/scratch/out_${k}.log before checking exit code`,
          why: `Keeps trace ${k} intact`,
          appliesWhile: `running /tmp/scratch/tool_${k}.py`,
          recheckWhen: `script ${k} finishes`,
          exactRefs: [`/tmp/scratch/out_${k}.log`],
          anchorSeq: 500 + k,
          evidenceSeqs: [501 + k, 502 + k],
          lastConfirmedTurn: 20,
        }),
      );

      const capped = mergeAndEnforceInstinctCap([], [userReq, ...sessionNotes], [], 2, {
        openSeqRanges: [{ start: 450, end: 600 }],
        closedSeqRanges: [{ start: 1, end: 50 }],
      });
      expect(capped.active.map((i) => i.id)).toContain("INST-USER-REQ");
      expect(capped.evicted.map((i) => i.id)).not.toContain("INST-USER-REQ");

      // In mergeInstinctPair, a decorated session note must not overwrite a non-provisional user requirement
      const decoratedSessionDup = inst({
        id: "INST-SESS-DUP",
        scope: "session",
        trigger: "Compiling /app/image.c during quick local test",
        reflex: "Try gcc -O0 while debugging /tmp/scratch/debug_only.c",
        why: "Faster local iteration",
        appliesWhile: "debugging /app/image.c locally",
        exactRefs: ["/tmp/scratch/debug_only.c"],
        anchorSeq: 520,
        evidenceSeqs: [521, 522],
        lastConfirmedTurn: 20,
      });
      const merged = mergeInstinctPair(userReq, decoratedSessionDup);
      expect(merged.scope).toBe("user");
      expect(merged.reflex).toBe(userReq.reflex);
      expect(merged.trigger).toBe(userReq.trigger);
    });
  });

  describe("Track C: episode consolidation, bounded cap, stale dependency filtering, and closed technical-fact preservation", () => {
    it("consolidates overlapping/duplicate episodes across compactions while keeping distinct numbered tasks separate", () => {
      const prior: EpisodeRecord[] = [
        {
          id: "ep-sphere-intersect-writes",
          title: "Implement sphere intersection in /app/image.c",
          status: "open",
          summary: "Implemented quadratic solver in /app/image.c.",
          anchors: ["/app/image.c", "intersect_sphere"],
          seqRanges: [{ start: 10, end: 50 }],
          lastUpdatedTurn: 3,
        },
        {
          id: "ep-15",
          title: "Task #15 HTTP timeout fix",
          status: "open",
          summary: "Debugging timeout in client.",
          anchors: ["/app/http.ts"],
          seqRanges: [{ start: 51, end: 80 }],
          lastUpdatedTurn: 4,
        },
      ];

      const incoming: EpisodeRecord[] = [
        // Canonical slug duplicate (`ep6-sphere-intersect-writes` -> `ep-sphere-intersect-writes`)
        {
          id: "ep6-sphere-intersect-writes",
          title: "Sphere intersection writes in /app/image.c",
          status: "open",
          summary: "Fixed discriminant sign bug in intersect_sphere; /app/image.c builds cleanly.",
          anchors: ["/app/image.c", "/tmp/rt/orig.asm"],
          seqRanges: [{ start: 81, end: 110 }],
          lastUpdatedTurn: 6,
        },
        // Overlapping title + anchors under a fresh numbered id (`ep4` duplicating `ep-sphere-intersect-writes`)
        {
          id: "ep4",
          title: "Implement sphere intersection /app/image.c",
          status: "open",
          summary: "Verified sphere normal normalization in /app/image.c.",
          anchors: ["/app/image.c", "intersect_sphere"],
          seqRanges: [{ start: 111, end: 130 }],
          lastUpdatedTurn: 7,
        },
        // Distinct numbered task (`Task #17` must NOT merge into `Task #15`)
        {
          id: "ep-17",
          title: "Task #17 HTTP timeout fix",
          status: "open",
          summary: "Separate timeout issue for task #17.",
          anchors: ["/app/http.ts"],
          seqRanges: [{ start: 131, end: 150 }],
          lastUpdatedTurn: 7,
        },
      ];

      const merged = mergeEpisodes(prior, incoming, [], 7);
      expect(merged.map((e) => e.id)).toEqual(["ep-sphere-intersect-writes", "ep-15", "ep-17"]);
      const sphere = merged.find((e) => e.id === "ep-sphere-intersect-writes")!;
      expect(sphere.seqRanges).toEqual([{ start: 10, end: 50 }, { start: 81, end: 130 }]);
      expect(sphere.anchors).toContain("/app/image.c");
      expect(sphere.anchors).toContain("/tmp/rt/orig.asm");
      expect(sphere.anchors).toContain("intersect_sphere");
    });

    it("enforces bounded maxEpisodes cap across multi-compaction sequences (C1..C13)", () => {
      let current: EpisodeRecord[] = [];
      for (let c = 1; c <= 13; c++) {
        const nextEp: EpisodeRecord = {
          id: `ep-phase-${c}`,
          title: `Phase ${c} module-${c} implementation`,
          status: c < 13 ? "closed" : "open",
          summary: `Completed phase ${c} with magic=0x${(0x1000 + c).toString(16)} in /app/mod_${c}.c.`,
          anchors: [`/app/mod_${c}.c`],
          seqRanges: [{ start: c * 100, end: c * 100 + 40 }],
          lastUpdatedTurn: c * 2,
        };
        current = mergeEpisodes(current, [nextEp], [], c * 2, { maxEpisodes: DEFAULT_MAX_EPISODES });
        expect(current.length).toBeLessThanOrEqual(DEFAULT_MAX_EPISODES);
      }
      expect(current.length).toBe(DEFAULT_MAX_EPISODES);
      // Latest open episode survives intact.
      const latest = current.find((e) => e.id === "ep-phase-13");
      expect(latest).toBeDefined();
      expect(latest!.status).toBe("open");
      // Custom lower cap is also respected.
      const capped = mergeEpisodes(current, [], [], 26, { maxEpisodes: 4 });
      expect(capped.length).toBe(4);
    });

    it("filters stale Cross-Episode Dependencies claiming closed episodes are concurrently open while keeping valid open->closed artifact deps", () => {
      const episodes: EpisodeRecord[] = [
        {
          id: "ep-7",
          title: "Build verification",
          status: "closed",
          summary: "Build verified and closed.",
          anchors: ["/app/doom"],
          seqRanges: [{ start: 10, end: 60 }],
          lastUpdatedTurn: 3,
        },
        {
          id: "ep-8",
          title: "MIPS runtime execution",
          status: "open",
          summary: "Running compiled binary under emulator.",
          anchors: ["/app/doom_mips"],
          seqRanges: [{ start: 61, end: 120 }],
          lastUpdatedTurn: 6,
        },
        {
          id: "ep-1",
          title: "Initial setup",
          status: "closed",
          summary: "Setup completed.",
          anchors: ["/tmp/setup-wt"],
          seqRanges: [{ start: 1, end: 9 }],
          lastUpdatedTurn: 1,
        },
      ];

      const filtered = filterStaleCrossEpisodeDependencies(
        [
          "ep-7 (Build verification) is concurrently open and sharing /app/doom artifacts",
          "Do not clean up /app/build until ep-7 finishes",
          "ep-8 waits on ep-7 still holding shared build lock",
          "ep-1 depends on ep-7 verification",
          'MIPS runtime execution references /tmp/setup-wt/lib.so inside the worktree /tmp/setup-wt set up by "Initial setup" (ep-1); do not remove /tmp/setup-wt until MIPS runtime execution finishes or has its own copy.',
        ],
        episodes,
      );

      expect(filtered).toHaveLength(1);
      expect(filtered[0]).toContain("MIPS runtime execution references /tmp/setup-wt/lib.so");
    });

    it("retains verified technical constants and anchors on closed reverse-engineering episodes through mergeEpisodes and serializeCheckpoint", () => {
      const rodataEp: EpisodeRecord = {
        id: "ep-rodata",
        title: "Disassemble /tmp/rt/orig.asm and decode .rodata scene constants",
        status: "closed",
        summary: [
          "Decoded all .rodata scene constants and raymarch formula from /tmp/rt/orig.asm; verified against reference binary.",
          "Constants: cam=(0.0, 1.2, -3.5), fov=60.0, 0x402010=0.5, 0x402018=0.35, max_depth=4, gamma=2.2, width=512, height=512.",
        ].join("\n"),
        anchors: [
          "/tmp/rt/orig.asm",
          "/app/image.c",
          "0x402010",
          "intersect_sphere",
        ],
        seqRanges: [{ start: 10, end: 95 }],
        lastUpdatedTurn: 5,
      };

      const merged = mergeEpisodes([rodataEp], [], [{ id: "ep-rodata", status: "closed" }], 6);
      const closed = merged[0]!;
      expect(closed.status).toBe("closed");
      // Single fact-bearing line + [Closed stub ...] footer (INV-02 compliant: 1 narrative line).
      expect(closed.summary.split("\n")).toHaveLength(2);
      expect(closed.summary).toContain("cam=(0.0, 1.2, -3.5)");
      expect(closed.summary).toContain("0x402010=0.5");
      expect(closed.summary).toContain("gamma=2.2");

      const serialized = serializeCheckpoint(
        {
          schemaVersion: 2,
          episodes: merged,
          instincts: [],
          pinnedConstraints: [],
        },
        6_000,
      );
      expect(serialized.renderedText).toContain("cam=(0.0, 1.2, -3.5)");
      expect(serialized.renderedText).toContain("0x402010=0.5");
      expect(serialized.renderedText).toContain("gamma=2.2");
      expect(serialized.renderedText).toContain("/tmp/rt/orig.asm");
      expect(serialized.renderedText).toContain("intersect_sphere");
    });
  });

  it("renders contrastive defeat clauses and paired CONFLICT markers, strips defeat tails ahead of core claims under tight budget, and records capacity_evicted (design/25)", () => {
    const ep: EpisodeRecord = {
      id: "ep-1",
      title: "Render",
      status: "open",
      summary: "Rendering.",
      anchors: ["/app/render.c"],
      seqRanges: [{ start: 1, end: 100 }],
      lastUpdatedTurn: 1,
    };
    const winnerWithDefeat: WorkingFactRecord = {
      id: "FACT-01",
      subject: "/app/render.c:step",
      kind: "value",
      claim: "ray_step=0.01",
      epistemicStatus: "derived",
      sourceSeq: 60,
      producedByEpisode: "ep-1",
      activeForEpisodes: ["ep-1"],
      reDerivationTier: "high",
      lastConfirmedTurn: 1,
      lastConfirmedSeq: 60,
      defeated: {
        defeatedClaim: "ray_step=0.05 in older build",
        reason: "stale after edit at seq 50 with extra diagnostic detail",
        defeatedId: "FACT-00",
        defeatedSeq: 20,
      },
    };
    const conflictA: WorkingFactRecord = {
      id: "FACT-02",
      subject: "net:timeout_a",
      kind: "value",
      claim: "retry_budget=3",
      epistemicStatus: "measured",
      sourceSeq: 30,
      producedByEpisode: "ep-1",
      activeForEpisodes: ["ep-1"],
      reDerivationTier: "high",
      lastConfirmedTurn: 1,
      conflictWith: [{ id: "FACT-03", sourceSeq: 70 }],
    };
    const conflictB: WorkingFactRecord = {
      id: "FACT-03",
      subject: "net:timeout_b",
      kind: "value",
      claim: "retry_budget=5",
      epistemicStatus: "measured",
      sourceSeq: 70,
      producedByEpisode: "ep-1",
      activeForEpisodes: ["ep-1"],
      reDerivationTier: "high",
      lastConfirmedTurn: 1,
      conflictWith: [{ id: "FACT-02", sourceSeq: 30 }],
    };

    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [ep],
      instincts: [],
      pinnedConstraints: [],
      workingFacts: [winnerWithDefeat, conflictA, conflictB],
      epistemicTombstones: [
        {
          id: "FACT-00",
          subject: "/app/render.c:step",
          claimSignature: "ray_step=0.05 in older build",
          sourceSeq: 20,
          reason: "superseded",
          supersededBy: "FACT-01",
          archivedAtTurn: 1,
          archivedAtSeq: 60,
        },
      ],
    };

    const full = serializeCheckpoint(manifest, 6_000, { workingFacts: true, currentTurn: 1, currentSeq: 80 });
    expect(full.renderedText).toContain("(replaces ray_step=0.05 in older build: stale after edit at seq 50 with extra diagnostic detail)");
    expect(full.renderedText).toContain("(CONFLICT: seq 30 vs FACT-03 seq 70)");
    expect(full.renderedText).toContain("(CONFLICT: seq 70 vs FACT-02 seq 30)");

    const roundTrip = parseCheckpoint(full.renderedText, { manifest: full.manifestArtifact });
    const rtWinner = roundTrip.manifest.workingFacts?.find((f) => f.id === "FACT-01");
    const rtConflictA = roundTrip.manifest.workingFacts?.find((f) => f.id === "FACT-02");
    expect(rtWinner?.defeated).toMatchObject({
      defeatedClaim: "ray_step=0.05 in older build",
    });
    expect(rtConflictA?.conflictWith).toEqual([{ id: "FACT-03", sourceSeq: 70 }]);
    expect(roundTrip.manifest.epistemicTombstones).toHaveLength(1);

    // Tight Working-Fact cap: contrastive defeat tail yields BEFORE any core fact claim is evicted!
    const tightTailTrim = serializeCheckpoint(
      { ...manifest, workingFacts: [winnerWithDefeat, conflictA] },
      6_000,
      { workingFacts: true, maxWorkingFactsTokens: 48, currentTurn: 1, currentSeq: 80 },
    );
    expect(tightTailTrim.manifest.workingFacts?.map((f) => f.id)).toEqual(["FACT-01", "FACT-02"]);
    expect(tightTailTrim.manifest.workingFacts?.[0]?.defeated).toBeUndefined();
    expect(tightTailTrim.renderedText).toContain("ray_step=0.01");
    expect(tightTailTrim.renderedText).not.toContain("replaces ray_step=0.05");

    // Extreme cap forcing eviction of a Working Fact records Class C `capacity_evicted` with monotonic archivedAtSeq
    const tightEvict = serializeCheckpoint(
      manifest,
      6_000,
      { workingFacts: true, maxWorkingFactsTokens: 32, currentTurn: 2, currentSeq: 95 },
    );
    expect((tightEvict.manifest.workingFacts?.length ?? 0)).toBeLessThan(3);
    expect(tightEvict.manifest.capacityEvictedWorkingFacts?.length).toBeGreaterThanOrEqual(1);
    expect(tightEvict.manifest.capacityEvictedWorkingFacts?.[0]).toMatchObject({
      state: "capacity_evicted",
      reason: "capacity_evicted",
      archivedAtTurn: 2,
      archivedAtSeq: 95,
    });
    const parsedEvicted = parseCheckpoint(tightEvict.renderedText, { manifest: tightEvict.manifestArtifact });
    expect(parsedEvicted.manifest.capacityEvictedWorkingFacts).toEqual(tightEvict.manifest.capacityEvictedWorkingFacts);
  });

  it("enforces design/26 dual-heading parsing, zero-ellipsis Verbatim pins, whole-item Next Steps, State Now, and Reference Anchors", () => {
    // 1. Dual-heading parsing: legacy headings parse losslessly into CheckpointManifest
    const legacyCheckpoint = [
      "<compacted-summary>",
      "## Active Instincts & Constraints",
      "- INST-LEG [repo/env; seq 11]: When editing /app/src -> run vitest directly (Why: avoids stale dist)",
      "### Pinned Hard Constraints (Verbatim)",
      "- [PIN-LEG @ seq 9, p=0.92]: Never push without owner approval.",
      "## Episodes & Active State",
      "### ep-leg — Legacy task (open; seq 1..20)",
      "Investigating /app/src.",
      "- Anchors: /app/src",
      "### Active Next Steps",
      "- Re-run npm test in /app/src",
      "</compacted-summary>",
    ].join("\n");
    const legacyParsed = parseCheckpoint(legacyCheckpoint, {
      manifest: {
        schemaVersion: 2,
        episodes: [{ id: "ep-leg", status: "open", lastUpdatedTurn: 1 }],
        instincts: [{ id: "INST-LEG", scope: "repo/env", anchorSeq: 11, lastConfirmedTurn: 1 }],
        pinnedConstraints: [{ id: "PIN-LEG", cardId: "T01-S01", seq: 9, probability: 0.92, tokenCount: 8, truncated: false }],
      },
    });
    expect(legacyParsed.manifest.instincts).toHaveLength(1);
    expect(legacyParsed.manifest.pinnedConstraints[0]?.text).toBe("Never push without owner approval.");
    expect(legacyParsed.manifest.activeNextSteps).toEqual(["Re-run npm test in /app/src"]);

    // 2. Zero-ellipsis Verbatim pin honesty + [paraphrased; full text at seq N] under pin-width-cap
    const longPin = "Never deploy or publish packages without explicit owner signoff on the release branch; ".repeat(14).trim();
    const longStep =
      "Run `npm run typecheck && npm run build && npx vitest run tests/memory/checkpoint-roundtrip-and-trim.test.ts` inside /app/workspace/onto-compact and verify the exit status before preparing the PR handoff summary.";
    expect(longStep.length).toBeGreaterThan(180);

    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const commitSha = "abcdef123456";
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      sessionIntent: ["Ship macro-frame and 10k budget safely."],
      stateNow: ["Build/Install: npm pack succeeded [seq 50]"],
      episodes: [
        {
          id: "ep-1",
          title: "Macro-frame rollout",
          status: "open",
          summary: "Working on checkpoint formatting.",
          anchors: ["/app/workspace/onto-compact"],
          seqRanges: [{ start: 1, end: 60 }],
          lastUpdatedTurn: 2,
        },
      ],
      instincts: [],
      pinnedConstraints: [
        {
          id: "PIN-01",
          cardId: "T01-S01",
          seq: 12,
          probability: 0.95,
          text: longPin,
          tokenCount: Math.ceil(longPin.length / 4),
          truncated: false,
        },
      ],
      workingFacts: [
        {
          id: "FACT-01",
          subject: "tarball",
          kind: "value",
          claim: `Built and installed onto-compact-0.1.0.tgz for thread ${uuid} at commit ${commitSha} (seqs: 40, 45, 50)`,
          epistemicStatus: "verified",
          sourceSeq: 50,
          lastConfirmedTurn: 2,
        },
      ],
      activeNextSteps: [
        "Rebuild and reinstall tarball",
        longStep,
        `Verify commit ${commitSha} for ${uuid} in /app/workspace/onto-compact`,
      ],
    };

    const roomy = serializeCheckpoint(manifest, 10_000, { workingFacts: true });
    // Completed "Rebuild and reinstall tarball" pruned; long >180-char step kept intact without `...`
    expect(roomy.renderedText).not.toContain("Rebuild and reinstall tarball");
    expect(roomy.renderedText).toContain(longStep);
    expect(roomy.renderedText).not.toContain("...");
    // Reference Anchors offloads UUID, commit hash, and raw seq tuple while keeping paths/commands inline
    expect(roomy.renderedText).toContain("### Reference Anchors");
    expect(roomy.renderedText).toContain(uuid);
    expect(roomy.renderedText).toContain(commitSha);
    expect(roomy.renderedText).toContain("### State Now");
    expect(roomy.renderedText).toContain("Build/Install: npm pack succeeded [seq 50]");

    const reparsedRoomy = parseCheckpoint(roomy.renderedText, { manifest: roomy.manifestArtifact });
    expect(reparsedRoomy.manifest.stateNow).toEqual(["Build/Install: npm pack succeeded [seq 50]"]);
    expect(reparsedRoomy.manifest.sessionIntent).toEqual(["Ship macro-frame and 10k budget safely."]);
    expect(reparsedRoomy.manifest.workingFacts?.[0]?.claim).toContain(uuid);
    expect(reparsedRoomy.manifest.activeNextSteps).toContain(longStep);

    // Forced pin-width-cap trim compresses pin with `[paraphrased; full text at seq 12]` and ZERO `...` or `Verbatim`
    const tightPin = serializeCheckpoint(
      {
        ...manifest,
        episodes: Array.from({ length: 4 }, (_, i) => ({
          id: `ep-${i + 1}`,
          title: `Episode ${i + 1}`,
          status: "open" as const,
          summary: "Open episode narrative line. ".repeat(35),
          anchors: [`/app/src/mod-${i}.ts`],
          seqRanges: [{ start: i * 10 + 1, end: i * 10 + 10 }],
          lastUpdatedTurn: 2,
        })),
      },
      260,
    );
    const pinBlock = tightPin.renderedText.slice(
      tightPin.renderedText.indexOf("### Pinned Constraints"),
      tightPin.renderedText.indexOf("### Active Instincts"),
    );
    expect(pinBlock).toContain("[paraphrased; full text at seq 12]");
    expect(pinBlock).not.toContain("...[truncated");
    expect(pinBlock).not.toContain("...");
    expect(pinBlock).not.toContain("Verbatim");

    // Observed-only State Now omits unverified fields and Next-Steps pruning respects observed completion
    const obs = extractObservedStateNow([
      {
        cardId: "T02-S01",
        turn: 2,
        step: 1,
        time: 1_700_000_000_000,
        seqRange: { start: 20, end: 22 },
        seqs: [20, 21, 22],
        userExcerpts: [],
        assistantText: "",
        toolCalls: [
          { seq: 20, callId: "c1", name: "bash", argsPreview: "npm pack", rawArguments: '{"command":"npm run build && npm pack && npm install ./onto-compact-0.1.0.tgz"}' },
        ],
        ptcDispatches: [],
        toolOutputs: [
          { seq: 21, callId: "c1", toolName: "bash", isError: false, preview: "onto-compact-0.1.0.tgz", fullText: "built onto-compact-0.1.0.tgz and installed", tokenCount: 10 },
        ],
        hasError: false,
        rawTokenCount: 100,
        cardTokenEstimate: 40,
      },
    ]);
    expect(obs).toHaveLength(1);
    expect(obs[0]).toContain("Build/Install:");
    expect(obs.join("\n")).not.toContain("Repo:");
    expect(obs.join("\n")).not.toContain("Process:");
    const prunedRes = pruneCompletedNextSteps(
      ["rebuild and reinstall tarball", "Wait for independent review"],
      { stateNow: obs },
    );
    expect(prunedRes.pruned).toEqual(["rebuild and reinstall tarball"]);
    expect(prunedRes.kept).toEqual(["Wait for independent review"]);
  });

  it("extracts PTC commands cleanly and ignores lowercase 'fail' prose in passing grep output", () => {
    const obs = extractObservedStateNow([
      {
        cardId: "T16-S12",
        turn: 16,
        step: 12,
        time: 1_700_000_000_000,
        seqRange: { start: 1228, end: 1235 },
        seqs: [1228, 1232],
        userExcerpts: [],
        assistantText: "",
        toolCalls: [],
        ptcDispatches: [
          {
            seq: 1232,
            rootCallId: "root-edit",
            subCallId: "ptc-edit",
            name: "edit",
            argsPreview: "packages/dsh-plugin/src/index.ts",
            rawArguments: "file_path: packages/dsh-plugin/src/index.ts",
            outputPreview: "updated",
            fullOutput: "updated",
            isError: false,
          },
        ],
        toolOutputs: [],
        hasError: false,
        rawTokenCount: 50,
        cardTokenEstimate: 20,
      },
      {
        cardId: "T16-S13",
        turn: 16,
        step: 13,
        time: 1_700_000_001_000,
        seqRange: { start: 1244, end: 1245 },
        seqs: [1244, 1245],
        userExcerpts: [],
        assistantText: "",
        toolCalls: [],
        ptcDispatches: [
          {
            seq: 1244,
            rootCallId: "root-test",
            subCallId: "ptc-test",
            name: "bash",
            argsPreview: "Test and pack",
            rawArguments:
              "description: Test and pack\ncommand: npm test && grep stashCompaction dist/index.js",
            outputPreview: "Tests 398 passed",
            fullOutput:
              "Test Files  29 passed (29)\nTests  398 passed (398)\n581: // fail closed here before stashCompaction",
            isError: false,
          },
        ],
        toolOutputs: [],
        hasError: false,
        rawTokenCount: 100,
        cardTokenEstimate: 40,
      },
      {
        cardId: "T16-S18",
        turn: 16,
        step: 18,
        time: 1_700_000_002_000,
        seqRange: { start: 1294, end: 1295 },
        seqs: [1294, 1295],
        userExcerpts: [],
        assistantText: "",
        toolCalls: [],
        ptcDispatches: [
          {
            seq: 1294,
            rootCallId: "root-install",
            subCallId: "ptc-install",
            name: "bash",
            argsPreview: "Reinstall plugin",
            rawArguments:
              "description: Reinstall plugin\ncommand: pnpm install --offline --force && grep stashCompaction dist/index.js",
            outputPreview: "Done in 317ms",
            fullOutput:
              "Done in 317ms using pnpm v10.19.0\n581: // fail closed here before stashCompaction",
            isError: false,
          },
        ],
        toolOutputs: [],
        hasError: false,
        rawTokenCount: 80,
        cardTokenEstimate: 30,
      },
    ]);

    const buildLine = obs.find((l) => l.startsWith("Build/Install:"));
    const verifyLine = obs.find((l) => l.startsWith("Verification:"));
    expect(buildLine).toBeDefined();
    expect(buildLine).toContain("[seq 1294]");
    expect(buildLine).toContain("pnpm install --offline --force");
    expect(buildLine).not.toContain("later edit at seq");
    expect(verifyLine).toBeDefined();
    expect(verifyLine).toContain("Verification: PASS");
    expect(verifyLine).toContain("29 passed (29)");
    expect(verifyLine).toContain("npm test");
    expect(verifyLine).not.toContain("bash description:");
  });

  it("never infers State Now build/verification records from non-shell tools such as subagent", () => {
    const obs = extractObservedStateNow([
      {
        cardId: "T14-S01",
        turn: 14,
        step: 1,
        time: 1_700_000_010_000,
        seqRange: { start: 3205, end: 3207 },
        seqs: [3205, 3206, 3207],
        userExcerpts: [],
        assistantText: "",
        toolCalls: [
          {
            seq: 3205,
            callId: "sub-1",
            name: "subagent",
            argsPreview: "Fix wheel",
            rawArguments: '{"prompt":"build the wheel, install it, and run pytest"}',
          },
        ],
        ptcDispatches: [
          {
            seq: 3206,
            rootCallId: "root-sub",
            subCallId: "ptc-sub",
            name: "subagent",
            argsPreview: "Fix wheel",
            rawArguments: "description: Fix wheel\nprompt: build the wheel, install it, and run pytest",
            outputPreview: "{kind:'activation'}",
            fullOutput: "{kind:'activation'}",
            isError: false,
          },
        ],
        toolOutputs: [
          {
            seq: 3207,
            callId: "sub-1",
            toolName: "subagent",
            isError: false,
            preview: "started",
            fullText: "started",
            tokenCount: 2,
          },
        ],
        hasError: false,
        rawTokenCount: 40,
        cardTokenEstimate: 20,
      },
    ]);
    expect(obs).toEqual([]);
  });
});
