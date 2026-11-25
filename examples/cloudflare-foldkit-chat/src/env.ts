import * as Cloudflare from "@alchemy.run/cloudflare";
import type { FoldkitChat } from "../alchemy.run.ts";

/** The bindings the deployed Worker receives, read from the site declaration. */
export type AgentEnv = Cloudflare.InferEnv<typeof FoldkitChat>;

declare global {
  interface Env extends AgentEnv {}

  namespace Cloudflare {
    interface Env extends AgentEnv {}

    interface GlobalProps {
      mainModule: typeof import("./worker.ts");
      durableNamespaces: "ChatSession";
    }
  }
}

export {};
