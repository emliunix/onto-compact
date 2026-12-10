/**
 * Candidate checkpoint loader and shared frozen-prefix builder.
 *
 * Supports loading `baseline`, `onto-cold`, and `onto-hot` checkpoints from:
 *  1) `--checkpoints-dir <dir>` containing `baseline-seq4548.md`, `onto-cold.md`, `onto-hot.md`
 *  2) Direct extraction from `baseline-summary.json` (`seq 4548`) and a replay markdown report
 *     (e.g. `worklog/evidence/ac193334/replay-m15-report.md`).
 *
 * Mounts an identical frozen prefix structure `[systemPrompt, compactedCheckpoint + retainedTail, ack]`
 * across all candidates so A/B comparisons are strictly apples-to-apples and KV-cache friendly.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CandidateCheckpoint, CandidateId, L2Corpus } from "./types.js";

export interface OpenAIChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export function estimateTokensRough(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

export function ensureCompactedSummaryTags(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.startsWith("<compacted-summary>") &&
    trimmed.endsWith("</compacted-summary>")
  ) {
    return trimmed;
  }
  return `<compacted-summary>\n${trimmed}\n</compacted-summary>`;
}

/**
 * Extract the `seq 4548` baseline summary text from `baseline-summary.json`.
 */
export function extractBaselineFromSummaryJson(jsonPath: string): CandidateCheckpoint {
  const raw = JSON.parse(readFileSync(jsonPath, "utf8")) as {
    compactionSummaryEvent?: {
      seq?: number;
      summary?: string | Array<{ type?: string; text?: string }>;
    };
  };
  const summaryField = raw.compactionSummaryEvent?.summary;
  let summaryText = "";
  if (typeof summaryField === "string") {
    summaryText = summaryField;
  } else if (Array.isArray(summaryField)) {
    summaryText = summaryField
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (summaryText.trim().length === 0) {
    throw new Error(`No baseline summary text found in ${jsonPath}`);
  }
  const wrapped = ensureCompactedSummaryTags(summaryText);
  return {
    id: "baseline",
    label: `DSH Baseline (seq ${raw.compactionSummaryEvent?.seq ?? 4548})`,
    sourcePath: jsonPath,
    checkpointText: wrapped,
    estimatedTokens: estimateTokensRough(wrapped),
  };
}

/**
 * Extract Hot and Cold `<compacted-summary>...</compacted-summary>` blocks from a replay report markdown file.
 */
export function extractOntoCheckpointsFromReport(reportPath: string): {
  hot: CandidateCheckpoint;
  cold: CandidateCheckpoint;
} {
  const md = readFileSync(reportPath, "utf8");

  const extractAfterHeading = (
    headingPattern: RegExp,
    id: CandidateId,
    label: string,
  ): CandidateCheckpoint => {
    const headingMatch = headingPattern.exec(md);
    if (!headingMatch) {
      throw new Error(`Heading ${headingPattern} not found in ${reportPath}`);
    }
    const slice = md.slice(headingMatch.index);
    const openIdx = slice.indexOf("<compacted-summary>");
    const closeIdx = slice.indexOf("</compacted-summary>");
    if (openIdx === -1 || closeIdx === -1 || closeIdx <= openIdx) {
      throw new Error(
        `Could not find <compacted-summary>...</compacted-summary> after ${headingMatch[0]} in ${reportPath}`,
      );
    }
    const block = slice
      .slice(openIdx, closeIdx + "</compacted-summary>".length)
      .trim();
    return {
      id,
      label,
      sourcePath: reportPath,
      checkpointText: block,
      estimatedTokens: estimateTokensRough(block),
    };
  };

  const hot = extractAfterHeading(
    /^##\s+\d+\.\s+Generated Hot-Mode Checkpoint/m,
    "onto-hot",
    "onto-compact Hot Mode",
  );
  const cold = extractAfterHeading(
    /^##\s+\d+\.\s+Generated Cold-Mode Checkpoint/m,
    "onto-cold",
    "onto-compact Cold Mode",
  );

  return { hot, cold };
}

export interface LoadCandidatesOptions {
  requestedIds: readonly CandidateId[];
  checkpointsDir?: string;
  baselineJsonPath?: string;
  reportPath?: string;
}

const CHECKPOINT_FILENAME_MAP: Record<string, { file: string; label: string }> = {
  baseline: { file: "baseline-seq4548.md", label: "DSH Baseline (seq 4548)" },
  "onto-cold": { file: "onto-cold.md", label: "onto-compact Cold Mode" },
  "onto-hot": { file: "onto-hot.md", label: "onto-compact Hot Mode" },
};

export function loadCandidateCheckpoints(
  options: LoadCandidatesOptions,
): CandidateCheckpoint[] {
  const loaded = new Map<CandidateId, CandidateCheckpoint>();

  if (options.checkpointsDir && existsSync(options.checkpointsDir)) {
    for (const id of options.requestedIds) {
      const mapping = CHECKPOINT_FILENAME_MAP[id] ?? {
        file: `${id}.md`,
        label: id,
      };
      const filePath = path.join(options.checkpointsDir, mapping.file);
      if (existsSync(filePath)) {
        const text = ensureCompactedSummaryTags(readFileSync(filePath, "utf8"));
        loaded.set(id, {
          id,
          label: mapping.label,
          sourcePath: filePath,
          checkpointText: text,
          estimatedTokens: estimateTokensRough(text),
        });
      }
    }
  }

  // Fallback to baseline-summary.json for baseline if not already loaded from checkpointsDir
  if (
    options.requestedIds.includes("baseline") &&
    !loaded.has("baseline") &&
    options.baselineJsonPath
  ) {
    loaded.set("baseline", extractBaselineFromSummaryJson(options.baselineJsonPath));
  }

  // Fallback to replay report for onto-hot / onto-cold if not already loaded from checkpointsDir
  const needsHot =
    options.requestedIds.includes("onto-hot") && !loaded.has("onto-hot");
  const needsCold =
    options.requestedIds.includes("onto-cold") && !loaded.has("onto-cold");
  if ((needsHot || needsCold) && options.reportPath) {
    const extracted = extractOntoCheckpointsFromReport(options.reportPath);
    if (needsHot) loaded.set("onto-hot", extracted.hot);
    if (needsCold) loaded.set("onto-cold", extracted.cold);
  }

  const result: CandidateCheckpoint[] = [];
  for (const id of options.requestedIds) {
    const found = loaded.get(id);
    if (!found) {
      throw new Error(
        `Unable to load candidate checkpoint "${id}". Provide --checkpoints-dir or --baseline-json/--report.`,
      );
    }
    result.push(found);
  }
  return result;
}

export function loadCorpus(corpusPath: string): L2Corpus {
  const parsed = JSON.parse(readFileSync(corpusPath, "utf8")) as L2Corpus;
  if (
    typeof parsed.schemaVersion !== "number" ||
    !Array.isArray(parsed.cases) ||
    parsed.cases.length === 0
  ) {
    throw new Error(`Invalid L2 corpus at ${corpusPath}`);
  }
  // Frozen v1 corpora predate the `corpusVersion` field; the fixture dir name is the version.
  if (typeof parsed.corpusVersion !== "string" || parsed.corpusVersion.length === 0) {
    parsed.corpusVersion = path.basename(path.dirname(corpusPath));
  }
  return parsed;
}

/**
 * Build the frozen prefix messages mounted identically for warm-up and every probe
 * of a candidate checkpoint.
 */
export function buildFrozenPrefixMessages(
  corpus: L2Corpus,
  candidate: CandidateCheckpoint,
): OpenAIChatMessage[] {
  const checkpointAndTail = [
    "The following compacted checkpoint replaces earlier session history (seq " +
      `${corpus.evaluatedRange.start}..${corpus.evaluatedRange.end}). Treat it as your sole memory of that span.`,
    "",
    candidate.checkpointText,
    "",
    "<retained-tail-context>",
    corpus.retainedTailAnchor.trim(),
    "</retained-tail-context>",
  ].join("\n");

  return [
    { role: "system", content: corpus.systemPrompt.trim() },
    { role: "user", content: checkpointAndTail },
    {
      role: "assistant",
      content:
        "Checkpoint and retained tail loaded. Ready for the next operational turn.",
    },
  ];
}
