import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    setupFiles: ["tests/setup/isolated-env.ts"],
    testTimeout: 15_000,
    hookTimeout: 15_000
  }
});
