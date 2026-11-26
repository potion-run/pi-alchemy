/// <reference types="@cloudflare/workers-types" />

import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTask } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import * as Agent from "../../src/Agent.ts";
import { AgentApiError } from "../../src/AgentApi.ts";
import { CloudflareAgentObject } from "../../src/CloudflareAgentObject.ts";
import { Models } from "../../src/Models.ts";

export interface AgentObjectFactoryEnv {
  /** The secret the object's `config` resolver reads. */
  readonly AGENT_API_KEY: string;
}

/** A runnable task the alarm test leaves for `alarm()` to wake. */
export const FactoryWake = defineTask<null, { phase: "run" }, string>({
  name: "factory.wake",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: (_task, runtime, context) =>
      runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "completed", result: "woken" },
        }),
        context,
      ),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const registry = () => {
  const installed = createRegistry();
  installed.install(defineExtension({ name: "factory", tasks: [FactoryWake] }));

  return installed;
};

const Assistant = Agent.define("Assistant", {
  models: createModels(),
  registry: registry(),
});

/**
 * A Durable Object built by the factory rather than by hand: the definition's
 * config is resolved from `env`, and the app owns only the HTTP surface. The
 * Workerd suite drives this class through a real namespace.
 */
export class FactoryObject extends CloudflareAgentObject<AgentObjectFactoryEnv>(Assistant, {
  config: (env) =>
    Effect.map(
      Models.fromSecrets({
        providers: { anthropic: Effect.succeed(Redacted.make(env.AGENT_API_KEY)) },
      }),
      (models) => ({ ...Assistant.config, models }),
    ),
  live: {
    path: "/api/agent/live",
    authorizeUpgrade: (request) =>
      request.headers.get("x-live-token") === "test-token"
        ? Effect.void
        : Effect.fail(
            AgentApiError.make({
              reason: "Unauthorized",
              message: "The live socket needs the demo token. Fix: send `x-live-token`.",
            }),
          ),
  },
  fetch: (request, { session }) =>
    Effect.gen(function* () {
      const url = new URL(request.url);

      if (request.method === "POST" && url.pathname === "/note") {
        const text = url.searchParams.get("text") ?? "";

        // A domain failure becomes a 500 through the handler's failure boundary.
        yield* Effect.orDie(
          session.agent.submit({ type: "write", entry: { kind: "app.note", data: { text } } }),
        );

        const entries = yield* Effect.orDie(session.agent.entries());

        return HttpServerResponse.jsonUnsafe({
          conversationId: session.agent.conversationId,
          kinds: entries.map((entry) => entry.kind),
        });
      }

      return HttpServerResponse.jsonUnsafe({ conversationId: session.agent.conversationId });
    }),
}) {}

declare global {
  namespace Cloudflare {
    interface Env extends AgentObjectFactoryEnv {
      readonly AGENT_FACTORY: DurableObjectNamespace<FactoryObject & Rpc.DurableObjectBranded>;
    }
  }
}
