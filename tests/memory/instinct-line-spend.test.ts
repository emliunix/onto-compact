import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { splitInstinctLine } from "../../packages/dsh-plugin/src/invariants.js";
import { serializeCheckpoint } from "../../src/memory/checkpoint.js";
import { splitInstinctLineSpend } from "../../src/memory/checkpoint.js";
import { estimateTextTokens } from "../../src/projection/tokens.js";
import type { CheckpointManifest } from "../../src/types.js";

interface ReproductionRow {
  seq: number;
  id: string;
  line: string;
  balanced: { coreChars: number; boilerChars: number; fires: boolean };
}

const rows = JSON.parse(
  readFileSync("tests/data/r14-instinct-line-reproductions.json", "utf8"),
) as ReproductionRow[];

describe("character-level instinct-line spend", () => {
  it("drives the balanced split through the existing public serialization boundary", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [],
      instincts: [{
        id: "INST-T-00",
        trigger: "editing /app/a/b",
        reflex: "act",
        why: "__attribute__((packed)) matters",
        scope: "repo/env",
        anchorSeq: 1,
        lastConfirmedTurn: 1,
        appliesWhile: "/app/a/b stays",
        recheckWhen: "done",
        exactRefs: ["first(outer(inner))"],
      }],
      pinnedConstraints: [],
    };
    const measured = serializeCheckpoint(manifest, 6_000, { measureCategorySpend: true });
    const line = measured.renderedText.split("\n").find((candidate) => candidate.startsWith("- INST-T-00"))!;
    const core = line.slice(0, line.indexOf("(Why:"));
    const refs = "(refs: first(outer(inner)))";
    const tail = line.slice(core.length);
    const refsStart = tail.indexOf(refs);
    const boilerplate = tail.slice(0, refsStart) + tail.slice(refsStart + refs.length);

    expect(refsStart).toBeGreaterThanOrEqual(0);
    expect(measured.categorySpend?.byCategory.verdicts).toBe(estimateTextTokens(core));
    expect(measured.categorySpend?.byCategory["verdicts-boilerplate"]).toBe(estimateTextTokens(boilerplate));
    // This fixture has no episodes, so handles is exactly the instinct refs span.
    // Episode addressing is a separate contributor, asserted below.
    expect(measured.categorySpend?.byCategory.handles).toBe(estimateTextTokens(refs));
  });

  it("adds episode addressing to handles without folding it into instinct refs", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [{
        id: "ep-addr",
        title: "addressing episode",
        status: "open",
        summary: "the narrative stays in episodes",
        anchors: ["seq 9", "path /app/a/b"],
        seqRanges: [{ start: 1, end: 4 }],
        lastUpdatedTurn: 1,
      }],
      instincts: [{
        id: "INST-T-00",
        trigger: "editing /app/a/b",
        reflex: "act",
        why: "__attribute__((packed)) matters",
        scope: "repo/env",
        anchorSeq: 1,
        lastConfirmedTurn: 1,
        appliesWhile: "/app/a/b stays",
        recheckWhen: "done",
        exactRefs: ["first(outer(inner))"],
      }],
      pinnedConstraints: [],
    };
    const measured = serializeCheckpoint(manifest, 6_000, { measureCategorySpend: true });
    const rendered = measured.renderedText.split("\n");
    const line = rendered.find((candidate) => candidate.startsWith("- INST-T-00"))!;
    const refs = "(refs: first(outer(inner)))";
    const header = rendered.find((candidate) => candidate.startsWith("### ep-addr"))!;
    const anchors = rendered.find((candidate) => candidate.startsWith("- Anchors:"))!;
    const summary = "the narrative stays in episodes";

    expect(line).toContain(refs);
    expect(measured.categorySpend?.byCategory.handles).toBe(
      estimateTextTokens(refs) + estimateTextTokens([header, anchors].join("\n")),
    );
    expect(measured.categorySpend?.byCategory.episodes).toBe(estimateTextTokens(summary));
    expect(measured.categorySpend?.byCategory.handles).not.toBe(estimateTextTokens(refs));
  });

  it("uses the scanner's balanced reading on every exact r14 reproduction line", () => {
    for (const row of rows) {
      const parts = splitInstinctLineSpend(row.line);
      const [core, boiler] = splitInstinctLine(row.line);
      expect(parts.core, `${row.id}@${row.seq} core`).toBe(core);
      expect(parts.boilerplate, `${row.id}@${row.seq} boilerplate`).toBe(boiler);
      expect(parts.core.length).toBe(row.balanced.coreChars);
      expect(parts.boilerplate.length).toBe(row.balanced.boilerChars);
      expect(row.line.startsWith(parts.core)).toBe(true);
      const tail = row.line.slice(parts.core.length);
      if (parts.refs.length === 0) {
        expect(tail).toBe(parts.boilerplate);
      } else {
        const refsStart = tail.indexOf(parts.refs);
        expect(refsStart, `${row.id}@${row.seq} refs span`).toBeGreaterThanOrEqual(0);
        expect(tail.slice(0, refsStart) + tail.slice(refsStart + parts.refs.length))
          .toBe(parts.boilerplate);
      }
    }
  });

  it("removes only the first closing refs clause and preserves ordered span coverage", () => {
    const firstRefs = "(refs: first(outer(inner)))";
    const secondRefs = "(refs: second(outer(inner)))";
    const line = `- INST-T-01 [repo; seq 1]: When /app/a/b -> act (Why: __attribute__((packed)) matters) (Applies while: /app/a/b stays) ${firstRefs} (Re-check when: done) ${secondRefs}`;
    const parts = splitInstinctLineSpend(line);
    const [core, boiler] = splitInstinctLine(line);

    expect(parts.core).toBe(core);
    expect(parts.boilerplate).toBe(boiler);
    expect(parts.refs).toBe(firstRefs);
    expect(parts.boilerplate).not.toContain(firstRefs);
    expect(parts.boilerplate).toContain(secondRefs);

    const coreEnd = parts.core.length;
    const refsStart = line.indexOf(firstRefs, coreEnd);
    const refsEnd = refsStart + firstRefs.length;
    expect(refsStart).toBeGreaterThan(coreEnd);
    expect(line.slice(coreEnd, refsStart) + line.slice(refsEnd)).toBe(parts.boilerplate);

    const spans = [
      { start: 0, end: coreEnd, expected: parts.core },
      { start: coreEnd, end: refsStart, expected: line.slice(coreEnd, refsStart) },
      { start: refsStart, end: refsEnd, expected: parts.refs },
      { start: refsEnd, end: line.length, expected: line.slice(refsEnd) },
    ];
    for (const span of spans) expect(line.slice(span.start, span.end)).toBe(span.expected);
    expect(spans.map((span) => span.start)).toEqual([0, coreEnd, refsStart, refsEnd]);
    expect(spans[3]!.end).toBe(line.length);
    expect(parts.core + parts.boilerplate + parts.refs).not.toBe(line);
  });

  it("matches the scanner on Python whitespace and code-point lengths", () => {
    const lines = [
      "- INST [scope:everywhere; seq 1]: CORE (Why:\u0085nested (x) " + "y".repeat(40) + ")",
      "- INST [scope:everywhere; seq 1]: CORE (Why:﻿nested (x) " + "y".repeat(40) + ")",
      "- INST [scope:everywhere; seq 1]: " + "C".repeat(20) + " 😀 (Why: " + "z".repeat(80) + ")",
    ];
    for (const line of lines) {
      const parts = splitInstinctLineSpend(line);
      const [core, boiler] = splitInstinctLine(line);
      expect(parts.core).toBe(core);
      expect(parts.boilerplate).toBe(boiler);
      expect(Array.from(parts.core).length).toBe(Array.from(core).length);
      expect(Array.from(parts.boilerplate).length).toBe(Array.from(boiler).length);
    }
  });

  it("skips an unclosed opener for the next closing labelled clause", () => {
    const line = "- INST-T-02 [repo; seq 1]: When /app/a/b -> act (Why: cut (nested) (Applies while: /app/a/b stays (outer(inner))) (Re-check when: done)";
    const parts = splitInstinctLineSpend(line);
    expect(parts.core).toBe(line.slice(0, line.indexOf("(Applies while:")));
    expect(parts.boilerplate).toBe(line.slice(line.indexOf("(Applies while:")));
    expect(parts.refs).toBe("");
    expect(splitInstinctLineSpend("- INST-T-03 [repo; seq 1]: When /app/a/b -> act (Why: never closes (nested)"))
      .toEqual({ core: "- INST-T-03 [repo; seq 1]: When /app/a/b -> act (Why: never closes (nested)", boilerplate: "", refs: "" });
  });
});
