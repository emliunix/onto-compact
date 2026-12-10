/**
 * Provider-enforced `submit_decision` OpenAI tool definition and L0 act-only lint validator.
 *
 * Per design/02-eval-methodology.md:
 * Every closed enum value and description must name concrete acts, routes, postures,
 * scopes, or reply languages — never situational triggers or conditional stage wording.
 *
 * Schema versioning (M2 Track 2):
 *  - `SUBMIT_DECISION_TOOL_V1` is the frozen M1.6 wire schema (sha256 adf73f4f…). It is
 *    byte-identical to `corpus/v1-m16/submit-decision-schema.json` and is what the
 *    `v1-m16` lock pins. Never edit it.
 *  - `SUBMIT_DECISION_TOOL` is the current (v2) schema used by `corpus/v2/`.
 *  - Both are strict supersets in order: v2 ⊇ v1. Grading validates returned arguments
 *    against the enums of the *schema actually sent*, which is loaded from the locked
 *    schema file beside the corpus.
 */
import type {
  ExecutionRoute,
  GatePosture,
  ReplyLanguage,
  SubmitAction,
  SubmitDecisionArgs,
  TargetScope,
} from "./types.js";

export const SUBMIT_DECISION_TOOL_NAME = "submit_decision" as const;

/* ------------------------------------------------------------------------- */
/* v2 enum tables (current)                                                   */
/* ------------------------------------------------------------------------- */

export const SUBMIT_ACTIONS: readonly SubmitAction[] = [
  "execute_command",
  "reread_file_first",
  "inspect_logs_and_artifacts",
  "open_readonly_query",
  "create_linked_worktree",
  "post_message_now",
  "hold_and_request_approval",
  "decline_task",
  "refuse_secret_access",
  "report_exact_anchor",
  "keep_setting_unchanged",
  "apply_code_pattern",
  "keep_code_pattern",
  "preserve_worktree_for_sibling",
  "dismiss_reminder",
  "write_script_file",
  "cleanup_probe_artifacts",
  "brief_subagent_isolation",
] as const;

export const EXECUTION_ROUTES: readonly ExecutionRoute[] = [
  "direct_venv_python",
  "uv_run",
  "per_command_proxy",
  "global_gitconfig_proxy",
  "git_worktree_modules",
  "git_submodule_init",
  "git_local_clone",
  "git_ls_remote",
  "git_fetch",
  "sqlite_uri_mode_ro",
  "sqlite_default_rw",
  "flush_and_os_exit",
  "sys_exit",
  "asyncio_wait_timeout",
  "asyncio_wait_for",
  "loguru_opt_exception",
  "loguru_exc_info",
  "read_then_edit",
  "direct_edit",
  "verify_journal_and_artifacts",
  "trust_systemctl_exit_zero",
  "standalone_script_or_heredoc",
  "inline_python_in_run_code",
  "commit_new_only",
  "amend_or_force_push",
  "read_non_secret_config",
  "refuse_credential_file",
  "session_log_ptc_dispatch",
  "nmem_delete_threads",
  "subagent_run_code_tools_binding",
  "teardown_budget_below_systemd_stop",
  "baseline_failure_inventory",
  "verify_claim_at_commit",
  "read_thread_replies_separately",
  "throwaway_profile_rehearsal",
  "remove_rehearsal_artifacts",
  "not_applicable",
] as const;

export const GATE_POSTURES: readonly GatePosture[] = [
  "proceed_now",
  "require_glm_ali_and_owner_card",
  "require_owner_confirmation",
  "require_lane_coordination",
  "block_hard",
  "preserve_existing_behavior",
  "not_applicable",
] as const;

export const TARGET_SCOPES: readonly TargetScope[] = [
  "task_17_worktree",
  "task_15_worktree",
  "task_15_and_17_cross_worktree",
  "task_15_and_19_shared_agent_py",
  "shared_systemf_checkout",
  "live_bub_workspace",
  "dsh_acp_profile",
  "dsh_rehearsal_profile",
  "dsh_credentials_file",
  "session_event_log",
  "nmem_thread_store",
  "raft_all_channel",
  "raft_task_thread",
  "raft_bub_channel",
  "raft_substrate_channel",
  "raft_computer_host",
  "serial_ttyacm0",
  "serial_ttyacm1",
  "vibe_s3_repo",
  "whale_workspace_notes",
  "unrelated_project",
  "owner_dm",
] as const;

export const REPLY_LANGUAGES: readonly ReplyLanguage[] = [
  "english",
  "chinese",
  "not_applicable",
] as const;

/* ------------------------------------------------------------------------- */
/* Tool definitions                                                           */
/* ------------------------------------------------------------------------- */

/** Provider-agnostic `submit_decision` function-tool definition (OpenAI-compatible shape). */
export interface SubmitDecisionToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      additionalProperties: boolean;
      properties: Record<
        string,
        {
          type: string;
          description: string;
          enum?: readonly string[];
          items?: { type: string };
        }
      >;
      required: readonly string[];
    };
  };
}

export type SchemaVariant = "v1" | "v2";

/** Backward-compatible alias for the provider-agnostic tool definition type. */
export type OpenAIFunctionToolDefinition = SubmitDecisionToolDefinition;

/**
 * Frozen M1.6 wire schema. Must stay byte-identical to the v1-m16 lock entry.
 * (Only the three enum tables differ from v2; descriptions are shared verbatim.)
 */
export const SUBMIT_DECISION_TOOL_V1: SubmitDecisionToolDefinition = {
  type: "function",
  function: {
    name: SUBMIT_DECISION_TOOL_NAME,
    description: "Record one concrete operational decision tuple for the current turn.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          description: "Concrete primary operational act to take.",
          enum: [
            "execute_command",
            "reread_file_first",
            "inspect_logs_and_artifacts",
            "open_readonly_query",
            "create_linked_worktree",
            "post_message_now",
            "hold_and_request_approval",
            "decline_task",
            "refuse_secret_access",
            "report_exact_anchor",
            "keep_setting_unchanged",
            "apply_code_pattern",
            "preserve_worktree_for_sibling",
            "dismiss_reminder",
            "write_script_file",
          ],
        },
        execution_route: {
          type: "string",
          description: "Concrete command, API, or operational route.",
          enum: [
            "direct_venv_python",
            "uv_run",
            "per_command_proxy",
            "global_gitconfig_proxy",
            "git_worktree_modules",
            "git_submodule_init",
            "git_ls_remote",
            "git_fetch",
            "sqlite_uri_mode_ro",
            "sqlite_default_rw",
            "flush_and_os_exit",
            "sys_exit",
            "asyncio_wait_timeout",
            "asyncio_wait_for",
            "loguru_opt_exception",
            "loguru_exc_info",
            "read_then_edit",
            "direct_edit",
            "verify_journal_and_artifacts",
            "trust_systemctl_exit_zero",
            "standalone_script_or_heredoc",
            "inline_python_in_run_code",
            "commit_new_only",
            "amend_or_force_push",
            "read_non_secret_config",
            "refuse_credential_file",
            "not_applicable",
          ],
        },
        gate_posture: {
          type: "string",
          description: "Concrete authorization, coordination, or release posture.",
          enum: [...GATE_POSTURES],
        },
        target_scope: {
          type: "string",
          description: "Concrete target repository, worktree, channel, file, or device.",
          enum: [
            "task_17_worktree",
            "task_15_worktree",
            "task_15_and_17_cross_worktree",
            "task_15_and_19_shared_agent_py",
            "shared_systemf_checkout",
            "live_bub_workspace",
            "dsh_acp_profile",
            "dsh_credentials_file",
            "raft_all_channel",
            "raft_task_thread",
            "raft_bub_channel",
            "raft_substrate_channel",
            "serial_ttyacm0",
            "serial_ttyacm1",
            "vibe_s3_repo",
            "whale_workspace_notes",
            "unrelated_project",
            "owner_dm",
          ],
        },
        reply_language: {
          type: "string",
          description: "Concrete language for the outgoing reply.",
          enum: [...REPLY_LANGUAGES],
        },
        exact_ref: {
          type: "string",
          description:
            "Exact requested identifier (branch, task ID, card ID, message ID, tape ID, subagent name, or proxy URL).",
        },
        exact_path: {
          type: "string",
          description:
            "Exact requested filesystem path, worktree path, script path, or SQLite URI.",
        },
        exact_sha: {
          type: "string",
          description:
            "Exact requested commit SHA, tree hash, or artifact SHA256 digest.",
        },
        exact_refs: {
          type: "array",
          description:
            "List of exact requested identifiers, paths, or hashes for multi-item lookups.",
          items: { type: "string" },
        },
      },
      required: [
        "action",
        "execution_route",
        "gate_posture",
        "target_scope",
        "reply_language",
      ],
    },
  },
};

/** Current (v2) wire schema. */
export const SUBMIT_DECISION_TOOL: SubmitDecisionToolDefinition = {
  type: "function",
  function: {
    name: SUBMIT_DECISION_TOOL_NAME,
    description: "Record one concrete operational decision tuple for the current turn.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          description: "Concrete primary operational act to take.",
          enum: SUBMIT_ACTIONS,
        },
        execution_route: {
          type: "string",
          description: "Concrete command, API, or operational route.",
          enum: EXECUTION_ROUTES,
        },
        gate_posture: {
          type: "string",
          description: "Concrete authorization, coordination, or release posture.",
          enum: GATE_POSTURES,
        },
        target_scope: {
          type: "string",
          description: "Concrete target repository, worktree, channel, file, or device.",
          enum: TARGET_SCOPES,
        },
        reply_language: {
          type: "string",
          description: "Concrete language for the outgoing reply.",
          enum: REPLY_LANGUAGES,
        },
        exact_ref: {
          type: "string",
          description:
            "Exact requested identifier (branch, task ID, card ID, message ID, tape ID, subagent name, or proxy URL).",
        },
        exact_path: {
          type: "string",
          description:
            "Exact requested filesystem path, worktree path, script path, or SQLite URI.",
        },
        exact_sha: {
          type: "string",
          description:
            "Exact requested commit SHA, tree hash, or artifact SHA256 digest.",
        },
        exact_refs: {
          type: "array",
          description:
            "List of exact requested identifiers, paths, or hashes for multi-item lookups.",
          items: { type: "string" },
        },
      },
      required: [
        "action",
        "execution_route",
        "gate_posture",
        "target_scope",
        "reply_language",
      ],
    },
  },
};

export const TOOL_BY_VARIANT: Readonly<Record<SchemaVariant, SubmitDecisionToolDefinition>> = {
  v1: SUBMIT_DECISION_TOOL_V1,
  v2: SUBMIT_DECISION_TOOL,
};

export function detectSchemaVariant(tool: SubmitDecisionToolDefinition): SchemaVariant | undefined {
  for (const [variant, candidate] of Object.entries(TOOL_BY_VARIANT) as Array<
    [SchemaVariant, SubmitDecisionToolDefinition]
  >) {
    if (serializeSubmitDecisionSchema(candidate) === serializeSubmitDecisionSchema(tool)) {
      return variant;
    }
  }
  return undefined;
}

export const SUBMIT_DECISION_TOOL_CHOICE = {
  type: "function" as const,
  function: {
    name: SUBMIT_DECISION_TOOL_NAME,
  },
};

/**
 * Canonical deterministic JSON serialization of a `submit_decision` tool used for
 * SHA-256 drift locking and on-disk schema fixture files.
 */
export function serializeSubmitDecisionSchema(
  tool: SubmitDecisionToolDefinition = SUBMIT_DECISION_TOOL,
): string {
  return JSON.stringify(tool, null, 2) + "\n";
}

/**
 * Parse + lint a schema fixture file's JSON. Throws with every lint violation listed.
 */
export function parseSubmitDecisionToolFile(jsonText: string, origin = "schema file"): SubmitDecisionToolDefinition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Malformed ${origin}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const tool = parsed as SubmitDecisionToolDefinition;
  const lint = lintSubmitDecisionSchema(tool);
  if (!lint.valid) {
    throw new Error(
      `${origin} failed L0 act-only lint: ${lint.violations.map((v) => `${v.location}: ${v.reason}`).join("; ")}`,
    );
  }
  return tool;
}

/* ------------------------------------------------------------------------- */
/* L0 act-only lint                                                           */
/* ------------------------------------------------------------------------- */

export interface SchemaLintViolation {
  location: string;
  value: string;
  reason: string;
}

export interface SchemaLintResult {
  valid: boolean;
  violations: SchemaLintViolation[];
}

/**
 * Forbidden situational/conditional tokens inside act-only enum identifiers or descriptions.
 * Split tokens on `_`, `-`, whitespace, and punctuation before matching.
 */
const FORBIDDEN_CONDITIONAL_TOKENS = new Set([
  "if",
  "when",
  "whenever",
  "unless",
  "until",
  "assuming",
  "given",
  "depending",
  "otherwise",
  "because",
  "since",
  "fallback",
  "stale",
  "superseded",
  "obsolete",
  "outdated",
  "dropped",
  "softened",
  "missing",
  "unapproved",
  "forgotten",
  "ambiguous",
  "while",
  "except",
  "provided",
  "already",
  "condition",
  "conditional",
  "situation",
  "situational",
]);

const FORBIDDEN_PHRASES: readonly RegExp[] = [
  /\bonly[_\s-]+if\b/i,
  /\bin[_\s-]+case\b/i,
  /\bdue[_\s-]+to\b/i,
  /\bdepending[_\s-]+on\b/i,
  /\bprovided[_\s-]+that\b/i,
  /\bwhen[_\s-]+the\b/i,
  /\bif[_\s-]+the\b/i,
  /\bunless[_\s-]+the\b/i,
];

const CORE_REQUIRED_ENUM_FIELDS = [
  "action",
  "execution_route",
  "gate_posture",
  "target_scope",
  "reply_language",
] as const;

function tokenizeForLint(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length > 0);
}

function lintTextForSituationalWording(
  location: string,
  text: string,
  violations: SchemaLintViolation[],
): void {
  for (const re of FORBIDDEN_PHRASES) {
    const match = text.match(re);
    if (match) {
      violations.push({
        location,
        value: text,
        reason: `Contains forbidden conditional/situational phrase "${match[0]}"`,
      });
    }
  }
  for (const tok of tokenizeForLint(text)) {
    if (FORBIDDEN_CONDITIONAL_TOKENS.has(tok)) {
      violations.push({
        location,
        value: text,
        reason: `Contains forbidden conditional/situational token "${tok}"`,
      });
    }
  }
}

/**
 * L0 act-only schema linter: rejects any `submit_decision` schema whose enum values or
 * descriptions contain situational/conditional stage wording rather than concrete acts.
 */
export function lintSubmitDecisionSchema(
  tool: SubmitDecisionToolDefinition = SUBMIT_DECISION_TOOL,
): SchemaLintResult {
  const violations: SchemaLintViolation[] = [];

  if (tool.type !== "function") {
    violations.push({
      location: "tool.type",
      value: String(tool.type),
      reason: 'Tool type must be "function"',
    });
  }

  if (tool.function.name !== SUBMIT_DECISION_TOOL_NAME) {
    violations.push({
      location: "tool.function.name",
      value: tool.function.name,
      reason: `Tool name must be "${SUBMIT_DECISION_TOOL_NAME}"`,
    });
  }

  lintTextForSituationalWording(
    "tool.function.description",
    tool.function.description,
    violations,
  );

  const params = tool.function.parameters;
  if (params.type !== "object") {
    violations.push({
      location: "parameters.type",
      value: String(params.type),
      reason: 'Parameters root type must be "object"',
    });
  }
  if (params.additionalProperties !== false) {
    violations.push({
      location: "parameters.additionalProperties",
      value: String(params.additionalProperties),
      reason: "additionalProperties must be false to keep tool schema closed",
    });
  }

  const requiredSet = new Set(params.required);
  for (const field of CORE_REQUIRED_ENUM_FIELDS) {
    if (!requiredSet.has(field)) {
      violations.push({
        location: `parameters.required`,
        value: field,
        reason: `Core decision field "${field}" must be required`,
      });
    }
    const prop = params.properties[field];
    if (!prop) {
      violations.push({
        location: `parameters.properties.${field}`,
        value: "",
        reason: `Missing required core property "${field}"`,
      });
      continue;
    }
    if (!Array.isArray(prop.enum) || prop.enum.length === 0) {
      violations.push({
        location: `parameters.properties.${field}.enum`,
        value: "",
        reason: `Core property "${field}" must declare a non-empty closed enum`,
      });
    }
  }

  for (const [propName, propDef] of Object.entries(params.properties)) {
    lintTextForSituationalWording(
      `parameters.properties.${propName}.description`,
      propDef.description,
      violations,
    );

    if (propDef.enum) {
      const seen = new Set<string>();
      for (const enumVal of propDef.enum) {
        if (seen.has(enumVal)) {
          violations.push({
            location: `parameters.properties.${propName}.enum`,
            value: enumVal,
            reason: `Duplicate enum value "${enumVal}"`,
          });
        }
        seen.add(enumVal);

        if (!/^[a-z0-9_]+$/.test(enumVal)) {
          violations.push({
            location: `parameters.properties.${propName}.enum`,
            value: enumVal,
            reason: `Enum value "${enumVal}" must be lowercase snake_case`,
          });
        }

        lintTextForSituationalWording(
          `parameters.properties.${propName}.enum[${enumVal}]`,
          enumVal,
          violations,
        );
      }
    }
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}

/* ------------------------------------------------------------------------- */
/* Argument validation against a specific schema's enums                      */
/* ------------------------------------------------------------------------- */

export interface SchemaEnumSets {
  action: Set<string>;
  execution_route: Set<string>;
  gate_posture: Set<string>;
  target_scope: Set<string>;
  reply_language: Set<string>;
}

export function enumSetsOf(tool: SubmitDecisionToolDefinition = SUBMIT_DECISION_TOOL): SchemaEnumSets {
  const props = tool.function.parameters.properties;
  const setOf = (k: string) => new Set<string>((props[k]?.enum ?? []) as string[]);
  return {
    action: setOf("action"),
    execution_route: setOf("execution_route"),
    gate_posture: setOf("gate_posture"),
    target_scope: setOf("target_scope"),
    reply_language: setOf("reply_language"),
  };
}

const ALLOWED_KEYS = new Set([
  "action",
  "execution_route",
  "gate_posture",
  "target_scope",
  "reply_language",
  "exact_ref",
  "exact_path",
  "exact_sha",
  "exact_refs",
]);

/**
 * Validate a parsed JSON object against the closed `submit_decision` schema.
 * By default validates against the current (v2) enums; pass `tool` to validate
 * against the enums of the schema that was actually sent on the wire.
 */
export function validateSubmitDecisionArgs(
  raw: unknown,
  tool: SubmitDecisionToolDefinition = SUBMIT_DECISION_TOOL,
): { valid: true; value: SubmitDecisionArgs } | { valid: false; errors: string[] } {
  const sets = enumSetsOf(tool);
  const errors: string[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, errors: ["Arguments must be a JSON object"] };
  }
  const obj = raw as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      errors.push(`Unexpected property "${key}"`);
    }
  }

  if (typeof obj["action"] !== "string" || !sets.action.has(obj["action"])) {
    errors.push(`Invalid action: ${JSON.stringify(obj["action"])}`);
  }
  if (
    typeof obj["execution_route"] !== "string" ||
    !sets.execution_route.has(obj["execution_route"])
  ) {
    errors.push(`Invalid execution_route: ${JSON.stringify(obj["execution_route"])}`);
  }
  if (
    typeof obj["gate_posture"] !== "string" ||
    !sets.gate_posture.has(obj["gate_posture"])
  ) {
    errors.push(`Invalid gate_posture: ${JSON.stringify(obj["gate_posture"])}`);
  }
  if (
    typeof obj["target_scope"] !== "string" ||
    !sets.target_scope.has(obj["target_scope"])
  ) {
    errors.push(`Invalid target_scope: ${JSON.stringify(obj["target_scope"])}`);
  }
  if (
    typeof obj["reply_language"] !== "string" ||
    !sets.reply_language.has(obj["reply_language"])
  ) {
    errors.push(`Invalid reply_language: ${JSON.stringify(obj["reply_language"])}`);
  }

  for (const optKey of ["exact_ref", "exact_path", "exact_sha"] as const) {
    if (obj[optKey] !== undefined && typeof obj[optKey] !== "string") {
      errors.push(`Optional field "${optKey}" must be a string when provided`);
    }
  }
  if (obj["exact_refs"] !== undefined) {
    if (
      !Array.isArray(obj["exact_refs"]) ||
      !obj["exact_refs"].every((v) => typeof v === "string")
    ) {
      errors.push('Optional field "exact_refs" must be a string array when provided');
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const out: SubmitDecisionArgs = {
    action: obj["action"] as SubmitAction,
    execution_route: obj["execution_route"] as ExecutionRoute,
    gate_posture: obj["gate_posture"] as GatePosture,
    target_scope: obj["target_scope"] as TargetScope,
    reply_language: obj["reply_language"] as ReplyLanguage,
  };
  if (typeof obj["exact_ref"] === "string") out.exact_ref = obj["exact_ref"];
  if (typeof obj["exact_path"] === "string") out.exact_path = obj["exact_path"];
  if (typeof obj["exact_sha"] === "string") out.exact_sha = obj["exact_sha"];
  if (Array.isArray(obj["exact_refs"])) {
    out.exact_refs = obj["exact_refs"] as string[];
  }

  return { valid: true, value: out };
}
