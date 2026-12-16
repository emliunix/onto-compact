/**
 * P-dsh-08 structural half — the canonical Arm 0 / Arm 1 / Arm 2 overlays (design/14).
 * No DSH boot: row order, disabled basic row, session-model default on Arm 0 & Arm 1,
 * T4-only opt-in on Arm 2, authorConcurrency: 1, and policy-block parity.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ARMS = path.join("eval", "e2e", "dsh", "arms");
const CONTROL_PROFILE = path.join("eval", "e2e", "dsh", "profile-onto-bench-acp", "cordis.patch.yml");

function arm(name: string): string {
  return readFileSync(path.join(ARMS, name), "utf8");
}

/** The modelPolicies list, indentation-insensitive, comments stripped. */
function policyBlock(text: string): string {
  const lines = text.split("\n").filter((line) => !line.trim().startsWith("#"));
  const start = lines.findIndex((line) => line.trim() === "modelPolicies:");
  expect(start).toBeGreaterThanOrEqual(0);
  const block: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim().length === 0) continue;
    if (!line.startsWith(" ") && !line.startsWith("\t") && !line.trim().startsWith("-")) break;
    if (/^\s{0,8}[A-Za-z]/.test(line) && !line.trim().startsWith("-") && !line.includes("modelPolicies")) {
      const indent = line.match(/^\s*/)?.[0].length ?? 0;
      const policiesIndent = lines[start]!.match(/^\s*/)?.[0].length ?? 0;
      if (indent <= policiesIndent) break;
    }
    block.push(line.trim());
  }
  return block.join("\n");
}

const CONTROL_POLICY = [
  "- provider: magpie-lan",
  "model: zcode/GLM-5.3-Flash",
  "thresholdRatio: 0.384",
  "retainRatio: 0.16",
  "maxTokens: 128000",
].join("\n");

describe("P-dsh-08 arm overlays", () => {
  it("Arm 0 (unmodified onto-bench-acp control profile) has no plugin row and keeps stock summarization on the session model", () => {
    const raw = readFileSync(CONTROL_PROFILE, "utf8");
    const active = raw
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(active).not.toContain("onto-compact");
    expect(active).not.toContain("disabled:");
    expect(active).not.toContain("summarizationProvider:");
    expect(active).not.toContain("summarizationModel:");
    expect(active).toContain('baseURL: !!js process.env.MAGPIE_BASE_URL || "http://127.0.0.1:3425"');
    const headless = readFileSync(path.join("eval", "e2e", "dsh", "profile-onto-bench", "cordis.patch.yml"), "utf8");
    expect(headless).toContain('baseURL: !!js process.env.MAGPIE_BASE_URL || "http://127.0.0.1:3425"');
    expect(policyBlock(raw)).toBe(CONTROL_POLICY);
  });

  it("Arm 1 (treatment-default) disables compaction-basic, omits models (session default), and pins authorConcurrency: 1", () => {
    const text = arm("treatment-default.patch.yml");
    const active = text
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    const disabledAt = active.indexOf("id: compaction-basic");
    const pluginAt = active.indexOf("id: onto-compact");
    expect(disabledAt).toBeGreaterThanOrEqual(0);
    expect(pluginAt).toBeGreaterThan(disabledAt);
    expect(active.slice(disabledAt, pluginAt)).toContain("disabled: true");
    expect(active).toContain("name: onto-compact-dsh");
    expect(policyBlock(text)).toBe(CONTROL_POLICY);
    expect(active).not.toContain("models:");
    expect(active).not.toContain("author:");
    expect(active).toContain("authorConcurrency: 1");
    expect(active).toContain("mode: typesafe");
    expect(active).toContain("maxContentTokens: 10000");
    for (const flag of ["intent", "deadEnd", "openLoops", "envFacts", "lexicon"]) {
      expect(active).toContain(`${flag}: false`);
    }
  });

  it("Arm 2 (treatment-t4-glm54) disables compaction-basic, overrides models.reasoning to GLM-5.4 only, and pins authorConcurrency: 1", () => {
    const text = arm("treatment-t4-glm54.patch.yml");
    const active = text
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    const disabledAt = active.indexOf("id: compaction-basic");
    const pluginAt = active.indexOf("id: onto-compact");
    expect(disabledAt).toBeGreaterThanOrEqual(0);
    expect(pluginAt).toBeGreaterThan(disabledAt);
    expect(active.slice(disabledAt, pluginAt)).toContain("disabled: true");
    expect(active).toContain("name: onto-compact-dsh");
    expect(policyBlock(text)).toBe(CONTROL_POLICY);
    expect(active).toContain("models:");
    expect(active).toContain("reasoning:");
    expect(active).toContain("model: zcode/GLM-5.4");
    expect(active).not.toContain("prefix:");
    expect(active).not.toContain("summary:");
    expect(active).not.toContain("author:");
    expect(active).toContain("authorConcurrency: 1");
    expect(active).toContain("mode: typesafe");
    expect(active).toContain("maxContentTokens: 10000");
    for (const flag of ["intent", "deadEnd", "openLoops", "envFacts", "lexicon"]) {
      expect(active).toContain(`${flag}: false`);
    }
  });
});
