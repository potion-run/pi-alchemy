import * as Schema from "effect/Schema";

/**
 * The platform could not open a Harness for this agent.
 *
 * Common causes: the storage backend rejected the open (a Durable Object does
 * not exist yet, a SQLite file is not writable), or the model configuration
 * is missing. The agent cannot answer until a new Harness opens.
 */
export class AgentStartError extends Schema.TaggedError<
  AgentStartError,
  { readonly brand: unique symbol }
>()("AgentStartError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** A call into an open Harness failed, for example a busy conversation or a failed storage commit. */
export class AgentRequestError extends Schema.TaggedError<
  AgentRequestError,
  { readonly brand: unique symbol }
>()("AgentRequestError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** Every failure this package can produce. */
export type AgentError = AgentStartError | AgentRequestError;
