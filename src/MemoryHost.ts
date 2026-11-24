import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, MemoryStorage } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
  AgentHost,
  definitionConflict,
  type AgentConfig,
  type AgentDefinitionRef,
  type RunningAgent,
} from "./AgentHost.ts";
import { AgentStartError } from "./Errors.ts";

const toHarnessOptions = (config: AgentConfig) => {
  const base = { models: config.models, registry: config.registry };

  const withSettings =
    config.settings === undefined ? base : { ...base, settings: config.settings };

  const withEnv = config.env === undefined ? withSettings : { ...withSettings, env: config.env };

  const withCreated =
    config.conversationCreated === undefined
      ? withEnv
      : { ...withEnv, conversationCreated: config.conversationCreated };

  const withReport =
    config.onReport === undefined ? withCreated : { ...withCreated, onReport: config.onReport };

  return config.telemetry === undefined
    ? withReport
    : { ...withReport, telemetry: config.telemetry };
};

const startError = (what: string, cause: unknown) =>
  AgentStartError.make({
    message: `The agent ${what}. The in-memory storage rejected it. Fix: pass a model configuration to \`PiDurable({ models })\`; nothing else is needed for \`MemoryHost\`.`,
    cause,
  });

/** Open a root conversation over in-memory storage. */
const openMemoryAgent = (config: AgentConfig) =>
  Effect.gen(function* () {
    const harness = yield* Effect.tryPromise({
      try: () => Harness.open(new MemoryStorage(), toHarnessOptions(config), BACKGROUND_CONTEXT),
      catch: (cause) => startError("could not open its Harness", cause),
    });

    const conversation = yield* Effect.tryPromise({
      try: () => harness.root(BACKGROUND_CONTEXT),
      catch: (cause) => startError("could not create its root conversation", cause),
    });

    return { harness, conversation };
  });

const make = Effect.gen(function* () {
  const lifetime = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(lifetime, Exit.void));
  const gate = yield* Semaphore.make(1);
  const running = yield* Ref.make(Option.none<RunningAgent>());
  const hostedDefinition = yield* Ref.make(Option.none<AgentDefinitionRef>());

  const acquire = Effect.fnUntraced(function* (config: AgentConfig) {
    const existing = yield* Ref.get(running);

    if (Option.isSome(existing)) {
      const hosted = yield* Ref.get(hostedDefinition);
      const conflict = definitionConflict(hosted, Option.fromNullishOr(config.definition));

      return Option.isSome(conflict) ? yield* conflict.value : existing.value;
    }

    const started = yield* Effect.acquireRelease(openMemoryAgent(config), (agent) =>
      // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- a failed close is a defect: no caller can act on it, and the finalizer must stay infallible.
      Effect.promise(() => agent.harness.close(BACKGROUND_CONTEXT)),
    ).pipe(Scope.provide(lifetime));

    yield* Ref.set(hostedDefinition, Option.fromNullishOr(config.definition));
    yield* Ref.set(running, Option.some(started));

    return started;
  });

  return AgentHost.of({
    kind: "memory",
    acquire: (config) => gate.withPermits(1)(acquire(config)),
    arm: Effect.void,
  });
});

/**
 * Open agents **inside this process**, over `MemoryStorage`, so tests and
 * `alchemy dev` need no Durable Object.
 *
 * One Harness lives for the layer's lifetime and is closed when the layer's
 * scope closes; two `PiDurable` calls on the same host share one
 * conversation. Nothing is persisted: reopen with a durable host (Cloudflare,
 * Rivet) to survive a restart.
 *
 * ```typescript
 * Effect.gen(function* () {
 *   const agent = yield* PiDurable({ models });
 *   return yield* agent.entries();
 * }).pipe(Effect.provide(MemoryHost()))
 * ```
 */
export const MemoryHost = (): Layer.Layer<AgentHost> =>
  // oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- The service is a platform seam with one implementation per module; `MemoryHost`, `Cloudflare`, and `Rivet` are its peers, so the service class owns no single `make`.
  Layer.effect(AgentHost, make);
