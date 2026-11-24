import { Models, agentApiHandler } from "@potion.run/pi-alchemy";
import { CloudflareAgentObject } from "@potion.run/pi-alchemy/CloudflareAgentObject";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { Assistant } from "./agent.ts";
import type { AgentEnv } from "./env.ts";

/** One `agentApiHandler` per object session, built once, not once per request. */
const handlers = new WeakMap<
  object,
  { readonly handler: (request: Request) => Promise<Response> }
>();

/**
 * The whole Durable Object ceremony: resolve the models from the Worker secret,
 * open the host inside the constructor barrier, keep the scope, delegate
 * `alarm()`, and reset the object when the Harness fails.
 *
 * The app owns only `fetch`; here it serves the published `AgentApi`.
 */
export class AssistantObject extends CloudflareAgentObject<AgentEnv>(Assistant, {
  config: (env) =>
    Effect.map(
      Models.fromSecrets({
        providers: { openai: Effect.succeed(Redacted.make(env.OPENAI_API_KEY)) },
      }),
      (models) => ({ ...Assistant.config, models }),
    ),
  // The live surface uses the Durable Object hibernation API.
  live: { path: "/api/agent/live" },
  fetch: (request, { session }) => {
    let api = handlers.get(session);

    if (api === undefined) {
      api = agentApiHandler(session.agent, { path: "/api/agent" });
      handlers.set(session, api);
    }

    return api.handler(request);
  },
}) {}
