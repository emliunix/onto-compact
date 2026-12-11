/**
 * Iteration-3 corrective levers (iter2-validation verdict follow-ups, deterministic
 * execution only):
 *
 * 1. Dashed-UUID longest-form-wins — the bf2 `f54dd645` exact-anchor loss: truncated
 *    bare prefixes of session-evidenced thread UUIDs expand back to full width at
 *    serialization, and a bare token co-listed with its full UUID drops from anchor
 *    lists (never the reverse). Genuine short SHAs are never expanded.
 * 2. Episode-anchor UUID backstop — dashed UUIDs join the recurring-literal classes
 *    `augmentEpisodeAnchorsFromCards` attaches verbatim (extraction only), so the
 *    hot-mode anchor poverty that the iter2 verdict measured cannot starve UUID anchors.
 */
import { describe, expect, it } from "vitest";

import { serializeCheckpoint } from "../../src/memory/index.js";
import { augmentEpisodeAnchorsFromCards } from "../../src/pipeline/orchestrator.js";
import { trimAtBoundary } from "../../src/projection/tokens.js";
import {
  buildUuidEvidenceIndex,
  dedupeUuidPrefixedAnchors,
  expandUuidPrefixes,
} from "../../src/projection/scope-lint.js";
import type { CheckpointManifest, EpisodeRecord, StepCard } from "../../src/types.js";

const UUID = "f54dd645-ddf7-43e9-84a7-4921b19212a5";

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

function episode(over: Partial<EpisodeRecord> & { id: string }): EpisodeRecord {
  return {
    title: "ep",
    status: "closed",
    summary: "summary",
    anchors: [],
    seqRanges: [{ start: 1, end: 2 }],
    lastUpdatedTurn: 1,
    ...over,
  };
}

describe("iter3 dashed-UUID longest-form-wins", () => {
  it("expands a truncated bare prefix to the session-evidenced full UUID (bf2 shape)", () => {
    // The bf2 evidence: the full UUID recurs 15x across cards, the bare prefix zero times.
    const c1 = card(0, { seqRange: { start: 10, end: 12 }, assistantText: `thread ${UUID} mined` });
    const c2 = card(1, { seqRange: { start: 20, end: 22 }, assistantText: `again working in ${UUID}` });
    const index = buildUuidEvidenceIndex([c1, c2]);
    // Regression (the first iter3 replay): the bare-scan must not treat the UUID's own
    // first segment as standalone evidence — that pollution vetoed every expansion.
    expect(index.standaloneBare.has("f54dd645")).toBe(false);
    expect(expandUuidPrefixes("Compacted nmem memory f54dd645 to a 5-key index", index)).toBe(
      `Compacted nmem memory ${UUID} to a 5-key index`,
    );
  });

  it("never expands a bare token that stands independently in the session (real short SHA)", () => {
    const c1 = card(0, { seqRange: { start: 10, end: 12 }, assistantText: `thread ${UUID} mined` });
    const c2 = card(1, {
      seqRange: { start: 20, end: 22 },
      assistantText: `commit f54dd645 landed separately from thread work`,
    });
    const index = buildUuidEvidenceIndex([c1, c2]);
    expect(expandUuidPrefixes("commit f54dd645 landed", index)).toBe("commit f54dd645 landed");
  });

  it("an ellipsis-suffixed display truncation is NOT standalone evidence (bf2 T04-S05 shape)", () => {
    // The bf2 session's own assistant text truncates the thread UUID for display as
    // `f54dd645…` — that truncation vetoed the repair in the first fixed replay because
    // the independence scan counted it as a real bare identifier.
    const c1 = card(0, { seqRange: { start: 10, end: 12 }, assistantText: `thread ${UUID} mined` });
    const c2 = card(1, {
      seqRange: { start: 20, end: 22 },
      assistantText: `I compacted the long synthesis (\`f54dd645…\`) into a key index`,
    });
    const index = buildUuidEvidenceIndex([c1, c2]);
    expect(index.standaloneBare.has("f54dd645")).toBe(false);
    expect(expandUuidPrefixes("Compacted f54dd645 to a five-key index", index)).toBe(
      `Compacted ${UUID} to a five-key index`,
    );
  });

  it("never doubles the full UUID itself (the first-segment self-match regression)", () => {
    const c1 = card(0, { seqRange: { start: 10, end: 12 }, assistantText: `thread ${UUID} mined` });
    const c2 = card(1, { seqRange: { start: 20, end: 22 }, assistantText: `again ${UUID}` });
    const index = buildUuidEvidenceIndex([c1, c2]);
    expect(expandUuidPrefixes(`in ${UUID} done`, index)).toBe(`in ${UUID} done`);
  });

  it("skips ambiguous prefixes shared by two different session UUIDs", () => {
    const other = "f54dd645-0000-0000-0000-000000000000";
    const c1 = card(0, { seqRange: { start: 10, end: 12 }, assistantText: `thread ${UUID}` });
    const c2 = card(1, { seqRange: { start: 20, end: 22 }, assistantText: `other ${other}` });
    const index = buildUuidEvidenceIndex([c1, c2]);
    expect(expandUuidPrefixes("memory f54dd645 compacted", index)).toBe("memory f54dd645 compacted");
  });

  it("anchor dedup drops the bare prefix when the full UUID is co-listed — never the reverse", () => {
    const anchors = ["f54dd645", UUID, "f1e46d9", "/tmp/wt"];
    const deduped = dedupeUuidPrefixedAnchors(anchors);
    expect(deduped).toContain(UUID);
    expect(deduped).not.toContain("f54dd645");
    // A bare hex token whose UUID is NOT co-listed is untouched (real short SHA).
    expect(deduped).toContain("f1e46d9");
    expect(deduped).toContain("/tmp/wt");
  });

  it("serialization repairs truncated prefixes in anchors AND episode narrative end-to-end", () => {
    const c1 = card(0, { seqRange: { start: 10, end: 12 }, assistantText: `thread ${UUID} mined` });
    const c2 = card(1, { seqRange: { start: 20, end: 22 }, assistantText: `again ${UUID}` });
    const uuidIndex = buildUuidEvidenceIndex([c1, c2]);
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        episode({
          id: "ep-01-nmem",
          summary: "Compacted nmem memory f54dd645 to a 5-key index and saved.",
          anchors: ["f54dd645", "sha256:47f9af4c52f8"],
        }),
      ],
      instincts: [],
      pinnedConstraints: [],
    };
    const out = serializeCheckpoint(manifest, 6_000, { uuidIndex });
    expect(out.renderedText).toContain(`memory ${UUID} to a 5-key index`);
    expect(out.renderedText).not.toMatch(/(?<![0-9a-f-])f54dd645(?![0-9a-f-])/);
    // sha256 digest anchors are untouched by UUID repair (different width class entirely).
    expect(out.renderedText).toContain("sha256:47f9af4c52f8");
  });

  it("serialization without a uuid index leaves authored text byte-identical", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        episode({
          id: "ep-01-nmem",
          summary: "Compacted nmem memory f54dd645 to a 5-key index.",
          anchors: ["f54dd645"],
        }),
      ],
      instincts: [],
      pinnedConstraints: [],
    };
    const out = serializeCheckpoint(manifest, 6_000);
    expect(out.renderedText).toContain("memory f54dd645 to a 5-key index");
  });
});

describe("iter3 episode-anchor UUID backstop", () => {
  it("attaches recurring dashed UUIDs verbatim to the episode's anchors", () => {
    const c1 = card(0, { seqRange: { start: 100, end: 110 }, assistantText: `mining thread ${UUID} round one` });
    const c2 = card(1, { seqRange: { start: 120, end: 130 }, assistantText: `thread ${UUID} round two` });
    const cardsById = new Map([
      [c1.cardId, c1],
      [c2.cardId, c2],
    ]);
    const ep = episode({ id: "ep-01", status: "open", anchors: [] });
    const buckets = new Map([["ep-01", [c1.cardId, c2.cardId]]]);
    const added = augmentEpisodeAnchorsFromCards([ep], buckets, cardsById);
    expect(added).toBeGreaterThan(0);
    expect(ep.anchors).toContain(UUID);
  });

  it("never attaches a single-card UUID (one-off message-id noise)", () => {
    const c1 = card(0, { seqRange: { start: 100, end: 110 }, assistantText: `one-off thread ${UUID}` });
    const c2 = card(1, { seqRange: { start: 120, end: 130 }, assistantText: "unrelated work" });
    const cardsById = new Map([
      [c1.cardId, c1],
      [c2.cardId, c2],
    ]);
    const ep = episode({ id: "ep-01", status: "open", anchors: [] });
    const buckets = new Map([["ep-01", [c1.cardId, c2.cardId]]]);
    augmentEpisodeAnchorsFromCards([ep], buckets, cardsById);
    expect(ep.anchors).not.toContain(UUID);
  });
});

describe("iter3 hex-dash trim guard", () => {
  it("never emits a bare hex fragment when a dashed UUID is cut mid-token", () => {
    // The iter3-replay artifact: decay trimming sliced the full UUID after its first
    // segment, leaving `index f54dd645…` — a bare truncation the reader copies verbatim.
    const text =
      "Owner ruled keys only: compacted synthesis into index f54dd645-ddf7-43e9-84a7-4921b19212a5 and saved five keys (rebuild pending).";
    for (const cap of [60, 70, 80, 90]) {
      const out = trimAtBoundary(text, cap);
      expect(out).not.toMatch(/(?<![0-9a-f-])f54dd645(?![0-9a-f-])/);
    }
  });

  it("keeps whole tokens that fit entirely inside the budget", () => {
    const uuid = "f54dd645-ddf7-43e9-84a7-4921b19212a5";
    const text = `index ${uuid} done`;
    expect(trimAtBoundary(text, text.length)).toBe(text);
    // A genuine short hex token that is NOT cut mid-way survives untouched.
    expect(trimAtBoundary("commit f1e46d9 landed cleanly here", 22)).toContain("f1e46d9");
  });
});
