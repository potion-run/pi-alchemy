import * as Cloudflare from "@alchemy.run/cloudflare";
import * as E2B from "@alchemy.run/e2b";
import { Agent, Models } from "@potion.run/pi-alchemy";
import { CloudflareAgentPlatform } from "@potion.run/pi-alchemy/CloudflareAgent";
import * as Effect from "effect/Effect";
import { codingRegistry, DEFAULT_MODEL } from "./agent.ts";
import { AGENT_LIVE_PATH } from "./routes.ts";
import { workerFetch } from "./worker-fetch.ts";
import { WORKSPACE_ROOT } from "./workspace-wire.ts";
import { WorkspaceTemplate, workspaceEnv, workspaceResponse } from "./workspace.ts";

/**
 * The Worker is the alchemy declaration. The Durable Object class, its
 * namespace binding, and the E2B binding all come from the one
 * `CloudflareAgentPlatform` call; the Foldkit site serves everything that is
 * not `/api`.
 *
 * The sandbox environment is built here, in the Worker's init, where alchemy's
 * runtime context exists. `envOf` captures that context, so the object opens
 * the conversation's sandbox on first use and resumes it on every wake. The
 * object never sees the E2B client, only the `ExecutionEnv` it builds.
 */
export class CodingWorker extends Cloudflare.Worker<CodingWorker, Cloudflare.WorkerShape>()(
  "CodingWorker",
) {}

export default CodingWorker.make(
  { main: import.meta.url },
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
    const sandboxes = yield* E2B.CreateSandbox(WorkspaceTemplate);
    const env = yield* workspaceEnv(sandboxes).pipe(Effect.orDie);

    const coding = Agent.define("Coder", {
      models,
      registry: codingRegistry(),
      env,
      agent: {
        model: DEFAULT_MODEL,
        thinkingLevel: "off",
        cwd: WORKSPACE_ROOT,
      },
    });

    const conversations = yield* CloudflareAgentPlatform(coding, {
      // The object owns the live socket and the workspace read; the Worker only
      // routes to them.
      live: { path: AGENT_LIVE_PATH },
      fetch: (request, session) => workspaceResponse(request, { session }),
    });

    return { fetch: workerFetch(conversations) };
  }).pipe(Effect.provide(E2B.CreateSandboxHttp)),
);
