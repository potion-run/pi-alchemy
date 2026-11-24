import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareAgentWorker } from "@potion.run/pi-alchemy/CloudflareAgentWorker";
import * as Alchemy from "alchemy";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import type { AssistantObject } from "./src/object.ts";

/**
 * One SQLite-backed Durable Object and the Vite site that fronts it. The
 * preset owns the namespace binding, the compatibility settings, the secret,
 * and the one site call.
 */
export const ObjectAgent = CloudflareAgentWorker<AssistantObject>()("ObjectAgent", {
  main: "./src/worker.ts",
  className: "AssistantObject",
  binding: "ASSISTANT",
  compatibilityDate: "2026-09-23",
  compatibilityFlags: ["nodejs_compat"],
  secrets: { OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY") },
  site: {
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    memo: {
      include: ["src/**", "index.html", "package.json", "../../src/**"],
      lockfile: true,
    },
  },
});

export default Alchemy.Stack(
  "PiDurableCloudflareObject",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const site = yield* ObjectAgent.pipe(Effect.orDie);

    return { url: site.url.as<string>() };
  }),
);
