import * as Cloudflare from "@alchemy.run/cloudflare";
import { Models } from "@potion.run/pi-alchemy";
import * as Alchemy from "alchemy";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import { chatModels } from "./src/chat.ts";
import type { Session } from "./src/session.ts";

/**
 * One alchemy Foldkit site hosting the client and the app-owned `Session`
 * Durable Object class. The site is a client-only build, so alchemy defaults
 * asset routing to an SPA fallback and `runWorkerFirst` sends only the API
 * prefix to the Worker before a static asset.
 *
 * The class is the app's own because presence needs this instance's `ctx`;
 * `CloudflareAgent` is the declaration an app uses when it does not own the
 * class.
 */
export const FoldkitChat = Cloudflare.Website.Foldkit("FoldkitChat", {
  main: "./src/worker.ts",
  env: {
    // SQLite is what `CloudflareAgentSession` needs, and alchemy's default.
    SESSIONS: Cloudflare.DurableObject<Session>("Session", { className: "Session" }),
    OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY"),
    // The browser e2e suite points its local `alchemy dev` at emulate.dev. A
    // deploy never sets it, and the name says so.
    ...(process.env.PI_TEST_PROVIDER_BASE_URL === undefined
      ? {}
      : { PI_TEST_PROVIDER_BASE_URL: process.env.PI_TEST_PROVIDER_BASE_URL }),
  },
  assets: {
    runWorkerFirst: ["/api", "/api/*"],
  },
});

export default Alchemy.Stack(
  "PiDurableCloudflareFoldkitChat",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    // The model lock runs while the stack plans: a settings reference the
    // configured catalog cannot resolve fails the deploy, not the first turn.
    yield* Models.validate({ models: chatModels() }).pipe(Effect.orDie);

    const site = yield* FoldkitChat;

    return { url: site.url.as<string>() };
  }),
);
