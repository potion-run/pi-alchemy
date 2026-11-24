import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareAgentWorker } from "@potion.run/pi-alchemy/CloudflareAgentWorker";
import * as Alchemy from "alchemy";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import type { ChatSession } from "./src/session.ts";

/**
 * One SQLite-backed Durable Object and the Vite site that hosts the Foldkit
 * client. The preset owns the namespace binding, the compatibility settings,
 * the secret, and the one `Cloudflare.Website.Vite` call. The site forwards
 * `/api/*` to the Worker; every other path is a static asset.
 */
export const FoldkitChat = CloudflareAgentWorker<ChatSession>()("FoldkitChat", {
  main: "./src/worker.ts",
  className: "ChatSession",
  binding: "SESSIONS",
  compatibilityDate: "2026-09-23",
  compatibilityFlags: ["nodejs_compat"],
  secrets: { OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY") },
  site: {
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    memo: {
      include: ["src/**", "index.html", "package.json", "vite.config.ts", "../../src/**"],
      lockfile: true,
    },
  },
});

export default Alchemy.Stack(
  "PiDurableCloudflareFoldkitChat",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const site = yield* FoldkitChat.pipe(Effect.orDie);

    return { url: site.url.as<string>() };
  }),
);
