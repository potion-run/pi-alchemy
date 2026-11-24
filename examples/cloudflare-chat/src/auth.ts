import { AgentApi, AgentApiError } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import { normalizeUsername } from "./identity.ts";

/**
 * The demo's caller identity. Middleware runs before every handler, including
 * every stream before it opens, so no call reaches the agent unauthenticated.
 */
export class Session extends RpcMiddleware.Service<Session>()("ChatChat/Session", {
  error: AgentApiError,
}) {}

const unauthorized = (message: string) =>
  AgentApiError.make({ reason: "Unauthorized", message });

/**
 * Refuse a call with no display name. The name travels in `x-chat-user` on
 * every call and stream; it is never read from the RPC payload.
 */
export const SessionLive = Layer.succeed(Session, (effect, { headers }) => {
  const username = normalizeUsername(headers["x-chat-user"] ?? "");

  return username.length === 0
    ? Effect.fail(
        unauthorized(
          "The caller sent no display name. `x-chat-user` is this demo's caller identity. Fix: send the normalized display name in the `x-chat-user` header on every `ChatApi` call and stream.",
        ),
      )
    : effect;
});

/**
 * The chat Api: the agent's published language with this app's authentication
 * in front of it, the way a domain declares a `Session` middleware.
 */
export const ChatApi = AgentApi.make("ChatApi", { middleware: [Session] });
