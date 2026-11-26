import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Rivet from "@alchemy.run/rivet";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import type { Providers } from "@alchemy.run/rivet/Providers";
import {
  Agent,
  AgentApi,
  type AgentConversationNamespace,
  type AgentDefinition,
  type AgentObjectOptions,
  MemoryAgentPlatform,
} from "@potion.run/pi-alchemy";
import { CloudflareAgentPlatform } from "@potion.run/pi-alchemy/CloudflareAgent";
import { RivetAgentObject } from "@potion.run/pi-alchemy/RivetAgentObject";
import { RivetAgentPlatform } from "@potion.run/pi-alchemy/RivetAgentWorker";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

/** The one platform-free definition and the routes every host serves. */
const Chat = Agent.define("Chat", { models: Agent.script([]) });

const options = {
  live: { path: "/api/agent/live" },
} as const satisfies AgentObjectOptions;

/**
 * The function each platform file exports. The Worker imports only this, so
 * the platform module is the one line that changes per deployment.
 */
type ChatPlatformOf = (
  definition: AgentDefinition,
) => Effect.Effect<AgentConversationNamespace, never, Providers | Scope.Scope>;

// #region cloudflare
export const ChatPlatform: ChatPlatformOf = (definition) =>
  CloudflareAgentPlatform(definition, options);
// #endregion cloudflare

declare const DefaultPool: Layer.Layer<PoolHost>;

// #region rivet-actor
export class ChatActor extends Rivet.DurableObject<ChatActor>()("Chat") {}

export const ChatActorLive = ChatActor.make(
  { main: import.meta.url, handler: "ChatActorLive" },
  // The actor resolves its own models from the pool's environment; the
  // Worker's definition is not forwarded into the actor.
  RivetAgentObject(Chat, options).pipe(Effect.provide(DefaultPool)),
);
// #endregion rivet-actor

// #region rivet
// The actor module owns its config; the Worker's definition is not forwarded.
// The parameter keeps the Worker's platform call identical on both hosts.
export const RivetChatPlatform: ChatPlatformOf = (_definition) =>
  RivetAgentPlatform(ChatActor, ChatActorLive, {
    path: "/api/agent",
    livePath: options.live.path,
  });
// #endregion rivet

// #region memory
export const MemoryChatPlatform = (definition: AgentDefinition) =>
  MemoryAgentPlatform(definition, options);
// #endregion memory

// #region worker
export class ChatWorker extends Cloudflare.Worker<ChatWorker>()(
  "ChatWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    // The only platform-specific line is where `ChatPlatform` comes from.
    const conversations = yield* ChatPlatform(Chat);

    return {
      fetch: AgentApi.serve(conversations, {
        conversationOf: () => "demo",
        path: "/api/agent",
      }),
    };
  }),
) {}
// #endregion worker
