import type { AgentEnv } from "./env.ts";

export { AssistantObject } from "./object.ts";

/**
 * The Worker's only route: forward every API call to the conversation this
 * example owns. A real app names the conversation from the URL or a session,
 * and keeps one object per conversation.
 */
export default {
  async fetch(request: Request, env: AgentEnv): Promise<Response> {
    return env.ASSISTANT.getByName("demo").fetch(request);
  },
} satisfies ExportedHandler<AgentEnv>;
