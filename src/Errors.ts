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

/**
 * The host already opened a Harness for one agent definition and was asked to
 * serve a different one.
 *
 * A Harness's registry and settings are Harness-wide, so a second definition
 * cannot share the first one without silently dropping its own configuration.
 * The caller needs a second host, a second object, or a second actor.
 */
export class AgentHostConflict extends Schema.TaggedError<
  AgentHostConflict,
  { readonly brand: unique symbol }
>()("AgentHostConflict", {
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

/**
 * The conversation's sandbox could not be found, booted, or was misconfigured.
 *
 * The environment is built on a sandbox the platform provides, so this failure
 * means the conversation has no working `ExecutionEnv` until the platform
 * answers; every file and shell call fails with it.
 */
export class SandboxEnvError extends Schema.TaggedError<
  SandboxEnvError,
  { readonly brand: unique symbol }
>()("SandboxEnvError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * A provider cannot express the requested sandbox base.
 *
 * The provider module rejects it at construction instead of lowering it to
 * something different: a workspace image with no base, two bases, or build
 * steps a platform cannot append. The message names the provider and the fix.
 */
export class SandboxCapabilityError extends Schema.TaggedError<
  SandboxCapabilityError,
  { readonly brand: unique symbol }
>()("SandboxCapabilityError", {
  provider: Schema.String,
  message: Schema.String,
}) {}

/**
 * pi-ai has no provider with this name, or its provider cannot consume an API
 * key.
 *
 * The models are never built partially: a misconfigured provider set is a
 * failure, not a quiet drop of the secret the caller supplied.
 */
export class AgentModelError extends Schema.TaggedError<
  AgentModelError,
  { readonly brand: unique symbol }
>()("AgentModelError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * An Effect AI toolkit cannot become pi-durable tools as given: a tool name
 * repeats, collides with the registry, or a tool ran before the bridge's layer
 * built its handlers.
 *
 * The bridge refuses a definition error instead of shadowing a tool, and
 * refuses a call whose handlers were never provided instead of answering with
 * an empty result.
 */
export class AgentToolkitError extends Schema.TaggedError<
  AgentToolkitError,
  { readonly brand: unique symbol }
>()("AgentToolkitError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * A deploy could not be assembled: an agent's name cannot be a Durable Object
 * class, or a declaration cannot describe the class it was given. Nothing was
 * applied.
 *
 * A model reference the lock rejects is `AgentModelError`, the failure
 * `Models.validate` already returns; this tag is for a declaration's own inputs.
 */
export class AgentDeclarationError extends Schema.TaggedError<
  AgentDeclarationError,
  { readonly brand: unique symbol }
>()("AgentDeclarationError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * A published surface cannot be built from the requested shape.
 *
 * `AgentApi.subset` rejects an unknown tag at construction, like the toolkit
 * bridge rejects an unexposable RPC: silently dropping the name would publish
 * less than the caller asked for.
 */
/**
 * A platform object or gateway could not answer a conversation request.
 *
 * The failure is the transport's, not the agent's: a Durable Object, actor, or
 * gateway rejected or lost the call. Retry after the platform recovers; the
 * conversation state is still in the object's storage.
 */
export class AgentPlatformError extends Schema.TaggedError<
  AgentPlatformError,
  { readonly brand: unique symbol }
>()("AgentPlatformError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export class AgentApiConfigError extends Schema.TaggedError<
  AgentApiConfigError,
  { readonly brand: unique symbol }
>()("AgentApiConfigError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * The requested live-read surface cannot be served: this host has no
 * WebSocket capability, so accepting `live` would silently publish no socket.
 *
 * Cloudflare Durable Objects and Rivet actors both provide one; a host that
 * does not must omit `live` or reject at construction.
 */
export class AgentLiveError extends Schema.TaggedError<
  AgentLiveError,
  { readonly brand: unique symbol }
>()("AgentLiveError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** Every failure this package can produce. */
export type AgentError =
  | AgentStartError
  | AgentHostConflict
  | AgentRequestError
  | AgentApiConfigError
  | AgentLiveError
  | AgentPlatformError
  | SandboxEnvError
  | AgentModelError
  | AgentToolkitError
  | AgentDeclarationError;
