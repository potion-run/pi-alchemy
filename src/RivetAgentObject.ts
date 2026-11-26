/* oxlint-disable anti-slop/no-shape-in-symbol-names -- `DurableObjectShape` is alchemy's public name, not ours; the local alias is `RivetActorHandlers`. */
import type {
  DurableObjectShape as RivetActorHandlers,
  InstanceServices,
} from "@alchemy.run/rivet/DurableObject";
import { DurableObjectState } from "@alchemy.run/rivet/DurableObjectState";
import { upgrade, type WebSocket } from "@alchemy.run/rivet/WebSocket";
import type { SessionEnd } from "@earendil-works/pi-durable";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as Layer from "effect/Layer";
import type { AgentDefinition } from "./Agent.ts";
import type { AgentConfig, AgentDefinitionRef } from "./AgentHost.ts";
import type { AgentLiveSockets, HibernatingAgentLiveOptions } from "./AgentLive.ts";
import {
  agentObject,
  type AgentObjectApiOptions,
  type AgentObjectCore,
  type AgentObjectOptions,
  type AgentObjectRuntime,
  type AgentObjectSocketHandlers,
} from "./AgentObject.ts";
import type { AgentSession } from "./AgentSession.ts";
import type { AgentModelError } from "./Errors.ts";
import { RivetAgentSession, RivetAlarm } from "./Rivet.ts";

/** The session an app's fetch handler and actor methods receive. */
export interface RivetAgentObjectRoute {
  readonly session: AgentSession;
}

/** An app's request handler over the actor's `fetch`. */
export type RivetAgentObjectFetch = (
  request: Request,
  route: RivetAgentObjectRoute,
) => Response | Promise<Response>;

/** What a replaced Harness-failure handler receives. */
export interface RivetAgentObjectHarnessClosed {
  readonly session: AgentSession;
}

/** Runs when the Harness ends `failed`. */
export type RivetAgentObjectHarnessClosedHandler = (
  end: SessionEnd,
  context: RivetAgentObjectHarnessClosed,
) => void;

/** What `RivetAgentObject` accepts. */
export interface RivetAgentObjectOptions<Methods extends Record<string, unknown>> {
  /**
   * Replace the definition's config, resolved in the actor's context (so
   * alchemy bindings are reachable). The definition identity is always kept.
   */
  readonly config?: AgentConfig | Effect.Effect<AgentConfig, AgentModelError, RuntimeContext>;
  /** The app's HTTP surface. Omitted, every request answers 404. */
  readonly fetch?: RivetAgentObjectFetch;
  /**
   * Replace the default failed-Harness handler. Rivet has no instance reset,
   * so an app that recovers owns restarting the actor.
   */
  readonly onHarnessClosed?: RivetAgentObjectHarnessClosedHandler;
  /** Serve the agent's live reads over a WebSocket at this path. */
  readonly live?: HibernatingAgentLiveOptions;
  /**
   * Sockets the app accepted for its own protocol, e.g. presence. The agent's
   * live transport ignores them, so both share the actor's socket API.
   */
  readonly socketHandlers?: AgentObjectSocketHandlers;
  /**
   * Built once, inside the actor's scope, before the session opens. Compose
   * the graph yourself: `bridge.layer.pipe(Layer.provide(Handlers))`.
   */
  readonly provide?: Layer.Layer<never>;
  /**
   * Serve the agent's published `AgentApi` at this path (default
   * `/api/agent`), so the app's `fetch` owns only its own routes.
   */
  readonly api?: AgentObjectApiOptions;
  /** Extra actor methods (RPC), spread beside the lifecycle handlers. */
  readonly methods?: (session: AgentSession) => Methods;
}

/** The failure a Rivet actor hands its `webSocketError` handler, unparsed. */
type RivetSocketFailure = Parameters<NonNullable<RivetActorHandlers["webSocketError"]>>[1];

const definitionRef = (definition: AgentDefinition): AgentDefinitionRef => ({
  agentName: definition.agentName,
  definitionId: definition.definitionId,
});

const resolvedConfig = (definition: AgentDefinition, config: AgentConfig): AgentConfig => ({
  ...config,
  definition: definitionRef(definition),
});

/**
 * The Rivet actor's WebSocket surface: accept the current upgrade through the
 * control plane's gateway, list this activation's sockets, and keep the actor
 * awake while a socket is open. Rivet has no auto-response pair, so the RPC
 * server answers pings.
 */
export const rivetAgentSockets = (state: DurableObjectState["Service"]): AgentLiveSockets => ({
  accept: (tags) =>
    Effect.gen(function* () {
      const [response, socket] = yield* upgrade({ tags });
      const context = yield* Effect.context<never>();

      return [HttpServerResponse.toWeb(response, { context }), socket] as const;
    }),
  all: (tag) => state.getWebSockets(tag),
  waitUntil: (effect) => state.waitUntil(effect),
});

const coreOptions = <Methods extends Record<string, unknown>>(
  options: RivetAgentObjectOptions<Methods>,
): AgentObjectOptions => {
  const core: AgentObjectOptions = {};

  if (options.live !== undefined) core.live = options.live;

  if (options.socketHandlers !== undefined) core.socketHandlers = options.socketHandlers;

  if (options.provide !== undefined) core.provide = options.provide;

  if (options.api !== undefined) core.api = options.api;

  const fetch = options.fetch;

  if (fetch !== undefined) core.fetch = (request, session) => fetch(request, { session });

  const closed = options.onHarnessClosed;

  if (closed !== undefined) core.onHarnessClosed = (end, session) => closed(end, { session });

  return core;
};

/**
 * The whole Rivet actor ceremony in one Effect, shaped for
 * `Rivet.DurableObject(id, props, RivetAgentObject(Assistant))`: resolve the
 * config, open the session and its live sockets once per activation, and
 * return the actor record (`fetch`, `alarm`, the WebSocket handlers, and the
 * app's methods).
 *
 * The behavior is the shared {@link agentObject}; this adapter only changes the
 * constructor shape. Its Cloudflare peer is `CloudflareAgentObject`.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the definition and options are the resource this factory closes over; a pipeable form would invent a self.
export const RivetAgentObject = <Methods extends Record<string, unknown> = {}>(
  definition: AgentDefinition,
  options: RivetAgentObjectOptions<Methods> = {},
): Effect.Effect<
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- alchemy's `DurableObject` class form requires `Record<string, unknown>` for the actor's RPC methods.
  Effect.Effect<Methods & RivetActorHandlers & Record<string, unknown>, never, InstanceServices>
> =>
  Effect.succeed(
    Effect.gen(function* () {
      const state = yield* DurableObjectState;

      const chosen = options.config ?? definition.config;
      const config = Effect.isEffect(chosen) ? chosen : Effect.succeed(chosen);
      const resolved = Effect.map(config, (value) => resolvedConfig(definition, value));

      const runtime: AgentObjectRuntime<DurableObjectState> = {
        sockets: rivetAgentSockets(state),
        open: (value) => RivetAgentSession(value),
        // The alarm runs in its own event context; read it then.
        alarm: (value) => RivetAlarm(value),
        // Rivet has no instance reset. The default failure is logged; an app
        // that recovers supplies `onHarnessClosed` and restarts the actor.
      };

      const core: AgentObjectCore<DurableObjectState> = yield* Effect.flatMap(resolved, (value) =>
        agentObject(value, coreOptions(options), runtime),
      ).pipe(Effect.orDie);

      const handlers: RivetActorHandlers = {
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          // A request whose body cannot be bridged is a defect, which the actor
          // runtime answers with a 500; it is not an agent failure.
          const web = yield* Effect.orDie(HttpServerRequest.toWeb(request));

          return yield* Effect.map(core.fetch(web), HttpServerResponse.fromWeb);
        }),
        alarm: () => Effect.orDie(core.alarm),
        webSocketMessage: (socket: WebSocket, message: string | Uint8Array) =>
          core.webSocketMessage(socket, message),
        webSocketClose: (socket: WebSocket, code: number, reason: string) =>
          core.webSocketClose(socket, code, reason),
        webSocketError: (socket: WebSocket, error: RivetSocketFailure) =>
          core.webSocketError(socket, error),
      };

      const methods = options.methods?.(core.session);
      const actor = methods === undefined ? handlers : { ...methods, ...handlers };

      // SAFETY: `methods` is exactly `Methods` when the caller supplied it; when
      // omitted, `Methods` is its default `{}` and the handlers alone are the
      // whole actor record.
      // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- alchemy's `DurableObject` class form requires `Record<string, unknown>` for the actor's RPC methods.
      return actor as Methods & RivetActorHandlers & Record<string, unknown>;
    }),
  );
