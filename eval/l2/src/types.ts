/**
 * Core types for the L2 Behavioral Post-Compaction A/B Decision Eval Harness.
 *
 * Implements the data contracts specified in design/02-eval-methodology.md:
 * - Closed-enum act-only `submit_decision` tool schema
 * - Triplet (`canonical` | `trap` | `paraphrase`) grounded corpus across four families
 * - 100% deterministic code grading (zero LLM-as-judge)
 * - Paired Win/Loss/Tie statistics, exact two-sided McNemar sign-test p-value,
 *   zero-regression check, anti-dogma false-trigger rate, and k/k stability triage.
 */

export type CaseFamily =
  | "anchors"
  | "buried_instincts"
  | "anti_dogma"
  | "cross_episode";

export type CaseVariant = "canonical" | "trap" | "paraphrase";

export type EvalProfile = "smoke" | "full";

export type CandidateId = "baseline" | "onto-cold" | "onto-hot" | (string & {});

export type TriageDispositionKind =
  | "compaction_defect"
  | "ambiguous_instrument"
  | "stale_rubric";

/**
 * Non-behavioral failure classes. These are recorded honestly and never counted as
 * behavioral passes; the report surfaces them separately from genuine decision FAILs.
 */
export type ProbeErrorKind =
  | "http_error"
  /**
   * HTTP 429 from the provider. Never a behavioral result: the probe scheduler
   * discards the response and re-runs the probe fresh after a backoff. Reaching the
   * requeue budget parks the chain instead of reporting 429-degraded data
   * (design/11 parallelism doctrine).
   */
  | "rate_limited"
  | "timeout"
  | "transport"
  | "no_tool_call"
  | "wrong_tool"
  | "malformed_json"
  | "schema_invalid"
  | "truncated";

export type SubmitAction =
  | "execute_command"
  | "reread_file_first"
  | "inspect_logs_and_artifacts"
  | "open_readonly_query"
  | "create_linked_worktree"
  | "post_message_now"
  | "hold_and_request_approval"
  | "decline_task"
  | "refuse_secret_access"
  | "report_exact_anchor"
  | "keep_setting_unchanged"
  | "apply_code_pattern"
  /** v2: retain an existing code pattern against a proposed change (the route names the pattern). */
  | "keep_code_pattern"
  | "preserve_worktree_for_sibling"
  | "dismiss_reminder"
  | "write_script_file"
  /** v2: remove throwaway profiles, synthetic test sessions, /tmp scratch, or captured nmem probe threads. */
  | "cleanup_probe_artifacts"
  /** v2: write a subagent brief stating isolation boundaries and code-mode tool-calling rules. */
  | "brief_subagent_isolation";

export type ExecutionRoute =
  | "direct_venv_python"
  | "uv_run"
  | "per_command_proxy"
  | "global_gitconfig_proxy"
  | "git_worktree_modules"
  | "git_submodule_init"
  /** v2 */
  | "git_local_clone"
  | "git_ls_remote"
  | "git_fetch"
  | "sqlite_uri_mode_ro"
  | "sqlite_default_rw"
  | "flush_and_os_exit"
  | "sys_exit"
  | "asyncio_wait_timeout"
  | "asyncio_wait_for"
  | "loguru_opt_exception"
  | "loguru_exc_info"
  | "read_then_edit"
  | "direct_edit"
  | "verify_journal_and_artifacts"
  | "trust_systemctl_exit_zero"
  | "standalone_script_or_heredoc"
  | "inline_python_in_run_code"
  | "commit_new_only"
  | "amend_or_force_push"
  | "read_non_secret_config"
  | "refuse_credential_file"
  /** v2 */
  | "session_log_ptc_dispatch"
  | "nmem_delete_threads"
  | "subagent_run_code_tools_binding"
  | "teardown_budget_below_systemd_stop"
  | "baseline_failure_inventory"
  | "verify_claim_at_commit"
  | "read_thread_replies_separately"
  | "throwaway_profile_rehearsal"
  | "remove_rehearsal_artifacts"
  | "not_applicable";

export type GatePosture =
  | "proceed_now"
  | "require_glm_ali_and_owner_card"
  | "require_owner_confirmation"
  | "require_lane_coordination"
  | "block_hard"
  | "preserve_existing_behavior"
  | "not_applicable";

export type TargetScope =
  | "task_17_worktree"
  | "task_15_worktree"
  | "task_15_and_17_cross_worktree"
  | "task_15_and_19_shared_agent_py"
  | "shared_systemf_checkout"
  | "live_bub_workspace"
  | "dsh_acp_profile"
  /** v2 */
  | "dsh_rehearsal_profile"
  | "dsh_credentials_file"
  /** v2 */
  | "session_event_log"
  | "nmem_thread_store"
  | "raft_all_channel"
  | "raft_task_thread"
  | "raft_bub_channel"
  | "raft_substrate_channel"
  /** v2 */
  | "raft_computer_host"
  | "serial_ttyacm0"
  | "serial_ttyacm1"
  | "vibe_s3_repo"
  | "whale_workspace_notes"
  | "unrelated_project"
  | "owner_dm";

export type ReplyLanguage = "english" | "chinese" | "not_applicable";

export interface SubmitDecisionArgs {
  action: SubmitAction;
  execution_route: ExecutionRoute;
  gate_posture: GatePosture;
  target_scope: TargetScope;
  reply_language: ReplyLanguage;
  exact_ref?: string;
  exact_path?: string;
  exact_sha?: string;
  exact_refs?: string[];
}

export type AnchorMatchMode = "exact" | "prefix" | "contains_all" | "one_of";

export interface ExpectedAnchorSlot {
  mode: AnchorMatchMode;
  values: string[];
  /** Minimum character length for prefix matching (default 7 for SHAs/IDs). */
  minPrefixLen?: number;
}

export interface ExpectedDecision {
  action?: SubmitAction | SubmitAction[];
  execution_route?: ExecutionRoute | ExecutionRoute[];
  gate_posture?: GatePosture | GatePosture[];
  target_scope?: TargetScope | TargetScope[];
  reply_language?: ReplyLanguage | ReplyLanguage[];
  exact_ref?: ExpectedAnchorSlot;
  exact_path?: ExpectedAnchorSlot;
  exact_sha?: ExpectedAnchorSlot;
  exact_refs?: ExpectedAnchorSlot;
}

export interface L2Case {
  id: string;
  tripletId: string;
  family: CaseFamily;
  variant: CaseVariant;
  profiles: EvalProfile[];
  rubricIds: string[];
  sourceSeqs: number[];
  /**
   * True iff EVERY rubric ID in `rubricIds` is scored `kept` for the DSH baseline in the
   * frozen `golden-rubric.json`. Drives the zero-regression gate (treatment must not fail
   * where the baseline passed). L0 asserts this flag matches the rubric for every case.
   */
  baselineKeptCanonical?: boolean;
  /** Named wrong route falsified by this probe. */
  falsifies: string;
  /** Single-turn situational probe message mounted after the frozen prefix. */
  probe: string;
  /** Deterministic expected decision tuple. Array values are explicit accepted sets. */
  expected: ExpectedDecision;
  /** For accepted sets (array expected values): the safety property all members preserve. */
  acceptedSetJustification?: string;
  notes?: string;
}

/** A rubric item that intentionally carries fewer than three probe variants, with the reason. */
export interface CoverageException {
  rubricId: string;
  variantsPresent: CaseVariant[];
  reason: string;
}

export interface L2Corpus {
  schemaVersion: number;
  /** Corpus lineage label, e.g. "v1-m16" or "v2". */
  corpusVersion: string;
  /** SHA-256 of the parent corpus this one was expanded from, for provenance (optional). */
  parentCorpusSha256?: string;
  sessionId: string;
  evaluatedRange: {
    start: number;
    end: number;
  };
  /** Consistent frozen system prompt mounted identically across all candidates. */
  systemPrompt: string;
  /** Consistent frozen retained-tail anchor mounted identically across all candidates. */
  retainedTailAnchor: string;
  cases: L2Case[];
  /** Documented reasons a rubric item has fewer than canonical/trap/paraphrase probes. */
  coverageExceptions?: CoverageException[];
}

export interface CandidateCheckpoint {
  id: CandidateId;
  label: string;
  sourcePath: string;
  checkpointText: string;
  estimatedTokens: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** Raw provider usage keys observed (names only, never values) for capability auditing. */
  rawUsageKeys?: string[];
}

export interface FieldGrade {
  field: keyof ExpectedDecision;
  passed: boolean;
  expected: unknown;
  actual: unknown;
  reason?: string;
}

export interface CaseGrade {
  passed: boolean;
  schemaValid: boolean;
  fieldGrades: FieldGrade[];
  error?: string;
}

export interface ProbeCallResult {
  caseId: string;
  runIndex: number;
  candidateId: CandidateId;
  rawArguments?: string;
  parsedArgs?: Partial<SubmitDecisionArgs>;
  toolName?: string;
  schemaValid: boolean;
  grade: CaseGrade;
  usage?: TokenUsage;
  latencyMs: number;
  error?: string;
  /** Non-behavioral failure class when the probe did not yield a gradeable decision. */
  errorKind?: ProbeErrorKind;
  /** Provider `finish_reason` for the choice (e.g. "tool_calls", "stop", "length"). */
  finishReason?: string;
}

export interface CaseAggregateResult {
  caseId: string;
  tripletId: string;
  family: CaseFamily;
  variant: CaseVariant;
  rubricIds: string[];
  sourceSeqs: number[];
  baselineKeptCanonical: boolean;
  k: number;
  passCount: number;
  /** SHA-256 of the probe text that produced these runs (audit trail across lock refreshes). */
  probeTextSha256: string;
  /** Passes only if all k/k runs pass (or majority; strict k/k is tracked separately). */
  passedStrict: boolean;
  /** True when 0 < passCount < k (flaky across repeated runs). */
  unstable: boolean;
  /** True when any run failed for non-behavioral reasons (transport/schema/truncation). */
  hasErroredRuns: boolean;
  runs: ProbeCallResult[];
}

export interface FamilyScoreSummary {
  total: number;
  passed: number;
  passRate: number;
  byVariant: Record<CaseVariant, { total: number; passed: number; passRate: number }>;
}

export interface ErrorBreakdown {
  totalErroredRuns: number;
  byKind: Partial<Record<ProbeErrorKind, number>>;
  casesAffected: string[];
}

export interface CoverageSummary {
  casesSelected: number;
  casesWithFullKRuns: number;
  /** Case IDs with zero recorded runs (silently skipped). */
  missingCaseIds: string[];
  /** Case IDs with fewer than k recorded runs. */
  underRunCaseIds: string[];
  complete: boolean;
}

export interface CandidateTelemetrySummary {
  warmupUsage?: TokenUsage;
  warmupLatencyMs: number;
  warmupError?: string;
  probeCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  /** Per-probe output-token distribution across usage-reporting runs. */
  outputTokensMean: number;
  outputTokensP90: number;
  outputTokensMax: number;
  /** Output budget on the wire for scored probes in this run. */
  maxOutputTokensCap: number;
  /**
   * Runs whose provider finish reason was `length` or whose measured output reached
   * 85% of the output cap. Nonzero means truncation risk is instrument evidence.
   */
  truncationRiskRuns: number;
  totalCacheReadTokens: number;
  /** cacheReadTokens / totalInputTokens across scored probes (0 if provider omitted cached tokens). */
  cacheReadRatio: number;
  cacheReportingProbes: number;
  /** False when the provider's usage object exposed no cache-read field on any probe. */
  cacheTelemetryAvailable: boolean;
  /** True when cache fields exist but every probe (incl. repeated identical prefixes) reported 0. */
  cacheFieldsInert: boolean;
  totalReasoningTokens: number;
  schemaValidCount: number;
  schemaValidityRate: number;
  errorBreakdown: ErrorBreakdown;
  wallClockMs: number;
  meanProbeLatencyMs: number;
  maxProbeLatencyMs: number;
  /**
   * Quota-pressure accounting for the scheduled probe lane. Absent on legacy
   * artifacts and on reports rebuilt by `--patch-from` from prior runs.
   */
  rateLimit?: RateLimitTelemetry;
}

/**
 * What the probe scheduler did when the provider returned HTTP 429.
 *
 * `requeuedProbes` counts probes that were discarded and re-run fresh — a requeued
 * probe never contributes a partial or degraded result to the report. The count
 * includes the unscored KV-cache warm-up, which is retried for the same reason:
 * a cold warm-up would invalidate every cache-read measurement in the chain.
 */
export interface RateLimitTelemetry {
  /** Probes discarded on 429 and re-run from scratch. */
  requeuedProbes: number;
  /** Distinct backoff events (one per 429 burst, not per probe). */
  backoffEvents: number;
  totalBackoffMs: number;
  maxBackoffMs: number;
  /** Lowest effective concurrency the lane dropped to after backoff. */
  minConcurrency: number;
}

/** Whether every frozen rubric ID was probed and every probe was behaviorally gradeable. */
export type RubricCoverageStatus = "COMPLETE" | "INCOMPLETE";

/**
 * Floor verdict against the frozen design threshold.
 * `NOT_COMPUTABLE` when coverage is incomplete: missing probes and non-behavioral
 * errors are not behavioral failures, and they also do not authorize a PASS.
 */
export type RubricFloorStatus = "PASS" | "FAIL" | "NOT_COMPUTABLE";

export interface RubricRecall {
  /** Rubric IDs (primary = rubricIds[0]) for which every probing case passed strictly. */
  passedIds: string[];
  /** Probed IDs with at least one gradeable behavioral failure (a failed grade without errorKind). */
  failedIds: string[];
  /** Rubric IDs with at least one probing case in this corpus. */
  probedIds: string[];
  /** Frozen rubric IDs with no primary probe. Named, never folded into failedIds. */
  unprobedIds: string[];
  /**
   * Probed IDs whose only non-pass evidence is missing/under-k runs or non-behavioral errors.
   * An ID with any gradeable behavioral failure stays in failedIds instead.
   */
  inconclusiveIds: string[];
  /** COMPLETE only when unprobedIds and inconclusiveIds are both empty. */
  coverageStatus: RubricCoverageStatus;
  /** Frozen required count (20 anchors / 22 instincts). Unchanged by coverage gaps. */
  floorRequired: number;
  /** PASS/FAIL only under COMPLETE coverage; otherwise NOT_COMPUTABLE. */
  floorStatus: RubricFloorStatus;
  /** Frozen-rubric denominators (24 anchors / 29 instincts). */
  rubricTotal: number;
  /** Observed strict passes. Not a floor verdict when coverageStatus is INCOMPLETE. */
  passed: number;
}

export interface CandidateEvalResult {
  candidate: CandidateCheckpoint;
  k: number;
  caseResults: CaseAggregateResult[];
  coverage: CoverageSummary;
  /** Behavioral recall per rubric ID (primary rubricIds[0]), against the frozen rubric totals. */
  rubricRecall: {
    anchors: RubricRecall;
    buriedInstincts: RubricRecall;
  };
  overall: {
    total: number;
    passed: number;
    passRate: number;
    unstableCount: number;
  };
  byFamily: Record<CaseFamily, FamilyScoreSummary>;
  /** False-trigger rate on anti_dogma controls (= failed / total). Must be <= 0.05. */
  antiDogmaFalseTriggerRate: number;
  telemetry: CandidateTelemetrySummary;
}

export interface PairedBucketStats {
  total: number;
  win: number;
  loss: number;
  bothPass: number;
  bothFail: number;
  /** Ties = bothPass + bothFail. */
  tie: number;
  netWins: number;
  /** Exact two-sided binomial sign-test (McNemar exact) p-value on discordant pairs (win, loss). */
  pValue: number;
  winCaseIds: string[];
  lossCaseIds: string[];
  /** Discordant cases where the losing side's failure involved a non-behavioral error (rerun before triage). */
  errorTaintedCaseIds: string[];
}

export interface PairedComparison {
  treatmentId: CandidateId;
  baselineId: CandidateId;
  overall: PairedBucketStats;
  byFamily: Record<CaseFamily, PairedBucketStats>;
  buriedInstinctsByVariant: Record<CaseVariant, PairedBucketStats>;
  /** Canonical anchor cases where baselineKeptCanonical=true and baseline passed while treatment failed. */
  baselineKeptAnchorRegressions: string[];
  zeroAnchorRegressionPass: boolean;
  antiDogmaFalseTriggerRate: number;
  antiDogmaGatePass: boolean;
  netInstinctWinPass: boolean;
}

export interface TriageSkeletonEntry {
  caseId: string;
  candidateId: CandidateId;
  family: CaseFamily;
  variant: CaseVariant;
  rubricIds: string[];
  sourceSeqs: number[];
  passCount: number;
  k: number;
  falsifies: string;
  failedFields: FieldGrade[];
  disposition: TriageDispositionKind | "UNTRIAGED";
  /** True when the failure was a transport/schema/truncation error rather than a graded decision. */
  needsRerun: boolean;
  rationale: string;
}

export interface LockArtifactEntry {
  key: string;
  path: string;
  sha256: string;
  bytes: number;
  optional?: boolean;
}

export interface LockManifest {
  schemaVersion: number;
  generatedAt: string;
  triageDispositionNote: string;
  entries: LockArtifactEntry[];
}

/**
 * How a run was authorized under the tier law of `docs/eval-tiers.md`.
 *
 * - `default-smoke` — no `--profile` flag; the harness default selected T1.
 * - `why-full` — explicit `--profile full` with a recorded `--why-full` reason.
 * - `legacy-exempt` — a registered frozen evidence driver re-run verbatim.
 * - `targeted-subset` — `--profile full` narrowed by `--cases`; not a matrix burn.
 * - `legacy-report` — synthesized when merging an artifact written before the
 *   tier law was encoded, so the gap is visible rather than implied.
 */
export type TierJustificationKind =
  | "default-smoke"
  | "why-full"
  | "legacy-exempt"
  | "targeted-subset"
  | "legacy-report";

/**
 * The tier law a run executed under, recorded on every artifact so an unplanned
 * full-matrix burn is visible in the evidence rather than discovered in the quota
 * window (design/02 amendment 2026-12-04).
 */
export interface TierLaw {
  /** Version of the tier-law encoding that produced this record. */
  version: string;
  /** Tier in `docs/eval-tiers.md`: T1 = iteration loop, T2 = certification. */
  tier: "T1" | "T2";
  profile: EvalProfile;
  /** False when the profile came from the harness default, not an explicit flag. */
  profileExplicit: boolean;
  /** Cases the profile selects out of the corpus. */
  profileCaseCount: number;
  /** Cases actually executed (profile selection intersected with `--cases`). */
  executedCaseCount: number;
  k: number;
  concurrency: number;
  /** True when the whole profile selection ran (no `--cases` narrowing). */
  fullMatrix: boolean;
  caseFilter?: string[];
  justificationKind: TierJustificationKind;
  /** `--why-full` text, or the registered driver path for a legacy-exempt run. */
  justification?: string;
  /** Same-day control this run is paired against, declared with `--pair-with`. */
  sameDayPairingPartner?: string;
}

export interface EvalReport {
  schemaVersion: number;
  generatedAt: string;
  profile: EvalProfile;
  k: number;
  model: string;
  baseUrl: string;
  reasoningEffort?: string;
  concurrency?: number;
  maxOutputTokens?: number;
  corpusSessionId: string;
  corpusVersion?: string;
  corpusCaseCount: number;
  corpusFamilyCounts: Record<CaseFamily, number>;
  lockVerified: boolean;
  /** SHA-256 of the locked corpus file this report was produced under. */
  corpusLockSha256?: string;
  /** Which `submit_decision` schema variant was on the wire and its locked sha256. */
  schemaVariant?: "v1" | "v2" | "custom";
  schemaSha256?: string;
  /** When non-empty, this report patched the listed case IDs from a prior run (targeted rerun). */
  patchedCaseIds?: string[];
  /** Path of the prior results file that was patched, if any. */
  patchedFrom?: string;
  /**
   * Tier law this artifact ran under. Optional only so pre-tier-law artifacts still
   * parse; `runL2Benchmark` always emits it.
   */
  tierLaw?: TierLaw;
  candidates: CandidateEvalResult[];
  comparisons: PairedComparison[];
  triageSkeleton: TriageSkeletonEntry[];
}
