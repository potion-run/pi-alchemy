/* oxlint-disable effecttsgo/missing-pipeable-signature -- these are value helpers consumed directly by the Foldkit and AgentChat adapters; a data-last overload would add a second shape with no pipeable consumer. */
/* oxlint-disable effecttsgo/unstable-api-usage -- effect/rpc is the agent's published surface and effect is pinned exactly, so the shared failure adapter moves with it. */
/* oxlint-disable anti-slop/no-unknown-parameters -- the classifiers narrow a caught Cause whose error has no type until the Api's schemas inspect it. */
/* oxlint-disable anti-slop-effect/no-manual-tagged-type -- `AgentFailure` is domain's Foldkit message-result contract, and its `Denied` member is the Api's middleware error union, which no single Schema declared here owns. */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the three members mirror domain's `Failure`; they are the value a Foldkit Command or AgentChat atom returns, not an Effect error tag. */
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";
import {
  AgentApiError,
  AgentApiUnavailableReason,
  type AgentApiGroup,
  type AgentRpcs,
} from "./AgentApi.ts";

/** The middleware the adapted calls carry; `never` when they carry none. */
type MiddlewareOf<Rpcs extends Rpc.Any> =
  Rpcs extends Rpc.Rpc<string, any, any, any, infer Middleware, any> ? Middleware : never;

/** Every middleware refusal the Api's calls can answer with. */
export type MiddlewareErrors<Rpcs extends Rpc.Any = AgentRpcs> =
  MiddlewareOf<Rpcs> extends infer M
    ? M extends { readonly error: infer Error extends Schema.Top }
      ? Error["Type"]
      : never
    : never;

/**
 * A write or one-shot read failure:
 * `Rejected` is the host's typed answer, `Denied` is a middleware refusal, and
 * `Unknown` is a lost reply or a defect. Retrying an `Unknown` with the same
 * `commandId` is safe; `Rejected` and `Denied` are decided.
 */
export type AgentFailure<Rpcs extends Rpc.Any = AgentRpcs> =
  | Readonly<{ _tag: "Rejected"; rejection: AgentApiError }>
  | Readonly<{ _tag: "Denied"; error: MiddlewareErrors<Rpcs> }>
  | Readonly<{ _tag: "Unknown" }>;

/** What a live read can fail with, before an adapter maps it to a message or atom failure. */
export type AgentReadFailure<Rpcs extends Rpc.Any = AgentRpcs> =
  | AgentApiError
  | RpcClientError.RpcClientError
  | MiddlewareErrors<Rpcs>;

/**
 * How a failed stream or effect ended: a defect, a typed failure, or only
 * interruption. Every adapter's cause guard starts here, so one classification
 * decides what a defect, a failure, and a cancellation are.
 */
export type CauseKind<E> =
  | { readonly kind: "defect" }
  | { readonly kind: "failure"; readonly error: E }
  | { readonly kind: "interruption" };

export const classifyCause = <E>(cause: Cause.Cause<E>): CauseKind<E> => {
  if (Cause.hasDies(cause)) return { kind: "defect" };

  const error = cause.pipe(Cause.findErrorOption, Option.getOrUndefined);

  return error === undefined ? { kind: "interruption" } : { kind: "failure", error };
};

/** The middleware errors declared by the group's calls, optionally limited to a set of tags. */
export const denialsOf = (
  group: AgentApiGroup,
  tags?: ReadonlySet<string>,
): ReadonlyArray<Schema.Top> => {
  const requests = Arr.filter(
    Arr.fromIterable(group.requests.values()),
    (rpc) => tags === undefined || tags.has(rpc._tag),
  );

  const denials = Arr.flatMap(requests, (rpc) =>
    Arr.map(
      Arr.fromIterable(
        // SAFETY: every value in a group's `requests` is a constructed RPC with its middleware set; the map's read type erases that.
        (rpc as Rpc.AnyWithProps).middlewares,
      ),
      (middleware) => middleware.error,
    ),
  );

  return Arr.dedupe(denials);
};

export const failureSchemaOf = <Rpcs extends Rpc.Any>(
  denials: ReadonlyArray<Schema.Top>,
): Schema.Schema<AgentFailure<Rpcs>> =>
  // SAFETY: the Denied member is the union of the middleware error schemas the group's calls declare, so its type is `MiddlewareErrors<Rpcs>`; the other members match `AgentFailure` member for member.
  Schema.Union([
    Schema.TaggedStruct("Rejected", { rejection: AgentApiError }),
    Schema.TaggedStruct("Denied", {
      error: denials.length === 0 ? Schema.Never : Schema.Union(denials),
    }),
    Schema.TaggedStruct("Unknown", {}),
  ]) as Schema.Schema<AgentFailure<Rpcs>>;

export const classifyAgentFailure = <Rpcs extends Rpc.Any>(
  denials: ReadonlyArray<Schema.Top>,
  cause: Cause.Cause<unknown>,
): AgentFailure<Rpcs> => {
  if (Cause.hasDies(cause)) return { _tag: "Unknown" };

  const error = cause.pipe(Cause.findErrorOption, Option.getOrUndefined);

  if (Schema.is(AgentApiError)(error)) {
    // An adapter-made unavailable failure is a lost reply, not the host's
    // decision; retrying it with the same command id is the documented move.
    return error.reason === AgentApiUnavailableReason
      ? { _tag: "Unknown" }
      : { _tag: "Rejected", rejection: error };
  }

  if (Arr.some(denials, (denial) => Schema.is(denial)(error))) {
    // SAFETY: the failing error matched one of the group's middleware error schemas, whose type is `MiddlewareErrors<Rpcs>`.
    return { _tag: "Denied", error: error as MiddlewareErrors<Rpcs> };
  }

  return { _tag: "Unknown" };
};

export const readFailureOf = <Rpcs extends Rpc.Any>(
  denials: ReadonlyArray<Schema.Top>,
  error: unknown,
): AgentReadFailure<Rpcs> => {
  if (Schema.is(AgentApiError)(error)) return error;

  if (Arr.some(denials, (denial) => Schema.is(denial)(error))) {
    // SAFETY: the error matched one of the group's middleware error schemas.
    return error as MiddlewareErrors<Rpcs>;
  }

  // SAFETY: a read of an adapted call fails with the Api's own error, a middleware error, or the RPC client's transport error.
  return error as RpcClientError.RpcClientError;
};
