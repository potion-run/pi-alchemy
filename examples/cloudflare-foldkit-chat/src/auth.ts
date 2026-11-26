import { AgentApi, AgentApiError } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import type * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import { normalizeUsername, USER_COOKIE } from "./identity.ts";

/**
 * The demo's caller identity. Middleware runs before every handler, including
 * every stream before it opens, so no call reaches the agent unauthenticated.
 */
export class Session extends RpcMiddleware.Service<Session>()("ChatChat/Session", {
  error: AgentApiError,
}) {}

const unauthorized = (message: string) => AgentApiError.make({ reason: "Unauthorized", message });

const MISSING_DISPLAY_NAME =
  "The caller sent no display name. `x-chat-user` is this demo's caller identity. Fix: send the normalized display name in the `x-chat-user` header on every `ChatApi` call and stream.";

const MISSING_LIVE_NAME =
  "The live socket carried no display name. A browser cannot set `x-chat-user` on a WebSocket handshake, so this demo reads the `pi-durable-user` cookie instead. Fix: save a display name in this browser, then reopen the session.";

const decodeCookieValue = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const cookieOf = (cookie: string | null | undefined, name: string): string | undefined => {
  if (cookie === null || cookie === undefined) return undefined;

  for (const part of cookie.split(";")) {
    const trimmed = part.trim();

    if (!trimmed.startsWith(`${name}=`)) continue;

    return decodeCookieValue(trimmed.slice(name.length + 1));
  }

  return undefined;
};

/** The HTTP identity: `x-chat-user` first, then the cookie a socket handshake carries. */
const displayNameOf = (headers: Headers.Headers): string => {
  const explicit = normalizeUsername(headers["x-chat-user"] ?? "");

  return explicit.length > 0
    ? explicit
    : normalizeUsername(cookieOf(headers["cookie"], USER_COOKIE) ?? "");
};

const displayNameOfRequest = (request: Request): string => {
  const explicit = normalizeUsername(request.headers.get("x-chat-user") ?? "");

  return explicit.length > 0
    ? explicit
    : normalizeUsername(cookieOf(request.headers.get("cookie"), USER_COOKIE) ?? "");
};

/**
 * Refuse a call with no display name. The name travels in `x-chat-user` on
 * every call and stream, or in the display-name cookie a browser's WebSocket
 * handshake carries; it is never read from the RPC payload.
 */
export const SessionLive = Layer.succeed(Session, (effect, { headers }) =>
  displayNameOf(headers).length === 0 ? Effect.fail(unauthorized(MISSING_DISPLAY_NAME)) : effect,
);

/**
 * Refuse a live socket upgrade with no display name. A browser cannot set
 * `x-chat-user` on a WebSocket handshake, so the cookie stands in for it; the
 * Api's middleware still guards every call once the socket is connected.
 */
export const authorizeUpgrade = (request: Request): Effect.Effect<void, AgentApiError> =>
  displayNameOfRequest(request).length === 0
    ? Effect.fail(unauthorized(MISSING_LIVE_NAME))
    : Effect.void;

/**
 * The chat Api: the agent's published language with this app's authentication
 * in front of it, the way a domain declares a `Session` middleware.
 */
export const ChatApi = AgentApi.make("ChatApi", { middleware: [Session] });
