import { fileURLToPath } from "node:url";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import { CloudflareAgentWorker } from "../../../src/CloudflareAgentWorker.ts";
import type { AssistantObject } from "./AgentWorker.ts";

const fixtures = fileURLToPath(new URL(".", import.meta.url));

/**
 * The scratch stack the deploy suite deploys and destroys. It is deliberately
 * small: one `CloudflareAgentWorker`, the Api, and the live route. The stage is
 * the only isolation, so a pinned `PI_ALCHEMY_DEPLOY_STAGE` reuses a stack.
 */
export const DeployAgent = CloudflareAgentWorker<AssistantObject>()("DeployAgent", {
  main: "./AgentWorker.ts",
  className: "AssistantObject",
  binding: "ASSISTANT",
  compatibilityDate: "2026-09-23",
  compatibilityFlags: ["nodejs_compat"],
  secrets: { OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY") },
  site: {
    rootDir: fixtures,
    assets: { runWorkerFirst: true },
  },
});

export default Alchemy.Stack(
  "PiAlchemyDeployTest",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const site = yield* DeployAgent.pipe(Effect.orDie);

    return site.url.as<string>();
  }),
);
