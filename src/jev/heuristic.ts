/**
 * Deterministic heuristic fallback for Stage 1A/1B scanning, pin extraction,
 * episode menu sanitization, technical-payload detection, and heuristic supersession.
 */
import { serializeStepCardForJev } from "../projection/projector.js";
import { estimateTextTokens, trimAtBoundary } from "../projection/tokens.js";
import { isPassiveNotificationBanner } from "../projection/scope-lint.js";
import type { CategoryPredicateDefinition } from "../categories/predicates.js";
import type {
  BorderlineCard,
  EpisodeDefinition,
  InstinctPredicates,
  InstinctRecord,
  JevScanStats,
  KeepValueLevel,
  Pass0Ontology,
  Pass1ScanResult,
  PinnedConstraint,
  Stage1AScore,
  Stage1BClassification,
  StepCard,
  SupersessionDecision,
} from "../types.js";


/**
 * Compute top-1 minus top-2 probability margin (`p1 - p2`) and normalized Shannon entropy
 * (`H / ln(K)`) for Stage 1B `choose(episode_id)` calibration telemetry.
 */
export function computeChooseDistributionMetrics(
  distribution: readonly number[] | undefined,
  optionCount: number,
  fallbackConfidence: number,
): { margin: number; normalizedEntropy: number } {
  const k = Math.max(1, optionCount);
  if (k === 1) {
    return { margin: 1, normalizedEntropy: 0 };
  }

  let probs: number[];
  if (distribution && distribution.length >= 2) {
    const sum = distribution.reduce((s, v) => s + Math.max(0, v), 0);
    probs =
      sum > 0
        ? distribution.map((v) => Math.max(0, v) / sum)
        : Array.from({ length: k }, () => 1 / k);
  } else {
    const top1 = Math.max(1 / k, Math.min(1, fallbackConfidence));
    const rem = Math.max(0, 1 - top1) / (k - 1);
    probs = [top1, ...Array.from({ length: k - 1 }, () => rem)];
  }

  const sorted = [...probs].sort((a, b) => b - a);
  const top1 = sorted[0] ?? 0;
  const top2 = sorted[1] ?? 0;
  const margin = Math.max(0, Math.min(1, top1 - top2));

  let entropy = 0;
  for (const p of probs) {
    if (p > 1e-12) {
      entropy -= p * Math.log(p);
    }
  }
  const maxEntropy = Math.log(probs.length);
  const normalizedEntropy =
    maxEntropy > 0 ? Math.max(0, Math.min(1, entropy / maxEntropy)) : 0;

  return { margin, normalizedEntropy };
}

const HARD_CONSTRAINT_LINE_RE =
  /\b(never|must not|do not|don't|only when|explicit approval|question card|approval|approve|forbidden|read-only|mode=ro|private message|do not leak|never print|secret|token|credential|force-push|amend|landing target|no live|stays untouched|untouched|strictly isolated|do not touch|do not push|do not merge|do not install|do not restart|never commit|never run|no message text)\b/i;

const NOISY_TRACEBACK_LINE_RE =
  /^(?:Traceback \(most recent call last\)|File "|at \S+ \(|Error: code run failed|ToolCallError:|AssertionError:|import |from \S+ import |const \w+\s*=|let \w+\s*=|function \w+\(|\|.*\||The following workspace instructions may be relevant|More specific instructions take precedence|They do not override system)/i;

function extractConstraintExcerpt(
  rawText: string,
  maxChars: number,
): { text: string; excerpted: boolean } | undefined {
  const cleaned = rawText
    .replace(/<\/?system-reminder>/gi, "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!cleaned || isPassiveNotificationBanner(cleaned)) return undefined;

  const rawLines = cleaned.split("\n");
  const matched: string[] = [];
  const seen = new Set<string>();
  let droppedContent = false;

  for (const rawLine of rawLines) {
    const line = rawLine.trim().replace(/^[-*•]\s+/, "");
    if (line.length < 20) {
      if (line.length > 0) droppedContent = true;
      continue;
    }
    if (isPassiveNotificationBanner(line) || NOISY_TRACEBACK_LINE_RE.test(line)) {
      droppedContent = true;
      continue;
    }
    if (!HARD_CONSTRAINT_LINE_RE.test(line)) {
      droppedContent = true;
      continue;
    }
    // Skip lines that look like minified code dumps rather than natural-language rules
    if (/^\{".*":/.test(line) && !line.includes(" ")) {
      droppedContent = true;
      continue;
    }

    if (line.length > maxChars) {
      const sentences = line.split(/(?<=[.!?])\s+/);
      for (const s of sentences) {
        const st = s.trim();
        if (st.length >= 20 && HARD_CONSTRAINT_LINE_RE.test(st)) {
          const key = st.toLowerCase().slice(0, 80);
          if (!seen.has(key)) {
            seen.add(key);
            const piece = st.length <= maxChars ? st : trimAtBoundary(st, maxChars, "");
            if (piece.length < st.length) droppedContent = true;
            const joinedLen =
              matched.length === 0 ? piece.length : matched.join(" ; ").length + 3 + piece.length;
            if (matched.length > 0 && joinedLen > maxChars) {
              droppedContent = true;
              break;
            }
            matched.push(piece);
          }
        } else if (st.length > 0) {
          droppedContent = true;
        }
      }
    } else {
      const key = line.toLowerCase().slice(0, 80);
      if (!seen.has(key)) {
        seen.add(key);
        const joinedLen =
          matched.length === 0 ? line.length : matched.join(" ; ").length + 3 + line.length;
        if (matched.length > 0 && joinedLen > maxChars) {
          droppedContent = true;
          break;
        }
        matched.push(line);
      }
    }
    if (matched.join(" ; ").length >= maxChars) {
      droppedContent = true;
      break;
    }
  }

  if (matched.length === 0) return undefined;
  const joined = matched.join(" ; ");
  if (joined.length <= maxChars) {
    return { text: joined, excerpted: droppedContent };
  }
  return { text: trimAtBoundary(joined, maxChars, ""), excerpted: true };
}

/**
 * Extract verbatim hard-constraint text from a JEV-flagged card across direct user/reviewer
 * excerpts, assistant confirmations, AND Code-Mode PTC/tool payloads (e.g. reading a task
 * card, DM, or workspace instructions, or recording an approval/privacy gate).
 * Strictly rejects passive inbox/reminder notification banners and routine tracebacks.
 */
export function extractPinText(
  card: StepCard,
  maxPinTokens = 300,
): { text: string; seq: number; excerpted?: boolean } | undefined {
  const maxChars = Math.max(160, maxPinTokens * 4);
  const parts: string[] = [];
  let seq = card.seqRange.start;
  let hasSubstantiveUserConstraint = false;
  let excerpted = false;

  for (const u of card.userExcerpts) {
    const body = u.fullText.trim();
    if (body.length === 0) continue;
    if (isPassiveNotificationBanner(body)) continue;
    if (
      u.sourceKind === "user" ||
      u.sourceKind === "agent-message" ||
      u.sourceKind === "agent-instructions"
    ) {
      const cleaned = body.replace(/<\/?system-reminder>/gi, "").trim();
      if (cleaned.length <= maxChars || u.sourceKind === "user") {
        // Keep direct user directives verbatim so `buildPinnedConstraints` decides whether the
        // directive fits intact or falls back to an explicitly labeled paraphrase with `seq <N>`.
        seq = u.seq;
        hasSubstantiveUserConstraint = true;
        parts.push(`[${u.sourceKind} seq ${u.seq}] ${cleaned}`);
      } else {
        const excerpt = extractConstraintExcerpt(cleaned, maxChars);
        if (excerpt) {
          seq = u.seq;
          hasSubstantiveUserConstraint = true;
          if (excerpt.excerpted) excerpted = true;
          parts.push(`[${u.sourceKind} seq ${u.seq}] ${excerpt.text}`);
        }
      }
    }
  }

  // Include assistant confirmation context when we have a real non-banner user/reviewer excerpt
  // OR when the assistant explicitly records an owner/reviewer directive or approval gate.
  if (card.assistantText.trim().length > 0) {
    if (hasSubstantiveUserConstraint || HARD_CONSTRAINT_LINE_RE.test(card.assistantText)) {
      if (card.assistantText.length <= maxChars) {
        parts.push(`[assistant] ${card.assistantText.trim()}`);
      } else {
        const asstExcerpt = extractConstraintExcerpt(card.assistantText, maxChars);
        if (asstExcerpt) {
          if (asstExcerpt.excerpted) excerpted = true;
          parts.push(`[assistant] ${asstExcerpt.text}`);
        } else {
          parts.push(`[assistant] ${card.assistantText.trim()}`);
        }
      }
    }
  }

  // Code-Mode / PTC fallback: in tool-driven sessions, owner directives, task constraints,
  // and approval/privacy gates frequently arrive via tool/PTC reads or are recorded in
  // handoff/subagent/gate-ledger PTC arguments.
  if (parts.length === 0) {
    for (const p of card.ptcDispatches) {
      const argExcerpt = p.rawArguments
        ? extractConstraintExcerpt(p.rawArguments, maxChars)
        : undefined;
      const outExcerpt = p.fullOutput
        ? extractConstraintExcerpt(p.fullOutput, maxChars)
        : undefined;
      let picked: string | undefined;
      let pickedExcerpted = false;
      if (argExcerpt && outExcerpt) {
        if (argExcerpt.text.length + 3 + outExcerpt.text.length <= maxChars) {
          picked = `${argExcerpt.text} ; ${outExcerpt.text}`;
          pickedExcerpted = argExcerpt.excerpted || outExcerpt.excerpted;
        } else {
          picked = trimAtBoundary(`${argExcerpt.text} ; ${outExcerpt.text}`, maxChars, "");
          pickedExcerpted = true;
        }
      } else if (argExcerpt) {
        picked = argExcerpt.text;
        pickedExcerpted = argExcerpt.excerpted;
      } else if (outExcerpt) {
        picked = outExcerpt.text;
        pickedExcerpted = outExcerpt.excerpted;
      }
      if (picked) {
        seq = p.seq;
        if (pickedExcerpted) excerpted = true;
        parts.push(`[ptc:${p.name} seq ${p.seq}] ${picked}`);
        break;
      }
    }
  }

  if (parts.length === 0) {
    for (const o of card.toolOutputs) {
      if (o.isError && NOISY_TRACEBACK_LINE_RE.test(o.fullText.trim())) continue;
      const outExcerpt = extractConstraintExcerpt(o.fullText, maxChars);
      if (outExcerpt) {
        seq = o.seq;
        if (outExcerpt.excerpted) excerpted = true;
        parts.push(`[tool:${o.toolName ?? "out"} seq ${o.seq}] ${outExcerpt.text}`);
        break;
      }
    }
  }

  if (parts.length === 0) {
    return undefined;
  }
  return { text: parts.join(" | "), seq, ...(excerpted ? { excerpted: true } : {}) };
}

function pinTextSimilarity(a: string, b: string): number {
  const tok = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9_/.:-]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 4),
    );
  const sa = tok(a);
  const sb = tok(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) {
    if (sb.has(w)) inter++;
  }
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Bound an oversized or excerpted pin as a clean paraphrase with an explicit sequence pointer,
 * never inserting `...`, `…`, or `...[truncated]...` into pin text.
 */
function buildParaphrasedPin(
  text: string,
  maxTokens: number,
  seq: number,
): { text: string; truncated: boolean; tokenCount: number } {
  const suffix = ` [paraphrased; full text at seq ${seq}]`;
  const maxChars = Math.max(16, maxTokens * 4);
  const cleanBody = text
    .replace(/\.\.\.\[truncated[^\]]*\]\.\.\./g, "")
    .replace(/…/g, "")
    .trim();
  if (cleanBody.length + suffix.length <= maxChars) {
    const out = `${cleanBody}${suffix}`;
    return { text: out, truncated: true, tokenCount: estimateTextTokens(out) };
  }
  const bodyBudget = Math.max(8, maxChars - suffix.length);
  const boundedBody = trimAtBoundary(cleanBody, bodyBudget, "");
  const out = `${boundedBody}${suffix}`;
  return { text: out, truncated: true, tokenCount: estimateTextTokens(out) };
}

export function buildPinnedConstraints(
  cardsById: ReadonlyMap<string, StepCard>,
  candidates: Array<{ cardId: string; probability: number }>,
  maxPinTokens: number,
  maxTotalPinTokens: number,
): {
  pins: PinnedConstraint[];
  truncations: { perPin: number; totalCap: number };
} {
  // Rule J1 (design/16): preserve deterministic chronological `seq` order rather than sorting
  // by raw cross-window `max(s1a, s1b)` probability (`probability` remains diagnostic metadata).
  const sorted = [...candidates].sort((a, b) => {
    const seqA = cardsById.get(a.cardId)?.seqRange.start ?? 0;
    const seqB = cardsById.get(b.cardId)?.seqRange.start ?? 0;
    return seqA - seqB || a.cardId.localeCompare(b.cardId);
  });
  const pins: PinnedConstraint[] = [];
  let totalTokens = 0;
  let perPinTruncations = 0;
  let totalCapTruncations = 0;

  for (const cand of sorted) {
    const card = cardsById.get(cand.cardId);
    if (!card) continue;
    const raw = extractPinText(card, maxPinTokens);
    if (!raw) continue;

    // Deduplicate near-identical verbatim constraints (e.g. re-reading or re-editing the same rule block).
    if (pins.some((existing) => pinTextSimilarity(existing.text, raw.text) >= 0.65)) {
      continue;
    }

    const remainingBudget = maxTotalPinTokens - totalTokens;
    if (remainingBudget < 24) {
      totalCapTruncations++;
      continue;
    }

    const perPinBudget = Math.min(maxPinTokens, remainingBudget);
    const rawTokens = estimateTextTokens(raw.text);
    const bounded =
      rawTokens > perPinBudget || raw.excerpted === true
        ? buildParaphrasedPin(raw.text, perPinBudget, raw.seq)
        : { text: raw.text, truncated: false, tokenCount: rawTokens };
    if (bounded.truncated) {
      if (rawTokens > maxPinTokens || raw.excerpted === true) perPinTruncations++;
      if (maxPinTokens > remainingBudget) totalCapTruncations++;
    }
    if (totalTokens + bounded.tokenCount > maxTotalPinTokens) {
      totalCapTruncations++;
      continue;
    }

    pins.push({
      id: `PIN-${String(pins.length + 1).padStart(2, "0")}`,
      cardId: card.cardId,
      seq: raw.seq,
      probability: cand.probability,
      text: bounded.text,
      tokenCount: bounded.tokenCount,
      truncated: bounded.truncated,
    });
    totalTokens += bounded.tokenCount;
  }

  return {
    pins,
    truncations: {
      perPin: perPinTruncations,
      totalCap: totalCapTruncations,
    },
  };
}

/**
 * Filter Pass 0 episodes to ensure `noise` is NEVER present as a Stage 1B `choose` option.
 */
export function sanitizeEpisodeMenu(
  episodes: readonly EpisodeDefinition[],
): EpisodeDefinition[] {
  const filtered = episodes.filter(
    (ep) => ep.id.trim().toLowerCase() !== "noise" && ep.title.trim().toLowerCase() !== "noise",
  );
  if (filtered.length > 0) return filtered.slice(0, 8);
  return [
    {
      id: "ep-general",
      title: "General Session Work",
      inclusionCriteria: "All substantive session work, decisions, tool runs, and artifacts.",
      status: "open",
    },
  ];
}

// ---------------------------------------------------------------------------
// Deterministic Heuristic Fallback (100% session- and repo-agnostic)
// ---------------------------------------------------------------------------

const NOISE_PATTERNS = [
  /inbox\s+notice/i,
  /inbox\s+update:\s*\d+\s+message/i,
  /dismiss(?:ed)?\s+reminder/i,
  /no new messages/i,
  /inbox is empty/i,
  /\bheartbeat\b/i,
  /\bcleaner\b.*\bdismiss\b/i,
];

const INSTINCT_CORRECTION_RE =
  /\b(never|do not|don't|must not|always|instead of|prefer|wrong|incorrect|actually|correction|remember|approval|permission|forbidden|decline|refuse|mute|muted|read-only|\?mode=ro)\b/i;

const INSTINCT_TRAP_RE =
  /\b(old_string was not found|syntaxerror|trap|bug|failed|downgrade|silently ignored|timeout|workaround|unexpected|misleading|code mode|heredoc|credential|worktree|submodule|proxy|rehearsal|cutoff|permission denied)\b/i;

const ANCHOR_RE =
  /\b([0-9a-f]{7,40}|sha256|commit|tree [0-9a-f]{7,}|#[0-9]+|task\/[a-z0-9._-]+)\b/i;

const TECH_PAYLOAD_DISASM_RE =
  /\.(?:rodata|data|text|bss)\b|\b(?:objdump|readelf|hexdump|xxd|gdb|nm\s+-|strings\s+)\b/i;
const TECH_PAYLOAD_STRUCT_RE =
  /\b(?:struct|typedef|sizeof|offset|stride|abi|syscall|endian|float32|float64|xmm\d+|ymm\d+|formula|parity)\b/i;
const TECH_PAYLOAD_KEY_NUM_RE =
  /\b[A-Za-z_][\w.-]*\s*(?:=|:)\s*-?(?:0x[0-9a-f]{2,}|\d+\.\d+)\b/gi;

/**
 * True when a card carries substantive non-banner technical payload (decoded hex/float tables,
 * `.rodata` / `objdump` / `readelf` output, or `[facts:` hints) that Stage 1A must not drop
 * before Stage 1B `technicalAnchor` evaluates it (design/16 P1-1).
 */
export function hasSubstantiveTechnicalPayload(card: StepCard): boolean {
  const isBannerOnly =
    card.userExcerpts.length > 0 &&
    card.userExcerpts.every((u) => isPassiveNotificationBanner(u.fullText)) &&
    card.assistantText.trim().length < 40 &&
    card.toolOutputs.length === 0 &&
    card.ptcDispatches.length === 0;
  if (isBannerOnly) return false;

  if (serializeStepCardForJev(card).includes("[facts:")) return true;

  const surfaces: string[] = [];
  if (card.assistantText.length > 0) surfaces.push(card.assistantText);
  for (const o of card.toolOutputs) {
    if (o.fullText.length > 0) surfaces.push(o.fullText);
  }
  for (const p of card.ptcDispatches) {
    if (p.fullOutput.length > 0) surfaces.push(p.fullOutput);
  }
  for (const tc of card.toolCalls) {
    if (tc.rawArguments.length > 0) surfaces.push(tc.rawArguments);
  }
  if (surfaces.length === 0) return false;

  const blob = surfaces.join("\n");
  if (TECH_PAYLOAD_DISASM_RE.test(blob)) return true;

  const hexMatches = new Set(
    (blob.match(/\b0x[0-9a-f]{2,}\b/gi) ?? []).map((m) => m.toLowerCase()),
  );
  if (hexMatches.size >= 3) return true;

  const floatMatches = new Set(blob.match(/(?<![.\w])\d+\.\d+(?:e[+-]?\d+)?\b/gi) ?? []);
  if (floatMatches.size >= 3) return true;

  if (TECH_PAYLOAD_STRUCT_RE.test(blob) && (hexMatches.size >= 1 || floatMatches.size >= 1)) {
    return true;
  }

  const keyNumMatches = blob.match(TECH_PAYLOAD_KEY_NUM_RE);
  if (keyNumMatches && keyNumMatches.length >= 2) return true;

  return false;
}

function heuristicEpisodeMatch(
  card: StepCard,
  episodes: readonly EpisodeDefinition[],
): {
  episodeId: string;
  confidence: number;
} {
  const text = serializeStepCardForJev(card).toLowerCase();
  let bestId = episodes[0]!.id;
  let bestScore = -1;
  let secondScore = -1;

  for (const ep of episodes) {
    const keywords = `${ep.id} ${ep.title} ${ep.inclusionCriteria}`
      .toLowerCase()
      .replace(/[^a-z0-9_#/-]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3);
    let hits = 0;
    for (const kw of new Set(keywords)) {
      if (text.includes(kw)) hits++;
    }
    if (hits > bestScore) {
      secondScore = bestScore;
      bestScore = hits;
      bestId = ep.id;
    } else if (hits > secondScore) {
      secondScore = hits;
    }
  }

  const confidence =
    bestScore <= 0
      ? 0.45
      : secondScore < 0 || bestScore > secondScore + 1
        ? 0.8
        : 0.58;
  return { episodeId: bestId, confidence };
}

/**
 * Deterministic heuristic Stage 1A classification for one card, shared by the full-scan
 * fallback AND per-window degradation: when a single JEV window request fails (e.g. the
 * provider's `max_tokens_exceeded`), only that window's cards degrade heuristically instead
 * of silently zeroing the entire stage.
 */
export function heuristicClassifyCardStage1A(card: StepCard): {
  keepValue: KeepValueLevel;
  keepScore: number;
  instinctProb: number;
  survivedStage1A: boolean;
  overrideNoiseByInstinct: boolean;
} {
  const text = serializeStepCardForJev(card);
  const substantiveUser = card.userExcerpts.some(
    (u) =>
      !isPassiveNotificationBanner(u.fullText) &&
      (u.sourceKind === "user" ||
        u.sourceKind === "agent-message" ||
        u.sourceKind === "subagent-settled"),
  );
  const hasEditOrWrite =
    card.toolCalls.some((t) => t.name === "edit" || t.name === "write") ||
    card.ptcDispatches.some((p) => p.name === "edit" || p.name === "write");
  const hasAnchor = ANCHOR_RE.test(text);
  const hasCorrection = INSTINCT_CORRECTION_RE.test(text);
  const hasTrap = card.hasError || INSTINCT_TRAP_RE.test(text);
  const isBannerOnly =
    card.userExcerpts.length > 0 &&
    card.userExcerpts.every((u) => isPassiveNotificationBanner(u.fullText)) &&
    card.assistantText.trim().length < 40 &&
    !hasEditOrWrite;
  const looksNoise =
    isBannerOnly ||
    (!substantiveUser &&
      !hasEditOrWrite &&
      !hasAnchor &&
      !hasCorrection &&
      !card.hasError &&
      (NOISE_PATTERNS.some((re) => re.test(text)) ||
        (card.assistantText.length === 0 &&
          card.toolOutputs.every((o) => o.fullText.trim().length < 80))));

  const instinctProb = isBannerOnly
    ? 0.08
    : hasCorrection && hasTrap
      ? 0.88
      : hasCorrection && substantiveUser
        ? 0.86
        : hasCorrection || hasTrap
          ? 0.65
          : 0.15;

  let keepValue: KeepValueLevel;
  let keepScore: number;
  if (substantiveUser && (hasCorrection || hasAnchor)) {
    keepValue = "critical";
    keepScore = 0.95;
  } else if (hasEditOrWrite || hasAnchor || card.hasError) {
    keepValue = "high";
    keepScore = 0.78;
  } else if (substantiveUser || card.assistantText.length > 60) {
    keepValue = "medium";
    keepScore = 0.55;
  } else if (looksNoise) {
    keepValue = "noise";
    keepScore = 0.08;
  } else {
    keepValue = "low";
    keepScore = 0.28;
  }

  const isLowOrNoise = keepValue === "noise" || keepValue === "low";
  const overrideNoiseByInstinct = isLowOrNoise && instinctProb >= 0.55;
  const survivedStage1A = !isLowOrNoise || overrideNoiseByInstinct;
  return { keepValue, keepScore, instinctProb, survivedStage1A, overrideNoiseByInstinct };
}

/**
 * Deterministic heuristic Stage 1B classification for one card (episode routing, instinct
 * predicates, pin/borderline flags), shared by the full-scan fallback AND per-window degradation.
 */
export function heuristicClassifyCardStage1B(
  card: StepCard,
  episodes: readonly EpisodeDefinition[],
  s1aInstinctProb: number,
  pinProbabilityThreshold: number,
  categoryPredicates: readonly CategoryPredicateDefinition[] = [],
  technicalAnchor = false,
): {
  classification: Stage1BClassification;
  pinProbability: number;
} {
  const text = serializeStepCardForJev(card);
  const substantiveUser = card.userExcerpts.some(
    (u) =>
      !isPassiveNotificationBanner(u.fullText) &&
      (u.sourceKind === "user" ||
        u.sourceKind === "agent-message" ||
        u.sourceKind === "subagent-settled"),
  );
  const hasCorrection = INSTINCT_CORRECTION_RE.test(text);
  const hasTrap = card.hasError || INSTINCT_TRAP_RE.test(text);
  const isBannerOnly =
    card.userExcerpts.length > 0 &&
    card.userExcerpts.every((u) => isPassiveNotificationBanner(u.fullText)) &&
    card.assistantText.trim().length < 40;

  const epMatch = heuristicEpisodeMatch(card, episodes);
  const predicates: InstinctPredicates = {
    userCorrectionOrPushback:
      substantiveUser && hasCorrection ? 0.88 : hasCorrection && !isBannerOnly ? 0.58 : 0.1,
    expectationViolationOrTrap: hasTrap ? 0.78 : 0.12,
    conditionalTradeoffHeuristic:
      /\b(instead of|only when|unless|rather than|if .* then|boundary|timeout)\b/i.test(text)
        ? 0.72
        : 0.12,
    collaborationOrTasteSignal:
      /\b(review|handoff|approval|mute|safety|read-only|clean up|cleanup|worktree)\b/i.test(text)
        ? 0.7
        : 0.12,
  };

  const maxInstinctProb = Math.max(
    s1aInstinctProb,
    predicates.userCorrectionOrPushback,
    predicates.expectationViolationOrTrap,
    predicates.conditionalTradeoffHeuristic,
    predicates.collaborationOrTasteSignal,
  );
  const isInstinctBearing = maxInstinctProb >= 0.7;
  const isHardConstraintPin =
    predicates.userCorrectionOrPushback >= pinProbabilityThreshold;
  const isBorderline =
    (maxInstinctProb > 0.35 && maxInstinctProb < 0.7) || epMatch.confidence < 0.65;
  const chooseMetrics = computeChooseDistributionMetrics(
    undefined,
    episodes.length,
    epMatch.confidence,
  );

  // WS-C0: a degraded window still answers its category predicates deterministically, and an
  // unregistered/unflagged lane contributes nothing — no key, no question, no behavior.
  const categoryAnswers =
    categoryPredicates.length > 0
      ? Object.fromEntries(
          categoryPredicates
            .map((def) => {
              // WS-C1: a `choose` predicate answers with a selected option id on the degraded
              // path too — and contributes NO key when the deterministic read cannot see one,
              // because a degraded window never guesses a selection.
              if (def.kind === "choose") {
                return [def.id, def.heuristicChoice?.(card)] as const;
              }
              return [def.id, def.heuristicProbability?.(card) ?? 0] as const;
            })
            .filter(([, value]) => value !== undefined),
        )
      : undefined;

  return {
    classification: {
      cardId: card.cardId,
      episodeId: epMatch.episodeId,
      episodeConfidence: epMatch.confidence,
      episodeMargin: chooseMetrics.margin,
      episodeNormalizedEntropy: chooseMetrics.normalizedEntropy,
      predicates,
      maxInstinctProb,
      isInstinctBearing,
      isHardConstraintPin,
      isBorderline,
      ...(technicalAnchor
        ? {
            technicalAnchorProb:
              /0x[0-9a-f]{2,}|\b\d+\.\d+\b|\b(?:abi|syscall|formula|layout|rodata)\b/i.test(text)
                ? 0.8
                : 0.1,
          }
        : {}),
      ...(categoryAnswers ? { categoryPredicates: categoryAnswers } : {}),
    },
    pinProbability: predicates.userCorrectionOrPushback,
  };
}

export function runDeterministicFallbackScan(
  cards: readonly StepCard[],
  ontology: Pass0Ontology,
  options: {
    maxPinTokens: number;
    maxTotalPinTokens: number;
    pinProbabilityThreshold: number;
    fallbackReason: string;
    partialStats?: Partial<JevScanStats>;
    /** WS-C0: the enabled category predicates; empty by default. */
    categoryPredicates?: readonly CategoryPredicateDefinition[];
    /** Opt-in technical-anchor probe. Off leaves the classification shape unchanged. */
    technicalAnchor?: boolean;
  },
): Pass1ScanResult {
  const episodes = sanitizeEpisodeMenu(ontology.episodes);
  const cardsById = new Map(cards.map((c) => [c.cardId, c]));
  const stage1A = new Map<string, Stage1AScore>();
  const stage1B = new Map<string, Stage1BClassification>();
  const episodeBuckets = new Map<string, string[]>(episodes.map((e) => [e.id, []]));
  const keptCardIds: string[] = [];
  const droppedCardIds: string[] = [];
  const instinctCardIds: string[] = [];
  const pinCandidates: Array<{ cardId: string; probability: number }> = [];
  const borderlineCards: BorderlineCard[] = [];
  let stage1ATechOverrides = 0;

  for (const card of cards) {
    const s1a = heuristicClassifyCardStage1A(card);
    const overrideByTech =
      !s1a.survivedStage1A &&
      options.technicalAnchor === true &&
      hasSubstantiveTechnicalPayload(card);
    if (overrideByTech) stage1ATechOverrides += 1;
    const survivedStage1A = s1a.survivedStage1A || overrideByTech;
    stage1A.set(card.cardId, {
      cardId: card.cardId,
      keepValue: s1a.keepValue,
      keepScore: s1a.keepScore,
      instinctOrConstraintProb: s1a.instinctProb,
      survivedStage1A,
      overrideNoiseByInstinct: s1a.overrideNoiseByInstinct,
    });

    if (!survivedStage1A) {
      droppedCardIds.push(card.cardId);
      continue;
    }

    keptCardIds.push(card.cardId);
    const s1b = heuristicClassifyCardStage1B(
      card,
      episodes,
      s1a.instinctProb,
      options.pinProbabilityThreshold,
      options.categoryPredicates ?? [],
      options.technicalAnchor === true,
    );
    episodeBuckets.get(s1b.classification.episodeId)!.push(card.cardId);
    stage1B.set(card.cardId, s1b.classification);

    if (s1b.classification.isInstinctBearing) instinctCardIds.push(card.cardId);
    if (s1b.classification.isHardConstraintPin) {
      pinCandidates.push({
        cardId: card.cardId,
        probability: s1b.pinProbability,
      });
    }
    if (s1b.classification.isBorderline) {
      borderlineCards.push({
        cardId: card.cardId,
        seqRange: card.seqRange,
        reason:
          s1b.classification.episodeConfidence < 0.65
            ? "split_episode_confidence"
            : "borderline_instinct",
        instinctProb: s1b.classification.maxInstinctProb,
        episodeId: s1b.classification.episodeId,
        episodeConfidence: s1b.classification.episodeConfidence,
        summary: serializeStepCardForJev(card).slice(0, 220),
      });
    }
  }

  const pinBuilt = buildPinnedConstraints(
    cardsById,
    pinCandidates,
    options.maxPinTokens,
    options.maxTotalPinTokens,
  );

  return {
    stage1A,
    stage1B,
    keptCardIds,
    droppedCardIds,
    instinctCardIds,
    episodeBuckets,
    pinnedConstraints: pinBuilt.pins,
    borderlineCards,
    stats: {
      totalCalls: options.partialStats?.totalCalls ?? 0,
      stage1ACalls: options.partialStats?.stage1ACalls ?? 0,
      stage1BCalls: options.partialStats?.stage1BCalls ?? 0,
      supersessionCalls: options.partialStats?.supersessionCalls ?? 0,
      totalQuestions: options.partialStats?.totalQuestions ?? 0,
      totalLatencyMs: options.partialStats?.totalLatencyMs ?? 0,
      stage1ALatencyMs: options.partialStats?.stage1ALatencyMs ?? 0,
      stage1BLatencyMs: options.partialStats?.stage1BLatencyMs ?? 0,
      maxBatchQuestions: options.partialStats?.maxBatchQuestions ?? 0,
      maxBatchStateTokens: options.partialStats?.maxBatchStateTokens ?? 0,
      retries: options.partialStats?.retries ?? 0,
      timeouts:
        (options.partialStats?.timeouts ?? 0) +
        (/timed?\s*out/i.test(options.fallbackReason) ? 1 : 0),
      pinCapTruncations: pinBuilt.truncations,
      usedFallback: true,
      fallbackReason: options.fallbackReason,
      ...(stage1ATechOverrides > 0 ? { stage1ATechOverrides } : {}),
      ...(options.partialStats?.usage ? { usage: { ...options.partialStats.usage } } : {}),
    },
  };
}


const OPPOSED_REFLEX_PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/\blittle-endian\b/i, /\bbig-endian\b/i],
  [/(?:^|[\s"'\x60])-O0\b/i, /(?:^|[\s"'\x60])-O[23s]\b/i],
  [/\bread-only\b/i, /\b(?:write|modify|mutate)\b/i],
  [/\benable\b/i, /\bdisable\b/i],
  [/\bcommits?\b/i, /\b(?:push|merge|install|restart)\b/i],
];

export function reflexesLookOpposed(a: string, b: string): boolean {
  for (const [left, right] of OPPOSED_REFLEX_PAIRS) {
    const opposed =
      (left.test(a) && right.test(b) && !right.test(a)) ||
      (left.test(b) && right.test(a) && !right.test(b));
    if (opposed) return true;
  }
  return false;
}

export function coarseTokenJaccard(a: string, b: string): number {
  const tok = (text: string): Set<string> =>
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3),
    );
  const left = tok(a);
  const right = tok(b);
  if (left.size === 0 || right.size === 0) return 0;
  let inter = 0;
  for (const t of left) if (right.has(t)) inter++;
  const union = left.size + right.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function sharesScopeKey(a: string, b: string): boolean {
  const keys = (text: string): Set<string> =>
    new Set(
      [...text.matchAll(/(?:\/[\w.-]+){2,}|[\w.-]+\.local\b|#[\w-]+/g)].map((m) => m[0].toLowerCase()),
    );
  const left = keys(a);
  if (left.size === 0) return false;
  for (const key of keys(b)) if (left.has(key)) return true;
  return false;
}


export function heuristicSupersession(
  priorInstincts: readonly InstinctRecord[],
  deltaText: string,
): SupersessionDecision[] {
  const lower = deltaText.toLowerCase();
  return priorInstincts.map((inst) => {
    const idLower = inst.id.toLowerCase();
    if (
      lower.includes(`supersede ${idLower}`) ||
      lower.includes(`obsolete ${idLower}`) ||
      lower.includes(`${idLower} is obsolete`) ||
      lower.includes(`${idLower} superseded`)
    ) {
      return { instinctId: inst.id, verdict: "superseded", confidence: 0.8 };
    }
    if (lower.includes(`narrow ${idLower}`) || lower.includes(`${idLower} narrowed`)) {
      return { instinctId: inst.id, verdict: "narrowed", confidence: 0.75 };
    }
    return { instinctId: inst.id, verdict: "still_valid", confidence: 0.85 };
  });
}
