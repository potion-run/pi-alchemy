import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import { driveFoldkitE2e } from "./test/e2e/commands.ts";

/**
 * The real-browser suite: `alchemy dev` hosts the Worker and Vite app, the
 * emulate.dev AI server answers the agent, and Chromium drives the page.
 */
export default defineConfig({
  test: {
    include: ["test/e2e/**/*.e2e.test.ts"],
    globalSetup: ["./test/e2e/stack.ts"],
    testTimeout: 180_000,
    hookTimeout: 180_000,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({
        launchOptions: { channel: "chrome" },
      }),
      instances: [{ browser: "chromium" }],
      commands: { driveFoldkitE2e },
    },
  },
});
