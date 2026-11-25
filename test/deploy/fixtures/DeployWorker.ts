import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import { CloudflareAgent } from "../../../src/CloudflareAgent.ts";
import { Agent, Models } from "../../../src/index.ts";

/**
 * The Worker the deploy suite drives: the same alchemy-first declaration an app
 * writes. The Durable Object class, its namespace binding, and its SQLite
 * migration all come from the one `CloudflareAgent` call; the stack names none
 * of them.
 */
export default class DeployWorker extends Cloudflare.Worker<DeployWorker>()(
  "DeployWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
    const assistant = Agent.define("DeployAssistant", { models });

    const conversations = yield* CloudflareAgent(assistant, {
      api: { path: "/api/agent" },
      live: { path: "/api/agent/live" },
    });

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;

        return yield* conversations.getByName("deploy").fetch(request);
      }),
    };
  }),
) {}
