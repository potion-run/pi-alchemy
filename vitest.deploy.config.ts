import { defineConfig } from "vitest/config";

// The live deploy suite runs `alchemy deploy` against a real Cloudflare
// account, then destroys the scratch stage. It is opt-in through the same
// provider keys the account needs: `pnpm test:deploy`.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/deploy/**/*.deploy.test.ts"],
    // A deploy builds the Worker, uploads its assets and waits for propagation;
    // a destroy waits for the resources to go away.
    testTimeout: 600_000,
    hookTimeout: 1_200_000,
  },
});
