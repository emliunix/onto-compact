/**
 * The constitutional INV-01..06 scan, ported verbatim from `tests/checkpoint_invariant_scan.py`
 * (`parse_onto` + `scan_checkpoint`) so the live hook can run it without a Python runtime.
 *
 * The Python scanner is the law; the vitest spec asserts this port agrees with it, count for
 * count and diagnostic for diagnostic. The balanced-parenthesis clause reader is transcribed
 * one-to-one from the amended law; do not "improve" it here.
 */
export type InvariantId = "INV-01" | "INV-02" | "INV-03" | "INV-04" | "INV-05" | "INV-06";

export const INVARIANT_IDS: readonly InvariantId[] = ["INV-01", "INV-02", "INV-03", "INV-04", "INV-05", "INV-06"];

/**
 * Structural invariants the serializer guarantees deterministically:
 * - INV-01: no raw 40..64-hex digest leak
 * - INV-05: no embedded onto-compact-manifest block
 * - INV-06: no core or handle truncation
 * A violation indicates a serializer/plugin bug and fails closed in the live hook.
 */
export const HARD_STRUCTURAL_INVARIANTS: readonly InvariantId[] = ["INV-01", "INV-05", "INV-06"];

/**
 * Content-ratchet invariants that depend on LLM prose/scope authoring and are non-zero even
 * on golden replays (`itermf`, `heldout-bf2f8857-itermf`, core P-core-32 residuals):
 * measured on every live compaction and recorded honestly in `PluginReceipt.invariants`.
 */
export const SOFT_CONTENT_INVARIANTS: readonly InvariantId[] = ["INV-02", "INV-03", "INV-04"];

export interface InvariantScan {
  counts: Record<InvariantId, number>;
  diagnostics: Partial<Record<InvariantId, string[]>>;
}

const MANIFEST_FENCE_RE = /```json\s+onto-compact-manifest/;
// Python `re`\s: includes U+001C..1F and U+0085, and excludes JavaScript's extra U+FEFF.
const LABELED_PAREN_OPEN_RE = /\((?:Why|Applies while|Re-check when|refs):[ \t\n\r\f\v\u001C-\u001F\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g;
const REFS_PAREN_OPEN_RE = /\(refs:[ \t\n\r\f\v\u001C-\u001F\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g;
const SHA_RE = /(?<![\w])(?:sha256:)?[0-9a-f]{40,64}(?![\w])/i;
const SEQ_RE = /\bseq\s+\d+/g;
const TRUNC_TAIL_RE = /(…|\.\.\.)\s*$/;
const RANGE_RE = /(\d+)\.\.(\d+)/g;
const CLOSED_HDR_RE = /^### ep\S*.*\(closed; seq ([^)]+)\)/;
const ANCHORS_LINE_RE = /^\s*-\s*Anchors:/;
const VERDICT_TOKEN_RE =
  /\b(declin\w*|approv\w*|applied|applies|done\b|complet\w*|validat\w*|fix(?:ed|es)?\b|dismiss\w*|never\b|decid\w*|resolv\w*|merg\w*|shipp\w*|install\w*|enabl\w*|disabl\w*|revert\w*|rollback|kept\b|defer\w*|park\w*|block\w*|releas\w*|accept\w*|reject\w*|confirm\w*|report\w*|post\w*|answer\w*|record\w*|clarif\w*|noted)\b/i;
const SCOPE_RE =
  /((?:~|\/)[\w.+-]*(?:\/[\w.+-]+)+|\/dev\/[\w*-]+|[\w-]+\.service\b|[\w.-]+\.local\b|\b[A-Z][\w-]*-(?:DESKTOP|SERVER|HOST)\b|#[\w-]+(?:\s*:\s*#?[\w-]+)?|\b(?:dm|task)\s*:\s*[@\w][\w@:#.-]*|scope:everywhere\b)/i;

type Unit =
  | "structural"
  | "slim-manifest"
  | "session-intent"
  | "instinct"
  | "verbatim-pins"
  | "state-now"
  | "reference-anchors"
  | "closed-episode-handle"
  | "open-episode-handle"
  | "open-episode-narrative"
  | "closed-episode-narrative"
  | "cross-episode-deps"
  | "next-steps"
  | "extra-notes"
  | "working-facts";

/** Verbatim port of `parse_onto` with dual-heading macro-frame + legacy compatibility. */
export function parseOnto(text: string): Array<[Unit, string]> {
  const parts: Array<[Unit, string]> = [];
  let section:
    | "intent"
    | "standing"
    | "instincts"
    | "pins"
    | "currentstate"
    | "statenow"
    | "refanchors"
    | "episodes"
    | "deps"
    | "nextsteps"
    | "extranotes"
    | "workingfacts"
    | undefined;
  let inManifest = false;
  let episodeStatus: "open" | "closed" | undefined;
  for (const line of text.split("\n")) {
    if (inManifest) {
      parts.push(["slim-manifest", line]);
      if (line.startsWith("```")) inManifest = false;
      continue;
    }
    if (line.startsWith("```json onto-compact-manifest")) {
      inManifest = true;
      parts.push(["slim-manifest", line]);
      continue;
    }
    if (line === "<compacted-summary>" || line === "</compacted-summary>" || line.trim() === "") {
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("## Session Intent")) {
      section = "intent";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("## Standing Constraints")) {
      section = "standing";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("## Active Instincts") || line.startsWith("### Active Instincts")) {
      section = "instincts";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (
      line.startsWith("### Pinned Constraints") ||
      line.startsWith("### Pinned Hard Constraints") ||
      line.startsWith("### Episode-scoped Constraints")
    ) {
      section = "pins";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("## Current State")) {
      section = "currentstate";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("### State Now")) {
      section = "statenow";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("### Reference Anchors")) {
      section = "refanchors";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("## Episodes") || line.startsWith("### Episodes")) {
      section = "episodes";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("### Cross-Episode Dependencies")) {
      section = "deps";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("## Next Steps") || line.startsWith("### Active Next Steps")) {
      section = "nextsteps";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("## Extra Notes") || line.startsWith("### Extra Notes")) {
      section = "extranotes";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("## Working Facts") || line.startsWith("### Working Facts")) {
      section = "workingfacts";
      episodeStatus = undefined;
      parts.push(["structural", line]);
      continue;
    }
    if (line.startsWith("### ep") && section === "episodes") {
      episodeStatus = line.includes("(open;") ? "open" : line.includes("(closed;") ? "closed" : undefined;
      parts.push([`${episodeStatus ?? "closed"}-episode-handle`, line]);
      continue;
    }
    if (/^#{2,3} /.test(line)) {
      parts.push(["structural", line]);
      continue;
    }
    if (section === "intent") parts.push(["session-intent", line]);
    else if (section === "instincts") parts.push(["instinct", line]);
    else if (section === "pins") parts.push(["verbatim-pins", line]);
    else if (section === "statenow") parts.push(["state-now", line]);
    else if (section === "refanchors") parts.push(["reference-anchors", line]);
    else if (section === "episodes") {
      if (line.startsWith("[Closed stub")) parts.push(["closed-episode-handle", line]);
      else if (episodeStatus === "open") parts.push(["open-episode-narrative", line]);
      else if (episodeStatus === "closed") parts.push(["closed-episode-narrative", line]);
      else parts.push(["structural", line]);
    } else if (section === "deps") parts.push(["cross-episode-deps", line]);
    else if (section === "nextsteps") parts.push(["next-steps", line]);
    else if (section === "extranotes") parts.push(["extra-notes", line]);
    else if (section === "workingfacts") parts.push(["working-facts", line]);
    else parts.push(["structural", line]);
  }
  return parts;
}

function episodeSmallness(header: string): boolean {
  const match = CLOSED_HDR_RE.exec(header);
  if (!match) return false;
  const ranges = [...match[1]!.matchAll(RANGE_RE)];
  let total = 0;
  for (const range of ranges) total += Number(range[2]) - Number(range[1]) + 1;
  return ranges.length <= 2 && total <= 12;
}

function scanClosedEpisodesInv02(parts: Array<[Unit, string]>): [number, string[]] {
  const episodes: Array<{ header: string; narrative: string[] }> = [];
  let current: { header: string; narrative: string[] } | undefined;
  for (const [unit, line] of parts) {
    if (unit === "closed-episode-handle" && line.startsWith("### ep")) {
      current = { header: line, narrative: [] };
      episodes.push(current);
      continue;
    }
    if (unit.endsWith("episode-handle") && line.startsWith("### ep")) {
      current = undefined;
      continue;
    }
    if (current === undefined) continue;
    if (unit === "closed-episode-narrative" && line.trim() !== "") {
      if (ANCHORS_LINE_RE.test(line)) continue;
      current.narrative.push(line);
    }
  }
  let count = 0;
  const diagnostics: string[] = [];
  for (const ep of episodes) {
    const allowance = episodeSmallness(ep.header) ? 4 : 1;
    const excess = Math.max(0, ep.narrative.length - allowance);
    if (excess > 0) {
      count += excess;
      diagnostics.push(`${excess} narrative lines beyond allowance ${allowance}: ${codePointSlice(ep.header, 80)}`);
    }
    if (ep.narrative.length > 0 && !ep.narrative.some((l) => VERDICT_TOKEN_RE.test(l))) {
      count += 1;
      diagnostics.push(`verdictless closed handle: ${codePointSlice(ep.header, 80)}`);
    }
  }
  return [count, diagnostics];
}

/** Python `len` and `text[:n]`: one unit per code point, not per UTF-16 unit. */
function codePoints(text: string): string[] {
  return Array.from(text);
}

function codePointLength(text: string): number {
  return codePoints(text).length;
}

function codePointSlice(text: string, end: number): string {
  return codePoints(text).slice(0, end).join("");
}

function firstClosingLabelledClause(
  text: string,
  pattern: RegExp,
): readonly [start: number, end: number] | undefined {
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    let depth = 1;
    for (let index = match.index + 1; index < text.length; index += 1) {
      if (text[index] === "(") depth += 1;
      else if (text[index] === ")") {
        depth -= 1;
        if (depth === 0) return [match.index, index + 1] as const;
      }
    }
  }
  return undefined;
}

/** Verbatim port of `split_instinct_line`: balanced positional split, first closing refs stripped. */
export function splitInstinctLine(line: string): [string, string] {
  const match = firstClosingLabelledClause(line, LABELED_PAREN_OPEN_RE);
  if (!match) return [line, ""];
  let boiler = line.slice(match[0]);
  const refsMatch = firstClosingLabelledClause(boiler, REFS_PAREN_OPEN_RE);
  if (refsMatch) boiler = boiler.slice(0, refsMatch[0]) + boiler.slice(refsMatch[1]);
  return [line.slice(0, match[0]), boiler];
}

export function hasEmbeddedManifest(text: string): boolean {
  return MANIFEST_FENCE_RE.test(text);
}

/**
 * Verbatim port of `scan_checkpoint` for an onto-compact checkpoint text, judged as a
 * post-amendment generation (an embedded manifest block counts one INV-05 violation).
 */
export function scanCheckpointInvariants(text: string): InvariantScan {
  const onto = text.includes("<compacted-summary>");
  const parts = parseOnto(text);
  const counts: Record<InvariantId, number> = { "INV-01": 0, "INV-02": 0, "INV-03": 0, "INV-04": 0, "INV-05": 0, "INV-06": 0 };
  const diagnostics: Partial<Record<InvariantId, string[]>> = {};

  if (!onto) {
    throw new Error("onto-compact-dsh: INV scan expects an onto-compact checkpoint (no <compacted-summary> marker)");
  }

  for (const [unit, line] of parts) {
    if (unit !== "closed-episode-narrative" && unit !== "slim-manifest" && unit !== "structural") {
      if (SHA_RE.test(line)) {
        counts["INV-01"] += 1;
        (diagnostics["INV-01"] ??= []).push(codePointSlice(line, 120));
      }
    }
  }

  const [inv02, inv02Diag] = scanClosedEpisodesInv02(parts);
  counts["INV-02"] = inv02;
  if (inv02Diag.length > 0) diagnostics["INV-02"] = inv02Diag;

  if (hasEmbeddedManifest(text)) {
    counts["INV-05"] = 1;
    (diagnostics["INV-05"] ??= []).push("manifest block embedded in checkpoint text (post-amendment generation)");
  }

  for (const [unit, line] of parts) {
    if (unit === "instinct") {
      const [core, boiler] = splitInstinctLine(line);
      if (!SCOPE_RE.test(line)) {
        counts["INV-03"] += 1;
        (diagnostics["INV-03"] ??= []).push(`scopeless: ${codePointSlice(line, 100)}`);
      }
      if ((line.match(SEQ_RE) ?? []).length > 1) {
        counts["INV-03"] += 1;
        (diagnostics["INV-03"] ??= []).push(`multi-seq: ${codePointSlice(line, 100)}`);
      }
      const boilerChars = codePointLength(boiler);
      const coreChars = codePointLength(core);
      if (boilerChars > coreChars) {
        counts["INV-04"] += 1;
        (diagnostics["INV-04"] ??= []).push(`boiler ${boilerChars} chars > core ${coreChars}: ${codePointSlice(line, 80)}`);
      }
      if (TRUNC_TAIL_RE.test(core)) {
        counts["INV-06"] += 1;
        (diagnostics["INV-06"] ??= []).push(`core-truncated: ${codePointSlice(line, 100)}`);
      }
    } else if (unit.endsWith("episode-handle") && TRUNC_TAIL_RE.test(line)) {
      counts["INV-06"] += 1;
      (diagnostics["INV-06"] ??= []).push(`handle-truncated: ${codePointSlice(line, 100)}`);
    }
  }

  return { counts, diagnostics };
}

/** True when every invariant count is zero. */
export function invariantsClean(scan: InvariantScan): boolean {
  return INVARIANT_IDS.every((id) => scan.counts[id] === 0);
}

/** True when every hard structural invariant (INV-01, INV-05, INV-06) count is zero. */
export function structuralInvariantsClean(scan: InvariantScan): boolean {
  return HARD_STRUCTURAL_INVARIANTS.every((id) => scan.counts[id] === 0);
}
