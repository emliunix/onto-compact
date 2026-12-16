/**
 * Journal-manifest architecture: the checkpoint text is reader-facing content only and the
 * round-trip metadata leaves as a `plugin:onto-compact/manifest` journal record (live) or a
 * sibling `<checkpoint>.manifest.json` (offline bench).
 *
 * Covers: serialize without an embedded block, sibling-file round-trip, legacy embedded-block
 * fallback, journal-record preference, projector pickup of the plugin record, and the
 * content-only budget accounting with closed-episode narrative as first-to-yield.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildManifestJournalRecord,
  parseCheckpoint,
  readManifestArtifact,
  serializeCheckpoint,
} from "../../src/memory/index.js";
import { projectSessionSpan } from "../../src/projection/projector.js";
import { estimateFramedSummaryTokens } from "../../src/projection/tokens.js";
import type {
  CheckpointManifest,
  CheckpointManifestArtifact,
  DshEvent,
  InstinctRecord,
  ParsedDshSession,
} from "../../src/types.js";
import { MANIFEST_JOURNAL_RECORD_TYPE } from "../../src/types.js";

function manifestFixture(): CheckpointManifest {
  return {
    schemaVersion: 2,
    episodes: [
      {
        id: "ep-17",
        title: "Task #17 polling recovery",
        status: "open",
        summary: "Fixed teardown on commit 88408a5; awaiting independent review.",
        anchors: ["88408a5", "/tmp/task-17"],
        seqRanges: [{ start: 2081, end: 3165 }],
        lastUpdatedTurn: 13,
      },
      {
        id: "ep-15",
        title: "Task #15 lane setup",
        status: "closed",
        summary: "Lane work finished and handed off.\nSecond narrative line.\nThird line.",
        anchors: ["/tmp/task-15"],
        seqRanges: [{ start: 100, end: 180 }],
        lastUpdatedTurn: 9,
      },
    ],
    instincts: [
      {
        id: "INST-01",
        trigger: "Running pytest inside /tmp/task-17",
        reflex: "Invoke .venv/bin/python directly; never run uv run",
        why: "uv run downgrades the deliberately upgraded dependency",
        scope: "repo/env",
        anchorSeq: 2542,
        lastConfirmedTurn: 12,
        appliesWhile: "the lockfile still pins the old version",
        recheckWhen: "the lockfile is bumped",
        exactRefs: ["/tmp/task-17/.venv/bin/python"],
        narrowedCount: 1,
        evidenceSeqs: [1673, 1905],
        category: "repo_harness_trap",
      },
    ],
    pinnedConstraints: [
      {
        id: "PIN-01",
        cardId: "T12-S01",
        seq: 2098,
        probability: 0.95,
        text: "Commit/push only when asked.",
        tokenCount: 8,
        truncated: false,
        scope: "global",
      },
    ],
    crossEpisodeDependencies: ["Keep #15 isolated from the #17 worktree"],
    activeNextSteps: ["Wait for the reviewer verdict on #17"],
    supersededInstincts: [
      { id: "INST-OLD", trigger: "retired workaround", supersededBy: "seq 300", supersededAtTurn: 4 },
    ],
  };
}

/** Write the bench artifacts exactly as the replay harness does: text + sibling manifest file. */
function writeBenchArtifacts(dir: string, stem: string, artifact: CheckpointManifestArtifact, text: string) {
  const textPath = path.join(dir, `${stem}.md`);
  const manifestPath = path.join(dir, `${stem}.manifest.json`);
  writeFileSync(textPath, text, "utf8");
  writeFileSync(manifestPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  return { textPath, manifestPath };
}

describe("journal manifest: the manifest leaves the checkpoint", () => {
  it("serializes reader-facing content only and round-trips through the sibling manifest file", () => {
    const manifest = manifestFixture();
    const serialized = serializeCheckpoint(manifest, 6_000);

    // No machine-readable block in the text, and no metadata-only keys leaking into it.
    expect(serialized.renderedText).not.toContain("onto-compact-manifest");
    expect(serialized.renderedText).not.toContain("schemaVersion");
    expect(serialized.renderedText).not.toContain("retired workaround");

    const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-manifest-"));
    const { textPath, manifestPath } = writeBenchArtifacts(
      dir,
      "onto-cold",
      serialized.manifestArtifact,
      serialized.renderedText,
    );

    // Read back the way the next compaction does: text from the .md, metadata from the sibling.
    const text = readFileSync(textPath, "utf8");
    const sibling = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    const parsed = parseCheckpoint(text, { manifest: sibling });

    expect(parsed.isLegacyFallback).toBe(false);
    expect(parsed.manifestSource).toBe("journal");
    expect(parsed.manifest.episodes).toEqual(serialized.manifest.episodes);
    expect(parsed.manifest.episodes.map((e) => e.id)).toEqual(["ep-15", "ep-17"]);
    expect(parsed.manifest.instincts).toEqual(manifest.instincts);
    expect(parsed.manifest.pinnedConstraints).toEqual(manifest.pinnedConstraints);
    expect(parsed.manifest.crossEpisodeDependencies).toEqual(manifest.crossEpisodeDependencies);
    expect(parsed.manifest.activeNextSteps).toEqual(manifest.activeNextSteps);
    expect(parsed.manifest.supersededInstincts).toEqual(manifest.supersededInstincts);
  });

  it("prefers the journal record over an embedded block and still parses a legacy checkpoint", () => {
    const serialized = serializeCheckpoint(manifestFixture(), 6_000);
    const legacy = [
      serialized.renderedText.replace("</compacted-summary>", ""),
      "```json onto-compact-manifest",
      JSON.stringify(serialized.slimManifest),
      "```",
      "</compacted-summary>",
    ].join("\n");

    const embedded = parseCheckpoint(legacy);
    expect(embedded.isLegacyFallback).toBe(false);
    expect(embedded.manifestSource).toBe("embedded");
    expect(embedded.manifest.instincts).toEqual(serialized.manifest.instincts);

    const record = buildManifestJournalRecord(serialized.manifestArtifact);
    expect(record.type).toBe(MANIFEST_JOURNAL_RECORD_TYPE);
    expect(readManifestArtifact(record)).toEqual(serialized.manifestArtifact);
    expect(readManifestArtifact(JSON.stringify(record))).toEqual(serialized.manifestArtifact);
    expect(readManifestArtifact(serialized.slimManifest)).toEqual(serialized.manifestArtifact);
    expect(readManifestArtifact({ schemaVersion: 1 })).toBeUndefined();
    expect(readManifestArtifact("not json")).toBeUndefined();

    const preferred = parseCheckpoint(legacy, { manifest: record });
    expect(preferred.manifestSource).toBe("journal");
    expect(preferred.manifest).toEqual(embedded.manifest);
  });

  it("reads the newest plugin:onto-compact/manifest journal record off a session", () => {
    const serialized = serializeCheckpoint(manifestFixture(), 6_000);
    const record = buildManifestJournalRecord(serialized.manifestArtifact);
    const events: DshEvent[] = [
      { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } },
      {
        type: "compaction/summary",
        seq: 2,
        time: 2,
        data: { summary: [{ type: "text", text: serialized.renderedText }] },
      },
      // No `surfaceOp`: plugin records never project into model-visible messages.
      { type: MANIFEST_JOURNAL_RECORD_TYPE, seq: 3, time: 3, data: record.data as unknown as Record<string, unknown> },
    ];
    const session: ParsedDshSession = {
      header: { type: "session", version: 4, id: "s-1", createdAt: 0, cwd: "/tmp" },
      events,
    };

    const span = projectSessionSpan(session, { startSeq: 1, endSeq: 3, liveUpToSeq: 3 });
    expect(span.priorCheckpointText).toContain("<compacted-summary>");
    expect(span.priorCheckpointManifest).toEqual(record.data);

    // A plugin-absent session carries no record and falls back to the embedded block.
    const withoutRecord = projectSessionSpan(
      { ...session, events: events.filter((e) => e.type !== MANIFEST_JOURNAL_RECORD_TYPE) },
      { startSeq: 1, endSeq: 2, liveUpToSeq: 2 },
    );
    expect(withoutRecord.priorCheckpointManifest).toBeUndefined();
  });

  it("clears priorCheckpointManifest on a torn catalog when checkpoint N lacks its matching manifest record", () => {
    const serializedPrev = serializeCheckpoint(manifestFixture(), 6_000);
    const staleArtifact = {
      ...serializedPrev.manifestArtifact,
      compactionId: "cmp-n-minus-1",
      manifest: {
        ...serializedPrev.manifestArtifact.manifest,
        compactionId: "cmp-n-minus-1",
      },
    };
    const events: DshEvent[] = [
      { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } },
      {
        type: "compaction/summary",
        seq: 2,
        time: 2,
        data: {
          compactionId: "cmp-n-minus-1",
          summary: [{ type: "text", text: "<compacted-summary>\nCHECKPOINT N-1\n</compacted-summary>" }],
        },
      },
      {
        type: MANIFEST_JOURNAL_RECORD_TYPE,
        seq: 3,
        time: 3,
        data: staleArtifact as unknown as Record<string, unknown>,
      },
      { type: "turn/start", seq: 4, time: 4, data: { turn: 2 } },
      // Checkpoint N committed, but process crashed before writing manifest N.
      {
        type: "compaction/summary",
        seq: 10,
        time: 10,
        data: {
          compactionId: "cmp-n",
          summary: [{ type: "text", text: "<compacted-summary>\nCHECKPOINT N\n</compacted-summary>" }],
        },
      },
      {
        type: "user/message",
        seq: 11,
        time: 11,
        surfaceOp: "append",
        data: { content: [{ type: "text", text: "Continue after crash" }], source: { kind: "user" } },
      },
      {
        type: "assistant/message",
        seq: 12,
        time: 12,
        surfaceOp: "append",
        data: { turn: 3, step: 1, message: { role: "assistant", content: [{ type: "text", text: "Resuming." }] } },
      },
    ];
    const session: ParsedDshSession = {
      header: { type: "session", version: 4, id: "s-torn-catalog", createdAt: 0, cwd: "/tmp" },
      events,
    };

    const span = projectSessionSpan(session, { startSeq: 11, endSeq: 12, liveUpToSeq: 12 });
    expect(span.priorCheckpointCompactionId).toBe("cmp-n");
    expect(span.priorCheckpointText).toContain("CHECKPOINT N");
    expect(span.priorCheckpointManifest).toBeUndefined();

    const shadowedSpan = projectSessionSpan(session, {
      shadowedSeqs: [11, 12],
      startSeq: 11,
      endSeq: 12,
      liveUpToSeq: 12,
    });
    expect(shadowedSpan.priorCheckpointCompactionId).toBe("cmp-n");
    expect(shadowedSpan.priorCheckpointText).toContain("CHECKPOINT N");
    expect(shadowedSpan.priorCheckpointManifest).toBeUndefined();
  });
});

describe("journal manifest: content-only budget", () => {
  const dense = (over: Partial<CheckpointManifest> = {}): CheckpointManifest => ({
    schemaVersion: 2,
    episodes: Array.from({ length: 6 }, (_, i) => ({
      id: `ep-${i + 1}`,
      title: `Episode ${i + 1} with a descriptive title line`,
      status: i < 4 ? ("closed" as const) : ("open" as const),
      summary: `Narrative prose padding for episode ${i + 1} carrying no irreplaceable directive. `.repeat(18),
      anchors: [`/tmp/worktree-${i}`],
      seqRanges: [{ start: i * 400 + 1, end: i * 400 + 120 }],
      lastUpdatedTurn: i + 1,
    })),
    instincts: Array.from({ length: 10 }, (_, i) => ({
      id: `INST-${i + 1}`,
      trigger: `Handling scoped engineering workflow number ${i + 1} inside the active worktree`,
      reflex: `Apply the exact recorded mitigation ${i + 1} and verify before continuing`,
      why: `skipping mitigation ${i + 1} silently corrupts downstream state`,
      scope: "user" as const,
      anchorSeq: 100 + i * 10,
      lastConfirmedTurn: i + 1,
      appliesWhile: "the lockfile still pins the old dependency version inside this worktree",
      recheckWhen: "the lockfile is bumped or the worktree is recreated",
      narrowedCount: 2,
      evidenceSeqs: [150, 160],
    })) as InstinctRecord[],
    pinnedConstraints: [],
    ...over,
  });

  it("prices the cap against reader-facing content only and reports the manifest out-of-band", () => {
    const serialized = serializeCheckpoint(dense(), 3_000);
    expect(serialized.tokenCount).toBeLessThanOrEqual(3_000);
    expect(serialized.tokenBreakdown!.total).toBe(serialized.tokenCount);
    expect(serialized.tokenBreakdown!.total).toBe(
      estimateFramedSummaryTokens(serialized.renderedText),
    );
    // The manifest is measured for the receipt but never counted against the cap.
    expect(serialized.tokenBreakdown!.manifest).toBeGreaterThan(0);
    expect(serialized.renderedText).not.toContain("onto-compact-manifest");
  });

  it("keeps audit metadata intact in the artifact while closed narrative yields first", () => {
    const audit = Array.from({ length: 6 }, (_, i) => ({
      id: `INST-OLD-${i}`,
      trigger: `retired rule ${i}`,
      supersededAtTurn: 3,
    }));
    const s = serializeCheckpoint(dense({ supersededInstincts: audit }), 3_000);
    expect(s.tokenCount).toBeLessThanOrEqual(3_000);

    // Closed-episode narrative is the first-to-yield resident now that nothing
    // model-invisible remains in the text; episode headers and cores survive.
    expect(s.renderedText).toContain("[Closed stub — drill-down seqs:");
    for (let i = 0; i < 6; i++) {
      expect(s.renderedText).toContain(`### ep-${i + 1} `);
    }
    for (let i = 0; i < 10; i++) {
      expect(s.renderedText).toContain(`INST-${i + 1} [user; seq`);
    }

    // Audit-only metadata is out-of-band: it no longer yields to the budget at all.
    const raw = JSON.stringify(s.manifestArtifact);
    expect(raw).toContain("supersededInstincts");
    expect(raw).toContain('"narrowedCount":2');
    expect(raw).toContain('"evidenceSeqs":[150,160]');
  });
});
