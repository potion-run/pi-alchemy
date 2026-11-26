// upstream: @alchemy.run/domain packages/domain/src/Middleware.ts — see docs/upstream.md; `pnpm check:upstream` tracks the pinned fingerprint.
/* oxlint-disable effecttsgo/unstable-api-usage -- effect/rpc middleware is this module's contract: an agent Api declares its guards the way a domain Api does. effect is pinned exactly, so the adapter moves with it. */
import * as Arr from "effect/Array";
/**
 * RPC middleware, applied to a whole agent API or to one of the RPC groups it
 * serves.
 *
 * Adapted from `@alchemy.run/domain`'s `src/Middleware.ts`
 * (https://github.com/alchemy-run/alchemy, Apache-2.0) so an app authenticates
 * an agent the way it authenticates a domain: an `RpcMiddleware.Service` that
 * refuses with a typed error and provides the request's services, declared in
 * one list.
 */
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcMiddleware from "effect/rpc/RpcMiddleware";

/**
 * The middleware an API declares, applied in order: the first entry runs first
 * (e.g. `[Session, MfaChallenge]` authenticates, then challenges).
 */
export type List = ReadonlyArray<RpcMiddleware.AnyService>;

/** The services a list of middleware provides to what it guards. */
export type Provides<Ms extends List> = Ms[number] extends infer M
  ? M extends RpcMiddleware.AnyService
    ? RpcMiddleware.Provides<M["Identifier"]>
    : never
  : never;

/** The errors a list of middleware can fail a request with. */
export type Errors<Ms extends List> = Ms[number] extends infer M
  ? M extends RpcMiddleware.AnyService
    ? RpcMiddleware.Error<M["Identifier"]>
    : never
  : never;

/** The client-side services a list of middleware requires to attach a call. */
export type Clients<Ms extends List> = Ms[number] extends infer M
  ? M extends RpcMiddleware.AnyService
    ? M extends { readonly requiredForClient: true }
      ? RpcMiddleware.ForClient<M["Identifier"]>
      : never
    : never
  : never;

/** An RPC with a list of middleware applied, in order. */
export type Apply<R extends Rpc.Any, Ms extends List> = Ms extends readonly [
  infer Head extends RpcMiddleware.AnyService,
  ...infer Tail extends List,
]
  ? Apply<Rpc.AddMiddleware<R, Head>, Tail>
  : R;

/** Apply a list of middleware to one RPC, in order. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the RPC and its middleware list are the whole input, as alchemy's own `Middleware.apply` has it; a pipeable form would make the RPC the `this`.
export const applyToRpc = (rpc: Rpc.Any, middleware: List): Rpc.Any =>
  Arr.reduce(
    middleware,
    rpc,
    // SAFETY: `Rpc.Any` is the erased form of every RPC; `middleware` is defined on each and returns the same tag, payload, and success schema with the service added.
    (current, service) => (current as Rpc.Rpc<string>).middleware(service),
  );

/** Apply a list of middleware to every RPC in a union. @internal */
export type ApplyAll<Rpcs extends Rpc.Any, Ms extends List> = Rpcs extends Rpc.Any
  ? Apply<Rpcs, Ms>
  : never;
