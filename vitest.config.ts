import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
  },
  resolve: {
    alias: {
      // The live-side plugin package imports the engine by package name; in this repository the
      // engine is `src/`. The alias is test-time only — inside a DSH profile `onto-compact` is a
      // real linked package.
      "onto-compact": new URL("./src/index.ts", import.meta.url).pathname,
    },
  },
});
