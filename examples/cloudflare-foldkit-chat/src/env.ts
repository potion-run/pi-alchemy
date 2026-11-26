import * as Cloudflare from "@alchemy.run/cloudflare";
import type { FoldkitChat } from "../alchemy.run.ts";

/**
 * The bindings the deployed Worker receives, read from the site declaration
 * with alchemy's own inference: `SESSIONS` is a `DurableObjectNamespace<Session>`
 * and `OPENAI_API_KEY` is the `secret_text` alchemy bound.
 *
 * `OPENAI_BASE_URL` is a test-only binding. The Workerd suite points it at an
 * emulate.dev AI server so a real provider path answers deterministically
 * without an OpenAI account; a deploy never sets it.
 */
export type AgentEnv = Cloudflare.InferEnv<typeof FoldkitChat> & {
  readonly OPENAI_BASE_URL?: string;
};

declare global {
  interface Env extends AgentEnv {}

  namespace Cloudflare {
    interface Env extends AgentEnv {}

    interface GlobalProps {
      mainModule: typeof import("./worker.ts");
      durableNamespaces: "Session";
    }
  }
}

export {};
