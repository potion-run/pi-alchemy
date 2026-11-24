import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // The workerd suite needs `cloudflare:test`, which only loads under
    // `vitest.cloudflare.config.ts`; `pnpm test:cloudflare` runs it.
    // The live suites need real credentials and a deploy: `pnpm test:e2e` and
    // `pnpm test:deploy` run them.
    exclude: [
      ...configDefaults.exclude,
      "test/Cloudflare.runtime.test.ts",
      "test/CloudflareObject.runtime.test.ts",
      "test/e2e/**",
      "test/deploy/**",
    ],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
