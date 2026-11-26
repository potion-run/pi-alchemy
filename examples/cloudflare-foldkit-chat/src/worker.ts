import type { AgentEnv } from "./env.ts";
import { sessionPath, sessionRouteOf } from "./routes.ts";
import { Session } from "./session.ts";

export { Session };

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

/**
 * The Worker is the app's router: it admits a session, names the object that
 * owns it, and rewrites the public path to the route that object serves. The
 * Session owns every route under `/api/sessions/<id>` and its own HTTP
 * semantics (405, 426, 404), so nothing here restates them.
 */
export default {
  async fetch(request: Request, env: AgentEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/sessions" || url.pathname === "/api/sessions/") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }

      const sessionId = crypto.randomUUID();

      return json({ sessionId, url: sessionPath(sessionId) }, 201);
    }

    const route = sessionRouteOf(url.pathname);

    if (route === undefined) return json({ error: "Not found" }, 404);

    url.pathname = route.path;

    // The object id is the conversation id, so one session is one conversation.
    return env.SESSIONS.getByName(route.sessionId).fetch(new Request(url.href, request));
  },
} satisfies ExportedHandler<AgentEnv>;
