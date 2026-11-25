import * as Cloudflare from "@alchemy.run/cloudflare";
import { Models } from "@potion.run/pi-alchemy";
import * as Alchemy from "alchemy";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import { chatModels } from "./src/chat.ts";
import type { Session } from "./src/session.ts";

/**
 * The chat app, deployed the way every alchemy site is: a Vite Worker that
 * hosts the app-owned `Session` Durable Object class through one namespace
 * binding, with the OpenAI key bound as a Worker secret.
 *
 * The class is the app's own because this example also runs it in real Workerd
 * from `src/worker.ts`; `CloudflareAgent` is the declaration an app uses when it
 * does not need to own the class.
 */
export const Chat = Cloudflare.Website.Vite("Chat", {
  main: "./src/worker.ts",
  compatibility: { date: "2026-09-23", flags: ["nodejs_compat"] },
  env: {
    // SQLite is what `CloudflareAgentSession` needs, and alchemy's default.
    SESSIONS: Cloudflare.DurableObject<Session>("Session", { className: "Session" }),
    OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY"),
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/api/*"],
  },
  memo: {
    // The app imports this package's `src/` through its `worker` export, so an
    // edit there must rebuild the Worker.
    include: ["src/**", "index.html", "package.json", "vite.config.ts", "../../src/**"],
    lockfile: true,
  },
});

export default Alchemy.Stack(
  "PiDurableCloudflareChat",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    // The model lock runs while the stack plans: a settings reference the
    // configured catalog cannot resolve fails the deploy, not the first turn.
    yield* Models.validate({ models: chatModels() }).pipe(Effect.orDie);

    const site = yield* Chat;

    return { url: site.url.as<string>() };
  }),
);
