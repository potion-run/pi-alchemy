import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // The workerd suite needs `cloudflare:test`, which only loads under
    // `vitest.cloudflare.config.ts`; `pnpm test:cloudflare` runs it.
    exclude: [...configDefaults.exclude, "test/Cloudflare.runtime.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
