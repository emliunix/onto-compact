/**
 * Track 3 Working Facts & Experience Pointers: salience ranking, formatting,
 * graceful value->pointer demotion, lifecycle merge, and deterministic provenance lint.
 */
import { estimateTextTokens, trimAtBoundary } from "../projection/tokens.js";
import type {
  ArchivedWorkingFact,
  CompactionKnobBudgetProfile,
  EpisodeRecord,
  EpisodeStatus,
  ReDerivationTier,
  StepCard,
  WorkingFactCandidatePair,
  WorkingFactEpistemicStatus,
  WorkingFactRecord,
  WorkingFactRevisionDecision,
} from "../types.js";
import { collapseOneLine, normalizedRuleTokens, sanitizeInline } from "./episodes.js";

/** Bounded number of archived Working Facts kept out-of-band in the slim manifest. */
export const MAX_ARCHIVED_WORKING_FACTS = 40;
/** Default Track 3 Working Facts budget share of `maxCheckpointTokens` (design/17). */
export const DEFAULT_MAX_WORKING_FACTS_RATIO = 0.30;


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

/** Clamped budget ratios for `CompactionKnobs.budgetProfile` (design/19). */
export const WORKING_FACTS_BUDGET_PROFILE_RATIOS: Readonly<
  Record<CompactionKnobBudgetProfile, number>
> = {
  "fact-heavy": 0.4,
  balanced: 0.3,
  "rule-heavy": 0.22,
};

/** Hard upper ceiling for steered Working-Fact budgets (design/19). */
export const MAX_STEERED_WORKING_FACTS_TOKENS = 2_400;

/**
 * Default Track 3 Working Facts budget: `min(1800, floor(maxCheckpointTokens * 0.30))`.
 * When `budgetProfile` is supplied by clamped `T2-Steer` knobs (design/19), maps strictly
 * within `[0.22, 0.40]` of `maxCheckpointTokens`, hard-capped at `2400`.
 */
export function resolveMaxWorkingFactsTokens(
  maxCheckpointTokens: number,
  configured?: number,
  budgetProfile?: CompactionKnobBudgetProfile,
): number {
  const cap = Number.isFinite(maxCheckpointTokens) ? maxCheckpointTokens : 6_000;
  if (budgetProfile !== undefined && budgetProfile in WORKING_FACTS_BUDGET_PROFILE_RATIOS) {
    const ratio = WORKING_FACTS_BUDGET_PROFILE_RATIOS[budgetProfile];
    return Math.min(MAX_STEERED_WORKING_FACTS_TOKENS, Math.round(cap * ratio));
  }
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  return Math.min(1_800, Math.floor(cap * DEFAULT_MAX_WORKING_FACTS_RATIO));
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
  const verifyPart = fact.verifyHandle
    ? ` (verify: ${sanitizeInline(fact.verifyHandle)})`
    : "";
  return `- ${fact.id} ${tag} ${subject} — ${claim}${locPart}${verifyPart}`;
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
const DECODED_CONSTANT_RE = /\b0x[0-9a-f]{3,}\b|\b\d+\.\d{2,}\b/i;
const MIN_POINTER_DEMOTION_TOKEN_SAVINGS = 6;

/**
 * Cost-aware pointer-demotion gate (design/18):
 * A `value` Working Fact may demote to `pointer` at `yieldRank 25` ONLY when:
 *   1. `fact.kind === "value"` and `fact.reDerivationTier !== "high"`,
 *   2. `fact.location` is non-empty, is NOT a bare `seq N` pointer, is NOT a binary/raw-blob
 *      file extension, and is NOT an extensionless binary path (e.g. `/app/orig`) whose claim
 *      carries decoded hex/float constants, AND
 *   3. `workingFactLineTokens(fact) - workingFactLineTokens(demoteWorkingFactToPointer(fact)) >= 6`.
 */
export function isCheapPointerDemotable(fact: WorkingFactRecord): boolean {
  if (fact.kind !== "value") return false;
  if (fact.reDerivationTier === "high") return false;
  const loc = fact.location?.trim() ?? "";
  if (loc.length === 0) return false;
  if (/^seq\s+\d+/i.test(loc)) return false;

  const withoutScheme = loc.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const pathOnly = (withoutScheme.split(/[:?#\s]/)[0] ?? "").trim();
  if (pathOnly.length === 0) return false;
  if (BINARY_OR_BLOB_EXT_RE.test(pathOnly)) return false;

  const slashIdx = pathOnly.lastIndexOf("/");
  const base = slashIdx >= 0 ? pathOnly.slice(slashIdx + 1) : pathOnly;
  const isExtensionlessPath = pathOnly.includes("/") && base.length > 0 && !base.includes(".");
  if (isExtensionlessPath && DECODED_CONSTANT_RE.test(fact.claim)) {
    return false;
  }

  const savedTokens =
    workingFactLineTokens(fact) - workingFactLineTokens(demoteWorkingFactToPointer(fact));
  return savedTokens >= MIN_POINTER_DEMOTION_TOKEN_SAVINGS;
}

export interface MergeWorkingFactsResult {
  active: WorkingFactRecord[];
  archived: ArchivedWorkingFact[];
  stats: {
    retired: number;
    superseded: number;
    rematerialized: number;
  };
}

function toArchivedWorkingFact(
  fact: WorkingFactRecord,
  state: "superseded" | "retired",
  archivedAtTurn: number,
  supersededBy?: string,
  reason?: string,
): ArchivedWorkingFact {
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
  };
}

/**
 * Graph-governed Track 3 Working Facts lifecycle merge (design/17):
 *   1. Monotonic non-colliding `FACT-NN` ID allocation across active + archived facts.
 *   2. Zero-LLM reopen re-materialization: retired facts whose consumer/producer reopened
 *      re-enter `active` as `kind: "pointer"` (`location ?? "seq <sourceSeq>"`).
 *   3. Subject-keyed dedup & supersession: identical updates refresh `lastConfirmedTurn`;
 *      changed claims on the same canonical `subject` supersede the older fact into `archived`.
 *   4. Producer/consumer decoupling: closing `producedByEpisode` keeps the fact active while
 *      any episode in `activeForEpisodes` is open or any open episode references `subject`.
 *   5. Auto-retirement: when all tracked episodes close and no open episode references `subject`,
 *      move to `archived` with `state: "retired"`.
 */
export function mergeWorkingFacts(
  priorActive: readonly WorkingFactRecord[],
  priorArchived: readonly ArchivedWorkingFact[],
  incoming: readonly WorkingFactRecord[],
  episodes: readonly EpisodeRecord[],
  currentTurn: number,
): MergeWorkingFactsResult {
  const stats = { retired: 0, superseded: 0, rematerialized: 0 };
  const usedIds = new Set<string>();
  let maxFactNum = 0;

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
  const archived: ArchivedWorkingFact[] = [];
  for (const a of priorArchived) {
    registerId(a.id);
    archived.push({
      ...a,
      ...(a.activeForEpisodes ? { activeForEpisodes: [...a.activeForEpisodes] } : {}),
    });
  }

  const episodeStatusMap = new Map<string, EpisodeStatus>(
    episodes.map((ep) => [ep.id, ep.status]),
  );
  const openEpisodes = episodes.filter((ep) => ep.status === "open");

  // Step 1: Zero-LLM reopen re-materialization from retired archive.
  const remainingArchived: ArchivedWorkingFact[] = [];
  for (const arch of archived) {
    const consumerOpen = (arch.activeForEpisodes ?? []).some(
      (id) => episodeStatusMap.get(id) === "open",
    );
    const producerOpen =
      arch.producedByEpisode !== undefined &&
      episodeStatusMap.get(arch.producedByEpisode) === "open";
    if (
      arch.state === "retired" &&
      arch.reason !== "steered_retire" &&
      (consumerOpen || producerOpen)
    ) {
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
        });
        stats.rematerialized++;
        continue;
      }
    }
    remainingArchived.push(arch);
  }
  archived.length = 0;
  archived.push(...remainingArchived);

  // Step 2: Merge / supersede incoming facts by explicit `supersedesId` or canonical subject.
  for (const rawInc of incoming) {
    const subject = sanitizeFactSubject(rawInc.subject);
    const claim = collapseOneLine(rawInc.claim);
    if (!subject || !claim) continue;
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
      archived.unshift(toArchivedWorkingFact(prev, "superseded", currentTurn, assignedId));
      stats.superseded++;

      let extraConsumers: readonly string[] | undefined;
      if (matchIdx >= 0 && matchIdx !== explicitIdx) {
        const dupSubject = active[matchIdx]!;
        archived.unshift(toArchivedWorkingFact(dupSubject, "superseded", currentTurn, assignedId));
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
      const sameClaim =
        collapseOneLine(prev.claim).toLowerCase() === claim.toLowerCase();
      const sameKind = prev.kind === rawInc.kind;
      const sameStatus = prev.epistemicStatus === rawInc.epistemicStatus;
      const prevLoc = prev.location ? sanitizePointerLocation(prev.location).toLowerCase() : "";
      const incLoc = location ? location.toLowerCase() : "";
      const sameLocation = !incLoc || incLoc === prevLoc;
      const nextConfirmedSeq = Math.max(
        prev.lastConfirmedSeq ?? prev.sourceSeq,
        incomingConfirmedSeq,
      );

      if (sameClaim && sameKind && sameStatus && sameLocation) {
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

      // Subject-keyed supersession: allocate a fresh monotonic ID and archive the older record.
      const newId = allocateFactId();
      archived.unshift(toArchivedWorkingFact(prev, "superseded", currentTurn, newId));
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
        ...(rawInc.reDerivationTier ? { reDerivationTier: rawInc.reDerivationTier } : {}),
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

  // Step 3: Producer/consumer decoupling & auto-retirement on consumer closure.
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
      archived.unshift(toArchivedWorkingFact(fact, "retired", currentTurn));
      stats.retired++;
    } else {
      survivingActive.push(fact);
    }
  }

  return {
    active: survivingActive,
    archived: archived.slice(0, MAX_ARCHIVED_WORKING_FACTS),
    stats,
  };
}

/**
 * Retire Working Facts explicitly requested by clamped `T2-Steer` `retireFactIds` (design/19).
 * Moves matched active facts into `archived` with `state: "retired"` and `reason: "steered_retire"`.
 */
export function applySteeredWorkingFactRetirements(
  active: readonly WorkingFactRecord[],
  archived: readonly ArchivedWorkingFact[],
  retireFactIds: readonly string[],
  currentTurn: number,
): {
  active: WorkingFactRecord[];
  archived: ArchivedWorkingFact[];
  retiredCount: number;
} {
  if (retireFactIds.length === 0 || active.length === 0) {
    return {
      active: active.map((f) => ({ ...f })),
      archived: archived.map((a) => ({ ...a })),
      retiredCount: 0,
    };
  }
  const retireSet = new Set(retireFactIds);
  const nextActive: WorkingFactRecord[] = [];
  const nextArchived: ArchivedWorkingFact[] = archived.map((a) => ({ ...a }));
  let retiredCount = 0;
  for (const fact of active) {
    if (retireSet.has(fact.id)) {
      nextArchived.unshift(
        toArchivedWorkingFact(fact, "retired", currentTurn, undefined, "steered_retire"),
      );
      retiredCount++;
    } else {
      nextActive.push({ ...fact });
    }
  }
  return {
    active: nextActive,
    archived: nextArchived.slice(0, MAX_ARCHIVED_WORKING_FACTS),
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

function setJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const item of small) {
    if (large.has(item)) inter++;
  }
  if (inter === 0) return 0;
  return inter / (a.size + b.size - inter);
}

function extractFactBlockingFeatures(fact: WorkingFactRecord): {
  distinctive: Set<string>;
  contentTokens: Set<string>;
} {
  const distinctive = new Set<string>();
  const contentTokens = new Set<string>();
  const text = `${fact.subject} ${fact.claim}${fact.location ? ` ${fact.location}` : ""}`;

  // 1. Normalized hex addresses.
  for (const m of text.matchAll(/\b0x[0-9a-f]{3,}\b/gi)) {
    const norm = m[0].toLowerCase().replace(/^0x0+(?=[0-9a-f])/, "0x");
    distinctive.add(`hex:${norm}`);
    contentTokens.add(norm);
  }

  // 2. Workspace paths & basenames.
  for (const m of text.matchAll(/\/(?:[\w.+-]+\/)+[\w.+-]+/g)) {
    const cleaned = m[0].replace(/[.,;:]+$/, "").toLowerCase();
    if (cleaned.length >= 4) {
      distinctive.add(`path:${cleaned}`);
      const base = cleaned.slice(cleaned.lastIndexOf("/") + 1);
      if (base.length >= 3) {
        distinctive.add(`base:${base}`);
      }
    }
  }

  // 3. Identifiers / symbols (snake_case, camelCase, colon-scoped handles).
  for (const m of text.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gi)) {
    distinctive.add(`sym:${m[0].toLowerCase()}`);
  }
  for (const m of text.matchAll(/\b[a-z]+[A-Z][a-zA-Z0-9]*\b/g)) {
    distinctive.add(`sym:${m[0].toLowerCase()}`);
  }
  const colonIdx = fact.subject.indexOf(":");
  if (colonIdx >= 0) {
    const rhs = fact.subject
      .slice(colonIdx + 1)
      .trim()
      .toLowerCase()
      .replace(/^\.+/, "");
    if (rhs.length >= 3) {
      distinctive.add(`sym:${rhs}`);
    }
  }

  // 4. Content tokens (len >= 4), splitting snake_case and camelCase identifiers so drifted
  //    phrasing (`sphere_center` vs `sphere center`) shares tokens cleanly.
  const addContentToken = (raw: string) => {
    const low = raw.toLowerCase();
    if (low.length < 4 || WF_BLOCKER_STOPWORDS.has(low)) return;
    if (/^\d+$/.test(low)) return;
    contentTokens.add(low);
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

  return { distinctive, contentTokens };
}

/**
 * Inverted-index candidate blocker for Track 3 belief revision (design/18).
 * Builds posting lists over normalized hex addresses, workspace paths/basenames,
 * identifiers/symbols, and content tokens (len >= 4), returning up to `maxPairs`
 * `(olderId, newerId)` pairs ordered by `sourceSeq` ascending (tie-break by `id`).
 */
export function findWorkingFactCandidatePairs(
  facts: readonly WorkingFactRecord[],
  newlyAuthoredIds?: ReadonlySet<string>,
  maxPairs = 24,
): WorkingFactCandidatePair[] {
  if (facts.length < 2 || maxPairs <= 0) return [];

  const features = facts.map((f) => extractFactBlockingFeatures(f));
  const postings = new Map<string, number[]>();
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
    for (const d of feat.distinctive) addPosting(`d:${d}`, i);
    for (const t of feat.contentTokens) addPosting(`t:${t}`, i);
  }

  const candidateIndices = new Map<string, [number, number]>();
  const genericTokenCap =
    facts.length >= 20 ? Math.ceil(facts.length * 0.5) : facts.length;

  for (const [key, list] of postings) {
    if (list.length < 2) continue;
    if (key.startsWith("t:") && list.length > genericTokenCap) continue;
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

    const sharedFeatures: string[] = [];
    const [smallD, largeD] =
      featA.distinctive.size <= featB.distinctive.size
        ? [featA.distinctive, featB.distinctive]
        : [featB.distinctive, featA.distinctive];
    for (const d of smallD) {
      if (largeD.has(d)) sharedFeatures.push(d);
    }
    sharedFeatures.sort();

    const tokenJaccard = setJaccard(featA.contentTokens, featB.contentTokens);
    const qualified =
      (sharedFeatures.length >= 1 && tokenJaccard >= 0.15) || tokenJaccard >= 0.35;
    if (!qualified) continue;

    const involvesNew =
      hasNewFilter && (newlyAuthoredIds!.has(older.id) || newlyAuthoredIds!.has(newer.id))
        ? 1
        : 0;
    const score = tokenJaccard + Math.min(sharedFeatures.length, 4) * 0.25 + involvesNew;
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
      b.involvesNew - a.involvesNew ||
      b.sortScore - a.sortScore ||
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
  let archivedCount = 0;

  for (const decision of decisions) {
    if (decision.action === "independent") continue;
    if (
      !Number.isFinite(decision.confidence) ||
      decision.confidence < BELIEF_REVISION_CONFIDENCE_FLOOR
    ) {
      continue;
    }
    if (decision.olderId === decision.newerId) continue;
    const older = activeMap.get(decision.olderId);
    const newer = activeMap.get(decision.newerId);
    if (!older || !newer) continue;

    let survivor: WorkingFactRecord;
    let loser: WorkingFactRecord;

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
      activeMap.set(survivor.id, {
        ...survivor,
        lastConfirmedTurn: Math.max(survivor.lastConfirmedTurn, currentTurn),
        lastConfirmedSeq: mergedSeq,
      });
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

    activeMap.delete(loser.id);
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
  return parts.join("\n");
}

interface EvidenceTextBlock {
  raw: string;
  lower: string;
  numbers?: number[];
  hexDumpRanges?: ReadonlyArray<readonly [bigint, bigint]>;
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
  if (raw.includes(lit)) return true;
  // Workspace path `:line` / `:start-end` suffix stripping (`/app/image.c:1-42` -> `/app/image.c`).
  if (lit.startsWith("/")) {
    const stripped = lit.replace(/:\d+(?:[:-]\d+)*$/, "");
    if (stripped !== lit && stripped.length > 0 && raw.includes(stripped)) {
      return true;
    }
  }
  return false;
}

export function lintWorkingFactsProvenance(
  facts: readonly WorkingFactRecord[],
  cardsBySeq: ReadonlyMap<number, StepCard> | ((seq: number) => StepCard | undefined),
  inheritedIds: ReadonlySet<string> = new Set(),
  allSpanCards?: readonly StepCard[],
  extraEvidenceTexts?: readonly string[],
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
  let spanCombinedCache: EvidenceTextBlock | undefined;
  const getSpanCombined = (): EvidenceTextBlock | undefined => {
    if (!allSpanCards || allSpanCards.length === 0) return undefined;
    if (!spanCombinedCache) {
      const raw = allSpanCards.map((c) => stepCardFullTextForProvenance(c)).join("\n");
      spanCombinedCache = { raw, lower: raw.toLowerCase() };
    }
    return spanCombinedCache;
  };
  let extraCombinedCache: EvidenceTextBlock | undefined;
  const getExtraCombined = (): EvidenceTextBlock | undefined => {
    if (!extraEvidenceTexts || extraEvidenceTexts.length === 0) return undefined;
    if (!extraCombinedCache) {
      const raw = extraEvidenceTexts
        .filter((t) => typeof t === "string" && t.length > 0)
        .join("\n");
      if (raw.length === 0) return undefined;
      extraCombinedCache = { raw, lower: raw.toLowerCase() };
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
    let cached = cardTextCache.get(card.cardId);
    if (!cached) {
      const raw = stepCardFullTextForProvenance(card);
      cached = { raw, lower: raw.toLowerCase() };
      cardTextCache.set(card.cardId, cached);
    }
    const payload = fact.location ? `${fact.claim} ${fact.location}` : fact.claim;
    const extracted = extractTechnicalLiterals(payload);
    let missingLiterals = extracted.filter(
      (lit) => !literalAppearsInEvidence(lit, cached!),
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
    // Also allow literals verified in supplied extra evidence (e.g. `priorCheckpointText`).
    if (missingLiterals.length > 0 && extraEvidenceTexts && extraEvidenceTexts.length > 0) {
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

