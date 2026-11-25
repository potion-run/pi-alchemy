import * as Cloudflare from "@alchemy.run/cloudflare";
import { Agent, Models } from "@potion.run/pi-alchemy";
import { CloudflareAgent } from "@potion.run/pi-alchemy/CloudflareAgent";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import { assistantOptions } from "./agent.ts";

/**
 * The whole deployment in one alchemy `Worker`: the agent's Durable Object
 * class is declared inline, so alchemy derives the class export, the namespace
 * binding, and the SQLite migration from the declaration — there is no
 * `className`, `binding`, `main` binding map, migration list, or `env` type.
 *
 * The OpenAI key is read with `Config` in the same init. Alchemy binds it as a
 * Worker secret while it plans and re-reads it from the object's environment at
 * runtime, so the object opens with real models and the app writes no secret
 * plumbing.
 */
export default class AssistantWorker extends Cloudflare.Worker<AssistantWorker>()(
  "AssistantWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });

    // One declaration per agent: the object id is the conversation id, and each
    // id is one conversation.
    const conversations = yield* CloudflareAgent(
      Agent.define("Assistant", assistantOptions(models)),
      {
        api: { path: "/api/agent" },
        live: { path: "/api/agent/live" },
      },
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;

        // A real app names the conversation from the URL or a session; the demo
        // owns exactly one.
        return yield* conversations.getByName("demo").fetch(request);
      }),
    };
  }),
) {}
