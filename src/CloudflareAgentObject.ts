import type { SessionEnd } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import type { AgentDefinition } from "./Agent.ts";
import type { AgentConfig, AgentDefinitionRef } from "./AgentHost.ts";
import { type AgentObjectState, CloudflareAgentSession } from "./Cloudflare.ts";
import {
  hibernatingAgentLive,
  type CloudflareAgentLiveState,
  type HibernatingAgentLive,
  type HibernatingAgentLiveOptions,
  type RawWebSocket,
} from "./CloudflareAgentLive.ts";
import type { AgentModelError } from "./Errors.ts";

/**
 * The parts of a Durable Object's constructor context this helper calls. It is
 * structural so the same class runs under Workerd and under the fake object
 * state in this package's Node gate; the platform's `DurableObjectState`
 * satisfies it.
 */
export interface CloudflareAgentObjectContext extends AgentObjectState {
  /** The platform's constructor barrier: no other event runs until this settles. */
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

/** What an app's session config resolver may return, synchronously or as an Effect. */
export type CloudflareAgentObjectConfig<Env> = (
  env: Env,
) => AgentConfig | Effect.Effect<AgentConfig, AgentModelError>;

/** The session and bindings an app's fetch handler receives. */
export interface CloudflareAgentObjectRoute<Env> {
  readonly env: Env;
  readonly session: CloudflareAgentSession;
}

/** An app's request handler; a class that needs no HTTP surface omits it and answers 404. */
export type CloudflareAgentObjectFetch<Env> = (
  request: Request,
  route: CloudflareAgentObjectRoute<Env>,
) => Response | Promise<Response>;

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
   * Resolve the platform half of the agent config from the object's `env`,
   * e.g. `Models.fromSecrets`. The definition's identity is always kept, so
   * the first argument stays the one definition this object serves.
   */
  readonly config?: CloudflareAgentObjectConfig<Env>;
  /** The app's HTTP surface. Omitted, every request answers 404. */
  readonly fetch?: CloudflareAgentObjectFetch<Env>;
  /** Replace the default failed-Harness handler. */
  readonly onHarnessClosed?: CloudflareAgentObjectHarnessClosedHandler<Env>;
  /**
   * Serve the agent's live reads over a hibernating WebSocket at this path.
   * Omitted, the object serves no socket; the app's `fetch` owns that surface.
   */
  readonly live?: HibernatingAgentLiveOptions;
}

/** The session-owning object an app extends. */
export interface CloudflareAgentObjectInstance<Env> {
  readonly ctx: CloudflareAgentObjectContext;
  readonly env: Env;
  /** Opens in the constructor's `blockConcurrencyWhile`; rejects if the host fails to start. */
  readonly session: Promise<CloudflareAgentSession>;
  /** Delegates to `CloudflareAgentSession.alarm`. */
  alarm(): Promise<void>;
  /** The app's `fetch` handler, or 404. */
  fetch(request: Request): Promise<Response>;
}

/** A class the Workers runtime can host as a Durable Object and an app can extend. */
export interface CloudflareAgentObjectClass<Env> {
  new (ctx: CloudflareAgentObjectContext, env: Env): CloudflareAgentObjectInstance<Env>;
}

const definitionRef = (definition: AgentDefinition): AgentDefinitionRef => ({
  agentName: definition.agentName,
  definitionId: definition.definitionId,
});

const resolvedConfig = (definition: AgentDefinition, config: AgentConfig): AgentConfig => ({
  ...config,
  definition: definitionRef(definition),
});

const withHarnessClosed = <Env>(options: CloudflareAgentObjectOptions<Env>) =>
  options.onHarnessClosed === undefined
    ? (end: SessionEnd, context: CloudflareAgentObjectHarnessClosed<Env>) => {
        if (end.kind !== "failed") return;

        context.abort("Harness failed");
      }
    : options.onHarnessClosed;

/**
 * The whole Durable Object ceremony in one class factory: resolve the agent's
 * config from `env`, open `CloudflareAgentSession` inside the constructor's
 * `blockConcurrencyWhile`, keep the scope for the object's lifetime, delegate
 * `alarm()` to the session, and reset the object when the Harness ends
 * `failed`.
 *
 * The `env` type argument is explicit because the factory has no other place
 * to read it from; everything else is inferred.
 *
 * ```typescript
 * export class AssistantObject extends CloudflareAgentObject<AgentEnv>(Assistant, {
 *   config: (env) =>
 *     Effect.map(
 *       Models.fromSecrets({ providers: { openai: env.OPENAI_API_KEY } }),
 *       (models) => ({ ...Assistant.config, models }),
 *     ),
 *   live: { path: "/api/agent/live" },
 * }) {}
 * ```
 *
 * `live` accepts hibernatable sockets with `ctx.acceptWebSocket`, routes
 * `webSocketMessage`/`Close`/`Error` into an Effect RPC server, and restores
 * the sockets from their attachments when the object wakes. The app's `fetch`
 * still owns every other route; the live path is reserved.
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
): CloudflareAgentObjectClass<Env> => {
  const onHarnessClosed = withHarnessClosed(options);

  return class {
    readonly ctx: CloudflareAgentObjectContext;
    readonly env: Env;
    readonly #ready: Promise<CloudflareAgentSession>;
    readonly #live = { value: Option.none<HibernatingAgentLive>() };

    constructor(ctx: CloudflareAgentObjectContext, env: Env) {
      this.ctx = ctx;
      this.env = env;
      this.#ready = ctx.blockConcurrencyWhile(() => this.#start(ctx, env));

      // A failed Harness has no caller to fail. Reset the object so the next
      // event reopens it from committed storage. `closed` also settles on a
      // normal close; only a failure is a platform reset.
      void this.#ready
        .then(
          (session) => session.agent.harness.closed,
          () => undefined,
        )
        .then((end) => {
          if (end === undefined) return;

          onHarnessClosed(end, {
            env: this.env,
            abort: (reason) => this.ctx.abort?.(reason),
          });
        });
    }

    get session(): Promise<CloudflareAgentSession> {
      return this.#ready;
    }

    alarm(): Promise<void> {
      // The session owns the object's single alarm; a second owner here would
      // overwrite the wake this one commits.
      return this.#ready.then((session) =>
        // oxlint-disable-next-line enfect/effect-run-in-body -- a Durable Object's `alarm()` is the platform boundary: workerd calls a promise handler and owns no Effect runtime, so this is where the Effect run belongs.
        Effect.runPromise(session.alarm),
      );
    }

    fetch(request: Request): Promise<Response> {
      return this.#ready.then((session) => {
        const live = Option.getOrUndefined(this.#live.value);

        if (live !== undefined && new URL(request.url).pathname === live.path) {
          // oxlint-disable-next-line enfect/effect-run-in-body -- a Durable Object's `fetch` is the platform boundary; workerd calls a promise handler.
          return Effect.runPromise(live.accept(request));
        }

        if (options.fetch === undefined) {
          return new Response("Not found", { status: 404 });
        }

        return options.fetch(request, { env: this.env, session });
      });
    }

    webSocketMessage(socket: RawWebSocket, message: string | ArrayBuffer): Promise<void> {
      return this.#ready.then(() => {
        const live = Option.getOrUndefined(this.#live.value);

        if (live === undefined) return;

        // oxlint-disable-next-line enfect/effect-run-in-body -- `webSocketMessage` is the platform boundary; workerd calls a promise handler.
        return Effect.runPromise(live.message(socket, message));
      });
    }

    webSocketClose(socket: RawWebSocket, code: number, reason: string): Promise<void> {
      return this.#ready.then(() => {
        const live = Option.getOrUndefined(this.#live.value);

        if (live === undefined) return;

        // oxlint-disable-next-line enfect/effect-run-in-body -- `webSocketClose` is the platform boundary; workerd calls a promise handler.
        return Effect.runPromise(live.close(socket, code, reason));
      });
    }

    webSocketError(socket: RawWebSocket, error: Error): Promise<void> {
      return this.#ready.then(() => {
        const live = Option.getOrUndefined(this.#live.value);

        if (live === undefined) return;

        // oxlint-disable-next-line enfect/effect-run-in-body -- `webSocketError` is the platform boundary; workerd calls a promise handler.
        return Effect.runPromise(live.error(socket, error));
      });
    }

    readonly #start = (
      ctx: CloudflareAgentObjectContext,
      env: Env,
    ): Promise<CloudflareAgentSession> =>
      this.#open(ctx, env).then((session) => {
        if (options.live === undefined) return session;

        // SAFETY: `options.live` asks for the hibernating WebSocket API, which a workerd Durable Object state provides.
        const state = ctx as CloudflareAgentObjectContext & CloudflareAgentLiveState;

        return this.#openLive(session, state, options.live).then((live) => {
          this.#live.value = Option.some(live);

          return session;
        });
      });

    readonly #openLive = (
      session: CloudflareAgentSession,
      ctx: CloudflareAgentLiveState,
      live: HibernatingAgentLiveOptions,
    ): Promise<HibernatingAgentLive> =>
      // oxlint-disable-next-line enfect/effect-run-in-body -- the object constructor's `blockConcurrencyWhile` callback is the platform boundary; the scope below is owned by the object for its lifetime.
      Effect.runPromise(
        hibernatingAgentLive(session.agent, ctx, live).pipe(Scope.provide(Scope.makeUnsafe())),
      );

    readonly #open = (
      ctx: CloudflareAgentObjectContext,
      env: Env,
    ): Promise<CloudflareAgentSession> => {
      const chosen = options.config?.(env) ?? definition.config;

      const config = Effect.isEffect(chosen) ? chosen : Effect.succeed(chosen);

      const resolved = Effect.map(config, (value) => resolvedConfig(definition, value));

      // oxlint-disable-next-line enfect/effect-run-in-body -- the object constructor's `blockConcurrencyWhile` callback is the platform boundary; workerd will not await an Effect, so the host must be run to a promise here. The scope below is owned by the object for its lifetime.
      return Effect.runPromise(
        Effect.flatMap(resolved, (value) =>
          CloudflareAgentSession(ctx, value).pipe(Scope.provide(Scope.makeUnsafe())),
        ),
      );
    };
  };
};
