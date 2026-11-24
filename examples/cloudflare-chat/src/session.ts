import {
  type AgentApiRequest,
  type AgentDefinition,
  Agent,
  AgentApiError,
  agentApiHandler,
  agentTelemetry,
  Models,
} from "@potion.run/pi-alchemy";
import { CloudflareAgentSession } from "@potion.run/pi-alchemy/Cloudflare";
import { DurableObject } from "cloudflare:workers";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import { createChatHarnessOptions } from "./chat.ts";
import type { AgentEnv } from "./env.ts";
import { normalizeUsername } from "./identity.ts";
import { PresenceHub } from "./presence.ts";
import { agentTracing } from "./telemetry.ts";

const agentRoute = /^\/api\/sessions\/[^/]+\/api\/agent\/?$/;
const presenceRoute = /^\/api\/sessions\/[^/]+\/presence\/?$/;

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

const reportError = (
  message: string,
  error: unknown,
  details: Readonly<Record<string, unknown>> = {},
): void => {
  console.error(
    JSON.stringify({
      message,
      ...details,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
};

/**
 * The agent composition this Session hosts: models from the secret alchemy
 * provisioned, plus the app's registry and conversation defaults. The host
 * owns storage, the alarm, and recovery; this is only what the agent is.
 */
async function sessionConfig(
  env: AgentEnv,
  tracer: Tracer.Tracer | undefined,
): Promise<AgentDefinition> {
  const models = await Effect.runPromise(
    Models.fromSecrets({
      providers: { openai: Effect.succeed(Redacted.make(env.OPENAI_API_KEY)) },
    }),
  );

  return Agent.define("Chat", {
    ...createChatHarnessOptions(models),
    // `kind` says what happened, e.g. `task_faulted` or `task_interrupted`, with the task and extension.
    onReport: ({ error, ...report }) => reportError("Harness reported a failure", error, report),
    ...(tracer === undefined
      ? {}
      : {
          telemetry: agentTelemetry({
            tracer,
            serviceName: "pi-durable-chat-agent",
          }),
        }),
  });
}

/**
 * The demo's caller identity. `AgentApi` validates every call and stream before
 * a handler runs; the username itself is never taken from the RPC payload.
 */
const authorize = Effect.fn("Session.authorize")(function* (request: AgentApiRequest) {
  const username = normalizeUsername(request.headers["x-chat-user"] ?? "");

  if (username.length === 0) {
    return yield* Effect.fail(
      AgentApiError.make({
        reason: "Unauthorized",
        message:
          "The caller sent no display name. `x-chat-user` is this demo's caller identity. Fix: send the normalized display name in the `x-chat-user` header on every `AgentClient` call and stream.",
      }),
    );
  }
});

export class Session extends DurableObject<AgentEnv> {
  readonly #presence: PresenceHub;
  #session!: CloudflareAgentSession;
  #handler!: (request: Request) => Promise<Response>;
  readonly #ready: Promise<void>;

  constructor(ctx: DurableObjectState, env: AgentEnv) {
    super(ctx, env);

    this.#presence = new PresenceHub(ctx);
    this.#ready = ctx.blockConcurrencyWhile(() => this.#initialize());
  }

  async #initialize(): Promise<void> {
    const tracing = agentTracing(this.env);

    // One tracer serves both the RPC surface and the Harness; the layer's
    // scope lives with the object, so its exporter is not closed after startup.
    const tracer =
      tracing === undefined
        ? undefined
        : await Effect.runPromise(
            Layer.buildWithScope(tracing, Scope.makeUnsafe()).pipe(
              Effect.map((context) => Context.get(context, Tracer.Tracer)),
            ),
          );

    const config = await sessionConfig(this.env, tracer);

    // The host opens the Harness over this object's SQLite storage, arms the
    // object's single alarm from `onWake`, and closes it when its scope closes.
    const session = await Effect.runPromise(
      CloudflareAgentSession(this.ctx, config).pipe(Scope.provide(Scope.makeUnsafe())),
    );
    const agent = session.agent;

    // A storage error closes the harness. Reset the object so the next event reopens it.
    void agent.harness.closed.then((end) => {
      if (end.kind === "failed") this.ctx.abort("Harness failed");
    });

    const api = agentApiHandler(agent, {
      // The Worker forwards the original `.../api/sessions/<id>/api/agent` URL,
      // so the router's `:id` segment matches the conversation this host owns.
      path: "/api/sessions/:id/api/agent",
      authorize,
      // A Durable Object sees the Worker's env bindings, so the destination the
      // relay forwards to is available here. The same tracer instance the
      // Harness uses keeps the RPC handler and durable spans in one trace.
      tracing: tracer === undefined ? undefined : Layer.succeed(Tracer.Tracer, tracer),
    });

    this.#session = session;
    this.#handler = api.handler;
  }

  override async fetch(request: Request): Promise<Response> {
    await this.#ready;

    const pathname = new URL(request.url).pathname;

    if (presenceRoute.test(pathname)) {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      this.#presence.connect(server, request);

      return new Response(null, { status: 101, webSocket: client });
    }

    if (agentRoute.test(pathname)) return this.#handler(request);

    return json({ error: "Not found" }, 404);
  }

  override async alarm(): Promise<void> {
    await this.#ready;

    // Re-arm from the host's current wake, then resume work a lost instance
    // left. The host serializes alarm writes and owns the object's single alarm.
    await Effect.runPromise(this.#session.alarm);
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      this.#presence.message(socket, message);
    } catch (error) {
      reportError("Presence message failed", error);
    }
  }

  override async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    try {
      this.#presence.close(socket, code, reason);
    } catch (error) {
      reportError("Presence close failed", error);
    }
  }

  override async webSocketError(socket: WebSocket, error: unknown): Promise<void> {
    this.#presence.error(socket, error);
  }
}
