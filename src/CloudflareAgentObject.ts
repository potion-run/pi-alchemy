// upstream: alchemy src/Workers/Worker.ts — see docs/upstream.md; `pnpm check:upstream` tracks the pinned fingerprint.
import type { SessionEnd } from "@earendil-works/pi-durable";
import { reifyBoundConfigProvider } from "alchemy/Runtime";
import type * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { configForDefinition, type AgentDefinition } from "./Agent.ts";
import type { HttpEffect } from "./AgentApi.ts";
import type { AgentConfig } from "./AgentHost.ts";
import {
  agentObject,
  coreOptionsOf,
  type AgentObjectApiOptions,
  type AgentObjectCore,
  type AgentObjectOptions,
  type AgentObjectRuntime,
  type AgentObjectSocketHandlers,
} from "./AgentObject.ts";
import type { AgentSession } from "./AgentSession.ts";
import { CloudflareAgentSession, type AgentObjectState } from "./Cloudflare.ts";
import {
  cloudflareAgentSockets,
  type CloudflareAgentLiveState,
  type HibernatingAgentLiveOptions,
  type RawWebSocket,
} from "./CloudflareAgentLive.ts";
import type { AgentModelError } from "./Errors.ts";

/**
 * The parts of a Durable Object's constructor context this helper calls. It is
 * structural so the same class runs under Workerd and under the fake object
 * state in this package's Node gate; the platform's `DurableObjectState`
 * satisfies it. The hibernating socket members are part of the contract because
 * an app's own socket surface (a presence channel, say) is built per instance
 * from this same context.
 */
export interface CloudflareAgentObjectContext
  extends
    AgentObjectState,
    Pick<CloudflareAgentLiveState, "acceptWebSocket" | "getWebSockets" | "waitUntil"> {
  /** The platform's constructor barrier: no other event runs until this settles. */
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

/** What an app's session config resolver may return, synchronously or as an Effect. */
export type CloudflareAgentObjectConfig<Env> = (
  env: Env,
) => AgentConfig | Effect.Effect<AgentConfig, AgentModelError | Config.ConfigError>;

/** The session and bindings an app's fetch handler receives. */
export interface CloudflareAgentObjectRoute<Env> {
  readonly env: Env;
  readonly session: AgentSession;
}

/**
 * An app's request handler, as alchemy's object handler is: an `HttpEffect`
 * returning an `HttpServerResponse`, with `HttpServerRequest` and a request
 * scope provided. A class that needs no HTTP surface omits it and answers 404.
 */
export type CloudflareAgentObjectFetch<Env> = (
  request: Request,
  route: CloudflareAgentObjectRoute<Env>,
) => HttpEffect;

/** What a replaced Harness-failure handler receives. */
export interface CloudflareAgentObjectHarnessClosed<Env> {
  readonly env: Env;
  /** The platform's object reset, the default handler's action. */
  readonly abort: (reason?: string) => void;
}

/**
 * Runs when the Harness ends `failed`. Replacing it replaces the default
 * `ctx.abort("Harness failed")`, so an app that logs and recovers owns the
 * reset as well.
 */
export type CloudflareAgentObjectHarnessClosedHandler<Env> = (
  end: SessionEnd,
  context: CloudflareAgentObjectHarnessClosed<Env>,
) => void;

/** What the object factory accepts. */
export interface CloudflareAgentObjectOptions<Env> {
  /**
   * Resolve the platform half of the agent config. A function receives the
   * object's `env`; an Effect may read `Config` (for example
   * `Models.fromConfig`), which the factory resolves through a `ConfigProvider`
   * built over that `env`. The Worker must still declare the key in its `env`
   * when the Effect runs here, because this constructor runs after the deploy
   * has bound it. The definition's identity is always kept, so the first
   * argument stays the one definition this object serves.
   */
  readonly config?:
    | CloudflareAgentObjectConfig<Env>
    | Effect.Effect<AgentConfig, AgentModelError | Config.ConfigError>;
  /** The app's HTTP surface. Omitted, every request answers 404. */
  readonly fetch?: CloudflareAgentObjectFetch<Env>;
  /** Replace the default failed-Harness handler. */
  readonly onHarnessClosed?: CloudflareAgentObjectHarnessClosedHandler<Env>;
  /**
   * Serve the agent's live reads over a hibernating WebSocket at this path.
   * Omitted, the object serves no socket; the app's `fetch` owns that surface.
   */
  readonly live?: HibernatingAgentLiveOptions;
  /**
   * Built once, inside the object's scope, before the session opens. Compose
   * the graph yourself: `bridge.layer.pipe(Layer.provide(Handlers))`.
   */
  readonly provide?: Layer.Layer<never>;
  /**
   * Serve the agent's published `AgentApi` at this path (default
   * `/api/agent`), so the app's `fetch` owns only its own routes.
   */
  readonly api?: AgentObjectApiOptions;
  /**
   * Sockets the app accepted for its own protocol, e.g. presence. The agent's
   * live transport ignores them, so both share the object's socket API. A hub
   * that needs the object's native state (to accept or restore sockets) is
   * built per instance instead: extend the class this factory returns and
   * override its socket handlers.
   */
  readonly socketHandlers?: AgentObjectSocketHandlers;
}

/** The session-owning object an app extends. */
export interface CloudflareAgentObjectInstance<Env> {
  readonly ctx: CloudflareAgentObjectContext;
  readonly env: Env;
  /** Opens in the constructor's `blockConcurrencyWhile`; rejects if the host fails to start. */
  readonly session: Promise<AgentSession>;
  /** Delegates to the shared object's alarm handler. */
  alarm(): Promise<void>;
  /** The app's `fetch` handler, or 404. */
  fetch(request: Request): Promise<Response>;
  /** Delegates to the shared object's socket dispatch, app hooks included. */
  webSocketMessage(socket: RawWebSocket, message: string | ArrayBuffer): Promise<void>;
  webSocketClose(socket: RawWebSocket, code: number, reason: string): Promise<void>;
  webSocketError(socket: RawWebSocket, error: Error): Promise<void>;
}

/** A class the Workers runtime can host as a Durable Object and an app can extend. */
export interface CloudflareAgentObjectClass<Env> {
  new (ctx: CloudflareAgentObjectContext, env: Env): CloudflareAgentObjectInstance<Env>;
}

const coreOptions = <Env>(
  ctx: CloudflareAgentObjectContext,
  env: Env,
  options: CloudflareAgentObjectOptions<Env>,
): AgentObjectOptions =>
  coreOptionsOf(options, {
    fetch: (fetch, request, session) => fetch(request, { env, session }),
    closed: (closed, end, _session) =>
      closed(end, {
        env,
        abort: (reason) => ctx.abort?.(reason),
      }),
  });

const coreRuntime = (ctx: CloudflareAgentObjectContext): AgentObjectRuntime => ({
  // SAFETY: a live route asks for the hibernating WebSocket API, which a workerd Durable Object state provides. A class that never sets `live` never reads it.
  sockets: cloudflareAgentSockets(ctx),
  open: (config) => CloudflareAgentSession(ctx, config),
  abort: (reason) => ctx.abort?.(reason),
});

/**
 * The whole Durable Object ceremony in one class factory: resolve the agent's
 * config, open the shared agent object inside the constructor's
 * `blockConcurrencyWhile`, keep the scope for the object's lifetime, delegate
 * `alarm()` to it, and reset the object when the Harness ends `failed`.
 *
 * A `config` Effect may read `Config` (for example `Models.fromConfig`); the
 * factory provides a `ConfigProvider` over the object's `env`, so the app does
 * not read `env.OPENAI_API_KEY` itself. A function `config: (env) => ...` is
 * still accepted for bindings that are not `Config` keys.
 *
 * The behavior is the shared {@link agentObject} in `AgentObject.ts`; this
 * factory adapts Cloudflare's constructor and handler shape
 * (`blockConcurrencyWhile`, `fetch`, `alarm`, `webSocket*`). Its Rivet peer is
 * `RivetAgentObject`. For a class alchemy itself declares and another Worker
 * can bind with `.from(Host)`, use `agentDurableObject` from
 * `@potion.run/pi-alchemy/CloudflareAgent` instead.
 *
 * The `env` type argument is explicit because the factory has no other place
 * to read it from; everything else is inferred.
 *
 * `live` accepts hibernatable sockets with `ctx.acceptWebSocket`, routes
 * `webSocketMessage`/`Close`/`Error` into an Effect RPC server, and restores
 * the sockets from their attachments when the object wakes. The app's `fetch`
 * still owns every other route; the live path is reserved.
 *
 * An app deployed through alchemy declares the class with `CloudflareAgent`
 * (`@potion.run/pi-alchemy/CloudflareAgent`) inside a `Cloudflare.Worker` init
 * instead; this factory is for an app that owns the class itself. It imports
 * `alchemy/Runtime` for the `ConfigProvider` reifier, so install the `alchemy`
 * optional peer next to `@alchemy.run/cloudflare`.
 *
 * Extending the platform's `DurableObject` base is left to the app: this
 * factory returns a plain class with the same `(ctx, env)` constructor and
 * `fetch`/`alarm` handlers, so the module stays importable outside Workerd and
 * the Node gate can drive it with a fake object state. The agent's published
 * surface is `AgentApi` over `fetch`; an object that also wants Cloudflare RPC
 * methods cannot extend two bases, so it should keep this class as the inner
 * object and export a thin `DurableObject` subclass that forwards to it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the definition and options are the resource this factory closes over, like `CloudflareAgentSession(state, config)`; a pipeable form would invent a self to pipe into a class factory.
export const CloudflareAgentObject = <Env, const Name extends string = string>(
  definition: AgentDefinition<Name>,
  options: CloudflareAgentObjectOptions<Env> = {},
): CloudflareAgentObjectClass<Env> =>
  class {
    readonly ctx: CloudflareAgentObjectContext;
    readonly env: Env;
    readonly #core: Promise<AgentObjectCore>;

    constructor(ctx: CloudflareAgentObjectContext, env: Env) {
      this.ctx = ctx;
      this.env = env;

      const chosen = Effect.isEffect(options.config)
        ? options.config
        : (options.config?.(env) ?? definition.config);

      const config = Effect.isEffect(chosen) ? chosen : Effect.succeed(chosen);

      // SAFETY: a Durable Object's `env` is the Worker's binding record. The
      // provider reads string values and reifies the markers alchemy binds, so
      // `Config` sees the same values a Worker init would. The fallback also
      // pins `ALCHEMY_PHASE` to `runtime`, matching alchemy's Worker provider.
      // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- a Durable Object's `env` is the platform's untyped binding record; every value is parsed through `ConfigProvider` before use.
      const bindings = env as Record<string, unknown>;

      const provider = ConfigProvider.orElse(
        ConfigProvider.fromUnknown({ ALCHEMY_PHASE: "runtime" }),
        reifyBoundConfigProvider(ConfigProvider.fromUnknown(bindings), bindings),
      );

      const resolved = Effect.map(config, (value) => configForDefinition(definition, value));

      // The scope lives with the object: the Harness is closed by the platform's
      // teardown, never by a request.
      const scope = Scope.makeUnsafe();

      this.#core = ctx.blockConcurrencyWhile(() =>
        // oxlint-disable-next-line enfect/effect-run-in-body -- the object constructor's `blockConcurrencyWhile` callback is the platform boundary; workerd will not await an Effect, so the object is run to a promise here.
        Effect.runPromise(
          Effect.flatMap(resolved, (value) =>
            agentObject(value, coreOptions(ctx, env, options), coreRuntime(ctx)),
          ).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, provider),
            Scope.provide(scope),
          ),
        ),
      );
    }

    get session(): Promise<AgentSession> {
      return this.#core.then((core) => core.session);
    }

    alarm(): Promise<void> {
      return this.#core.then((core) =>
        // oxlint-disable-next-line enfect/effect-run-in-body -- a Durable Object's `alarm()` is the platform boundary: workerd calls a promise handler and owns no Effect runtime, so this is where the Effect run belongs.
        Effect.runPromise(core.alarm),
      );
    }

    fetch(request: Request): Promise<Response> {
      return this.#core.then((core) =>
        // oxlint-disable-next-line enfect/effect-run-in-body -- a Durable Object's `fetch` is the platform boundary; workerd calls a promise handler, and this is where the core's `HttpServerResponse` becomes the web `Response` workerd returns.
        Effect.runPromise(Effect.map(core.fetch(request), HttpServerResponse.toWeb)),
      );
    }

    webSocketMessage(socket: RawWebSocket, message: string | ArrayBuffer): Promise<void> {
      return this.#core.then((core) =>
        // oxlint-disable-next-line enfect/effect-run-in-body -- `webSocketMessage` is the platform boundary; workerd calls a promise handler.
        Effect.runPromise(core.webSocketMessage(socket, message)),
      );
    }

    webSocketClose(socket: RawWebSocket, code: number, reason: string): Promise<void> {
      return this.#core.then((core) =>
        // oxlint-disable-next-line enfect/effect-run-in-body -- `webSocketClose` is the platform boundary; workerd calls a promise handler.
        Effect.runPromise(core.webSocketClose(socket, code, reason)),
      );
    }

    webSocketError(socket: RawWebSocket, error: Error): Promise<void> {
      return this.#core.then((core) =>
        // oxlint-disable-next-line enfect/effect-run-in-body -- `webSocketError` is the platform boundary; workerd calls a promise handler.
        Effect.runPromise(core.webSocketError(socket, error)),
      );
    }
  };
