/**
 * CLI entry point for L2 Behavioral Post-Compaction A/B Decision Eval & SHA-256 Lock management.
 *
 * Commands:
 *   node eval/l2/dist/src/cli.js probe [--model M] [--reasoning-effort E]   (live capability probe, 1 call)
 *   node eval/l2/dist/src/cli.js run [options]
 *   node eval/l2/dist/src/cli.js merge --inputs a.json,b.json [--out-json p] [--out-md p]
 *   node eval/l2/dist/src/cli.js lock-verify [--version v1-m16|v2] [--require-optional]
 *   node eval/l2/dist/src/cli.js lock-refresh --note "<triage disposition>" [--version V] [--schema-from v1|v2]
 *
 * Fixture sets live under eval/l2/corpus/<version>/ (cases + schema file + lock).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  buildTriageSkeleton,
  computePairedComparison,
  renderMarkdownReport,
  sha256Text,
} from "./grader.js";
import { loadCandidateCheckpoints, loadCorpus } from "./loader.js";
import {
  DEFAULT_CORPUS_VERSION,
  loadSubmitDecisionToolFile,
  lockPathsForVersion,
  refreshLockManifest,
  verifyLockManifest,
} from "./lock.js";
import {
  DEFAULT_L2_BASE_URL,
  DEFAULT_L2_MAX_TOKENS,
  DEFAULT_L2_MODEL,
  DEFAULT_L2_REASONING_EFFORT,
  DEFAULT_RATE_LIMIT_POLICY,
  probeModelCapability,
  REASONING_EFFORT_VALUES,
  runL2Benchmark,
  type ReasoningEffort,
} from "./runner.js";
import {
  buildTierLaw,
  resolveCaseSelection,
  resolveFullJustification,
  resolveProfileArg,
  synthesizeLegacyTierLaw,
} from "./tier.js";
import {
  lintSubmitDecisionSchema,
  serializeSubmitDecisionSchema,
  SUBMIT_DECISION_TOOL,
  TOOL_BY_VARIANT,
  type SubmitDecisionToolDefinition,
} from "./schema.js";
import type {
  CandidateEvalResult,
  CandidateId,
  CaseFamily,
  EvalReport,
  PairedComparison,
} from "./types.js";

function parseArgs(argv: string[]): {
  command: string;
  flags: Record<string, string | boolean>;
} {
  const args = argv.slice(2);
  let command = "run";
  let startIdx = 0;
  if (args[0] && !args[0].startsWith("--")) {
    command = args[0];
    startIdx = 1;
  }
  const flags: Record<string, string | boolean> = {};
  for (let i = startIdx; i < args.length; i++) {
    const token = args[i]!;
    if (!token.startsWith("--")) continue;
    const eqIdx = token.indexOf("=");
    if (eqIdx !== -1) {
      const k = token.slice(2, eqIdx);
      const v = token.slice(eqIdx + 1);
      flags[k] = v;
      continue;
    }
    const key = token.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { command, flags };
}

function strFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback?: string,
): string | undefined {
  const v = flags[key];
  if (typeof v === "string") return v;
  return fallback;
}

function numFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback: number,
): number {
  const v = flags[key];
  if (typeof v === "string") {
    const n = Number(v);
    if (!Number.isFinite(n)) {
      throw new Error(`Invalid numeric value for --${key}: ${v}`);
    }
    return n;
  }
  return fallback;
}

function parseReasoningEffort(raw: string): ReasoningEffort | undefined {
  if (raw === "none" || raw === "off") return undefined;
  if ((REASONING_EFFORT_VALUES as readonly string[]).includes(raw)) {
    return raw as ReasoningEffort;
  }
  throw new Error(
    `Invalid --reasoning-effort "${raw}". Expected one of ${REASONING_EFFORT_VALUES.join(", ")}, or "none" to omit the parameter.`,
  );
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv);
  const repoRoot = strFlag(flags, "repo-root", process.cwd())!;
  // Fixture-set selection: --version <dir-under-eval/l2/corpus> (default v2), or an explicit
  // --corpus <path> whose sibling submit-decision-schema.json / lock.sha256.json are used.
  const versionFlag = strFlag(flags, "version", DEFAULT_CORPUS_VERSION)!;
  let lockPaths = lockPathsForVersion(repoRoot, versionFlag);
  const customCorpus = strFlag(flags, "corpus");
  if (customCorpus) {
    const corpusAbs = path.resolve(repoRoot, customCorpus);
    const dir = path.dirname(corpusAbs);
    lockPaths = {
      ...lockPaths,
      corpusVersion: path.basename(dir),
      corpusPath: corpusAbs,
      schemaPath: path.join(dir, "submit-decision-schema.json"),
      lockPath: path.join(dir, "lock.sha256.json"),
    };
  }
  const customLock = strFlag(flags, "lock");
  if (customLock) lockPaths.lockPath = path.resolve(repoRoot, customLock);

  /** Load the locked wire schema (the exact bytes that will be sent to the provider). */
  const loadTool = (): SubmitDecisionToolDefinition => {
    if (existsSync(lockPaths.schemaPath)) {
      return loadSubmitDecisionToolFile(lockPaths.schemaPath);
    }
    // Only legitimate before the first lock-refresh of a new fixture set.
    return SUBMIT_DECISION_TOOL;
  };

  if (command === "lock-refresh") {
    const note = strFlag(flags, "note");
    if (!note || note.trim().length < 10) {
      throw new Error(
        'lock-refresh requires --note "<triage disposition>" (>= 10 chars) recording why the locked artifact changed (design/02: refresh is tied to an explicit triage disposition).',
      );
    }
    const schemaFromRaw = strFlag(flags, "schema-from");
    if (schemaFromRaw !== undefined) {
      if (schemaFromRaw !== "v1" && schemaFromRaw !== "v2") {
        throw new Error('Invalid --schema-from; expected "v1" or "v2"');
      }
      // An explicit --schema-from (re)writes the fixture's schema file from the named variant.
      lockPaths.tool = TOOL_BY_VARIANT[schemaFromRaw];
      mkdirSync(path.dirname(lockPaths.schemaPath), { recursive: true });
      writeFileSync(
        lockPaths.schemaPath,
        serializeSubmitDecisionSchema(lockPaths.tool),
        "utf8",
      );
    } else if (!existsSync(lockPaths.schemaPath)) {
      lockPaths.tool = SUBMIT_DECISION_TOOL;
    }
    const manifest = refreshLockManifest(lockPaths, note.trim());
    console.log(
      `Refreshed ${lockPaths.lockPath} [${lockPaths.corpusVersion}] (${manifest.entries.length} entries):`,
    );
    for (const e of manifest.entries) {
      console.log(`  - ${e.key}: ${e.sha256.slice(0, 16)}... (${e.bytes} bytes)`);
    }
    return;
  }

  if (command === "lock-verify") {
    const tool = loadTool();
    const lint = lintSubmitDecisionSchema(tool);
    if (!lint.valid) {
      console.error("L0 act-only schema lint FAILED:");
      for (const v of lint.violations) {
        console.error(`  - ${v.location}: ${v.reason}`);
      }
      process.exit(1);
    }
    const verify = verifyLockManifest(lockPaths, {
      requireOptional: flags["require-optional"] === true,
    });
    if (!verify.valid) {
      console.error(`SHA-256 lock verification FAILED [${lockPaths.corpusVersion}]:`);
      for (const m of verify.mismatches) {
        console.error(`  - ${m.key} (${m.path}): ${m.reason}`);
      }
      process.exit(1);
    }
    console.log(
      `L0 schema lint & SHA-256 lock PASS [${verify.corpusVersion}] (checked: ${verify.checkedKeys.join(", ")}${verify.skippedOptionalKeys.length > 0 ? `; skipped optional: ${verify.skippedOptionalKeys.join(", ")}` : ""})`,
    );
    return;
  }

  if (command === "probe") {
    const model = strFlag(
      flags,
      "model",
      process.env["ONTO_L2_MODEL"] ?? DEFAULT_L2_MODEL,
    )!;
    const baseUrl = strFlag(
      flags,
      "base-url",
      process.env["ONTO_LLM_BASE_URL"] ?? DEFAULT_L2_BASE_URL,
    )!;
    const apiKey = strFlag(flags, "api-key", process.env["ONTO_LLM_API_KEY"]);
    const effortRaw = strFlag(flags, "reasoning-effort", DEFAULT_L2_REASONING_EFFORT)!;
    const reasoningEffort = parseReasoningEffort(effortRaw);
    const result = await probeModelCapability({
      baseUrl,
      model,
      ...(apiKey ? { apiKey } : {}),
      profile: "smoke",
      k: 1,
      concurrency: 1,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      timeoutMs: numFlag(flags, "timeout-ms", 300_000),
      maxRetries: 0,
      maxTokens: numFlag(flags, "max-tokens", DEFAULT_L2_MAX_TOKENS),
      tool: loadTool(),
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok || result.toolName !== "submit_decision" || !result.argumentsSchemaValid) {
      process.exit(2);
    }
    return;
  }

  if (command === "merge") {
    const inputsRaw = strFlag(flags, "inputs");
    if (!inputsRaw) {
      throw new Error('merge requires --inputs "a.json,b.json,c.json"');
    }
    const inputPaths = inputsRaw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .map((p) => path.resolve(repoRoot, p));
    const reports = inputPaths.map(
      (p) => JSON.parse(readFileSync(p, "utf8")) as EvalReport,
    );
    const first = reports[0];
    if (!first) throw new Error("No input reports provided to merge");

    const allCandidates: CandidateEvalResult[] = [];
    for (const r of reports) {
      for (const c of r.candidates) {
        if (!allCandidates.some((x) => x.candidate.id === c.candidate.id)) {
          allCandidates.push(c);
        }
      }
    }

    const baselineResult = allCandidates.find(
      (c) => c.candidate.id === "baseline",
    );
    const comparisons: PairedComparison[] = [];
    if (baselineResult) {
      for (const cand of allCandidates) {
        if (cand.candidate.id === baselineResult.candidate.id) continue;
        comparisons.push(computePairedComparison(cand, baselineResult));
      }
    }

    const corpus = loadCorpus(lockPaths.corpusPath);
    const corpusFamilyCounts = {} as Record<CaseFamily, number>;
    for (const fam of ["anchors", "buried_instincts", "anti_dogma", "cross_episode"] as const) {
      corpusFamilyCounts[fam] = corpus.cases.filter(
        (c) => c.profiles.includes(first.profile) && c.family === fam,
      ).length;
    }
    const merged: EvalReport = {
      schemaVersion: first.schemaVersion,
      generatedAt: new Date().toISOString(),
      profile: first.profile,
      k: first.k,
      model: first.model,
      baseUrl: first.baseUrl,
      ...(first.reasoningEffort !== undefined
        ? { reasoningEffort: first.reasoningEffort }
        : {}),
      ...(first.concurrency !== undefined ? { concurrency: first.concurrency } : {}),
      ...(first.maxOutputTokens !== undefined ? { maxOutputTokens: first.maxOutputTokens } : {}),
      corpusSessionId: first.corpusSessionId,
      ...(first.corpusVersion !== undefined ? { corpusVersion: first.corpusVersion } : {}),
      corpusCaseCount: first.corpusCaseCount,
      corpusFamilyCounts,
      lockVerified: reports.every((r) => r.lockVerified),
      ...(first.corpusLockSha256 ? { corpusLockSha256: first.corpusLockSha256 } : {}),
      ...(first.schemaVariant ? { schemaVariant: first.schemaVariant } : {}),
      ...(first.schemaSha256 ? { schemaSha256: first.schemaSha256 } : {}),
    // Merged artifacts inherit the tier law of their first input; an input written
    // before the law was encoded is labeled as such rather than left blank.
    tierLaw: first.tierLaw ?? synthesizeLegacyTierLaw(first),
      candidates: allCandidates,
      comparisons,
      triageSkeleton: buildTriageSkeleton(corpus, allCandidates),
    };

    const md = renderMarkdownReport(merged);
    const outJson = strFlag(flags, "out-json");
    if (outJson) {
      const resolved = path.resolve(repoRoot, outJson);
      mkdirSync(path.dirname(resolved), { recursive: true });
      writeFileSync(resolved, JSON.stringify(merged, null, 2) + "\n", "utf8");
      console.log(`Wrote merged JSON results to ${resolved}`);
    }
    const outMd = strFlag(flags, "out-md");
    if (outMd) {
      const resolved = path.resolve(repoRoot, outMd);
      mkdirSync(path.dirname(resolved), { recursive: true });
      writeFileSync(resolved, md, "utf8");
      console.log(`Wrote merged Markdown report to ${resolved}`);
    }
    if (!outMd) console.log("\n" + md);
    return;
  }

  if (command !== "run") {
    throw new Error(
      `Unknown command "${command}". Expected "run", "probe", "merge", "lock-verify", or "lock-refresh".`,
    );
  }

  const skipLock = flags["skip-lock"] === true;
  let lockVerified = false;
  if (!skipLock) {
    const verify = verifyLockManifest(lockPaths);
    if (!verify.valid) {
      const detail = verify.mismatches
        .map((m) => `${m.key}: ${m.reason}`)
        .join("; ");
      throw new Error(
        `SHA-256 lock verification failed (${detail}). Run "lock-refresh" with a triage note or pass --skip-lock for scratch runs.`,
      );
    }
    lockVerified = true;
  }

  // Tier law: smoke is the default. A full matrix requires explicit invocation AND a
  // recorded reason, so an accidental burn is impossible while a deliberate one is
  // one flag away (design/02 amendment 2026-12-04).
  if (flags["profile"] === true) {
    throw new Error(
      `--profile requires a value ("smoke" or "full"). Omit it for the default (smoke).`,
    );
  }
  const { profile, explicit: profileExplicit } = resolveProfileArg(
    strFlag(flags, "profile"),
  );
  const k = numFlag(flags, "k", 1);
  const concurrency = numFlag(flags, "concurrency", 3);
  const model = strFlag(
    flags,
    "model",
    process.env["ONTO_L2_MODEL"] ?? DEFAULT_L2_MODEL,
  )!;
  const baseUrl = strFlag(
    flags,
    "base-url",
    process.env["ONTO_LLM_BASE_URL"] ?? DEFAULT_L2_BASE_URL,
  )!;
  const apiKey = strFlag(flags, "api-key", process.env["ONTO_LLM_API_KEY"]);
  const reasoningEffort = parseReasoningEffort(
    strFlag(flags, "reasoning-effort", DEFAULT_L2_REASONING_EFFORT)!,
  );

  const candidateListRaw = strFlag(
    flags,
    "candidates",
    "baseline,onto-cold,onto-hot",
  )!;
  const requestedIds = candidateListRaw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0) as CandidateId[];

  const defaultCheckpointsDir = path.join(
    repoRoot,
    "worklog/evidence/ac193334/checkpoints",
  );
  const checkpointsDirArg = strFlag(flags, "checkpoints-dir");
  const checkpointsDir = checkpointsDirArg
    ? path.resolve(repoRoot, checkpointsDirArg)
    : existsSync(defaultCheckpointsDir)
      ? defaultCheckpointsDir
      : undefined;

  const baselineJsonPath = path.resolve(
    repoRoot,
    strFlag(
      flags,
      "baseline-json",
      "worklog/evidence/ac193334/baseline-summary.json",
    )!,
  );
  const reportPath = path.resolve(
    repoRoot,
    strFlag(
      flags,
      "report",
      "worklog/evidence/ac193334/replay-m16-report.md",
    )!,
  );

  const corpus = loadCorpus(lockPaths.corpusPath);
  const candidates = loadCandidateCheckpoints({
    requestedIds,
    ...(checkpointsDir ? { checkpointsDir } : {}),
    baselineJsonPath,
    reportPath,
  });

  const caseFilterRaw = strFlag(flags, "cases");
  if (flags["cases"] === true) {
    throw new Error(`--cases requires a comma-separated list of case IDs.`);
  }
  const caseFilter = caseFilterRaw
    ? caseFilterRaw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : undefined;
  if (caseFilterRaw !== undefined && (!caseFilter || caseFilter.length === 0)) {
    throw new Error(
      `--cases was passed but resolved to no case IDs ("${caseFilterRaw}"). ` +
        `An empty --cases would silently execute the whole profile — pass real IDs or drop the flag.`,
    );
  }
  const patchFromRaw = strFlag(flags, "patch-from");
  let patchFrom: EvalReport | undefined;
  if (patchFromRaw) {
    const resolved = path.resolve(repoRoot, patchFromRaw);
    patchFrom = JSON.parse(readFileSync(resolved, "utf8")) as EvalReport;
    patchFrom = { ...patchFrom, patchedFrom: path.relative(repoRoot, resolved) };
  }
  const corpusLockSha256 = verifyLockManifest(lockPaths).valid
    ? sha256Text(readFileSync(lockPaths.corpusPath, "utf8"))
    : undefined;

  // Resolve and authorize the burn BEFORE any model spend: the corpus tags are
  // validated here, `--cases` is checked against profile membership, and a
  // full-matrix run must state why. Nothing is sent to the provider until this
  // passes.
  const { profileCases, selectedCases } = resolveCaseSelection(
    corpus,
    profile,
    caseFilter,
  );
  const justification = resolveFullJustification({
    profile,
    profileCaseCount: profileCases.length,
    executedCaseCount: selectedCases.length,
    ...(strFlag(flags, "why-full") !== undefined
      ? { whyFull: strFlag(flags, "why-full")! }
      : {}),
    ...(strFlag(flags, "legacy-full-invocation") !== undefined
      ? { legacyInvocation: strFlag(flags, "legacy-full-invocation")! }
      : {}),
    repoRoot,
  });
  const tierLaw = buildTierLaw({
    profile,
    profileExplicit,
    profileCaseCount: profileCases.length,
    executedCaseCount: selectedCases.length,
    k,
    concurrency,
    ...(caseFilter ? { caseFilter } : {}),
    justification,
    ...(strFlag(flags, "pair-with") !== undefined
      ? { sameDayPairingPartner: strFlag(flags, "pair-with")! }
      : {}),
  });

  console.log(
    `Starting L2 Behavioral Eval: profile=${profile}, k=${k}, model=${model}, reasoning_effort=${reasoningEffort ?? "none"}, concurrency=${concurrency}` +
      (caseFilter ? `, cases=${caseFilter.length} (targeted${patchFrom ? " patch" : ""})` : ""),
  );
  console.log(
    `  Tier law: ${tierLaw.tier} (${tierLaw.version}) — ${tierLaw.executedCaseCount}/${tierLaw.profileCaseCount} profile cases, ` +
      `k=${tierLaw.k}, fullMatrix=${tierLaw.fullMatrix}, authorized by ${tierLaw.justificationKind}` +
      (tierLaw.justification ? `: ${tierLaw.justification}` : "") +
      (tierLaw.sameDayPairingPartner
        ? `; same-day pairing partner: ${tierLaw.sameDayPairingPartner}`
        : ""),
  );
  for (const c of candidates) {
    console.log(
      `  Candidate ${c.id}: ~${c.estimatedTokens} tok from ${path.relative(repoRoot, c.sourcePath)}`,
    );
  }

  const report = await runL2Benchmark(
    corpus,
    candidates,
    {
      baseUrl,
      model,
      ...(apiKey ? { apiKey } : {}),
      profile,
      k,
      concurrency,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      maxTokens: numFlag(flags, "max-tokens", DEFAULT_L2_MAX_TOKENS),
      timeoutMs: numFlag(flags, "timeout-ms", 300_000),
      maxRetries: numFlag(flags, "max-retries", 2),
      warmupSettleMs: numFlag(flags, "warmup-settle-ms", 1500),
      rateLimitPolicy: {
        ...DEFAULT_RATE_LIMIT_POLICY,
        maxRequeues: numFlag(
          flags,
          "max-rate-limit-requeues",
          DEFAULT_RATE_LIMIT_POLICY.maxRequeues,
        ),
      },
      onProgress: (msg) => console.log(msg),
      tool: loadTool(),
    },
    lockVerified,
    {
      ...(caseFilter ? { caseFilter } : {}),
      ...(patchFrom ? { patchFrom } : {}),
      ...(corpusLockSha256 ? { corpusLockSha256 } : {}),
      corpusVersion: corpus.corpusVersion ?? lockPaths.corpusVersion,
      tierLaw,
    },
  );

  const md = renderMarkdownReport(report);

  const outJson = strFlag(flags, "out-json");
  if (outJson) {
    const resolved = path.resolve(repoRoot, outJson);
    mkdirSync(path.dirname(resolved), { recursive: true });
    writeFileSync(resolved, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`Wrote JSON results to ${resolved}`);
  }

  const outMd = strFlag(flags, "out-md");
  if (outMd) {
    const resolved = path.resolve(repoRoot, outMd);
    mkdirSync(path.dirname(resolved), { recursive: true });
    writeFileSync(resolved, md, "utf8");
    console.log(`Wrote Markdown report to ${resolved}`);
  }

  if (!outMd) {
    console.log("\n" + md);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
