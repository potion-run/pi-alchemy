import type { AgentFailure } from "@potion.run/pi-alchemy";

const messageOf = (error: unknown): string | undefined =>
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  typeof error.message === "string"
    ? error.message
    : undefined;

/** Readable text for a rejected request or another imperative failure. */
export const errorText = (error: unknown): string => {
  const message = messageOf(error);

  if (message !== undefined) return message;

  return typeof error === "string"
    ? error
    : "An unexpected request failure occurred. Fix: reload the session and try again.";
};

/**
 * A write failure as text. A rejection already names its fix, and a lost reply
 * can only be retried safely with the same `commandId`.
 */
export const failureMessage = (failure: AgentFailure, commandId?: string): string => {
  switch (failure._tag) {
    case "Rejected":
      return failure.rejection.message;
    case "Denied":
      return (
        messageOf(failure.error) ??
        "The session refused the request. Fix: reload the session and try again."
      );
    case "Unknown":
      return commandId === undefined
        ? "The server did not confirm the request. Fix: retry the same request."
        : `The server did not confirm the request. Fix: retry the same request with command id ${commandId}.`;
  }
};
