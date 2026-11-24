import { Models } from "@potion.run/pi-alchemy";
import { CloudflareAgentObject } from "@potion.run/pi-alchemy/CloudflareAgentObject";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { Assistant } from "./agent.ts";
import type { AgentEnv } from "./env.ts";

/**
 * The whole Durable Object ceremony: resolve the models from the Worker secret,
 * open the host inside the constructor barrier, keep the scope, delegate
 * `alarm()`, publish the agent's Api, and reset the object when the Harness
 * fails.
 *
 * The app supplies the config and nothing else: `api` serves `AgentApi` and
 * `live` serves its live reads.
 */
export class AssistantObject extends CloudflareAgentObject<AgentEnv>(Assistant, {
  config: (env) =>
    Effect.map(
      Models.fromSecrets({
        providers: { openai: Effect.succeed(Redacted.make(env.OPENAI_API_KEY)) },
      }),
      (models) => ({ ...Assistant.config, models }),
    ),
  api: { path: "/api/agent" },
  // The live surface uses the Durable Object hibernation API.
  live: { path: "/api/agent/live" },
}) {}
