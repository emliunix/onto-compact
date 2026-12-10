import { defineConfig } from "vitest/config";

// The L0 suite is written against node:test and the compiled L1 tree
// (source paths resolve through emitted sourcemaps), so it cannot run
// directly inside Vitest's vite-node transform. `l0.harness.test.ts` is a
// Vitest bridge that compiles eval/l1 and executes `node --test` over the
// compiled tree as a child process, then surfaces the exact counts here.
export default defineConfig({
  test: {
    include: ["eval/l1/tests/l0.harness.test.ts"],
    testTimeout: 120_000,
  },
});
