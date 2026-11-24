import { createModels, fauxProvider, type AssistantMessage } from "@earendil-works/pi-ai";
import type { HarnessOptions } from "@earendil-works/pi-durable";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { AgentConfig, AgentDefinitionRef, AgentHost } from "./AgentHost.ts";
import {
  AgentModelError,
  type AgentError,
  type AgentHostConflict,
  type AgentStartError,
} from "./Errors.ts";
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

/** What a scripted model catalog can tell a test after a turn. */
export interface AgentScriptInspection {
  /** Scripted responses not yet consumed. */
  pending: () => number;
  /** Provider calls made so far. */
  calls: () => number;
  /** Fails with `AgentModelError` when a scripted response is still unconsumed. */
  assertExhausted: Effect.Effect<void, AgentModelError>;
}

/** A scripted model catalog, plus the handles a test needs to prove the script ran. */
export type AgentScript = HarnessOptions["models"] & AgentScriptInspection;

/**
 * A model catalog whose provider answers from a fixed script, one response
 * per model turn. The definition's `agent` change names the faux model, so a
 * new conversation starts on it without a `conversationCreated` hook.
 *
 * The returned catalog is also inspectable: `pending()` and `calls()` catch a
 * script that the agent never reached, and `assertExhausted` fails when a
 * scripted response is left over. A script that outlives the turn is a bug,
 * because it hides a turn the test expected.
 *
 * ```typescript
 * const models = Agent.script([
 *   fauxAssistantMessage([fauxText("Hi.")]),
 *   fauxAssistantMessage([fauxText("Again.")]),
 * ]);
 *
 * const Assistant = Agent.define("Assistant", {
 *   models,
 *   agent: { model: { provider: "faux", modelId: "faux-1" } },
 * });
 *
 * // In a test, after one turn:
 * yield * models.assertExhausted;
 * ```
 */
export const script = (responses: ReadonlyArray<AssistantMessage>): AgentScript => {
  const faux = fauxProvider();
  faux.setResponses([...responses]);

  const models = createModels();
  models.setProvider(faux.provider);

  return Object.assign(models, {
    pending: () => faux.getPendingResponseCount(),
    calls: () => faux.state.callCount,
    assertExhausted: Effect.suspend(() => {
      const remaining = faux.getPendingResponseCount();

      return remaining === 0
        ? Effect.void
        : Effect.fail(
            AgentModelError.make({
              message: `The scripted model still holds ${remaining} unconsumed response(s). The agent ran fewer turns than the script provides, so a later turn would answer from a stale script. Fix: remove the extra responses, or assert the turn count with \`models.calls()\` and \`models.pending()\`.`,
              cause: new Error(`${remaining} scripted response(s) remain`),
            }),
          );
    }),
  });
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
