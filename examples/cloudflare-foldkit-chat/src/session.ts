import type { MutableModels } from "@earendil-works/pi-ai/models";
import {
  type AgentDefinition,
  Agent,
  type AgentObjectCore,
  agentObject,
  Models,
} from "@potion.run/pi-alchemy";
import { CloudflareAgentSession } from "@potion.run/pi-alchemy/Cloudflare";
import {
  cloudflareAgentSockets,
  type CloudflareAgentLiveState,
} from "@potion.run/pi-alchemy/CloudflareAgentLive";
import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import { authorizeUpgrade, ChatApi, SessionLive } from "./auth.ts";
import { createChatHarnessOptions } from "./chat.ts";
import type { AgentEnv } from "./env.ts";
import { PresenceHub } from "./presence.ts";
import { AGENT_LIVE_ROUTE, AGENT_ROUTE, PRESENCE_ROUTE } from "./routes.ts";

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
 * The emulator supports the Responses wire format but not pi-ai's
 * transcript-anchored tool additions or mid-conversation configuration
 * updates. Disable those model capabilities for the test provider so the same
 * gpt-6-luna model sends an ordinary request the emulator can answer.
 */
const withoutUnsupportedResponsesFeatures = <T>(model: T): T => {
  const value = model as T & { readonly compat?: Readonly<Record<string, unknown>> };

  if (value.compat === undefined) return model;

  return {
    ...model,
    compat: {
      ...value.compat,
      supportsAdditionalTools: false,
      supportsToolSearch: false,
      supportsMidConvoSystemMessages: false,
      supportsMidConvoToolAdditions: false,
      supportsExplicitPromptCacheMode: false,
      supportsMidConvoEffort: false,
      supportsStrictMode: false,
      supportsOpenAIGrammarTools: false,
    },
  };
};

/**
 * The agent composition this Session hosts: models from the secret alchemy
 * provisioned, plus the app's registry and conversation defaults. The host
 * owns storage, the alarm, and recovery; this is only what the agent is.
 */
async function sessionConfig(env: AgentEnv): Promise<AgentDefinition> {
  const models = await Effect.runPromise(
    Models.fromSecrets({
      providers: { openai: Effect.succeed(Redacted.make(env.OPENAI_API_KEY)) },
    }),
  );
  const baseUrl = env.OPENAI_BASE_URL;

  if (baseUrl !== undefined && baseUrl.length > 0) {
    const provider = models.getProvider("openai");
    const apiKey = provider?.auth.apiKey;

    if (provider !== undefined && apiKey !== undefined) {
      const getAllModels = provider.getAllModels;

      // `Models.fromSecrets` builds a mutable catalog; its public return type is
      // the read-only view the Harness needs. The base URL belongs on the
      // resolved auth: each catalog entry carries its own production URL, and
      // auth's override is what replaces it for one request.
      (models as MutableModels).setProvider({
        ...provider,
        baseUrl,
        getModels: () => provider.getModels().map(withoutUnsupportedResponsesFeatures),
        ...(getAllModels === undefined
          ? {}
          : {
              getAllModels: () => getAllModels().map(withoutUnsupportedResponsesFeatures),
            }),
        auth: {
          ...provider.auth,
          apiKey: {
            ...apiKey,
            resolve: (input) =>
              apiKey
                .resolve(input)
                .then((result) =>
                  result === undefined
                    ? undefined
                    : { ...result, auth: { ...result.auth, baseUrl } },
                ),
          },
        },
      });
    }
  }

  return Agent.define("Chat", {
    ...createChatHarnessOptions(models),
    // `kind` says what happened, e.g. `task_faulted` or `task_interrupted`, with the task and extension.
    onReport: ({ error, ...report }) => reportError("Harness reported a failure", error, report),
  });
}

export class Session extends DurableObject<AgentEnv> {
  readonly #presence: PresenceHub;
  readonly #core: Promise<AgentObjectCore>;

  constructor(ctx: DurableObjectState, env: AgentEnv) {
    super(ctx, env);

    this.#presence = new PresenceHub(ctx);
    this.#core = ctx.blockConcurrencyWhile(() => this.#initialize());
  }

  async #initialize(): Promise<AgentObjectCore> {
    const definition = await sessionConfig(this.env);

    // The shared object core opens the Harness over this object's SQLite
    // storage, arms its single alarm, serves the Api over HTTP, and serves live
    // reads over hibernating sockets this object accepts with
    // `ctx.acceptWebSocket`. The core's scope lives with the object.
    return Effect.runPromise(
      agentObject<never>(
        definition.config,
        {
          api: { path: "/api/agent", group: ChatApi.group, provide: SessionLive },
          live: {
            path: "/api/agent/live",
            group: ChatApi.group,
            provide: SessionLive,
            authorizeUpgrade,
          },
          // The object forwards every socket to these hooks. Presence ignores
          // the agent's live sockets; the live transport ignores presence's.
          socketHandlers: {
            message: (socket, message) =>
              this.#presence.owns(socket) ? this.#presence.message(socket, message) : Effect.void,
            close: (socket, code, reason) =>
              this.#presence.owns(socket)
                ? this.#presence.close(socket, code, reason)
                : Effect.void,
            error: (socket, error) =>
              this.#presence.owns(socket) ? this.#presence.error(socket, error) : Effect.void,
          },
        },
        {
          // SAFETY: a workerd `DurableObjectState` is this hibernating socket API; the workers-types signature spells the auto-response pair differently from the structural seam, and `cloudflareAgentSockets` only calls the runtime methods.
          sockets: cloudflareAgentSockets(this.ctx as unknown as CloudflareAgentLiveState),
          open: (config) => CloudflareAgentSession(this.ctx, config),
          abort: (reason) => this.ctx.abort?.(reason),
        },
      ).pipe(Scope.provide(Scope.makeUnsafe())),
    );
  }

  override async fetch(request: Request): Promise<Response> {
    const core = await this.#core;
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (PRESENCE_ROUTE.test(pathname)) {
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

    // The Worker forwards the original `.../api/sessions/<id>/api/agent[/live]`
    // URL, but the shared core matches its own declared paths exactly, so the
    // object rewrites the path and keeps the method, headers, and body.
    if (AGENT_LIVE_ROUTE.test(pathname)) {
      url.pathname = "/api/agent/live";
    } else if (AGENT_ROUTE.test(pathname)) {
      url.pathname = "/api/agent";
    } else {
      return json({ error: "Not found" }, 404);
    }

    return Effect.runPromise(core.fetch(new Request(url.href, request)));
  }

  override async alarm(): Promise<void> {
    const core = await this.#core;

    // Re-arm from the host's current wake, then resume work a lost instance
    // left. The host serializes alarm writes and owns the object's single alarm.
    await Effect.runPromise(core.alarm);
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const core = await this.#core;

    await Effect.runPromise(core.webSocketMessage(socket, message));
  }

  override async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    const core = await this.#core;

    await Effect.runPromise(core.webSocketClose(socket, code, reason));
  }

  override async webSocketError(socket: WebSocket, error: unknown): Promise<void> {
    const core = await this.#core;

    await Effect.runPromise(core.webSocketError(socket, error));
  }
}
