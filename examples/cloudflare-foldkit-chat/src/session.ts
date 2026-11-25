import { Models } from "@potion.run/pi-alchemy";
import { CloudflareAgentObject } from "@potion.run/pi-alchemy/CloudflareAgentObject";
import * as Effect from "effect/Effect";
import { Assistant } from "./agent.ts";
import type { AgentEnv } from "./env.ts";

/**
 * The whole Durable Object ceremony: resolve the models with `Config`, open the
 * host in the constructor barrier, publish the agent's Api, and reset the
 * object when the Harness fails. The Foldkit client reaches the same
 * `/api/agent` through `AgentApi.layerClientHttp`.
 *
 * `Models.fromConfig` reads `OPENAI_API_KEY` through the `ConfigProvider` the
 * factory builds over `env`, so this file never reads the secret itself.
 */
export class ChatSession extends CloudflareAgentObject<AgentEnv>(Assistant, {
  config: Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }).pipe(
    Effect.map((models) => ({ ...Assistant.config, models })),
  ),
  api: { path: "/api/agent" },
}) {}
