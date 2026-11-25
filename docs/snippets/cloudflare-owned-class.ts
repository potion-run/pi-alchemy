import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";

interface Session {
  fetch(request: Request): Promise<Response>;
}

// #region owned-class
export const Chat = Cloudflare.Website.Vite("Chat", {
  main: "./src/worker.ts",
  env: {
    SESSIONS: Cloudflare.DurableObject<Session>("Session", { className: "Session" }),
    OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY"),
  },
});

export type AgentEnv = Cloudflare.InferEnv<typeof Chat>;
// #endregion owned-class
