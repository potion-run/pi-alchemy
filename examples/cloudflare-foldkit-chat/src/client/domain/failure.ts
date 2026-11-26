import type { AgentFailure } from "@potion.run/pi-alchemy";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

/** The typed error of a settled result, if it failed. */
export const resultFailure = <A, E>(result: AsyncResult.AsyncResult<A, E>): E | undefined =>
  AsyncResult.isFailure(result)
    ? Option.getOrUndefined(Cause.findErrorOption(result.cause))
    : undefined;

const messageOf = (error: unknown): string | undefined =>
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  typeof error.message === "string"
    ? error.message
    : undefined;

/** Readable text for a rejected paging request or another imperative failure. */
export const errorText = (error: unknown): string => {
  const message = messageOf(error);

  if (message !== undefined) return message;

  return typeof error === "string"
    ? error
    : "An unexpected request failure occurred. Fix: reload the session and try again.";
};

/**
 * A write failure as text. A rejection already names its fix, a denial is the
 * middleware's refusal, and a lost reply can only be retried safely with the
 * same `commandId`.
 */
export const failureMessage = (failure: AgentFailure, commandId?: string): string => {
  switch (failure._tag) {
    case "Rejected":
      return failure.rejection.message;
    case "Denied":
      return (
        messageOf(failure.error) ??
        "The session refused the request. Fix: check the display name header and reload the session."
      );
    case "Unknown":
      return commandId === undefined
        ? "The server did not confirm the request. Fix: retry the same request."
        : `The server did not confirm the request. Fix: retry the same request with command id ${commandId}.`;
  }
};
