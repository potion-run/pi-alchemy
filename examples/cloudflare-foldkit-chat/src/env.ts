import * as Cloudflare from "@alchemy.run/cloudflare";
import type { FoldkitChat } from "../alchemy.run.ts";

/**
 * The bindings the deployed Worker receives, read from the site declaration
 * with alchemy's own inference: `SESSIONS` is the `DurableObjectNamespace` of
 * the app-owned `Session` class and `OPENAI_API_KEY` is the secret alchemy
 * bound. The Session reads its models with `Models.fromConfig` through the
 * factory's `ConfigProvider`, so it never reads a binding by hand.
 *
 * `cloudflare:workers` types its exported `env` from `Cloudflare.Env` and its
 * exported `exports` from `Cloudflare.GlobalProps`, so these two globals are
 * the Workerd suite's view of the one declaration above.
 */
export type AgentEnv = Cloudflare.InferEnv<typeof FoldkitChat>;

declare global {
  namespace Cloudflare {
    interface Env extends AgentEnv {}

    interface GlobalProps {
      mainModule: typeof import("./worker.ts");
      durableNamespaces: "Session";
    }
  }
}

export {};
