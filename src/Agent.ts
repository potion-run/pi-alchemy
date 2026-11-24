import { createModels, fauxProvider, type AssistantMessage } from "@earendil-works/pi-ai";
import type { HarnessOptions } from "@earendil-works/pi-durable";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { AgentConfig, AgentDefinitionRef, AgentHost } from "./AgentHost.ts";
import type { AgentError, AgentHostConflict, AgentStartError } from "./Errors.ts";
import { Models } from "./ModelLock.ts";
import {
  PiDurable,
  toAgentConfig,
  type AgentHandle,
  type PiDurableInput,
  type PiDurableOptions,
} from "./PiDurable.ts";

/**
 * A named, platform-free agent definition: what the agent is, not where it
 * runs. Hosts stay a `Layer.provide`, so the same definition works over
 * `MemoryHost`, a Durable Object, or an actor.
 */
export interface AgentDefinition<Name extends string = string> {
  readonly kind: "AgentDefinition";
  readonly agentName: Name;
  /** Unique per `Agent.define` call; hosts compare this, never the config object. */
  readonly definitionId: symbol;
  /** The normalized config, with `definition` set so hosts can compare identity. */
  readonly config: AgentConfig;
}

/**
 * Name an agent once, then hand the definition to `PiDurable` or
 * `Agent.layer`.
 *
 * ```typescript
 * const Assistant = Agent.define("Assistant", { models });
 *
 * const progress = Effect.gen(function* () {
 *   const agent = yield* PiDurable(Assistant);
 *   return yield* agent.entries();
 * }).pipe(Effect.provide(MemoryHost()));
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- `define(name, options)` names a new definition; there is no value to pipe into it.
export const define = <const Name extends string>(
  name: Name,
  options: PiDurableOptions,
): AgentDefinition<Name> => {
  const definitionId = Symbol(`@potion.run/pi-alchemy/Agent/${name}`);
  const definition: AgentDefinitionRef = { agentName: name, definitionId };

  return {
    kind: "AgentDefinition",
    agentName: name,
    definitionId,
    config: { ...toAgentConfig(options), definition },
  };
};

/**
 * A model catalog whose provider answers from a fixed script, one response
 * per model turn. The definition's `agent` change names the faux model, so a
 * new conversation starts on it without a `conversationCreated` hook.
 *
 * ```typescript
 * const Assistant = Agent.define("Assistant", {
 *   models: Agent.script([fauxAssistantMessage([fauxText("Hi.")])]),
 *   agent: { model: { provider: "faux", modelId: "faux-1" } },
 * });
 * ```
 */
export const script = (responses: ReadonlyArray<AssistantMessage>): HarnessOptions["models"] => {
  const faux = fauxProvider();
  faux.setResponses([...responses]);

  const models = createModels();
  models.setProvider(faux.provider);

  return models;
};

/**
 * Every problem a deploy can see in a definition before the agent runs.
 *
 * The check reads only the definition's models and settings, so it needs no
 * host: no storage is opened and no Harness is running. A model reference the
 * configured catalog does not ship fails here instead of at the conversation's
 * first run.
 *
 * ```typescript
 * const problems = yield * Agent.verify(Assistant);
 * ```
 */
export const verify = (definition: AgentDefinition): Effect.Effect<ReadonlyArray<AgentError>> =>
  Models.validate({
    models: definition.config.models,
    settings: definition.config.settings,
  }).pipe(
    Effect.match({
      onFailure: (error): ReadonlyArray<AgentError> => [error],
      onSuccess: (): ReadonlyArray<AgentError> => [],
    }),
  );

/** Whether `PiDurable` received a named definition instead of plain options. */
export const isAgentDefinition = <Name extends string = string>(
  input: PiDurableInput,
): input is AgentDefinition<Name> => "kind" in input && input.kind === "AgentDefinition";

/**
 * The acquired agent, available after `Agent.layer` builds. One per host, so
 * every consumer in the layer's context shares one conversation.
 */
export class AgentRuntime extends Context.Service<AgentRuntime, AgentHandle>()(
  "@potion.run/pi-alchemy/Agent/AgentRuntime",
) {}

/**
 * Acquire the definition once for the layer's lifetime and expose its handle.
 *
 * ```typescript
 * const AssistantLive = Agent.layer(Assistant).pipe(
 *   Layer.provide(CloudflareHost(ctx)),
 * );
 * ```
 */
export const layer = <Name extends string>(
  definition: AgentDefinition<Name>,
): Layer.Layer<AgentRuntime, AgentStartError | AgentHostConflict, AgentHost> =>
  // oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- the layer needs the definition it was called with, so this service cannot have a static, definition-free layer; `PiDurable` is the constructor.
  Layer.effect(AgentRuntime, PiDurable(definition));
