import { Agent, AgentApiError, Models } from "@potion.run/pi-alchemy";
import { CloudflareAgentObject } from "@potion.run/pi-alchemy/CloudflareAgentObject";
import * as Effect from "effect/Effect";

export interface AgentEnv {
  readonly OPENAI_API_KEY: string;
}

// The definition's defaults; the object's `config` supplies the real models.
const Assistant = Agent.define("Assistant", { models: Agent.script([]) });

const verifyOriginOrCookie = (request: Request) =>
  request.headers.get("cookie") === "session"
    ? Effect.void
    : Effect.fail(
        AgentApiError.make({
          reason: "Unauthorized",
          message:
            "The upgrade carried no session cookie. Fix: sign in before opening the live read.",
        }),
      );

// #region object
export class AssistantObject extends CloudflareAgentObject<AgentEnv>(Assistant, {
  config: Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }).pipe(
    Effect.map((models) => ({ ...Assistant.config, models })),
  ),
  api: { path: "/api/agent" },
  // Optional: hibernating live reads, authorized before the socket is accepted.
  live: {
    path: "/api/agent/live",
    authorizeUpgrade: verifyOriginOrCookie,
  },
}) {}
// #endregion object
