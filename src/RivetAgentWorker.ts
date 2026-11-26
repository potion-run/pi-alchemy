/* oxlint-disable anti-slop/no-shape-in-symbol-names -- `DurableObjectShape` is alchemy's public name, not ours; the local alias is `RivetActorHandlers`. */
import {
  DurableObject as RivetDurableObject,
  type DurableObjectNamespace,
  type DurableObjectProps,
  type DurableObjectShape as RivetActorHandlers,
  type DurableObjectStub,
  type InstanceServices,
} from "@alchemy.run/rivet/DurableObject";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import {
  AgentApi,
  agentRemoteOfRpc,
  agentRootConversation,
  type AgentConversationNamespace,
  type AgentConversationStub,
  type AgentRemoteRpc,
  type FetcherLike,
} from "./AgentApi.ts";
import { AgentPlatformError } from "./Errors.ts";
import { messageOf } from "./Message.ts";

/**
 * The actor declaration `RivetAgentObject` returns: the class phase's Effect,
 * whose inner Effect is the actor record an activation builds.
 */
export type RivetAgentActor<Methods extends Record<string, unknown> = {}> = Effect.Effect<
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- alchemy's `DurableObject` class form requires `Record<string, unknown>` for the actor's RPC methods.
  Effect.Effect<Methods & RivetActorHandlers & Record<string, unknown>, never, InstanceServices>
>;

/**
 * What `RivetAgentWorker` accepts: what `Rivet.DurableObject()` needs, minus
 * the actor it is given. Everything Cloudflare's Worker has and Rivet has no
 * concept of — `className`, the namespace `binding`, `secrets`, the
 * compatibility date and flags, the SQLite class migration — is absent, not
 * silently ignored.
 */
export interface RivetAgentWorkerOptions<PoolR = never> {
  /** The module that exports the actor declaration, usually `import.meta.url`. */
  readonly main: string;
  /**
   * The export of `main` that holds the actor declaration.
   * @default "default"
   */
  readonly handler?: string;
  /**
   * The pool whose nodes run the actor, e.g. `RivetDocker.SwarmPool("Default")`.
   * Every actor given the same pool shares its nodes.
   */
  readonly pool: Layer.Layer<PoolHost, never, PoolR>;
}

const propsOf = <PoolR>(options: RivetAgentWorkerOptions<PoolR>): DurableObjectProps =>
  options.handler === undefined
    ? { main: options.main }
    : { main: options.main, handler: options.handler };

/**
 * Deploy one pi-durable agent as a Rivet Durable Object through alchemy.
 *
 * `Rivet.DurableObject()` declares the actor class and, given a pool, hosts it
 * on the pool's nodes; the pool is provided to the class phase here, so the
 * app writes one call and never builds the declaration itself:
 *
 * The SQLite migration `RivetHost` needs is the one alchemy's actor runtime
 * installs on every `Rivet.DurableObject` (`db({ onMigrate: (database) =>
 * migrateStorage(database) })`, see `@alchemy.run/rivet`'s node runtime), so
 * declaring the actor here is enough; an app that hosts the record on a
 * hand-written RivetKit registry wires `db({ onMigrate: migrateStorage })`
 * itself.
 *
 * Unlike `CloudflareAgent`, this declaration is the whole deployment:
 * Rivet's pool comes from the provider's `SwarmPool`/`EcsPool` Layer, and the
 * actor is reached through the control plane rather than a namespace binding.
 *
 * @requires @alchemy.run/rivet
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the id, options, and actor are the whole declaration, as `Rivet.DurableObject()(id, props, actor)`; a pipeable form would invent a self for a class factory.
export const RivetAgentWorker = <Methods extends Record<string, unknown> = {}, PoolR = never>(
  id: string,
  options: RivetAgentWorkerOptions<PoolR>,
  actor: RivetAgentActor<Methods>,
) => RivetDurableObject()(id, propsOf(options), actor.pipe(Effect.provide(options.pool)));

/** The routes the actor serves; the pool and class are carried by the Layer. */
export interface RivetAgentPlatformOptions {
  /** The route the actor serves `AgentApi` at. Default: `/api/agent`. */
  readonly path?: string;
  /** The route the actor serves live reads at, when it serves them. */
  readonly livePath?: string;
}

/** The actor's `fetch` as the typed client's `FetcherLike`. */
const rivetFetcher = (
  stub: DurableObjectStub<{}>,
  // oxlint-disable-next-line anti-slop-effect/no-service-parameters -- the adapter captures the platform's whole init context to run gateway calls, like alchemy's `captureContext`; it is not one service the helper can yield.
  runtime: Context.Context<RuntimeContext>,
): FetcherLike => ({
  fetch: (request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request);

      const response = yield* stub
        .fetch(HttpServerRequest.fromWeb(web))
        .pipe(Effect.provideContext(runtime));

      return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
    }).pipe(Effect.orDie),
});

/** The neutral stub a Worker forwards to, over the actor's gateway. */
const rivetConversationStub = (
  stub: DurableObjectStub<{}>,
  options: RivetAgentPlatformOptions,
  // oxlint-disable-next-line anti-slop-effect/no-service-parameters -- the adapter captures the platform's whole init context to run gateway calls, like alchemy's `captureContext`; it is not one service the helper can yield.
  runtime: Context.Context<RuntimeContext>,
): AgentConversationStub => {
  const path = options.path ?? "/api/agent";
  const livePath = options.livePath ?? "/api/agent/live";
  const fetcher = rivetFetcher(stub, runtime);
  const client = AgentApi.clientFetcher(fetcher, { path });

  const conversation: AgentConversationStub = {
    path,
    // SAFETY: the Rivet gateway exposes the flat RPC methods of the actor record; the neutral stub type is structural.
    remote: agentRemoteOfRpc(stub as unknown as AgentRemoteRpc),
    fetch: (request) =>
      stub.fetch(request).pipe(
        Effect.provideContext(runtime),
        Effect.mapError((cause) =>
          AgentPlatformError.make({
            message: `The Rivet actor for this conversation could not answer. Cause: ${messageOf(cause)}. Fix: retry the request; if it repeats, check the actor gateway and control plane.`,
            cause,
          }),
        ),
      ),
    fetcher,
    client,
    root: agentRootConversation(client),
  };

  return { ...conversation, livePath };
};

/**
 * The Rivet platform: build the actor class's live Layer, then expose the
 * conversation namespace the Worker forwards to.
 *
 * The app declares a `Rivet.DurableObject` tag and its `.make` Layer, exactly
 * as alchemy's "declared and implemented separately" form does:
 *
 * The Layer is the `handler` the pool loads on its nodes; this platform builds
 * it in the Worker's init scope (so a caller deploys the class) and yields the
 * tag's gateway namespace. `CloudflareAgentPlatform` returns the same neutral
 * namespace, so the Worker handler does not change.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the class tag and its live Layer are the whole platform, as `Rivet.DurableObject` declares one.
export const RivetAgentPlatform = <A, LiveR>(
  host: Effect.Effect<DurableObjectNamespace<{}>, never, LiveR>,
  // oxlint-disable-next-line anti-slop-effect/no-service-parameters -- the Layer is the actor implementation the platform builds and the pool loads; it is the platform's value, not a service to yield inline.
  live: Layer.Layer<A, never, LiveR>,
  options: RivetAgentPlatformOptions = {},
): Effect.Effect<AgentConversationNamespace, never, LiveR | Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    // The build scope is never closed in a Worker; the Layer stays available
    // for the class the pool loads and the caller reaches through the gateway.
    yield* Layer.buildWithScope(live, scope);

    const namespace = yield* host;

    const runtime = yield* Effect.serviceOption(RuntimeContext);

    if (Option.isNone(runtime)) {
      return yield* Effect.die(
        new Error(
          "RivetAgentPlatform ran outside an alchemy runtime. It needs the init's RuntimeContext to reach the pool's gateway. Fix: yield the platform inside a Cloudflare.Worker or another alchemy runtime init.",
        ),
      );
    }

    const context = Context.make(RuntimeContext, runtime.value);

    return {
      getByName: (name) => rivetConversationStub(namespace.getByName(name), options, context),
    };
  });
