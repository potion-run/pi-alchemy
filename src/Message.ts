import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as S from "effect/String";

/** The longest `cause` chain walked before the fallback formatter takes over. */
const MAX_DEPTH = 5;

const nonBlank = (message: string): Option.Option<string> =>
  S.isNonEmpty(S.trim(message)) ? Option.some(message) : Option.none();

/** A thrown value's own message: `Error.message`, or a string as it is. */
const ownMessage = (cause: unknown): Option.Option<string> => {
  if (Predicate.isString(cause)) return nonBlank(cause);

  if (Predicate.isError(cause)) return nonBlank(cause.message);

  return Option.none();
};

/** The first nested `reason.message` / `message` a thrown value carries. */
const nestedMessage = (cause: unknown): Option.Option<string> => {
  if (!Predicate.isObject(cause)) return Option.none();

  const reason = "reason" in cause ? cause.reason : undefined;

  if (Predicate.isObject(reason) && "message" in reason) {
    const message = ownMessage(reason.message);

    if (Option.isSome(message)) return message;
  }

  return "message" in cause ? ownMessage(cause.message) : Option.none();
};

/**
 * The message a thrown value or a failed Effect cause carries, for an error
 * message or a tool result. It reads the value's own `message`, then the same
 * field on a nested `reason` (the shape a tagged failure wraps a cause in),
 * and finally pretty-prints the cause, so a value with no message never
 * reaches the caller as `[object Object]`.
 */
export const messageOf = (cause: unknown): string => {
  let at: unknown = cause;

  for (let depth = 0; at !== undefined && depth < MAX_DEPTH; depth++) {
    const own = ownMessage(at);
    const message = Option.isSome(own) ? own : nestedMessage(at);

    if (Option.isSome(message)) return message.value;

    if (!Predicate.isObject(at)) break;

    const reason = "reason" in at ? at.reason : undefined;
    const reasonCause = Predicate.isObject(reason) && "cause" in reason ? reason.cause : undefined;

    at = reasonCause ?? ("cause" in at ? at.cause : undefined);
  }

  return Cause.pretty(Cause.fail(cause));
};
