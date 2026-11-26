import * as Cloudflare from "@alchemy.run/cloudflare";
import { Models } from "@potion.run/pi-alchemy";
import * as Alchemy from "alchemy";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import { chatModels } from "./src/chat.ts";
import type { Session } from "./src/session.ts";

/**
 * One alchemy Vite site hosting the Foldkit client and the app-owned `Session`
 * Durable Object class. The site forwards `/api/*` to the Worker; every other
 * path is a static asset.
 *
 * The class is the app's own because this example also runs it in real Workerd
 * from `src/worker.ts`; `CloudflareAgent` is the declaration an app uses when it
 * does not need to own the class.
 */
export const FoldkitChat = Cloudflare.Website.Vite("FoldkitChat", {
  main: "./src/worker.ts",
  compatibility: { date: "2026-09-23", flags: ["nodejs_compat"] },
  env: {
    // SQLite is what `CloudflareAgentSession` needs, and alchemy's default.
    SESSIONS: Cloudflare.DurableObject<Session>("Session", { className: "Session" }),
    OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY"),
    // The browser e2e suite points this at emulate.dev. A deploy never sets it.
    ...(process.env.OPENAI_BASE_URL === undefined
      ? {}
      : { OPENAI_BASE_URL: process.env.OPENAI_BASE_URL }),
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/api/*"],
  },
  memo: {
    include: ["src/**", "index.html", "package.json", "vite.config.ts", "../../src/**"],
    lockfile: true,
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
