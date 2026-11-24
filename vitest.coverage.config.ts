import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config.ts";

// Coverage measures the Node suite. The Workerd-only adapters run under
// `pnpm test:cloudflare`, which instruments a different runtime and is not
// merged into this report; the floor below therefore guards the shared host
// kernel, the Api, the object core, and the sandbox adapters, not a claim that
// every platform surface is covered here.
export default mergeConfig(
  base,
  defineConfig({
    test: {
      coverage: {
        provider: "v8",
        include: ["src/**/*.ts"],
        reporter: ["text-summary", "text"],
        thresholds: {
          statements: 81,
          branches: 63,
          functions: 83,
          lines: 84,
        },
      },
    },
  }),
);
