/// <reference types="@cloudflare/workers-types" />

import { createModels } from "@earendil-works/pi-ai/models";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Agent from "../../../src/Agent.ts";
import { CloudflareAgentObject } from "../../../src/CloudflareAgentObject.ts";
import { Models } from "../../../src/Models.ts";
import type { DeployEnv } from "./AgentEnv.ts";

/** The one definition this deploy serves. Passive calls never reach the model. */
export const Assistant = Agent.define("DeployAssistant", {
  models: createModels(),
});

/**
 * The Durable Object the deploy suite drives: the same `CloudflareAgentObject`
 * ceremony an app writes, with the Api and live routes mounted.
 */
export class AssistantObject extends CloudflareAgentObject<DeployEnv>(Assistant, {
  config: (env) =>
    Effect.map(
      Models.fromSecrets({
        providers: { openai: Effect.succeed(Redacted.make(env.OPENAI_API_KEY)) },
      }),
      (models) => ({ ...Assistant.config, models }),
    ),
  api: { path: "/api/agent" },
  live: { path: "/api/agent/live" },
}) {}

/**
 * One Worker in front of one conversation. The deploy test only needs the
 * routes `CloudflareAgentObject` serves, so every request goes to the same
 * object.
 */
export default {
  async fetch(request: Request, env: DeployEnv): Promise<Response> {
    return env.ASSISTANT.getByName("deploy").fetch(request);
  },
} satisfies ExportedHandler<DeployEnv>;
