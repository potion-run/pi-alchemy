import * as Cloudflare from "@alchemy.run/cloudflare";
import { AgentWorker } from "@potion.run/pi-alchemy/AgentWorker";
import * as Alchemy from "alchemy";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import { chatModels } from "./src/chat.ts";

/**
 * The chat app, deployed the same way the rest of an alchemy stack is.
 *
 * `AgentWorker` owns the agent plumbing: the SQLite-backed Durable Object
 * namespace, its binding, the compatibility date, the OpenAI secret the
 * Session reads, and a deploy-time model lock. `Cloudflare.Website.Vite`
 * builds and serves the React client and the Worker entry together.
 */
export default Alchemy.Stack(
  "PiDurableCloudflareChat",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    // Assembly failures (a bad class name, a model the catalog does not ship)
    // are fatal, not configuration the stack can recover from.
    const site = yield* AgentWorker("Chat", {
      main: "./src/worker.ts",
      className: "Session",
      binding: "SESSIONS",
      compatibilityDate: "2026-09-23",
      compatibilityFlags: ["nodejs_compat"],
      models: chatModels(),
      secrets: { OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY") },
      declare: (props) =>
        Cloudflare.Website.Vite("Chat", {
          ...props,
          // `AgentWorker`'s env is provider-agnostic by design; Vite types env
          // as its own binding union, which the preset cannot import.
          env: props.env as never,
          assets: {
            notFoundHandling: "single-page-application",
            runWorkerFirst: ["/api/*"],
          },
          memo: {
            // The app imports this package's `src/` through its `worker`
            // export, so an edit there must rebuild the Worker.
            include: ["src/**", "index.html", "package.json", "vite.config.ts", "../../src/**"],
            lockfile: true,
          },
        }),
    }).pipe(Effect.orDie);

    return { url: site.url.as<string>() };
  }),
);
