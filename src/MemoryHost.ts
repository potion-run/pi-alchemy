import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, MemoryStorage, type HarnessOptions } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  acquireMemoized,
  AgentHost,
  agentHarnessOptions,
  hostMemo,
  releaseHostMemo,
  type AgentConfig,
} from "./AgentHost.ts";
import { AgentStartError } from "./Errors.ts";

/** Controls a deterministic in-process test needs: the Harness clock, its timers, and a read-only view. */
export interface MemoryHostOptions {
  /** The Harness clock, epoch milliseconds; default `Date.now`. Sleeping tasks store deadlines on it. */
  readonly now?: HarnessOptions["now"];
  /** Arms the Harness's timers; default `setTimeout`. A fake records callbacks a test fires by hand. */
  readonly setTimer?: HarnessOptions["setTimer"];
  /** Open for reading only; every commit with writes rejects with `ReadOnlySession`. */
  readonly readOnly?: HarnessOptions["readOnly"];
}

const toHarnessOptions = (config: AgentConfig, host: MemoryHostOptions) => {
  const withTelemetry = agentHarnessOptions(config);

  const withNow = host.now === undefined ? withTelemetry : { ...withTelemetry, now: host.now };

  const withTimer = host.setTimer === undefined ? withNow : { ...withNow, setTimer: host.setTimer };

  return host.readOnly === undefined ? withTimer : { ...withTimer, readOnly: host.readOnly };
};

const startError = (what: string, cause: unknown) =>
  AgentStartError.make({
    message: `The agent ${what}. The in-memory storage rejected it. Fix: pass a model configuration to \`PiDurable({ models })\`; nothing else is needed for \`MemoryHost\`.`,
    cause,
  });

const closedHostError = () =>
  AgentStartError.make({
    message:
      "The MemoryHost agent is closed. Its scope owns the Harness, so no new Harness can open after the layer's scope closes. Fix: provide a fresh `MemoryHost()` to the effect that needs an agent, and acquire before that layer's scope closes.",
    cause: new Error("The MemoryHost memo is closed"),
  });

const openHarness = (storage: MemoryStorage, config: AgentConfig, options: MemoryHostOptions) =>
  Effect.tryPromise({
    try: () => Harness.open(storage, toHarnessOptions(config, options), BACKGROUND_CONTEXT),
    catch: (cause) => startError("could not open its Harness", cause),
  });

const rootConversation = (harness: Harness, config: AgentConfig) =>
  Effect.tryPromise({
    try: () =>
      harness.root(
        BACKGROUND_CONTEXT,
        config.agent === undefined ? undefined : { agent: config.agent },
      ),
    catch: (cause) => startError("could not create its root conversation", cause),
  });

/**
 * Open a root conversation over in-memory storage.
 *
 * A read-only Harness refuses the commit that creates the root, and this host
 * owns a fresh storage, so it first opens a writable bootstrap session to
 * commit the empty root, then serves that conversation read-only.
 */
const openMemoryAgent = (config: AgentConfig, options: MemoryHostOptions) =>
  Effect.gen(function* () {
    const storage = new MemoryStorage();

    // The bootstrap session stays open until the host scope closes: closing it
    // early would close the storage the read-only session reads from.
    yield* Effect.when(
      Effect.acquireRelease(
        openHarness(storage, config, { now: options.now, setTimer: options.setTimer }),
        (bootstrap) =>
          // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- a failed close is a defect: no caller can act on it, and the finalizer must stay infallible.
          Effect.promise(() => bootstrap.close(BACKGROUND_CONTEXT)),
      ).pipe(Effect.tap((bootstrap) => rootConversation(bootstrap, config))),
      Effect.succeed(options.readOnly === true),
    );

    const harness = yield* openHarness(storage, config, options);
    const conversation = yield* rootConversation(harness, config);

    return { harness, conversation };
  });

const make = (options: MemoryHostOptions) =>
  Effect.gen(function* () {
    const key = {};
    const memo = hostMemo(key);

    yield* Effect.addFinalizer(() => releaseHostMemo(key, memo));

    return AgentHost.of({
      kind: "memory",
      // A memory host owns no alarm register, so it never arms one.
      acquire: (config) =>
        acquireMemoized(memo, config, openMemoryAgent(config, options), closedHostError),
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
 * Pass `now`/`setTimer` to drive sleeps from a fake clock, or `readOnly` for a viewer.
 */
export const MemoryHost = (options: MemoryHostOptions = {}): Layer.Layer<AgentHost> =>
  // oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- The service is a platform seam with one implementation per module; `MemoryHost`, `Cloudflare`, and `Rivet` are its peers, so the service class owns no single `make`.
  Layer.effect(AgentHost, make(options));
