import { writeFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { cloudflareWorkerTestConfig } from "../../src/CloudflareAgentWorker.ts";

const packageRoot = new URL("../../src/", import.meta.url).pathname;
const wranglerConfigPath = new URL("./wrangler.test.jsonc", import.meta.url);

// The Workerd plugin takes a Wrangler config path, not the preset's props, so
// the test config is derived from the same `AgentWorker` options the stack
// deploys. The file is generated on every config load; it is not a second
// declaration to keep in step.
const wrangler = cloudflareWorkerTestConfig({
  name: "pi-alchemy-cloudflare-chat-test",
  main: "src/worker.ts",
  className: "Session",
  binding: "SESSIONS",
  compatibilityDate: "2026-09-23",
  compatibilityFlags: ["nodejs_compat"],
});

writeFileSync(wranglerConfigPath.pathname, `${JSON.stringify(wrangler, null, 2)}\n`);

export default defineConfig({
  // Workerd cannot read Vitest 5's host-filesystem module cache.
  test: { fsModuleCache: false },
  resolve: {
    // Test the workspace package from source, without requiring `lib/`.
    alias: [
      { find: "@potion.run/pi-alchemy", replacement: packageRoot },
      { find: /^@potion\.run\/pi-alchemy\/(.*)$/, replacement: `${packageRoot}$1` },
    ],
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: { bindings: { OPENAI_API_KEY: "test-openai-key" } },
    }),
  ],
});
