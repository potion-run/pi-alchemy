import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Config, Effect, Layer } from "effect";
import { Workspace } from "./src/sandbox.ts";

/**
 * One alchemy Foldkit site hosting the client and the Worker. The site is a
 * client-only build, so alchemy defaults asset routing to an SPA fallback and
 * `runWorkerFirst` sends only the API prefix to the Worker.
 *
 * The Worker's `CloudflareAgentPlatform` call declares the Durable Object class
 * and its namespace binding. The E2B template and the `CreateSandbox` binding
 * that mints its host key come from `src/sandbox.ts`, whose provider layer is
 * merged below.
 */
export const CodingSite = Cloudflare.Website.Foldkit("CodingSite", {
  main: "./src/worker.ts",
  env: {
    OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY"),
  },
  assets: {
    runWorkerFirst: ["/api", "/api/*"],
  },
});

export default Alchemy.Stack(
  "PiAlchemyCodingAgent",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Workspace.providers),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const site = yield* CodingSite;

    return { url: site.url.as<string>() };
  }),
);
