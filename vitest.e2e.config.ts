import { configDefaults, defineConfig } from "vitest/config";

// The live suites create real E2B and Daytona sandboxes and need their API
// keys; `pnpm test:e2e` runs them, the unit gate never does.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/e2e/**/*.e2e.test.ts"],
    exclude: [...configDefaults.exclude],
    // A real sandbox takes minutes: creation, a full conformance run, teardown.
    testTimeout: 240_000,
    hookTimeout: 240_000,
  },
});
