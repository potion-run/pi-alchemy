import { FileSystem, Path } from "effect";
import * as Effect from "effect/Effect";
import { Etag, FetchHttpClient, HttpPlatform } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import { SessionApi } from "./api.ts";
import type { AgentEnv } from "./env.ts";
import { PRESENCE_ROUTE, sessionIdFromApiPath, sessionPath } from "./routes.ts";
import { Session } from "./session.ts";
import { chatTelemetryRelay, TELEMETRY_RELAY_PATH, telemetryRequestContext } from "./telemetry.ts";

export { Session };

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

/**
 * The JSON API. `HttpApiBuilder` turns the shared `SessionApi` declaration into
 * router routes, and the platform services it asks for are the ones a Worker
 * can provide: POSIX paths, a no-op file system, Web `Response`, and weak
 * ETags. The client calls the same declaration through `AtomHttpApi`.
 */
const Sessions = HttpApiBuilder.group(SessionApi, "sessions", (handlers) =>
  handlers.handle("create", () =>
    Effect.sync(() => {
      const sessionId = crypto.randomUUID();

      return { sessionId, url: sessionPath(sessionId) };
    }),
  ),
);

const { handler: httpApi } = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(SessionApi).pipe(
    Layer.provide(
      Layer.mergeAll(
        Sessions,
        Path.layer,
        Etag.layerWeak,
        HttpPlatform.layer.pipe(Layer.provide(FileSystem.layerNoop({}))),
        FileSystem.layerNoop({}),
      ),
    ),
  ),
  { disableLogger: true },
);

/**
 * The browser posts OTLP/JSON to this origin; the relay forwards each batch to
 * the deployment's own telemetry, so the client never holds an ingest token.
 * The route answers 404/405/413 itself and accepts-and-drops without a
 * configured destination.
 */
const { handler: telemetry } = HttpRouter.toWebHandler(
  HttpRouter.add("*", `${TELEMETRY_RELAY_PATH}/*`, () => chatTelemetryRelay).pipe(
    Layer.provide(FetchHttpClient.layer),
  ),
  { disableLogger: true },
);

export default {
  async fetch(request: Request, env: AgentEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith(`${TELEMETRY_RELAY_PATH}/`)) {
      return telemetry(request, telemetryRequestContext(env));
    }

    if (url.pathname === "/api/sessions" || url.pathname === "/api/sessions/") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }

      return httpApi(request);
    }

    const sessionId = sessionIdFromApiPath(url.pathname);

    if (sessionId !== undefined) {
      // Demo-only surface: authenticate, authorize, and rate limit before
      // exposing model-backed sessions publicly. `ChatApi`'s `Session`
      // middleware checks the display name, not a credential.
      if (PRESENCE_ROUTE.test(url.pathname)) {
        if (request.method !== "GET") {
          return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
        }
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
        }
      }

      // Forward the request untouched: the published Api answers over NDJSON,
      // the live route upgrades to a hibernating WebSocket, and the object
      // rewrites the path to its own route before serving either. Presence
      // upgrades take the same forwarding path.
      return env.SESSIONS.getByName(sessionId).fetch(request);
    }

    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<AgentEnv>;
