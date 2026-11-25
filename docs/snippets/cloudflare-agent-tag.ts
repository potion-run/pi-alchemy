// oxlint-disable effecttsgo/missing-pipeable-signature -- the snippet's helpers are examples, not public API.
import * as Cloudflare from "@alchemy.run/cloudflare";
// oxlint-disable anti-slop/no-shape-in-symbol-names -- `DurableObjectShape` is alchemy's public contract name; this snippet names the exact upstream type.
import { Agent, Models } from "@potion.run/pi-alchemy";
import {
  agentDurableObject,
  type CloudflareAgentNamespace,
} from "@potion.run/pi-alchemy/CloudflareAgent";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

/**
 * The agent as an alchemy Durable Object tag. Unlike the inline
 * `CloudflareAgent` declaration, a tag has an identity another Worker can bind
 * with `.from(Host)`, so no `env` key or `Cloudflare.InferEnv` is needed.
 */
// #region deployment
// #region tag
export class ChatAgent extends Cloudflare.DurableObject<ChatAgent, Cloudflare.DurableObjectShape>()(
  "ChatAgent",
) {}

export const ChatAgentLive = ChatAgent.make(
  Effect.gen(function* () {
    // Construction phase: `Config` binds the key while the stack plans, so the
    // object never reads `env.OPENAI_API_KEY`.
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }).pipe(
      Effect.orDie,
    );

    const definition = Agent.define("Chat", { models });

    return yield* agentDurableObject(definition, {
      api: { path: "/api/agent" },
      live: { path: "/api/agent/live" },
    });
  }),
);
// #endregion tag

/**
 * The host Worker publishes `ChatAgent` in its `Deps` type, which is what makes
 * `ChatAgent.from(ChatWorker)` type-check in another script.
 */
export class ChatWorker extends Cloudflare.Worker<ChatWorker, {}, ChatAgent>()("ChatWorker") {}

export default ChatWorker.make(
  { main: import.meta.url },
  Effect.gen(function* () {
    const chat = yield* ChatAgent.from(ChatWorker);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        return yield* chat.getByName("demo").fetch(request);
      }),
    };
  }).pipe(Effect.provide(ChatAgentLive)),
);
// #endregion deployment

/** A consumer Worker binds the same namespace by identity. */
// #region consumer
export const consumer = (host: typeof ChatWorker) =>
  Effect.gen(function* () {
    const chat = yield* ChatAgent.from(host);

    return chat.getByName("demo");
  });
// #endregion consumer

/** The typed client: any Api over `stub.fetcher`, or the default one over `stub.client`. */
// #region client
export const typedConversation = (conversations: CloudflareAgentNamespace, name: string) =>
  Effect.gen(function* () {
    const stub = conversations.getByName(name);
    const client = yield* stub.client;
    const root = yield* stub.root;

    return { client, root };
  });
// #endregion client
