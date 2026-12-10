// Vitest bridge for the L0 suite. The L0 tests are written against node:test
// and the compiled L1 tree (they resolve source paths through the emitted
// sourcemaps), so they cannot execute inside Vitest's vite-node transform.
// This harness compiles eval/l1 and runs `node --test` over the compiled
// tree as a child process, then reports the exact node:test counts here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

const l1 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface NodeTestCounts {
  tests: number;
  pass: number;
  fail: number;
  cancelled: number;
  skipped: number;
  todo: number;
}

function runL0Suite(): { counts: NodeTestCounts; tap: string } {
  execFileSync("npx", ["tsc", "-p", path.join(l1, "tsconfig.json")], {
    cwd: l1,
    stdio: "pipe",
  });
  const compiledEntry = path.join(l1, "dist", "tests", "l0.test.js");
  let tap = "";
  let status = 0;
  try {
    tap = execFileSync(
      process.execPath,
      ["--test", "--test-reporter", "tap", compiledEntry],
      { cwd: l1, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    status = err.status ?? 1;
    tap = `${err.stdout ?? ""}${err.stderr ?? ""}`;
  }
  const counts: NodeTestCounts = {
    tests: 0,
    pass: 0,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
  };
  for (const line of tap.split("\n")) {
    const match = /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/.exec(line);
    if (match) {
      counts[match[1] as keyof NodeTestCounts] = Number(match[2]);
    }
  }
  if (counts.tests === 0) {
    throw new Error(`node:test TAP summary missing; exit=${status}\n${tap}`);
  }
  return { counts, tap };
}

const { counts, tap } = runL0Suite();

describe("l0 node:test suite (compiled tree)", () => {
  it(`runs the full suite (${counts.tests} tests)`, () => {
    assert.ok(counts.tests > 0, "node:test reported zero tests");
  });
  it("has no failures, cancellations, skips, or todos", () => {
    assert.equal(
      counts.fail + counts.cancelled + counts.skipped + counts.todo,
      0,
      `node:test counts ${JSON.stringify(counts)}\n${tap}`,
    );
    assert.equal(counts.pass, counts.tests, `not all tests passed: ${JSON.stringify(counts)}`);
  });
});
