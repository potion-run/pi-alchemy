import { FileSystem, Path } from "effect";
import * as Effect from "effect/Effect";
import { Etag, HttpPlatform } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import { SessionApi } from "./api.ts";
import type { AgentEnv } from "./env.ts";
import { Session } from "./session.ts";

export { Session };

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

const sessionSocketRoute = /^\/api\/sessions\/([^/]+)\/?$/;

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

      return { sessionId, url: `/sessions/${sessionId}` };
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

export default {
  async fetch(request: Request, env: AgentEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/sessions" || url.pathname === "/api/sessions/") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }

      return httpApi(request);
    }

    const sessionMatch = sessionSocketRoute.exec(url.pathname);
    if (sessionMatch !== null) {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
      }
      // Demo-only surface: authenticate and rate limit before exposing model-backed rooms publicly.
      return env.SESSIONS.getByName(sessionMatch[1]).fetch(request);
    }

    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<AgentEnv>;
