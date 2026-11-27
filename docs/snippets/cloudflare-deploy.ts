import * as Cloudflare from "@alchemy.run/cloudflare";
import { Agent, AgentApi, Models, type FetcherLike } from "@potion.run/pi-alchemy";
import { CloudflareAgent } from "@potion.run/pi-alchemy/CloudflareAgent";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

/**
 * The deployment: one Worker whose init declares the agent's Durable Object.
 * Alchemy declares the class with SQLite storage in the Worker's `exports` map
 * and derives the namespace binding, so no `className`, `binding`, migration,
 * or `env` type appears here.
 */
// #region worker
export class ChatWorker extends Cloudflare.Worker<ChatWorker>()(
  "ChatWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({
      providers: {
        // The key alchemy binds as a secret while it plans.
        openai: "OPENAI_API_KEY",
        // A secret already in hand, or a shared Config, is also accepted.
        anthropic: "ANTHROPIC_API_KEY",
      },
    });

    const conversations = yield* CloudflareAgent(
      { name: "Chat", models },
      { api: { path: "/api/agent" }, live: { path: "/api/agent/live" } },
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        // The object id is the conversation id.
        return yield* conversations
          .getByName(new URL(request.url, "http://worker").searchParams.get("session") ?? "demo")
          .fetch(request);
      }),
    };
  }),
) {}
// #endregion worker

/** A frontend Worker bound to `ChatWorker` reaches it without a URL or CORS. */
export const clientThroughBinding = (fetcher: FetcherLike) =>
  AgentApi.clientFetcher(fetcher, { path: "/api/agent" });

/** An in-process host (a Lambda, a Node server) mounts the same Api as an HttpEffect. */
export const fetchForInProcessHost = (agent: Parameters<typeof AgentApi.fetch>[0]) =>
  AgentApi.fetch(agent, { path: "/api/agent" });

/** A definition stays platform-free, so a test can share it with the Worker. */
export const definition = (models: Parameters<typeof Agent.define>[1]["models"]) =>
  Agent.define("Chat", { models });
