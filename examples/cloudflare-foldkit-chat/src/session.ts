import { Models } from "@potion.run/pi-alchemy";
import { CloudflareAgentObject } from "@potion.run/pi-alchemy/CloudflareAgentObject";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { Assistant } from "./agent.ts";
import type { AgentEnv } from "./env.ts";

/**
 * The whole Durable Object ceremony: resolve the models from the Worker secret,
 * open the host in the constructor barrier, publish the agent's Api, and reset
 * the object when the Harness fails. The Foldkit client reaches the same
 * `/api/agent` through `AgentApi.layerClientHttp`.
 */
export class ChatSession extends CloudflareAgentObject<AgentEnv>(Assistant, {
  config: (env) =>
    Effect.map(
      Models.fromSecrets({
        providers: { openai: Effect.succeed(Redacted.make(env.OPENAI_API_KEY)) },
      }),
      (models) => ({ ...Assistant.config, models }),
    ),
  api: { path: "/api/agent" },
}) {}
