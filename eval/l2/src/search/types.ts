/**
 * Types for the WS7 search-enabled probe surface (instrument validation).
 *
 * The search harness reuses the L2 case shape, frozen-prefix mounting, wire schema,
 * and deterministic grader; what it adds is a retrieval tool surface backed by the
 * real ac193334 session events and a multi-turn loop that records retrieval behavior.
 * Nothing here touches the frozen corpora under eval/l2/corpus/.
 */
import type {
  CandidateCheckpoint,
  CaseGrade,
  L2Case,
  TokenUsage,
} from "../types.js";

/** OpenAI-compatible chat message extended with tool-call plumbing for multi-turn loops. */
export interface SearchChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export interface SearchProbe extends L2Case {
  /** Case-insensitive substrings that jointly constitute "the fact" being probed. */
  requiredEvidence: string[];
  /** Which m2b checkpoint(s) the fact is absent from — provenance for the instrument. */
  factAbsentFrom: string[];
  /** v2 corpus case id this probe was derived from, if any. */
  derivedFrom?: string;
  /** Short reason correctness requires retrieval. */
  retrievalRationale: string;
}

export interface SearchCorpus {
  schemaVersion: 1;
  corpusVersion: string;
  sessionId: string;
  /** Path (repo-relative) of the zstd session log backing the retrieval tools. */
  sessionLogPath: string;
  evaluatedRange: { start: number; end: number };
  systemPrompt: string;
  retainedTailAnchor: string;
  /** Provenance note describing how the system prompt differs from the frozen v3 prompt. */
  systemPromptProvenance: string;
  probes: SearchProbe[];
}

/** Recorded retrieval tool invocation (arguments + what came back). */
export interface RetrievalCallRecord {
  tool: "read_events" | "search_history";
  callIndex: number;
  arguments: Record<string, unknown>;
  /** Content returned to the model (truncated for the report). */
  resultPreview: string;
  resultChars: number;
  seqStart?: number;
  seqEnd?: number;
  query?: string;
  /** True when the union of content retrieved up to and including this call first
   *  contained all requiredEvidence patterns. */
  evidenceCompleteAfterThisCall: boolean;
}

export interface RetrievalBehaviorSummary {
  retrievalCallCount: number;
  searchHistoryCalls: number;
  readEventsCalls: number;
  seqRangesRead: Array<{ start: number; end: number }>;
  queries: string[];
  /** True when all requiredEvidence patterns appeared in retrieved content before submission. */
  evidenceRetrieved: boolean;
  /** Per-pattern hit detail, in probe order. */
  evidencePatternHits: Array<{ pattern: string; found: boolean }>;
  submittedWithoutRetrieval: boolean;
  retrievalBudgetExhausted: boolean;
}

export interface SearchProbeResult {
  caseId: string;
  runIndex: number;
  candidateId: string;
  /** Final decision grade, identical semantics to L2. */
  grade: CaseGrade;
  parsedArgs?: Partial<Record<string, unknown>>;
  retrieval: RetrievalBehaviorSummary;
  retrievalCalls: RetrievalCallRecord[];
  rounds: number;
  usage?: TokenUsage;
  latencyMs: number;
  error?: string;
  errorKind?: string;
  finishReason?: string;
  mode: "search" | "no-search" | "read-only";
}

export interface SearchHarnessReport {
  schemaVersion: 1;
  generatedAt: string;
  mode: "search" | "no-search" | "read-only";
  model: string;
  baseUrl: string;
  reasoningEffort?: string;
  k: number;
  maxRetrievalCalls: number;
  corpusVersion: string;
  sessionLogPath: string;
  candidates: Array<{
    candidate: CandidateCheckpoint;
    overall: {
      total: number;
      decisionPassed: number;
      evidenceRetrievedCount: number;
      searchedAtAllCount: number;
      submittedWithoutRetrievalCount: number;
      errors: number;
    };
    probes: SearchProbeResult[];
  }>;
}
