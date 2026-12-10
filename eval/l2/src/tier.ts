/**
 * Tier law — the harness enforcement surface for `docs/eval-tiers.md`.
 *
 * Design/02 amendment (2026-12-04): "the tier discipline moves from document
 * convention into the harness itself ... a rule that exists only in a document is a
 * rule that gets forgotten under dispatch pressure; a rule encoded in the tool
 * cannot be."
 *
 * Three laws live here:
 *  1. `smoke` is the default profile. A full matrix is never the reflex.
 *  2. Corpus profile tags are validated: every case carries at least one known
 *     profile, and `smoke` is a subset of `full` (a case the iteration tier probes
 *     must also be probed by the certification tier, or the tiers measure
 *     different populations and T1 stops being a predictor of T2).
 *  3. A full-matrix burn must state why. Deliberate burns stay one flag away;
 *     accidental ones are impossible.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type {
  EvalProfile,
  L2Case,
  L2Corpus,
  TierJustificationKind,
  TierLaw,
} from "./types.js";

/** Version of this encoding; bumped when the law changes shape. */
export const TIER_LAW_VERSION = "tier-law/2026-12-04";

/** The iteration-loop default. Full matrices require explicit invocation. */
export const DEFAULT_PROFILE: EvalProfile = "smoke";

export const VALID_PROFILES: readonly EvalProfile[] = ["smoke", "full"] as const;

/** Minimum length of a `--why-full` reason; shorter text is not a reason. */
export const MIN_WHY_FULL_CHARS = 10;

/**
 * Registry of frozen evidence drivers whose recorded invocation predates the tier
 * law. Re-running one verbatim is a governance act, not an accident, so it is
 * allowed — but only by naming the driver, and the exemption is written into the
 * artifact. Adding an entry is a reviewed change to this file.
 */
export const LEGACY_FULL_REGISTRY_REL = "eval/l2/legacy-full-invocations.json";

export interface LegacyFullEntry {
  /** Repo-relative path of the frozen driver script. */
  driver: string;
  /** What the driver's evidence established, for a reader of the artifact. */
  purpose: string;
}

export function tierForProfile(profile: EvalProfile): "T1" | "T2" {
  return profile === "full" ? "T2" : "T1";
}

export interface ResolvedProfile {
  profile: EvalProfile;
  /** False when the harness default supplied the profile. */
  explicit: boolean;
}

/**
 * Resolve `--profile`. Absent means smoke — the whole point of the amendment is
 * that an unqualified invocation is the cheap tier.
 */
export function resolveProfileArg(raw: string | undefined): ResolvedProfile {
  if (raw === undefined) {
    return { profile: DEFAULT_PROFILE, explicit: false };
  }
  if (!(VALID_PROFILES as readonly string[]).includes(raw)) {
    throw new Error(
      `Invalid --profile "${raw}". Expected ${VALID_PROFILES.join(" or ")}. ` +
        `Omit the flag for the default (${DEFAULT_PROFILE}).`,
    );
  }
  return { profile: raw as EvalProfile, explicit: true };
}

/**
 * Validate the corpus tags the profiles select. Throws on any violation so a
 * malformed or drifted corpus cannot silently shrink a tier.
 */
export function validateCorpusProfileTags(corpus: L2Corpus): void {
  const unknownTags = new Map<string, string[]>();
  const untagged: string[] = [];
  const smokeNotInFull: string[] = [];

  for (const c of corpus.cases) {
    if (!Array.isArray(c.profiles) || c.profiles.length === 0) {
      untagged.push(c.id);
      continue;
    }
    for (const p of c.profiles) {
      if (!(VALID_PROFILES as readonly string[]).includes(p)) {
        const bucket = unknownTags.get(p) ?? [];
        bucket.push(c.id);
        unknownTags.set(p, bucket);
      }
    }
    if (c.profiles.includes("smoke") && !c.profiles.includes("full")) {
      smokeNotInFull.push(c.id);
    }
  }

  const problems: string[] = [];
  if (untagged.length > 0) {
    problems.push(`cases with no profile tag: ${untagged.join(", ")}`);
  }
  for (const [tag, ids] of [...unknownTags.entries()].sort()) {
    problems.push(
      `unknown profile tag "${tag}" on: ${ids.join(", ")} (expected ${VALID_PROFILES.join("/")})`,
    );
  }
  if (smokeNotInFull.length > 0) {
    problems.push(
      `smoke-tagged cases missing from full: ${smokeNotInFull.join(", ")} ` +
        `(smoke must be a subset of full, or T1 probes a population T2 never measures)`,
    );
  }
  if (problems.length > 0) {
    throw new Error(
      `Corpus profile tags violate the tier law [${corpus.corpusVersion ?? "unversioned"}]: ${problems.join("; ")}`,
    );
  }
}

/**
 * Which profiles contain a case ID, for actionable `--cases` errors.
 */
export function profilesContaining(
  corpus: L2Corpus,
  caseId: string,
): EvalProfile[] {
  const found = corpus.cases.find((c) => c.id === caseId);
  return found ? [...found.profiles] : [];
}

export function selectCasesForProfile(
  corpus: L2Corpus,
  profile: EvalProfile,
): L2Case[] {
  return corpus.cases.filter((c) => c.profiles.includes(profile));
}

export interface CaseSelection {
  /** Every case the profile selects. */
  profileCases: L2Case[];
  /** The cases that will execute (profile selection narrowed by `--cases`). */
  selectedCases: L2Case[];
}

/**
 * Single source of truth for "which cases does this invocation execute".
 *
 * Both the CLI (to authorize the burn before any spend) and the runner (to execute
 * it) resolve through here, so the authorization decision can never disagree with
 * what actually runs.
 */
export function resolveCaseSelection(
  corpus: L2Corpus,
  profile: EvalProfile,
  caseFilter?: readonly string[],
): CaseSelection {
  validateCorpusProfileTags(corpus);
  const profileCases = selectCasesForProfile(corpus, profile);
  if (profileCases.length === 0) {
    throw new Error(
      `No cases selected for profile "${profile}" in corpus ${corpus.corpusVersion ?? "unversioned"}.`,
    );
  }
  if (caseFilter === undefined || caseFilter.length === 0) {
    return { profileCases, selectedCases: profileCases };
  }
  return {
    profileCases,
    selectedCases: assertCasesInProfile(corpus, profile, profileCases, caseFilter),
  };
}

export function loadLegacyFullRegistry(
  repoRoot: string,
): LegacyFullEntry[] {
  const registryPath = path.resolve(repoRoot, LEGACY_FULL_REGISTRY_REL);
  if (!existsSync(registryPath)) return [];
  const parsed = JSON.parse(readFileSync(registryPath, "utf8")) as {
    entries?: LegacyFullEntry[];
  };
  return Array.isArray(parsed.entries) ? parsed.entries : [];
}

export interface FullJustificationInput {
  profile: EvalProfile;
  /** Cases the profile selects out of the corpus. */
  profileCaseCount: number;
  /** Cases that will actually execute after `--cases` narrowing. */
  executedCaseCount: number;
  /** `--why-full <reason>` */
  whyFull?: string;
  /** `--legacy-full-invocation <driver-path>` */
  legacyInvocation?: string;
  repoRoot: string;
}

export interface FullJustification {
  kind: TierJustificationKind;
  justification?: string;
  /** True when the whole profile selection executes (the burn the law taxes). */
  fullMatrix: boolean;
}

/**
 * Decide whether a full-profile run is authorized, and under what justification.
 *
 * The test is spend, not syntax: a run is a full matrix when it executes every case
 * the profile selects. Listing all 83 IDs in `--cases` therefore does not dodge the
 * law, while a genuine surgical rerun is exempt — the law taxes unplanned matrix
 * burns, not triage.
 */
export function resolveFullJustification(
  input: FullJustificationInput,
): FullJustification {
  const fullMatrix =
    input.profile === "full" &&
    input.executedCaseCount >= input.profileCaseCount;

  if (input.profile !== "full") {
    return { kind: "default-smoke", fullMatrix: false };
  }
  if (!fullMatrix) {
    return { kind: "targeted-subset", fullMatrix: false };
  }

  if (input.legacyInvocation !== undefined) {
    const registry = loadLegacyFullRegistry(input.repoRoot);
    const normalized = input.legacyInvocation.replace(/^\.\//, "");
    const entry = registry.find((e) => e.driver === normalized);
    if (!entry) {
      const known = registry.map((e) => e.driver).join(", ") || "(registry empty)";
      throw new Error(
        `--legacy-full-invocation "${input.legacyInvocation}" is not a registered frozen driver. ` +
          `Registered: ${known}. A new full-matrix run states its reason with --why-full instead.`,
      );
    }
    if (!existsSync(path.resolve(input.repoRoot, entry.driver))) {
      throw new Error(
        `--legacy-full-invocation "${entry.driver}" is registered but the driver file is missing; ` +
          `the exemption cannot be honored against an absent driver.`,
      );
    }
    return {
      kind: "legacy-exempt",
      justification: `${entry.driver} — ${entry.purpose}`,
      fullMatrix,
    };
  }

  const why = input.whyFull?.trim();
  if (why === undefined || why.length === 0) {
    throw new Error(
      `A full-matrix run (--profile full executing all ${input.profileCaseCount} profile cases) requires --why-full "<reason>" (>= ${MIN_WHY_FULL_CHARS} chars). ` +
        `T2 certification is hours of real spend; the reason is recorded on the artifact so the burn is visible in evidence. ` +
        `Use the default smoke profile for iteration, narrow with --cases for a targeted rerun, or name a registered frozen driver with --legacy-full-invocation.`,
    );
  }
  if (why.length < MIN_WHY_FULL_CHARS) {
    throw new Error(
      `--why-full must be a real reason (>= ${MIN_WHY_FULL_CHARS} chars), got "${why}".`,
    );
  }
  return { kind: "why-full", justification: why, fullMatrix };
}

export interface BuildTierLawInput {
  profile: EvalProfile;
  profileExplicit: boolean;
  profileCaseCount: number;
  executedCaseCount: number;
  k: number;
  concurrency: number;
  caseFilter?: readonly string[];
  justification: FullJustification;
  sameDayPairingPartner?: string;
}

/** Assemble the tier-law record written onto every artifact. */
export function buildTierLaw(input: BuildTierLawInput): TierLaw {
  const partner = input.sameDayPairingPartner?.trim();
  return {
    version: TIER_LAW_VERSION,
    tier: tierForProfile(input.profile),
    profile: input.profile,
    profileExplicit: input.profileExplicit,
    profileCaseCount: input.profileCaseCount,
    executedCaseCount: input.executedCaseCount,
    k: input.k,
    concurrency: input.concurrency,
    fullMatrix: input.justification.fullMatrix,
    ...(input.caseFilter && input.caseFilter.length > 0
      ? { caseFilter: [...input.caseFilter] }
      : {}),
    justificationKind: input.justification.kind,
    ...(input.justification.justification !== undefined
      ? { justification: input.justification.justification }
      : {}),
    ...(partner !== undefined && partner.length > 0
      ? { sameDayPairingPartner: partner }
      : {}),
  };
}

/**
 * Tier law for an artifact written before the law was encoded. Used when merging
 * legacy reports so the gap is stated rather than silently filled in.
 */
export function synthesizeLegacyTierLaw(report: {
  profile: EvalProfile;
  k: number;
  concurrency?: number;
  corpusCaseCount: number;
}): TierLaw {
  return {
    version: "pre-tier-law",
    tier: tierForProfile(report.profile),
    profile: report.profile,
    profileExplicit: true,
    profileCaseCount: report.corpusCaseCount,
    executedCaseCount: report.corpusCaseCount,
    k: report.k,
    concurrency: report.concurrency ?? 0,
    fullMatrix: report.profile === "full",
    justificationKind: "legacy-report",
    justification:
      "artifact predates the encoded tier law; its authorization was not recorded",
  };
}

/**
 * Validate `--cases` against profile membership, with an actionable message that
 * names the profile that does contain the case.
 */
export function assertCasesInProfile(
  corpus: L2Corpus,
  profile: EvalProfile,
  profileCases: readonly L2Case[],
  caseFilter: readonly string[],
): L2Case[] {
  const wanted = new Set(caseFilter);
  const known = new Set(profileCases.map((c) => c.id));
  const unknown = [...wanted].filter((id) => !known.has(id));
  if (unknown.length > 0) {
    const detail = unknown
      .map((id) => {
        const holders = profilesContaining(corpus, id);
        return holders.length === 0
          ? `${id} (not in corpus ${corpus.corpusVersion ?? "unversioned"})`
          : `${id} (tagged ${holders.join("+")} only)`;
      })
      .join(", ");
    throw new Error(
      `--cases contains IDs not in profile "${profile}": ${detail}. ` +
        `Select the profile that contains them, or run the default smoke profile.`,
    );
  }
  return profileCases.filter((c) => wanted.has(c.id));
}
