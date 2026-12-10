import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CORPUS_VERSION,
  defaultLockPaths,
  lockPathsForVersion,
  refreshLockManifest,
  verifyLockManifest,
  type LockPaths,
} from "../src/lock.js";
import {
  SUBMIT_DECISION_TOOL,
  SUBMIT_DECISION_TOOL_V1,
  serializeSubmitDecisionSchema,
  type SubmitDecisionToolDefinition,
} from "../src/schema.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tmpPaths(prefix: string): LockPaths & { tmp: string } {
  const tmp = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(tmp);
  const p = lockPathsForVersion(tmp, "test");
  mkdirSync(path.dirname(p.corpusPath), { recursive: true });
  mkdirSync(path.dirname(p.goldenRubricPath), { recursive: true });
  writeFileSync(
    p.corpusPath,
    '{"schemaVersion":1,"corpusVersion":"test","cases":[]}\n',
    "utf8",
  );
  writeFileSync(p.goldenRubricPath, '{"anchors":[]}\n', "utf8");
  // mkdir for the fixture dir
  return Object.assign(p, { tmp });
}

describe("Versioned SHA-256 drift locks", () => {
  it("default fixture set is v2 and both v1-m16 and v2 verify against their own schema files", () => {
    expect(DEFAULT_CORPUS_VERSION).toBe("v2");
    expect(defaultLockPaths(REPO_ROOT).corpusVersion).toBe("v2");

    const v1 = verifyLockManifest(lockPathsForVersion(REPO_ROOT, "v1-m16"));
    expect(v1.mismatches).toEqual([]);
    expect(v1.valid).toBe(true);
    expect(v1.corpusVersion).toBe("v1-m16");

    const v2 = verifyLockManifest(lockPathsForVersion(REPO_ROOT, "v2"));
    expect(v2.mismatches).toEqual([]);
    expect(v2.valid).toBe(true);
    expect(v2.checkedKeys).toEqual([
      "l2_cases_corpus",
      "submit_decision_schema",
      "golden_rubric",
    ]);
  });

  it("the frozen M1.6 schema file is byte-identical to SUBMIT_DECISION_TOOL_V1 (sha adf73f4f…)", () => {
    const p = lockPathsForVersion(REPO_ROOT, "v1-m16");
    const onDisk = readFileSync(p.schemaPath, "utf8");
    expect(onDisk).toBe(serializeSubmitDecisionSchema(SUBMIT_DECISION_TOOL_V1));
    const lock = JSON.parse(readFileSync(p.lockPath, "utf8")) as {
      entries: Array<{ key: string; sha256: string }>;
    };
    const schemaEntry = lock.entries.find((e) => e.key === "submit_decision_schema")!;
    expect(schemaEntry.sha256).toBe(
      "adf73f4f663d20d38514eff53de530a9eeeddbf194e1b6b9cf955a0db8b62aac",
    );
    // And the frozen M1.6 corpus is the 55-case set (privacy-scrubbed for public export).
    const corpusEntry = lock.entries.find((e) => e.key === "l2_cases_corpus")!;
    expect(corpusEntry.sha256).toBe(
      "0325b730c90a4e0768e90694d7f560267bf2e23e3dba3eede661c8473db26ddf",
    );
  });

  it("passes on a fresh fixture set and writes the schema file from the current tool when absent", () => {
    const paths = tmpPaths("l2-lock-init-");
    const manifest = refreshLockManifest(paths, "test lock init");
    expect(manifest.entries.map((e) => e.key)).toEqual([
      "l2_cases_corpus",
      "submit_decision_schema",
      "golden_rubric",
    ]);
    expect(
      readFileSync(paths.schemaPath, "utf8"),
    ).toBe(serializeSubmitDecisionSchema(SUBMIT_DECISION_TOOL));
    expect(verifyLockManifest(paths).valid).toBe(true);
  });

  it("fails closed on a 1-byte tamper in the corpus JSON", () => {
    const paths = tmpPaths("l2-lock-test-");
    refreshLockManifest(paths, "test lock init");

    const orig = readFileSync(paths.corpusPath, "utf8");
    writeFileSync(paths.corpusPath, orig + " ", "utf8");

    const afterTamper = verifyLockManifest(paths);
    expect(afterTamper.valid).toBe(false);
    expect(afterTamper.mismatches.some((m) => m.key === "l2_cases_corpus")).toBe(true);
    expect(afterTamper.mismatches.find((m) => m.key === "l2_cases_corpus")?.expectedSha256)
      .not.toBe(afterTamper.mismatches.find((m) => m.key === "l2_cases_corpus")?.actualSha256);
  });

  it("fails closed on a silent schema-file mutation, and on a schema file that violates the act-only lint", () => {
    const paths = tmpPaths("l2-lock-schema-");
    refreshLockManifest(paths, "test lock init");

    const mutatedTool = JSON.parse(
      JSON.stringify(SUBMIT_DECISION_TOOL),
    ) as SubmitDecisionToolDefinition;
    mutatedTool.function.description = "Silently modified description.";
    writeFileSync(paths.schemaPath, serializeSubmitDecisionSchema(mutatedTool), "utf8");

    const afterSchemaEdit = verifyLockManifest(paths);
    expect(afterSchemaEdit.valid).toBe(false);
    expect(afterSchemaEdit.mismatches.some((m) => m.key === "submit_decision_schema")).toBe(true);

    // Refreshing a lock over a schema that fails lint must be refused.
    const bad = JSON.parse(JSON.stringify(SUBMIT_DECISION_TOOL)) as SubmitDecisionToolDefinition;
    bad.function.parameters.properties["action"]!.enum = [...bad.function.parameters.properties["action"]!.enum!, "only_if_asked"];
    writeFileSync(paths.schemaPath, serializeSubmitDecisionSchema(bad), "utf8");
    expect(() => refreshLockManifest(paths, "must refuse")).toThrow(/failed L0 act-only lint/);
  });

  it("cross-version wiring: a v1 lock cannot be satisfied by the v2 schema file", () => {
    const paths = tmpPaths("l2-lock-xver-");
    writeFileSync(paths.schemaPath, serializeSubmitDecisionSchema(SUBMIT_DECISION_TOOL_V1), "utf8");
    refreshLockManifest(paths, "v1 fixture");
    expect(verifyLockManifest(paths).valid).toBe(true);
    // Swap in the v2 schema bytes: drift must be detected.
    writeFileSync(paths.schemaPath, serializeSubmitDecisionSchema(SUBMIT_DECISION_TOOL), "utf8");
    const res = verifyLockManifest(paths);
    expect(res.valid).toBe(false);
    expect(res.mismatches.map((m) => m.key)).toEqual(["submit_decision_schema"]);
  });
});
