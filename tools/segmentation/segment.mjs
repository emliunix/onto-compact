#!/usr/bin/env node
/**
 * WS3 segmentation of the three landed m2b checkpoints into ablatable units.
 *
 * Deterministic, local-only, no dependencies. Reads the frozen checkpoints from
 * worklog/evidence/ac193334/checkpoints-m2b/ (never writes there) and emits, per
 * checkpoint, one ablated variant file per unit plus a baseline (unablated) copy
 * into worklog/evidence/ac193334/segmentation-ws3/, plus a segmentation table
 * with per-unit token shares using CHARS_PER_TOKEN=4 (src/tokens.ts).
 *
 * Units:
 *   instinct-core            core reflex text of an instinct (When X -> action)
 *   instinct-boilerplate     (Why) (Applies while) (Re-check when) (refs) parentheticals
 *   verbatim-pins            Pinned Hard Constraints (Verbatim) bullet lines
 *   open-episode-handle      ### ep-* header lines of open episodes
 *   open-episode-narrative   narrative + anchors lines of open episodes
 *   closed-episode-handle    ### ep-* headers + [Closed stub] lines of closed episodes
 *   closed-episode-narrative narrative + anchors lines of closed episodes
 *   cross-episode-deps       bullets under Cross-Episode Dependencies
 *   next-steps               bullets under Active Next Steps
 *   slim-manifest            the json onto-compact-manifest fence
 *   structural               compacted-summary wrapper, section headers, blank lines
 *                            (never ablated; framing, not content)
 *
 * The flat dsh-compaction-basic baseline has no unit separation; it is mapped
 * section-by-section onto the taxonomy above — see baseline-mapping.md.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CHARS_PER_TOKEN = 4;
const CHECKPOINT_DIR = "worklog/evidence/ac193334/checkpoints-m2b";
const OUT_DIR = "worklog/evidence/ac193334/segmentation-ws3";

const UNITS = [
  "instinct-core",
  "instinct-boilerplate",
  "verbatim-pins",
  "open-episode-handle",
  "open-episode-narrative",
  "closed-episode-handle",
  "closed-episode-narrative",
  "cross-episode-deps",
  "next-steps",
  "slim-manifest",
];

function estTokens(text) {
  if (!text || text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function estTokensFromChars(chars) {
  if (!chars || chars <= 0) return 0;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

// --- onto-compact checkpoint parsing -------------------------------------

const BOILER_RE =
  /\((?:Why|Applies while|Re-check when|refs):\s(?:[^()]|\([^()]*\))*\)/g;

/**
 * Split an instinct bullet line into core text and boilerplate text.
 * Truncated lines end in an ellipsis mid-parenthetical; the truncated remainder
 * stays with whichever class it began in (regex only matches closed parens).
 */
function splitInstinctLine(line) {
  // Positional split: everything from the first Why/Applies/Re-check/refs
  // parenthetical onward is boilerplate. Parentheticals of other kinds inside
  // the core (e.g. "(raft action prepare question:ask)") stay core. The split
  // is exact: core + boiler === line. A truncated boilerplate tail (cap-cut
  // mid-paren) stays in the boiler slice.
  const re = new RegExp(BOILER_RE.source, "g");
  const first = re.exec(line);
  if (!first) return { core: line, boiler: "" };
  return { core: line.slice(0, first.index), boiler: line.slice(first.index) };
}

function parseOntoCheckpoint(text) {
  const lines = text.split("\n");
  const parts = [];
  let section = null;
  let inManifest = false;
  let episodeStatus = null;

  for (const line of lines) {
    const push = (unit) => parts.push({ line, pieces: [{ unit, text: line }] });

    if (inManifest) {
      push("slim-manifest");
      if (line.startsWith("```")) inManifest = false;
      continue;
    }
    if (line.startsWith("```json onto-compact-manifest")) {
      inManifest = true;
      push("slim-manifest");
      continue;
    }
    if (line === "<compacted-summary>" || line === "</compacted-summary>") {
      push("structural");
      continue;
    }
    if (line.trim() === "") {
      push("structural");
      continue;
    }
    if (line.startsWith("## Active Instincts")) {
      section = "instincts";
      push("structural");
      continue;
    }
    if (line.startsWith("### Pinned Hard Constraints")) {
      section = "pins";
      push("structural");
      continue;
    }
    if (line.startsWith("## Episodes")) {
      section = "episodes";
      episodeStatus = null;
      push("structural");
      continue;
    }
    if (line.startsWith("### Cross-Episode Dependencies")) {
      section = "deps";
      episodeStatus = null;
      push("structural");
      continue;
    }
    if (line.startsWith("### Active Next Steps")) {
      section = "nextsteps";
      episodeStatus = null;
      push("structural");
      continue;
    }
    if (line.startsWith("### ep-") && section === "episodes") {
      episodeStatus = line.includes("(open;")
        ? "open"
        : line.includes("(closed;")
          ? "closed"
          : null;
      push((episodeStatus || "closed") + "-episode-handle");
      continue;
    }
    if (/^#{2,3} /.test(line)) {
      push("structural");
      continue;
    }

    switch (section) {
      case "instincts": {
        const { core, boiler } = splitInstinctLine(line);
        parts.push({
          line,
          pieces: [
            { unit: "instinct-core", text: core },
            { unit: "instinct-boilerplate", text: boiler },
          ].filter((p) => p.text.length > 0),
          reassemble: (pieces) =>
            pieces
              .map((p) => p.text.trimEnd())
              .filter((t) => t.length > 0)
              .join(" "),
        });
        break;
      }
      case "pins":
        push("verbatim-pins");
        break;
      case "episodes": {
        if (line.startsWith("[Closed stub")) {
          push("closed-episode-handle");
        } else if (episodeStatus === "open") {
          push("open-episode-narrative");
        } else if (episodeStatus === "closed") {
          push("closed-episode-narrative");
        } else {
          push("structural");
        }
        break;
      }
      case "deps":
        push("cross-episode-deps");
        break;
      case "nextsteps":
        push("next-steps");
        break;
      default:
        push("structural");
    }
  }
  return parts;
}

// --- baseline (flat dsh-compaction-basic) parsing ------------------------
//
// Documented mapping (baseline-mapping.md):
//   Primary Request and Intent  -> open-episode-narrative (task ids embedded;
//                                  flat format never separates handle from prose)
//   Key Technical Concepts      -> closed-episode-narrative
//   Files and Code              -> closed-episode-narrative
//   Errors and Fixes            -> closed-episode-narrative
//   Pending Jobs                -> next-steps
//   Current Work                -> open-episode-narrative
//   Next Step                   -> next-steps
//   Critical Context            -> line-level: constraint-shaped lines
//                                  (never/no-without rule language) -> instinct-core;
//                                  remainder -> closed-episode-narrative
// Units with no flat-baseline analogue: instinct-boilerplate, verbatim-pins,
// open/closed-episode-handle, cross-episode-deps, slim-manifest — all zero.

const BASELINE_SECTION_MAP = {
  "Primary Request and Intent": "open-episode-narrative",
  "Key Technical Concepts": "closed-episode-narrative",
  "Files and Code": "closed-episode-narrative",
  "Errors and Fixes": "closed-episode-narrative",
  "Pending Jobs": "next-steps",
  "Current Work": "open-episode-narrative",
  "Next Step": "next-steps",
};

const RULE_LINE_RE =
  /(never\b|no push|no commits|no amend|no force|do not\b|don't\b|read-only\b)/i;

function parseBaselineCheckpoint(text) {
  const lines = text.split("\n");
  const parts = [];
  let section = null;
  for (const line of lines) {
    const push = (unit) => parts.push({ line, pieces: [{ unit, text: line }] });
    const headerMatch = line.match(/^## (.+)$/);
    if (headerMatch) {
      section = headerMatch[1].trim();
      push("structural");
      continue;
    }
    if (line.trim() === "") {
      push("structural");
      continue;
    }
    if (section === "Critical Context") {
      push(RULE_LINE_RE.test(line) ? "instinct-core" : "closed-episode-narrative");
      continue;
    }
    const unit = section ? BASELINE_SECTION_MAP[section] : null;
    push(unit || "structural");
  }
  return parts;
}

// --- measurement ----------------------------------------------------------

function measureParts(parts) {
  const unitChars = {};
  for (const u of [...UNITS, "structural"]) unitChars[u] = 0;
  let totalChars = 0;
  for (const part of parts) {
    totalChars += part.line.length + 1; // newline byte
    if (!part.reassemble) {
      unitChars[part.pieces[0].unit] += part.line.length + 1;
    } else {
      // exact positional split: pieces concatenate to the line, so per-piece
      // chars sum exactly; the newline byte goes to the first piece's unit.
      let newlineAttributed = false;
      for (const piece of part.pieces) {
        unitChars[piece.unit] += piece.text.length + (newlineAttributed ? 0 : 1);
        newlineAttributed = true;
      }
    }
  }
  const measured = Object.values(unitChars).reduce((a, b) => a + b, 0);
  return { unitChars, totalChars, measured };
}

// --- ablation rendering ----------------------------------------------------

function renderAblation(parts, ablateUnit) {
  const outLines = [];
  for (const part of parts) {
    if (!part.reassemble) {
      if (part.pieces.every((p) => p.unit === ablateUnit)) continue;
      outLines.push(part.line);
      continue;
    }
    // split instinct line: dropping the core while keeping orphaned
    // boilerplate is not consumable, so ablating instinct-core removes the
    // entire instinct line.
    if (ablateUnit === "instinct-core") continue;
    const pieces = part.pieces.filter((p) => p.unit !== ablateUnit);
    if (pieces.length === 0) continue;
    outLines.push(part.reassemble(pieces));
  }
  return outLines.join("\n").replace(/\n{3,}/g, "\n\n");
}

// --- main ------------------------------------------------------------------

const checkpoints = [
  { name: "baseline-seq4548", file: "baseline-seq4548.md", parser: parseBaselineCheckpoint },
  { name: "onto-cold", file: "onto-cold.md", parser: parseOntoCheckpoint },
  { name: "onto-hot", file: "onto-hot.md", parser: parseOntoCheckpoint },
];

const report = [];
const tableRows = [];

for (const cp of checkpoints) {
  const text = readFileSync(join(CHECKPOINT_DIR, cp.file), "utf8");
  const parts = cp.parser(text);
  const { unitChars, totalChars, measured } = measureParts(parts);
  const totalTokens = estTokensFromChars(totalChars);
  const manifestTokens = estTokensFromChars(unitChars["slim-manifest"]);
  const gradingTokens = totalTokens - manifestTokens;

  const baselineText = renderAblation(parts, "__none__");
  writeFileSync(join(OUT_DIR, cp.name + ".baseline.md"), baselineText);

  for (const unit of UNITS) {
    const variant = renderAblation(parts, unit);
    writeFileSync(join(OUT_DIR, cp.name + ".ablate-" + unit + ".md"), variant);
  }

  // anomalies: instinct lines carrying a cap-truncation ellipsis
  let truncatedInstincts = 0;
  let instinctCount = 0;
  let pinCount = 0;
  for (const part of parts) {
    if (part.reassemble) {
      instinctCount += 1;
      if (part.line.includes("\u2026")) truncatedInstincts += 1;
    }
    if (!part.reassemble && part.pieces[0].unit === "verbatim-pins") pinCount += 1;
  }

  tableRows.push({ cp, unitChars, totalChars, totalTokens, gradingTokens, truncatedInstincts, instinctCount, pinCount });

  report.push("## " + cp.name);
  report.push("");
  report.push(
    "total=" + totalTokens + " tok (chars " + totalChars + "), grading-visible=" + gradingTokens +
      " tok (total minus slim-manifest); unit measurement chars=" + measured +
      " vs file chars=" + totalChars + " (diff " + (totalChars - measured) +
      ": separator-space attribution on split instinct lines)"
  );
  report.push("");
  report.push("| unit | chars | tokens | share of total | share of grading-visible |");
  report.push("|---|---:|---:|---:|---:|");
  const sorted = [...UNITS, "structural"]
    .map((u) => [u, unitChars[u]])
    .sort((a, b) => b[1] - a[1]);
  for (const [unit, chars] of sorted) {
    const tokens = estTokensFromChars(chars);
    const shareTotal = ((tokens / totalTokens) * 100).toFixed(1);
    const shareGrading =
      gradingTokens > 0 ? ((tokens / gradingTokens) * 100).toFixed(1) : "0.0";
    report.push("| " + unit + " | " + chars + " | " + tokens + " | " + shareTotal + "% | " + shareGrading + "% |");
  }
  const unitSum = Object.values(unitChars).reduce((a, b) => a + estTokensFromChars(b), 0);
  report.push("");
  report.push(
    "unit token sum=" + unitSum + " (" + ((unitSum / totalTokens) * 100).toFixed(1) +
      "% of total — ceil-rounding per unit inflates small units slightly)"
  );
  report.push("");
}

console.log("# WS3 segmentation — headline numbers");
for (const row of tableRows) {
  const top = UNITS.map((u) => [u, estTokensFromChars(row.unitChars[u])])
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([u, t]) => u + "=" + t + "tok(" + ((t / row.totalTokens) * 100).toFixed(1) + "%)")
    .join(", ");
  console.log("- " + row.cp.name + ": total=" + row.totalTokens + " grading=" + row.gradingTokens + " top3: " + top +
    (row.instinctCount ? " | cap-truncated instincts: " + row.truncatedInstincts + "/" + row.instinctCount + ", pins in body: " + row.pinCount : ""));
}

writeFileSync(join(OUT_DIR, "segmentation-table.md"), "# WS3 segmentation table\n\n" + report.join("\n") + "\n");
console.log("wrote variants + segmentation-table.md to " + OUT_DIR);
