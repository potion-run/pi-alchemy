import type { CloudflareAgentEnv } from "@potion.run/pi-alchemy/CloudflareAgentWorker";
import type { ObjectAgent } from "../alchemy.run.ts";

/** The bindings the preset declares: the object namespace and the OpenAI secret. */
export type AgentEnv = CloudflareAgentEnv<typeof ObjectAgent>;

declare global {
  interface Env extends AgentEnv {}

  namespace Cloudflare {
    interface Env extends AgentEnv {}

    interface GlobalProps {
      mainModule: typeof import("./worker.ts");
      durableNamespaces: "AssistantObject";
    }
  }
}

export {};
