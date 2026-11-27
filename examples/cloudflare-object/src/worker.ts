import * as Cloudflare from "@alchemy.run/cloudflare";
import { Agent, AgentApi, Models } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { assistantOptions } from "./agent.ts";
import { AssistantPlatform } from "./platform.ts";

/**
 * The whole deployment in one alchemy `Worker`. The platform module declares
 * the Durable Object class inline, so alchemy declares it with SQLite storage in
 * the Worker's `exports` map and derives the namespace binding — there is no
 * `className`, `binding`, `main` binding map, migration list, or `env` type.
 *
 * The OpenAI key is read with `Config` in the same init. Alchemy binds it as a
 * Worker secret while it plans and re-reads it from the object's environment at
 * runtime, so the object opens with real models and the app writes no secret
 * plumbing.
 *
 * Swapping `./platform.ts` for the Rivet platform leaves this handler
 * unchanged; only that module changes.
 */
export default class AssistantWorker extends Cloudflare.Worker<AssistantWorker>()(
  "AssistantWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
    const assistant = Agent.define("Assistant", assistantOptions(models));

    // The object id is the conversation id, and each id is one conversation.
    const conversations = yield* AssistantPlatform(assistant);

    return {
      // A real app names the conversation from the URL or a session; the demo
      // owns exactly one.
      fetch: AgentApi.serve(conversations, {
        conversationOf: () => "demo",
        path: "/api/agent",
      }),
    };
  }),
) {}
