import type { Session } from "./session.ts";

/** Bindings the deployed Worker receives: the agent secret and its namespace. */
export interface AgentEnv {
  readonly OPENAI_API_KEY: string;
  readonly SESSIONS: DurableObjectNamespace<Session>;
}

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
