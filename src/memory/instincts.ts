/**
 * Track 2 Instinct lifecycle: severity ranking, consolidation, applicability pre-filter,
 * supersession audit, capacity eviction, and premise/release merging.
 */
import { trimAtBoundary } from "../projection/tokens.js";
import type {
  CompactionKnobBudgetProfile,
  InstinctEvictionReason,
  InstinctMergeStats,
  InstinctRecord,
  InstinctScope,
  SeqRange,
  SupersededInstinctAudit,
  SupersessionDecision,
} from "../types.js";
import { collapseOneLine, normalizedRuleTokens, RULE_STOPWORDS, triggerSimilarity } from "./episodes.js";
import { isGlobalSafetyPinText } from "./pins.js";

export { triggerSimilarity };

/** Bounded number of retired instincts kept for audit in the slim manifest. */
export const MAX_SUPERSEDED_AUDIT_ENTRIES = 12;
/** Bounded number of verbatim mechanism refs rendered per instinct. */
export const MAX_EXACT_REFS_PER_INSTINCT = 3;
/** Bounded number of additional evidence seqs retained per instinct. */
export const MAX_EVIDENCE_SEQS_PER_INSTINCT = 4;


/** Lifecycle conditions are concise by contract so a 6k clamp cannot spend the budget on them. */
export const MAX_APPLIES_WHILE_CHARS = 140;
export const MAX_RECHECK_WHEN_CHARS = 120;

/**
 * Budget-profile multipliers applied to `maxInstincts` when Track 3 Working Facts is active:
 * `fact-heavy` scales the instinct cap to 60% (floor 8) so Track 3 facts and Extra Notes retain
 * headroom under the checkpoint cap, while `balanced` and `rule-heavy` keep the configured cap.
 */
export const INSTINCT_BUDGET_PROFILE_RATIOS: Readonly<
  Record<CompactionKnobBudgetProfile, number>
> = {
  "fact-heavy": 0.6,
  balanced: 1.0,
  "rule-heavy": 1.0,
};

/** Floor applied when `budgetProfile` scales `maxInstincts` down. */
export const MIN_STEERED_MAX_INSTINCTS = 8;

/**
 * Resolve the effective instinct cap for a compaction pass.
 * When `budgetProfile` is omitted, `"balanced"`, or `"rule-heavy"`, returns `configuredMaxInstincts`
 * unchanged. When `"fact-heavy"`, scales to `min(base, max(8, round(base * 0.6)))` (`15` at `25`).
 */
export function resolveEffectiveMaxInstincts(
  configuredMaxInstincts: number,
  budgetProfile?: CompactionKnobBudgetProfile,
): number {
  const base = Math.max(1, Math.floor(configuredMaxInstincts));
  if (!budgetProfile) return base;
  const ratio = INSTINCT_BUDGET_PROFILE_RATIOS[budgetProfile];
  if (ratio >= 1.0) return base;
  return Math.min(base, Math.max(MIN_STEERED_MAX_INSTINCTS, Math.round(base * ratio)));
}



/**
 * Distinctive literals worth preserving across instinct merge/eviction: multi-segment
 * absolute or home-relative paths, `*.local` host names, and `file:` URIs. Generic single
 * scope tokens and version strings are excluded — they are shared situation vocabulary,
 * not the one-off literals whose loss measurably erased recall (worktree subdirectory
 * paths, hidden credential-file paths).
 */
const DISTINCTIVE_LITERAL_RE =
  /(?:~|\/)[\w.+-]*(?:\/[\w.+-]+){2,}|file:[^\s"'`)\\]+|\b[\w-]+\.local\b/g;

/** Distinctive literals carried by an instinct's full rendered text (core + annotations + refs). */
export function extractDistinctiveLiterals(inst: InstinctRecord): string[] {
  const text = [
    inst.trigger,
    inst.reflex,
    inst.why,
    inst.appliesWhile ?? "",
    inst.recheckWhen ?? "",
    ...(inst.exactRefs ?? []),
  ].join(" ");
  const found = text.match(DISTINCTIVE_LITERAL_RE) ?? [];
  return [...new Set(found.map((l) => l.replace(/[.,;:)"'`]+$/, "")))].filter(
    (l) => l.length >= 8,
  );
}


const SCOPE_PRIORITY: Record<InstinctScope, number> = {
  session: 1,
  "repo/env": 2,
  user: 3,
};

/** Generic hard-constraint vocabulary used ONLY for retention severity ranking (never for filtering). */
const HARD_CONSTRAINT_SEVERITY_RE =
  /\b(never|must not|do not|don't|only when|explicit approval|question card|approval|forbidden|read-only|private|do not leak|never print|secret|credential|force-push|amend|out of scope|owner decision|safety|do not touch|do not push|do not merge|do not install|do not restart|never commit|never run|decline)\b/i;

/** Generic durable owner / privacy / safety vocabulary that keeps a pin `global` regardless of episode status. */

// ---------------------------------------------------------------------------
// Instinct lifecycle: consolidation, applicability, severity, capacity
// ---------------------------------------------------------------------------

function chunkOf(id: string): number | undefined {
  const m = /^INST-C(\d+)-/.exec(id);
  return m ? Number(m[1]) : undefined;
}

/**
 * Deterministically allocate an instinct ID not present in `usedIds`, preserving `preferredId`
 * whenever it does not collide. Adds the chosen ID to `usedIds`.
 */
export function allocateNonCollidingInstinctId(
  preferredId: string,
  usedIds: Set<string>,
): string {
  if (!usedIds.has(preferredId)) {
    usedIds.add(preferredId);
    return preferredId;
  }
  const m = /^(.*)-(\d+)$/.exec(preferredId);
  const prefix = m ? m[1]! : preferredId;
  const padWidth = m ? Math.max(2, m[2]!.length) : 2;
  let seq = m ? Number(m[2]) + 1 : 2;
  for (;;) {
    const candidate = `${prefix}-${String(seq).padStart(padWidth, "0")}`;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
    seq++;
  }
}


const COHERENCE_GENERIC_TOKENS = new Set([
  ...RULE_STOPWORDS,
  "never", "not", "always", "must", "without", "unless", "true", "false",
  "rule", "work", "task", "file", "code", "step", "session", "check",
  "run", "running", "set", "keep", "make", "need", "needs", "state",
]);


function tokenSetIntersectionCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter++;
  }
  return inter;
}

function tokenJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const inter = tokenSetIntersectionCount(a, b);
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function tokenOverlapCoeff(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const inter = tokenSetIntersectionCount(a, b);
  return inter / Math.min(a.size, b.size);
}

/**
 * Check whether an `appliesWhile` or `recheckWhen` clause still shares meaningful subject/scope
 * overlap with a rule (and optionally its already-verified companion `appliesWhile` clause).
 * Prevents splicing stale C1 premises onto unrelated rewritten or merged rules.
 */
function isClauseCoherent(
  clause: string,
  ruleText: string,
  companionClause?: string,
): boolean {
  if (scopeKeyRelation(clause, ruleText) === "conflict") return false;
  if (companionClause && scopeKeyRelation(clause, companionClause) === "conflict") return false;
  if (scopeKeyRelation(clause, ruleText) === "shared") return true;
  if (companionClause && scopeKeyRelation(clause, companionClause) === "shared") return true;

  const clauseTokens = normalizedRuleTokens(clause, COHERENCE_GENERIC_TOKENS);
  if (clauseTokens.size === 0) return false;
  const targetTokens = normalizedRuleTokens(
    companionClause ? `${ruleText} ${companionClause}` : ruleText,
    COHERENCE_GENERIC_TOKENS,
  );
  for (const tok of clauseTokens) {
    if (targetTokens.has(tok)) return true;
  }
  return false;
}

function unionBounded(existing: number[] | undefined, incoming: number[] | undefined, anchorSeq: number | undefined): number[] | undefined {
  const all = [...(existing ?? []), ...(incoming ?? [])].filter(
    (s) => typeof s === "number" && Number.isFinite(s) && s !== anchorSeq,
  );
  const uniq = [...new Set(all)].sort((a, b) => a - b).slice(0, MAX_EVIDENCE_SEQS_PER_INSTINCT);
  return uniq.length > 0 ? uniq : undefined;
}

export function boundCondition(text: string | undefined, maxChars: number): string | undefined {
  if (!text) return undefined;
  const clean = collapseOneLine(text).trim();
  if (!clean) return undefined;
  return trimAtBoundary(clean, maxChars);
}

/**
 * Merge two instincts already judged to state the same rule. The core record (trigger, reflex,
 * why, premise, release condition) comes from ONE side — the more severe record, ties to the
 * longer reflex — so a merge can never splice one instinct's trigger onto the other's action.
 * Audit evidence and verified refs are the only fields that union.
 */
export function mergeInstinctPair(
  existing: InstinctRecord,
  candidate: InstinctRecord,
): InstinctRecord {
  const bestScope: InstinctScope =
    SCOPE_PRIORITY[candidate.scope] >= SCOPE_PRIORITY[existing.scope]
      ? candidate.scope
      : existing.scope;
  const maxTurn = Math.max(existing.lastConfirmedTurn, candidate.lastConfirmedTurn, 1);
  const existingScore = instinctSeverityScore(existing, {
    maxTurn,
    siblings: [existing, candidate],
  });
  const candidateScore = instinctSeverityScore(candidate, {
    maxTurn,
    siblings: [existing, candidate],
  });
  // Protect non-provisional `scope: "user"` requirements from being overwritten by lower-scope
  // `session` notes during merge.
  const existingUserHard = existing.scope === "user" && !existing.provisional;
  const candidateUserHard = candidate.scope === "user" && !candidate.provisional;
  let primary: InstinctRecord;
  if (existingUserHard && !candidateUserHard && candidate.scope === "session") {
    primary = existing;
  } else if (candidateUserHard && !existingUserHard && existing.scope === "session") {
    primary = candidate;
  } else {
    primary =
      candidateScore > existingScore ||
      (candidateScore === existingScore && candidate.reflex.length > existing.reflex.length)
        ? candidate
        : existing;
  }
  const loser = primary === candidate ? existing : candidate;
  const merged: InstinctRecord = {
    ...existing,
    trigger: primary.trigger,
    reflex: primary.reflex,
    why: primary.why,
    scope: bestScope,
    lastConfirmedTurn: Math.max(existing.lastConfirmedTurn, candidate.lastConfirmedTurn),
  };
  delete merged.appliesWhile;
  delete merged.recheckWhen;
  // Premise / release survive from EITHER side (the ANTI-02-UV premise-flip defect) ONLY when
  // coherent with the winning primary's subject/scope — never splice unrelated premise text.
  const primaryRuleText = `${primary.trigger} ${primary.reflex} ${primary.why}`;
  const inheritedPremise =
    primary.appliesWhile ??
    (loser.appliesWhile && isClauseCoherent(loser.appliesWhile, primaryRuleText)
      ? loser.appliesWhile
      : undefined);
  const premise = boundCondition(inheritedPremise, MAX_APPLIES_WHILE_CHARS);
  if (premise) merged.appliesWhile = premise;
  const inheritedRelease =
    primary.recheckWhen ??
    (loser.recheckWhen && isClauseCoherent(loser.recheckWhen, primaryRuleText, premise)
      ? loser.recheckWhen
      : undefined);
  const release = boundCondition(inheritedRelease, MAX_RECHECK_WHEN_CHARS);
  if (release) merged.recheckWhen = release;
  const anchorSeq = primary.anchorSeq ?? existing.anchorSeq ?? candidate.anchorSeq;
  if (anchorSeq !== undefined) {
    merged.anchorSeq = anchorSeq;
    delete merged.provisional;
  } else if (existing.provisional && candidate.provisional) {
    merged.provisional = true;
  } else {
    delete merged.provisional;
  }
  const eConfirmedSeq = existing.lastConfirmedSeq ?? existing.anchorSeq;
  const cConfirmedSeq = candidate.lastConfirmedSeq ?? candidate.anchorSeq;
  const mergedConfirmedSeq =
    eConfirmedSeq !== undefined && cConfirmedSeq !== undefined
      ? Math.max(eConfirmedSeq, cConfirmedSeq)
      : (eConfirmedSeq ?? cConfirmedSeq);
  if (mergedConfirmedSeq !== undefined) {
    merged.lastConfirmedSeq = mergedConfirmedSeq;
  }
  if (primary.category ?? existing.category ?? candidate.category) {
    merged.category = (primary.category ?? existing.category ?? candidate.category)!;
  }
  // Literal preservation (measured regression bf2-cold / ws9-hot): when the loser carries a
  // distinctive literal the winner's full text lacks — a deep path, a `*.local` host, a
  // `file:` URI — the merge must not erase the only checkpoint copy. Survivor literals ride
  // `exactRefs`, sorted literal-first within the cap so budget trimming keeps them longest.
  const loserLiterals = extractDistinctiveLiterals(loser);
  const winnerText = `${primary.trigger} ${primary.reflex} ${primary.why} ${primary.appliesWhile ?? ""} ${primary.recheckWhen ?? ""}`;
  const salvagedLiterals = loserLiterals.filter((l) => !winnerText.includes(l));
  const refs = [
    ...new Set([
      ...salvagedLiterals,
      ...(existing.exactRefs ?? []),
      ...(candidate.exactRefs ?? []),
    ]),
  ]
    .filter((r) => r.trim().length > 0)
    .slice(0, MAX_EXACT_REFS_PER_INSTINCT);
  if (refs.length > 0) merged.exactRefs = refs;
  const narrowedCount = Math.max(existing.narrowedCount ?? 0, candidate.narrowedCount ?? 0);
  if (narrowedCount > 0) merged.narrowedCount = narrowedCount;
  // Both pre-merge anchors become evidence (minus the surviving primary anchor) so a merge never
  // loses where the rule was learned — including the candidate's own card when the existing
  // record wins primary.
  const evidence = unionBounded(
    [...(existing.evidenceSeqs ?? []), ...(existing.anchorSeq !== undefined ? [existing.anchorSeq] : [])],
    [...(candidate.evidenceSeqs ?? []), ...(candidate.anchorSeq !== undefined ? [candidate.anchorSeq] : [])],
    anchorSeq,
  );
  if (evidence) merged.evidenceSeqs = evidence;
  return merged;
}

/**
 * Action pairs that must never be treated as the same reflex. Similarity still decides every
 * other pair, so two phrasings of one approval gate can merge while a commit gate and a push
 * gate cannot.
 */
const INCOMPATIBLE_ACTION_PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/\bcommits?\b/i, /\b(?:push|merge|install|restart)\b/i],
  [/\bamend\b/i, /\bnew commits?\b/i],
  [/\bquote\b/i, /\b(?:redact|never quote)\b/i],
  [/\bflash\b/i, /\b(?:do not flash|never flash|never touch)\b/i],
  [/\blittle-endian\b/i, /\bbig-endian\b/i],
  [/(?:^|[\s"'`])-O0\b/i, /(?:^|[\s"'`])-O[23s]\b/i],
  [/\bread-only\b/i, /\b(?:write|modify|mutate)\b/i],
  [/\benable\b/i, /\bdisable\b/i],
];

/** Mutually exclusive action vocabulary vetoes a merge unless the reflexes are near-identical. */
function reflexActionsOpposed(a: string, b: string): boolean {
  for (const [left, right] of INCOMPATIBLE_ACTION_PAIRS) {
    const opposed =
      (left.test(a) && right.test(b) && !right.test(a)) ||
      (left.test(b) && right.test(a) && !right.test(b));
    if (opposed && triggerSimilarity(a, b) < 0.55) return true;
  }
  return false;
}

/** Reflexes that name mutually exclusive actions stay distinct even when triggers overlap. */
export function reflexesCompatible(a: string, b: string): boolean {
  return !reflexActionsOpposed(a, b) && triggerSimilarity(a, b) >= 0.34;
}

/**
 * Same rule only when the situations match AND the actions are compatible — NEVER blindly on
 * `existing.id === candidate.id` (across C2+ compactions, recycled slot IDs must not overwrite
 * unrelated prior rules).
 * Scope-keyed consolidation (WS8a): situations keyed by host / worktree / task / episode —
 * conflicting keys never merge (distinct situations survive as siblings even with high surface
 * overlap); shared keys merge at combined trigger+reflex similarity 0.30 (the shared scope is
 * the situation evidence, so surface trigger phrasing may diverge); unscoped pairs match either
 * on the original surface rule (trigger 0.55 AND compatible reflex) or on strong normalized
 * lexical/token-overlap restatements of the same rule/threshold without crossing incompatible
 * actions. Trigger overlap alone never merges two instincts.
 */
function isDuplicateOf(existing: InstinctRecord, candidate: InstinctRecord): boolean {
  const relation = scopeKeyRelation(
    `${existing.trigger} ${existing.appliesWhile ?? ""}`,
    `${candidate.trigger} ${candidate.appliesWhile ?? ""}`,
  );
  if (relation === "conflict") return false;
  if (reflexActionsOpposed(existing.reflex, candidate.reflex)) return false;
  if (relation === "shared") {
    return (
      triggerSimilarity(
        `${existing.trigger} ${existing.reflex}`,
        `${candidate.trigger} ${candidate.reflex}`,
      ) >= 0.3
    );
  }
  if (
    triggerSimilarity(existing.trigger, candidate.trigger) >= 0.55 &&
    reflexesCompatible(existing.reflex, candidate.reflex)
  ) {
    return true;
  }
  // Near-duplicate restatements of the same rule/threshold with minor phrasing differences
  // (e.g., repeated threshold/iteration checks across compactions), while requiring meaningful
  // trigger subject overlap so distinct-situation rules sharing a generic reflex stay separate.
  // Never collapse a host- or episode-scoped rule into an unscoped rule (prevents transitive
  // collapse of `alpha.local` and `beta.local` through an unscoped intermediary).
  const existingKeys = extractScopeKeys(`${existing.trigger} ${existing.appliesWhile ?? ""}`);
  const candidateKeys = extractScopeKeys(`${candidate.trigger} ${candidate.appliesWhile ?? ""}`);
  for (const strictKind of ["host", "episode"] as const) {
    const hasE = existingKeys.some((k) => k.kind === strictKind);
    const hasC = candidateKeys.some((k) => k.kind === strictKind);
    if (hasE !== hasC) return false;
  }
  const tA = normalizedRuleTokens(existing.trigger);
  const tB = normalizedRuleTokens(candidate.trigger);
  const rA = normalizedRuleTokens(existing.reflex);
  const rB = normalizedRuleTokens(candidate.reflex);
  const tSim = tokenJaccard(tA, tB);
  const tOverlap = tokenOverlapCoeff(tA, tB);
  const rSim = tokenJaccard(rA, rB);
  const rOverlap = tokenOverlapCoeff(rA, rB);
  if (
    (rSim >= 0.55 || rOverlap >= 0.75 || (rOverlap >= 0.65 && rSim >= 0.4)) &&
    (tSim >= 0.25 || tOverlap >= 0.4)
  ) {
    return true;
  }
  const combA = new Set([...tA, ...rA]);
  const combB = new Set([...tB, ...rB]);
  const combSim = tokenJaccard(combA, combB);
  return combSim >= 0.55 && reflexesCompatible(existing.reflex, candidate.reflex) && (tSim >= 0.2 || tOverlap >= 0.34);
}

function toAuditEntry(
  inst: InstinctRecord,
  decision: SupersessionDecision,
  currentTurn: number,
  currentSeq?: number,
): SupersededInstinctAudit {
  const entry: SupersededInstinctAudit = {
    id: inst.id,
    trigger: trimAtBoundary(collapseOneLine(inst.trigger), 72),
    supersededAtTurn: currentTurn,
  };
  if (inst.anchorSeq !== undefined) entry.anchorSeq = inst.anchorSeq;
  const by = decision.supersededBy ?? (decision.evidenceSeq !== undefined ? `seq ${decision.evidenceSeq}` : undefined);
  if (by) entry.supersededBy = by;
  if (decision.evidenceSeq !== undefined) entry.evidenceSeq = decision.evidenceSeq;
  const atSeq = decision.evidenceSeq ?? currentSeq ?? inst.lastConfirmedSeq ?? inst.anchorSeq;
  if (atSeq !== undefined && Number.isFinite(atSeq)) entry.supersededAtSeq = atSeq;
  const confirmedSeq = inst.lastConfirmedSeq ?? inst.anchorSeq;
  if (confirmedSeq !== undefined && Number.isFinite(confirmedSeq)) {
    entry.lastConfirmedSeq = confirmedSeq;
  }
  return entry;
}

function isResurrectionOfSuperseded(candidate: InstinctRecord, audit: readonly SupersededInstinctAudit[]): boolean {
  const candidateSeq = candidate.lastConfirmedSeq ?? candidate.anchorSeq;
  for (const entry of audit) {
    if (entry.anchorSeq !== undefined && candidate.anchorSeq === entry.anchorSeq) return true;
    const retirementSeq = entry.evidenceSeq ?? entry.supersededAtSeq;
    if (
      candidateSeq !== undefined &&
      retirementSeq !== undefined &&
      candidateSeq < retirementSeq &&
      triggerSimilarity(entry.trigger, candidate.trigger) >= 0.8
    ) {
      return true;
    }
  }
  return false;
}

export interface InstinctSeverityContext {
  maxTurn: number;
  siblings: readonly InstinctRecord[];
  /** Seq ranges of JEV-pinned hard-constraint cards; instincts anchored there rank higher. */
  pinnedSeqRanges?: readonly SeqRange[];
  /** Seq ranges of currently open episodes. An anchor inside one is an active-episode rule. */
  openSeqRanges?: readonly SeqRange[];
  /** Seq ranges of closed episodes. An anchor that lands only here is closed-episode evidence. */
  closedSeqRanges?: readonly SeqRange[];
}

/**
 * Deterministic retention severity (higher = keep longer). Combines scope priority, generic
 * hard-constraint vocabulary, anchoring, premise/release-condition presence, verified mechanism
 * refs, pin provenance, multi-evidence confirmation, recency, and uniqueness among siblings.
 * Provisional instincts always rank into the lowest band (evicted first by design).
 */
function seqInRanges(seq: number | undefined, ranges: readonly SeqRange[] | undefined): boolean {
  if (seq === undefined || !ranges || ranges.length === 0) return false;
  return ranges.some((r) => seq >= r.start && seq <= r.end);
}

/**
 * Deterministic retention severity (higher = keep longer). Combines scope priority, generic
 * hard-constraint vocabulary, anchoring, premise/release-condition presence, verified mechanism
 * refs, pin provenance, open-episode activity, multi-evidence confirmation, recency, and
 * uniqueness among siblings. Closed-only evidence is demoted, but never below a durable
 * owner / privacy / pin rule. Provisional instincts always rank into the lowest band.
 */
function effectiveInstinctSeq(inst: InstinctRecord): number | undefined {
  const anchor =
    inst.anchorSeq !== undefined && Number.isFinite(inst.anchorSeq) ? inst.anchorSeq : undefined;
  const confirmed =
    inst.lastConfirmedSeq !== undefined && Number.isFinite(inst.lastConfirmedSeq)
      ? inst.lastConfirmedSeq
      : undefined;
  if (anchor !== undefined && confirmed !== undefined) return Math.max(anchor, confirmed);
  return confirmed ?? anchor;
}

export function instinctSeverityScore(inst: InstinctRecord, ctx: InstinctSeverityContext): number {
  const turnRecency = (5 * inst.lastConfirmedTurn) / Math.max(1, ctx.maxTurn);
  let seqRecency = 0;
  const instSeq = effectiveInstinctSeq(inst);
  if (instSeq !== undefined) {
    let minSeq = instSeq;
    let maxSeq = instSeq;
    for (const sibling of ctx.siblings) {
      const sibSeq = effectiveInstinctSeq(sibling);
      if (sibSeq !== undefined) {
        if (sibSeq < minSeq) minSeq = sibSeq;
        if (sibSeq > maxSeq) maxSeq = sibSeq;
      }
    }
    const normalized =
      maxSeq > minSeq
        ? (instSeq - minSeq) / (maxSeq - minSeq)
        : maxSeq > 0
          ? 1
          : 0;
    seqRecency =
      ctx.maxTurn <= 1
        ? 5 * normalized
        : Math.min(0.5, 2.5 / ctx.maxTurn) * normalized;
  }
  const recency = ctx.maxTurn <= 1 ? seqRecency : turnRecency + seqRecency;
  if (inst.provisional) {
    return -1000 + recency + SCOPE_PRIORITY[inst.scope];
  }
  const text = `${inst.trigger} ${inst.reflex} ${inst.why}`;
  const durable = HARD_CONSTRAINT_SEVERITY_RE.test(`${inst.reflex} ${inst.why}`) || isGlobalSafetyPinText(text);
  // Non-provisional `scope: "user"` requirements occupy a strictly higher band than `session`
  // notes so lower-scope session observations can never evict or overwrite hard user constraints.
  let score = SCOPE_PRIORITY[inst.scope] * 10 + (inst.scope === "user" ? 60 : 0);
  if (durable) score += 6;
  if (inst.anchorSeq !== undefined) score += 4;
  if (inst.appliesWhile) score += 2;
  if (inst.recheckWhen) score += 1;
  if (inst.exactRefs && inst.exactRefs.length > 0) score += 3;
  const pinned = seqInRanges(inst.anchorSeq, ctx.pinnedSeqRanges);
  if (pinned) score += 5;
  const open = seqInRanges(inst.anchorSeq, ctx.openSeqRanges);
  const closed = seqInRanges(inst.anchorSeq, ctx.closedSeqRanges);
  if (open) score += 4;
  else if (closed && !durable && !pinned && inst.scope !== "user") score -= 4;
  if ((inst.evidenceSeqs?.length ?? 0) >= 2) score += 3;
  // Sole-carrier protection (measured regression: bf2-cold evicted the only line carrying
  // the full credential-file path): a distinctive literal carried by exactly one instinct in
  // the active pool is unrecoverable once evicted, so its carrier ranks up. Literals shared
  // by several siblings earn nothing — they survive in the others.
  const instLiterals = extractDistinctiveLiterals(inst);
  if (instLiterals.length > 0) {
    const siblingLiteralText = ctx.siblings
      .filter((other) => other.id !== inst.id)
      .map(
        (other) =>
          `${other.trigger} ${other.reflex} ${other.why} ${other.appliesWhile ?? ""} ${other.recheckWhen ?? ""} ${(other.exactRefs ?? []).join(" ")}`,
      )
      .join(" ");
    const sole = instLiterals.filter((l) => !siblingLiteralText.includes(l));
    score += 4 * Math.min(sole.length, 2);
  }
  let maxSim = 0;
  for (const other of ctx.siblings) {
    if (other.id === inst.id) continue;
    maxSim = Math.max(maxSim, triggerSimilarity(inst.trigger, other.trigger));
  }
  score += 6 * (1 - maxSim);
  score += recency;
  return score;
}

export interface InstinctMergeResult {
  active: InstinctRecord[];
  evicted: InstinctRecord[];
  supersededIds: string[];
  /** Retired instincts retained for audit outside the active list. */
  superseded: SupersededInstinctAudit[];
  stats: InstinctMergeStats;
}

export interface InstinctMergeOptions {
  /** Audit entries carried from the prior checkpoint. */
  priorSuperseded?: readonly SupersededInstinctAudit[];
  currentTurn?: number;
  /** Monotonic sequence clock of the current compaction span (design/25). */
  currentSeq?: number;
  /** Seq ranges of JEV-pinned hard-constraint cards for severity ranking. */
  pinnedSeqRanges?: readonly SeqRange[];
  /** Open-episode seq ranges: an anchor here outranks equal closed-episode evidence. */
  openSeqRanges?: readonly SeqRange[];
  /** Closed-episode seq ranges: lower-value evidence that lives only here is demoted. */
  closedSeqRanges?: readonly SeqRange[];
  /**
   * Optional LLM-proposed partition of NEW candidate ids into equivalence groups (Cold global
   * consolidation). Applied only when it is an exact partition of the candidate ids; otherwise
   * every group is rejected and the deterministic pass stands alone.
   */
  consolidationGroups?: readonly (readonly string[])[];
}

function emptyMergeStats(): InstinctMergeStats {
  return {
    candidates: 0,
    dedupMerges: 0,
    dedupMergesWithinChunk: 0,
    dedupMergesCrossChunk: 0,
    consolidationGroupsApplied: 0,
    consolidationRejected: false,
    resurrectionBlocked: 0,
    supersession: { stillValid: 0, narrowed: 0, superseded: 0 },
    evicted: [],
    activeWithPremise: 0,
    activeWithRecheck: 0,
    activeWithExactRefs: 0,
    exactRefsVerified: 0,
    exactRefsRejected: 0,
    candidateCardsTotal: 0,
    candidateCardsCovered: 0,
  };
}

/**
 * Apply 3-way supersession decisions (`still_valid | narrowed | superseded`), block resurrection
 * of retired rules, consolidate near-duplicates across chunks (deterministic similarity + optional
 * validated LLM partition), and enforce `maxInstincts` by severity-ranked eviction (provisional
 * first, then lowest-severity / stalest `session` entries, retaining `user` and `repo/env` longest).
 *
 * Lifecycle semantics:
 * - `still_valid` keeps the instinct (and its premise) untouched.
 * - `narrowed` refines trigger/reflex/why AND `appliesWhile`/`recheckWhen` in place — the surviving
 *   conditions are retained, never dropped; `narrowedCount` increments for audit.
 * - `superseded` removes the instinct from the active set but keeps a bounded audit entry in
 *   `superseded` (rendered only in the slim manifest, never in the active instinct list).
 */
export function mergeAndEnforceInstinctCap(
  priorInstincts: readonly InstinctRecord[],
  newInstincts: readonly InstinctRecord[],
  supersessionDecisions: readonly SupersessionDecision[],
  maxInstincts = 25,
  options: InstinctMergeOptions = {},
): InstinctMergeResult {
  const decisionMap = new Map<string, SupersessionDecision>();
  for (const d of supersessionDecisions) {
    decisionMap.set(d.instinctId, d);
  }
  const currentTurn = options.currentTurn ?? 0;
  const currentSeq = options.currentSeq;
  const stats = emptyMergeStats();
  stats.candidates = newInstincts.length;

  const active: InstinctRecord[] = [];
  const supersededIds: string[] = [];
  const superseded: SupersededInstinctAudit[] = (options.priorSuperseded ?? [])
    .slice(0, MAX_SUPERSEDED_AUDIT_ENTRIES)
    .map((s) => ({ ...s }));

  for (const prior of priorInstincts) {
    // P0-4: reject corrupt instincts with empty trigger or reflex.
    if (prior.trigger.trim().length === 0 || prior.reflex.trim().length === 0) continue;
    const decision = decisionMap.get(prior.id);
    if (!decision || decision.verdict === "still_valid") {
      if (decision) stats.supersession.stillValid++;
      const nextPrior: InstinctRecord = { ...prior };
      if (decision?.evidenceSeq !== undefined && Number.isFinite(decision.evidenceSeq)) {
        nextPrior.lastConfirmedSeq = Math.max(
          nextPrior.lastConfirmedSeq ?? nextPrior.anchorSeq ?? 0,
          decision.evidenceSeq,
        );
      }
      active.push(nextPrior);
    } else if (decision.verdict === "narrowed") {
      stats.supersession.narrowed++;
      const triggerChanged =
        decision.refinedTrigger !== undefined && decision.refinedTrigger !== prior.trigger;
      const reflexChanged =
        decision.refinedReflex !== undefined && decision.refinedReflex !== prior.reflex;
      const ruleRewritten = triggerChanged || reflexChanged;
      const updated: InstinctRecord = {
        ...prior,
        trigger: decision.refinedTrigger ?? prior.trigger,
        reflex: decision.refinedReflex ?? prior.reflex,
        why: decision.refinedWhy ?? prior.why,
        narrowedCount: (prior.narrowedCount ?? 0) + 1,
      };
      if (updated.trigger.trim().length === 0 || updated.reflex.trim().length === 0) continue;
      delete updated.appliesWhile;
      delete updated.recheckWhen;
      // When the rule text was rewritten without an explicit refined premise/re-check clause,
      // retain the old clause only if it remains coherent with the rewritten rule (never splice
      // stale C1 premises onto an unrelated rewritten rule).
      const rewrittenCoreText =
        decision.refinedWhy !== undefined
          ? `${updated.trigger} ${updated.reflex} ${updated.why}`
          : `${updated.trigger} ${updated.reflex}`;
      const appliesWhile =
        decision.refinedAppliesWhile !== undefined
          ? boundCondition(decision.refinedAppliesWhile, MAX_APPLIES_WHILE_CHARS)
          : prior.appliesWhile && (!ruleRewritten || isClauseCoherent(prior.appliesWhile, rewrittenCoreText))
            ? prior.appliesWhile
            : undefined;
      if (appliesWhile) updated.appliesWhile = appliesWhile;
      const recheckWhen =
        decision.refinedRecheckWhen !== undefined
          ? boundCondition(decision.refinedRecheckWhen, MAX_RECHECK_WHEN_CHARS)
          : prior.recheckWhen &&
              (!ruleRewritten || isClauseCoherent(prior.recheckWhen, rewrittenCoreText, appliesWhile))
            ? prior.recheckWhen
            : undefined;
      if (recheckWhen) updated.recheckWhen = recheckWhen;
      if (decision.evidenceSeq !== undefined) {
        const evidence = unionBounded(updated.evidenceSeqs, [prior.anchorSeq ?? decision.evidenceSeq], decision.evidenceSeq);
        updated.anchorSeq = decision.evidenceSeq;
        updated.lastConfirmedSeq = Math.max(
          prior.lastConfirmedSeq ?? prior.anchorSeq ?? 0,
          decision.evidenceSeq,
        );
        if (evidence) updated.evidenceSeqs = evidence;
        delete updated.provisional;
      }
      active.push(updated);
    } else {
      stats.supersession.superseded++;
      supersededIds.push(prior.id);
      superseded.unshift(toAuditEntry(prior, decision, currentTurn, currentSeq));
    }
  }
  if (superseded.length > MAX_SUPERSEDED_AUDIT_ENTRIES) {
    superseded.length = MAX_SUPERSEDED_AUDIT_ENTRIES;
  }

  // Resurrection guard: a freshly distilled candidate anchored on a retired rule's own card
  // (or on older evidence than what retired it) must not bring the obsolete rule back.
  const candidates: InstinctRecord[] = [];
  for (const candidate of newInstincts) {
    if (candidate.trigger.trim().length === 0 || candidate.reflex.trim().length === 0) continue;
    if (isResurrectionOfSuperseded(candidate, superseded)) {
      stats.resurrectionBlocked++;
      continue;
    }
    candidates.push({ ...candidate });
  }

  // Deterministic consolidation: candidates among themselves (within/cross chunk), then vs prior.
  // Maintain a reserved ID set across active + superseded entries so an unrelated new candidate
  // carrying a recycled slot ID is re-keyed cleanly rather than colliding or overwriting prior.
  const usedIds = new Set<string>([
    ...active.map((i) => i.id),
    ...superseded.map((s) => s.id),
    ...supersededIds,
  ]);
  const candidateIdRemap = new Map<string, string>();
  const pool: InstinctRecord[] = [...candidates];
  const mergeInto = (
    targetList: InstinctRecord[],
    candidate: InstinctRecord,
    crossChunk: boolean,
    rekeyAgainst?: Set<string>,
  ): void => {
    const matchIdx = targetList.findIndex((existing) => isDuplicateOf(existing, candidate));
    if (matchIdx === -1) {
      const originalId = candidate.id;
      if (rekeyAgainst) {
        const assignedId = allocateNonCollidingInstinctId(candidate.id, rekeyAgainst);
        if (assignedId !== originalId) {
          candidate = { ...candidate, id: assignedId };
          candidateIdRemap.set(originalId, assignedId);
        }
      }
      targetList.push(candidate);
      return;
    }
    const merged = mergeInstinctPair(targetList[matchIdx]!, candidate);
    targetList[matchIdx] = merged;
    if (rekeyAgainst) {
      candidateIdRemap.set(candidate.id, merged.id);
    }
    stats.dedupMerges++;
    if (crossChunk) stats.dedupMergesCrossChunk++;
    else stats.dedupMergesWithinChunk++;
  };

  const dedupedCandidates: InstinctRecord[] = [];
  const dedupedIds = new Set<string>();
  for (const cand of pool) {
    const existingChunk = dedupedCandidates.find((e) => isDuplicateOf(e, cand));
    const sameChunk =
      existingChunk !== undefined &&
      chunkOf(existingChunk.id) !== undefined &&
      chunkOf(existingChunk.id) === chunkOf(cand.id);
    const matchIdx = dedupedCandidates.findIndex((existing) => isDuplicateOf(existing, cand));
    if (matchIdx === -1) {
      const assignedId = allocateNonCollidingInstinctId(cand.id, dedupedIds);
      dedupedCandidates.push(assignedId === cand.id ? cand : { ...cand, id: assignedId });
    } else {
      mergeInto(dedupedCandidates, cand, !sameChunk);
    }
  }
  for (const cand of dedupedCandidates) {
    mergeInto(active, cand, true, usedIds);
  }

  // Optional validated LLM consolidation partition over the deduplicated candidate ids.
  if (options.consolidationGroups && options.consolidationGroups.length > 0) {
    const candidateIds = new Set(dedupedCandidates.map((c) => c.id));
    if (candidateIds.size > 0) {
      const seen = new Set<string>();
      let valid = true;
      for (const group of options.consolidationGroups) {
        for (const id of group) {
          if (!candidateIds.has(id) || seen.has(id)) {
            valid = false;
            break;
          }
          seen.add(id);
        }
        if (!valid) break;
      }
      if (valid && seen.size === candidateIds.size) {
        let rejectedGroup = false;
        for (const group of options.consolidationGroups) {
          if (group.length < 2) continue;
          const resolvedIds = new Set(group.map((id) => candidateIdRemap.get(id) ?? id));
          const members = active.filter((i) => resolvedIds.has(i.id));
          if (members.length < 2) continue;
          const head = members[0]!;
          if (!members.every((m) => reflexesCompatible(head.reflex, m.reflex))) {
            rejectedGroup = true;
            continue;
          }
          if (
            members.some((m) =>
              members.some(
                (other) =>
                  other !== m &&
                  scopeKeyRelation(
                    `${m.trigger} ${m.appliesWhile ?? ""}`,
                    `${other.trigger} ${other.appliesWhile ?? ""}`,
                  ) === "conflict",
              ),
            )
          ) {
            // Distinct situations must survive as siblings: never let a model partition
            // collapse rules that govern different hosts / worktrees / tasks / episodes.
            rejectedGroup = true;
            continue;
          }
          let merged = members[0]!;
          for (const m of members.slice(1)) merged = mergeInstinctPair(merged, m);
          // Keep the earliest member's id so the partition remains traceable to its chunk.
          merged.id = [...members].sort((a, b) => a.id.localeCompare(b.id))[0]!.id;
          const firstIdx = active.findIndex((i) => i.id === members[0]!.id);
          for (const m of members) {
            const idx = active.findIndex((i) => i.id === m.id);
            if (idx >= 0) active.splice(idx, 1);
          }
          active.splice(Math.min(firstIdx, active.length), 0, merged);
          stats.consolidationGroupsApplied++;
        }
        if (rejectedGroup) stats.consolidationRejected = true;
      } else {
        stats.consolidationRejected = true;
      }
    }
  }

  // Severity-ranked capacity enforcement (never chunk order).
  const evicted: InstinctRecord[] = [];
  const severityCtx = (items: readonly InstinctRecord[]): InstinctSeverityContext => ({
    maxTurn: Math.max(1, ...items.map((a) => a.lastConfirmedTurn)),
    siblings: items,
    ...(options.pinnedSeqRanges ? { pinnedSeqRanges: options.pinnedSeqRanges } : {}),
    ...(options.openSeqRanges ? { openSeqRanges: options.openSeqRanges } : {}),
    ...(options.closedSeqRanges ? { closedSeqRanges: options.closedSeqRanges } : {}),
  });
  if (active.length > maxInstincts) {
    let working = [...active];
    while (working.length > maxInstincts && working.length > 0) {
      const ctx = severityCtx(working);
      const scored = working.map((item, idx) => ({
        item,
        idx,
        score: instinctSeverityScore(item, ctx),
      }));
      scored.sort((a, b) => a.score - b.score || a.item.id.localeCompare(b.item.id));
      const victim = scored[0]!;
      evicted.push(victim.item);
      const reason: InstinctEvictionReason = victim.item.provisional
        ? "provisional_first"
        : victim.item.scope === "session"
          ? "low_severity_session_scope"
          : "over_cap";
      stats.evicted.push({ id: victim.item.id, reason });
      working.splice(victim.idx, 1);
    }
    stats.activeWithPremise = working.filter((i) => i.appliesWhile).length;
    stats.activeWithRecheck = working.filter((i) => i.recheckWhen).length;
    stats.activeWithExactRefs = working.filter((i) => (i.exactRefs?.length ?? 0) > 0).length;
    stats.exactRefsVerified = working.reduce((s, i) => s + (i.exactRefs?.length ?? 0), 0);
    return { active: working, evicted, supersededIds, superseded, stats };
  }

  stats.activeWithPremise = active.filter((i) => i.appliesWhile).length;
  stats.activeWithRecheck = active.filter((i) => i.recheckWhen).length;
  stats.activeWithExactRefs = active.filter((i) => (i.exactRefs?.length ?? 0) > 0).length;
  stats.exactRefsVerified = active.reduce((s, i) => s + (i.exactRefs?.length ?? 0), 0);
  return { active, evicted, supersededIds, superseded, stats };
}

// ---------------------------------------------------------------------------
// Deterministic applicability evaluation (anti-dogma pre-filter)
// ---------------------------------------------------------------------------

export type PremiseIdentifierKind = "path" | "version" | "host" | "task" | "env";

export interface PremiseIdentifier {
  kind: PremiseIdentifierKind;
  value: string;
}

/**
 * Extract the scope facts a premise depends on (100% generic): absolute/`~` paths, dependency
 * versions, hostnames, task/thread refs, and env var names.
 */
export function extractPremiseIdentifiers(text: string): PremiseIdentifier[] {
  const ids: PremiseIdentifier[] = [];
  const seen = new Set<string>();
  const push = (kind: PremiseIdentifierKind, value: string): void => {
    const key = `${kind}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    ids.push({ kind, value });
  };
  for (const p of text.match(/(?:~(?:\/[\w.@()-]+)+|\/[\w.@()-]+(?:\/[\w.@()-]+)*)/g) ?? []) {
    push("path", p.replace(/[.,;:)"'`]+$/, "").toLowerCase());
  }
  for (const v of text.match(/\b\d+\.\d+(?:\.\d+)?\b/g) ?? []) push("version", v);
  for (const h of text.match(/\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:local|lan|internal|host)\b/gi) ?? []) {
    push("host", h.toLowerCase());
  }
  for (const t of text.match(/#[a-zA-Z0-9_-]+:#[0-9]+|dm:@[a-zA-Z0-9_.-]+(?::#[0-9]+)?|(?<!\w)#\d+\b/g) ?? []) {
    push("task", t.toLowerCase());
  }
  for (const e of text.match(/\b[A-Z][A-Z0-9_]{3,}\b/g) ?? []) push("env", e);
  return ids;
}

export type ScopeKeyKind = "host" | "path" | "task" | "episode";

export interface ScopeKey {
  kind: ScopeKeyKind;
  value: string;
}

/**
 * Situation scope keys for consolidation: where the rule lives, extracted from trigger /
 * `appliesWhile` text. Narrower than premise evaluation — a single-segment path like `/proc`
 * is a mechanism, not a scope, so it is dropped; `~` paths and multi-segment paths count.
 * Task keys are normalized so a qualified ref (`#chan:#17`) also keys its bare issue id.
 */
export function extractScopeKeys(text: string): ScopeKey[] {
  const keys: ScopeKey[] = [];
  const seen = new Set<string>();
  const push = (kind: ScopeKeyKind, value: string): void => {
    const norm = value.toLowerCase().replace(/\/+$/, "");
    const id = `${kind}:${norm}`;
    if (seen.has(id) || norm.length === 0) return;
    seen.add(id);
    keys.push({ kind, value: norm });
  };
  for (const id of extractPremiseIdentifiers(text)) {
    if (id.kind === "host") push("host", id.value);
    else if (id.kind === "path" && (id.value.startsWith("~") || id.value.slice(1).includes("/"))) {
      push("path", id.value);
    } else if (id.kind === "task") {
      push("task", id.value);
      const bare = /#(\d+)$/.exec(id.value);
      if (bare) push("task", `#${bare[1]}`);
    }
  }
  for (const m of text.matchAll(/\bep[-_]?\d[\w-]*/gi)) {
    push("episode", m[0]);
  }
  return keys;
}

export type ScopeKeyRelation = "shared" | "conflict" | "unscoped";

/**
 * Relate two situations by their scope keys: `conflict` when both sides carry a value of the
 * same kind and share none of it — host vs host is always disjoint, paths relate by containment
 * at a directory boundary so a rule about a file inside a scoped tree is the same situation,
 * never its sibling. `shared` when any key matches by that rule; `unscoped` otherwise.
 */
export function scopeKeyRelation(aText: string, bText: string): ScopeKeyRelation {
  const a = extractScopeKeys(aText);
  const b = extractScopeKeys(bText);
  if (a.length === 0 || b.length === 0) return "unscoped";
  let shared = false;
  for (const kind of ["host", "path", "task", "episode"] as const) {
    const ka = a.filter((k) => k.kind === kind).map((k) => k.value);
    const kb = b.filter((k) => k.kind === kind).map((k) => k.value);
    if (ka.length === 0 || kb.length === 0) continue;
    let kindOverlap = false;
    for (const va of ka) {
      for (const vb of kb) {
        const hit =
          va === vb ||
          (kind === "path" &&
            (va.startsWith(`${vb}/`) || vb.startsWith(`${va}/`)));
        if (hit) {
          kindOverlap = true;
          break;
        }
      }
      if (kindOverlap) break;
    }
    if (kindOverlap) shared = true;
    else return "conflict";
  }
  return shared ? "shared" : "unscoped";
}

export interface ApplicabilityVerdict {
  applicable: boolean;
  /** Premise identifiers found (empty = unscoped rule, always applicable). */
  premiseIds: PremiseIdentifier[];
  /** Premise identifiers of kinds the context also mentions, but with no matching value. */
  unmatched: PremiseIdentifier[];
}

/**
 * M2 deterministic pre-filter for whether an instinct's recorded premise holds in a situation.
 * Rule: for each identifier KIND the situation text also mentions, the premise must contain a
 * matching value of that kind; kinds the situation does not mention are left unconstrained; a
 * premise with no extractable identifiers is unscoped and always applicable. Coarse by design —
 * the consuming agent still reads `appliesWhile`/`recheckWhen`; this gate only prevents firing a
 * path/version/host-scoped reflex in an obviously out-of-scope context.
 */
export function evaluateInstinctApplicability(
  instinct: { appliesWhile?: string | undefined; scope: InstinctScope },
  situation: { text: string; cwd?: string },
): ApplicabilityVerdict {
  const premiseIds = extractPremiseIdentifiers(instinct.appliesWhile ?? "");
  if (premiseIds.length === 0) {
    return { applicable: true, premiseIds, unmatched: [] };
  }
  const situationText = `${situation.text}${situation.cwd ? ` ${situation.cwd}` : ""}`.toLowerCase();
  const situationIds = extractPremiseIdentifiers(situationText);
  const situationKinds = new Set(situationIds.map((i) => i.kind));
  const unmatched: PremiseIdentifier[] = [];
  for (const kind of situationKinds) {
    const premiseOfKind = premiseIds.filter((i) => i.kind === kind);
    if (premiseOfKind.length === 0) continue;
    const situationValues = new Set(situationIds.filter((i) => i.kind === kind).map((i) => i.value));
    const matched = premiseOfKind.some((i) => situationValues.has(i.value));
    if (!matched) unmatched.push(...premiseOfKind);
  }
  // Fall back to literal containment for identifiers the situation carries inside larger tokens.
  const stillUnmatched = unmatched.filter((i) => !situationText.includes(i.value));
  return { applicable: stillUnmatched.length === 0, premiseIds, unmatched: stillUnmatched };
}


/**
 * After a verified merge, clear `appliesWhile` / `recheckWhen` on the survivor when JEV's
 * `premise_matches_rule` probability for any absorbed member is below 0.50.
 */
export function clearMismatchedPremises(
  instincts: readonly InstinctRecord[],
  groups: readonly (readonly string[])[],
  premiseProbs: ReadonlyMap<string, number>,
): InstinctRecord[] {
  const present = new Set(instincts.map((i) => i.id));
  const clear = new Set<string>();
  for (const group of groups) {
    if (group.length < 2) continue;
    const survivors = group.filter((id) => present.has(id));
    const absorbed = group.some((id) => !present.has(id));
    if (!absorbed || survivors.length !== 1) continue;
    const low = group.some((id) => {
      const p = premiseProbs.get(id);
      return p !== undefined && p < 0.5;
    });
    if (low) clear.add(survivors[0]!);
  }
  if (clear.size === 0) return instincts.map((i) => ({ ...i }));
  return instincts.map((inst) => {
    if (!clear.has(inst.id)) return { ...inst };
    if (inst.appliesWhile === undefined && inst.recheckWhen === undefined) return { ...inst };
    const next: InstinctRecord = { ...inst };
    delete next.appliesWhile;
    delete next.recheckWhen;
    return next;
  });
}

