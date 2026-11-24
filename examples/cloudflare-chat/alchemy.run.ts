import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareAgentWorker } from "@potion.run/pi-alchemy/CloudflareAgentWorker";
import * as Alchemy from "alchemy";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import { chatModels } from "./src/chat.ts";
import type { Session } from "./src/session.ts";

/**
 * The chat app, deployed the same way the rest of an alchemy stack is.
 *
 * `CloudflareAgentWorker` owns the agent plumbing and the one
 * `Cloudflare.Website.Vite` call: the SQLite-backed Durable Object
 * namespace, its binding, the compatibility date, the OpenAI secret the
 * Session reads, and a deploy-time model lock. The `<Session>` type argument
 * is phantom: it types `env.SESSIONS` as `DurableObjectNamespace<Session>`
 * through `Cloudflare.InferEnv`, without a runtime value or a hand-written
 * binding type in the app.
 */
export const Chat = CloudflareAgentWorker<Session>()("Chat", {
  main: "./src/worker.ts",
  className: "Session",
  binding: "SESSIONS",
  compatibilityDate: "2026-09-23",
  compatibilityFlags: ["nodejs_compat"],
  models: chatModels(),
  secrets: { OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY") },
  site: {
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    memo: {
      // The app imports this package's `src/` through its `worker` export, so
      // an edit there must rebuild the Worker.
      include: ["src/**", "index.html", "package.json", "vite.config.ts", "../../src/**"],
      lockfile: true,
    },
  },
});

export default Alchemy.Stack(
  "PiDurableCloudflareChat",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    // Assembly failures (a bad class name, a model the catalog does not ship)
    // are fatal, not configuration the stack can recover from.
    const site = yield* Chat.pipe(Effect.orDie);

    return { url: site.url.as<string>() };
  }),
);
