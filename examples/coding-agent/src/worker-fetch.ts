import { AgentApi, type AgentConversationNamespace, type HttpEffect } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { routes, sessionPath } from "./routes.ts";

const sessionCreated = (sessionId: string) => ({ sessionId, url: sessionPath(sessionId) });

const methodNotAllowed = (): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(
    { error: "Method not allowed" },
    { status: 405, headers: { Allow: "POST" } },
  );

/** `agentRoutes` builds one session's URL; the collection a session is created in is its prefix. */
const isCollectionPath = (pathname: string): boolean =>
  pathname === routes.collectionPath || pathname === `${routes.collectionPath}/`;

/**
 * The Worker's whole public surface: the session collection and the routes a
 * session object serves.
 *
 * `AgentApi.serve` owns every session request through `routes`: the published
 * Api, the live socket, the app-owned workspace routes, and the 404 outside the
 * prefix. This function only answers the collection a new session is created in.
 */
export const workerFetch = (conversations: AgentConversationNamespace): HttpEffect => {
  const served = AgentApi.serve(conversations, { routes });

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest;
    const pathname = new URL(request.url, "http://worker").pathname;

    if (isCollectionPath(pathname)) {
      return request.method === "POST"
        ? HttpServerResponse.jsonUnsafe(sessionCreated(crypto.randomUUID()), { status: 201 })
        : methodNotAllowed();
    }

    return yield* served;
  });
};
