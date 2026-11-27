import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  Agent,
  MemoryAgentPlatform,
  Models,
  type AgentConversationNamespace,
  type SandboxEnv,
} from "@potion.run/pi-alchemy";
import { workspace as memoryWorkspace } from "@potion.run/pi-alchemy/MemorySandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Scope from "effect/Scope";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { localModels } from "./dev/local-model.ts";
import { codingRegistry, DEFAULT_MODEL } from "./src/agent.ts";
import { AGENT_LIVE_PATH, routes, sessionPath } from "./src/routes.ts";
import { workerFetch } from "./src/worker-fetch.ts";
import { workspaceResponse } from "./src/workspace.ts";

/**
 * The credential-free browser loop: the real Worker handler and the real agent
 * over `/MemorySandbox`, the real Foldkit page through Vite, and no Durable
 * Object. The page uses the HTTP Api for live reads too, because this server
 * has no hibernating socket host; `pnpm dev` remains the deployed shape.
 *
 * Without `OPENAI_API_KEY`, a local model turns each prompt into a `write` tool
 * call, so the transcript, the tools, and the file tree all run.
 */
const root = import.meta.dirname;
const workspaceRoot = process.env.LOCAL_WORKSPACE ?? join(root, ".local-workspace");
const port = Number(process.env.PORT ?? 5173);
const host = process.env.HOST || "127.0.0.1";
const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
const remoteModels =
  process.env.OPENAI_API_KEY === undefined
    ? undefined
    : await Effect.runPromise(Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }));
const model =
  remoteModels === undefined ? ({ provider: "faux", modelId: "faux-1" } as const) : DEFAULT_MODEL;

if (!loopback && process.env.LOCAL_AGENT_ALLOW_REMOTE !== "1") {
  console.error(
    `Refusing to bind ${host}. This server runs the agent's tools for whoever can reach it. Fix: leave HOST unset for loopback, or set LOCAL_AGENT_ALLOW_REMOTE=1 if you really mean to expose it.`,
  );
  process.exit(1);
}

/** One session's namespace and the environment its workspace route reads. */
interface SessionHost {
  readonly namespace: AgentConversationNamespace;
  readonly env: SandboxEnv;
}

const serverScope = Scope.makeUnsafe();
const sessions = new Map<string, SessionHost>();

const hostFor = async (sessionId: string): Promise<SessionHost> => {
  const cwd = join(workspaceRoot, sessionId);

  await mkdir(cwd, { recursive: true });

  const workspace = memoryWorkspace({ cwd });
  const env = await Effect.runPromise(workspace.env);
  const coder = Agent.define("Coder", {
    models: remoteModels ?? localModels(),
    registry: codingRegistry(),
    env,
    agent: {
      model,
      thinkingLevel: "off",
      ...(workspace.cwd === undefined ? {} : { cwd: workspace.cwd }),
    },
  });
  const namespace = await Effect.runPromise(
    MemoryAgentPlatform(coder, {
      live: { path: AGENT_LIVE_PATH },
      fetch: (request, session) => workspaceResponse(request, { session, env }),
    }).pipe(Effect.provideService(Scope.Scope, serverScope)),
  );

  return { namespace, env };
};

// A URL that was never created through `POST /api/sessions` shares this one.
const fallback = await hostFor("default");

const conversations: AgentConversationNamespace = {
  getByName: (name, options) => (sessions.get(name) ?? fallback).namespace.getByName(name, options),
};

const sessionFor = async (sessionId: string): Promise<SessionHost> => {
  const existing = sessions.get(sessionId);

  if (existing !== undefined) return existing;

  const created = await hostFor(sessionId);

  sessions.set(sessionId, created);

  return created;
};

const served = workerFetch(conversations);

let vite: ViteDevServer;

const webRequest = async (request: import("node:http").IncomingMessage): Promise<Request> => {
  const chunks: Buffer[] = [];

  for await (const chunk of request) chunks.push(chunk as Buffer);

  const body =
    request.method === "GET" || request.method === "HEAD" ? undefined : Buffer.concat(chunks);
  const headers = new Headers();

  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;

    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, value);
  }

  return new Request(new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`), {
    method: request.method,
    headers,
    body,
  });
};

const isCollection = (pathname: string): boolean =>
  pathname === routes.collectionPath || pathname === `${routes.collectionPath}/`;

const created = (sessionId: string): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe({ sessionId, url: sessionPath(sessionId) }, { status: 201 });

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  if (isCollection(url.pathname) && request.method === "POST") {
    const sessionId = crypto.randomUUID();

    await sessionFor(sessionId);

    const answered = HttpServerResponse.toWeb(created(sessionId));

    response.writeHead(answered.status, Object.fromEntries(answered.headers));
    response.end(await answered.text());

    return;
  }

  if (!url.pathname.startsWith("/api/")) {
    vite.middlewares(request, response, () => {
      response.statusCode = 404;
      response.end("Not found");
    });

    return;
  }

  const requestScope = Scope.makeUnsafe();
  let closed = false;
  const close = () => {
    if (closed) return;

    closed = true;
    void Effect.runPromise(Scope.close(requestScope, Exit.void)).catch(() => {});
  };

  // The client may reload while a call is in flight; the scope must close with
  // the connection, not only when the response body ends.
  request.on("aborted", close);
  response.on("close", close);

  try {
    const web = await webRequest(request);
    const answered = await Effect.runPromise(
      served.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(web)),
        Effect.provideService(Scope.Scope, requestScope),
      ),
    );

    if (closed) return;

    const answeredWeb = HttpServerResponse.toWeb(answered);
    const body =
      answeredWeb.body === null
        ? undefined
        : Readable.fromWeb(answeredWeb.body as import("node:stream/web").ReadableStream);

    response.writeHead(answeredWeb.status, Object.fromEntries(answeredWeb.headers));

    if (body === undefined) {
      close();
      response.end();

      return;
    }

    // The effect's scope owns a streamed body (the live watch), so it closes
    // when the response does, not when the handler returns.
    body.on("error", () => response.destroy());
    body.on("end", close);
    body.pipe(response);
  } catch (cause) {
    close();

    if (!response.headersSent) response.writeHead(500);

    response.end(cause instanceof Error ? cause.message : String(cause));
  }
});

vite = await createViteServer({
  root,
  appType: "spa",
  define: { "import.meta.env.VITE_LOCAL_AGENT": JSON.stringify("1") },
  server: {
    middlewareMode: true,
    hmr: { server },
    fs: { deny: ["**/.local-workspace/**", "**/.local-workspace"] },
    watch: { ignored: ["**/.local-workspace/**"] },
  },
});

server.listen(port, host, () => {
  console.log(`coding agent (local): http://${host}:${port}`);
  console.log(`workspace root: ${workspaceRoot}`);
  console.log(
    remoteModels === undefined
      ? "model: local scripted (set OPENAI_API_KEY for a real model)"
      : "model: OpenAI — it runs bash on this machine; use a disposable checkout or container",
  );
});

const shutdown = async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await vite.close();
  await Effect.runPromise(Scope.close(serverScope, Exit.void)).catch(() => {});
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
