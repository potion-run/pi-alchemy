import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        bindings: { AGENT_API_KEY: "test-key-not-used-for-a-request" },
      },
    }),
  ],
  test: {
    include: ["test/Cloudflare.runtime.test.ts", "test/CloudflareObject.runtime.test.ts"],
    fsModuleCache: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
