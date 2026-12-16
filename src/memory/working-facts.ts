/**
 * Track 3 Working Facts & Experience Pointers: salience ranking, formatting,
 * graceful value->pointer demotion, lifecycle merge, and deterministic provenance lint.
 */
import {
  CONTENT_CAP_TOKENS,
  categoryCeiling,
  resolveCategoryBudget,
} from "../categories/budget.js";
import { estimateTextTokens, trimAtBoundary } from "../projection/tokens.js";
import type {
  ArchivedWorkingFact,
  CompactionKnobBudgetProfile,
  EditStalenessEvent,
  EpisodeRecord,
  EpisodeStatus,
  ReDerivationTier,
  StepCard,
  SurfaceNode,
  WorkingFactCandidatePair,
  WorkingFactCluster,
  WorkingFactClusterDecision,
  WorkingFactClusterMember,
  WorkingFactConflictPeer,
  WorkingFactDefeatNote,
  WorkingFactEpistemicStatus,
  WorkingFactEpistemicTombstone,
  WorkingFactRecord,
  WorkingFactRevisionDecision,
} from "../types.js";
import { collapseOneLine, normalizedRuleTokens, sanitizeInline } from "./episodes.js";

/** Bounded number of Class B dormant retired Working Facts kept in the reopen cache. */
export const MAX_ARCHIVED_WORKING_FACTS = 40;
/** Bounded number of Class A permanent epistemic tombstones kept out-of-band (design/25). */
export const MAX_EPISTEMIC_TOMBSTONES = 64;
/** Bounded number of Class C budget-evicted Working Facts kept out-of-band (design/25). */
export const MAX_CAPACITY_EVICTED_WORKING_FACTS = 40;
/** Bounded Class B closed-episode reopen-grace window in compactions (design/25). */
export const DEFAULT_REOPEN_GRACE_COMPACTIONS = 3;
/** Default Track 3 Working Facts budget share of `maxCheckpointTokens` (design/26 v3: 2,400 / 10,000). */
export const DEFAULT_MAX_WORKING_FACTS_RATIO = 0.24;


function normalizeFactSubjectKey(subject: string): string {
  return collapseOneLine(subject).toLowerCase();
}

function episodeReferencesSubject(ep: EpisodeRecord, subject: string): boolean {
  const sub = normalizeFactSubjectKey(subject);
  if (!sub) return false;
  if (ep.summary.toLowerCase().includes(sub) || ep.title.toLowerCase().includes(sub)) {
    return true;
  }
  const colonIdx = sub.indexOf(":");
  const baseEntity =
    colonIdx > 0 && (sub.startsWith("/") || sub.startsWith("~"))
      ? sub.slice(0, colonIdx)
      : "";
  for (const anchor of ep.anchors) {
    const al = collapseOneLine(anchor).toLowerCase();
    if (!al) continue;
    if (al === sub || al.includes(sub)) return true;
    if (baseEntity.length >= 5 && al === baseEntity) return true;
  }
  return false;
}

const TECHNICAL_HEX_RE = /\b0x[0-9a-f]{3,}\b/gi;
const TECHNICAL_FLOAT_RE = /\b\d+\.\d{2,}\b(?![eE][+-]?\d)/g;
const TECHNICAL_SCI_RE = /(?<![a-z0-9_.])\b\d+(?:\.\d+)?e[+-]?\d+\b/gi;
const WORKSPACE_PATH_RE =
  /\/(?:app|workspace|home|Users|tmp|opt|srv|var|etc)\/[\w./-]+(?::\d+(?:[:-]\d+)*)?/g;

export function extractTechnicalLiterals(text: string): string[] {
  const literals = new Set<string>();
  for (const m of text.matchAll(TECHNICAL_HEX_RE)) {
    literals.add(m[0]);
  }
  for (const m of text.matchAll(TECHNICAL_FLOAT_RE)) {
    literals.add(m[0]);
  }
  for (const m of text.matchAll(TECHNICAL_SCI_RE)) {
    literals.add(m[0]);
  }
  for (const m of text.matchAll(WORKSPACE_PATH_RE)) {
    const cleaned = m[0].replace(/[.,;:]+$/, "");
    if (cleaned.length > 0) literals.add(cleaned);
  }
  return [...literals];
}

const REDERIVATION_TIER_SCORE: Record<ReDerivationTier, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

const EPISTEMIC_STATUS_SCORE: Record<WorkingFactEpistemicStatus, number> = {
  verified: 5,
  measured: 4,
  derived: 3,
  falsified: 2,
  hypothesis: 1,
};

function factHasUniqueTokenNotInProse(fact: WorkingFactRecord, renderedProse: string): boolean {
  const proseLower = renderedProse.toLowerCase();
  const literals = extractTechnicalLiterals(fact.claim);
  if (literals.length > 0) {
    return literals.some((lit) =>
      /^0x/i.test(lit) ? !proseLower.includes(lit.toLowerCase()) : !renderedProse.includes(lit),
    );
  }
  const tokens = normalizedRuleTokens(fact.claim);
  if (tokens.size === 0) return !proseLower.includes(collapseOneLine(fact.claim).toLowerCase());
  for (const tok of tokens) {
    if (!proseLower.includes(tok)) return true;
  }
  return false;
}

/**
 * Unified tiered salience ranker for Track 3 Working Facts (design/16 §2, design/17):
 *   - Tier 0: liveness (linked to >= 1 open episode or open episode references `subject` > closed-only; superseded lowest)
 *   - Tier 1: open-episode centrality (count of open episodes referencing `subject` or linked via `activeForEpisodes` / `producedByEpisode`)
 *   - Tier 2: sole-carrier uniqueness (distinctive tokens not already verbatim in `renderedProse`)
 *   - Tier 3: `reDerivationTier` (`high` > `medium` > `low`), then ephemeral `value` (no `location`) > backed `value` > `pointer`
 *   - Tier 4: `epistemicStatus` (`verified` > `measured` > `derived` > `falsified` > `hypothesis`) and `lastConfirmedTurn` recency
 */
export function rankWorkingFactsBySalience(
  facts: readonly WorkingFactRecord[],
  episodes: readonly EpisodeRecord[],
  renderedProse?: string,
): WorkingFactRecord[] {
  if (facts.length <= 1) return [...facts];
  const openEpisodes = episodes.filter((e) => e.status === "open");
  const hasProse = typeof renderedProse === "string" && renderedProse.length > 0;

  const scored = facts.map((fact, idx) => {
    let openCentrality = 0;
    for (const ep of openEpisodes) {
      const linked =
        (fact.activeForEpisodes?.includes(ep.id) ?? false) ||
        fact.producedByEpisode === ep.id ||
        episodeReferencesSubject(ep, fact.subject);
      if (linked) openCentrality++;
    }
    const tier0 = fact.supersededBy ? -1 : openCentrality > 0 ? 1 : 0;
    const tier1 = openCentrality;
    const tier2 = hasProse && factHasUniqueTokenNotInProse(fact, renderedProse) ? 1 : 0;
    const tier3ReDeriv = REDERIVATION_TIER_SCORE[fact.reDerivationTier ?? "medium"];
    const tier3Kind =
      fact.kind === "pointer"
        ? 1
        : fact.location && fact.location.trim().length > 0
          ? 2
          : 3;
    const tier4Epistemic = EPISTEMIC_STATUS_SCORE[fact.epistemicStatus] ?? 1;
    const tier4Recency = fact.lastConfirmedTurn;
    const tier4SeqFreshness = Math.max(fact.sourceSeq, fact.lastConfirmedSeq ?? 0);
    return {
      fact,
      idx,
      tier0,
      tier1,
      tier2,
      tier3ReDeriv,
      tier3Kind,
      tier4Epistemic,
      tier4Recency,
      tier4SeqFreshness,
    };
  });

  scored.sort(
    (a, b) =>
      b.tier0 - a.tier0 ||
      b.tier1 - a.tier1 ||
      b.tier2 - a.tier2 ||
      b.tier3ReDeriv - a.tier3ReDeriv ||
      b.tier3Kind - a.tier3Kind ||
      b.tier4Epistemic - a.tier4Epistemic ||
      b.tier4Recency - a.tier4Recency ||
      b.tier4SeqFreshness - a.tier4SeqFreshness ||
      a.idx - b.idx,
  );
  return scored.map((entry) => entry.fact);
}

/** Clamped budget ratios for `CompactionKnobs.budgetProfile` (design/19 + design/26). */
export const WORKING_FACTS_BUDGET_PROFILE_RATIOS: Readonly<
  Record<CompactionKnobBudgetProfile, number>
> = {
  "fact-heavy": 0.4,
  balanced: 0.24,
  "rule-heavy": 0.22,
};

/** Hard upper ceiling for steered Working-Fact budgets (design/26: 3,000 at 10k). */
export const MAX_STEERED_WORKING_FACTS_TOKENS = 3_000;

/**
 * Default Track 3 Working Facts budget: yields to the resolved `working-facts` category
 * ceiling (`2,400` at `10,000` tokens, scaling proportionally without the legacy `1,800` clamp).
 * Explicit positive `configured` (`policy.maxWorkingFactsTokens`) always takes precedence.
 * When `configured` is omitted and `budgetProfile` is supplied by clamped `T2-Steer` knobs
 * (design/19 + design/26), maps within `[0.22, 0.40]` of `maxCheckpointTokens`, capped at `3,000`.
 */
export function resolveMaxWorkingFactsTokens(
  maxCheckpointTokens: number,
  configured?: number,
  budgetProfile?: CompactionKnobBudgetProfile,
): number {
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  const cap =
    Number.isFinite(maxCheckpointTokens) && maxCheckpointTokens > 0
      ? maxCheckpointTokens
      : CONTENT_CAP_TOKENS;
  if (budgetProfile !== undefined && budgetProfile in WORKING_FACTS_BUDGET_PROFILE_RATIOS) {
    const ratio = WORKING_FACTS_BUDGET_PROFILE_RATIOS[budgetProfile];
    return Math.min(MAX_STEERED_WORKING_FACTS_TOKENS, Math.round(cap * ratio));
  }
  return categoryCeiling(resolveCategoryBudget({}, cap), "working-facts");
}

/**
 * Order Working Facts by causal dependency (prerequisites before dependents) and recency
 * (`lastConfirmedSeq ?? sourceSeq` descending within an independent tier). Preserves paired
 * `conflictWith` siblings adjacent when breaking ties.
 */
export function orderWorkingFactsForRender(
  facts: readonly WorkingFactRecord[],
): WorkingFactRecord[] {
  if (facts.length <= 1) return [...facts];
  const indexById = new Map<string, number>();
  facts.forEach((f, idx) => indexById.set(f.id, idx));

  const adj = new Map<number, number[]>();
  const indeg = new Array<number>(facts.length).fill(0);
  const addEdge = (fromIdx: number, toIdx: number): void => {
    if (fromIdx === toIdx) return;
    const list = adj.get(fromIdx) ?? [];
    if (!list.includes(toIdx)) {
      list.push(toIdx);
      adj.set(fromIdx, list);
      indeg[toIdx] = (indeg[toIdx] ?? 0) + 1;
    }
  };

  for (let i = 0; i < facts.length; i++) {
    const a = facts[i]!;
    const aSeq = Math.max(a.sourceSeq, a.lastConfirmedSeq ?? 0);
    const aSub = a.subject.trim().toLowerCase();
    for (let j = 0; j < facts.length; j++) {
      if (i === j) continue;
      const b = facts[j]!;
      if (b.supersedesId === a.id || b.defeated?.defeatedId === a.id) {
        addEdge(i, j);
        continue;
      }
      const bSeq = Math.max(b.sourceSeq, b.lastConfirmedSeq ?? 0);
      if (aSeq <= bSeq) {
        const bText = `${b.claim} ${b.verifyHandle ?? ""} ${b.location ?? ""}`.toLowerCase();
        if (bText.includes(a.id.toLowerCase()) || (aSub.length >= 5 && bText.includes(aSub))) {
          addEdge(i, j);
        }
      }
    }
  }

  const recencyCmp = (ia: number, ib: number): number => {
    const a = facts[ia]!;
    const b = facts[ib]!;
    const aSeq = Math.max(a.sourceSeq, a.lastConfirmedSeq ?? 0);
    const bSeq = Math.max(b.sourceSeq, b.lastConfirmedSeq ?? 0);
    return bSeq - aSeq || b.lastConfirmedTurn - a.lastConfirmedTurn || ia - ib;
  };

  const ready: number[] = [];
  for (let i = 0; i < facts.length; i++) {
    if (indeg[i] === 0) ready.push(i);
  }
  const result: WorkingFactRecord[] = [];
  const emitted = new Set<number>();

  while (ready.length > 0) {
    ready.sort(recencyCmp);
    const cur = ready.shift()!;
    if (emitted.has(cur)) continue;
    emitted.add(cur);
    result.push(facts[cur]!);
    for (const nxt of adj.get(cur) ?? []) {
      indeg[nxt] = Math.max(0, (indeg[nxt] ?? 1) - 1);
      if (indeg[nxt] === 0 && !emitted.has(nxt)) ready.push(nxt);
    }
  }

  if (result.length < facts.length) {
    const remaining = facts
      .map((_, i) => i)
      .filter((i) => !emitted.has(i))
      .sort(recencyCmp);
    for (const i of remaining) result.push(facts[i]!);
  }
  return result;
}

/**
 * Sanitize a Track 3 Working Fact `subject` for unambiguous Markdown serialization:
 * keeps `:` intact (so subjects like `/app/orig:.rodata` and `env:runtime` survive verbatim)
 * and replaces any em-dash delimiter ` — ` inside `subject` with ` - ` so `subject — claim`
 * always splits losslessly.
 */
export function sanitizeFactSubject(subject: string): string {
  return collapseOneLine(subject)
    .replace(/\s*—\s*/g, " - ")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizePointerLocation(location: string): string {
  return collapseOneLine(location)
    .replace(/\s+->\s+/g, " / ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeParenInner(text: string): string {
  const cleaned = sanitizeInline(text);
  // Balance parentheses so nested coords like `(0,-1,-5)` stay verbatim while unbalanced parens
  // can never break trailing `(replaces ...)` / `(CONFLICT: ...)` parsing.
  let balance = 0;
  let out = "";
  for (const ch of cleaned) {
    if (ch === "(") {
      balance++;
      out += ch;
    } else if (ch === ")") {
      if (balance > 0) {
        balance--;
        out += ch;
      }
    } else {
      out += ch;
    }
  }
  if (balance > 0) {
    out += ")".repeat(balance);
  }
  return out;
}

/** Format one Track 3 Working Fact line (used identically by serializer and token meter). */
export function formatWorkingFactLine(fact: WorkingFactRecord): string {
  const tag =
    fact.kind === "pointer"
      ? `[pointer/${fact.epistemicStatus}; seq ${fact.sourceSeq}]`
      : `[${fact.epistemicStatus}; seq ${fact.sourceSeq}]`;
  const subject = sanitizeFactSubject(fact.subject);
  const claim = collapseOneLine(fact.claim);
  const locPart =
    fact.kind === "pointer"
      ? ` -> ${sanitizePointerLocation(fact.location && fact.location.trim().length > 0 ? fact.location : `seq ${fact.sourceSeq}`)}`
      : "";
  const conflictPart =
    fact.conflictWith && fact.conflictWith.length > 0
      ? ` (CONFLICT: seq ${fact.sourceSeq} vs ${fact.conflictWith
          .map((p) => `${sanitizeParenInner(p.id)} seq ${p.sourceSeq}`)
          .join(", ")})`
      : "";
  const defeatedPart = fact.defeated
    ? ` (replaces ${trimAtBoundary(sanitizeParenInner(fact.defeated.defeatedClaim), 60)}: ${trimAtBoundary(
        sanitizeParenInner(fact.defeated.reason).replace(/:\s+/g, "; "),
        60,
      )})`
    : "";
  const verifyPart = fact.verifyHandle
    ? ` (verify: ${sanitizeInline(fact.verifyHandle)})`
    : "";
  return `- ${fact.id} ${tag} ${subject} — ${claim}${locPart}${conflictPart}${defeatedPart}${verifyPart}`;
}

export function workingFactLineTokens(fact: WorkingFactRecord): number {
  return estimateTextTokens(formatWorkingFactLine(fact));
}

export function workingFactsSectionTokens(facts: readonly WorkingFactRecord[]): number {
  if (facts.length === 0) return 0;
  return estimateTextTokens(["## Working Facts", ...facts.map(formatWorkingFactLine)].join("\n"));
}

/**
 * Graceful `value -> pointer` demotion (design/17): when a `value` Working Fact carries a durable
 * `location`, project it as a concise experience pointer preserving directory knowledge and
 * dereference address instead of evicting it outright.
 */
export function demoteWorkingFactToPointer(fact: WorkingFactRecord): WorkingFactRecord {
  if (fact.kind !== "value" || !fact.location || fact.location.trim().length === 0) {
    return { ...fact };
  }
  const gloss =
    fact.claim.length > 80 ? trimAtBoundary(collapseOneLine(fact.claim), 80) : collapseOneLine(fact.claim);
  return {
    ...fact,
    kind: "pointer",
    claim: gloss,
    location: sanitizePointerLocation(fact.location),
  };
}

const BINARY_OR_BLOB_EXT_RE =
  /\.(?:o|a|so|elf|bin|wasm|ppm|bmp|wad|png|jpg|jpeg|gif|gz|zst|tar|zip|pdf)(?:\.\d+)*$/i;
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const BINARY_OFFSET_OR_SECTION_LOC_RE =
  /(?:[:\s]0x[0-9a-f]+|[:\s]\.(?:rodata|text|data|bss|plt|got)\b)/i;
const DECODED_CONSTANT_RE = /\b0x[0-9a-f]{3,}\b|\b\d+\.\d{2,}\b/i;
const MIN_POINTER_DEMOTION_TOKEN_SAVINGS = 6;

/**
 * Cost-aware pointer-demotion gate (design/18):
 * A `value` Working Fact may demote to `pointer` at `yieldRank 25` (or via steered
 * `demoteToPointerIds`) ONLY when:
 *   1. `fact.kind === "value"` and `fact.reDerivationTier !== "high"`,
 *   2. `fact.location` is a dereferenceable file path (contains `/`) or URI scheme (NOT a bare
 *      `seq N` pointer, bare hex address like `0x16c4`, ELF section like `.rodata`, or bare
 *      symbol), is NOT a binary/raw-blob file extension, and is NOT an extensionless binary path
 *      (e.g. `/app/orig`) carrying decoded constants or a hex/ELF-section locator, AND
 *   3. `workingFactLineTokens(fact) - workingFactLineTokens(demoteWorkingFactToPointer(fact)) >= 6`.
 */
export function isCheapPointerDemotable(fact: WorkingFactRecord): boolean {
  if (fact.kind !== "value") return false;
  if (fact.reDerivationTier === "high") return false;
  const loc = fact.location?.trim() ?? "";
  if (loc.length === 0) return false;
  if (/^seq\s+\d+/i.test(loc)) return false;

  const hasUriScheme = URI_SCHEME_RE.test(loc);
  const withoutScheme = loc.replace(URI_SCHEME_RE, "");
  const pathOnly = (withoutScheme.split(/[:?#\s]/)[0] ?? "").trim();
  if (pathOnly.length === 0) return false;
  if (!hasUriScheme && !pathOnly.includes("/")) return false;
  if (BINARY_OR_BLOB_EXT_RE.test(pathOnly)) return false;

  const slashIdx = pathOnly.lastIndexOf("/");
  const base = slashIdx >= 0 ? pathOnly.slice(slashIdx + 1) : pathOnly;
  const isExtensionlessPath = pathOnly.includes("/") && base.length > 0 && !base.includes(".");
  if (
    isExtensionlessPath &&
    (DECODED_CONSTANT_RE.test(fact.claim) || BINARY_OFFSET_OR_SECTION_LOC_RE.test(loc))
  ) {
    return false;
  }

  const savedTokens =
    workingFactLineTokens(fact) - workingFactLineTokens(demoteWorkingFactToPointer(fact));
  return savedTokens >= MIN_POINTER_DEMOTION_TOKEN_SAVINGS;
}

export interface MergeWorkingFactsOptions {
  /** Class A permanent epistemic tombstones carried from prior compaction. */
  priorEpistemicTombstones?: readonly WorkingFactEpistemicTombstone[];
  /** Monotonic sequence clock for archival timestamps (`archivedAtSeq`). */
  currentSeq?: number;
  /** Bounded Class B reopen-grace window in compactions (`1..3`, default `3`). */
  reopenGraceCompactions?: number;
}

export interface MergeWorkingFactsResult {
  active: WorkingFactRecord[];
  /** Combined view (Class A legacy entries + Class B dormant) for direct unit-test callers. */
  archived: ArchivedWorkingFact[];
  /** Class A permanent epistemic tombstones (`superseded` / `steered_retire`). */
  epistemicTombstones: WorkingFactEpistemicTombstone[];
  /** Class B dormant `retired` facts within the bounded reopen-grace window. */
  dormant: ArchivedWorkingFact[];
  stats: {
    retired: number;
    superseded: number;
    rematerialized: number;
    resurrectionBlocked?: number;
  };
}

function buildClaimSignature(claim: string): string {
  return collapseOneLine(claim).toLowerCase();
}

function toEpistemicTombstone(
  fact: Pick<WorkingFactRecord, "id" | "subject" | "claim" | "sourceSeq" | "lastConfirmedSeq">,
  reason: "superseded" | "steered_retire",
  archivedAtTurn: number,
  archivedAtSeq: number,
  supersededBy?: string,
): WorkingFactEpistemicTombstone {
  return {
    id: fact.id,
    subject: fact.subject,
    claimSignature: buildClaimSignature(fact.claim),
    sourceSeq: fact.sourceSeq,
    reason,
    ...(supersededBy ? { supersededBy } : {}),
    archivedAtTurn,
    archivedAtSeq: Math.max(archivedAtSeq, fact.lastConfirmedSeq ?? fact.sourceSeq),
  };
}

function toArchivedWorkingFact(
  fact: WorkingFactRecord,
  state: "superseded" | "retired" | "capacity_evicted",
  archivedAtTurn: number,
  supersededBy?: string,
  reason?: string,
  archivedAtSeq?: number,
  reopenGraceRemaining?: number,
): ArchivedWorkingFact {
  const seq = Math.max(archivedAtSeq ?? 0, fact.lastConfirmedSeq ?? fact.sourceSeq);
  return {
    id: fact.id,
    subject: fact.subject,
    claim: fact.claim,
    ...(fact.location ? { location: fact.location } : {}),
    epistemicStatus: fact.epistemicStatus,
    sourceSeq: fact.sourceSeq,
    ...(fact.producedByEpisode ? { producedByEpisode: fact.producedByEpisode } : {}),
    ...(fact.activeForEpisodes && fact.activeForEpisodes.length > 0
      ? { activeForEpisodes: [...fact.activeForEpisodes] }
      : {}),
    state,
    ...(supersededBy ? { supersededBy } : {}),
    ...(reason ? { reason } : {}),
    archivedAtTurn,
    archivedAtSeq: seq,
    ...(typeof reopenGraceRemaining === "number" ? { reopenGraceRemaining } : {}),
  };
}

function isTombstonedWorkingFact(
  subject: string,
  claim: string,
  sourceSeq: number,
  tombstones: readonly WorkingFactEpistemicTombstone[],
): boolean {
  const subKey = normalizeFactSubjectKey(subject);
  const sig = buildClaimSignature(claim);
  for (const t of tombstones) {
    if (normalizeFactSubjectKey(t.subject) !== subKey) continue;
    if (t.claimSignature === sig) return true;
    if (t.reason === "superseded" && sourceSeq <= t.sourceSeq) return true;
    if (t.reason === "steered_retire" && sourceSeq <= t.archivedAtSeq) return true;
  }
  return false;
}

/**
 * Graph-governed Track 3 Working Facts lifecycle merge (design/17, design/25):
 *   1. Monotonic non-colliding `FACT-NN` ID allocation across active + tombstones + dormant.
 *   2. Strict three-class archive separation:
 *      - Class A (`epistemicTombstones`): permanent `superseded` / `steered_retire` tombstones
 *        isolated from reopen caches so tombstoned facts never resurrect.
 *      - Class B (`dormant` / `archivedWorkingFacts`): closed-episode `retired` facts kept in a
 *        bounded reopen-grace window (`1..3` compactions) for zero-LLM re-materialization.
 *   3. Subject-keyed dedup & supersession with monotonic `lastConfirmedSeq` / `archivedAtSeq`.
 *   4. Producer/consumer decoupling & auto-retirement on consumer closure.
 */
export function mergeWorkingFacts(
  priorActive: readonly WorkingFactRecord[],
  priorArchived: readonly ArchivedWorkingFact[],
  incoming: readonly WorkingFactRecord[],
  episodes: readonly EpisodeRecord[],
  currentTurn: number,
  options: MergeWorkingFactsOptions = {},
): MergeWorkingFactsResult {
  const stats = { retired: 0, superseded: 0, rematerialized: 0, resurrectionBlocked: 0 };
  const usedIds = new Set<string>();
  let maxFactNum = 0;

  const graceCompactions = Math.max(
    1,
    Math.min(3, Math.floor(options.reopenGraceCompactions ?? DEFAULT_REOPEN_GRACE_COMPACTIONS)),
  );
  const monotoneSeq = Math.max(
    options.currentSeq ?? 0,
    ...priorActive.map((f) => Math.max(f.sourceSeq, f.lastConfirmedSeq ?? 0)),
    ...incoming.map((f) => Math.max(f.sourceSeq, f.lastConfirmedSeq ?? 0)),
  );

  const registerId = (id: string) => {
    usedIds.add(id);
    const m = /^FACT-(\d+)$/.exec(id);
    if (m) maxFactNum = Math.max(maxFactNum, Number(m[1]));
  };
  const allocateFactId = (): string => {
    for (;;) {
      maxFactNum++;
      const id = `FACT-${String(maxFactNum).padStart(2, "0")}`;
      if (!usedIds.has(id)) {
        usedIds.add(id);
        return id;
      }
    }
  };

  const active: WorkingFactRecord[] = priorActive.map((f) => {
    registerId(f.id);
    return {
      ...f,
      ...(f.activeForEpisodes ? { activeForEpisodes: [...f.activeForEpisodes] } : {}),
    };
  });

  const epistemicTombstones: WorkingFactEpistemicTombstone[] = [];
  const seenTombstoneIds = new Set<string>();
  for (const t of options.priorEpistemicTombstones ?? []) {
    registerId(t.id);
    seenTombstoneIds.add(`${t.id}|${t.claimSignature}`);
    epistemicTombstones.push({ ...t });
  }

  // Partition `priorArchived` strictly: Class A (`superseded` / `steered_retire`) go to
  // epistemic tombstones (and legacy view); Class B (`retired` closed-episode) go to dormant;
  // Class C (`capacity_evicted`) never enter reopen cache.
  const dormant: ArchivedWorkingFact[] = [];
  const legacyEpistemicArchived: ArchivedWorkingFact[] = [];
  for (const a of priorArchived) {
    registerId(a.id);
    if (a.state === "superseded" || a.reason === "steered_retire") {
      const reason: "superseded" | "steered_retire" =
        a.reason === "steered_retire" ? "steered_retire" : "superseded";
      const sig = buildClaimSignature(a.claim);
      if (!seenTombstoneIds.has(`${a.id}|${sig}`)) {
        seenTombstoneIds.add(`${a.id}|${sig}`);
        epistemicTombstones.push({
          id: a.id,
          subject: a.subject,
          claimSignature: sig,
          sourceSeq: a.sourceSeq,
          reason,
          ...(a.supersededBy ? { supersededBy: a.supersededBy } : {}),
          archivedAtTurn: a.archivedAtTurn,
          archivedAtSeq: a.archivedAtSeq ?? a.sourceSeq,
        });
      }
      legacyEpistemicArchived.push({
        ...a,
        ...(a.activeForEpisodes ? { activeForEpisodes: [...a.activeForEpisodes] } : {}),
      });
    } else if (a.state === "retired" && a.reason !== "capacity_evicted") {
      dormant.push({
        ...a,
        ...(a.activeForEpisodes ? { activeForEpisodes: [...a.activeForEpisodes] } : {}),
      });
    }
  }

  const episodeStatusMap = new Map<string, EpisodeStatus>(
    episodes.map((ep) => [ep.id, ep.status]),
  );
  const openEpisodes = episodes.filter((ep) => ep.status === "open");

  // Step 1: Zero-LLM reopen re-materialization from Class B dormant cache (bounded grace window).
  const remainingDormant: ArchivedWorkingFact[] = [];
  for (const arch of dormant) {
    if (isTombstonedWorkingFact(arch.subject, arch.claim, arch.sourceSeq, epistemicTombstones)) {
      stats.resurrectionBlocked++;
      continue;
    }
    const consumerOpen = (arch.activeForEpisodes ?? []).some(
      (id) => episodeStatusMap.get(id) === "open",
    );
    const producerOpen =
      arch.producedByEpisode !== undefined &&
      episodeStatusMap.get(arch.producedByEpisode) === "open";
    if (consumerOpen || producerOpen) {
      const subKey = normalizeFactSubjectKey(arch.subject);
      const alreadyActive = active.some(
        (f) => normalizeFactSubjectKey(f.subject) === subKey,
      );
      if (!alreadyActive) {
        active.push({
          id: arch.id,
          subject: sanitizeFactSubject(arch.subject),
          kind: "pointer",
          claim: collapseOneLine(arch.claim),
          location:
            arch.location && arch.location.trim().length > 0
              ? sanitizePointerLocation(arch.location)
              : `seq ${arch.sourceSeq}`,
          epistemicStatus: arch.epistemicStatus,
          sourceSeq: arch.sourceSeq,
          ...(arch.producedByEpisode ? { producedByEpisode: arch.producedByEpisode } : {}),
          ...(arch.activeForEpisodes && arch.activeForEpisodes.length > 0
            ? { activeForEpisodes: [...arch.activeForEpisodes] }
            : {}),
          lastConfirmedTurn: currentTurn,
          lastConfirmedSeq: Math.max(arch.sourceSeq, options.currentSeq ?? arch.sourceSeq),
        });
        stats.rematerialized++;
        continue;
      }
    }
    const nextGrace = (arch.reopenGraceRemaining ?? graceCompactions) - 1;
    if (nextGrace > 0) {
      remainingDormant.push({
        ...arch,
        reopenGraceRemaining: nextGrace,
      });
    }
  }
  dormant.length = 0;
  dormant.push(...remainingDormant);

  // Step 2: Merge / supersede incoming facts by explicit `supersedesId` or canonical subject,
  // blocking resurrection of Class A tombstoned claims.
  for (const rawInc of incoming) {
    const subject = sanitizeFactSubject(rawInc.subject);
    const claim = collapseOneLine(rawInc.claim);
    if (!subject || !claim) continue;
    if (isTombstonedWorkingFact(subject, claim, rawInc.sourceSeq, epistemicTombstones)) {
      stats.resurrectionBlocked++;
      continue;
    }
    const subKey = normalizeFactSubjectKey(subject);
    const location =
      rawInc.location && rawInc.location.trim().length > 0
        ? sanitizePointerLocation(rawInc.location)
        : undefined;
    const verifyHandle =
      rawInc.verifyHandle && rawInc.verifyHandle.trim().length > 0
        ? collapseOneLine(rawInc.verifyHandle)
        : undefined;
    const explicitSupersedesId =
      typeof rawInc.supersedesId === "string" && rawInc.supersedesId.trim().length > 0
        ? rawInc.supersedesId.trim()
        : undefined;
    const incomingConfirmedSeq = Math.max(rawInc.sourceSeq, rawInc.lastConfirmedSeq ?? 0);

    const explicitIdx = explicitSupersedesId
      ? active.findIndex((f) => f.id === explicitSupersedesId)
      : -1;
    const matchIdx = active.findIndex((f) => normalizeFactSubjectKey(f.subject) === subKey);

    if (explicitIdx >= 0) {
      const prev = active[explicitIdx]!;
      const assignedId =
        rawInc.id !== "FACT-00" && /^FACT-\d+$/.test(rawInc.id) && !usedIds.has(rawInc.id)
          ? (registerId(rawInc.id), rawInc.id)
          : allocateFactId();
      const archSeq = Math.max(monotoneSeq, prev.lastConfirmedSeq ?? prev.sourceSeq, incomingConfirmedSeq);
      epistemicTombstones.unshift(
        toEpistemicTombstone(prev, "superseded", currentTurn, archSeq, assignedId),
      );
      legacyEpistemicArchived.unshift(
        toArchivedWorkingFact(prev, "superseded", currentTurn, assignedId, "superseded", archSeq),
      );
      stats.superseded++;

      let extraConsumers: readonly string[] | undefined;
      if (matchIdx >= 0 && matchIdx !== explicitIdx) {
        const dupSubject = active[matchIdx]!;
        epistemicTombstones.unshift(
          toEpistemicTombstone(dupSubject, "superseded", currentTurn, archSeq, assignedId),
        );
        legacyEpistemicArchived.unshift(
          toArchivedWorkingFact(dupSubject, "superseded", currentTurn, assignedId, "superseded", archSeq),
        );
        stats.superseded++;
        extraConsumers = dupSubject.activeForEpisodes;
      }

      const nextConsumers =
        rawInc.activeForEpisodes && rawInc.activeForEpisodes.length > 0
          ? [...new Set(rawInc.activeForEpisodes)]
          : prev.activeForEpisodes && prev.activeForEpisodes.length > 0
            ? [...new Set([...prev.activeForEpisodes, ...(extraConsumers ?? [])])]
            : extraConsumers && extraConsumers.length > 0
              ? [...new Set(extraConsumers)]
              : undefined;
      const nextConfirmedSeq = Math.max(
        prev.lastConfirmedSeq ?? prev.sourceSeq,
        incomingConfirmedSeq,
      );
      active[explicitIdx] = {
        id: assignedId,
        subject,
        kind: rawInc.kind,
        claim,
        ...(location !== undefined ? { location } : {}),
        epistemicStatus: rawInc.epistemicStatus,
        ...(verifyHandle !== undefined ? { verifyHandle } : {}),
        sourceSeq: rawInc.sourceSeq,
        ...(rawInc.producedByEpisode
          ? { producedByEpisode: rawInc.producedByEpisode }
          : prev.producedByEpisode
            ? { producedByEpisode: prev.producedByEpisode }
            : {}),
        ...(nextConsumers ? { activeForEpisodes: nextConsumers } : {}),
        ...(rawInc.reDerivationTier
          ? { reDerivationTier: rawInc.reDerivationTier }
          : prev.reDerivationTier
            ? { reDerivationTier: prev.reDerivationTier }
            : {}),
        lastConfirmedTurn: currentTurn > 0 ? currentTurn : rawInc.lastConfirmedTurn,
        lastConfirmedSeq: nextConfirmedSeq,
      };
      if (matchIdx >= 0 && matchIdx !== explicitIdx) {
        active.splice(matchIdx, 1);
      }
      continue;
    }

    if (matchIdx >= 0) {
      const prev = active[matchIdx]!;
      const prevClaim = collapseOneLine(prev.claim);
      const sameClaim = prevClaim.toLowerCase() === claim.toLowerCase();
      const sameKind = prev.kind === rawInc.kind;
      const sameStatus = prev.epistemicStatus === rawInc.epistemicStatus;
      const prevLoc = prev.location ? sanitizePointerLocation(prev.location).toLowerCase() : "";
      const incLoc = location ? location.toLowerCase() : "";
      const sameLocation = !incLoc || incLoc === prevLoc;
      const nextConfirmedSeq = Math.max(
        prev.lastConfirmedSeq ?? prev.sourceSeq,
        incomingConfirmedSeq,
      );

      // Guard against Pass-2 lossy same-subject re-authoring (without explicit `supersedesId`):
      // if an implicit re-emission keeps the same kind/status/location while shrinking the claim
      // and either downgrading `reDerivationTier` or dropping concrete numeric/hex tokens without
      // introducing any novel numbers, refresh the richer prior record in place instead of
      // clobbering it and churning its `FACT-NN` ID.
      const lossyReemission =
        !sameClaim &&
        sameKind &&
        sameStatus &&
        sameLocation &&
        isLossySameSubjectReemission(prevClaim, prev.reDerivationTier, claim, rawInc.reDerivationTier);

      if ((sameClaim && sameKind && sameStatus && sameLocation) || lossyReemission) {
        const unionConsumers = [
          ...new Set([
            ...(prev.activeForEpisodes ?? []),
            ...(rawInc.activeForEpisodes ?? []),
          ]),
        ];
        active[matchIdx] = {
          ...prev,
          ...(location && !prev.location ? { location } : {}),
          ...(verifyHandle && !prev.verifyHandle ? { verifyHandle } : {}),
          ...(rawInc.reDerivationTier && !prev.reDerivationTier
            ? { reDerivationTier: rawInc.reDerivationTier }
            : {}),
          ...(unionConsumers.length > 0 ? { activeForEpisodes: unionConsumers } : {}),
          lastConfirmedTurn: Math.max(prev.lastConfirmedTurn, currentTurn),
          lastConfirmedSeq: nextConfirmedSeq,
        };
        continue;
      }

      // Subject-keyed supersession: allocate a fresh monotonic ID and tombstone the older record.
      const newId = allocateFactId();
      const archSeq = Math.max(monotoneSeq, prev.lastConfirmedSeq ?? prev.sourceSeq, incomingConfirmedSeq);
      epistemicTombstones.unshift(
        toEpistemicTombstone(prev, "superseded", currentTurn, archSeq, newId),
      );
      legacyEpistemicArchived.unshift(
        toArchivedWorkingFact(prev, "superseded", currentTurn, newId, "superseded", archSeq),
      );
      stats.superseded++;
      const nextConsumers =
        rawInc.activeForEpisodes && rawInc.activeForEpisodes.length > 0
          ? [...new Set(rawInc.activeForEpisodes)]
          : prev.activeForEpisodes && prev.activeForEpisodes.length > 0
            ? [...prev.activeForEpisodes]
            : undefined;
      active[matchIdx] = {
        id: newId,
        subject,
        kind: rawInc.kind,
        claim,
        ...(location !== undefined ? { location } : {}),
        epistemicStatus: rawInc.epistemicStatus,
        ...(verifyHandle !== undefined ? { verifyHandle } : {}),
        sourceSeq: rawInc.sourceSeq,
        ...(rawInc.producedByEpisode
          ? { producedByEpisode: rawInc.producedByEpisode }
          : prev.producedByEpisode
            ? { producedByEpisode: prev.producedByEpisode }
            : {}),
        ...(nextConsumers ? { activeForEpisodes: nextConsumers } : {}),
        ...(rawInc.reDerivationTier
          ? { reDerivationTier: rawInc.reDerivationTier }
          : prev.reDerivationTier
            ? { reDerivationTier: prev.reDerivationTier }
            : {}),
        lastConfirmedTurn: currentTurn,
        lastConfirmedSeq: nextConfirmedSeq,
      };
      continue;
    }

    const assignedId =
      rawInc.id !== "FACT-00" && /^FACT-\d+$/.test(rawInc.id) && !usedIds.has(rawInc.id)
        ? (registerId(rawInc.id), rawInc.id)
        : allocateFactId();
    active.push({
      id: assignedId,
      subject,
      kind: rawInc.kind,
      claim,
      ...(location !== undefined ? { location } : {}),
      epistemicStatus: rawInc.epistemicStatus,
      ...(verifyHandle !== undefined ? { verifyHandle } : {}),
      sourceSeq: rawInc.sourceSeq,
      ...(rawInc.producedByEpisode ? { producedByEpisode: rawInc.producedByEpisode } : {}),
      ...(rawInc.activeForEpisodes && rawInc.activeForEpisodes.length > 0
        ? { activeForEpisodes: [...new Set(rawInc.activeForEpisodes)] }
        : {}),
      ...(rawInc.reDerivationTier ? { reDerivationTier: rawInc.reDerivationTier } : {}),
      lastConfirmedTurn: currentTurn > 0 ? currentTurn : rawInc.lastConfirmedTurn,
      ...(typeof rawInc.lastConfirmedSeq === "number"
        ? { lastConfirmedSeq: incomingConfirmedSeq }
        : {}),
    });
  }

  // Step 3: Producer/consumer decoupling & auto-retirement into Class B dormant reopen-grace.
  const survivingActive: WorkingFactRecord[] = [];
  for (const fact of active) {
    const consumerIds = (fact.activeForEpisodes ?? []).filter((id) => id.trim().length > 0);
    const trackedIds =
      consumerIds.length > 0
        ? consumerIds
        : fact.producedByEpisode && fact.producedByEpisode.trim().length > 0
          ? [fact.producedByEpisode]
          : [];
    const allTrackedClosed =
      trackedIds.length > 0 &&
      trackedIds.every((id) => episodeStatusMap.get(id) === "closed");
    const producerOpen =
      fact.producedByEpisode !== undefined &&
      episodeStatusMap.get(fact.producedByEpisode) === "open";
    const anyOpenRefsSubject = openEpisodes.some((ep) =>
      episodeReferencesSubject(ep, fact.subject),
    );
    if (allTrackedClosed && !producerOpen && !anyOpenRefsSubject) {
      const archSeq = Math.max(monotoneSeq, fact.lastConfirmedSeq ?? fact.sourceSeq);
      dormant.unshift(
        toArchivedWorkingFact(
          fact,
          "retired",
          currentTurn,
          undefined,
          "episode_closed",
          archSeq,
          graceCompactions,
        ),
      );
      stats.retired++;
    } else {
      survivingActive.push(fact);
    }
  }

  const boundedTombstones = epistemicTombstones.slice(0, MAX_EPISTEMIC_TOMBSTONES);
  const boundedDormant = dormant.slice(0, MAX_ARCHIVED_WORKING_FACTS);
  const boundedArchived = [
    ...legacyEpistemicArchived.slice(0, MAX_EPISTEMIC_TOMBSTONES),
    ...boundedDormant,
  ];

  return {
    active: survivingActive,
    archived: boundedArchived,
    epistemicTombstones: boundedTombstones,
    dormant: boundedDormant,
    stats,
  };
}

const REDERIVATION_TIER_RANK: Record<NonNullable<WorkingFactRecord["reDerivationTier"]>, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

const CLAIM_NUMERIC_LITERAL_RE = /\b(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b/gi;

function extractClaimNumericLiterals(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(CLAIM_NUMERIC_LITERAL_RE)) {
    out.add(m[0].toLowerCase());
  }
  return out;
}

/**
 * Returns true when an implicit same-subject re-emission (without explicit `supersedesId`)
 * shrinks the prior claim without introducing any novel numeric/hex literal while either
 * explicitly downgrading `reDerivationTier` or dropping concrete numeric/hex literals.
 */
function isLossySameSubjectReemission(
  prevClaim: string,
  prevTier: WorkingFactRecord["reDerivationTier"],
  incomingClaim: string,
  incomingTier: WorkingFactRecord["reDerivationTier"],
): boolean {
  if (prevClaim.length === 0 || incomingClaim.length >= prevClaim.length) return false;
  const prevNums = extractClaimNumericLiterals(prevClaim);
  const incNums = extractClaimNumericLiterals(incomingClaim);
  for (const n of incNums) {
    if (!prevNums.has(n)) {
      return false;
    }
  }
  const prevRank = prevTier ? REDERIVATION_TIER_RANK[prevTier] : 0;
  const incRank = incomingTier ? REDERIVATION_TIER_RANK[incomingTier] : 0;
  if (incomingTier !== undefined && incomingClaim.length < prevClaim.length * 0.8 && incRank < prevRank) {
    return true;
  }
  if (incomingClaim.length < prevClaim.length * 0.85 && prevNums.size >= 2 && incNums.size < prevNums.size) {
    return true;
  }
  return false;
}

/**
 * Remap pre-merge `T2-Steer` fact IDs (`keepValueFactIds` / `demoteToPointerIds`) through
 * transitive `state === "superseded"` links in `archived` so steering bindings follow any
 * genuine Pass-2 or JEV belief-revision supersession to the active replacement `FACT-NN` ID.
 */
export function remapSteeredFactIds(
  ids: readonly string[] | undefined,
  activeIds: ReadonlySet<string>,
  archived: ReadonlyArray<{ id: string; supersededBy?: string; state?: string; reason?: string }>,
): Set<string> | undefined {
  if (!ids || ids.length === 0 || activeIds.size === 0) return undefined;
  const supersededNext = new Map<string, string>();
  for (const entry of archived) {
    const isSuperseded = entry.state === "superseded" || entry.reason === "superseded";
    if (isSuperseded && entry.supersededBy && !supersededNext.has(entry.id)) {
      supersededNext.set(entry.id, entry.supersededBy);
    }
  }
  const remapped = new Set<string>();
  for (const rawId of ids) {
    let cur = rawId;
    const visited = new Set<string>([cur]);
    while (!activeIds.has(cur)) {
      const next = supersededNext.get(cur);
      if (!next || visited.has(next) || visited.size > 12) break;
      visited.add(next);
      cur = next;
    }
    if (activeIds.has(cur)) {
      remapped.add(cur);
    }
  }
  return remapped.size > 0 ? remapped : undefined;
}

/**
 * Retire Working Facts explicitly requested by clamped `T2-Steer` `retireFactIds` (design/19, design/25).
 * Records matched facts into Class A `epistemicTombstones` (`reason: "steered_retire"`) separated
 * from Class B dormant reopen caches so steered retirements never resurrect.
 */
export function applySteeredWorkingFactRetirements(
  active: readonly WorkingFactRecord[],
  archived: readonly ArchivedWorkingFact[],
  retireFactIds: readonly string[],
  currentTurn: number,
  options: {
    priorEpistemicTombstones?: readonly WorkingFactEpistemicTombstone[];
    currentSeq?: number;
  } = {},
): {
  active: WorkingFactRecord[];
  archived: ArchivedWorkingFact[];
  dormant: ArchivedWorkingFact[];
  epistemicTombstones: WorkingFactEpistemicTombstone[];
  retiredCount: number;
} {
  const baseTombstones = (options.priorEpistemicTombstones ?? []).map((t) => ({ ...t }));
  const baseDormant = archived
    .filter((a) => a.state === "retired" && a.reason !== "steered_retire" && a.reason !== "capacity_evicted")
    .map((a) => ({ ...a }));
  if (retireFactIds.length === 0 || active.length === 0) {
    return {
      active: active.map((f) => ({ ...f })),
      archived: archived.map((a) => ({ ...a })),
      dormant: baseDormant.slice(0, MAX_ARCHIVED_WORKING_FACTS),
      epistemicTombstones: baseTombstones.slice(0, MAX_EPISTEMIC_TOMBSTONES),
      retiredCount: 0,
    };
  }
  const retireSet = new Set(retireFactIds);
  const nextActive: WorkingFactRecord[] = [];
  const nextArchived: ArchivedWorkingFact[] = archived.map((a) => ({ ...a }));
  const nextTombstones = baseTombstones;
  const monotoneSeq = Math.max(
    options.currentSeq ?? 0,
    ...active.map((f) => Math.max(f.sourceSeq, f.lastConfirmedSeq ?? 0)),
  );
  let retiredCount = 0;
  for (const fact of active) {
    if (retireSet.has(fact.id)) {
      const archSeq = Math.max(monotoneSeq, fact.lastConfirmedSeq ?? fact.sourceSeq);
      nextTombstones.unshift(
        toEpistemicTombstone(fact, "steered_retire", currentTurn, archSeq),
      );
      nextArchived.unshift(
        toArchivedWorkingFact(fact, "retired", currentTurn, undefined, "steered_retire", archSeq),
      );
      retiredCount++;
    } else {
      nextActive.push({ ...fact });
    }
  }
  return {
    active: nextActive,
    archived: nextArchived.slice(0, MAX_ARCHIVED_WORKING_FACTS),
    dormant: baseDormant.slice(0, MAX_ARCHIVED_WORKING_FACTS),
    epistemicTombstones: nextTombstones.slice(0, MAX_EPISTEMIC_TOMBSTONES),
    retiredCount,
  };
}

export interface ApplyWorkingFactBeliefRevisionResult {
  active: WorkingFactRecord[];
  archived: ArchivedWorkingFact[];
  archivedCount: number;
}

const WF_BLOCKER_STOPWORDS = new Set([
  "that", "this", "with", "from", "into", "onto", "when", "then", "have", "been", "were",
  "will", "would", "should", "could", "also", "only", "both", "each", "more", "most", "some",
  "such", "than", "very", "just", "over", "under", "about", "after", "before", "where",
  "which", "while", "there", "their", "these", "those", "fact", "value", "pointer",
  "verified", "measured", "derived", "hypothesis", "falsified", "updated", "current",
]);

function setIntersectionSize(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const item of small) {
    if (large.has(item)) inter++;
  }
  return inter;
}

function setJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const inter = setIntersectionSize(a, b);
  if (inter === 0) return 0;
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

function extractFactBlockingFeatures(fact: WorkingFactRecord): {
  specific: Set<string>;
  broad: Set<string>;
  contentTokens: Set<string>;
  featureTokens: Map<string, Set<string>>;
} {
  const specific = new Set<string>();
  const broad = new Set<string>();
  const contentTokens = new Set<string>();
  const featureTokens = new Map<string, Set<string>>();
  const text = `${fact.subject} ${fact.claim}${fact.location ? ` ${fact.location}` : ""}`;

  const normalizeContentToken = (raw: string): string | undefined => {
    const low = raw.toLowerCase();
    if (low.length < 4 || WF_BLOCKER_STOPWORDS.has(low)) return undefined;
    if (/^\d+$/.test(low)) return undefined;
    return low;
  };
  const recordFeatureToken = (featureKey: string, rawToken: string) => {
    const tok = normalizeContentToken(rawToken);
    if (!tok) return;
    let bucket = featureTokens.get(featureKey);
    if (!bucket) {
      bucket = new Set<string>();
      featureTokens.set(featureKey, bucket);
    }
    bucket.add(tok);
  };
  const recordFeatureTokensFromText = (featureKey: string, fragment: string) => {
    for (const m of fragment.matchAll(/[a-zA-Z0-9_]+/g)) {
      const tok = m[0];
      recordFeatureToken(featureKey, tok);
      if (tok.includes("_")) {
        for (const part of tok.split("_")) recordFeatureToken(featureKey, part);
      }
      const camelSplit = tok.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
      if (camelSplit !== tok) {
        for (const part of camelSplit.split(/\s+/)) recordFeatureToken(featureKey, part);
      }
    }
  };

  // 1. Normalized hex addresses (high-IDF entity anchors).
  for (const m of text.matchAll(/\b0x[0-9a-f]{3,}\b/gi)) {
    const rawHex = m[0].toLowerCase();
    const norm = rawHex.replace(/^0x0+(?=[0-9a-f])/, "0x");
    const key = `hex:${norm}`;
    specific.add(key);
    const normTok = normalizeContentToken(norm);
    if (normTok) contentTokens.add(normTok);
    recordFeatureToken(key, norm);
    recordFeatureToken(key, rawHex);
  }

  // 2. Workspace paths & basenames (broad container scopes — DF-capped separately from entity anchors).
  for (const m of text.matchAll(/\/(?:[\w.+-]+\/)+[\w.+-]+/g)) {
    const cleanedRaw = m[0].replace(/[.,;:]+$/, "");
    const cleaned = cleanedRaw.toLowerCase();
    if (cleaned.length >= 4) {
      const pathKey = `path:${cleaned}`;
      broad.add(pathKey);
      recordFeatureTokensFromText(pathKey, cleanedRaw);
      const baseRaw = cleanedRaw.slice(cleanedRaw.lastIndexOf("/") + 1);
      const base = baseRaw.toLowerCase();
      if (base.length >= 3) {
        const baseKey = `base:${base}`;
        broad.add(baseKey);
        recordFeatureTokensFromText(baseKey, baseRaw);
      }
    }
  }

  // 3. Identifiers / symbols (snake_case, camelCase, colon-scoped handles — high-IDF entity anchors).
  for (const m of text.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gi)) {
    const key = `sym:${m[0].toLowerCase()}`;
    specific.add(key);
    recordFeatureTokensFromText(key, m[0]);
  }
  for (const m of text.matchAll(/\b[a-z]+[A-Z][a-zA-Z0-9]*\b/g)) {
    const key = `sym:${m[0].toLowerCase()}`;
    specific.add(key);
    recordFeatureTokensFromText(key, m[0]);
  }
  const colonIdx = fact.subject.indexOf(":");
  if (colonIdx >= 0) {
    const rhsRaw = fact.subject
      .slice(colonIdx + 1)
      .trim()
      .replace(/^\.+/, "");
    const rhs = rhsRaw.toLowerCase();
    if (rhs.length >= 3) {
      const key = `sym:${rhs}`;
      specific.add(key);
      recordFeatureTokensFromText(key, rhsRaw);
    }
  }

  // 4. Content tokens (len >= 4), splitting snake_case and camelCase identifiers so drifted
  //    phrasing (`sphere_center` vs `sphere center`) shares tokens cleanly.
  const addContentToken = (raw: string) => {
    const tok = normalizeContentToken(raw);
    if (tok) contentTokens.add(tok);
  };
  for (const m of text.matchAll(/[a-zA-Z0-9_]+/g)) {
    const tok = m[0];
    addContentToken(tok);
    if (tok.includes("_")) {
      for (const part of tok.split("_")) addContentToken(part);
    }
    const camelSplit = tok.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
    if (camelSplit !== tok) {
      for (const part of camelSplit.split(/\s+/)) addContentToken(part);
    }
  }

  return { specific, broad, contentTokens, featureTokens };
}

/**
 * Inverted-index candidate blocker for Track 3 belief revision (design/18).
 * Partitions distinctive features into high-IDF entity anchors (`hex:*`, `sym:*`) vs broad
 * container scopes (`path:*`, `base:*`) with document-frequency caps, and qualifies pairs using
 * both Jaccard similarity and asymmetric Szymkiewicz-Simpson overlap (`inter / min(|A|, |B|)`)
 * so focused facts are not diluted out against multi-symbol umbrella facts.
 */
export function findWorkingFactCandidatePairs(
  facts: readonly WorkingFactRecord[],
  newlyAuthoredIds?: ReadonlySet<string>,
  maxPairs = 24,
): WorkingFactCandidatePair[] {
  if (facts.length < 2 || maxPairs <= 0) return [];

  const features = facts.map((f) => extractFactBlockingFeatures(f));
  const postings = new Map<string, number[]>();
  const specificDf = new Map<string, number>();
  const broadDf = new Map<string, number>();
  const addPosting = (key: string, idx: number) => {
    let list = postings.get(key);
    if (!list) {
      list = [];
      postings.set(key, list);
    }
    list.push(idx);
  };

  for (let i = 0; i < facts.length; i++) {
    const feat = features[i]!;
    for (const s of feat.specific) {
      addPosting(`s:${s}`, i);
      specificDf.set(s, (specificDf.get(s) ?? 0) + 1);
    }
    for (const b of feat.broad) {
      addPosting(`b:${b}`, i);
      broadDf.set(b, (broadDf.get(b) ?? 0) + 1);
    }
    for (const t of feat.contentTokens) addPosting(`t:${t}`, i);
  }

  const candidateIndices = new Map<string, [number, number]>();
  const genericTokenCap =
    facts.length >= 20 ? Math.ceil(facts.length * 0.5) : facts.length;
  const broadCap =
    facts.length >= 6 ? Math.max(4, Math.ceil(facts.length * 0.5)) : facts.length;
  // Keep hot entity anchors (`hex:*`, `sym:*`) eligible on small/medium fact sets while IDF
  // still ranks rarer anchors higher; only cap truly corpus-universal symbols (>75% of >=20 facts).
  const specificCap =
    facts.length >= 20 ? Math.ceil(facts.length * 0.75) : facts.length;

  for (const [key, list] of postings) {
    if (list.length < 2) continue;
    if (key.startsWith("t:") && list.length > genericTokenCap) continue;
    if (key.startsWith("b:") && list.length > broadCap) continue;
    if (key.startsWith("s:") && list.length > specificCap) continue;
    for (let a = 0; a < list.length; a++) {
      const i = list[a]!;
      for (let b = a + 1; b < list.length; b++) {
        const j = list[b]!;
        const lo = i < j ? i : j;
        const hi = i < j ? j : i;
        const pairKey = `${lo}:${hi}`;
        if (!candidateIndices.has(pairKey)) {
          candidateIndices.set(pairKey, [lo, hi]);
        }
      }
    }
  }

  const hasNewFilter = newlyAuthoredIds !== undefined && newlyAuthoredIds.size > 0;
  const scored: Array<WorkingFactCandidatePair & { involvesNew: number; sortScore: number; sortJaccard: number }> = [];

  for (const [i, j] of candidateIndices.values()) {
    const fi = facts[i]!;
    const fj = facts[j]!;
    if (fi.id === fj.id) continue;

    const iFirst =
      fi.sourceSeq < fj.sourceSeq ||
      (fi.sourceSeq === fj.sourceSeq && fi.id.localeCompare(fj.id) <= 0);
    const older = iFirst ? fi : fj;
    const newer = iFirst ? fj : fi;
    const featA = features[i]!;
    const featB = features[j]!;

    const sharedSpecificAll: string[] = [];
    const sharedSpecificNonUbiq: string[] = [];
    const [smallS, largeS] =
      featA.specific.size <= featB.specific.size
        ? [featA.specific, featB.specific]
        : [featB.specific, featA.specific];
    for (const s of smallS) {
      if (largeS.has(s)) {
        sharedSpecificAll.push(s);
        if ((specificDf.get(s) ?? 0) <= specificCap) {
          sharedSpecificNonUbiq.push(s);
        }
      }
    }

    const sharedBroadAll: string[] = [];
    const sharedBroadNonUbiq: string[] = [];
    const [smallB, largeB] =
      featA.broad.size <= featB.broad.size
        ? [featA.broad, featB.broad]
        : [featB.broad, featA.broad];
    for (const b of smallB) {
      if (largeB.has(b)) {
        sharedBroadAll.push(b);
        if ((broadDf.get(b) ?? 0) <= broadCap) {
          sharedBroadNonUbiq.push(b);
        }
      }
    }

    const sharedFeatures = [...sharedSpecificAll, ...sharedBroadAll].sort();

    const inter = setIntersectionSize(featA.contentTokens, featB.contentTokens);
    const union = featA.contentTokens.size + featB.contentTokens.size - inter;
    const minSize = Math.min(featA.contentTokens.size, featB.contentTokens.size);
    const tokenJaccard = union > 0 ? inter / union : 0;
    const tokenOverlap = minSize > 0 ? inter / minSize : 0;

    const countSharedContentExcluding = (keys: readonly string[]): number => {
      if (keys.length === 0) return inter;
      const excluded = new Set<string>();
      for (const k of keys) {
        const toksA = featA.featureTokens.get(k);
        if (toksA) for (const t of toksA) excluded.add(t);
        const toksB = featB.featureTokens.get(k);
        if (toksB) for (const t of toksB) excluded.add(t);
      }
      const [smallT, largeT] =
        featA.contentTokens.size <= featB.contentTokens.size
          ? [featA.contentTokens, featB.contentTokens]
          : [featB.contentTokens, featA.contentTokens];
      let count = 0;
      for (const t of smallT) {
        if (!excluded.has(t) && largeT.has(t)) count++;
      }
      return count;
    };

    const nonAnchorInter =
      sharedSpecificNonUbiq.length === 1
        ? countSharedContentExcluding(sharedSpecificNonUbiq)
        : inter;
    const nonBroadInter =
      sharedBroadNonUbiq.length >= 1
        ? countSharedContentExcluding(sharedBroadNonUbiq)
        : inter;

    // 3-tier qualification:
    //   Tier A (specific entity anchors — hex/symbol): 2+ non-ubiquitous anchors, OR 1 with at least
    //     one independent non-anchor corroborating content token plus modest overlap/Jaccard.
    //   Tier B (broad workspace path/basename): non-ubiquitous broad anchor with Jaccard >= 0.15 or
    //     high asymmetric containment backed by >= 3 independent non-broad tokens (minSize >= 6).
    //   Tier C (lexical only): high Jaccard OR strong asymmetric containment (>= 4 shared, minSize >= 6).
    const tierA =
      sharedSpecificNonUbiq.length >= 2 ||
      (sharedSpecificNonUbiq.length === 1 &&
        nonAnchorInter >= 1 &&
        (tokenOverlap >= 0.12 || tokenJaccard >= 0.08));
    const tierB =
      sharedBroadNonUbiq.length >= 1 &&
      (tokenJaccard >= 0.15 || (tokenOverlap >= 0.4 && nonBroadInter >= 3 && minSize >= 6));
    const tierC =
      tokenJaccard >= 0.35 || (tokenOverlap >= 0.55 && inter >= 4 && minSize >= 6);
    if (!tierA && !tierB && !tierC) continue;

    const involvesNew =
      hasNewFilter && (newlyAuthoredIds!.has(older.id) || newlyAuthoredIds!.has(newer.id))
        ? 1
        : 0;
    const idf = (df: number) => Math.log(1 + facts.length / Math.max(1, df));
    const specificWeight =
      sharedSpecificNonUbiq
        .map((s) => idf(specificDf.get(s) ?? 1))
        .sort((a, b) => b - a)
        .slice(0, 4)
        .reduce((sum, w) => sum + w, 0) * 0.45;
    const broadWeight =
      sharedBroadNonUbiq
        .map((b) => idf(broadDf.get(b) ?? 1))
        .sort((a, b) => b - a)
        .slice(0, 2)
        .reduce((sum, w) => sum + w, 0) * 0.15;
    // Bounded additive preference for newly-authored pairs so noisy new Tier B/C pairs
    // cannot evict high-evidence inherited Tier A contradictions.
    const score =
      0.6 * tokenJaccard + 0.4 * tokenOverlap + specificWeight + broadWeight + involvesNew * 0.35;
    scored.push({
      olderId: older.id,
      newerId: newer.id,
      overlapScore: score,
      score,
      sharedTokens: sharedFeatures,
      sharedFeatures,
      tokenJaccard,
      involvesNew,
      sortScore: score,
      sortJaccard: tokenJaccard,
    });
  }

  scored.sort(
    (a, b) =>
      b.sortScore - a.sortScore ||
      b.involvesNew - a.involvesNew ||
      b.sortJaccard - a.sortJaccard ||
      a.olderId.localeCompare(b.olderId) ||
      a.newerId.localeCompare(b.newerId),
  );

  return scored.slice(0, maxPairs).map(({ involvesNew: _i, sortScore: _s, sortJaccard: _j, ...pair }) => {
    void _i;
    void _s;
    void _j;
    return pair;
  });
}

const BELIEF_REVISION_CONFIDENCE_FLOOR = 0.7;

/**
 * Deterministic AGM belief-revision applier for Track 3 Working Facts (design/18).
 * Ignores `independent` and low-confidence (`< 0.70`) decisions; archives superseded,
 * redundant duplicate, and contradicted losers into `archived` with `supersededBy` lineage.
 */
export function applyWorkingFactBeliefRevision(
  active: readonly WorkingFactRecord[],
  archived: readonly ArchivedWorkingFact[],
  decisions: readonly WorkingFactRevisionDecision[],
  currentTurn: number,
): ApplyWorkingFactBeliefRevisionResult {
  const activeMap = new Map<string, WorkingFactRecord>();
  for (const f of active) {
    activeMap.set(f.id, {
      ...f,
      ...(f.activeForEpisodes ? { activeForEpisodes: [...f.activeForEpisodes] } : {}),
    });
  }
  const nextArchived: ArchivedWorkingFact[] = archived.map((a) => ({
    ...a,
    ...(a.activeForEpisodes ? { activeForEpisodes: [...a.activeForEpisodes] } : {}),
  }));
  const redirect = new Map<string, string>();
  const resolveId = (id: string): string => {
    let curr = id;
    const visited = new Set<string>();
    while (redirect.has(curr) && !visited.has(curr)) {
      visited.add(curr);
      curr = redirect.get(curr)!;
    }
    return curr;
  };
  let archivedCount = 0;

  for (const decision of decisions) {
    if (decision.action === "independent") continue;
    if (
      !Number.isFinite(decision.confidence) ||
      decision.confidence < BELIEF_REVISION_CONFIDENCE_FLOOR
    ) {
      continue;
    }
    const resolvedOlderId = resolveId(decision.olderId);
    const resolvedNewerId = resolveId(decision.newerId);
    if (resolvedOlderId === resolvedNewerId) continue;
    const older = activeMap.get(resolvedOlderId);
    const newer = activeMap.get(resolvedNewerId);
    if (!older || !newer) continue;

    let survivor: WorkingFactRecord;
    let loser: WorkingFactRecord;
    let extraFields: Partial<WorkingFactRecord> | undefined;

    if (decision.action === "supersedes") {
      survivor = newer;
      loser = older;
    } else if (decision.action === "redundant_duplicate") {
      const olderLen = collapseOneLine(older.claim).length;
      const newerLen = collapseOneLine(newer.claim).length;
      if (older.kind !== newer.kind) {
        loser = older.kind === "pointer" ? older : newer;
        survivor = loser === older ? newer : older;
      } else if (olderLen > newerLen) {
        loser = newer;
        survivor = older;
      } else {
        loser = older;
        survivor = newer;
      }
      const mergedSeq = Math.max(
        survivor.lastConfirmedSeq ?? survivor.sourceSeq,
        loser.lastConfirmedSeq ?? loser.sourceSeq,
      );
      extraFields = {
        lastConfirmedTurn: Math.max(survivor.lastConfirmedTurn, currentTurn),
        lastConfirmedSeq: mergedSeq,
      };
    } else {
      // `contradicts`: higher epistemic priority wins; newer `sourceSeq` breaks ties.
      const olderEp = EPISTEMIC_STATUS_SCORE[older.epistemicStatus] ?? 1;
      const newerEp = EPISTEMIC_STATUS_SCORE[newer.epistemicStatus] ?? 1;
      const olderSeq = Math.max(older.sourceSeq, older.lastConfirmedSeq ?? 0);
      const newerSeq = Math.max(newer.sourceSeq, newer.lastConfirmedSeq ?? 0);
      if (olderEp > newerEp) {
        survivor = older;
        loser = newer;
      } else if (newerEp > olderEp) {
        survivor = newer;
        loser = older;
      } else if (newerSeq >= olderSeq) {
        survivor = newer;
        loser = older;
      } else {
        survivor = older;
        loser = newer;
      }
    }

    const mergedEpisodes = [
      ...new Set([
        ...(survivor.activeForEpisodes ?? []),
        ...(loser.activeForEpisodes ?? []),
        ...(loser.producedByEpisode && loser.producedByEpisode.trim().length > 0
          ? [loser.producedByEpisode]
          : []),
      ]),
    ];
    activeMap.set(survivor.id, {
      ...survivor,
      ...extraFields,
      ...(mergedEpisodes.length > 0 || survivor.activeForEpisodes !== undefined
        ? { activeForEpisodes: mergedEpisodes }
        : {}),
    });

    activeMap.delete(loser.id);
    redirect.set(loser.id, survivor.id);
    nextArchived.unshift(toArchivedWorkingFact(loser, "superseded", currentTurn, survivor.id));
    archivedCount++;
  }

  const nextActive: WorkingFactRecord[] = [];
  for (const orig of active) {
    const kept = activeMap.get(orig.id);
    if (kept) nextActive.push(kept);
  }

  return {
    active: nextActive,
    archived: nextArchived.slice(0, MAX_ARCHIVED_WORKING_FACTS),
    archivedCount,
  };
}

function effectiveFactSeq(fact: Pick<WorkingFactRecord, "sourceSeq" | "lastConfirmedSeq">): number {
  return Math.max(fact.sourceSeq, fact.lastConfirmedSeq ?? 0);
}

function extractFactPathsAndSymbols(fact: WorkingFactRecord): {
  paths: Set<string>;
  basenames: Set<string>;
  symbols: Set<string>;
} {
  const paths = new Set<string>();
  const basenames = new Set<string>();
  const symbols = new Set<string>();
  const text = `${fact.subject} ${fact.claim}${fact.location ? ` ${fact.location}` : ""}`;
  for (const m of text.matchAll(/\/(?:[\w.+-]+\/)+[\w.+-]+/g)) {
    const cleaned = m[0].replace(/[.,;:]+$/, "").toLowerCase();
    if (cleaned.length >= 4) {
      paths.add(cleaned);
      const base = cleaned.slice(cleaned.lastIndexOf("/") + 1);
      if (base.length >= 3) basenames.add(base);
    }
  }
  const feat = extractFactBlockingFeatures(fact);
  for (const s of feat.specific) {
    if (s.startsWith("sym:")) symbols.add(s.slice(4));
  }
  return { paths, basenames, symbols };
}

function findStalenessWitnessForFact(
  fact: WorkingFactRecord,
  maxClusterSeq: number,
  editWitnesses: readonly EditStalenessEvent[],
): EditStalenessEvent | undefined {
  if (editWitnesses.length === 0) return undefined;
  const factSeq = effectiveFactSeq(fact);
  if (factSeq >= maxClusterSeq) return undefined;
  const { paths, basenames, symbols } = extractFactPathsAndSymbols(fact);
  if (paths.size === 0 && basenames.size === 0 && symbols.size === 0) return undefined;

  let latestMatch: EditStalenessEvent | undefined;
  for (const ev of editWitnesses) {
    if (ev.seq <= factSeq || ev.seq > maxClusterSeq) continue;
    const pathHit = ev.paths.some((p) => {
      const low = p.toLowerCase();
      if (paths.has(low) || basenames.has(low)) return true;
      const base = low.includes("/") ? low.slice(low.lastIndexOf("/") + 1) : low;
      return basenames.has(base);
    });
    const symHit = !pathHit && ev.symbols.some((s) => symbols.has(s.toLowerCase()));
    if (pathHit || symHit) {
      if (!latestMatch || ev.seq >= latestMatch.seq) {
        latestMatch = ev;
      }
    }
  }
  return latestMatch;
}

/**
 * Union-find connected-component clustering over inverted-blocking candidate pairs (`design/25`).
 * Independent of candidate-pair iteration order; sorts members chronologically by `seq` and
 * attaches deterministic edit-staleness flags from span mutation witnesses.
 */
export function buildWorkingFactClusters(
  facts: readonly WorkingFactRecord[],
  pairs: readonly WorkingFactCandidatePair[],
  editWitnesses: readonly EditStalenessEvent[] = [],
): WorkingFactCluster[] {
  if (facts.length < 2 || pairs.length === 0) return [];
  const factById = new Map<string, WorkingFactRecord>();
  for (const f of facts) factById.set(f.id, f);

  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let curr = id;
    while ((parent.get(curr) ?? curr) !== curr) {
      curr = parent.get(curr)!;
    }
    let node = id;
    while ((parent.get(node) ?? node) !== node) {
      const next = parent.get(node)!;
      parent.set(node, curr);
      node = next;
    }
    return curr;
  };
  const unite = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra.localeCompare(rb) <= 0) parent.set(rb, ra);
    else parent.set(ra, rb);
  };

  const validPairs: WorkingFactCandidatePair[] = [];
  for (const pair of pairs) {
    if (pair.olderId === pair.newerId) continue;
    if (!factById.has(pair.olderId) || !factById.has(pair.newerId)) continue;
    if (!parent.has(pair.olderId)) parent.set(pair.olderId, pair.olderId);
    if (!parent.has(pair.newerId)) parent.set(pair.newerId, pair.newerId);
    unite(pair.olderId, pair.newerId);
    validPairs.push(pair);
  }

  const componentIds = new Map<string, string[]>();
  for (const id of parent.keys()) {
    const root = find(id);
    const list = componentIds.get(root) ?? [];
    list.push(id);
    componentIds.set(root, list);
  }

  const pairsByRoot = new Map<string, WorkingFactCandidatePair[]>();
  for (const pair of validPairs) {
    const root = find(pair.olderId);
    const list = pairsByRoot.get(root) ?? [];
    list.push(pair);
    pairsByRoot.set(root, list);
  }

  const clusters: WorkingFactCluster[] = [];
  for (const [root, ids] of componentIds) {
    if (ids.length < 2) continue;
    const compFacts = ids
      .map((id) => factById.get(id)!)
      .sort(
        (a, b) =>
          effectiveFactSeq(a) - effectiveFactSeq(b) ||
          a.sourceSeq - b.sourceSeq ||
          a.id.localeCompare(b.id),
      );
    const maxClusterSeq = compFacts.reduce((m, f) => Math.max(m, effectiveFactSeq(f)), 0);
    const members: WorkingFactClusterMember[] = compFacts.map((fact) => {
      const witness = findStalenessWitnessForFact(fact, maxClusterSeq, editWitnesses);
      return {
        fact,
        editStale: witness !== undefined,
        ...(witness !== undefined
          ? { staleWitnessSeq: witness.seq, staleWitnessSummary: witness.summary }
          : {}),
      };
    });
    const sortedIds = [...ids].sort((a, b) => a.localeCompare(b));
    const compPairs = [...(pairsByRoot.get(root) ?? [])].sort(
      (a, b) => a.olderId.localeCompare(b.olderId) || a.newerId.localeCompare(b.newerId),
    );
    clusters.push({
      clusterId: `CL-${sortedIds[0]}`,
      members,
      pairs: compPairs,
    });
  }

  clusters.sort((a, b) => a.clusterId.localeCompare(b.clusterId));
  return clusters;
}

const SIGNED_NUMERIC_LITERAL_RE = /-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|0x[0-9a-f]+/gi;
const POLARITY_TOKEN_RE =
  /\b(?:not|never|no|disable|disabled|enable|enabled|true|false|fail|failed|pass|passed|absent|missing)\b/gi;

function extractSignedNumericSet(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(SIGNED_NUMERIC_LITERAL_RE)) {
    const raw = m[0].toLowerCase();
    if (raw.startsWith("0x")) {
      out.add(raw.replace(/^0x0+(?=[0-9a-f])/, "0x"));
    } else {
      const n = Number(raw);
      out.add(Number.isFinite(n) ? String(n) : raw);
    }
  }
  return out;
}

function isSubsetSet(small: ReadonlySet<string>, large: ReadonlySet<string>): boolean {
  for (const item of small) {
    if (!large.has(item)) return false;
  }
  return true;
}

function locatorSpecificityScore(location: string | undefined): number {
  if (!location || location.trim().length === 0) return 0;
  const trimmed = location.trim();
  if (/^seq\s+\d+/i.test(trimmed)) return 1;
  if (URI_SCHEME_RE.test(trimmed)) return 5;
  if (trimmed.includes("/") && /:\d+/.test(trimmed)) return 4;
  if (trimmed.includes("/")) return 3;
  return 2;
}

function chooseBestLocator(a: string | undefined, b: string | undefined): string | undefined {
  const sa = locatorSpecificityScore(a);
  const sb = locatorSpecificityScore(b);
  if (sa === 0 && sb === 0) return undefined;
  if (sb > sa) return b;
  if (sa > sb) return a;
  return (b?.length ?? 0) > (a?.length ?? 0) ? b : a;
}

const CLAIM_DUP_SHORT_STOPWORDS = new Set([
  ...WF_BLOCKER_STOPWORDS,
  "the", "and", "for", "are", "but", "use", "via", "per", "set", "get", "has", "was", "all",
]);

function extractClaimContentTokens(claim: string): Set<string> {
  const out = new Set<string>();
  const add = (raw: string) => {
    const low = raw.toLowerCase();
    if (low.length < 3 || CLAIM_DUP_SHORT_STOPWORDS.has(low) || /^\d+$/.test(low)) return;
    out.add(low);
  };
  for (const m of claim.matchAll(/[a-zA-Z0-9_]+/g)) {
    const tok = m[0];
    add(tok);
    if (tok.includes("_")) {
      for (const part of tok.split("_")) add(part);
    }
    const camelSplit = tok.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
    if (camelSplit !== tok) {
      for (const part of camelSplit.split(/\s+/)) add(part);
    }
  }
  return out;
}

function areDeterministicDuplicateOrSubset(a: WorkingFactRecord, b: WorkingFactRecord): boolean {
  if ((a.epistemicStatus === "falsified") !== (b.epistemicStatus === "falsified")) {
    return false;
  }
  if (
    a.verifyHandle &&
    b.verifyHandle &&
    collapseOneLine(a.verifyHandle).toLowerCase() !== collapseOneLine(b.verifyHandle).toLowerCase()
  ) {
    return false;
  }
  const normA = collapseOneLine(a.claim).toLowerCase();
  const normB = collapseOneLine(b.claim).toLowerCase();
  if (normA === normB) return true;

  const polA = new Set((normA.match(POLARITY_TOKEN_RE) ?? []).map((t) => t.toLowerCase()));
  const polB = new Set((normB.match(POLARITY_TOKEN_RE) ?? []).map((t) => t.toLowerCase()));
  if (polA.size !== polB.size || !isSubsetSet(polA, polB)) {
    return false;
  }

  const numsA = extractSignedNumericSet(a.claim);
  const numsB = extractSignedNumericSet(b.claim);
  const aNumsInB = isSubsetSet(numsA, numsB);
  const bNumsInA = isSubsetSet(numsB, numsA);
  if (!aNumsInB && !bNumsInA) return false;

  const toksA = extractClaimContentTokens(a.claim);
  const toksB = extractClaimContentTokens(b.claim);
  if (toksA.size === 0 || toksB.size === 0) return false;

  const aToksInB = isSubsetSet(toksA, toksB);
  const bToksInA = isSubsetSet(toksB, toksA);
  if (aToksInB && aNumsInB) return true;
  if (bToksInA && bNumsInA) return true;

  // Allow near-identical subset claims where >= 85% of smaller token set overlaps AND numbers match.
  if (aNumsInB && bNumsInA) {
    const inter = setIntersectionSize(toksA, toksB);
    const minSize = Math.min(toksA.size, toksB.size);
    if (inter >= 2 && inter / minSize >= 0.85) return true;
  }
  return false;
}

function fuseDuplicatePair(
  a: WorkingFactRecord,
  b: WorkingFactRecord,
  currentTurn: number,
): { survivor: WorkingFactRecord; loser: WorkingFactRecord } {
  const aLen = collapseOneLine(a.claim).length;
  const bLen = collapseOneLine(b.claim).length;
  const aNums = extractSignedNumericSet(a.claim).size;
  const bNums = extractSignedNumericSet(b.claim).size;
  const aEp = EPISTEMIC_STATUS_SCORE[a.epistemicStatus] ?? 1;
  const bEp = EPISTEMIC_STATUS_SCORE[b.epistemicStatus] ?? 1;
  const aSeq = effectiveFactSeq(a);
  const bSeq = effectiveFactSeq(b);

  let primary = a;
  let secondary = b;
  // Prefer strict superset claim, then higher epistemic status, then value over pointer, then newer seq.
  if (bNums > aNums || (bNums === aNums && bLen > aLen)) {
    primary = b;
    secondary = a;
  } else if (aNums === bNums && aLen === bLen) {
    if (bEp > aEp) {
      primary = b;
      secondary = a;
    } else if (aEp === bEp) {
      if (a.kind !== b.kind && b.kind === "value") {
        primary = b;
        secondary = a;
      } else if (a.kind === b.kind && (bSeq > aSeq || (bSeq === aSeq && b.id.localeCompare(a.id) > 0))) {
        primary = b;
        secondary = a;
      }
    }
  }

  const bestEpistemic = aEp >= bEp ? a.epistemicStatus : b.epistemicStatus;
  const bestKind = a.kind === "value" || b.kind === "value" ? "value" : "pointer";
  const bestLoc = chooseBestLocator(primary.location, secondary.location);
  const bestSeq = Math.max(aSeq, bSeq);
  const bestTierRank = Math.max(
    a.reDerivationTier ? REDERIVATION_TIER_RANK[a.reDerivationTier] : 0,
    b.reDerivationTier ? REDERIVATION_TIER_RANK[b.reDerivationTier] : 0,
  );
  const bestTier: ReDerivationTier | undefined =
    bestTierRank === 3 ? "high" : bestTierRank === 2 ? "medium" : bestTierRank === 1 ? "low" : undefined;
  const fusedEpisodes = [
    ...new Set([
      ...(primary.activeForEpisodes ?? []),
      ...(secondary.activeForEpisodes ?? []),
      ...(secondary.producedByEpisode && secondary.producedByEpisode.trim().length > 0
        ? [secondary.producedByEpisode]
        : []),
    ]),
  ];
  const verifyHandle = primary.verifyHandle ?? secondary.verifyHandle;

  const survivor: WorkingFactRecord = {
    ...primary,
    kind: bestKind,
    epistemicStatus: bestEpistemic,
    ...(bestLoc !== undefined ? { location: bestLoc } : {}),
    ...(verifyHandle !== undefined ? { verifyHandle } : {}),
    ...(bestTier !== undefined ? { reDerivationTier: bestTier } : {}),
    ...(fusedEpisodes.length > 0 || primary.activeForEpisodes !== undefined
      ? { activeForEpisodes: fusedEpisodes }
      : {}),
    lastConfirmedTurn: Math.max(currentTurn, a.lastConfirmedTurn, b.lastConfirmedTurn),
    lastConfirmedSeq: bestSeq,
  };
  return { survivor, loser: secondary };
}

export interface CollapseClusterDuplicatesResult {
  cluster: WorkingFactCluster;
  tombstones: WorkingFactEpistemicTombstone[];
  archived: ArchivedWorkingFact[];
  collapsedCount: number;
}

/**
 * Deterministic duplicate/subset collapse inside a connected Working-Fact cluster (`design/25`)
 * ahead of listwise JEV adjudication: fuses `activeForEpisodes`, best dereferenceable locator,
 * highest epistemic status, and latest `lastConfirmedSeq`.
 */
export function collapseClusterDuplicates(
  cluster: WorkingFactCluster,
  currentTurn: number,
  currentSeq?: number,
): CollapseClusterDuplicatesResult {
  if (cluster.members.length < 2) {
    return { cluster, tombstones: [], archived: [], collapsedCount: 0 };
  }
  const ordered = [...cluster.members].sort(
    (a, b) =>
      effectiveFactSeq(a.fact) - effectiveFactSeq(b.fact) ||
      a.fact.sourceSeq - b.fact.sourceSeq ||
      a.fact.id.localeCompare(b.fact.id),
  );
  const surviving: WorkingFactClusterMember[] = [];
  const tombstones: WorkingFactEpistemicTombstone[] = [];
  const archived: ArchivedWorkingFact[] = [];
  const monotoneSeq = Math.max(
    currentSeq ?? 0,
    ...ordered.map((m) => effectiveFactSeq(m.fact)),
  );
  let collapsedCount = 0;

  for (const incomingMember of ordered) {
    let absorbed = false;
    for (let i = 0; i < surviving.length; i++) {
      const existingMember = surviving[i]!;
      if (!areDeterministicDuplicateOrSubset(existingMember.fact, incomingMember.fact)) {
        continue;
      }
      const { survivor, loser } = fuseDuplicatePair(
        existingMember.fact,
        incomingMember.fact,
        currentTurn,
      );
      const archSeq = Math.max(monotoneSeq, effectiveFactSeq(survivor), effectiveFactSeq(loser));
      tombstones.push(
        toEpistemicTombstone(loser, "superseded", currentTurn, archSeq, survivor.id),
      );
      archived.push(
        toArchivedWorkingFact(loser, "superseded", currentTurn, survivor.id, "superseded", archSeq),
      );
      const survivorWasIncoming = survivor.id === incomingMember.fact.id;
      const editStale = survivorWasIncoming ? incomingMember.editStale : existingMember.editStale;
      const staleWitnessSeq = survivorWasIncoming
        ? incomingMember.staleWitnessSeq
        : existingMember.staleWitnessSeq;
      const staleWitnessSummary = survivorWasIncoming
        ? incomingMember.staleWitnessSummary
        : existingMember.staleWitnessSummary;
      surviving[i] = {
        fact: survivor,
        editStale,
        ...(staleWitnessSeq !== undefined ? { staleWitnessSeq } : {}),
        ...(staleWitnessSummary !== undefined ? { staleWitnessSummary } : {}),
      };
      collapsedCount++;
      absorbed = true;
      break;
    }
    if (!absorbed) {
      surviving.push({
        ...incomingMember,
        fact: {
          ...incomingMember.fact,
          ...(incomingMember.fact.activeForEpisodes
            ? { activeForEpisodes: [...incomingMember.fact.activeForEpisodes] }
            : {}),
        },
      });
    }
  }

  surviving.sort(
    (a, b) =>
      effectiveFactSeq(a.fact) - effectiveFactSeq(b.fact) ||
      a.fact.sourceSeq - b.fact.sourceSeq ||
      a.fact.id.localeCompare(b.fact.id),
  );
  const survivingIds = new Set(surviving.map((m) => m.fact.id));
  const nextPairs = cluster.pairs.filter(
    (p) => survivingIds.has(p.olderId) && survivingIds.has(p.newerId),
  );
  return {
    cluster: {
      clusterId: cluster.clusterId,
      members: surviving,
      pairs: nextPairs,
    },
    tombstones,
    archived,
    collapsedCount,
  };
}

export interface ApplyWorkingFactClusterRevisionResult {
  active: WorkingFactRecord[];
  archived: ArchivedWorkingFact[];
  epistemicTombstones: WorkingFactEpistemicTombstone[];
  archivedCount: number;
}

function pickEntrenchedVerifiedMember(
  members: readonly WorkingFactClusterMember[],
): WorkingFactClusterMember | undefined {
  const entrenched = members.filter(
    (m) =>
      !m.editStale &&
      (m.fact.epistemicStatus === "verified" || m.fact.epistemicStatus === "measured"),
  );
  if (entrenched.length === 0) return undefined;
  entrenched.sort((a, b) => {
    const epDiff =
      (EPISTEMIC_STATUS_SCORE[b.fact.epistemicStatus] ?? 1) -
      (EPISTEMIC_STATUS_SCORE[a.fact.epistemicStatus] ?? 1);
    if (epDiff !== 0) return epDiff;
    return effectiveFactSeq(b.fact) - effectiveFactSeq(a.fact) || a.fact.id.localeCompare(b.fact.id);
  });
  return entrenched[0];
}

function buildContrastiveDefeatNote(
  losers: readonly WorkingFactClusterMember[],
  baseReason: string | undefined,
): WorkingFactDefeatNote | undefined {
  const measuredOrVerifiedLosers = losers.filter(
    (m) => m.fact.epistemicStatus === "verified" || m.fact.epistemicStatus === "measured",
  );
  if (measuredOrVerifiedLosers.length === 0) return undefined;
  const primaryLoser = [...measuredOrVerifiedLosers].sort((a, b) => {
    const epDiff =
      (EPISTEMIC_STATUS_SCORE[b.fact.epistemicStatus] ?? 1) -
      (EPISTEMIC_STATUS_SCORE[a.fact.epistemicStatus] ?? 1);
    if (epDiff !== 0) return epDiff;
    return effectiveFactSeq(b.fact) - effectiveFactSeq(a.fact);
  })[0]!;
  const reason =
    primaryLoser.staleWitnessSeq !== undefined
      ? `stale after edit at seq ${primaryLoser.staleWitnessSeq}`
      : baseReason && baseReason.trim().length > 0
        ? baseReason.trim()
        : `superseded by newer ${primaryLoser.fact.epistemicStatus === "verified" ? "verification" : "measurement"}`;
  return {
    defeatedClaim: trimAtBoundary(collapseOneLine(primaryLoser.fact.claim), 60),
    reason: trimAtBoundary(collapseOneLine(reason), 60),
    defeatedId: primaryLoser.fact.id,
    defeatedSeq: primaryLoser.fact.sourceSeq,
  };
}

/**
 * Apply one cluster-level Working-Fact revision outcome (`design/25`) after duplicate collapse:
 *   - Enforces the `hypothesis` entrenchment guard against unedited `verified`/`measured` claims
 *   - Fuses `activeForEpisodes` onto resolved winners and attaches contrastive `defeated` notes
 *     when a winner overturns a `measured` or `verified` claim
 *   - Annotates paired `conflictWith` metadata on `unresolved_conflict`
 *   - Records defeated claims in Class A `epistemicTombstones` with monotonic `archivedAtSeq`.
 */
export function applyWorkingFactClusterRevision(
  active: readonly WorkingFactRecord[],
  archived: readonly ArchivedWorkingFact[],
  tombstones: readonly WorkingFactEpistemicTombstone[],
  cluster: WorkingFactCluster,
  decision: WorkingFactClusterDecision,
  currentTurn: number,
  currentSeq?: number,
): ApplyWorkingFactClusterRevisionResult {
  const activeMap = new Map<string, WorkingFactRecord>();
  for (const f of active) {
    activeMap.set(f.id, {
      ...f,
      ...(f.activeForEpisodes ? { activeForEpisodes: [...f.activeForEpisodes] } : {}),
    });
  }
  const nextArchived = archived.map((a) => ({
    ...a,
    ...(a.activeForEpisodes ? { activeForEpisodes: [...a.activeForEpisodes] } : {}),
  }));
  const nextTombstones = tombstones.map((t) => ({ ...t }));

  // Update active members from any prior duplicate collapse first.
  const clusterMembers: WorkingFactClusterMember[] = [];
  for (const m of cluster.members) {
    const live = activeMap.get(m.fact.id);
    if (live) {
      const mergedMember: WorkingFactRecord = {
        ...live,
        ...m.fact,
      };
      activeMap.set(m.fact.id, mergedMember);
      clusterMembers.push({ ...m, fact: mergedMember });
    }
  }
  if (clusterMembers.length < 2) {
    return {
      active: active.map((f) => activeMap.get(f.id)).filter((f): f is WorkingFactRecord => f !== undefined),
      archived: nextArchived.slice(0, MAX_ARCHIVED_WORKING_FACTS),
      epistemicTombstones: nextTombstones.slice(0, MAX_EPISTEMIC_TOMBSTONES),
      archivedCount: 0,
    };
  }

  if (
    !Number.isFinite(decision.confidence) ||
    decision.confidence < BELIEF_REVISION_CONFIDENCE_FLOOR ||
    decision.outcome === "orthogonal_siblings"
  ) {
    return {
      active: active.map((f) => activeMap.get(f.id)).filter((f): f is WorkingFactRecord => f !== undefined),
      archived: nextArchived.slice(0, MAX_ARCHIVED_WORKING_FACTS),
      epistemicTombstones: nextTombstones.slice(0, MAX_EPISTEMIC_TOMBSTONES),
      archivedCount: 0,
    };
  }

  if (decision.outcome === "unresolved_conflict") {
    for (const member of clusterMembers) {
      const peers: WorkingFactConflictPeer[] = clusterMembers
        .filter((other) => other.fact.id !== member.fact.id)
        .map((other) => ({ id: other.fact.id, sourceSeq: other.fact.sourceSeq }));
      const updated: WorkingFactRecord = { ...member.fact, conflictWith: peers };
      delete updated.defeated;
      activeMap.set(member.fact.id, updated);
    }
    return {
      active: active.map((f) => activeMap.get(f.id)).filter((f): f is WorkingFactRecord => f !== undefined),
      archived: nextArchived.slice(0, MAX_ARCHIVED_WORKING_FACTS),
      epistemicTombstones: nextTombstones.slice(0, MAX_EPISTEMIC_TOMBSTONES),
      archivedCount: 0,
    };
  }

  // `single_winner` with `hypothesis` entrenchment guard.
  let winnerMember =
    clusterMembers.find((m) => m.fact.id === decision.winnerId) ??
    [...clusterMembers].sort(
      (a, b) =>
        Number(a.editStale) - Number(b.editStale) ||
        (EPISTEMIC_STATUS_SCORE[b.fact.epistemicStatus] ?? 1) -
          (EPISTEMIC_STATUS_SCORE[a.fact.epistemicStatus] ?? 1) ||
        effectiveFactSeq(b.fact) - effectiveFactSeq(a.fact),
    )[0]!;
  let defeatReason = decision.defeatReason;
  if (winnerMember.fact.epistemicStatus === "hypothesis") {
    const entrenched = pickEntrenchedVerifiedMember(clusterMembers);
    if (entrenched && entrenched.fact.id !== winnerMember.fact.id) {
      winnerMember = entrenched;
      defeatReason = "entrenched verified claim";
    }
  }

  const losers = clusterMembers.filter((m) => m.fact.id !== winnerMember.fact.id);
  const fusedEpisodes = [
    ...new Set([
      ...(winnerMember.fact.activeForEpisodes ?? []),
      ...losers.flatMap((l) => [
        ...(l.fact.activeForEpisodes ?? []),
        ...(l.fact.producedByEpisode && l.fact.producedByEpisode.trim().length > 0
          ? [l.fact.producedByEpisode]
          : []),
      ]),
    ]),
  ];
  const defeatedNote = buildContrastiveDefeatNote(losers, defeatReason);
  const nextWinner: WorkingFactRecord = {
    ...winnerMember.fact,
    ...(fusedEpisodes.length > 0 || winnerMember.fact.activeForEpisodes !== undefined
      ? { activeForEpisodes: fusedEpisodes }
      : {}),
    ...(defeatedNote ? { defeated: defeatedNote } : {}),
  };
  if (!defeatedNote) delete nextWinner.defeated;
  delete nextWinner.conflictWith;
  activeMap.set(nextWinner.id, nextWinner);

  const monotoneSeq = Math.max(
    currentSeq ?? 0,
    effectiveFactSeq(nextWinner),
    ...losers.map((l) => effectiveFactSeq(l.fact)),
  );
  let archivedCount = 0;
  for (const loser of losers) {
    activeMap.delete(loser.fact.id);
    const archSeq = Math.max(monotoneSeq, effectiveFactSeq(loser.fact));
    nextTombstones.unshift(
      toEpistemicTombstone(loser.fact, "superseded", currentTurn, archSeq, nextWinner.id),
    );
    archivedCount++;
  }

  return {
    active: active.map((f) => activeMap.get(f.id)).filter((f): f is WorkingFactRecord => f !== undefined),
    archived: nextArchived.slice(0, MAX_ARCHIVED_WORKING_FACTS),
    epistemicTombstones: nextTombstones.slice(0, MAX_EPISTEMIC_TOMBSTONES),
    archivedCount,
  };
}

/**
 * Convenience batch applier for cluster-first Working-Fact revision (`design/25`): applies
 * pre-collapsed duplicate tombstones and all cluster adjudication decisions in sequence.
 */
export function applyWorkingFactClusterRevisions(
  active: readonly WorkingFactRecord[],
  archived: readonly ArchivedWorkingFact[],
  tombstones: readonly WorkingFactEpistemicTombstone[],
  entries: ReadonlyArray<{
    cluster: WorkingFactCluster;
    decision?: WorkingFactClusterDecision;
    collapsedTombstones?: readonly WorkingFactEpistemicTombstone[];
    collapsedArchived?: readonly ArchivedWorkingFact[];
  }>,
  currentTurn: number,
  currentSeq?: number,
): ApplyWorkingFactClusterRevisionResult {
  let currActive = active.map((f) => ({
    ...f,
    ...(f.activeForEpisodes ? { activeForEpisodes: [...f.activeForEpisodes] } : {}),
  }));
  let currArchived = archived.map((a) => ({
    ...a,
    ...(a.activeForEpisodes ? { activeForEpisodes: [...a.activeForEpisodes] } : {}),
  }));
  let currTombstones = tombstones.map((t) => ({ ...t }));
  let totalArchivedCount = 0;

  for (const entry of entries) {
    if (entry.collapsedTombstones && entry.collapsedTombstones.length > 0) {
      const collapsedIds = new Set(entry.collapsedTombstones.map((t) => t.id));
      currActive = currActive.filter((f) => !collapsedIds.has(f.id));
      for (const member of entry.cluster.members) {
        const idx = currActive.findIndex((f) => f.id === member.fact.id);
        if (idx >= 0) currActive[idx] = { ...member.fact };
      }
      currTombstones = [...entry.collapsedTombstones, ...currTombstones].slice(
        0,
        MAX_EPISTEMIC_TOMBSTONES,
      );
      if (entry.collapsedArchived && entry.collapsedArchived.length > 0) {
        currArchived = [...entry.collapsedArchived, ...currArchived].slice(
          0,
          MAX_ARCHIVED_WORKING_FACTS,
        );
      }
      totalArchivedCount += entry.collapsedTombstones.length;
    }
    if (entry.decision) {
      const res = applyWorkingFactClusterRevision(
        currActive,
        currArchived,
        currTombstones,
        entry.cluster,
        entry.decision,
        currentTurn,
        currentSeq,
      );
      currActive = res.active;
      currArchived = res.archived;
      currTombstones = res.epistemicTombstones;
      totalArchivedCount += res.archivedCount;
    }
  }

  return {
    active: currActive,
    archived: currArchived,
    epistemicTombstones: currTombstones,
    archivedCount: totalArchivedCount,
  };
}

/**
 * Landlord utility-density + MMR redundancy-penalized Working-Fact eviction picker (design/18,
 * with optional `keepValueFactIds` utility boost from design/19).
 */
export function pickLowestUtilityWorkingFactId(
  facts: readonly WorkingFactRecord[],
  episodes: readonly EpisodeRecord[],
  openProse: string,
  keepValueFactIds?: ReadonlySet<string>,
): string {
  if (facts.length <= 1) return facts[0]!.id;
  const openEpisodes = episodes.filter((e) => e.status === "open");
  const REDERIV_WEIGHT: Record<ReDerivationTier, number> = {
    high: 3.0,
    medium: 1.75,
    low: 1.0,
  };
  const EPISTEMIC_WEIGHT: Record<WorkingFactEpistemicStatus, number> = {
    verified: 1.6,
    measured: 1.35,
    derived: 1.1,
    falsified: 0.95,
    hypothesis: 0.65,
  };

  const seqValues = facts.map((f) => Math.max(f.sourceSeq, f.lastConfirmedSeq ?? 0));
  const maxSeq = Math.max(...seqValues, 1);
  const minSeq = Math.min(...seqValues, maxSeq);
  const seqSpan = maxSeq - minSeq;
  const maxTurn = Math.max(...facts.map((f) => f.lastConfirmedTurn), 1);
  const minTurn = Math.min(...facts.map((f) => f.lastConfirmedTurn), maxTurn);
  const turnSpan = maxTurn - minTurn;

  const tokenizeForMmr = (text: string): Set<string> => {
    const toks = new Set<string>();
    for (const m of text.matchAll(/0x[0-9a-f]+|\d+\.\d+|[a-z0-9_.-]{3,}/gi)) {
      const low = m[0].toLowerCase();
      if (!WF_BLOCKER_STOPWORDS.has(low)) toks.add(low);
    }
    return toks;
  };

  const hasOpenProse = openProse.trim().length > 0;
  const openProseTokens = hasOpenProse ? tokenizeForMmr(openProse) : new Set<string>();
  const openProseSentences = hasOpenProse
    ? openProse
        .split(/[\n.!?;]+/)
        .map((s) => tokenizeForMmr(s))
        .filter((s) => s.size > 0)
    : [];

  const scored = facts.map((fact, idx) => {
    let openCentrality = 0;
    for (const ep of openEpisodes) {
      const linked =
        (fact.activeForEpisodes?.includes(ep.id) ?? false) ||
        fact.producedByEpisode === ep.id ||
        episodeReferencesSubject(ep, fact.subject);
      if (linked) openCentrality++;
    }
    const tierWeight = fact.supersededBy
      ? 0.05
      : openCentrality > 0
        ? 1.0 + 0.35 * Math.min(openCentrality, 4)
        : 0.25;
    const kindWeight =
      fact.kind === "pointer"
        ? 0.85
        : fact.location && fact.location.trim().length > 0
          ? 1.0
          : 1.15;
    const reDerivWeight = REDERIV_WEIGHT[fact.reDerivationTier ?? "medium"];
    const epistemicWeight = EPISTEMIC_WEIGHT[fact.epistemicStatus] ?? 1.0;
    const seqFreshness = seqValues[idx]!;
    const ageFrac =
      seqSpan > 0
        ? (maxSeq - seqFreshness) / seqSpan
        : turnSpan > 0
          ? (maxTurn - fact.lastConfirmedTurn) / turnSpan
          : 0;
    const expSeqDecay = Math.exp(-0.9 * ageFrac);
    const keepBoost = keepValueFactIds?.has(fact.id) ? 2.5 : 1.0;
    const lineTokens = workingFactLineTokens(fact);
    const baseUtility =
      (tierWeight * kindWeight * reDerivWeight * epistemicWeight * expSeqDecay * keepBoost) /
      Math.max(12, lineTokens);
    const tokens = tokenizeForMmr(`${fact.subject} ${fact.claim}`);
    return {
      fact,
      idx,
      seqFreshness,
      lineTokens,
      baseUtility,
      tokens,
    };
  });

  const byUtility = [...scored].sort(
    (a, b) =>
      b.baseUtility - a.baseUtility ||
      b.seqFreshness - a.seqFreshness ||
      a.lineTokens - b.lineTokens ||
      a.idx - b.idx,
  );

  let worst = byUtility[byUtility.length - 1]!;
  let worstNet = Number.POSITIVE_INFINITY;

  for (let rank = 0; rank < byUtility.length; rank++) {
    const entry = byUtility[rank]!;
    let maxHigherJaccard = 0;
    for (let h = 0; h < rank; h++) {
      maxHigherJaccard = Math.max(
        maxHigherJaccard,
        setJaccard(entry.tokens, byUtility[h]!.tokens),
      );
    }

    let proseOverlap = 0;
    if (hasOpenProse && entry.tokens.size > 0) {
      let maxSentJaccard = 0;
      for (const sent of openProseSentences) {
        maxSentJaccard = Math.max(maxSentJaccard, setJaccard(entry.tokens, sent));
      }
      let contained = 0;
      for (const t of entry.tokens) {
        if (openProseTokens.has(t)) contained++;
      }
      const containment = contained / entry.tokens.size;
      proseOverlap = !factHasUniqueTokenNotInProse(entry.fact, openProse)
        ? Math.max(0.75, maxSentJaccard, containment)
        : Math.max(maxSentJaccard, containment * 0.5);
    }

    const maxRedundancy = Math.min(1, Math.max(maxHigherJaccard, proseOverlap));
    const netUtility = entry.baseUtility * (1 - 0.75 * maxRedundancy);
    if (
      netUtility < worstNet - 1e-12 ||
      (Math.abs(netUtility - worstNet) <= 1e-12 &&
        (entry.seqFreshness < worst.seqFreshness ||
          (entry.seqFreshness === worst.seqFreshness &&
            (entry.lineTokens > worst.lineTokens ||
              (entry.lineTokens === worst.lineTokens && entry.idx > worst.idx)))))
    ) {
      worst = entry;
      worstNet = netUtility;
    }
  }

  return worst.fact.id;
}

export interface WorkingFactLintDrop {
  id: string;
  subject: string;
  sourceSeq: number;
  reason: string;
  missingLiterals: string[];
}

export interface WorkingFactProvenanceLintResult {
  kept: WorkingFactRecord[];
  dropped: WorkingFactLintDrop[];
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(text: string): string {
  return text.includes("\x1b") ? text.replace(ANSI_CSI_RE, "") : text;
}

function stepCardFullTextForProvenance(card: StepCard): string {
  const parts: string[] = [];
  for (const u of card.userExcerpts) {
    if (u.fullText) parts.push(u.fullText);
    else if (u.preview) parts.push(u.preview);
  }
  if (card.assistantText) parts.push(card.assistantText);
  for (const tc of card.toolCalls) {
    if (tc.name) parts.push(tc.name);
    if (tc.rawArguments) parts.push(tc.rawArguments);
    else if (tc.argsPreview) parts.push(tc.argsPreview);
  }
  for (const ptc of card.ptcDispatches) {
    if (ptc.name) parts.push(ptc.name);
    if (ptc.rawArguments) parts.push(ptc.rawArguments);
    else if (ptc.argsPreview) parts.push(ptc.argsPreview);
    if (ptc.fullOutput) parts.push(ptc.fullOutput);
    else if (ptc.outputPreview) parts.push(ptc.outputPreview);
  }
  for (const out of card.toolOutputs) {
    if (out.fullText) parts.push(out.fullText);
    else if (out.preview) parts.push(out.preview);
  }
  return stripAnsi(parts.join("\n"));
}

export interface ScopedCwdEvidenceUnit {
  cwd: string;
  raw: string;
}

export interface LiveSurfaceProvenanceEvidence {
  texts: string[];
  cwdUnits: ScopedCwdEvidenceUnit[];
}

interface EvidenceTextBlock {
  raw: string;
  lower: string;
  numbers?: number[];
  hexDumpRanges?: ReadonlyArray<readonly [bigint, bigint]>;
  cwdUnits?: readonly ScopedCwdEvidenceUnit[];
}

const EVIDENCE_CWD_PATTERNS = [
  /current\s+working\s+directory\s*:\s*["']?(\/[^\s"',;)\]]*)["']?/gi,
  /\bcwd\s*[:=]\s*["']?(\/[^\s"',;)\]]*)["']?/gi,
] as const;

function normalizeEvidenceCwd(rawPath: string): string | undefined {
  const trimmed = rawPath.trim().replace(/[.,;:]+$/, "");
  if (!trimmed.startsWith("/")) return undefined;
  if (/^\/+$/.test(trimmed)) return "/";
  const cleaned = trimmed.replace(/\/+$/, "");
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractExplicitCwdsFromText(text: string): string[] {
  const seen = new Set<string>();
  for (const re of EVIDENCE_CWD_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const norm = normalizeEvidenceCwd(m[1]!);
      if (norm) seen.add(norm);
    }
  }
  return [...seen];
}

const PTC_COMMAND_KEY_RE = /^(?:command|cmd|[a-z0-9_]+_(?:command|cmd))$/i;
const KNOWN_PTC_ARG_KEY_RE =
  /^(workdir|cwd|command|cmd|[a-z0-9_]+_(?:command|cmd)|timeout|timeout_ms|yield_time_ms|description|env|shell|stdin|max_output_chars|background|pty|login|path|file_path|args|argv|script|code|input|justification|sandbox_permissions|prefix_rule):(?: (.*))?$/i;

function parseToolCallArgsForCwd(argsText: string): {
  workdir?: string;
  commandText?: string;
  ambiguous?: boolean;
} {
  const trimmed = argsText.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawDir =
          typeof parsed["workdir"] === "string"
            ? parsed["workdir"]
            : typeof parsed["cwd"] === "string"
              ? parsed["cwd"]
              : undefined;
        let workdir: string | undefined;
        if (rawDir !== undefined && rawDir.trim().length > 0) {
          workdir = normalizeEvidenceCwd(rawDir);
          if (!workdir) return { ambiguous: true };
        }
        const cmdValues: string[] = [];
        for (const [k, v] of Object.entries(parsed)) {
          if (PTC_COMMAND_KEY_RE.test(k) && typeof v === "string" && v.trim().length > 0) {
            cmdValues.push(v);
          }
        }
        if (cmdValues.length > 1) return { ambiguous: true };
        const commandText = cmdValues[0];
        return {
          ...(workdir !== undefined ? { workdir } : {}),
          ...(commandText !== undefined ? { commandText } : {}),
        };
      }
      return { ambiguous: true };
    } catch {
      // Truncated or malformed JSON arguments: fail closed rather than silently
      // trusting workdir while missing a shell `cd` inside an unparsed JSON string.
      return { ambiguous: true };
    }
  }

  // `formatRawPtcArguments` serializes object arguments as `key: value` lines (and
  // `boundHeadTail` inserts `...[truncated` if arguments exceed 16k chars).
  const lines = trimmed.split(/\r?\n/);
  const firstLineKey = /^([a-zA-Z_][a-zA-Z0-9_-]*):(?: (.*))?$/.exec(lines[0]!);
  if (firstLineKey) {
    if (trimmed.includes("...[truncated")) {
      return { ambiguous: true };
    }
    const fields = new Map<string, string[]>();
    let currentKey: string | undefined;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const m =
        i === 0
          ? firstLineKey
          : currentKey !== undefined && PTC_COMMAND_KEY_RE.test(currentKey)
            ? KNOWN_PTC_ARG_KEY_RE.exec(line)
            : /^([a-zA-Z_][a-zA-Z0-9_-]*):(?: (.*))?$/.exec(line);
      if (m) {
        currentKey = m[1]!.toLowerCase();
        const val = m[2] ?? "";
        const bucket = fields.get(currentKey) ?? [];
        bucket.push(val);
        fields.set(currentKey, bucket);
      } else if (currentKey !== undefined) {
        const bucket = fields.get(currentKey)!;
        bucket[bucket.length - 1] = `${bucket[bucket.length - 1]!}\n${line}`;
      }
    }
    const rawDirs = [...(fields.get("workdir") ?? []), ...(fields.get("cwd") ?? [])]
      .map((v) => v.trim().replace(/^["']|["']$/g, ""))
      .filter((v) => v.length > 0);
    let workdir: string | undefined;
    for (const rawDir of rawDirs) {
      const norm = normalizeEvidenceCwd(rawDir);
      if (!norm) return { ambiguous: true };
      if (workdir && workdir !== norm) return { ambiguous: true };
      workdir = norm;
    }
    const rawCmds: string[] = [];
    for (const [k, vals] of fields) {
      if (PTC_COMMAND_KEY_RE.test(k)) {
        for (const v of vals) {
          if (v.trim().length > 0) rawCmds.push(v);
        }
      }
    }
    if (rawCmds.length > 1) return { ambiguous: true };
    const commandText = rawCmds[0];
    return {
      ...(workdir !== undefined ? { workdir } : {}),
      ...(commandText !== undefined ? { commandText } : {}),
    };
  }

  return { commandText: trimmed };
}

function inspectShellCd(
  commandText: string | undefined,
): { status: "none" } | { status: "ambiguous" } | { status: "absolute"; cwd: string } {
  if (!commandText || !/\bcd\b/.test(commandText)) return { status: "none" };
  const cdWithArgRe =
    /(?:^|[;&|\n(]|\|\||&&)\s*cd(?:\s+(?:--|-L|-P))?\s+("[^"]+"|'[^']+'|[^\s;&|\n)]+)/g;
  const bareCdRe = /(?:^|[;&|\n(]|\|\||&&)\s*cd(?=\s*(?:$|[;&|\n)]))/g;
  const matches = [...commandText.matchAll(cdWithArgRe)];
  const bareMatches = [...commandText.matchAll(bareCdRe)];
  if (bareMatches.length > 0) return { status: "ambiguous" };
  if (matches.length === 0) return { status: "none" };
  if (matches.length > 1) return { status: "ambiguous" };
  // Only trust a single absolute `cd` when it occurs at the very start of the command
  // so earlier commands in a pipeline/chain cannot emit paths under a different CWD.
  if (!/^\s*cd\b/.test(commandText)) return { status: "ambiguous" };
  let target = matches[0]![1]!.trim();
  if (
    (target.startsWith('"') && target.endsWith('"')) ||
    (target.startsWith("'") && target.endsWith("'"))
  ) {
    target = target.slice(1, -1);
  }
  if (
    !target.startsWith("/") ||
    /[$`*?\[\]]/.test(target) ||
    /(?:^|\/)\.\.(?:$|\/)/.test(target)
  ) {
    return { status: "ambiguous" };
  }
  const normalized = normalizeEvidenceCwd(target);
  return normalized ? { status: "absolute", cwd: normalized } : { status: "ambiguous" };
}

function resolveScopedUnitCwd(
  outputText: string,
  callArgsText: string,
): string | undefined {
  const outputCwds = extractExplicitCwdsFromText(outputText);
  if (outputCwds.length > 1) return undefined;
  const parsedArgs = parseToolCallArgsForCwd(callArgsText);
  if (parsedArgs.ambiguous) return undefined;
  const cdInfo = inspectShellCd(parsedArgs.commandText);
  if (cdInfo.status === "ambiguous") return undefined;
  if (cdInfo.status === "absolute") {
    if (outputCwds.length === 1 && outputCwds[0] !== cdInfo.cwd) return undefined;
    return cdInfo.cwd;
  }
  if (outputCwds.length === 1 && parsedArgs.workdir && outputCwds[0] !== parsedArgs.workdir) {
    return undefined;
  }
  return outputCwds[0] ?? parsedArgs.workdir;
}

function makeScopedCwdUnit(
  outputText: string,
  callArgsText: string,
): ScopedCwdEvidenceUnit | undefined {
  if (!outputText && !callArgsText) return undefined;
  const cwd = resolveScopedUnitCwd(outputText, callArgsText);
  if (!cwd) return undefined;
  const rawParts: string[] = [];
  if (outputText) rawParts.push(outputText);
  if (callArgsText) {
    rawParts.push(callArgsText);
    const parsedArgs = parseToolCallArgsForCwd(callArgsText);
    if (parsedArgs.commandText && parsedArgs.commandText !== callArgsText) {
      rawParts.push(parsedArgs.commandText);
    }
  }
  if (rawParts.length === 0) return undefined;
  return { cwd, raw: rawParts.join("\n") };
}

function buildCardCwdUnits(card: StepCard): ScopedCwdEvidenceUnit[] {
  const units: ScopedCwdEvidenceUnit[] = [];
  const callsById = new Map<string, string>();
  const toolCalls: Array<{ callId?: string; args: string }> = [];
  for (const tc of card.toolCalls) {
    const args = stripAnsi(tc.rawArguments || tc.argsPreview || "");
    if (tc.callId) callsById.set(tc.callId, args);
    if (args) toolCalls.push({ ...(tc.callId ? { callId: tc.callId } : {}), args });
  }
  const matchedCallIds = new Set<string>();
  for (const out of card.toolOutputs) {
    if (out.callId) matchedCallIds.add(out.callId);
    const raw = stripAnsi(out.fullText || out.preview || "");
    const callArgs = out.callId ? callsById.get(out.callId) ?? "" : "";
    const unit = makeScopedCwdUnit(raw, callArgs);
    if (unit) units.push(unit);
  }
  for (const tc of toolCalls) {
    if (tc.callId) {
      if (matchedCallIds.has(tc.callId)) continue;
      const unit = makeScopedCwdUnit("", tc.args);
      if (unit) units.push(unit);
    } else if (card.toolOutputs.length === 0) {
      const unit = makeScopedCwdUnit("", tc.args);
      if (unit) units.push(unit);
    }
  }
  for (const ptc of card.ptcDispatches) {
    const raw = stripAnsi(ptc.fullOutput || ptc.outputPreview || "");
    const callArgs = stripAnsi(ptc.rawArguments || ptc.argsPreview || "");
    const unit = makeScopedCwdUnit(raw, callArgs);
    if (unit) units.push(unit);
  }
  return units;
}

/**
 * Extract provenance-safe text blocks and scoped CWD evidence units from `span.liveSurfacePrefix`
 * (retained live-tail user/assistant/tool messages visible to `T2-Steer` and the author).
 *
 * Strictly excludes `system`/`developer` prompts, `reasoning` blocks (never ground reasoning-only
 * hex), and `callId`/`id`/`toolCallId` fields (never ground UUID substrings).
 */
export function extractLiveSurfaceProvenanceEvidence(
  nodes: readonly SurfaceNode[],
): LiveSurfaceProvenanceEvidence {
  const texts: string[] = [];
  const cwdUnits: ScopedCwdEvidenceUnit[] = [];
  const callsById = new Map<string, string>();
  const toolCalls: Array<{ callId?: string; args: string }> = [];
  const toolOutputs: Array<{ callId?: string; raw: string }> = [];

  for (const node of nodes) {
    const msg = node.message;
    if (!msg || msg.role === "system" || msg.role === "developer") continue;
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const nodeTextParts: string[] = [];

    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "reasoning" || block.type === "image") continue;
      if (block.type === "text" && typeof block.text === "string") {
        const clean = stripAnsi(block.text);
        if (clean) {
          texts.push(clean);
          nodeTextParts.push(clean);
        }
      } else if (block.type === "tool-call") {
        if (typeof block.name === "string" && block.name.length > 0) {
          texts.push(block.name);
        }
        const rawArgs =
          typeof block.arguments === "string"
            ? stripAnsi(block.arguments)
            : block.arguments && typeof block.arguments === "object"
              ? stripAnsi(JSON.stringify(block.arguments))
              : "";
        if (rawArgs) {
          texts.push(rawArgs);
        }
        const callId =
          typeof block.callId === "string" && block.callId.length > 0
            ? block.callId
            : typeof block.id === "string" && block.id.length > 0
              ? block.id
              : undefined;
        if (callId) {
          callsById.set(callId, rawArgs);
        }
        if (rawArgs) {
          toolCalls.push({ ...(callId ? { callId } : {}), args: rawArgs });
        }
      }
    }

    if (msg.role === "tool") {
      const raw = nodeTextParts.join("\n");
      const callId =
        typeof msg.toolCallId === "string" && msg.toolCallId.length > 0
          ? msg.toolCallId
          : undefined;
      if (raw || callId) {
        toolOutputs.push({ ...(callId ? { callId } : {}), raw });
      }
    }
  }

  const matchedCallIds = new Set<string>();
  for (const out of toolOutputs) {
    if (out.callId) matchedCallIds.add(out.callId);
    const callArgs = out.callId ? callsById.get(out.callId) ?? "" : "";
    const unit = makeScopedCwdUnit(out.raw, callArgs);
    if (unit) cwdUnits.push(unit);
  }
  for (const tc of toolCalls) {
    if (tc.callId) {
      if (matchedCallIds.has(tc.callId)) continue;
      const unit = makeScopedCwdUnit("", tc.args);
      if (unit) cwdUnits.push(unit);
    } else if (toolOutputs.length === 0) {
      const unit = makeScopedCwdUnit("", tc.args);
      if (unit) cwdUnits.push(unit);
    }
  }

  return { texts, cwdUnits };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pathLiteralAppearsInText(pathLit: string, text: string): boolean {
  const re = new RegExp(
    `(?:^|[^\\w./-])${escapeRegExp(pathLit)}(?:$|[^\\w.-]|\\.(?:$|[^\\w-]))`,
  );
  return re.test(text);
}

function relativePathAppearsInUnit(candidatePath: string, unit: ScopedCwdEvidenceUnit): boolean {
  const normPath = normalizeEvidenceCwd(candidatePath);
  if (!normPath || normPath === "/") return false;
  const cwdSegs = unit.cwd === "/" ? [] : unit.cwd.split("/").filter(Boolean);
  const candSegs = normPath.split("/").filter(Boolean);
  if (candSegs.length === 0) return false;

  // 1. Descendant path under `unit.cwd` (`cwd` segments are a strict prefix of `candidatePath`).
  const isDescendant =
    candSegs.length > cwdSegs.length &&
    cwdSegs.every((seg, idx) => candSegs[idx] === seg);
  if (isDescendant) {
    const rel = candSegs.slice(cwdSegs.length).join("/");
    if (rel.length === 0) return false;
    // Bare single-segment extensionless children (e.g. `test`, `orig`, `a`) require an explicit
    // `./` prefix so ordinary English prose or command tokens cannot ground hallucinated paths.
    const isBareSingleExtensionless =
      !rel.includes("/") && !/\.[a-z0-9]{1,8}$/i.test(rel);
    const prefixRe = isBareSingleExtensionless ? "\\./" : "(?:\\./)?";
    const relRe = new RegExp(
      `(?:^|[^\\w./-])${prefixRe}${escapeRegExp(rel)}(?:$|[^\\w.-]|\\.(?:$|[^\\w-]))`,
    );
    return relRe.test(unit.raw);
  }

  // 2. POSIX parent-relative path (`../` or `../../`, sharing >= 1 non-root ancestor segment).
  let common = 0;
  while (
    common < cwdSegs.length &&
    common < candSegs.length &&
    cwdSegs[common] === candSegs[common]
  ) {
    common++;
  }
  const upCount = cwdSegs.length - common;
  const downSegs = candSegs.slice(common);
  if (common >= 1 && upCount >= 1 && upCount <= 2 && downSegs.length >= 1) {
    const rel = `${"../".repeat(upCount)}${downSegs.join("/")}`;
    const relRe = new RegExp(
      `(?:^|[^\\w./-])${escapeRegExp(rel)}(?:$|[^\\w.-]|\\.(?:$|[^\\w-]))`,
    );
    return relRe.test(unit.raw);
  }

  return false;
}

const OBJDUMP_ROW_RE =
  /^\s*([0-9a-f]{3,16})\s+([0-9a-f]{8}(?:\s+[0-9a-f]{8}){0,3}(?:\s+[0-9a-f]{2,6})?)(?:\s{2,}|\s*$)/gim;
const HEXDUMP_BYTE_ROW_RE =
  /^\s*(?:0x)?([0-9a-f]{3,16}):?\s+((?:[0-9a-f]{2}\s+){3,15}[0-9a-f]{2})(?:\s{2,}|\s*\||\s*$)/gim;

function getEvidenceHexDumpRanges(
  evidence: EvidenceTextBlock,
): ReadonlyArray<readonly [bigint, bigint]> {
  if (evidence.hexDumpRanges !== undefined) return evidence.hexDumpRanges;
  const ranges: Array<readonly [bigint, bigint]> = [];
  for (const re of [OBJDUMP_ROW_RE, HEXDUMP_BYTE_ROW_RE]) {
    re.lastIndex = 0;
    for (const m of evidence.raw.matchAll(re)) {
      const addrHex = m[1]!;
      const payloadHex = m[2]!.replace(/\s+/g, "");
      const byteCount = Math.floor(payloadHex.length / 2);
      if (byteCount < 2) continue;
      try {
        const base = BigInt(`0x${addrHex}`);
        ranges.push([base, base + BigInt(byteCount - 1)]);
      } catch {
        // Ignore unparseable addresses.
      }
    }
  }
  evidence.hexDumpRanges = ranges;
  return ranges;
}

const EVIDENCE_NUMERIC_TOKEN_RE =
  /(?<![0-9a-zA-Z_.])\d+(?:\.\d+)?(?:e[+-]?\d+)?(?=[fFlL]?(?![0-9a-zA-Z_.]))/gi;

function getEvidenceNumbers(evidence: EvidenceTextBlock): number[] {
  if (evidence.numbers !== undefined) return evidence.numbers;
  const nums: number[] = [];
  for (const m of evidence.raw.matchAll(EVIDENCE_NUMERIC_TOKEN_RE)) {
    const val = Number(m[0]);
    if (Number.isFinite(val)) nums.push(val);
  }
  evidence.numbers = nums;
  return nums;
}

/**
 * Deterministic extraction-only provenance lint for Track 3 Working Facts (design/17, design/18):
 * For every non-inherited fact whose cited `sourceSeq` maps to a StepCard in the span,
 * every distinctive hex literal (`0x[0-9a-f]{3,}`), multi-digit float (`\d+\.\d{2,}`),
 * scientific-notation constant, and workspace path in `claim` + `location` MUST appear
 * (directly or under lossless normalization: objdump hex, `:line` path stripping, scientific
 * canonicalization, or half-ULP decimal rounding) in the cited card, the compacted span, or
 * supplied `extraEvidenceTexts` (e.g. `priorCheckpointText`).
 */
function literalAppearsInEvidence(lit: string, evidence: EvidenceTextBlock): boolean {
  const { raw, lower } = evidence;
  if (/^0x/i.test(lit)) {
    const lowLit = lit.toLowerCase();
    if (lower.includes(lowLit)) return true;
    // objdump / readelf often prints addresses without `0x` prefix or zero-padded (e.g. `16c4:`, `00000000000016c4`).
    const bare = lowLit.slice(2).replace(/^0+(?=[0-9a-f])/, "");
    if (bare.length >= 3) {
      const hexRe = new RegExp(`(?:^|[^0-9a-f])0*${bare}(?:[^0-9a-f]|$)`, "i");
      if (hexRe.test(lower)) return true;
    }
    // Little-endian 32-bit (8 hex chars) and 64-bit (16 hex chars) byte-swapped matching for
    // `objdump -s` / `hexdump` dumps (e.g. IEEE-754 `0x40800000` <-> `00008040` or `00 00 80 40`,
    // and 64-bit `0x3ff0000000000000` <-> `00000000 0000f03f`).
    const rawHex = lowLit.slice(2);
    if (rawHex.length === 8 || rawHex.length === 16) {
      const bytes: string[] = [];
      for (let i = rawHex.length - 2; i >= 0; i -= 2) {
        bytes.push(rawHex.slice(i, i + 2));
      }
      const variants = [bytes.join(""), bytes.join("\\s+")];
      if (rawHex.length === 16) {
        variants.push(`${bytes.slice(0, 4).join("")}\\s+${bytes.slice(4, 8).join("")}`);
      }
      const leRe = new RegExp(`(?:^|[^0-9a-f])(?:${variants.join("|")})(?:[^0-9a-f]|$)`, "i");
      if (leRe.test(lower)) return true;
    }
    // `objdump -s` / `hexdump` row sub-offset matching: a row at base `0x3170` containing 16 bytes
    // directly evidences addresses `[0x3170, 0x317f]` (e.g. `0x3174`, `0x3178`, `0x317c`).
    if (rawHex.length >= 3 && rawHex.length <= 16) {
      const ranges = getEvidenceHexDumpRanges(evidence);
      if (ranges.length > 0) {
        try {
          const addr = BigInt(`0x${rawHex}`);
          for (const [start, end] of ranges) {
            if (addr >= start && addr <= end) return true;
          }
        } catch {
          // Ignore unparseable hex literals.
        }
      }
    }
    return false;
  }
  // Decimal & scientific-notation canonicalization + half-ULP decimal rounding matching.
  // Checked before bare `raw.includes(lit)` so truncated prefixes like `0.99` cannot falsely
  // match `0.9972759` by substring.
  const isDecimal = /^\d+\.(\d+)$/.exec(lit);
  const isSci = /^\d+(?:\.(\d+))?e([+-]?\d+)$/i.exec(lit);
  if (isDecimal || isSci) {
    const claimVal = Number(lit);
    if (!Number.isFinite(claimVal)) return false;

    const evNumbers = getEvidenceNumbers(evidence);
    const exactTol = 1e-12 * Math.max(1, Math.abs(claimVal));
    let halfUlpTol = 0;
    if (isDecimal && isDecimal[1]!.length >= 2) {
      halfUlpTol = 0.5 * Math.pow(10, -isDecimal[1]!.length) * (1 + 1e-9);
    } else if (isSci && isSci[1] !== undefined && isSci[1].length >= 2) {
      const exp = Number(isSci[2]);
      halfUlpTol = 0.5 * Math.pow(10, -isSci[1].length + exp) * (1 + 1e-9);
    }
    const tol = Math.max(exactTol, halfUlpTol);
    for (const evVal of evNumbers) {
      if (Math.abs(claimVal - evVal) <= tol) return true;
    }
    return false;
  }
  // Workspace paths: boundary-checked exact / `:line`-stripped / trailing-slash directory
  // matching, plus scoped per-tool-output / per-PTC-dispatch CWD-relative composition
  // (never across prose or cards).
  if (lit.startsWith("/")) {
    if (pathLiteralAppearsInText(lit, raw)) return true;
    const stripped = lit.replace(/:\d+(?:[:-]\d+)*$/, "");
    if (stripped !== lit && stripped.length > 0 && pathLiteralAppearsInText(stripped, raw)) {
      return true;
    }
    const candidatePath = stripped.length > 0 ? stripped : lit;
    const dirStripped = candidatePath.replace(/\/+$/, "");
    if (
      dirStripped !== candidatePath &&
      dirStripped.length > 1 &&
      pathLiteralAppearsInText(dirStripped, raw)
    ) {
      return true;
    }
    if (evidence.cwdUnits && evidence.cwdUnits.length > 0) {
      for (const unit of evidence.cwdUnits) {
        if (relativePathAppearsInUnit(candidatePath, unit)) return true;
      }
    }
    return false;
  }
  if (raw.includes(lit)) return true;
  return false;
}

export function lintWorkingFactsProvenance(
  facts: readonly WorkingFactRecord[],
  cardsBySeq: ReadonlyMap<number, StepCard> | ((seq: number) => StepCard | undefined),
  inheritedIds: ReadonlySet<string> = new Set(),
  allSpanCards?: readonly StepCard[],
  extraEvidenceTexts?: readonly string[],
  extraCwdUnits?: readonly ScopedCwdEvidenceUnit[],
): WorkingFactProvenanceLintResult {
  const lookupCard = (seq: number): StepCard | undefined => {
    if (typeof cardsBySeq === "function") return cardsBySeq(seq);
    const direct = cardsBySeq.get(seq);
    if (direct) return direct;
    for (const card of cardsBySeq.values()) {
      if (seq >= card.seqRange.start && seq <= card.seqRange.end) return card;
    }
    return undefined;
  };

  const kept: WorkingFactRecord[] = [];
  const dropped: WorkingFactLintDrop[] = [];
  const cardTextCache = new Map<string, EvidenceTextBlock>();
  const getCardEvidence = (card: StepCard): EvidenceTextBlock => {
    let cached = cardTextCache.get(card.cardId);
    if (!cached) {
      const raw = stepCardFullTextForProvenance(card);
      cached = { raw, lower: raw.toLowerCase(), cwdUnits: buildCardCwdUnits(card) };
      cardTextCache.set(card.cardId, cached);
    }
    return cached;
  };
  let spanCombinedCache: EvidenceTextBlock | undefined;
  const getSpanCombined = (): EvidenceTextBlock | undefined => {
    if (!allSpanCards || allSpanCards.length === 0) return undefined;
    if (!spanCombinedCache) {
      const cardBlocks = allSpanCards.map((c) => getCardEvidence(c));
      const raw = cardBlocks.map((b) => b.raw).join("\n");
      const cwdUnits = cardBlocks.flatMap((b) => b.cwdUnits ?? []);
      spanCombinedCache = { raw, lower: raw.toLowerCase(), cwdUnits };
    }
    return spanCombinedCache;
  };
  let extraCombinedCache: EvidenceTextBlock | undefined;
  const getExtraCombined = (): EvidenceTextBlock | undefined => {
    const hasTexts = Boolean(extraEvidenceTexts && extraEvidenceTexts.length > 0);
    const hasUnits = Boolean(extraCwdUnits && extraCwdUnits.length > 0);
    if (!hasTexts && !hasUnits) return undefined;
    if (!extraCombinedCache) {
      const raw = hasTexts
        ? stripAnsi(
            extraEvidenceTexts!
              .filter((t) => typeof t === "string" && t.length > 0)
              .join("\n"),
          )
        : "";
      if (raw.length === 0 && !hasUnits) return undefined;
      extraCombinedCache = {
        raw,
        lower: raw.toLowerCase(),
        ...(hasUnits ? { cwdUnits: extraCwdUnits! } : {}),
      };
    }
    return extraCombinedCache;
  };

  for (const fact of facts) {
    if (inheritedIds.has(fact.id)) {
      kept.push(fact);
      continue;
    }
    const card = lookupCard(fact.sourceSeq);
    if (!card) {
      kept.push(fact);
      continue;
    }
    const cached = getCardEvidence(card);
    const payload = fact.location ? `${fact.claim} ${fact.location}` : fact.claim;
    const extracted = extractTechnicalLiterals(payload);
    let missingLiterals = extracted.filter(
      (lit) => !literalAppearsInEvidence(lit, cached),
    );
    // Allow legitimate multi-card consolidated Working Facts when every literal is evidenced
    // somewhere in the compacted span.
    if (missingLiterals.length > 0 && allSpanCards && allSpanCards.length > 0) {
      const spanText = getSpanCombined();
      if (spanText) {
        missingLiterals = missingLiterals.filter(
          (lit) => !literalAppearsInEvidence(lit, spanText),
        );
      }
    }
    // Also allow literals verified in supplied extra evidence (e.g. `priorCheckpointText`
    // and retained `liveSurfacePrefix` messages/tool calls/outputs).
    if (
      missingLiterals.length > 0 &&
      ((extraEvidenceTexts && extraEvidenceTexts.length > 0) ||
        (extraCwdUnits && extraCwdUnits.length > 0))
    ) {
      const extraText = getExtraCombined();
      if (extraText) {
        missingLiterals = missingLiterals.filter(
          (lit) => !literalAppearsInEvidence(lit, extraText),
        );
      }
    }
    if (missingLiterals.length > 0) {
      dropped.push({
        id: fact.id,
        subject: fact.subject,
        sourceSeq: fact.sourceSeq,
        reason: "missing_source_literals",
        missingLiterals,
      });
    } else {
      kept.push(fact);
    }
  }

  return { kept, dropped };
}

