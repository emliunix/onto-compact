import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertCasesInProfile,
  buildTierLaw,
  DEFAULT_PROFILE,
  MIN_WHY_FULL_CHARS,
  resolveCaseSelection,
  resolveFullJustification,
  resolveProfileArg,
  selectCasesForProfile,
  synthesizeLegacyTierLaw,
  TIER_LAW_VERSION,
  tierForProfile,
  validateCorpusProfileTags,
} from "../src/tier.js";
import type { EvalProfile, L2Case, L2Corpus } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

function mkCase(id: string, profiles: EvalProfile[]): L2Case {
  return {
    id,
    tripletId: `T-${id}`,
    family: "anchors",
    variant: "canonical",
    profiles,
    rubricIds: ["A-01"],
    sourceSeqs: [1],
    falsifies: "nothing",
    probe: `PROBE_${id}`,
    expected: { action: "execute_command" },
  };
}

function mkCorpus(cases: L2Case[]): L2Corpus {
  return {
    schemaVersion: 1,
    corpusVersion: "test",
    sessionId: "s",
    evaluatedRange: { start: 1, end: 2 },
    systemPrompt: "sys",
    retainedTailAnchor: "tail",
    cases,
  };
}

describe("Tier law: smoke is the default, full is deliberate", () => {
  it("defaults an unqualified invocation to the smoke profile", () => {
    expect(DEFAULT_PROFILE).toBe("smoke");
    expect(resolveProfileArg(undefined)).toEqual({
      profile: "smoke",
      explicit: false,
    });
  });

  it("marks an explicitly passed profile as explicit", () => {
    expect(resolveProfileArg("full")).toEqual({
      profile: "full",
      explicit: true,
    });
    expect(resolveProfileArg("smoke")).toEqual({
      profile: "smoke",
      explicit: true,
    });
  });

  it("rejects an unknown profile and points at the default", () => {
    expect(() => resolveProfileArg("everything")).toThrow(/Invalid --profile/);
    expect(() => resolveProfileArg("everything")).toThrow(/smoke/);
  });

  it("maps profiles onto the docs/eval-tiers.md tiers", () => {
    expect(tierForProfile("smoke")).toBe("T1");
    expect(tierForProfile("full")).toBe("T2");
  });
});

describe("Tier law: corpus profile tags are validated", () => {
  it("accepts a well-formed corpus", () => {
    const corpus = mkCorpus([
      mkCase("A", ["smoke", "full"]),
      mkCase("B", ["full"]),
    ]);
    expect(() => validateCorpusProfileTags(corpus)).not.toThrow();
  });

  it("rejects a smoke-tagged case that full never probes", () => {
    const corpus = mkCorpus([mkCase("A", ["smoke"])]);
    expect(() => validateCorpusProfileTags(corpus)).toThrow(
      /smoke-tagged cases missing from full/,
    );
  });

  it("rejects untagged cases and unknown tags", () => {
    expect(() =>
      validateCorpusProfileTags(mkCorpus([mkCase("A", [])])),
    ).toThrow(/no profile tag/);
    expect(() =>
      validateCorpusProfileTags(
        mkCorpus([mkCase("A", ["smoke", "full", "certify" as EvalProfile])]),
      ),
    ).toThrow(/unknown profile tag "certify"/);
  });

  it("validates the real locked corpora", () => {
    for (const version of ["v1-m16", "v2", "v3"]) {
      const corpus = JSON.parse(
        readFileSync(
          path.join(REPO_ROOT, "eval/l2/corpus", version, "ac193334-cases.json"),
          "utf8",
        ),
      ) as L2Corpus;
      expect(() => validateCorpusProfileTags(corpus)).not.toThrow();
      const smoke = selectCasesForProfile(corpus, "smoke");
      const full = selectCasesForProfile(corpus, "full");
      expect(smoke.length).toBeGreaterThan(0);
      expect(full.length).toBeGreaterThan(smoke.length);
      // Every smoke case must be reachable by the certification tier.
      const fullIds = new Set(full.map((c) => c.id));
      for (const c of smoke) expect(fullIds.has(c.id)).toBe(true);
    }
  });
});

describe("Tier law: --cases is validated against profile membership", () => {
  const corpus = mkCorpus([
    mkCase("S1", ["smoke", "full"]),
    mkCase("S2", ["smoke", "full"]),
    mkCase("F1", ["full"]),
  ]);

  it("rejects a case that exists only in the other profile, naming that profile", () => {
    const smoke = selectCasesForProfile(corpus, "smoke");
    expect(() => assertCasesInProfile(corpus, "smoke", smoke, ["F1"])).toThrow(
      /not in profile "smoke"/,
    );
    expect(() => assertCasesInProfile(corpus, "smoke", smoke, ["F1"])).toThrow(
      /tagged full only/,
    );
  });

  it("rejects a case that is not in the corpus at all", () => {
    const full = selectCasesForProfile(corpus, "full");
    expect(() => assertCasesInProfile(corpus, "full", full, ["NOPE"])).toThrow(
      /not in corpus/,
    );
  });

  it("returns the selected cases in profile order", () => {
    const full = selectCasesForProfile(corpus, "full");
    const selected = assertCasesInProfile(corpus, "full", full, ["F1", "S1"]);
    expect(selected.map((c) => c.id)).toEqual(["S1", "F1"]);
  });
});

describe("Tier law: a full-matrix burn must state why", () => {
  const base = {
    profile: "full" as EvalProfile,
    profileCaseCount: 83,
    repoRoot: REPO_ROOT,
  };

  it("refuses an unjustified full matrix and says how to proceed", () => {
    expect(() =>
      resolveFullJustification({ ...base, executedCaseCount: 83 }),
    ).toThrow(/requires --why-full/);
    expect(() =>
      resolveFullJustification({ ...base, executedCaseCount: 83 }),
    ).toThrow(/legacy-full-invocation/);
  });

  it("accepts a real reason and records it", () => {
    const out = resolveFullJustification({
      ...base,
      executedCaseCount: 83,
      whyFull: "T2 certification before the v1 promotion claim",
    });
    expect(out).toEqual({
      kind: "why-full",
      justification: "T2 certification before the v1 promotion claim",
      fullMatrix: true,
    });
  });

  it("rejects a reason too short to be a reason", () => {
    expect(() =>
      resolveFullJustification({
        ...base,
        executedCaseCount: 83,
        whyFull: "x".repeat(MIN_WHY_FULL_CHARS - 1),
      }),
    ).toThrow(/must be a real reason/);
  });

  it("exempts a genuine targeted rerun", () => {
    expect(resolveFullJustification({ ...base, executedCaseCount: 4 })).toEqual({
      kind: "targeted-subset",
      fullMatrix: false,
    });
  });

  it("does not let --cases dodge the law when it covers the whole profile", () => {
    expect(() =>
      resolveFullJustification({ ...base, executedCaseCount: 83 }),
    ).toThrow(/requires --why-full/);
  });

  it("never taxes the smoke profile", () => {
    expect(
      resolveFullJustification({
        profile: "smoke",
        profileCaseCount: 31,
        executedCaseCount: 31,
        repoRoot: REPO_ROOT,
      }),
    ).toEqual({ kind: "default-smoke", fullMatrix: false });
  });
});

describe("Tier law: registered frozen drivers stay reproducible", () => {
  const base = {
    profile: "full" as EvalProfile,
    profileCaseCount: 83,
    executedCaseCount: 83,
    repoRoot: REPO_ROOT,
  };

  it("authorizes a registered driver and records the exemption", () => {
    const out = resolveFullJustification({
      ...base,
      legacyInvocation: "worklog/evidence/heldout/iter3-validation/run-chain.sh",
    });
    expect(out.kind).toBe("legacy-exempt");
    expect(out.fullMatrix).toBe(true);
    expect(out.justification).toContain("iteration-3 validation");
  });

  it("refuses an unregistered driver", () => {
    expect(() =>
      resolveFullJustification({
        ...base,
        legacyInvocation: "worklog/evidence/sneaky/run-everything.sh",
      }),
    ).toThrow(/not a registered frozen driver/);
  });

  it("keeps every registered driver resolvable on disk", () => {
    const registry = JSON.parse(
      readFileSync(
        path.join(REPO_ROOT, "eval/l2/legacy-full-invocations.json"),
        "utf8",
      ),
    ) as { entries: Array<{ driver: string }> };
    expect(registry.entries.length).toBeGreaterThan(0);
    for (const entry of registry.entries) {
      expect(() =>
        resolveFullJustification({ ...base, legacyInvocation: entry.driver }),
      ).not.toThrow();
    }
  });
});

describe("Tier law: the artifact record", () => {
  it("records profile, counts, k, justification and pairing partner", () => {
    const law = buildTierLaw({
      profile: "full",
      profileExplicit: true,
      profileCaseCount: 83,
      executedCaseCount: 83,
      k: 3,
      concurrency: 6,
      justification: {
        kind: "why-full",
        justification: "T2 certification",
        fullMatrix: true,
      },
      sameDayPairingPartner:
        "worklog/evidence/ac193334/l2-ws9/raw-ws6-hot-v3-full.json",
    });
    expect(law).toEqual({
      version: TIER_LAW_VERSION,
      tier: "T2",
      profile: "full",
      profileExplicit: true,
      profileCaseCount: 83,
      executedCaseCount: 83,
      k: 3,
      concurrency: 6,
      fullMatrix: true,
      justificationKind: "why-full",
      justification: "T2 certification",
      sameDayPairingPartner:
        "worklog/evidence/ac193334/l2-ws9/raw-ws6-hot-v3-full.json",
    });
  });

  it("marks a harness-default smoke run as not explicit", () => {
    const law = buildTierLaw({
      profile: "smoke",
      profileExplicit: false,
      profileCaseCount: 31,
      executedCaseCount: 31,
      k: 1,
      concurrency: 3,
      justification: { kind: "default-smoke", fullMatrix: false },
    });
    expect(law.tier).toBe("T1");
    expect(law.profileExplicit).toBe(false);
    expect(law.justification).toBeUndefined();
    expect(law.sameDayPairingPartner).toBeUndefined();
  });

  it("labels a pre-tier-law artifact instead of implying authorization", () => {
    const law = synthesizeLegacyTierLaw({
      profile: "full",
      k: 1,
      concurrency: 3,
      corpusCaseCount: 83,
    });
    expect(law.justificationKind).toBe("legacy-report");
    expect(law.version).toBe("pre-tier-law");
    expect(law.justification).toMatch(/predates the encoded tier law/);
  });
});

describe("Tier law: selection resolution is the single source of truth", () => {
  const corpus = mkCorpus([
    mkCase("S1", ["smoke", "full"]),
    mkCase("S2", ["smoke", "full"]),
    mkCase("F1", ["full"]),
  ]);

  it("returns the whole profile when no filter is given", () => {
    const sel = resolveCaseSelection(corpus, "smoke");
    expect(sel.profileCases.map((c) => c.id)).toEqual(["S1", "S2"]);
    expect(sel.selectedCases.map((c) => c.id)).toEqual(["S1", "S2"]);
  });

  it("narrows to the filter and keeps profile counts intact", () => {
    const sel = resolveCaseSelection(corpus, "full", ["F1"]);
    expect(sel.profileCases).toHaveLength(3);
    expect(sel.selectedCases.map((c) => c.id)).toEqual(["F1"]);
  });

  it("validates corpus tags on every resolution", () => {
    const broken = mkCorpus([mkCase("S1", ["smoke"])]);
    expect(() => resolveCaseSelection(broken, "smoke")).toThrow(
      /smoke-tagged cases missing from full/,
    );
  });

  it("fails loudly when a profile selects nothing", () => {
    const smokeOnly = mkCorpus([mkCase("F1", ["full"])]);
    expect(() => resolveCaseSelection(smokeOnly, "smoke")).toThrow(
      /No cases selected for profile "smoke"/,
    );
  });
});
