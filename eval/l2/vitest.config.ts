import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["eval/l2/tests/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
