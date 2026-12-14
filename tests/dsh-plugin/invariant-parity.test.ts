import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  scanCheckpointInvariants,
  splitInstinctLine,
} from "../../packages/dsh-plugin/src/invariants.js";

interface ReproductionRow {
  seq: number;
  id: string;
  line: string;
  balanced: { coreChars: number; boilerChars: number; fires: boolean };
}

const rows = JSON.parse(
  readFileSync("tests/data/r14-instinct-line-reproductions.json", "utf8"),
) as ReproductionRow[];

function checkpoint(line: string): string {
  return [
    "<compacted-summary>",
    "## Active Instincts & Constraints",
    line,
    "## Episodes & Active State",
    "- (no episodes)",
    "</compacted-summary>",
  ].join("\n");
}

describe("P-dsh-13 Python/TypeScript invariant parity", () => {
  it("matches every count and diagnostic string on the exact r14 reproduction lines", () => {
    expect(rows.map((row) => row.seq)).toEqual([1025, 792, 1379, 402, 1728, 2162]);
    const python = JSON.parse(execFileSync(
      "python3",
      ["-c", [
        "import json, sys, tempfile",
        "from pathlib import Path",
        "sys.path.insert(0, 'tests')",
        "import checkpoint_invariant_scan as law",
        "rows = json.loads(sys.stdin.read())",
        "out = []",
        "with tempfile.TemporaryDirectory() as directory:",
        "    for row in rows:",
        "        path = Path(directory) / (str(row['seq']) + '.md')",
        "        path.write_text(row['text'])",
        "        scanned = law.scan_checkpoint(path)",
        "        core, boiler = law.split_instinct_line(row['line'])",
        "        out.append({'counts': scanned['invariants'], 'diagnostics': scanned['diagnostics'], 'coreChars': len(core), 'boilerChars': len(boiler)})",
        "print(json.dumps(out))",
      ].join("\n")],
      {
        input: JSON.stringify(rows.map((row) => ({ ...row, text: checkpoint(row.line) }))),
        encoding: "utf8",
      },
    )) as Array<{
      counts: Record<string, number>;
      diagnostics: Record<string, string[]>;
      coreChars: number;
      boilerChars: number;
    }>;

    for (const [index, row] of rows.entries()) {
      const scan = scanCheckpointInvariants(checkpoint(row.line));
      const split = splitInstinctLine(row.line);
      expect(split).toHaveLength(2);
      const [core, boiler] = split;
      expect(core.length, `${row.id}@${row.seq} core`).toBe(row.balanced.coreChars);
      expect(boiler.length, `${row.id}@${row.seq} boilerplate`).toBe(row.balanced.boilerChars);
      expect(scan.counts["INV-04"], `${row.id}@${row.seq} INV-04`).toBe(row.balanced.fires ? 1 : 0);
      expect(scan.counts, `${row.id}@${row.seq} counts`).toEqual(python[index]!.counts);
      expect(scan.diagnostics, `${row.id}@${row.seq} diagnostics`).toEqual(python[index]!.diagnostics);
      expect(core.length).toBe(python[index]!.coreChars);
      expect(boiler.length).toBe(python[index]!.boilerChars);
      expect(scan.diagnostics["INV-04"] ?? []).toEqual(row.balanced.fires
        ? [`boiler ${row.balanced.boilerChars} chars > core ${row.balanced.coreChars}: ${row.line.slice(0, 80)}`]
        : []);
    }
  });

  it("skips an unclosed opener and leaves a second closing refs clause measured", () => {
    const firstRefs = "(refs: first(outer(inner)))";
    const secondRefs = "(refs: second(outer(inner)))";
    const line = `- INST-T-01 [repo; seq 1]: When /app/a/b -> act (Why: cut (nested) (Applies while: /app/a/b stays) ${firstRefs} (Re-check when: done) ${secondRefs}`;
    const [core, boiler] = splitInstinctLine(line);
    expect(core).toBe(line.slice(0, line.indexOf("(Applies while:")));
    expect(boiler).not.toContain(firstRefs);
    expect(boiler).toContain(secondRefs);
    expect(splitInstinctLine("- INST-T-02 [repo; seq 1]: When /app/a/b -> act (Why: never closes (nested)"))
      .toEqual(["- INST-T-02 [repo; seq 1]: When /app/a/b -> act (Why: never closes (nested)", ""]);
  });

  it("matches Python whitespace and code-point lengths in counts and diagnostics", () => {
    const lines = [
      "- INST [scope:everywhere; seq 1]: CORE (Why:\u0085nested (x) " + "y".repeat(40) + ")",
      "- INST [scope:everywhere; seq 1]: CORE (Why:﻿nested (x) " + "y".repeat(40) + ")",
      "- INST [scope:everywhere; seq 1]: " + "C".repeat(20) + " 😀 (Why: " + "z".repeat(80) + ")",
    ];
    const python = JSON.parse(execFileSync(
      "python3",
      ["-c", [
        "import json, sys, tempfile",
        "from pathlib import Path",
        "sys.path.insert(0, 'tests')",
        "import checkpoint_invariant_scan as law",
        "rows = json.loads(sys.stdin.read())",
        "out = []",
        "with tempfile.TemporaryDirectory() as directory:",
        "    for row in rows:",
        "        path = Path(directory) / (str(row['seq']) + '.md')",
        "        path.write_text(row['text'])",
        "        scanned = law.scan_checkpoint(path)",
        "        core, boiler = law.split_instinct_line(row['line'])",
        "        out.append({'counts': scanned['invariants'], 'diagnostics': scanned['diagnostics'], 'coreChars': len(core), 'boilerChars': len(boiler)})",
        "print(json.dumps(out))",
      ].join("\n")],
      {
        input: JSON.stringify(lines.map((line, seq) => ({ seq, line, text: checkpoint(line) }))),
        encoding: "utf8",
      },
    )) as Array<{
      counts: Record<string, number>;
      diagnostics: Record<string, string[]>;
      coreChars: number;
      boilerChars: number;
    }>;

    for (const [index, line] of lines.entries()) {
      const [core, boiler] = splitInstinctLine(line);
      const scan = scanCheckpointInvariants(checkpoint(line));
      expect(Array.from(core).length, `code-point core length @${index}`).toBe(python[index]!.coreChars);
      expect(Array.from(boiler).length, `code-point boiler length @${index}`).toBe(python[index]!.boilerChars);
      expect(scan.counts, `counts @${index}`).toEqual(python[index]!.counts);
      expect(scan.diagnostics, `diagnostics @${index}`).toEqual(python[index]!.diagnostics);
    }
  });
});
