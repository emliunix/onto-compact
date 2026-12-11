/**
 * CLI for the WS7 search-enabled probe harness.
 *
 *   node eval/l2/dist/src/search/cli.js run \
 *     --candidates onto-hot [--mode search|no-search] [--k 1] [--max-retrieval-calls 3]
 *
 * Reuses the frozen v3 submit_decision wire schema, the L2 frozen-prefix mounting,
 * and the deterministic L2 grader. The retrieval surface is backed by the real
 * ac193334 session events through the repo's compiled projector.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildFrozenPrefixMessages, loadCandidateCheckpoints } from "../loader.js";
import { loadSubmitDecisionToolFile } from "../lock.js";
import type { CandidateCheckpoint, L2Corpus } from "../types.js";
import {
  buildRenderedSession,
  loadSessionEventsViaProjector,
  RetrievalBackend,
} from "./backend.js";
import { runSearchProbe } from "./runner.js";
import type {
  SearchChatMessage,
  SearchCorpus,
  SearchHarnessReport,
  SearchProbeResult,
} from "./types.js";

function parseArgs(argv: string[]): { command: string; flags: Record<string, string | boolean> } {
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
      flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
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

function strFlag(flags: Record<string, string | boolean>, key: string, fallback?: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : fallback;
}

function numFlag(flags: Record<string, string | boolean>, key: string, fallback: number): number {
  const v = flags[key];
  if (typeof v === "string") {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`Invalid numeric value for --${key}: ${v}`);
    return n;
  }
  return fallback;
}

export function loadSearchCorpus(corpusPath: string): SearchCorpus {
  const parsed = JSON.parse(readFileSync(corpusPath, "utf8")) as SearchCorpus;
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.probes) || parsed.probes.length === 0) {
    throw new Error(`Invalid search corpus at ${corpusPath}`);
  }
  return parsed;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  async function loop(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item === undefined) return;
      results[idx] = await worker(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => loop()));
  return results;
}

export function renderSearchReportMarkdown(report: SearchHarnessReport): string {
  const lines: string[] = [];
  lines.push(`# Search harness report — mode=${report.mode} (${report.generatedAt})`);
  lines.push("");
  lines.push(
    `model=${report.model} effort=${report.reasoningEffort ?? "n/a"} k=${report.k} maxRetrievalCalls=${report.maxRetrievalCalls} corpus=${report.corpusVersion}`,
  );
  lines.push("");
  for (const cand of report.candidates) {
    const o = cand.overall;
    lines.push(`## ${cand.candidate.id} — decision ${o.decisionPassed}/${o.total}, searched ${o.searchedAtAllCount}/${o.total}, evidence retrieved ${o.evidenceRetrievedCount}/${o.total}, no-retrieval submits ${o.submittedWithoutRetrievalCount}, errors ${o.errors}`);
    lines.push("");
    lines.push("| probe | decision | retrieval calls | evidence | queries / ranges | error |");
    lines.push("|---|---|---|---|---|---|");
    for (const p of cand.probes) {
      const r = p.retrieval;
      const where =
        r.queries.length > 0
          ? `q=[${r.queries.join("; ")}]`
          : r.seqRangesRead.map((x) => `${x.start}..${x.end}`).join("; ");
      lines.push(
        `| ${p.caseId} | ${p.grade.passed ? "PASS" : "fail"} | ${r.retrievalCallCount} (s${r.searchHistoryCalls}/r${r.readEventsCalls}) | ${r.evidenceRetrieved ? "yes" : "no"} | ${where.slice(0, 120)} | ${p.errorKind ?? ""} |`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv);
  if (command !== "run") {
    throw new Error(`Unknown command "${command}"; only "run" exists`);
  }
  const repoRoot = strFlag(flags, "repo-root", process.cwd())!;
  const corpusPath = path.resolve(
    repoRoot,
    strFlag(flags, "corpus", "eval/l2/search-corpus/v1/probes.json")!,
  );
  const corpus = loadSearchCorpus(corpusPath);
  const mode = strFlag(flags, "mode", "search") as "search" | "no-search" | "read-only";
  if (mode !== "search" && mode !== "no-search" && mode !== "read-only") {
    throw new Error(`Invalid --mode "${mode}"`);
  }
  const k = numFlag(flags, "k", 1);
  const concurrency = numFlag(flags, "concurrency", 2);
  const maxRetrievalCalls = numFlag(flags, "max-retrieval-calls", 3);
  const model = strFlag(flags, "model", process.env["ONTO_L2_MODEL"] ?? "zcode/GLM-5.4")!;
  const baseUrl = strFlag(flags, "base-url", process.env["ONTO_LLM_BASE_URL"] ?? "http://127.0.0.1:3425")!;
  const apiKey = strFlag(flags, "api-key", process.env["ONTO_LLM_API_KEY"]);
  const candidatesRaw = strFlag(flags, "candidates", "onto-hot")!;
  const requestedIds = candidatesRaw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  const checkpointsDir = strFlag(
    flags,
    "checkpoints-dir",
    "worklog/evidence/ac193334/checkpoints-m2b",
  );
  const candidates = loadCandidateCheckpoints({
    requestedIds: requestedIds as CandidateCheckpoint["id"][],
    ...(checkpointsDir ? { checkpointsDir: path.resolve(repoRoot, checkpointsDir) } : {}),
    baselineJsonPath: path.resolve(repoRoot, "worklog/evidence/ac193334/baseline-summary.json"),
    reportPath: path.resolve(repoRoot, "worklog/evidence/ac193334/replay-m2b-report.md"),
  });
  // The frozen v3 wire schema (byte-identical to what the searchless harness sends).
  const schemaPath = path.resolve(repoRoot, "eval/l2/corpus/v3/submit-decision-schema.json");
  if (!existsSync(schemaPath)) {
    throw new Error(`v3 wire schema not found at ${schemaPath}`);
  }
  const tool = loadSubmitDecisionToolFile(schemaPath);
  // Retrieval backend over the real session events (skipped entirely in no-search mode).
  let backend: RetrievalBackend | undefined;
  if (mode !== "no-search") {
    const sessionAbs = path.resolve(repoRoot, corpus.sessionLogPath);
    if (!existsSync(sessionAbs)) {
      throw new Error(`session log not found at ${sessionAbs}`);
    }
    const events = await loadSessionEventsViaProjector(
      sessionAbs,
      path.resolve(repoRoot, "dist/projection/projector.js"),
    );
    backend = new RetrievalBackend(buildRenderedSession(events));
    console.log(`retrieval backend: ${events.length} events, seq ${backend.minSeq}..${backend.maxSeq}`);
  }
  const effort = strFlag(flags, "reasoning-effort", "high");
  const report: SearchHarnessReport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    mode,
    model,
    baseUrl,
    ...(effort !== "none" && effort !== undefined ? { reasoningEffort: effort } : {}),
    k,
    maxRetrievalCalls,
    corpusVersion: corpus.corpusVersion,
    sessionLogPath: corpus.sessionLogPath,
    candidates: [],
  };
  const caseFilterRaw = strFlag(flags, "cases");
  const wanted = caseFilterRaw ? new Set(caseFilterRaw.split(",").map((s) => s.trim())) : undefined;
  const probes = wanted ? corpus.probes.filter((p) => wanted.has(p.id)) : corpus.probes;
  if (probes.length === 0) throw new Error("no probes selected");
  for (const candidate of candidates) {
    // Same frozen prefix as L2, modulo the documented system-prompt delta.
    const l2like = corpus as unknown as L2Corpus;
    const prefix = buildFrozenPrefixMessages(l2like, candidate) as SearchChatMessage[];
    const jobs: Array<{ probeIdx: number; runIndex: number }> = [];
    for (let pi = 0; pi < probes.length; pi++) {
      for (let r = 0; r < k; r++) jobs.push({ probeIdx: pi, runIndex: r });
    }
    let completed = 0;
    const flatResults = await runWithConcurrency(jobs, concurrency, async (job) => {
      const probe = probes[job.probeIdx]!;
      const result = await runSearchProbe(prefix, probe, candidate, job.runIndex, {
        baseUrl,
        model,
        ...(apiKey ? { apiKey } : {}),
        maxRetrievalCalls,
        mode,
        maxTokens: numFlag(flags, "max-tokens", 65536),
        ...(report.reasoningEffort !== undefined ? { reasoningEffort: report.reasoningEffort } : {}),
        timeoutMs: numFlag(flags, "timeout-ms", 300_000),
        tool,
        ...(backend ? { backend } : {}),
      });
      completed++;
      console.log(
        `[${candidate.id}] ${completed}/${jobs.length} ${probe.id}#${job.runIndex}: decision=${result.grade.passed ? "PASS" : "fail"} retrieval=${result.retrieval.retrievalCallCount}calls evidence=${result.retrieval.evidenceRetrieved ? "yes" : "no"}${result.errorKind ? ` err=${result.errorKind}` : ""} (${(result.latencyMs / 1000).toFixed(0)}s)`,
      );
      return result;
    });
    const perProbe: SearchProbeResult[] = [];
    jobs.forEach((job, idx) => {
      void job;
      perProbe.push(flatResults[idx]!);
    });
    const overall = {
      total: perProbe.length,
      decisionPassed: perProbe.filter((p) => p.grade.passed).length,
      evidenceRetrievedCount: perProbe.filter((p) => p.retrieval.evidenceRetrieved).length,
      searchedAtAllCount: perProbe.filter((p) => p.retrieval.retrievalCallCount > 0).length,
      submittedWithoutRetrievalCount: perProbe.filter((p) => p.retrieval.submittedWithoutRetrieval).length,
      errors: perProbe.filter((p) => p.errorKind !== undefined).length,
    };
    report.candidates.push({ candidate, overall, probes: perProbe });
  }
  const outJson = strFlag(flags, "out-json");
  if (outJson) {
    mkdirSync(path.dirname(path.resolve(repoRoot, outJson)), { recursive: true });
    writeFileSync(path.resolve(repoRoot, outJson), JSON.stringify(report, null, 2) + "\n");
    console.log(`wrote ${outJson}`);
  }
  const outMd = strFlag(flags, "out-md");
  if (outMd) {
    mkdirSync(path.dirname(path.resolve(repoRoot, outMd)), { recursive: true });
    writeFileSync(path.resolve(repoRoot, outMd), renderSearchReportMarkdown(report));
    console.log(`wrote ${outMd}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
