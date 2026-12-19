import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Human-like mouse movement is on by default; the existing tests count exact mouse events, so
    // they run with it off and the tests for the movement itself switch it on.
    env: { IRREGULAR_MOUSE: "false" },
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});
