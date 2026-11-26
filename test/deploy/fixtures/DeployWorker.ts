import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { CloudflareAgentPlatform } from "../../../src/CloudflareAgent.ts";
import { Agent, AgentApi, Models } from "../../../src/index.ts";

/** The routes the deployed agent serves; the platform stub carries them to the Worker. */
const options = {
  live: {},
} as const;

/** The platform: it reads the Worker secret, names the definition, and declares
 * the Durable Object class in the same init. Swapping it for the Rivet platform
 * leaves the Worker below unchanged.
 */
const AssistantPlatform = Effect.map(
  Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }),
  (models) => Agent.define("DeployAssistant", { models }),
);

/**
 * The Worker the deploy suite drives: the platform form an app writes.
 *
 * It yields the neutral conversation namespace and forwards every request to
 * the conversation it names. The platform declares the Durable Object class,
 * its namespace binding, and its SQLite migration.
 */
export default class DeployWorker extends Cloudflare.Worker<DeployWorker>()(
  "DeployWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const assistant = yield* AssistantPlatform;
    const conversations = yield* CloudflareAgentPlatform(assistant, options);

    return {
      fetch: AgentApi.serve(conversations, {
        conversationOf: (request) => {
          const pathname = new URL(request.url, "http://worker").pathname;

          return /^\/api\/sessions\/([^/]+)/.exec(pathname)?.[1] ?? "deploy";
        },
        path: "/api/agent",
      }),
    };
  }),
) {}
