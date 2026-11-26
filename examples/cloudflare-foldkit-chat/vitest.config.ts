import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

const packageRoot = new URL("../../src/", import.meta.url).pathname;

export default defineConfig({
  // Workerd cannot read Vitest 5's host-filesystem module cache.
  test: {
    fsModuleCache: false,
    globalSetup: "./test/emulator.ts",
    exclude: [...configDefaults.exclude, "test/e2e/**"],
  },
  resolve: {
    // Test the workspace package from source, without requiring `lib/`.
    alias: [
      { find: "@potion.run/pi-alchemy", replacement: packageRoot },
      { find: /^@potion\.run\/pi-alchemy\/(.*)$/, replacement: `${packageRoot}$1` },
    ],
  },
  plugins: [
    cloudflareTest({
      // The Workerd plugin takes a Wrangler config. It is the test harness's
      // own file (checked in), not part of the deploy path: `alchemy.run.ts`
      // declares the class and the namespace.
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        bindings: {
          OPENAI_API_KEY: "test-openai-key",
          PI_TEST_PROVIDER_BASE_URL: "http://127.0.0.1:4014/v1",
        },
      },
    }),
  ],
});
