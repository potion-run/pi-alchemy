import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type { AgentConversationNamespace } from "./AgentApi.ts";

/**
 * The conversation namespace a platform provides.
 *
 * A Worker yields the namespace from `CloudflareAgentPlatform`,
 * `RivetAgentPlatform`, or `MemoryAgentPlatform` and routes with
 * `AgentApi.forward`. An app that wants the namespace as a service can provide
 * it with {@link AgentConversations.layer}; the platform still decides whether
 * the conversation is a Durable Object, a Rivet actor, or an in-process host.
 */
// oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- the platform builds the namespace; this service only re-exposes that value and has no construction of its own.
export class AgentConversations extends Context.Service<
  AgentConversations,
  AgentConversationNamespace
>()("@potion.run/pi-alchemy/AgentConversations") {
  /** Provide one platform's namespace as a Layer. */
  static readonly layer = (
    conversations: AgentConversationNamespace,
  ): Layer.Layer<AgentConversations> => Layer.succeed(AgentConversations, conversations);
}
