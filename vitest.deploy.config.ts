import { defineConfig } from "vitest/config";

// Two suites share this config: the dev suite boots local workerd with no
// credentials, and the live suite deploys to a real Cloudflare account and is
// opt-in through the provider keys. The scripts choose which one to run.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/deploy/Cloudflare.dev.test.ts", "test/deploy/Cloudflare.deploy.test.ts"],
    // A deploy boots workerd or builds and uploads the Worker; a destroy waits
    // for the resources to go away.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
