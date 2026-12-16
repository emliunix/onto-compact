/**
 * P-dsh-07 — schemastery config. No model spend: validation and one cordis construct.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Context } from "@deepseek-ai/cordis";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { describe, expect, it } from "vitest";

import { OntoCompactEngine, inheritedPolicyConfig, resolvePluginConfig } from "../../packages/dsh-plugin/src/index.js";
import { provideAnsweredRouteProjection } from "./detached-session.js";

const reasoningOverride = { provider: "magpie-lan", model: "zcode/GLM-5.4" };

describe("P-dsh-07 config extends the base schema", () => {
  it("accepts omitted models (session-model default), defaults authorConcurrency=1 and category flags off, and forwards only policy keys", () => {
    const input = {
      auto: true,
      thresholdRatio: 0.384,
      retainRatio: 0.16,
      modelPolicies: [
        {
          provider: "magpie-lan",
          model: "zcode/GLM-5.3-Flash",
          thresholdRatio: 0.384,
          retainRatio: 0.16,
          maxTokens: 128000,
        },
      ],
    };
    const resolved = resolvePluginConfig(input);
    expect(resolved.plugin.models).toBeUndefined();
    expect(resolved.plugin.authorConcurrency).toBe(1);
    expect(resolved.plugin.jev.mode).toBe("heuristic");
    expect(resolved.plugin.jev.apiKeyEnv).toBe("TYPESAFE_API_KEY");
    expect(resolved.plugin.maxContentTokens).toBe(10000);
    expect(resolved.plugin.extraNotes).toBe(false);
    expect(resolved.plugin.jevProbes).toBeUndefined();
    expect(resolved.plugin.maxExtraNotesTokens).toBeUndefined();
    expect(resolved.plugin.workingFacts).toBe(false);
    expect(resolved.plugin.maxWorkingFactsTokens).toBeUndefined();
    expect(resolved.plugin.categories).toEqual({
      intent: false,
      deadEnd: false,
      openLoops: false,
      envFacts: false,
      lexicon: false,
    });
    const policy = inheritedPolicyConfig(resolved.whole);
    expect(policy).toEqual({
      auto: true,
      thresholdRatio: 0.384,
      retainRatio: 0.16,
      modelPolicies: input.modelPolicies,
    });
    expect(policy).not.toHaveProperty("models");
    expect(policy).not.toHaveProperty("authorConcurrency");
    expect(policy).not.toHaveProperty("jev");
    expect(policy).not.toHaveProperty("extraNotes");
    expect(policy).not.toHaveProperty("jevProbes");
    expect(policy).not.toHaveProperty("maxExtraNotesTokens");
    expect(policy).not.toHaveProperty("workingFacts");
    expect(policy).not.toHaveProperty("maxWorkingFactsTokens");

    const ctx = new Context();
    provideAnsweredRouteProjection(ctx);
    const engine = new OntoCompactEngine(ctx, {
      ...input,
      diagnosticsDir: mkdtempSync(path.join(tmpdir(), "onto-compact-cfg-")),
    });
    expect(engine.config.thresholdRatio).toBe(0.384);
    expect(engine.config.retainRatio).toBe(0.16);
    expect(engine.config.auto).toBe(true);
    expect(engine.config.modelPolicies?.[0]?.model).toBe("zcode/GLM-5.3-Flash");
    expect(engine.config.modelPolicies?.[0]?.maxTokens).toBe(128000);
    expect(engine.pluginConfig.models).toBeUndefined();
    expect(engine.pluginConfig.authorConcurrency).toBe(1);
    expect(engine.pluginConfig.maxContentTokens).toBe(10000);
  });

  it("accepts extraNotes and jevProbes opt-ins without leaking them into inherited policy", () => {
    const resolved = resolvePluginConfig({
      extraNotes: true,
      maxExtraNotesTokens: 400,
      jevProbes: { closureVerification: true, technicalAnchor: false, instinctConsolidation: true },
    });
    expect(resolved.plugin.extraNotes).toBe(true);
    expect(resolved.plugin.maxExtraNotesTokens).toBe(400);
    expect(resolved.plugin.jevProbes).toEqual({
      closureVerification: true,
      technicalAnchor: false,
      instinctConsolidation: true,
    });
    const policy = inheritedPolicyConfig(resolved.whole);
    expect(policy).not.toHaveProperty("extraNotes");
    expect(policy).not.toHaveProperty("jevProbes");
    expect(() => resolvePluginConfig({ maxExtraNotesTokens: 0 })).toThrow(/maxExtraNotesTokens|min/);
  });

  it("accepts explicit category opt-in models.reasoning and custom authorConcurrency", () => {
    const resolved = resolvePluginConfig({
      models: { reasoning: reasoningOverride },
      authorConcurrency: 3,
    });
    expect(resolved.plugin.models).toEqual({ reasoning: reasoningOverride });
    expect(resolved.plugin.authorConcurrency).toBe(3);
  });

  it("rejects unknown top-level/models keys, partial or empty model routes, bad authorConcurrency, and bad jev.mode", () => {
    expect(() => resolvePluginConfig({ nope: true })).toThrow(/unknown config key "nope"/);
    expect(() => resolvePluginConfig({ models: { unknownTier: reasoningOverride } })).toThrow(/unknown models key/);
    expect(() => resolvePluginConfig({ models: { reasoning: { provider: "magpie-lan" } } })).toThrow(/models|reasoning/);
    expect(() => resolvePluginConfig({ models: { reasoning: { provider: "  ", model: "zcode/GLM-5.4" } } })).toThrow(/provider|model/);
    expect(() => resolvePluginConfig({ authorConcurrency: 0 })).toThrow(/authorConcurrency|min|>=/i);
    expect(() =>
      OntoCompactEngine.Config({ jev: { mode: "magic" } } as unknown as Parameters<typeof OntoCompactEngine.Config>[0]),
    ).toThrow(/jev\.mode/);
  });

  it("fails closed at construction when jev.mode is typesafe and apiKeyEnv is unset (no heuristic fallback)", () => {
    const unsetEnv = "ONTO_COMPACT_TEST_UNSET_TYPESAFE_KEY";
    delete process.env[unsetEnv];
    const ctx = new Context();
    provideAnsweredRouteProjection(ctx);
    expect(
      () =>
        new OntoCompactEngine(ctx, {
          jev: { mode: "typesafe", apiKeyEnv: unsetEnv },
          diagnosticsDir: mkdtempSync(path.join(tmpdir(), "onto-compact-strict-")),
        }),
    ).toThrow(/fail-closed|heuristic fallback is disallowed/i);
  });

  it("accepts workingFacts and maxWorkingFactsTokens opt-ins and writes non-secret onto-compact-config.json on startup (P-dsh-11)", () => {
    const resolved = resolvePluginConfig({
      workingFacts: true,
      maxWorkingFactsTokens: 1200,
      extraNotes: true,
      jevProbes: { closureVerification: true, technicalAnchor: true, instinctConsolidation: false },
    });
    expect(resolved.plugin.workingFacts).toBe(true);
    expect(resolved.plugin.maxWorkingFactsTokens).toBe(1200);
    const policy = inheritedPolicyConfig(resolved.whole);
    expect(policy).not.toHaveProperty("workingFacts");
    expect(policy).not.toHaveProperty("maxWorkingFactsTokens");
    expect(() => resolvePluginConfig({ maxWorkingFactsTokens: 0 })).toThrow(/maxWorkingFactsTokens|min/);

    const secretEnv = "ONTO_COMPACT_TEST_SECRET_ENV_CHECK";
    const secretVal = "sentinel-do-not-persist-value-12345";
    process.env[secretEnv] = secretVal;
    try {
      const dir = mkdtempSync(path.join(tmpdir(), "onto-compact-startup-cfg-"));
      const ctx = new Context();
      provideAnsweredRouteProjection(ctx);
      new OntoCompactEngine(ctx, {
        diagnosticsDir: dir,
        workingFacts: true,
        maxWorkingFactsTokens: 1200,
        extraNotes: true,
        maxExtraNotesTokens: 500,
        jevProbes: { closureVerification: true, technicalAnchor: true, instinctConsolidation: false },
        jev: { mode: "heuristic", apiKeyEnv: secretEnv },
        models: { reasoning: reasoningOverride },
      });
      const cfgPath = path.join(dir, "onto-compact-config.json");
      expect(existsSync(cfgPath)).toBe(true);
      const raw = readFileSync(cfgPath, "utf8");
      expect(raw).not.toContain(secretVal);
      expect(raw).not.toContain(secretEnv);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      expect(parsed["workingFacts"]).toBe(true);
      expect(parsed["maxWorkingFactsTokens"]).toBe(1200);
      expect(parsed["extraNotes"]).toBe(true);
      expect(parsed["maxExtraNotesTokens"]).toBe(500);
      expect(parsed["jevProbes"]).toEqual({
        closureVerification: true,
        technicalAnchor: true,
        instinctConsolidation: false,
      });
      expect(parsed["jev"]).toEqual({ mode: "heuristic" });
      expect(parsed["models"]).toEqual({ reasoning: reasoningOverride });
    } finally {
      delete process.env[secretEnv];
    }
  });

  it("inherits BasicCompactionEngine.inject without dropping base services", () => {
    expect(OntoCompactEngine.inject).toEqual(BasicCompactionEngine.inject);
    expect(OntoCompactEngine.inject).toBe(BasicCompactionEngine.inject);
  });
});
