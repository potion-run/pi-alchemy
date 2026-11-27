import type { SessionEnd } from "@earendil-works/pi-durable";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import type * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as S from "effect/String";
import {
  agentApiHandler,
  agentRemoteOf,
  type AgentApiOptions,
  type AgentRemote,
  type HttpEffect as AgentHttpEffect,
} from "./AgentApi.ts";
import type { AgentConfig } from "./AgentHost.ts";
import {
  hibernatingAgentLive,
  settleHook,
  type AgentLiveSocket,
  type AgentLiveSockets,
  type HibernatingAgentLive,
  type HibernatingAgentLiveOptions,
} from "./AgentLive.ts";
import type { AgentSession } from "./AgentSession.ts";
import {
  AgentLiveError,
  type AgentHostConflict,
  type AgentRequestError,
  type AgentStartError,
} from "./Errors.ts";

/** Everything opening an object's session can fail with. */
export type AgentObjectError =
  | AgentStartError
  | AgentHostConflict
  | AgentRequestError
  | AgentLiveError;

/**
 * What a platform supplies to serve one agent object: how to open its session,
 * its live sockets, and its reset. The object ceremony below is shared by
 * every host; a host only adapts its own constructor and handler shape.
 */
export interface AgentObjectRuntime<R = never> {
  /** Open the object's session. The caller owns the scope the Harness lives in. */
  readonly open: (
    config: AgentConfig,
  ) => Effect.Effect<AgentSession, AgentObjectError, Scope.Scope | R>;
  /**
   * The platform's live sockets. Omitted, an object asked for `live` fails at
   * construction instead of silently serving no socket.
   */
  readonly sockets?: AgentLiveSockets;
  /** The platform's reset for a failed Harness. Omitted, the failure is logged. */
  readonly abort?: (reason?: string) => void;
  /**
   * The instance's alarm handler. Omitted, the session's. A host whose alarm
   * runs in its own event context supplies an Effect that reads it then.
   */
  readonly alarm?: (config: AgentConfig) => Effect.Effect<void, AgentObjectError, R>;
}

/** The route an object serves `AgentApi` at. */
export interface AgentObjectApiOptions extends Omit<AgentApiOptions, "path"> {
  /** The route the agent's published Api is served at. Default: `/api/agent`. */
  readonly path?: HttpRouter.PathInput;
}

/**
 * Sockets this object accepted but the agent's live transport does not own,
 * e.g. a presence channel. Each hook sees every socket the runtime hands over;
 * a transport ignores the sockets it did not accept, so an app keyed by socket
 * identity ignores the agent's.
 */
export interface AgentObjectSocketHandlers {
  readonly message?: (
    socket: AgentLiveSocket,
    message: string | ArrayBuffer | Uint8Array,
  ) => void | Effect.Effect<void>;
  readonly close?: (
    socket: AgentLiveSocket,
    code: number,
    reason: string,
  ) => void | Effect.Effect<void>;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the platform hands a socket failure over unparsed; the app's handler reports or ignores it.
  readonly error?: (socket: AgentLiveSocket, error: unknown) => void | Effect.Effect<void>;
}

/**
 * An app's own route, as alchemy's object handler is: an `HttpEffect` that
 * produces an `HttpServerResponse`. The core provides `HttpServerRequest`
 * (from the platform's web request) and a request scope, answers
 * `HttpServerError`/`HttpBodyError` the way alchemy's bridge does, and keeps a
 * streamed body's scope alive with the body.
 */
export type AgentObjectFetch = (request: Request, session: AgentSession) => AgentHttpEffect;

/** What an app may add to an object. */
export interface AgentObjectOptions {
  /**
   * The app's HTTP surface. Omitted, every request answers 404.
   *
   * The `request` argument is the platform's web request; the same request is
   * also in context as `HttpServerRequest`, so a handler works as the Effect
   * HTTP code it usually is. Return `HttpServerResponse` values
   * (`jsonUnsafe`, `text`, `stream`) rather than a web `Response`.
   */
  fetch?: AgentObjectFetch;
  /**
   * Replaces the default end policy (on `failed`, reset or log when the host
   * cannot reset). It runs for a normal `closed` end as well, so an app can
   * distinguish the two with `end.kind`; a throw falls back to the default.
   */
  onHarnessClosed?: (end: SessionEnd, session: AgentSession) => void;
  /** Serve the agent's live reads over a WebSocket at this path. */
  live?: HibernatingAgentLiveOptions;
  /**
   * Sockets the app accepted for its own protocol, e.g. presence. The agent's
   * live transport ignores them, so both share the object's socket API.
   *
   * The core dispatches these hooks for every socket event, and only the core
   * does: a host that re-applied them would run each app hook twice.
   */
  socketHandlers?: AgentObjectSocketHandlers;
  /**
   * Built once, inside the object's scope, before the session opens. Compose
   * the graph yourself: `bridge.layer.pipe(Layer.provide(Handlers))`. A
   * toolkit bridge captures its services at build time, so building it in the
   * caller's scope would hand the Harness a bridge over services that scope
   * closes.
   */
  provide?: Layer.Layer<never>;
  /**
   * Serve the agent's published `AgentApi` at this path (default
   * `/api/agent`). The app's `fetch` still owns every other route.
   */
  api?: AgentObjectApiOptions;
}

/** The handlers a platform constructor forwards to. */
export interface AgentObjectCore<R = never> {
  readonly session: AgentSession;
  /** The conversation operations a Worker's Api server calls. */
  readonly remote: AgentRemote;
  readonly alarm: Effect.Effect<void, AgentObjectError, R>;
  /**
   * The object's HTTP entry as an Effect response, the way alchemy's Durable
   * Object handlers are: the platform converts it to a web `Response` once at
   * its edge, so a live upgrade keeps the `101` and its socket across the
   * boundary.
   */
  readonly fetch: (request: Request) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  readonly webSocketMessage: (
    socket: AgentLiveSocket,
    message: string | ArrayBuffer | Uint8Array,
  ) => Effect.Effect<void>;
  readonly webSocketClose: (
    socket: AgentLiveSocket,
    code: number,
    reason: string,
  ) => Effect.Effect<void>;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the platform hands a socket failure over unparsed; this transport only closes the socket and never reads the value.
  readonly webSocketError: (socket: AgentLiveSocket, error: unknown) => Effect.Effect<void>;
}

const liveUnavailable = () =>
  AgentLiveError.make({
    message:
      "The agent object cannot serve live reads. This host provides no WebSocket surface. Fix: omit `live`, or open the object on a host with sockets (`CloudflareAgentObject` or `RivetAgentObject`).",
    cause: new Error("No AgentLiveSockets for this host"),
  });

/** The served `AgentApi`: its route and its handler. */
interface AgentApiRoute {
  readonly path: HttpRouter.PathInput;
  readonly handler: (request: Request) => Promise<Response>;
}

/** A route with or without its trailing slash is one route. */
const routePath = (path: string): string =>
  path !== "/" && S.endsWith("/")(path) ? S.slice(0, -1)(path) : path;

/** Whether the request's pathname belongs to the served Api. */
const servesPath = (route: AgentApiRoute, pathname: string): boolean =>
  route.path === "*" || routePath(route.path) === routePath(pathname);

/**
 * Adapt an app's options to the core, with the platform's context projection.
 * Only the platform's route changes; the rest is copied as-is. The hooks are
 * adapted only when the app supplied them, so the platform's closure never
 * invents a handler. `socketHandlers` is forwarded unchanged: the core is their
 * only dispatcher (see {@link AgentObjectOptions.socketHandlers}).
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the app's options and the platform's projection are the whole input; a pipeable form would pick one arbitrarily.
export const coreOptionsOf = <FetchRoute, ClosedRoute>(
  options: {
    readonly fetch?: (request: Request, route: FetchRoute) => AgentHttpEffect;
    readonly onHarnessClosed?: (end: SessionEnd, route: ClosedRoute) => void;
    readonly live?: HibernatingAgentLiveOptions;
    readonly provide?: Layer.Layer<never>;
    readonly api?: AgentObjectApiOptions;
    readonly socketHandlers?: AgentObjectSocketHandlers;
  },
  adapt: {
    readonly fetch: (
      fetch: (request: Request, route: FetchRoute) => AgentHttpEffect,
      request: Request,
      session: AgentSession,
    ) => AgentHttpEffect;
    readonly closed: (
      closed: (end: SessionEnd, route: ClosedRoute) => void,
      end: SessionEnd,
      session: AgentSession,
    ) => void;
  },
): AgentObjectOptions => {
  const core: AgentObjectOptions = {};

  if (options.live !== undefined) core.live = options.live;

  if (options.socketHandlers !== undefined) core.socketHandlers = options.socketHandlers;

  if (options.provide !== undefined) core.provide = options.provide;

  if (options.api !== undefined) core.api = options.api;

  const fetch = options.fetch;

  if (fetch !== undefined) core.fetch = (request, session) => adapt.fetch(fetch, request, session);

  const closed = options.onHarnessClosed;

  if (closed !== undefined) {
    core.onHarnessClosed = (end, session) => adapt.closed(closed, end, session);
  }

  return core;
};

/** Build the Api's handler and hand its dispose to the object's scope. */
const serveApi = (
  agent: AgentSession["agent"],
  options: AgentObjectApiOptions,
): Effect.Effect<AgentApiRoute, never, Scope.Scope> =>
  Effect.gen(function* () {
    const path = options.path ?? "/api/agent";

    const served = agentApiHandler(agent, { ...options, path });

    yield* Effect.addFinalizer(() =>
      // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- the handler's dispose is a settled promise; a rejection is a defect with no caller to recover it, and the finalizer must stay infallible.
      Effect.promise(() => served.dispose()).pipe(Effect.ignoreCause),
    );

    return { path, handler: served.handler };
  });

/**
 * Run an app's own route with alchemy's object-handler contract: the failure
 * boundary, `HttpServerRequest` in context, and effect's request lifecycle, so
 * a streamed body keeps its scope. The core is neutral and host-agnostic, so it
 * runs the effect itself instead of leaving the request boundary to a platform
 * bridge.
 */
const appResponse = (
  handler: AgentObjectFetch,
  request: Request,
  session: AgentSession,
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
  Effect.gen(function* () {
    const answered = yield* Deferred.make<HttpServerResponse.HttpServerResponse>();

    // Under alchemy's bridge the request is already a service (with the
    // platform's raw body and peer address); only a bare call needs one built
    // from the web request.
    const requestService = yield* Effect.map(
      Effect.serviceOption(HttpServerRequest.HttpServerRequest),
      Option.getOrElse(() => HttpServerRequest.fromWeb(request)),
    );

    // `causeResponse` is the failure boundary alchemy's bridge applies: a
    // Respondable failure keeps its intended response, a client abort answers
    // 499, and everything else an empty 500. A 5xx whose cause is still
    // reportable is logged, never echoed to the network.
    const delivered = handler(request, session).pipe(
      Effect.catchCause((cause) =>
        HttpServerError.causeResponse(cause).pipe(
          Effect.flatMap(([response, reported]) =>
            response.status < 500 || reported.reasons.length === 0
              ? Effect.succeed(response)
              : Effect.logError("The app's HTTP handler failed", Cause.pretty(reported)).pipe(
                  Effect.as(response),
                ),
          ),
        ),
      ),
    );

    // `toHandled` installs the request scope the handler runs in and hands the
    // response over before closing it, so a streamed body keeps that scope
    // until the body exits.
    yield* HttpEffect.toHandled(delivered, (_request, response) =>
      Deferred.succeed(
        answered,
        HttpServerResponse.omitsBody(response, request.method === "HEAD")
          ? response
          : HttpEffect.scopeTransferToStream(response),
      ),
    ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, requestService));

    return yield* Deferred.await(answered);
  });

/**
 * The whole object ceremony, independent of the platform's constructor shape:
 * resolve the config, open the session, restore live sockets, route the
 * lifecycle handlers, and apply the failed-Harness policy. A Durable Object
 * class and a Rivet actor both return these handlers; only the scope and the
 * platform adapter differ.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the config, options, and platform runtime are the whole input; a pipeable form would pick one arbitrarily.
export const agentObject = <R = never>(
  config: AgentConfig,
  options: AgentObjectOptions,
  runtime: AgentObjectRuntime<R>,
): Effect.Effect<AgentObjectCore<R>, AgentObjectError, Scope.Scope | R> =>
  Effect.gen(function* () {
    const provided = options.provide;

    if (provided !== undefined) yield* Layer.build(provided);

    const session = yield* runtime.open(config);

    let live: Option.Option<HibernatingAgentLive> = Option.none();

    if (options.live !== undefined) {
      const sockets = runtime.sockets;

      if (sockets === undefined) return yield* liveUnavailable();

      const started = yield* hibernatingAgentLive(session.agent, sockets, options.live);
      live = Option.some(started);
    }

    const defaultEndPolicy = (end: SessionEnd): Effect.Effect<void> => {
      if (end.kind !== "failed") return Effect.void;

      if (runtime.abort !== undefined) {
        return Effect.sync(() => runtime.abort?.("Harness failed"));
      }

      return Effect.logError(
        "The agent Harness failed and this host cannot reset its instance. Fix: replace `onHarnessClosed` to restart it, or let the platform restart the instance.",
      );
    };

    yield* Effect.forkScoped(
      // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- `harness.closed` is a settled promise that never rejects; a rejection would be a Harness defect, not a caller-recoverable failure.
      Effect.promise(() => session.agent.harness.closed).pipe(
        Effect.flatMap((end) =>
          Effect.suspend(() => {
            const custom = options.onHarnessClosed;

            if (custom === undefined) return defaultEndPolicy(end);

            return Effect.sync(() => custom(end, session)).pipe(
              Effect.catchCause((cause) =>
                Effect.logError(
                  "The app's `onHarnessClosed` handler failed; applying the default end policy.",
                  cause,
                ).pipe(Effect.andThen(defaultEndPolicy(end))),
              ),
            );
          }),
        ),
        Effect.ignoreCause,
      ),
    );

    const current = Option.getOrUndefined(live);
    const alarm = runtime.alarm?.(config) ?? session.alarm;
    const api = options.api;
    const appSockets = options.socketHandlers;

    // Built once per session: the handler closes over this one open agent.
    const serveRequested =
      api === undefined ? Effect.succeedNone : serveApi(session.agent, api).pipe(Effect.asSome);

    const servedApi = yield* serveRequested;

    return {
      session,
      remote: agentRemoteOf(session.agent),
      alarm,
      fetch: (request) =>
        Effect.gen(function* () {
          const served = Option.getOrUndefined(live);
          const pathname = new URL(request.url).pathname;

          if (served !== undefined && pathname === served.path) {
            return yield* served.accept(request);
          }

          const route = Option.getOrUndefined(servedApi);

          if (route !== undefined && servesPath(route, pathname)) {
            // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- the Api handler is the platform boundary: a throw is a defect the platform reports, not a typed agent failure.
            const response = yield* Effect.promise(() => route.handler(request));

            return HttpServerResponse.fromWeb(response);
          }

          const handler = options.fetch;

          if (handler === undefined) {
            return HttpServerResponse.text("Not found", { status: 404 });
          }

          return yield* appResponse(handler, request, session);
        }),
      webSocketMessage: (socket, message) =>
        Effect.gen(function* () {
          yield* current === undefined ? Effect.void : current.message(socket, message);

          const hook = appSockets?.message;

          if (hook !== undefined) yield* settleHook(() => hook(socket, message));
        }),
      webSocketClose: (socket, code, reason) =>
        Effect.gen(function* () {
          yield* current === undefined ? Effect.void : current.close(socket, code, reason);

          const hook = appSockets?.close;

          if (hook !== undefined) yield* settleHook(() => hook(socket, code, reason));
        }),
      webSocketError: (socket, error) =>
        Effect.gen(function* () {
          yield* current === undefined ? Effect.void : current.error(socket, error);

          const hook = appSockets?.error;

          if (hook !== undefined) yield* settleHook(() => hook(socket, error));
        }),
    };
  });
