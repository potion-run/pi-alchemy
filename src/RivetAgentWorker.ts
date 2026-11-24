/* oxlint-disable anti-slop/no-shape-in-symbol-names -- `DurableObjectShape` is alchemy's public name, not ours; the local alias is `RivetActorHandlers`. */
import {
  DurableObject as RivetDurableObject,
  type DurableObjectProps,
  type DurableObjectShape as RivetActorHandlers,
  type InstanceServices,
} from "@alchemy.run/rivet/DurableObject";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";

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
 * ```typescript
 * export const AssistantObject = RivetAgentWorker(
 *   "Assistant",
 *   { main: import.meta.url, pool: Default },
 *   RivetAgentObject(Assistant, { api: {}, live: {} }),
 * );
 * ```
 *
 * The SQLite migration `RivetHost` needs is the one alchemy's actor runtime
 * installs on every `Rivet.DurableObject` (`db({ onMigrate: (database) =>
 * migrateStorage(database) })`, see `@alchemy.run/rivet`'s node runtime), so
 * declaring the actor here is enough; an app that hosts the record on a
 * hand-written RivetKit registry wires `db({ onMigrate: migrateStorage })`
 * itself.
 *
 * Unlike `CloudflareAgentWorker` there is no worker props/env to assemble:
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
