import * as Cloudflare from "@alchemy.run/cloudflare";
import * as E2B from "@alchemy.run/e2b";
import { Models } from "@potion.run/pi-alchemy";
import * as Alchemy from "alchemy";
import { Config, Effect, Layer } from "effect";
import { codingCatalog } from "./src/agent.ts";

/**
 * One alchemy Foldkit site hosting the client and the Worker. Alchemy derives
 * the SPA fallback from Foldkit's build metadata, so only the API prefix is
 * routed to the Worker; every other path is a static asset.
 *
 * The Worker's `CloudflareAgent` declaration derives the Durable Object class,
 * the namespace binding, and the SQLite migration. The E2B binding derives the
 * host key and the workspace template, so this file names neither.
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
    providers: Layer.mergeAll(Cloudflare.providers(), E2B.providers()),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    // The model lock runs while the stack plans: a settings reference the
    // catalog cannot resolve fails the deploy, not the first turn.
    yield* Models.validate({ models: codingCatalog() }).pipe(Effect.orDie);

    const site = yield* CodingSite;

    return { url: site.url.as<string>() };
  }),
);
