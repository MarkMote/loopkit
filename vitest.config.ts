import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "examples/**/*.test.ts"],
    // Real-driver test is opt-in via LOOPKIT_LIVE=1; excluded by default.
    exclude: ["node_modules", "dist", "**/*.live.test.ts"],
    testTimeout: 20_000,
  },
});
