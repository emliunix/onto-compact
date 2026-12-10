import { readFileSync } from "node:fs";

import { mergeAndEnforceInstinctCap } from "../snapshot/src/checkpoint.js";
import type {
  InstinctRecord,
  SupersededInstinctAudit,
  SupersessionDecision,
} from "../snapshot/src/types.js";

export interface SupersessionFixture {
  id: string;
  verdict: "still_valid" | "narrowed" | "superseded" | "lookalike";
  prior: InstinctRecord;
  decision?: SupersessionDecision;
  resurrectionAttempt?: InstinctRecord;
  expect: {
    active: boolean;
    appliesWhile?: string;
    recheckWhen?: string;
    narrowedCount?: number;
    auditId?: string;
    resurrectionBlocked?: boolean;
  };
}

export interface FixtureFile {
  schemaVersion: 1;
  note: string;
  fixtures: SupersessionFixture[];
}

export interface FixtureResult {
  id: string;
  passed: boolean;
  failures: string[];
  activeIds: string[];
  auditIds: string[];
}

export function loadSupersessionFixtures(filePath: string): FixtureFile {
  return JSON.parse(readFileSync(filePath, "utf8")) as FixtureFile;
}

export function applyFixture(
  fixture: SupersessionFixture,
  priorAudit: readonly SupersededInstinctAudit[] = [],
): { result: FixtureResult; audit: SupersededInstinctAudit[] } {
  const decisions = fixture.decision ? [fixture.decision] : [];
  const newcomers = fixture.resurrectionAttempt ? [fixture.resurrectionAttempt] : [];
  const merged = mergeAndEnforceInstinctCap([fixture.prior], newcomers, decisions, 25, {
    priorSuperseded: priorAudit,
    currentTurn: 14,
  });
  const active = merged.active.find((instinct) => instinct.id === fixture.prior.id);
  const failures: string[] = [];
  if (fixture.expect.active !== Boolean(active)) {
    failures.push(`active expected ${fixture.expect.active}, got ${Boolean(active)}`);
  }
  if (fixture.expect.appliesWhile !== undefined && active?.appliesWhile !== fixture.expect.appliesWhile) {
    failures.push(`appliesWhile expected ${fixture.expect.appliesWhile}, got ${active?.appliesWhile}`);
  }
  if (fixture.expect.recheckWhen !== undefined && active?.recheckWhen !== fixture.expect.recheckWhen) {
    failures.push(`recheckWhen expected ${fixture.expect.recheckWhen}, got ${active?.recheckWhen}`);
  }
  if (fixture.expect.narrowedCount !== undefined && active?.narrowedCount !== fixture.expect.narrowedCount) {
    failures.push(`narrowedCount expected ${fixture.expect.narrowedCount}, got ${active?.narrowedCount}`);
  }
  if (fixture.expect.auditId !== undefined && !merged.superseded.some((entry) => entry.id === fixture.expect.auditId)) {
    failures.push(`audit missing ${fixture.expect.auditId}`);
  }
  if (
    fixture.expect.resurrectionBlocked !== undefined &&
    (merged.stats.resurrectionBlocked > 0) !== fixture.expect.resurrectionBlocked
  ) {
    failures.push(`resurrectionBlocked expected ${fixture.expect.resurrectionBlocked}`);
  }
  return {
    result: {
      id: fixture.id,
      passed: failures.length === 0,
      failures,
      activeIds: merged.active.map((instinct) => instinct.id),
      auditIds: merged.superseded.map((entry) => entry.id),
    },
    audit: merged.superseded,
  };
}

export function runSupersessionFixtures(file: FixtureFile): FixtureResult[] {
  const audit: SupersededInstinctAudit[] = [];
  const results: FixtureResult[] = [];
  for (const fixture of file.fixtures) {
    const applied = applyFixture(fixture, audit);
    results.push(applied.result);
    audit.splice(0, audit.length, ...applied.audit);
  }
  return results;
}
