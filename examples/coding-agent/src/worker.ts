import * as Cloudflare from "@alchemy.run/cloudflare";
import * as E2B from "@alchemy.run/e2b";
import { Agent, Models } from "@potion.run/pi-alchemy";
import { CloudflareAgent } from "@potion.run/pi-alchemy/CloudflareAgent";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { codingRegistry, DEFAULT_MODEL } from "./agent.ts";
import { AGENT_LIVE_PATH, AGENT_PATH, sessionPath, sessionRouteOf } from "./routes.ts";
import { WORKSPACE_ROOT } from "./workspace-wire.ts";
import { WorkspaceTemplate, workspaceEnv, workspaceResponse } from "./workspace.ts";

const sessionCreated = (sessionId: string) => ({ sessionId, url: sessionPath(sessionId) });

const notFound = (): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });

/**
 * The Worker's class tag; `.make` below supplies the implementation. The pair
 * is the Worker layer form: the class is the identity the site and other
 * Workers bind, and `.make` is the runtime that closes over the sandbox.
 */
export class CodingWorker extends Cloudflare.Worker<CodingWorker, Cloudflare.WorkerShape>()(
  "CodingWorker",
) {}

/**
 * The Worker is the app's router and the alchemy declaration. The Durable
 * Object class, its namespace binding, its SQLite migration, and the E2B
 * binding all come from the one `CloudflareAgent` call; the Foldkit site
 * serves everything that is not `/api`.
 *
 * The sandbox environment is built here, in the Worker's init, where alchemy's
 * runtime context exists. `envOf` captures that context, so the object opens
 * the conversation's sandbox on first use and resumes it on every wake. The
 * object never sees the E2B client, only the `ExecutionEnv` it builds.
 */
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

    const conversations = yield* CloudflareAgent(coding, {
      api: { path: AGENT_PATH },
      live: { path: AGENT_LIVE_PATH },
      fetch: (request, session) => workspaceResponse(request, { env, session }),
    });

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url);

        if (url.pathname === "/api/sessions" || url.pathname === "/api/sessions/") {
          if (request.method !== "POST") {
            return HttpServerResponse.jsonUnsafe(
              { error: "Method not allowed" },
              { status: 405, headers: { Allow: "POST" } },
            );
          }

          return HttpServerResponse.jsonUnsafe(sessionCreated(crypto.randomUUID()), {
            status: 201,
          });
        }

        const route = sessionRouteOf(url.pathname);

        if (route === undefined) return notFound();

        url.pathname = route.path;

        // The object id is the conversation id: one session is one sandbox.
        return yield* conversations
          .getByName(route.sessionId)
          .fetch(request.modify({ url: url.href }));
      }),
    };
  }).pipe(Effect.provide(E2B.CreateSandboxHttp)),
);
