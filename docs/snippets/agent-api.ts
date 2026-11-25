/* oxlint-disable effecttsgo/unstable-api-usage -- the middleware service is the documented authentication seam, and effect is pinned exactly. */
import { AgentApi, agentApiHandler, type AgentHandle } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";

// #region publish
// #region middleware
class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()(
  "Unauthorized",
  {
    message: Schema.String,
  },
) {}

class Session extends RpcMiddleware.Service<Session>()("Chat/Session", {
  error: Unauthorized,
}) {}

// Reads the caller's header; refuses a call without one.
const SessionLive = Layer.succeed(Session, (effect, { headers }) =>
  headers.authorization === undefined
    ? Effect.fail(
        Unauthorized.make({
          message: "The caller sent no token. Fix: send `authorization` on every call.",
        }),
      )
    : effect,
);

export const ChatApi = AgentApi.make("ChatApi", { middleware: [Session] });
// #endregion middleware

// #region handler
export const serve = (agent: AgentHandle) => {
  const { handler } = agentApiHandler(agent, {
    path: "/api/agent",
    group: ChatApi.group,
    provide: SessionLive,
  });

  return { fetch: handler };
};
// #endregion handler
// #endregion publish

// #region subset
export const BrowserApi = AgentApi.subset({
  expose: ["Conversation.watch", "Conversation.configure", "Entries.list", "Conversations.list"],
});
// #endregion subset
