import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // The workerd suite needs `cloudflare:test`, which only loads under
    // `vitest.cloudflare.config.ts`; `pnpm test:cloudflare` runs it.
    // The live sandbox suites need real API keys; `pnpm test:e2e` runs them.
    exclude: [
      ...configDefaults.exclude,
      "test/Cloudflare.runtime.test.ts",
      "test/CloudflareObject.runtime.test.ts",
      "test/e2e/**",
    ],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
