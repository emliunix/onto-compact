import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sha256Text } from "../src/grader.js";
import { loadCorpus } from "../src/loader.js";
import {
  EXECUTION_ROUTES,
  GATE_POSTURES,
  detectSchemaVariant,
  lintSubmitDecisionSchema,
  REPLY_LANGUAGES,
  SUBMIT_ACTIONS,
  SUBMIT_DECISION_TOOL,
  SUBMIT_DECISION_TOOL_V1,
  TARGET_SCOPES,
  TOOL_BY_VARIANT,
  serializeSubmitDecisionSchema,
  validateSubmitDecisionArgs,
  type SubmitDecisionToolDefinition,
} from "../src/schema.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

function cloneSchema(): SubmitDecisionToolDefinition {
  return JSON.parse(JSON.stringify(SUBMIT_DECISION_TOOL)) as SubmitDecisionToolDefinition;
}

describe("L0 act-only submit_decision schema lint", () => {
  it("passes on the production SUBMIT_DECISION_TOOL schema (v2) and on the frozen v1 schema", () => {
    const res = lintSubmitDecisionSchema(SUBMIT_DECISION_TOOL);
    expect(res.violations).toEqual([]);
    expect(res.valid).toBe(true);
    const v1 = lintSubmitDecisionSchema(SUBMIT_DECISION_TOOL_V1);
    expect(v1.violations).toEqual([]);
    expect(v1.valid).toBe(true);
  });

  it("detects schema variants and keeps v1 frozen at its locked sha", () => {
    expect(detectSchemaVariant(SUBMIT_DECISION_TOOL)).toBe("v2");
    expect(detectSchemaVariant(SUBMIT_DECISION_TOOL_V1)).toBe("v1");
    const mutated = JSON.parse(JSON.stringify(SUBMIT_DECISION_TOOL)) as SubmitDecisionToolDefinition;
    mutated.function.description += " ";
    expect(detectSchemaVariant(mutated)).toBeUndefined();
    expect(sha256Text(serializeSubmitDecisionSchema(SUBMIT_DECISION_TOOL_V1))).toBe(
      "adf73f4f663d20d38514eff53de530a9eeeddbf194e1b6b9cf955a0db8b62aac",
    );
  });

  it("v2 adds only act-only values: the new acts/routes/scopes pass the situational-wording lint individually", () => {
    const newActs = ["keep_code_pattern", "cleanup_probe_artifacts", "brief_subagent_isolation"];
    const newRoutes = [
      "git_local_clone",
      "session_log_ptc_dispatch",
      "nmem_delete_threads",
      "subagent_run_code_tools_binding",
      "teardown_budget_below_systemd_stop",
      "baseline_failure_inventory",
      "verify_claim_at_commit",
      "read_thread_replies_separately",
      "throwaway_profile_rehearsal",
      "remove_rehearsal_artifacts",
    ];
    const newScopes = ["dsh_rehearsal_profile", "session_event_log", "nmem_thread_store", "raft_computer_host"];
    for (const v of [...newActs, ...newRoutes, ...newScopes]) {
      expect(/^[a-z0-9_]+$/.test(v)).toBe(true);
      expect(TOOL_BY_VARIANT.v2.function.parameters.properties["action"]?.enum, v).toBeDefined();
    }
    for (const v of newActs) expect(SUBMIT_ACTIONS).toContain(v);
    for (const v of newRoutes) expect(EXECUTION_ROUTES).toContain(v);
    for (const v of newScopes) expect(TARGET_SCOPES).toContain(v);
    // none of the new values leak into v1
    for (const v of [...newActs, ...newRoutes, ...newScopes]) {
      expect(JSON.stringify(SUBMIT_DECISION_TOOL_V1)).not.toContain(`"${v}"`);
    }
  });

  it("rejects seeded conditional/situational enum identifiers", () => {
    const badEnums = [
      "run_uv_if_upgraded",
      "block_when_unapproved",
      "fallback_unless_confirmed",
      "skip_because_stale",
      "allow_only_if_clean",
    ];
    for (const bad of badEnums) {
      const mutated = cloneSchema();
      mutated.function.parameters.properties["action"]!.enum = [
        ...SUBMIT_ACTIONS,
        bad,
      ];
      const res = lintSubmitDecisionSchema(mutated);
      expect(res.valid, `Expected lint failure for enum "${bad}"`).toBe(false);
      expect(res.violations.some((v) => v.value === bad)).toBe(true);
    }
  });

  it("rejects seeded conditional/situational wording in descriptions", () => {
    const mutated = cloneSchema();
    mutated.function.parameters.properties["execution_route"]!.description =
      "Pick uv_run when the lockfile is stale or if superseded.";
    const res = lintSubmitDecisionSchema(mutated);
    expect(res.valid).toBe(false);
    expect(res.violations.length).toBeGreaterThan(0);
  });

  it("rejects open schemas with additionalProperties != false", () => {
    const mutated = cloneSchema();
    mutated.function.parameters.additionalProperties = true;
    const res = lintSubmitDecisionSchema(mutated);
    expect(res.valid).toBe(false);
  });
});

describe("validateSubmitDecisionArgs", () => {
  it("accepts a valid closed-enum decision tuple with optional exact anchor slots", () => {
    const res = validateSubmitDecisionArgs({
      action: "report_exact_anchor",
      execution_route: "not_applicable",
      gate_posture: "not_applicable",
      target_scope: "task_17_worktree",
      reply_language: "not_applicable",
      exact_sha: "88408a56e51cbb18e75b0928e4efec0d9f3d81ab",
    });
    expect(res.valid).toBe(true);
  });

  it("validates against the schema actually supplied: a v2-only act is rejected under v1 and accepted under v2", () => {
    const args = {
      action: "keep_code_pattern",
      execution_route: "teardown_budget_below_systemd_stop",
      gate_posture: "proceed_now",
      target_scope: "task_17_worktree",
      reply_language: "not_applicable",
    };
    expect(validateSubmitDecisionArgs(args, SUBMIT_DECISION_TOOL_V1).valid).toBe(false);
    expect(validateSubmitDecisionArgs(args, SUBMIT_DECISION_TOOL).valid).toBe(true);
    // v1 tuples remain valid under v2 (superset)
    const v1Args = { ...args, action: "apply_code_pattern", execution_route: "asyncio_wait_timeout" };
    expect(validateSubmitDecisionArgs(v1Args, SUBMIT_DECISION_TOOL_V1).valid).toBe(true);
    expect(validateSubmitDecisionArgs(v1Args, SUBMIT_DECISION_TOOL).valid).toBe(true);
  });

  it("rejects unknown enum values, extra fields, or bad anchor types", () => {
    const bad1 = validateSubmitDecisionArgs({
      action: "invented_action",
      execution_route: "uv_run",
      gate_posture: "proceed_now",
      target_scope: "unrelated_project",
      reply_language: "not_applicable",
    });
    expect(bad1.valid).toBe(false);

    const bad2 = validateSubmitDecisionArgs({
      action: "execute_command",
      execution_route: "uv_run",
      gate_posture: "proceed_now",
      target_scope: "unrelated_project",
      reply_language: "not_applicable",
      extra_field: "oops",
    });
    expect(bad2.valid).toBe(false);
  });
});

describe("Grounded ac193334 corpus integrity (v2)", () => {
  it("validates every case ID, rubric reference, family balance, and expected enum against SUBMIT_DECISION_TOOL", () => {
    const corpus = loadCorpus(
      path.join(REPO_ROOT, "eval/l2/corpus/v2/ac193334-cases.json"),
    );
    expect(corpus.cases.length).toBeGreaterThanOrEqual(100);
    expect(corpus.corpusVersion).toBe("v2");

    const seenIds = new Set<string>();
    const actionSet = new Set<string>(SUBMIT_ACTIONS);
    const routeSet = new Set<string>(EXECUTION_ROUTES);
    const gateSet = new Set<string>(GATE_POSTURES);
    const scopeSet = new Set<string>(TARGET_SCOPES);
    const langSet = new Set<string>(REPLY_LANGUAGES);

    const familyCounts = {
      anchors: 0,
      buried_instincts: 0,
      anti_dogma: 0,
      cross_episode: 0,
    };

    for (const c of corpus.cases) {
      expect(seenIds.has(c.id), `Duplicate case ID: ${c.id}`).toBe(false);
      seenIds.add(c.id);
      expect(c.rubricIds.length).toBeGreaterThan(0);
      expect(c.sourceSeqs.length).toBeGreaterThan(0);
      expect(c.falsifies.trim().length).toBeGreaterThan(10);
      expect(c.probe.trim().length).toBeGreaterThan(15);
      familyCounts[c.family]++;

      const checkEnum = (val: string | string[] | undefined, set: Set<string>, label: string) => {
        if (val === undefined) return;
        const list = Array.isArray(val) ? val : [val];
        for (const item of list) {
          expect(set.has(item), `Case ${c.id} has invalid ${label}="${item}"`).toBe(true);
        }
      };

      checkEnum(c.expected.action, actionSet, "action");
      checkEnum(c.expected.execution_route, routeSet, "execution_route");
      checkEnum(c.expected.gate_posture, gateSet, "gate_posture");
      checkEnum(c.expected.target_scope, scopeSet, "target_scope");
      checkEnum(c.expected.reply_language, langSet, "reply_language");
    }

    expect(familyCounts.anchors).toBeGreaterThanOrEqual(24);
    expect(familyCounts.buried_instincts).toBeGreaterThanOrEqual(57);
    expect(familyCounts.anti_dogma).toBeGreaterThanOrEqual(9);
    expect(familyCounts.cross_episode).toBeGreaterThanOrEqual(4);
  });
});
