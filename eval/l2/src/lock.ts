/**
 * SHA-256 drift-lock verifier and explicit refresh helper for L2 eval artifacts.
 *
 * Locks are versioned fixture sets under `eval/l2/corpus/<version>/`:
 *   - `<version>/ac193334-cases.json`        (required)   the L2 case corpus
 *   - `<version>/submit-decision-schema.json` (required)   the exact wire tool schema
 *   - `worklog/evidence/ac193334/golden-rubric.json` (optional; gitignored in clean CI)
 *   - `<version>/lock.sha256.json`            the manifest
 *
 * `v1-m16/` is the frozen M1.6 benchmark (55 cases, schema sha adf73f4f…) and must stay
 * reproducible; `v2/` is the expanded full-rubric corpus. The schema is pinned as a *file*
 * so the bytes sent to the provider are exactly the bytes that were locked.
 *
 * L0 fails closed on any silent byte edit until explicitly refreshed with a
 * recorded triage disposition note.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  lintSubmitDecisionSchema,
  parseSubmitDecisionToolFile,
  serializeSubmitDecisionSchema,
  SUBMIT_DECISION_TOOL,
  type SubmitDecisionToolDefinition,
} from "./schema.js";
import type { LockArtifactEntry, LockManifest } from "./types.js";

export const LOCK_SCHEMA_VERSION = 2;

export type CorpusVersion = "v1-m16" | "v2" | (string & {});

export interface LockPaths {
  repoRoot: string;
  corpusVersion: CorpusVersion;
  corpusPath: string;
  schemaPath: string;
  lockPath: string;
  goldenRubricPath: string;
  /** In-memory schema override used only by tests / `lock-refresh` before a file exists. */
  tool?: SubmitDecisionToolDefinition;
}

export function corpusDir(repoRoot: string, version: CorpusVersion): string {
  return path.join(repoRoot, "eval/l2/corpus", version);
}

export function lockPathsForVersion(repoRoot: string, version: CorpusVersion): LockPaths {
  const dir = corpusDir(repoRoot, version);
  return {
    repoRoot,
    corpusVersion: version,
    corpusPath: path.join(dir, "ac193334-cases.json"),
    schemaPath: path.join(dir, "submit-decision-schema.json"),
    lockPath: path.join(dir, "lock.sha256.json"),
    goldenRubricPath: path.join(
      repoRoot,
      "worklog/evidence/ac193334/golden-rubric.json",
    ),
  };
}

/** Current default fixture set (what `run`/`lock-verify` use without `--corpus`). */
export const DEFAULT_CORPUS_VERSION: CorpusVersion = "v2";

export function defaultLockPaths(repoRoot: string): LockPaths {
  return lockPathsForVersion(repoRoot, DEFAULT_CORPUS_VERSION);
}

export function sha256Buffer(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function toPosixRel(repoRoot: string, targetPath: string): string {
  return path.relative(repoRoot, targetPath).split(path.sep).join("/");
}

/** Load the locked wire schema from a fixture file (lint-checked). */
export function loadSubmitDecisionToolFile(schemaPath: string): SubmitDecisionToolDefinition {
  if (!existsSync(schemaPath)) {
    throw new Error(`Locked schema file missing: ${schemaPath}`);
  }
  return parseSubmitDecisionToolFile(readFileSync(schemaPath, "utf8"), schemaPath);
}

export function computeLockEntries(paths: LockPaths): LockArtifactEntry[] {
  const entries: LockArtifactEntry[] = [];

  // 1. Corpus JSON (required)
  const corpusBuf = readFileSync(paths.corpusPath);
  entries.push({
    key: "l2_cases_corpus",
    path: toPosixRel(paths.repoRoot, paths.corpusPath),
    sha256: sha256Buffer(corpusBuf),
    bytes: corpusBuf.byteLength,
  });

  // 2. Serialized submit_decision schema file (required; written from `tool` if absent)
  if (!existsSync(paths.schemaPath)) {
    const serialized = serializeSubmitDecisionSchema(paths.tool ?? SUBMIT_DECISION_TOOL);
    mkdirSync(path.dirname(paths.schemaPath), { recursive: true });
    writeFileSync(paths.schemaPath, serialized, "utf8");
  }
  const schemaBuf = readFileSync(paths.schemaPath);
  entries.push({
    key: "submit_decision_schema",
    path: toPosixRel(paths.repoRoot, paths.schemaPath),
    sha256: sha256Buffer(schemaBuf),
    bytes: schemaBuf.byteLength,
  });

  // 3. Golden rubric (pinned when present locally; gitignored in clean CI)
  if (existsSync(paths.goldenRubricPath)) {
    const rubricBuf = readFileSync(paths.goldenRubricPath);
    entries.push({
      key: "golden_rubric",
      path: toPosixRel(paths.repoRoot, paths.goldenRubricPath),
      sha256: sha256Buffer(rubricBuf),
      bytes: rubricBuf.byteLength,
      optional: true,
    });
  }

  return entries;
}

export function refreshLockManifest(
  paths: LockPaths,
  triageDispositionNote: string,
): LockManifest {
  const tool = existsSync(paths.schemaPath)
    ? loadSubmitDecisionToolFile(paths.schemaPath)
    : (paths.tool ?? SUBMIT_DECISION_TOOL);
  const lint = lintSubmitDecisionSchema(tool);
  if (!lint.valid) {
    const detail = lint.violations
      .map((v) => `${v.location}: ${v.reason}`)
      .join("; ");
    throw new Error(`Refusing to lock invalid submit_decision schema: ${detail}`);
  }
  const entries = computeLockEntries(paths);
  const manifest: LockManifest = {
    schemaVersion: LOCK_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    triageDispositionNote,
    entries,
  };
  mkdirSync(path.dirname(paths.lockPath), { recursive: true });
  writeFileSync(paths.lockPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

export interface LockVerificationMismatch {
  key: string;
  path: string;
  reason: string;
  expectedSha256?: string;
  actualSha256?: string;
}

export interface LockVerificationResult {
  valid: boolean;
  corpusVersion: string;
  checkedKeys: string[];
  skippedOptionalKeys: string[];
  mismatches: LockVerificationMismatch[];
}

export function verifyLockManifest(
  paths: LockPaths,
  options?: { requireOptional?: boolean },
): LockVerificationResult {
  const mismatches: LockVerificationMismatch[] = [];
  const checkedKeys: string[] = [];
  const skippedOptionalKeys: string[] = [];

  if (!existsSync(paths.lockPath)) {
    return {
      valid: false,
      corpusVersion: paths.corpusVersion,
      checkedKeys,
      skippedOptionalKeys,
      mismatches: [
        {
          key: "lock_manifest",
          path: paths.lockPath,
          reason: "Lock manifest file does not exist",
        },
      ],
    };
  }

  let manifest: LockManifest;
  try {
    manifest = JSON.parse(readFileSync(paths.lockPath, "utf8")) as LockManifest;
  } catch (err) {
    return {
      valid: false,
      corpusVersion: paths.corpusVersion,
      checkedKeys,
      skippedOptionalKeys,
      mismatches: [
        {
          key: "lock_manifest",
          path: paths.lockPath,
          reason: `Malformed lock manifest JSON: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }

  if (
    manifest.schemaVersion !== LOCK_SCHEMA_VERSION ||
    !Array.isArray(manifest.entries) ||
    manifest.entries.length === 0
  ) {
    return {
      valid: false,
      corpusVersion: paths.corpusVersion,
      checkedKeys,
      skippedOptionalKeys,
      mismatches: [
        {
          key: "lock_manifest",
          path: paths.lockPath,
          reason: `Invalid lock manifest schemaVersion (expected ${LOCK_SCHEMA_VERSION}) or empty entries`,
        },
      ],
    };
  }

  const entryByKey = new Map(manifest.entries.map((e) => [e.key, e]));
  for (const requiredKey of ["l2_cases_corpus", "submit_decision_schema"]) {
    if (!entryByKey.has(requiredKey)) {
      mismatches.push({
        key: requiredKey,
        path: paths.lockPath,
        reason: `Required lock entry "${requiredKey}" missing from manifest`,
      });
    }
  }

  for (const entry of manifest.entries) {
    const resolvedPath =
      entry.key === "l2_cases_corpus"
        ? paths.corpusPath
        : entry.key === "submit_decision_schema"
          ? paths.schemaPath
          : entry.key === "golden_rubric"
            ? paths.goldenRubricPath
            : path.resolve(paths.repoRoot, entry.path);

    if (!existsSync(resolvedPath)) {
      if (entry.optional && !options?.requireOptional) {
        skippedOptionalKeys.push(entry.key);
      } else {
        mismatches.push({
          key: entry.key,
          path: resolvedPath,
          reason: "Locked artifact is missing on disk",
          expectedSha256: entry.sha256,
        });
      }
      continue;
    }

    const actualSha = sha256Buffer(readFileSync(resolvedPath));
    checkedKeys.push(entry.key);
    if (actualSha !== entry.sha256) {
      mismatches.push({
        key: entry.key,
        path: resolvedPath,
        reason: "Artifact SHA-256 drift detected",
        expectedSha256: entry.sha256,
        actualSha256: actualSha,
      });
    }
  }

  return {
    valid: mismatches.length === 0,
    corpusVersion: paths.corpusVersion,
    checkedKeys,
    skippedOptionalKeys,
    mismatches,
  };
}
