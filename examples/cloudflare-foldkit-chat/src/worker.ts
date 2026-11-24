import type { AgentEnv } from "./env.ts";

export { ChatSession } from "./session.ts";

/**
 * One conversation for the demo: every `/api/*` request is forwarded to the
 * object named "demo". A real app names the conversation from the URL or a
 * session and keeps one object per conversation.
 */
export default {
  async fetch(request: Request, env: AgentEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      return env.SESSIONS.getByName("demo").fetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<AgentEnv>;
