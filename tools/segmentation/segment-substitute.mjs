#!/usr/bin/env node
/**
 * WS5a substitution variants: closed-episode narrative prose REPLACED by
 * one-line handles, rather than deleted outright.
 *
 * Sibling of tools/segmentation/segment.mjs: deterministic, local-only, no
 * dependencies. It writes ONLY new files
 *   worklog/evidence/ac193334/segmentation-ws3/<family>.substitute-closed-narrative-with-handles.md
 * and never touches the frozen checkpoints or the existing WS3 variant files.
 *
 * Semantics per family:
 *
 *   onto-cold / onto-hot:
 *     The checkpoints already carry exactly the contract's handle line as the
 *     episode header:
 *       ### ep-NN-id — title (closed; seq a..b, c..d)
 *     Substitution therefore removes closed-episode narrative prose, anchor
 *     bullet lines, and redundant `[Closed stub]` lines, while KEEPING the
 *     `### ep-` closed-episode header lines themselves. The isolated delta
 *     against `ablate-closed-episode-narrative` is only the removal of the
 *     redundant stub re-statement; against `baseline` it is narrative+stub
 *     collapse into the already-present one-line handle. Open episodes are
 *     untouched.
 *
 *   baseline-seq4548:
 *     The flat checkpoint has no episode headers, so substitution inserts one
 *     handle line per substituted closed-narrative unit, composed ONLY of
 *     addressing tokens extractable from the deleted prose itself (task ids,
 *     worktree roots, paths, session/artifact anchors). No full SHAs/digests
 *     or message facts are copied back: 40-hex SHAs are truncated to 7 chars
 *     and 64-hex digests are dropped. Seq ranges are not derivable from the
 *     flat checkpoint and are therefore omitted (documented limitation).
 *
 * The script prints a byte-level sanity report comparing each substitution
 * variant against the family baseline and the deletion variant.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CHECKPOINT_DIR = "worklog/evidence/ac193334/checkpoints-m2b";
const OUT_DIR = "worklog/evidence/ac193334/segmentation-ws3";
const VARIANT = "substitute-closed-narrative-with-handles";

function parseOntoLines(text) {
  const lines = text.split("\n");
  const parsed = [];
  let section = null;
  let inManifest = false;
  let episodeStatus = null;
  for (const line of lines) {
    if (inManifest) {
      parsed.push({ line, kind: "manifest" });
      if (line.startsWith("```")) inManifest = false;
      continue;
    }
    if (line.startsWith("```json onto-compact-manifest")) {
      inManifest = true;
      parsed.push({ line, kind: "manifest" });
      continue;
    }
    if (line.startsWith("## Active Instincts")) section = "instincts";
    else if (line.startsWith("### Pinned Hard Constraints")) section = "pins";
    else if (line.startsWith("## Episodes")) {
      section = "episodes";
      episodeStatus = null;
    } else if (line.startsWith("### Cross-Episode Dependencies")) {
      section = "deps";
      episodeStatus = null;
    } else if (line.startsWith("### Active Next Steps")) {
      section = "nextsteps";
      episodeStatus = null;
    }

    if (line.startsWith("### ep-") && section === "episodes") {
      episodeStatus = line.includes("(open;")
        ? "open"
        : line.includes("(closed;")
          ? "closed"
          : null;
      parsed.push({ line, kind: episodeStatus + "-header" });
      continue;
    }
    if (section === "episodes" && episodeStatus === "closed") {
      if (line.startsWith("[Closed stub")) {
        parsed.push({ line, kind: "closed-stub" });
        continue;
      }
      if (line.startsWith("- Anchors:")) {
        parsed.push({ line, kind: "closed-anchors" });
        continue;
      }
      if (line.trim() !== "") {
        parsed.push({ line, kind: "closed-narrative" });
        continue;
      }
    }
    if (section === "episodes" && episodeStatus === "open" && line.trim() !== "") {
      parsed.push({ line, kind: "open-content" });
      continue;
    }
    parsed.push({ line, kind: "other" });
  }
  return parsed;
}

function substituteOnto(text) {
  const parsed = parseOntoLines(text);
  const out = [];
  const stats = {
    closedHeadersKept: 0,
    narrativeLinesRemoved: 0,
    anchorLinesRemoved: 0,
    stubLinesRemoved: 0,
  };
  for (const part of parsed) {
    if (part.kind === "closed-header") {
      stats.closedHeadersKept += 1;
      out.push(part.line);
      continue;
    }
    if (part.kind === "closed-narrative") {
      stats.narrativeLinesRemoved += 1;
      continue;
    }
    if (part.kind === "closed-anchors") {
      stats.anchorLinesRemoved += 1;
      continue;
    }
    if (part.kind === "closed-stub") {
      stats.stubLinesRemoved += 1;
      continue;
    }
    out.push(part.line);
  }
  return { text: out.join("\n").replace(/\n{3,}/g, "\n\n"), stats };
}

const CLOSED_SECTIONS = new Set([
  "Key Technical Concepts",
  "Files and Code",
  "Errors and Fixes",
]);

const RULE_LINE_RE =
  /(never\b|no push|no commits|no amend|no force|do not\b|don't\b|read-only\b)/i;

function extractHandleTokens(lines) {
  const taskIds = new Set();
  const paths = new Set();
  const joined = lines.join("\n");
  for (const m of joined.matchAll(/#bub-worksapce:#\d+/g)) taskIds.add(m[0]);
  // Loose task mentions (#17 / #15) as they appear in flat prose.
  for (const m of joined.matchAll(/(?<![\w/.-])#1[0-9](?!\d)/g)) taskIds.add(m[0]);
  for (const m of joined.matchAll(/\/tmp\/systemf-task-\d+(?:\/bub)?/g)) {
    paths.add(m[0].replace(/\/bub$/, ""));
  }
  for (const m of joined.matchAll(/\/home\/liu\/[\w./-]*tape_store\.db/g)) paths.add(m[0]);
  for (const m of joined.matchAll(/evidence\/bub-task-\d+/g)) paths.add(m[0] + "/");
  const bits = [];
  if (taskIds.size > 0) bits.push("tasks " + [...taskIds].sort().join("/"));
  if (paths.size > 0) bits.push("roots " + [...paths].sort().join(", "));
  return bits.join("; ");
}

function substituteBaseline(text) {
  const lines = text.split("\n");
  const out = [];
  let section = null;
  let pendingClosedLines = [];
  const stats = {
    sectionsSubstituted: 0,
    narrativeLinesRemoved: 0,
    criticalContextFactLinesRemoved: 0,
    handleLinesInserted: 0,
  };

  const emitPendingHandle = () => {
    if (pendingClosedLines.length === 0) return;
    const summary = extractHandleTokens(pendingClosedLines);
    if (summary.length > 0) {
      out.push(
        "- [Closed-episode handle — " +
          section +
          ": " +
          summary +
          "; narrative searchable in session ac193334 history]"
      );
      stats.handleLinesInserted += 1;
    } else {
      out.push(
        "- [Closed-episode handle — " +
          section +
          ": narrative searchable in session ac193334 history]"
      );
      stats.handleLinesInserted += 1;
    }
    pendingClosedLines = [];
  };

  for (const line of lines) {
    const headerMatch = line.match(/^## (.+)$/);
    if (headerMatch) {
      emitPendingHandle();
      section = headerMatch[1].trim();
      out.push(line);
      continue;
    }
    if (CLOSED_SECTIONS.has(section) && line.trim() !== "") {
      stats.narrativeLinesRemoved += 1;
      pendingClosedLines.push(line);
      continue;
    }
    if (section === "Critical Context" && line.trim() !== "" && !RULE_LINE_RE.test(line)) {
      stats.criticalContextFactLinesRemoved += 1;
      pendingClosedLines.push(line);
      continue;
    }
    out.push(line);
  }
  emitPendingHandle();
  stats.sectionsSubstituted = stats.handleLinesInserted;
  return { text: out.join("\n").replace(/\n{3,}/g, "\n\n"), stats };
}

function countDiffLines(a, b) {
  const multiset = (arr) => {
    const m = new Map();
    for (const x of arr) m.set(x, (m.get(x) || 0) + 1);
    return m;
  };
  const am = multiset(a.split("\n"));
  const bm = multiset(b.split("\n"));
  let removed = 0;
  let added = 0;
  for (const [line, n] of am) removed += Math.max(0, n - (bm.get(line) || 0));
  for (const [line, n] of bm) added += Math.max(0, n - (am.get(line) || 0));
  return { removed, added };
}

const checkpoints = [
  { name: "baseline-seq4548", file: "baseline-seq4548.md", substitute: substituteBaseline },
  { name: "onto-cold", file: "onto-cold.md", substitute: substituteOnto },
  { name: "onto-hot", file: "onto-hot.md", substitute: substituteOnto },
];

for (const cp of checkpoints) {
  const text = readFileSync(join(CHECKPOINT_DIR, cp.file), "utf8");
  const { text: substituted, stats } = cp.substitute(text);
  const outPath = join(OUT_DIR, cp.name + "." + VARIANT + ".md");
  writeFileSync(outPath, substituted);

  const deletion = readFileSync(
    join(OUT_DIR, cp.name + ".ablate-closed-episode-narrative.md"),
    "utf8"
  );
  const vsBaseline = countDiffLines(text, substituted);
  const vsDeletion = countDiffLines(deletion, substituted);
  console.log(cp.name + ": wrote " + outPath);
  console.log("  stats " + JSON.stringify(stats));
  console.log(
    "  bytes baseline=" + Buffer.byteLength(text) +
      " substitute=" + Buffer.byteLength(substituted) +
      " deletion=" + Buffer.byteLength(deletion)
  );
  console.log(
    "  line multiset diff vs baseline: removed=" + vsBaseline.removed +
      " added=" + vsBaseline.added +
      " | vs deletion: removed=" + vsDeletion.removed +
      " added=" + vsDeletion.added
  );
}
