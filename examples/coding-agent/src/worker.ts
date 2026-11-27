import * as Cloudflare from "@alchemy.run/cloudflare";
import { Agent, Models } from "@potion.run/pi-alchemy";
import { CloudflareAgentPlatform } from "@potion.run/pi-alchemy/CloudflareAgent";
import * as Effect from "effect/Effect";
import { codingRegistry, DEFAULT_MODEL } from "./agent.ts";
import { AGENT_LIVE_PATH } from "./routes.ts";
import { Workspace } from "./sandbox.ts";
import { workerFetch } from "./worker-fetch.ts";
import { workspaceResponse } from "./workspace.ts";

/**
 * The Worker is the alchemy declaration. The Durable Object class and its
 * namespace binding come from the one `CloudflareAgentPlatform` call; the
 * Foldkit site serves everything that is not `/api`.
 *
 * The workspace is built here, in the Worker's init, where alchemy's runtime
 * context exists. `Workspace.env` captures that context, so the object opens
 * the conversation's sandbox on first use and resumes it on every wake. The
 * object never sees the provider client, only the `ExecutionEnv` it builds.
 */
export class CodingWorker extends Cloudflare.Worker<CodingWorker, Cloudflare.WorkerShape>()(
  "CodingWorker",
) {}

export default CodingWorker.make(
  { main: import.meta.url },
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
    const env = yield* Workspace.env;

    const agent = {
      model: DEFAULT_MODEL,
      thinkingLevel: "off" as const,
      // A coding loop is long, but not unbounded: the run ends `unanswered` at
      // the limit, and the conversation keeps everything it did.
      maxTurns: 200,
      ...(Workspace.cwd === undefined ? {} : { cwd: Workspace.cwd }),
    };

    const coding = Agent.define("Coder", {
      models,
      registry: codingRegistry(),
      env,
      agent,
    });

    const conversations = yield* CloudflareAgentPlatform(coding, {
      // The object owns the live socket and the workspace read; the Worker only
      // routes to them. It hands over the `SandboxEnv` it yielded, so the reset
      // route kills the same provider the definition opens.
      live: { path: AGENT_LIVE_PATH },
      fetch: (request, session) => workspaceResponse(request, { session, env }),
    });

    return { fetch: workerFetch(conversations) };
  }),
);
