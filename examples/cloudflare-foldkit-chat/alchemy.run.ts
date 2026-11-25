import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import type { ChatSession } from "./src/session.ts";

/**
 * One alchemy Vite site hosting the Foldkit client and the app-owned
 * `ChatSession` Durable Object class. The site forwards `/api/*` to the Worker;
 * every other path is a static asset.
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
    SESSIONS: Cloudflare.DurableObject<ChatSession>("ChatSession", { className: "ChatSession" }),
    OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY"),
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
    const site = yield* FoldkitChat;

    return { url: site.url.as<string>() };
  }),
);
