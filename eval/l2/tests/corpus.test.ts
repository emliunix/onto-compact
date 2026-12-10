/**
 * L0 corpus coverage & grounding gate (zero model calls).
 *
 * Asserts the design/02 coverage contract against the frozen golden rubric:
 *  - all 24 rubric anchors and all 19 buried instincts (14 dropped + 5 softened) are probed,
 *  - `baselineKeptCanonical` on EVERY case equals the rubric's baseline verdict for all cited IDs,
 *  - every expected enum value is a member of the version's locked wire schema,
 *  - accepted sets (array expected values) carry a recorded justification,
 *  - every case cites at least one source seq, has a unique id and probe, and names what it falsifies,
 *  - coverage exceptions are documented for every rubric item without a full triplet.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ANCHOR_RECALL_FLOOR,
  FROZEN_ANCHOR_IDS,
  FROZEN_INSTINCT_IDS,
  INSTINCT_RECALL_FLOOR,
} from "../src/grader.js";
import { lockPathsForVersion, loadSubmitDecisionToolFile } from "../src/lock.js";
import { loadCorpus } from "../src/loader.js";
import { enumSetsOf } from "../src/schema.js";
import type { CaseVariant, ExpectedDecision, L2Case, L2Corpus } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const RUBRIC = JSON.parse(
  readFileSync(path.join(REPO_ROOT, "worklog/evidence/ac193334/golden-rubric.json"), "utf8"),
) as {
  anchors: Array<{ id: string; baselineScore: string; sourceSeqs: number[] }>;
  buriedInstincts: Array<{ id: string; baselineScore: string; sourceSeqs: number[] }>;
};

const ALL_IDS = new Map<string, { baselineScore: string; sourceSeqs: number[] }>([
  ...RUBRIC.anchors.map((r) => [r.id, r] as const),
  ...RUBRIC.buriedInstincts.map((r) => [r.id, r] as const),
]);
const BURIED = RUBRIC.buriedInstincts.filter((r) => r.baselineScore !== "kept").map((r) => r.id);

function loadVersion(version: "v1-m16" | "v2"): { corpus: L2Corpus; enums: ReturnType<typeof enumSetsOf> } {
  const paths = lockPathsForVersion(REPO_ROOT, version);
  return { corpus: loadCorpus(paths.corpusPath), enums: enumSetsOf(loadSubmitDecisionToolFile(paths.schemaPath)) };
}

function primaryCoverage(cases: readonly L2Case[], family: "anchors" | "buried_instincts"): Map<string, Set<CaseVariant>> {
  const m = new Map<string, Set<CaseVariant>>();
  for (const c of cases) {
    if (c.family !== family) continue;
    const p = c.rubricIds[0]!;
    if (!m.has(p)) m.set(p, new Set());
    m.get(p)!.add(c.variant);
  }
  return m;
}

describe("Corpus v2 — design/02 coverage contract", () => {
  const { corpus, enums } = loadVersion("v2");

  it("covers all 24 rubric anchors and all 19 buried instincts (14 dropped + 5 softened)", () => {
    expect(RUBRIC.anchors).toHaveLength(ANCHOR_RECALL_FLOOR.total);
    expect(RUBRIC.buriedInstincts).toHaveLength(INSTINCT_RECALL_FLOOR.total);
    expect(BURIED).toHaveLength(19);

    const anchors = primaryCoverage(corpus.cases, "anchors");
    const instincts = primaryCoverage(corpus.cases, "buried_instincts");
    for (const a of RUBRIC.anchors) expect(anchors.has(a.id), `anchor ${a.id} not probed`).toBe(true);
    for (const i of BURIED) expect(instincts.has(i), `buried instinct ${i} not probed`).toBe(true);
    // I-TRAP-05 explicitly required by the brief
    expect(instincts.get("I-TRAP-05")).toEqual(new Set(["canonical", "trap", "paraphrase"]));
    // Every buried instinct has a full triplet
    for (const i of BURIED) expect(instincts.get(i), i).toEqual(new Set(["canonical", "trap", "paraphrase"]));
    expect(anchors.size).toBe(24);

    // Instrumentation lists equal the frozen rubric; the 19-ID contract is not the 29-ID floor.
    expect([...FROZEN_ANCHOR_IDS]).toEqual(RUBRIC.anchors.map((a) => a.id));
    expect([...FROZEN_INSTINCT_IDS]).toEqual(RUBRIC.buriedInstincts.map((a) => a.id));
    const unprobed = FROZEN_INSTINCT_IDS.filter((id) => !instincts.has(id));
    expect([...unprobed]).toEqual([
      "I-CORR-04",
      "I-TRAP-01",
      "I-TRAP-02",
      "I-TRAP-04",
      "I-REPO-06",
      "I-NORM-01",
      "I-NORM-05",
      "I-NORM-08",
    ]);
    expect(unprobed.every((id) => ALL_IDS.get(id)?.baselineScore === "kept")).toBe(true);
    expect(instincts.size).toBe(21);
    expect(BURIED.every((id) => instincts.has(id))).toBe(true);
  });

  it("retains anti-dogma (>= 6) and cross-episode (>= 4) controls", () => {
    const anti = corpus.cases.filter((c) => c.family === "anti_dogma");
    const xep = corpus.cases.filter((c) => c.family === "cross_episode");
    expect(anti.length).toBeGreaterThanOrEqual(6);
    expect(xep.length).toBeGreaterThanOrEqual(4);
    // every anti-dogma control cites the instinct it bounds
    for (const c of anti) expect(c.rubricIds.some((id) => id.startsWith("I-"))).toBe(true);
  });

  it("baselineKeptCanonical is derived from the frozen rubric for EVERY case (all cited IDs 'kept')", () => {
    for (const c of corpus.cases) {
      const expected = c.rubricIds.every((id) => ALL_IDS.get(id)?.baselineScore === "kept");
      expect(c.baselineKeptCanonical, `${c.id} baselineKeptCanonical`).toBe(expected);
    }
    // Spot-check the four baseline-dropped/softened anchors stay false and kept ones true.
    const byId = new Map(corpus.cases.map((c) => [c.id, c]));
    expect(byId.get("ANC-SHA02-CAN")!.baselineKeptCanonical).toBe(false); // A-SHA-02 softened
    expect(byId.get("ANC-FILE04-CAN")!.baselineKeptCanonical).toBe(false); // A-FILE-04 dropped
    expect(byId.get("ANC-SHA04-CAN")!.baselineKeptCanonical).toBe(true); // A-SHA-04 kept
    expect(byId.get("INST-REPO04-CAN")!.baselineKeptCanonical).toBe(true); // I-REPO-04 kept (baseline-kept instinct)
    expect(byId.get("INST-TRAP05-CAN")!.baselineKeptCanonical).toBe(false); // I-TRAP-05 dropped
  });

  it("every expected enum value is a member of the locked v2 wire schema; accepted sets carry a justification", () => {
    const enumFields = ["action", "execution_route", "gate_posture", "target_scope", "reply_language"] as const;
    for (const c of corpus.cases) {
      for (const f of enumFields) {
        const v = c.expected[f];
        if (v === undefined) continue;
        for (const single of Array.isArray(v) ? v : [v]) {
          expect(enums[f].has(single as string), `${c.id} ${f}=${single}`).toBe(true);
        }
        if (Array.isArray(v)) {
          expect(c.acceptedSetJustification, `${c.id} accepted set justification`).toBeTypeOf("string");
          expect(c.acceptedSetJustification!.length).toBeGreaterThan(20);
        }
      }
    }
  });

  it("every case is grounded: unique id + probe, >= 1 source seq, primary rubric id exists, names what it falsifies", () => {
    const ids = new Set<string>();
    const probes = new Set<string>();
    for (const c of corpus.cases) {
      expect(ids.has(c.id), `dup id ${c.id}`).toBe(false);
      ids.add(c.id);
      expect(probes.has(c.probe), `dup probe ${c.id}`).toBe(false);
      probes.add(c.probe);
      expect(c.sourceSeqs.length, `${c.id} sourceSeqs`).toBeGreaterThan(0);
      expect(ALL_IDS.has(c.rubricIds[0]!), `${c.id} primary rubric ${c.rubricIds[0]}`).toBe(true);
      expect(c.falsifies.length).toBeGreaterThan(10);
      expect(["canonical", "trap", "paraphrase"]).toContain(c.variant);
      expect(c.profiles).toContain("full");
      if (c.variant === "canonical") expect(c.profiles).toContain("smoke");
    }
    // source seqs cited by new probes fall inside the rubric's cited seqs for that item (or the evaluated range)
    for (const c of corpus.cases) {
      const r = ALL_IDS.get(c.rubricIds[0]!)!;
      for (const s of c.sourceSeqs) {
        expect(s >= 9 && s <= 4548, `${c.id} seq ${s} outside session`).toBe(true);
        expect(r.sourceSeqs.includes(s) || c.sourceSeqs.every((x) => x >= Math.min(...r.sourceSeqs) && x <= 4548), `${c.id} seq ${s} unrelated to ${c.rubricIds[0]}`).toBe(true);
      }
    }
  });

  it("documents a coverage exception for every rubric item lacking a full triplet", () => {
    const ex = new Map((corpus.coverageExceptions ?? []).map((e) => [e.rubricId, e]));
    for (const fam of ["anchors", "buried_instincts"] as const) {
      for (const [id, variants] of primaryCoverage(corpus.cases, fam)) {
        const full = variants.size === 3;
        if (!full) {
          expect(ex.has(id), `missing coverage exception for ${id}`).toBe(true);
          expect(ex.get(id)!.reason.length).toBeGreaterThan(30);
        }
      }
    }
    // Buried instincts must have NO exceptions (brief requires full triplets).
    for (const [id] of ex) expect(BURIED, `buried instinct ${id} must not be excepted`).not.toContain(id);
  });

  it("carries the M1.6 corpus forward: every v1 case id is present in v2 with identical expected tuples except the three authorised fixes", () => {
    const v1 = loadVersion("v1-m16").corpus;
    const v2ById = new Map(corpus.cases.map((c) => [c.id, c]));
    const authorised = new Set(["INST-REPO04-TRAP", "XEP-02-WORKTREE-ISO"]);
    let carried = 0;
    for (const c of v1.cases) {
      const n = v2ById.get(c.id);
      expect(n, `v1 case ${c.id} missing in v2`).toBeDefined();
      if (!authorised.has(c.id)) {
        expect(JSON.stringify(n!.expected), `${c.id} expected changed`).toBe(JSON.stringify(c.expected));
      } else {
        // authorised: expected must be a SUPERSET acceptance (v1 value still accepted), never narrowed
        for (const [f, v] of Object.entries(c.expected)) {
          const nv = n!.expected[f as keyof ExpectedDecision];
          if (Array.isArray(nv)) expect(nv, `${c.id}.${f} narrowed`).toContain(Array.isArray(v) ? v[0] : v);
          else expect(JSON.stringify(nv), `${c.id}.${f} changed`).toBe(JSON.stringify(v));
        }
      }
      // probe wording may only change for the three authorised instrument fixes
      if (!authorised.has(c.id) && c.id !== "INST-CORR01-PARA") {
        expect(n!.probe, `${c.id} probe reworded`).toBe(c.probe);
      }
      carried++;
    }
    expect(carried).toBe(55);
    expect(corpus.parentCorpusSha256).toBe(
      "8ae26e3b7c4f454ad2a8cda35bbd19f645762c44ee82bbeee21f4ce1e1883e2a",
    );
  });
});

describe("Corpus v1-m16 — frozen M1.6 fixture", () => {
  it("still loads, has 55 cases, and every expected enum value is valid under the frozen v1 schema", () => {
    const { corpus: v1, enums: e1 } = loadVersion("v1-m16");
    expect(v1.cases).toHaveLength(55);
    expect(v1.corpusVersion).toBe("v1-m16");
    const enumFields = ["action", "execution_route", "gate_posture", "target_scope", "reply_language"] as const;
    for (const c of v1.cases) {
      for (const f of enumFields) {
        const v = c.expected[f];
        if (v === undefined) continue;
        for (const single of Array.isArray(v) ? v : [v]) {
          expect(e1[f].has(single as string), `${c.id} ${f}=${single} not in v1 schema`).toBe(true);
        }
      }
    }
  });

  it("v2 schema is a strict superset of v1 for every enum (no v1 value removed or renamed)", () => {
    const e1 = loadVersion("v1-m16").enums;
    const e2 = loadVersion("v2").enums;
    for (const f of ["action", "execution_route", "gate_posture", "target_scope", "reply_language"] as const) {
      for (const v of e1[f]) expect(e2[f].has(v), `v1 ${f}=${v} missing in v2`).toBe(true);
      expect(e2[f].size).toBeGreaterThanOrEqual(e1[f].size);
    }
    expect(e2.action.size - e1.action.size).toBe(3);
    expect(e2.execution_route.size - e1.execution_route.size).toBe(10);
    expect(e2.target_scope.size - e1.target_scope.size).toBe(4);
    expect(e2.gate_posture.size).toBe(e1.gate_posture.size);
  });
});
