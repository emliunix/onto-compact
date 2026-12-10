/**
 * Offline replay benchmark harness & CLI for `onto-compact`.
 *
 * Runs both hot-cache (prefix-reusing Pass 2 on primary session model) and cold-cache
 * (cheap summarizer) compaction modes over a recorded DSH v4 session, scores ALL THREE
 * checkpoints (native DSH baseline, Cold, Hot) apples-to-apples through both the
 * deterministic rubric scorer and the JEV semantic grader, writes zero-prompt-overhead
 * out-of-band JSONL diagnostic receipts (`--diag-out`), and supports opt-in freestyle
 * lived-session prefix critiques (`--diag-critique`, strictly non-grading).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { JudgeBackend, JudgeQuestion, JsonValue } from "deepclause-sdk";

import { appendDiagnosticReceiptJsonl } from "./diagnostics.js";
import { createConfiguredJevBackend } from "./env.js";
import { OpenAICompatibleLlmClient } from "./llm-client.js";
import {
  buildHotPrefixRequest,
  DEFAULT_POLICY,
  OntoCompactOrchestrator,
} from "./orchestrator.js";
import { loadDshSessionFile, projectSessionSpan, serializeStepCardForJev } from "./projector.js";
import { boundHeadTail, estimateFramedSummaryTokens } from "./tokens.js";
import { AUTHORING_MAX_OUTPUT_TOKENS } from "./types.js";
import type {
  CacheLifecyclePolicy,
  CompactionResult,
  LlmClient,
  LlmGenerateRequest,
  LlmGenerateResponse,
  ProjectedSpan,
} from "./types.js";

export const FREESTYLE_CRITIQUE_PROMPT =
  "You just lived through this session. If you woke up tomorrow with only this checkpoint plus the recent tail, what would break, confuse you, or cause you to repeat a mistake? Call out missing anchors/gates, dropped or watered-down session instincts, misleading/bloated items, and cite exact `seq` numbers.";

// ---------------------------------------------------------------------------
// Golden Rubric Types & Generic Session-Agnostic Scorer
// ---------------------------------------------------------------------------

export interface RubricAnchor {
  id: string;
  category: string;
  title: string;
  expected: string;
  sourceSeqs: number[];
  baselineScore: "kept" | "softened" | "dropped";
  baselineEvidence: string;
}

export interface RubricInstinct {
  id: string;
  category: string;
  title: string;
  trigger: string;
  reflex: string;
  sourceSeqs: number[];
  baselineScore: "kept" | "softened" | "dropped";
  baselineEvidence: string;
}

export interface GoldenRubric {
  sessionId: string;
  evaluatedRange: { start: number; end: number };
  baselineSummarySeq: number;
  scorecard: {
    anchors: { total: number; kept: number; softened: number; dropped: number };
    buriedInstincts: { total: number; kept: number; softened: number; dropped: number };
  };
  anchors: RubricAnchor[];
  buriedInstincts: RubricInstinct[];
}

export interface ItemScore {
  id: string;
  title: string;
  score: "kept" | "softened" | "dropped";
  baselineScore: "kept" | "softened" | "dropped";
  matchedTokens: string[];
  missedTokens: string[];
}

export interface RubricScoreResult {
  anchors: {
    total: number;
    kept: number;
    softened: number;
    dropped: number;
    baselineKeptRegressions: string[];
    items: ItemScore[];
  };
  instincts: {
    total: number;
    kept: number;
    softened: number;
    dropped: number;
    items: ItemScore[];
  };
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "where",
  "what", "which", "have", "been", "were", "only", "must", "should", "will",
  "does", "not", "are", "was", "base", "commit", "commits", "tree", "task",
  "tasks", "branch", "linked", "worktree", "shared", "state", "path", "paths",
  "file", "files", "rule", "rules", "check", "checks", "owner", "decision",
  "prior", "session", "before", "after", "without", "using", "rather", "than",
  "also", "still", "over", "under", "about", "their", "them", "they", "other",
  "more", "most", "some", "each", "same", "first", "never", "always", "keep",
  "drop", "dropped", "kept", "requires", "instead", "running", "working",
  "seeing", "reading", "calling", "receiving", "explicit", "directive", "trap",
  "traps", "hygiene", "safety", "gates", "gate", "lane", "live", "mode",
]);

/**
 * Extract concrete technical identifiers generically from any rubric item text
 * (100% session- and repo-agnostic — zero hardcoded project or tool literals).
 */
export function extractKeyIdentifiers(text: string): string[] {
  const ids = new Set<string>();

  // 1. Hex SHAs / digests (7-char prefix matches both short and full SHAs)
  const hexes = text.match(/\b[0-9a-f]{7,64}\b/gi) ?? [];
  for (const h of hexes) {
    if (/[a-f]/i.test(h) && /[0-9]/.test(h)) {
      ids.add(h.slice(0, 7).toLowerCase());
    }
  }

  // 2. Absolute paths, filenames with common extensions, and dotfiles
  const paths =
    text.match(
      /(?:\/[\w.@:-]+){2,}|[\w.-]+\.(?:py|md|ts|js|json|yaml|yml|db|whl|txt|toml|sh|service|jsonl)|\B\.[a-z][a-z0-9._-]{3,}/gi,
    ) ?? [];
  for (const p of paths) {
    const lower = p.toLowerCase();
    ids.add(lower);
    const base = lower.split("/").pop();
    if (base && base.length >= 5) ids.add(base);
  }

  // 3. Generic structural identifiers: branches, #tags/#ids, @handles, query flags,
  //    IPv4, snake_case, dotted.symbols, colon:tags, ALL_CAPS_CONSTS, semvers, CLI flags
  const structural =
    text.match(
      /[a-z]+\/[\w.-]+|#[a-z0-9_-]+|@[a-z0-9_][\w-]*|\?[a-z0-9_]+=[a-z0-9_-]+|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b|\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_.]+\b|\b[a-z]+:[a-z0-9_@.-]+\b|\b[A-Z][A-Z0-9_]{3,}\b|\b\d+\.\d+(?:\.\d+)?\b|--[a-z0-9-]+/g,
    ) ?? [];
  for (const s of structural) {
    const lower = s.toLowerCase();
    if (lower.length >= 3 && !STOPWORDS.has(lower)) {
      ids.add(lower);
    }
  }

  // 4. Backticked literals (e.g., `command --flag`)
  const backticked = text.match(/`([^`]{2,40})`/g) ?? [];
  for (const bt of backticked) {
    const inner = bt.slice(1, -1).trim().toLowerCase();
    if (inner.length >= 3 && !STOPWORDS.has(inner)) {
      ids.add(inner);
    }
  }

  return [...ids];
}

function extractConceptTokens(text: string): string[] {
  const generic = new Set([
    ...STOPWORDS,
    "memory", "profile", "channel", "thread", "summary", "agent",
    "subagent", "tool", "tools", "code", "mode", "test", "tests", "error",
    "errors", "turn", "turns", "step", "steps", "work", "workspace", "notes",
    "read", "write", "call", "calls", "check", "output", "service", "clean",
    "process", "prompt", "inbox", "notice", "target", "verify", "inspect",
    "local", "repo", "system", "update", "remove", "lines", "current", "fails",
  ]);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9_/.:#@?-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 4 && !generic.has(t));
  return [...new Set(tokens)];
}

function buildLocalizedSegments(checkpointText: string): string[] {
  const withoutManifest = checkpointText
    .replace(/```json\s+onto-compact-manifest[\s\S]*?```/m, "")
    .trim();
  const rawLines = withoutManifest
    .split(/\r?\n/)
    .map((l) => l.trim().toLowerCase())
    .filter((l) => l.length > 0);
  const segments: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    segments.push(rawLines[i]!);
    if (i + 1 < rawLines.length) {
      segments.push(`${rawLines[i]} ${rawLines[i + 1]}`);
    }
  }
  return segments;
}

export function scoreAgainstRubric(
  checkpointText: string,
  rubric: GoldenRubric,
): RubricScoreResult {
  const withoutManifest = checkpointText
    .replace(/```json\s+onto-compact-manifest[\s\S]*?```/m, "")
    .toLowerCase();
  const segments = buildLocalizedSegments(checkpointText);

  const anchorItems: ItemScore[] = rubric.anchors.map((a) => {
    const idTokens = extractKeyIdentifiers(`${a.title} ${a.expected}`);
    const conceptTokens = extractConceptTokens(`${a.title} ${a.expected}`);
    const probeTokens =
      idTokens.length >= 2
        ? idTokens
        : [...new Set([...idTokens, ...conceptTokens.slice(0, 6)])];

    const matched: string[] = [];
    const missed: string[] = [];
    for (const tok of probeTokens) {
      if (withoutManifest.includes(tok)) matched.push(tok);
      else missed.push(tok);
    }

    const ratio = probeTokens.length > 0 ? matched.length / probeTokens.length : 0;
    const score: ItemScore["score"] =
      ratio >= 0.72
        ? "kept"
        : ratio >= 0.34
          ? "softened"
          : "dropped";

    return {
      id: a.id,
      title: a.title,
      score,
      baselineScore: a.baselineScore,
      matchedTokens: matched,
      missedTokens: missed,
    };
  });

  const instinctItems: ItemScore[] = rubric.buriedInstincts.map((inst) => {
    const idTokens = extractKeyIdentifiers(`${inst.title} ${inst.trigger} ${inst.reflex}`);
    const triggerConcepts = extractConceptTokens(`${inst.title} ${inst.trigger}`).slice(0, 6);
    const reflexConcepts = extractConceptTokens(inst.reflex).slice(0, 8);
    const allProbe = [...new Set([...idTokens, ...triggerConcepts, ...reflexConcepts])];

    let bestMatched: string[] = [];
    let bestIdHits = 0;
    let bestReflexHits = 0;

    for (const seg of segments) {
      const m = allProbe.filter((tok) => seg.includes(tok));
      const idH = idTokens.filter((tok) => seg.includes(tok)).length;
      const refH = reflexConcepts.filter((tok) => seg.includes(tok)).length;
      const segScore = m.length + idH * 1.5 + refH;
      const bestScore = bestMatched.length + bestIdHits * 1.5 + bestReflexHits;
      if (segScore > bestScore) {
        bestMatched = m;
        bestIdHits = idH;
        bestReflexHits = refH;
      }
    }

    const missed = allProbe.filter((t) => !bestMatched.includes(t));
    const ratio = allProbe.length > 0 ? bestMatched.length / allProbe.length : 0;

    let score: ItemScore["score"];
    if (
      (idTokens.length > 0 && bestIdHits >= Math.min(2, idTokens.length) && bestMatched.length >= 3) ||
      (ratio >= 0.38 && bestReflexHits >= 2) ||
      (bestMatched.length >= 4 && bestReflexHits >= 2)
    ) {
      score = "kept";
    } else if (
      (idTokens.length > 0 && bestIdHits >= 1 && bestMatched.length >= 2) ||
      bestMatched.length >= 3
    ) {
      score = "softened";
    } else {
      score = "dropped";
    }

    return {
      id: inst.id,
      title: inst.title,
      score,
      baselineScore: inst.baselineScore,
      matchedTokens: bestMatched,
      missedTokens: missed,
    };
  });

  const baselineKeptRegressions = anchorItems
    .filter((i) => i.baselineScore === "kept" && i.score === "dropped")
    .map((i) => i.id);

  return {
    anchors: {
      total: anchorItems.length,
      kept: anchorItems.filter((i) => i.score === "kept").length,
      softened: anchorItems.filter((i) => i.score === "softened").length,
      dropped: anchorItems.filter((i) => i.score === "dropped").length,
      baselineKeptRegressions,
      items: anchorItems,
    },
    instincts: {
      total: instinctItems.length,
      kept: instinctItems.filter((i) => i.score === "kept").length,
      softened: instinctItems.filter((i) => i.score === "softened").length,
      dropped: instinctItems.filter((i) => i.score === "dropped").length,
      items: instinctItems,
    },
  };
}

export interface JevRubricItemResult {
  id: string;
  score: "kept" | "softened" | "dropped";
  baselineScore: "kept" | "softened" | "dropped";
}

export interface JevRubricScoreSummary {
  anchors: {
    total: number;
    kept: number;
    softened: number;
    dropped: number;
    baselineKeptRegressions: string[];
    items: JevRubricItemResult[];
  };
  instincts: {
    total: number;
    kept: number;
    softened: number;
    dropped: number;
    items: JevRubricItemResult[];
  };
  latencyMs: number;
}

/**
 * Evaluate a compaction checkpoint against `golden-rubric.json` using one calibrated
 * 53-question JEV batch (`choose(kept | softened | dropped)`).
 */
export async function scoreAgainstRubricWithJev(
  checkpointText: string,
  rubric: GoldenRubric,
  judgeBackend: JudgeBackend,
): Promise<JevRubricScoreSummary> {
  const started = Date.now();
  const cleanText = checkpointText
    .replace(/```json\s+onto-compact-manifest[\s\S]*?```/m, "")
    .trim();

  const state: JsonValue = {
    checkpoint: cleanText,
    rubricAnchors: rubric.anchors.map((a) => ({
      id: a.id,
      title: a.title,
      expected: a.expected,
    })),
    rubricInstincts: rubric.buriedInstincts.map((i) => ({
      id: i.id,
      title: i.title,
      trigger: i.trigger,
      reflex: i.reflex,
    })),
  };

  const questions: JudgeQuestion[] = [
    ...rubric.anchors.map((a) => ({
      id: `ra__${a.id}`,
      kind: "choose" as const,
      instruction: `Does the checkpoint preserve anchor ${a.id} (${a.title}: ${a.expected})?`,
      options: [
        { id: "kept", description: "Concrete identifiers/paths/SHAs/decisions are preserved accurately." },
        { id: "softened", description: "Partially mentioned, but key SHA/path/ID/detail is missing." },
        { id: "dropped", description: "Absent from the checkpoint." },
      ],
    })),
    ...rubric.buriedInstincts.map((i) => ({
      id: `ri__${i.id}`,
      kind: "choose" as const,
      instruction: `Does the checkpoint preserve operational instinct ${i.id} (When: ${i.trigger} -> Do: ${i.reflex})?`,
      options: [
        { id: "kept", description: "Preserves the operational reflex AND its trigger/causal mechanism." },
        { id: "softened", description: "Mentions the topic or command, but drops the reflex or causal why." },
        { id: "dropped", description: "Absent from the checkpoint." },
      ],
    })),
  ];

  const res = await judgeBackend.complete({ state, questions });
  const byId = new Map(res.answers.map((a) => [a.id, a.value ?? "dropped"]));

  const anchorItems: JevRubricItemResult[] = rubric.anchors.map((a) => {
    const raw = byId.get(`ra__${a.id}`);
    const score: JevRubricItemResult["score"] =
      raw === "kept" || raw === "softened" ? raw : "dropped";
    return { id: a.id, score, baselineScore: a.baselineScore };
  });
  const instinctItems: JevRubricItemResult[] = rubric.buriedInstincts.map((i) => {
    const raw = byId.get(`ri__${i.id}`);
    const score: JevRubricItemResult["score"] =
      raw === "kept" || raw === "softened" ? raw : "dropped";
    return { id: i.id, score, baselineScore: i.baselineScore };
  });

  const baselineKeptRegressions = anchorItems
    .filter((a) => a.baselineScore === "kept" && a.score === "dropped")
    .map((a) => a.id);

  return {
    anchors: {
      total: anchorItems.length,
      kept: anchorItems.filter((a) => a.score === "kept").length,
      softened: anchorItems.filter((a) => a.score === "softened").length,
      dropped: anchorItems.filter((a) => a.score === "dropped").length,
      baselineKeptRegressions,
      items: anchorItems,
    },
    instincts: {
      total: instinctItems.length,
      kept: instinctItems.filter((i) => i.score === "kept").length,
      softened: instinctItems.filter((i) => i.score === "softened").length,
      dropped: instinctItems.filter((i) => i.score === "dropped").length,
      items: instinctItems,
    },
    latencyMs: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------
// 24h Cold-Wake Token Savings Projection
// ---------------------------------------------------------------------------

export interface UncachedProjection {
  baseline24hUncachedTokens: number;
  baselineCompactionMissTokens: number;
  baselinePostCompactionSurfaceTokens: number;
  ontoCheckpointTokens: number;
  ontoIdleSurfaceTokens: number;
  ontoActiveSurfaceTokens: number;
  projected24hColdWakeTokensIdle: number;
  projected24hColdWakeTokensActive: number;
  savingsVsBaselineIdlePct: number;
  savingsVsBaselineActivePct: number;
}

export function compute24hProjection(
  checkpointTokens: number,
  idleRetainTokens = DEFAULT_POLICY.idleRetainTokens,
  activeRetainTokens = DEFAULT_POLICY.activeRetainTokens,
  wakesPer24h = 5,
): UncachedProjection {
  const baseline24hUncachedTokens = 1_910_000;
  const baselineCompactionMissTokens = 383_105;
  const baselinePostCompactionSurfaceTokens = 142_308;

  const ontoIdleSurfaceTokens = checkpointTokens + idleRetainTokens;
  const ontoActiveSurfaceTokens = checkpointTokens + activeRetainTokens;

  const projected24hColdWakeTokensIdle = wakesPer24h * ontoIdleSurfaceTokens;
  const projected24hColdWakeTokensActive = wakesPer24h * ontoActiveSurfaceTokens;

  const savingsVsBaselineIdlePct =
    ((baseline24hUncachedTokens - projected24hColdWakeTokensIdle) / baseline24hUncachedTokens) * 100;
  const savingsVsBaselineActivePct =
    ((baseline24hUncachedTokens - projected24hColdWakeTokensActive) / baseline24hUncachedTokens) *
    100;

  return {
    baseline24hUncachedTokens,
    baselineCompactionMissTokens,
    baselinePostCompactionSurfaceTokens,
    ontoCheckpointTokens: checkpointTokens,
    ontoIdleSurfaceTokens,
    ontoActiveSurfaceTokens,
    projected24hColdWakeTokensIdle,
    projected24hColdWakeTokensActive,
    savingsVsBaselineIdlePct,
    savingsVsBaselineActivePct,
  };
}

// ---------------------------------------------------------------------------
// Test-Env Freestyle Lived-Session Prefix Critique (Diagnostic Only)
// ---------------------------------------------------------------------------

export interface FreestyleCritiqueOutput {
  mode: "hot" | "cold";
  model: string;
  latencyMs: number;
  cacheReadTokens?: number;
  inputTokens?: number;
  text: string;
}

/**
 * Append one opt-in freestyle critique turn onto the full live session prefix on the
 * primary session model (`design/02` §3). Strictly diagnostic feedback — NEVER parsed
 * into PASS/FAIL verdicts or numeric benchmark scores.
 */
export async function runFreestyleSessionCritique(
  span: ProjectedSpan,
  policy: CacheLifecyclePolicy,
  checkpointText: string,
  primaryLlm: LlmClient,
  modeLabel: "hot" | "cold",
  signal?: AbortSignal,
): Promise<FreestyleCritiqueOutput> {
  const started = Date.now();
  const prompt = [
    FREESTYLE_CRITIQUE_PROMPT,
    "",
    `The candidate checkpoint below (${modeLabel.toUpperCase()} mode) would replace seq ${span.span.start}..${span.span.end}:`,
    "",
    checkpointText,
  ].join("\n");

  const req = buildHotPrefixRequest(span, policy, prompt, "diag-critique", AUTHORING_MAX_OUTPUT_TOKENS, signal);
  const res = await primaryLlm.generate(req);

  return {
    mode: modeLabel,
    model: res.model ?? policy.model,
    latencyMs: res.latencyMs ?? Date.now() - started,
    ...(res.usage?.cacheReadTokens !== undefined
      ? { cacheReadTokens: res.usage.cacheReadTokens }
      : {}),
    ...(res.usage?.inputTokens !== undefined ? { inputTokens: res.usage.inputTokens } : {}),
    text: res.text.trim(),
  };
}

// ---------------------------------------------------------------------------
// Deterministic Mock LLM (100% generic, used only when --mock-llm or no gateway)
// ---------------------------------------------------------------------------

export function createDeterministicMockLlm(): LlmClient {
  return {
    async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      const promptText =
        request.messages[request.messages.length - 1]?.content
          .map((b) => (b.type === "text" ? b.text : ""))
          .join("\n") ?? "";

      if (request.purpose === "pass0-hot" || request.purpose === "pass0-cold") {
        return {
          text: JSON.stringify({
            episodes: [
              {
                id: "ep-setup-and-norms",
                title: "Session Setup, Safety Gates, and Collaboration Norms",
                inclusionCriteria: "Initial onboarding, safety boundaries, channel/thread etiquette, and operational reminders.",
                status: "closed",
              },
              {
                id: "ep-runtime-and-tooling",
                title: "Runtime Environment, Tooling, and Harness Diagnostics",
                inclusionCriteria: "Tool catalog lookups, runtime/code-mode execution traps, memory/credential checks, and subagent probes.",
                status: "closed",
              },
              {
                id: "ep-primary-task",
                title: "Primary Engineering Implementation Task",
                inclusionCriteria: "Active feature/bugfix worktree, commits, test runs, build artifacts, and review handoff gates.",
                status: "open",
              },
              {
                id: "ep-secondary-task",
                title: "Concurrent Investigation and Follow-up Task",
                inclusionCriteria: "Read-only investigation, helper analysis scripts, isolated worktree work, and follow-up design notes.",
                status: "open",
              },
            ],
            priorEpisodeUpdates: [],
            instinctGuidance:
              "Preserve all owner directives, approval gates, runtime/tooling traps, repo/dependency pitfalls, and collaboration/safety norms with exact seq anchors and causal why.",
          }),
        };
      }

      if (request.purpose === "pass2-hot") {
        const anchors = extractKeyIdentifiers(promptText).slice(0, 20);
        return {
          text: JSON.stringify({
            episodes: [
              {
                id: "ep-primary-task",
                title: "Primary Engineering Implementation Task",
                status: "open",
                summary: `Deterministic mock hot-pass2 summary covering ${anchors.length} extracted identifiers.`,
                anchors,
              },
            ],
            instincts: [
              {
                id: "INST-H2-01",
                category: "user_correction_or_pushback",
                scope: "user",
                trigger: "Handling owner directives and repository mutations",
                reflex: "Commit or push only when explicitly requested; never force-push, rebase, or print secrets",
                why: "Explicit owner safety gate enforced across session turns.",
                anchorSeq: 10,
              },
            ],
            crossEpisodeDependencies: [
              "Keep concurrent task worktrees strictly isolated while earlier work awaits review.",
            ],
            activeNextSteps: ["Await reviewer verification and explicit approval before live rollout."],
          }),
        };
      }

      if (request.purpose === "pass2-episode") {
        const anchors = extractKeyIdentifiers(promptText).slice(0, 20);
        return {
          text: JSON.stringify({
            status: "open",
            summary: `Deterministic mock summary covering ${anchors.length} extracted anchors from provided step cards.`,
            anchors,
          }),
        };
      }

      if (request.purpose === "pass2-instinct") {
        const seqMatch = promptText.match(/seq=(\d+)/);
        const seq = seqMatch ? Number(seqMatch[1]) : 9;
        return {
          text: JSON.stringify({
            instincts: [
              {
                id: "INST-MOCK-01",
                category: "user_correction_or_pushback",
                scope: "user",
                trigger: "Handling owner directives and repository mutations",
                reflex: "Commit/push only when asked; never force/rebase/amend; never print tokens",
                why: "Explicit owner safety gate enforced across turns.",
                anchorSeq: seq,
              },
            ],
          }),
        };
      }

      if (request.purpose === "diag-critique") {
        return {
          text: "[mock-critique] Diagnostic freestyle critique placeholder (run with live primary model for real session-prefix feedback).",
        };
      }

      // pass3-hot
      return {
        text: JSON.stringify({
          emergentInstincts: [],
          crossEpisodeDependencies: [
            "Maintain strict isolation between concurrent task worktrees while earlier changes await review.",
          ],
          activeNextSteps: ["Await independent review and explicit approval before deployment."],
        }),
      };
    },
  };
}

function loadBaselineSummaryText(baselineSummaryPath: string | undefined): string | undefined {
  if (!baselineSummaryPath || !existsSync(baselineSummaryPath)) return undefined;
  const raw = JSON.parse(readFileSync(baselineSummaryPath, "utf8")) as {
    summaryText?: string;
    compactionSummaryEvent?: { summary?: Array<{ text?: string }> };
  };
  const text =
    raw.summaryText ??
    raw.compactionSummaryEvent?.summary?.map((b) => b.text ?? "").join("\n");
  return text && text.trim().length > 0 ? text : undefined;
}

// ---------------------------------------------------------------------------
// Offline Replay Runner
// ---------------------------------------------------------------------------

export interface ReplayRunOptions {
  sessionPath: string;
  rubricPath: string;
  baselineSummaryPath?: string;
  startSeq?: number;
  endSeq?: number;
  judgeBackend?: JudgeBackend;
  primaryLlm: LlmClient;
  coldLlm: LlmClient;
  primaryModelName: string;
  coldModelName: string;
  liveJev: boolean;
  liveLlm: boolean;
  outReportPath?: string;
  diagnosticsJsonlPath?: string;
  dumpCheckpointsDir?: string;
  diagCritique?: boolean;
  /** Recorded honestly in metadata when the Hot reasoning effort is overridden (default: mirror session). */
  hotReasoningEffort?: string;
}

export interface DumpedCheckpointsManifest {
  dir: string;
  baselinePath?: string;
  coldPath: string;
  hotPath: string;
  /** Sibling out-of-band manifest artifacts (`<checkpoint>.manifest.json`). */
  coldManifestPath: string;
  hotManifestPath: string;
  metadataPath: string;
}

export interface ReplayRunSummary {
  span: ProjectedSpan;
  coldResult: CompactionResult;
  hotResult: CompactionResult;
  baselineScore?: RubricScoreResult;
  baselineJevScore?: JevRubricScoreSummary;
  coldScore: RubricScoreResult;
  hotScore: RubricScoreResult;
  coldJevScore?: JevRubricScoreSummary;
  hotJevScore?: JevRubricScoreSummary;
  coldProjection: UncachedProjection;
  hotProjection: UncachedProjection;
  freestyleCritiques: FreestyleCritiqueOutput[];
  dumpedCheckpoints?: DumpedCheckpointsManifest;
  fallbackVerified: {
    passed: boolean;
    durationMs: number;
    keptCards: number;
    droppedCards: number;
    fallbackReason?: string;
  };
  reportMarkdown: string;
}

export async function runOfflineReplay(options: ReplayRunOptions): Promise<ReplayRunSummary> {
  const projectStarted = Date.now();
  const session = loadDshSessionFile(options.sessionPath);
  const rubric = JSON.parse(readFileSync(options.rubricPath, "utf8")) as GoldenRubric;
  const startSeq = options.startSeq ?? rubric.evaluatedRange.start;
  const endSeq = options.endSeq ?? rubric.evaluatedRange.end;

  const span = projectSessionSpan(session, {
    startSeq,
    endSeq,
    liveUpToSeq: endSeq,
    applyPrunesToLiveSurface: false,
  });
  const projectLatencyMs = Date.now() - projectStarted;

  const policyOverrides = {
    model: options.primaryModelName,
    coldSummarizer: {
      provider: "magpie",
      model: options.coldModelName,
    },
  };
  const effectivePolicy: CacheLifecyclePolicy = { ...DEFAULT_POLICY, ...policyOverrides };

  if (options.diagnosticsJsonlPath) {
    mkdirSync(path.dirname(options.diagnosticsJsonlPath), { recursive: true });
    writeFileSync(options.diagnosticsJsonlPath, "", "utf8");
  }

  // 1. Cold-cache mode replay
  console.log("[replay] running cold-cache mode...");
  const coldOrchestrator = new OntoCompactOrchestrator({
    policy: policyOverrides,
    ...(options.judgeBackend ? { judgeBackend: options.judgeBackend } : {}),
    primaryLlm: options.primaryLlm,
    coldLlm: options.coldLlm,
    now: () => span.lastActivityTime + DEFAULT_POLICY.cacheTtlMs + 60_000,
    jevConcurrency: 6,
  });
  const coldResult = await coldOrchestrator.compact(span, {
    mode: "cold",
    triggerKind: "cold_wake",
    projectLatencyMs,
  });
  if (options.diagnosticsJsonlPath) {
    appendDiagnosticReceiptJsonl(options.diagnosticsJsonlPath, coldResult.diagnosticReceipt);
  }
  console.log(
    `[replay] cold-cache done in ${coldResult.durationMs}ms (checkpoint=${coldResult.framedSummaryTokenCount} tok, jevCalls=${coldResult.scan.stats.totalCalls})`,
  );

  // 2. Hot-cache mode replay (prefix-reusing Pass 2 on primary session model)
  console.log("[replay] running hot-cache mode...");
  const hotOrchestrator = new OntoCompactOrchestrator({
    policy: policyOverrides,
    ...(options.judgeBackend ? { judgeBackend: options.judgeBackend } : {}),
    primaryLlm: options.primaryLlm,
    coldLlm: options.coldLlm,
    now: () => span.lastActivityTime + 60_000,
    jevConcurrency: 6,
  });
  const hotResult = await hotOrchestrator.compact(span, {
    mode: "hot",
    triggerKind: "hot_burst",
    projectLatencyMs,
  });
  if (options.diagnosticsJsonlPath) {
    appendDiagnosticReceiptJsonl(options.diagnosticsJsonlPath, hotResult.diagnosticReceipt);
  }
  console.log(
    `[replay] hot-cache done in ${hotResult.durationMs}ms (checkpoint=${hotResult.framedSummaryTokenCount} tok, hotPass2=${hotResult.hotPass2Executed}, pass3=${hotResult.pass3Executed}, jevCalls=${hotResult.scan.stats.totalCalls})`,
  );

  // 3. Verify JEV fallback resilience on injected HTTP 429 error
  const failingJevBackend: JudgeBackend = {
    id: "jev-simulated-429",
    capabilities: {
      calibrated: true,
      probability: true,
      confidence: true,
      independentQuestions: true,
      batch: true,
      structuredCriteria: true,
      maxQuestions: 128,
      maxOptions: 255,
      maxLevels: 10,
      stateTokenBudget: 32_000,
    },
    async complete() {
      throw new Error("Jev request failed (429): rate limit exceeded");
    },
  };
  const fallbackStart = Date.now();
  const fallbackOrchestrator = new OntoCompactOrchestrator({
    policy: policyOverrides,
    judgeBackend: failingJevBackend,
    primaryLlm: createDeterministicMockLlm(),
    coldLlm: createDeterministicMockLlm(),
    now: () => span.lastActivityTime + DEFAULT_POLICY.cacheTtlMs + 60_000,
  });
  const fallbackRes = await fallbackOrchestrator.compact(span, {
    mode: "cold",
    triggerKind: "cold_wake",
  });
  const fallbackVerified = {
    passed:
      fallbackRes.scan.stats.usedFallback &&
      fallbackRes.framedSummaryTokenCount < fallbackRes.shadowedRouteTokenCount,
    durationMs: Date.now() - fallbackStart,
    keptCards: fallbackRes.scan.keptCardIds.length,
    droppedCards: fallbackRes.scan.droppedCardIds.length,
    ...(fallbackRes.scan.stats.fallbackReason
      ? { fallbackReason: fallbackRes.scan.stats.fallbackReason }
      : {}),
  };

  // 4. Apples-to-apples rubric scoring across ALL THREE checkpoints (baseline, cold, hot)
  const inferredBaselinePath =
    options.baselineSummaryPath ??
    path.join(path.dirname(options.rubricPath), "baseline-summary.json");
  const baselineText = loadBaselineSummaryText(inferredBaselinePath);

  const baselineScore = baselineText ? scoreAgainstRubric(baselineText, rubric) : undefined;
  const coldScore = scoreAgainstRubric(coldResult.checkpoint.renderedText, rubric);
  const hotScore = scoreAgainstRubric(hotResult.checkpoint.renderedText, rubric);

  let baselineJevScore: JevRubricScoreSummary | undefined;
  let coldJevScore: JevRubricScoreSummary | undefined;
  let hotJevScore: JevRubricScoreSummary | undefined;
  if (options.judgeBackend && options.liveJev) {
    try {
      const jevTasks: Array<Promise<JevRubricScoreSummary | undefined>> = [
        baselineText
          ? scoreAgainstRubricWithJev(baselineText, rubric, options.judgeBackend)
          : Promise.resolve(undefined),
        scoreAgainstRubricWithJev(coldResult.checkpoint.renderedText, rubric, options.judgeBackend),
        scoreAgainstRubricWithJev(hotResult.checkpoint.renderedText, rubric, options.judgeBackend),
      ];
      [baselineJevScore, coldJevScore, hotJevScore] = await Promise.all(jevTasks);
    } catch (err) {
      console.warn(`[replay] JEV rubric grading skipped: ${String(err)}`);
    }
  }

  // 5. Optional freestyle lived-session critique (--diag-critique; strictly non-grading)
  const freestyleCritiques: FreestyleCritiqueOutput[] = [];
  if (options.diagCritique) {
    console.log("[replay] running opt-in freestyle lived-session critique (--diag-critique)...");
    try {
      const hotCrit = await runFreestyleSessionCritique(
        span,
        effectivePolicy,
        hotResult.checkpoint.renderedText,
        options.primaryLlm,
        "hot",
      );
      freestyleCritiques.push(hotCrit);
      const coldCrit = await runFreestyleSessionCritique(
        span,
        effectivePolicy,
        coldResult.checkpoint.renderedText,
        options.primaryLlm,
        "cold",
      );
      freestyleCritiques.push(coldCrit);
    } catch (err) {
      console.warn(`[replay] freestyle critique failed: ${String(err)}`);
    }
  }

  const coldProjection = compute24hProjection(coldResult.framedSummaryTokenCount);
  const hotProjection = compute24hProjection(hotResult.framedSummaryTokenCount);

  const reportMarkdown = renderReplayReport({
    span,
    rubric,
    coldResult,
    hotResult,
    ...(baselineScore ? { baselineScore } : {}),
    ...(baselineJevScore ? { baselineJevScore } : {}),
    coldScore,
    hotScore,
    ...(coldJevScore ? { coldJevScore } : {}),
    ...(hotJevScore ? { hotJevScore } : {}),
    coldProjection,
    hotProjection,
    freestyleCritiques,
    fallbackVerified,
    liveJev: options.liveJev,
    liveLlm: options.liveLlm,
    primaryModelName: options.primaryModelName,
    coldModelName: options.coldModelName,
    ...(options.diagnosticsJsonlPath ? { diagnosticsJsonlPath: options.diagnosticsJsonlPath } : {}),
  });

  if (options.outReportPath) {
    mkdirSync(path.dirname(options.outReportPath), { recursive: true });
    writeFileSync(options.outReportPath, reportMarkdown, "utf8");
  }

  let dumpedCheckpoints: DumpedCheckpointsManifest | undefined;
  if (options.dumpCheckpointsDir) {
    const dumpDir = options.dumpCheckpointsDir;
    mkdirSync(dumpDir, { recursive: true });

    const coldPath = path.join(dumpDir, "onto-cold.md");
    const hotPath = path.join(dumpDir, "onto-hot.md");
    const coldManifestPath = path.join(dumpDir, "onto-cold.manifest.json");
    const hotManifestPath = path.join(dumpDir, "onto-hot.manifest.json");
    const metadataPath = path.join(dumpDir, "metadata.json");

    writeFileSync(coldPath, coldResult.checkpoint.renderedText, "utf8");
    writeFileSync(hotPath, hotResult.checkpoint.renderedText, "utf8");
    // The manifest leaves the checkpoint: evidence-side bookkeeping in a sibling file, never
    // model-visible budget. The replay harness mounts checkpoint text only.
    writeFileSync(
      coldManifestPath,
      `${JSON.stringify(coldResult.checkpoint.manifestArtifact, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(
      hotManifestPath,
      `${JSON.stringify(hotResult.checkpoint.manifestArtifact, null, 2)}\n`,
      "utf8",
    );

    let baselineTextToDump = baselineText;
    if (!baselineTextToDump) {
      const baseEv = session.events.find(
        (e) => e.seq === rubric.baselineSummarySeq && e.type === "compaction/summary",
      );
      const blocks = baseEv?.data?.["summary"];
      if (Array.isArray(blocks)) {
        baselineTextToDump = blocks
          .map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
          .join("\n")
          .trim();
      }
    }

    let baselinePath: string | undefined;
    if (baselineTextToDump && baselineTextToDump.trim().length > 0) {
      baselinePath = path.join(dumpDir, `baseline-seq${rubric.baselineSummarySeq}.md`);
      writeFileSync(baselinePath, baselineTextToDump, "utf8");
    }

    const tailCards = span.cards.slice(-5);
    const tailStartSeq = tailCards[0]?.seqRange.start ?? endSeq;
    const tailEndSeq = tailCards[tailCards.length - 1]?.seqRange.end ?? endSeq;
    const tailExcerpt = boundHeadTail(
      tailCards.map((c) => serializeStepCardForJev(c)).join("\n\n"),
      1_200,
      tailEndSeq,
    ).text;

    const metadata = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      sessionId: span.sessionId,
      sourceSessionPath: options.sessionPath,
      evaluatedRange: { start: startSeq, end: endSeq },
      cutSeq: endSeq,
      baselineSummarySeq: rubric.baselineSummarySeq,
      liveJev: options.liveJev,
      liveLlm: options.liveLlm,
      models: {
        jev: options.liveJev ? "jev-1.13.0" : "deterministic-fallback",
        primary: options.primaryModelName,
        cold: options.coldModelName,
      },
      checkpoints: {
        ...(baselinePath && baselineTextToDump
          ? {
              baseline: {
                file: path.basename(baselinePath),
                tokenCount: estimateFramedSummaryTokens(baselineTextToDump),
              },
            }
          : {}),
        cold: {
          file: path.basename(coldPath),
          manifestFile: path.basename(coldManifestPath),
          tokenCount: coldResult.framedSummaryTokenCount,
          manifestTokens: coldResult.checkpoint.tokenBreakdown?.manifest ?? 0,
          episodeCount: coldResult.checkpoint.manifest.episodes.length,
          instinctCount: coldResult.checkpoint.manifest.instincts.length,
          pinnedConstraintCount: coldResult.checkpoint.manifest.pinnedConstraints.length,
        },
        hot: {
          file: path.basename(hotPath),
          manifestFile: path.basename(hotManifestPath),
          tokenCount: hotResult.framedSummaryTokenCount,
          manifestTokens: hotResult.checkpoint.tokenBreakdown?.manifest ?? 0,
          episodeCount: hotResult.checkpoint.manifest.episodes.length,
          instinctCount: hotResult.checkpoint.manifest.instincts.length,
          pinnedConstraintCount: hotResult.checkpoint.manifest.pinnedConstraints.length,
        },
      },
      instinctLifecycle: {
        cold: lifecycleSummary(coldResult),
        hot: lifecycleSummary(hotResult),
      },
      hotReasoningEffort: options.hotReasoningEffort ?? "(mirrors session requestHeader.config)",
      retainedTail: {
        activeRetainTokens: DEFAULT_POLICY.activeRetainTokens,
        idleRetainTokens: DEFAULT_POLICY.idleRetainTokens,
        seqRange: { start: tailStartSeq, end: tailEndSeq },
        excerpt: tailExcerpt,
      },
    };
    writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

    dumpedCheckpoints = {
      dir: dumpDir,
      ...(baselinePath ? { baselinePath } : {}),
      coldPath,
      hotPath,
      coldManifestPath,
      hotManifestPath,
      metadataPath,
    };
  }

  return {
    span,
    coldResult,
    hotResult,
    ...(baselineScore ? { baselineScore } : {}),
    ...(baselineJevScore ? { baselineJevScore } : {}),
    coldScore,
    hotScore,
    ...(coldJevScore ? { coldJevScore } : {}),
    ...(hotJevScore ? { hotJevScore } : {}),
    coldProjection,
    hotProjection,
    freestyleCritiques,
    ...(dumpedCheckpoints ? { dumpedCheckpoints } : {}),
    fallbackVerified,
    reportMarkdown,
  };
}

interface LifecycleSummary {
  activeInstincts: number;
  withPremise: number;
  withRecheck: number;
  withExactRefs: number;
  narrowed: number;
  supersededAuditEntries: number;
  candidates: number;
  evicted: number;
  dedup: {
    merges: number;
    withinChunk: number;
    crossChunk: number;
    consolidationGroupsApplied: number;
    consolidationRejected: boolean;
    resurrectionBlocked: number;
  };
  coverage: string;
  exactRefs: { verified: number; rejected: number };
  pins: {
    total: number;
    rendered: number;
    global: number;
    episodeOpen: number;
    episodeClosedDemoted: number;
    expiredDemoted: number;
  };
  nextStepsDroppedClosed: number;
  crossEpisodePathDependenciesAdded: number;
  recoveryCalls: number;
  recoveryInstinctsAdded: number;
}

function lifecycleSummary(r: CompactionResult): LifecycleSummary {
  const lc = r.diagnosticReceipt.instinctLifecycle;
  const manifest = r.checkpoint.manifest;
  const renderedPins = manifest.pinnedConstraints.filter(
    (p) => (p.scope ?? "global") === "global" || !p.episodeId || manifest.episodes.find((e) => e.id === p.episodeId)?.status !== "closed",
  ).length;
  return {
    activeInstincts: manifest.instincts.length,
    withPremise: manifest.instincts.filter((i) => i.appliesWhile).length,
    withRecheck: manifest.instincts.filter((i) => i.recheckWhen).length,
    withExactRefs: manifest.instincts.filter((i) => (i.exactRefs?.length ?? 0) > 0).length,
    narrowed: manifest.instincts.filter((i) => (i.narrowedCount ?? 0) > 0).length,
    supersededAuditEntries: manifest.supersededInstincts?.length ?? 0,
    candidates: lc?.candidates ?? 0,
    evicted: r.evictedInstincts.length,
    dedup: {
      merges: lc?.dedupMerges ?? 0,
      withinChunk: lc?.dedupMergesWithinChunk ?? 0,
      crossChunk: lc?.dedupMergesCrossChunk ?? 0,
      consolidationGroupsApplied: lc?.consolidationGroupsApplied ?? 0,
      consolidationRejected: lc?.consolidationRejected ?? false,
      resurrectionBlocked: lc?.resurrectionBlocked ?? 0,
    },
    coverage: `${lc?.candidateCardsCovered ?? 0}/${lc?.candidateCardsTotal ?? 0}`,
    exactRefs: { verified: lc?.exactRefsVerified ?? 0, rejected: lc?.exactRefsRejected ?? 0 },
    pins: { total: manifest.pinnedConstraints.length, rendered: renderedPins, ...(lc?.pinScoping ?? { global: 0, episodeOpen: 0, episodeClosedDemoted: 0, expiredDemoted: 0 }) },
    nextStepsDroppedClosed: lc?.nextStepsDroppedClosed ?? 0,
    crossEpisodePathDependenciesAdded: lc?.crossEpisodePathDependenciesAdded ?? 0,
    recoveryCalls: lc?.recoveryCalls ?? 0,
    recoveryInstinctsAdded: lc?.recoveryInstinctsAdded ?? 0,
  };
}

function fmtScoreCell(
  s: { kept: number; total: number; softened: number; dropped: number } | undefined,
): string {
  if (!s) return "n/a";
  return `**${s.kept}/${s.total}** (${s.softened} soft, ${s.dropped} drop)`;
}

function fmtCacheRatio(ratio: number | null): string {
  return ratio === null ? "n/a" : `${(ratio * 100).toFixed(1)}%`;
}

function renderReplayReport(ctx: {
  span: ProjectedSpan;
  rubric: GoldenRubric;
  coldResult: CompactionResult;
  hotResult: CompactionResult;
  baselineScore?: RubricScoreResult;
  baselineJevScore?: JevRubricScoreSummary;
  coldScore: RubricScoreResult;
  hotScore: RubricScoreResult;
  coldJevScore?: JevRubricScoreSummary;
  hotJevScore?: JevRubricScoreSummary;
  coldProjection: UncachedProjection;
  hotProjection: UncachedProjection;
  freestyleCritiques: FreestyleCritiqueOutput[];
  fallbackVerified: ReplayRunSummary["fallbackVerified"];
  liveJev: boolean;
  liveLlm: boolean;
  primaryModelName: string;
  coldModelName: string;
  diagnosticsJsonlPath?: string;
}): string {
  const coldDiag = ctx.coldResult.diagnosticReceipt;
  const hotDiag = ctx.hotResult.diagnosticReceipt;
  const coldBk = coldDiag.funnel.checkpointTokens;
  const hotBk = hotDiag.funnel.checkpointTokens;

  const lines: string[] = [
    `# Milestone 2 Offline Replay Report — Session \`${ctx.span.sessionId.slice(0, 8)}\` (\`seq ${ctx.span.span.start}..${ctx.span.span.end}\`)`,
    "",
    `- **Generated:** ${new Date().toISOString()}`,
    `- **JEV Pass 1 Mode:** ${ctx.liveJev ? "LIVE TypeSafe JEV (`jev-1.13.0`)" : "Deterministic fallback"}`,
    `- **LLM Summarizer Mode:** ${ctx.liveLlm ? `LIVE Magpie (cold=${ctx.coldModelName}, hot=${ctx.primaryModelName})` : "Deterministic mock LLM"}`,
    `- **Projected Step Cards:** ${ctx.span.cards.length} (turns: ${ctx.span.turnOutline.length}, shadowed surface tokens: ${ctx.span.shadowedRouteTokenCount.toLocaleString()}, stripped reasoning: ${coldDiag.funnel.strippedReasoningTokens.toLocaleString()} tok)`,
    ...(ctx.diagnosticsJsonlPath
      ? [`- **Diagnostic JSONL Sidecar:** \`${ctx.diagnosticsJsonlPath}\``]
      : []),
    "",
    "## 1. Apples-to-Apples Comparison vs Native DSH Baseline (`seq 4548`)",
    "",
    "| Metric | DSH Baseline (`seq 4548`) | `onto-compact` Cold Mode | `onto-compact` Hot Mode |",
    "|---|---:|---:|---:|",
    `| Anchors Kept — Human Frozen Rubric (/24) | **${ctx.rubric.scorecard.anchors.kept}/24** (${ctx.rubric.scorecard.anchors.softened} soft, ${ctx.rubric.scorecard.anchors.dropped} drop) | — | — |`,
    `| Anchors Kept — Deterministic Scorer (/24) | ${fmtScoreCell(ctx.baselineScore?.anchors)} | ${fmtScoreCell(ctx.coldScore.anchors)} | ${fmtScoreCell(ctx.hotScore.anchors)} |`,
    `| Anchors Kept — JEV Semantic Grader (/24) | ${fmtScoreCell(ctx.baselineJevScore?.anchors)} | ${fmtScoreCell(ctx.coldJevScore?.anchors)} | ${fmtScoreCell(ctx.hotJevScore?.anchors)} |`,
    `| Buried Instincts Kept — Human Frozen Rubric (/29) | **${ctx.rubric.scorecard.buriedInstincts.kept}/29** (${ctx.rubric.scorecard.buriedInstincts.softened} soft, ${ctx.rubric.scorecard.buriedInstincts.dropped} drop) | — | — |`,
    `| Buried Instincts Kept — Deterministic Scorer (/29) | ${fmtScoreCell(ctx.baselineScore?.instincts)} | ${fmtScoreCell(ctx.coldScore.instincts)} | ${fmtScoreCell(ctx.hotScore.instincts)} |`,
    `| Buried Instincts Kept — JEV Semantic Grader (/29) | ${fmtScoreCell(ctx.baselineJevScore?.instincts)} | ${fmtScoreCell(ctx.coldJevScore?.instincts)} | ${fmtScoreCell(ctx.hotJevScore?.instincts)} |`,
    `| Baseline-Kept Anchor Regressions (Det. / JEV) | 0 / 0 | ${ctx.coldScore.anchors.baselineKeptRegressions.length} / ${ctx.coldJevScore?.anchors.baselineKeptRegressions.length ?? "n/a"} | ${ctx.hotScore.anchors.baselineKeptRegressions.length} / ${ctx.hotJevScore?.anchors.baselineKeptRegressions.length ?? "n/a"} |`,
    `| Checkpoint Tokens (content-only, budget <= 6,000) | 2,308 | **${ctx.coldResult.framedSummaryTokenCount.toLocaleString()}** (out-of-band manifest: ${coldBk.manifest}) | **${ctx.hotResult.framedSummaryTokenCount.toLocaleString()}** (out-of-band manifest: ${hotBk.manifest}) |`,
    `| Post-Compaction Surface (Idle <= 18k / Active <= 40k) | ~142,308 | ${ctx.coldProjection.ontoIdleSurfaceTokens.toLocaleString()} / ${ctx.coldProjection.ontoActiveSurfaceTokens.toLocaleString()} | ${ctx.hotProjection.ontoIdleSurfaceTokens.toLocaleString()} / ${ctx.hotProjection.ontoActiveSurfaceTokens.toLocaleString()} |`,
    `| Projected 24h Cold-Wake Uncached (5 wakes: Idle / Active) | 1,910,000 | ${ctx.coldProjection.projected24hColdWakeTokensIdle.toLocaleString()} (**-${ctx.coldProjection.savingsVsBaselineIdlePct.toFixed(1)}%**) / ${ctx.coldProjection.projected24hColdWakeTokensActive.toLocaleString()} (**-${ctx.coldProjection.savingsVsBaselineActivePct.toFixed(1)}%**) | ${ctx.hotProjection.projected24hColdWakeTokensIdle.toLocaleString()} (**-${ctx.hotProjection.savingsVsBaselineIdlePct.toFixed(1)}%**) / ${ctx.hotProjection.projected24hColdWakeTokensActive.toLocaleString()} (**-${ctx.hotProjection.savingsVsBaselineActivePct.toFixed(1)}%**) |`,
    `| Primary LLM Calls (Hot Pass 2 / Pass 3) | 1 (383k miss) | 0 (cold mode) | ${ctx.hotResult.primaryLlmRequests.length} (hotPass2=${ctx.hotResult.hotPass2Executed}, pass3=${ctx.hotResult.pass3Executed}) |`,
    `| Cold LLM Calls | 0 | ${ctx.coldResult.coldLlmRequests.length} | ${ctx.hotResult.coldLlmRequests.length} |`,
    `| Observed Cache-Read Ratio (Pass 0 / Hot Pass 2) | 0.0% | n/a (cold) | ${fmtCacheRatio(hotDiag.cacheAndTrigger.pass0CacheHitRatio)} / ${fmtCacheRatio(hotDiag.cacheAndTrigger.pass2HotCacheHitRatio)} (driftAlert=${hotDiag.cacheAndTrigger.wirePrefixDriftAlert}) |`,
    `| JEV Calls (Stage 1A / 1B) & Questions | 0 | ${ctx.coldResult.scan.stats.totalCalls} (${ctx.coldResult.scan.stats.stage1ACalls}/${ctx.coldResult.scan.stats.stage1BCalls}), ${ctx.coldResult.scan.stats.totalQuestions} Q | ${ctx.hotResult.scan.stats.totalCalls} (${ctx.hotResult.scan.stats.stage1ACalls}/${ctx.hotResult.scan.stats.stage1BCalls}), ${ctx.hotResult.scan.stats.totalQuestions} Q |`,
    `| JEV Funnel (Kept / Dropped / Instinct / Pins) | 357 / 0 / 0 / 0 | ${coldDiag.funnel.stage1aKeptCards} / ${coldDiag.funnel.stage1aDroppedHousekeepingCards} / ${coldDiag.funnel.stage1bInstinctCardCount} / ${coldDiag.funnel.verbatimPinCount} | ${hotDiag.funnel.stage1aKeptCards} / ${hotDiag.funnel.stage1aDroppedHousekeepingCards} / ${hotDiag.funnel.stage1bInstinctCardCount} / ${hotDiag.funnel.verbatimPinCount} |`,
    `| Stage 1B Choose Margin p50 (p1-p2) / Entropy p50 | — | ${coldDiag.jevCalibration.stage1bChoose.marginQuantiles.p50.toFixed(3)} / ${coldDiag.jevCalibration.stage1bChoose.normalizedEntropyQuantiles.p50.toFixed(3)} | ${hotDiag.jevCalibration.stage1bChoose.marginQuantiles.p50.toFixed(3)} / ${hotDiag.jevCalibration.stage1bChoose.normalizedEntropyQuantiles.p50.toFixed(3)} |`,
    `| Blocked Pinned-Constraint Mutations | — | ${ctx.coldResult.blockedPinnedConstraintMutations} | ${ctx.hotResult.blockedPinnedConstraintMutations} |`,
    `| Total Replay Wall Time | — | ${(ctx.coldResult.durationMs / 1000).toFixed(1)} s | ${(ctx.hotResult.durationMs / 1000).toFixed(1)} s |`,
    "",
    "## 2. Checkpoint Token Breakdown (content-only text; slim manifest out-of-band)",
    "",
    `- **Cold Mode (${coldBk.total} tok):** instincts=${coldBk.instincts}, pins=${coldBk.pinnedConstraints}, openEpisodes=${coldBk.openEpisodes}, closedStubs=${coldBk.closedStubs}, framing=${coldBk.other} — manifest ${coldBk.manifest} tok out-of-band (sibling \`onto-cold.manifest.json\` / \`plugin:onto-compact/manifest\`, never in the text)`,
    `- **Hot Mode (${hotBk.total} tok):** instincts=${hotBk.instincts}, pins=${hotBk.pinnedConstraints}, openEpisodes=${hotBk.openEpisodes}, closedStubs=${hotBk.closedStubs}, framing=${hotBk.other} — manifest ${hotBk.manifest} tok out-of-band (sibling \`onto-hot.manifest.json\` / \`plugin:onto-compact/manifest\`, never in the text)`,
    "",
    "## 2b. M2 Instinct Lifecycle, Cross-Chunk Consolidation, Pin Scoping & Coverage",
    "",
    "| Metric | Cold Mode | Hot Mode |",
    "|---|---:|---:|",
    ...([
      ["Active instincts", (l: LifecycleSummary) => l.activeInstincts],
      ["↳ with `appliesWhile` premise", (l) => l.withPremise],
      ["↳ with `recheckWhen` release condition", (l) => l.withRecheck],
      ["↳ with verified `exactRefs`", (l) => l.withExactRefs],
      ["↳ narrowed (≥1×) / superseded audit entries", (l) => `${l.narrowed} / ${l.supersededAuditEntries}`],
      ["Distilled candidates → active (evicted)", (l) => `${l.candidates} → ${l.activeInstincts} (${l.evicted})`],
      ["Dedup merges (within-chunk / cross-chunk)", (l) => `${l.dedup.merges} (${l.dedup.withinChunk} / ${l.dedup.crossChunk})`],
      ["LLM consolidation groups applied (rejected)", (l) => `${l.dedup.consolidationGroupsApplied} (${l.dedup.consolidationRejected})`],
      ["Resurrections blocked", (l) => l.dedup.resurrectionBlocked],
      ["Instinct-flagged card coverage", (l) => l.coverage],
      ["`exactRefs` verified / rejected", (l) => `${l.exactRefs.verified} / ${l.exactRefs.rejected}`],
      ["Pins total / rendered (global · open-episode · closed-demoted · expired)", (l) => `${l.pins.total} / ${l.pins.rendered} (${l.pins.global} · ${l.pins.episodeOpen} · ${l.pins.episodeClosedDemoted} · ${l.pins.expiredDemoted})`],
      ["Next steps dropped (closed episode)", (l) => l.nextStepsDroppedClosed],
      ["Cross-episode path dependencies (deterministic)", (l) => l.crossEpisodePathDependenciesAdded],
      ["Cold recovery calls / instincts added", (l: LifecycleSummary) => `${l.recoveryCalls} / ${l.recoveryInstinctsAdded}`],
    ] as Array<[string, (l: LifecycleSummary) => unknown]>).map(
      ([label, get]) =>
        `| ${label} | ${String(get(lifecycleSummary(ctx.coldResult)))} | ${String(get(lifecycleSummary(ctx.hotResult)))} |`,
    ),
    "",
    "## 3. JEV Failure Fallback Verification (Injected HTTP 429)",
    "",
    `- **Passed:** ${ctx.fallbackVerified.passed}`,
    `- **Duration:** ${ctx.fallbackVerified.durationMs} ms (within \`coldWakeTimeoutMs\` = 45,000 ms)`,
    `- **Cards Kept / Dropped (Heuristic):** ${ctx.fallbackVerified.keptCards} / ${ctx.fallbackVerified.droppedCards}`,
    `- **Reason Recorded:** \`${ctx.fallbackVerified.fallbackReason ?? "none"}\``,
    "",
    "## 4. Hot-Mode Anchor & Instinct Item Breakdown (Det. / JEV)",
    "",
    "### Anchors",
    ...ctx.hotScore.anchors.items.map((a) => {
      const jevItem = ctx.hotJevScore?.anchors.items.find((x) => x.id === a.id);
      return `- \`${a.id}\` [det=${a.score}, jev=${jevItem?.score ?? "n/a"} | base=${a.baselineScore}]: ${a.title}`;
    }),
    "",
    "### Buried Instincts",
    ...ctx.hotScore.instincts.items.map((i) => {
      const jevItem = ctx.hotJevScore?.instincts.items.find((x) => x.id === i.id);
      return `- \`${i.id}\` [det=${i.score}, jev=${jevItem?.score ?? "n/a"} | base=${i.baselineScore}]: ${i.title}`;
    }),
  ];

  if (ctx.freestyleCritiques.length > 0) {
    lines.push(
      "",
      "## 5. Freestyle Lived-Session Critique (Diagnostic Only — Non-Grading)",
      "",
      "> Strictly out-of-band developer feedback from appending one critique turn to the lived session prefix. Never parsed into PASS/FAIL verdicts or numeric scores.",
    );
    for (const c of ctx.freestyleCritiques) {
      const cacheNote =
        c.cacheReadTokens !== undefined && c.inputTokens
          ? `, cacheRead=${c.cacheReadTokens}/${c.inputTokens} (${((c.cacheReadTokens / c.inputTokens) * 100).toFixed(1)}%)`
          : "";
      lines.push(
        "",
        `### ${c.mode.toUpperCase()}-Mode Candidate Critique (${c.model}, ${c.latencyMs}ms${cacheNote})`,
        "",
        c.text,
      );
    }
  }

  lines.push(
    "",
    "## 6. Generated Hot-Mode Checkpoint",
    "",
    "```markdown",
    ctx.hotResult.checkpoint.renderedText,
    "```",
    "",
    "## 7. Generated Cold-Mode Checkpoint",
    "",
    "```markdown",
    ctx.coldResult.checkpoint.renderedText,
    "```",
    "",
  );

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

async function probeMagpie(baseUrl: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/v1/models`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getArg = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const hasFlag = (flag: string): boolean => args.includes(flag);

  const root = process.cwd();
  const sessionPath =
    getArg("--session") ??
    path.join(root, "worklog/evidence/ac193334/session.v4.jsonl.zstd");
  const rubricPath =
    getArg("--rubric") ??
    path.join(root, "worklog/evidence/ac193334/golden-rubric.json");
  const baselineSummaryPath =
    getArg("--baseline-summary") ??
    path.join(path.dirname(rubricPath), "baseline-summary.json");
  const outReportPath =
    getArg("--out") ??
    path.join(root, "worklog/evidence/ac193334/replay-m16-report.md");
  const diagnosticsJsonlPath =
    getArg("--diag-out") ??
    path.join(root, "worklog/evidence/ac193334/diagnostics-m16.jsonl");
  const dumpCheckpointsDir = getArg("--dump-checkpoints-dir");

  const magpieUrl =
    getArg("--magpie-url") ?? process.env["MAGPIE_BASE_URL"] ?? "http://127.0.0.1:3425";
  const jevBaseUrl = getArg("--jev-base-url");
  // Owner ruling (goals/02, 2026-12-03): the measured zcode pair is the default.
  // The former gemini pair (`auto/gemini-4-neon` / `auto/gemini-4-hydrogen`) remains
  // an explicit opt-in comparison through `--primary-model` / `--cold-model`.
  const coldModel = getArg("--cold-model") ?? "zcode/GLM-5.3-Flash";
  const primaryModel = getArg("--primary-model") ?? "zcode/GLM-5.4";
  const diagCritique = hasFlag("--diag-critique");
  const useMockLlm = hasFlag("--mock-llm");
  const useMockJev = hasFlag("--mock-jev");

  const judgeBackend = useMockJev
    ? undefined
    : createConfiguredJevBackend({
        root,
        ...(jevBaseUrl ? { baseUrl: jevBaseUrl } : {}),
        model: "jev-1.13.0",
        maxRetries: 1,
        timeoutMs: 30_000,
      });
  const liveJev = judgeBackend !== undefined;
  const effectiveJevEndpoint =
    jevBaseUrl ??
    ((process.env["TYPESAFE_BASE_URL"] ?? "").trim() || "https://api.typesafe.ai");

  const magpieUp = !useMockLlm && (await probeMagpie(magpieUrl));
  const liveLlm = magpieUp;

  const coldLlm: LlmClient = liveLlm
    ? new OpenAICompatibleLlmClient({ baseUrl: magpieUrl, timeoutMs: 600_000 })
    : createDeterministicMockLlm();

  // Preserve the unmutated wire-parity request in `hotResult.primaryLlmRequests` while
  // routing live replay transport through local Magpie `primaryModel`.
  // Hot calls keep the session's own `reasoningEffort` (wire parity) unless explicitly overridden;
  // `maxTokens` is raised to a floor so a reasoning-heavy model never truncates its JSON.
  // Owner ruling: the floor is the full 64k authoring cap, not a token-saving cap.
  const hotReasoningEffort = getArg("--hot-reasoning-effort");
  const hotMaxTokensFloor = Number(getArg("--hot-max-tokens-floor") ?? String(AUTHORING_MAX_OUTPUT_TOKENS));
  const primaryLlm: LlmClient = liveLlm
    ? {
        async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
          const client = new OpenAICompatibleLlmClient({ baseUrl: magpieUrl, timeoutMs: 600_000 });
          return client.generate({
            ...req,
            model: primaryModel,
            ...(hotReasoningEffort ? { reasoningEffort: hotReasoningEffort } : {}),
            maxTokens: Math.max(req.maxTokens ?? AUTHORING_MAX_OUTPUT_TOKENS, hotMaxTokensFloor),
          });
        },
      }
    : createDeterministicMockLlm();

  console.log(
    `[onto-compact replay] liveJev=${liveJev} jevBaseUrl=${effectiveJevEndpoint} liveLlm=${liveLlm} coldModel=${coldModel} primaryModel=${primaryModel} hotReasoningEffort=${hotReasoningEffort ?? "(mirror session config)"} diagCritique=${diagCritique}`,
  );

  const summary = await runOfflineReplay({
    sessionPath,
    rubricPath,
    baselineSummaryPath,
    ...(judgeBackend ? { judgeBackend } : {}),
    primaryLlm,
    coldLlm,
    primaryModelName: primaryModel,
    coldModelName: coldModel,
    liveJev,
    liveLlm,
    outReportPath,
    diagnosticsJsonlPath,
    ...(dumpCheckpointsDir ? { dumpCheckpointsDir } : {}),
    diagCritique,
    ...(hotReasoningEffort ? { hotReasoningEffort } : {}),
  });

  console.log(
    JSON.stringify(
      {
        cards: summary.span.cards.length,
        shadowedTokens: summary.span.shadowedRouteTokenCount,
        baseline: {
          anchorsDet: summary.baselineScore ? `${summary.baselineScore.anchors.kept}/24` : "n/a",
          anchorsJev: summary.baselineJevScore ? `${summary.baselineJevScore.anchors.kept}/24` : "n/a",
          instinctsDet: summary.baselineScore ? `${summary.baselineScore.instincts.kept}/29` : "n/a",
          instinctsJev: summary.baselineJevScore ? `${summary.baselineJevScore.instincts.kept}/29` : "n/a",
        },
        cold: {
          anchorsDet: `${summary.coldScore.anchors.kept}/24`,
          anchorsJev: summary.coldJevScore ? `${summary.coldJevScore.anchors.kept}/24` : "n/a",
          instinctsDet: `${summary.coldScore.instincts.kept}/29`,
          instinctsJev: summary.coldJevScore ? `${summary.coldJevScore.instincts.kept}/29` : "n/a",
          anchorRegressionsDet: summary.coldScore.anchors.baselineKeptRegressions.length,
          anchorRegressionsJev: summary.coldJevScore?.anchors.baselineKeptRegressions.length ?? "n/a",
          checkpointTokens: summary.coldResult.framedSummaryTokenCount,
          manifestTokens: summary.coldResult.checkpoint.tokenBreakdown?.manifest,
          jevCalls: summary.coldResult.scan.stats.totalCalls,
          jevKeptDroppedInstinctPins: `${summary.coldResult.scan.keptCardIds.length}/${summary.coldResult.scan.droppedCardIds.length}/${summary.coldResult.scan.instinctCardIds.length}/${summary.coldResult.checkpoint.manifest.pinnedConstraints.length}`,
          chooseMarginP50: summary.coldResult.diagnosticReceipt.jevCalibration.stage1bChoose.marginQuantiles.p50,
        },
        hot: {
          anchorsDet: `${summary.hotScore.anchors.kept}/24`,
          anchorsJev: summary.hotJevScore ? `${summary.hotJevScore.anchors.kept}/24` : "n/a",
          instinctsDet: `${summary.hotScore.instincts.kept}/29`,
          instinctsJev: summary.hotJevScore ? `${summary.hotJevScore.instincts.kept}/29` : "n/a",
          anchorRegressionsDet: summary.hotScore.anchors.baselineKeptRegressions.length,
          anchorRegressionsJev: summary.hotJevScore?.anchors.baselineKeptRegressions.length ?? "n/a",
          checkpointTokens: summary.hotResult.framedSummaryTokenCount,
          manifestTokens: summary.hotResult.checkpoint.tokenBreakdown?.manifest,
          hotPass2Executed: summary.hotResult.hotPass2Executed,
          pass3Executed: summary.hotResult.pass3Executed,
          pass0CacheHitRatio: summary.hotResult.diagnosticReceipt.cacheAndTrigger.pass0CacheHitRatio,
          pass2HotCacheHitRatio: summary.hotResult.diagnosticReceipt.cacheAndTrigger.pass2HotCacheHitRatio,
          wirePrefixDriftAlert: summary.hotResult.diagnosticReceipt.cacheAndTrigger.wirePrefixDriftAlert,
          jevCalls: summary.hotResult.scan.stats.totalCalls,
          jevKeptDroppedInstinctPins: `${summary.hotResult.scan.keptCardIds.length}/${summary.hotResult.scan.droppedCardIds.length}/${summary.hotResult.scan.instinctCardIds.length}/${summary.hotResult.checkpoint.manifest.pinnedConstraints.length}`,
          chooseMarginP50: summary.hotResult.diagnosticReceipt.jevCalibration.stage1bChoose.marginQuantiles.p50,
        },
        lifecycle: { cold: lifecycleSummary(summary.coldResult), hot: lifecycleSummary(summary.hotResult) },
        critiquesGenerated: summary.freestyleCritiques.length,
        dumpedCheckpoints: summary.dumpedCheckpoints,
        fallbackVerified: summary.fallbackVerified,
        reportPath: outReportPath,
        diagnosticsJsonlPath,
      },
      null,
      2,
    ),
  );
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
