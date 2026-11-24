import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { DurableObjectSqliteStorage } from "@earendil-works/chord/sqlite/cloudflare";
import { Harness, type HarnessOptions, type Wake } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { AgentDefinition } from "./Agent.ts";
import {
  AgentHost,
  definitionConflict,
  type AgentConfig,
  type AgentDefinitionRef,
  type RunningAgent,
} from "./AgentHost.ts";
import { AgentHostConflict, AgentRequestError, AgentStartError } from "./Errors.ts";
import { PiDurable, toAgentConfig, type AgentHandle } from "./PiDurable.ts";

// oxlint-disable-next-line effecttsgo/global-date -- a Durable Object's alarm is wall-clock epoch milliseconds, the clock the platform fires on; Effect's `Clock` can be test-controlled and would arm an alarm the object never reaches.
const wallClock = () => Date.now();

/** The parts of a SQLite-backed Durable Object this host uses, typed structurally. */
export interface AgentObjectState {
  readonly storage: DurableObjectSqliteStorage & {
    setAlarm(time: number): Promise<void>;
    // oxlint-disable-next-line enfect/prefer-option-over-null -- `getAlarm()` is the platform's native contract, where `null` means unset; wrapping it in `Option` here would not change what the object returns.
    getAlarm(): Promise<number | null>;
    deleteAlarm(): Promise<void>;
  };
  /** The platform's reset, called when an alarm write fails so the object can restart. */
  abort?(reason?: string): void;
}

/** Alchemy's Effect-native view of the same object: the native state under `raw`. */
export interface EffectNativeAgentObjectState {
  readonly raw: AgentObjectState;
}

/** The states `CloudflareHost` and `CloudflareAlarm` accept. */
export type CloudflareObjectState = AgentObjectState | EffectNativeAgentObjectState;

const nativeState = (state: CloudflareObjectState): AgentObjectState =>
  "raw" in state ? state.raw : state;

/**
 * A Durable Object's single alarm, or none when the agent has no work to wake
 * for. The heartbeat keeps an evicted object from losing work that can run now;
 * it never fires later than the earliest sleep.
 */
const alarmTime = (wake: Wake, now: number) => {
  const heartbeat = wake.active ? now + 60_000 : undefined;

  if (heartbeat === undefined) return wake.at;

  if (wake.at === undefined) return heartbeat;

  return Math.min(heartbeat, wake.at);
};

const alarmError = (cause: unknown) =>
  AgentRequestError.make({
    message:
      "The Cloudflare agent could not arm its alarm. The Durable Object's `setAlarm` or `deleteAlarm` rejected. Fix: let the object reset and restart, so `onWake` arms it again from the committed wake state.",
    cause,
  });

const wakeError = (cause: unknown) =>
  AgentRequestError.make({
    message:
      "The Cloudflare agent could not read its wake state. The Harness is closed or failed. Fix: reopen the agent with a host whose scope is still open, and do not arm or resume after the Harness closes.",
    cause,
  });

const startError = (what: string, cause: unknown) =>
  AgentStartError.make({
    message: `The Cloudflare agent ${what}. The Durable Object's SQLite storage rejected it. Fix: declare the object under a SQLite-backed class (\`new_sqlite_classes\` in its migration) and open it with a valid \`models\` from \`PiDurable({ models })\`.`,
    cause,
  });

const missingHostError = () =>
  AgentStartError.make({
    message:
      "The Cloudflare alarm found no host for this Durable Object. `CloudflareHost(ctx)` was never built or its scope closed, so the alarm has no Harness to resume. Fix: build `CloudflareHost(ctx)` once in the Durable Object constructor and keep its scope for the object's lifetime.",
    cause: new Error("No CloudflareHost memo for this Durable Object state"),
  });

const closedRequestError = () =>
  AgentRequestError.make({
    message:
      "The Cloudflare host is closed for this Durable Object. Its scope owns the Harness, so arming a wake after the scope closes would write an alarm for work that cannot run. Fix: build `CloudflareHost(ctx)` once in the Durable Object constructor and keep its scope for the object's lifetime.",
    cause: new Error("The CloudflareHost memo is closed for this Durable Object state"),
  });

const closedHostError = () =>
  AgentStartError.make({
    message:
      "The Cloudflare host is closed for this Durable Object. Its scope owns the Harness, so no new Harness can open after the scope closes. Fix: build `CloudflareHost(ctx)` once in the Durable Object constructor and keep its scope for the object's lifetime; do not acquire after the layer's scope closes.",
    cause: new Error("The CloudflareHost memo is closed for this Durable Object state"),
  });

const writeAlarm = (state: AgentObjectState, wake: Wake, now: number): Promise<void> => {
  const at = alarmTime(wake, now);

  if (at === undefined) {
    return state.storage.deleteAlarm();
  }

  return state.storage.setAlarm(at);
};

const writeFallback = (state: AgentObjectState, now: number): Promise<void> => {
  const fallback = now + 60_000;

  return state.storage.getAlarm().then((current) => {
    if (current !== null && current <= fallback) return undefined;

    return state.storage.setAlarm(fallback);
  });
};

/**
 * A host owns one memoized Harness and the scope that closes it. The weak map
 * keeps `CloudflareHost` and `CloudflareAlarm` on the same object state, so an
 * alarm never opens a second Harness for the conversation.
 */
interface HostMemo {
  readonly lifetime: Scope.Closeable;
  readonly gate: Semaphore.Semaphore;
  readonly running: Ref.Ref<Option.Option<RunningAgent>>;
  /** The definition the open Harness serves, compared on every later acquire. */
  readonly hostedDefinition: Ref.Ref<Option.Option<AgentDefinitionRef>>;
  /** A failed `onWake` has no caller to fail; the next alarm reports it. */
  readonly wakeFailure: { value: Option.Option<AgentRequestError> };
  /** Every alarm write for this object runs through this one queue. */
  readonly alarmWrites: { tail: Promise<void> };
  closed: boolean;
}

const hosts = new WeakMap<AgentObjectState, HostMemo>();

const memoFor = (state: AgentObjectState): HostMemo => {
  const existing = hosts.get(state);

  if (existing !== undefined) return existing;

  const memo: HostMemo = {
    lifetime: Scope.makeUnsafe(),
    gate: Semaphore.makeUnsafe(1),
    running: Ref.makeUnsafe(Option.none<RunningAgent>()),
    hostedDefinition: Ref.makeUnsafe(Option.none<AgentDefinitionRef>()),
    wakeFailure: { value: Option.none() },
    alarmWrites: { tail: Promise.resolve() },
    closed: false,
  };

  hosts.set(state, memo);

  return memo;
};

/**
 * Append one alarm write to the memo's queue. A later call must not be able to
 * resolve before an earlier one: the platform's register is last-write-wins,
 * and a slow `setAlarm` resolving late would restore an outdated wake.
 */
const enqueueAlarm = (memo: HostMemo, write: () => Promise<void>): Promise<void> => {
  const next = memo.alarmWrites.tail.then(
    () => write(),
    () => write(),
  );

  memo.alarmWrites.tail = next.catch(() => undefined);

  return next;
};

const onWake = (state: AgentObjectState, memo: HostMemo, wake: Wake, now: () => number) => {
  // `onWake` is synchronous by platform contract: the object must be able to
  // start its alarm write before any later commit runs. A rejection is kept for
  // the next `CloudflareAlarm`, which can report it with a typed failure, and
  // the platform reset lets a new instance arm from committed state.
  const at = now();
  void enqueueAlarm(memo, () => writeAlarm(state, wake, at)).catch((cause) => {
    memo.wakeFailure.value = Option.some(alarmError(cause));

    try {
      state.abort?.("Alarm write failed");
    } catch {
      // Platform abort is best-effort; the recorded typed failure stays observable.
    }
  });
};

const toHarnessOptions = (config: AgentConfig, wake: (value: Wake) => void): HarnessOptions => {
  const base = { models: config.models, registry: config.registry, onWake: wake };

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

/**
 * Open storage and the root conversation on the object. A fallback alarm is
 * armed first so an object whose open or recovery throws is started again.
 */
const openCloudflareAgent = (state: AgentObjectState, memo: HostMemo, config: AgentConfig) =>
  Effect.gen(function* () {
    const fallbackAt = wallClock();

    yield* Effect.tryPromise({
      try: () => enqueueAlarm(memo, () => writeFallback(state, fallbackAt)),
      catch: (cause) => startError("could not arm a fallback wakeup", cause),
    });

    const storage = yield* Effect.tryPromise({
      try: () => openDurableObjectSqliteStorage(state.storage),
      catch: (cause) => startError("could not open its storage", cause),
    });

    const harness = yield* Effect.tryPromise({
      try: () =>
        Harness.open(
          storage,
          toHarnessOptions(config, (wake) => onWake(state, memo, wake, wallClock)),
          BACKGROUND_CONTEXT,
        ),
      catch: (cause) => startError("could not open its Harness", cause),
    });

    const conversation = yield* Effect.tryPromise({
      try: () => harness.root(BACKGROUND_CONTEXT),
      catch: (cause) => startError("could not create its root conversation", cause),
    });

    return { harness, conversation };
  });

const acquire = (state: AgentObjectState, memo: HostMemo, config: AgentConfig) =>
  memo.gate.withPermits(1)(
    Effect.gen(function* () {
      if (memo.closed) {
        return yield* closedHostError();
      }

      const existing = yield* Ref.get(memo.running);

      if (Option.isSome(existing)) {
        const hosted = yield* Ref.get(memo.hostedDefinition);
        const conflict = definitionConflict(hosted, Option.fromNullishOr(config.definition));

        return Option.isSome(conflict) ? yield* conflict.value : existing.value;
      }

      const started = yield* Effect.acquireRelease(
        openCloudflareAgent(state, memo, config),
        (agent) =>
          // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- a failed close is a defect: no caller can act on it, and the finalizer must stay infallible.
          Effect.promise(() => agent.harness.close(BACKGROUND_CONTEXT)),
      ).pipe(Scope.provide(memo.lifetime));

      // The scope may have closed while the Harness was opening: `Scope.provide`
      // then ran the release immediately, so this Harness is already closed.
      if (memo.closed) return yield* closedHostError();

      yield* Ref.set(memo.hostedDefinition, Option.fromNullishOr(config.definition));
      yield* Ref.set(memo.running, Option.some(started));

      return started;
    }),
  );

const armRunning = (
  state: AgentObjectState,
  memo: HostMemo,
): Effect.Effect<void, AgentRequestError> =>
  Effect.gen(function* () {
    if (memo.closed) return yield* closedRequestError();

    const running = yield* Ref.get(memo.running);

    if (Option.isNone(running)) return;

    const wake = yield* Effect.try({
      try: () => ({ ...running.value.harness.wake(), active: true }),
      catch: wakeError,
    });

    const at = wallClock();

    yield* Effect.tryPromise({
      try: () => enqueueAlarm(memo, () => writeAlarm(state, wake, at)),
      catch: (cause) => alarmError(cause),
    });
  });

const make = (input: CloudflareObjectState) =>
  Effect.gen(function* () {
    const state = nativeState(input);
    const memo = memoFor(state);

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        memo.closed = true;

        if (hosts.get(state) === memo) hosts.delete(state);

        yield* Scope.close(memo.lifetime, Exit.void);
      }),
    );

    // The layer is built in the Durable Object constructor, before any
    // `acquire`: an object that never handles a call still gets restarted when
    // this fallback fires. `openCloudflareAgent` repeats the check before open.
    const fallbackAt = wallClock();

    yield* Effect.tryPromise({
      try: () => enqueueAlarm(memo, () => writeFallback(state, fallbackAt)),
      catch: (cause) => startError("could not arm a fallback wakeup", cause),
    });

    return AgentHost.of({
      kind: "cloudflare",
      acquire: (config) => acquire(state, memo, config),
      arm: armRunning(state, memo),
    });
  });

/**
 * `AgentHost` over one Durable Object's SQLite storage.
 *
 * The object id is the conversation id, so the host opens `root`. The host
 * memoizes one Harness for the layer's lifetime, arms the object's single alarm
 * from `onWake`, and closes the Harness when the layer's scope closes.
 *
 * ```typescript
 * const layer = CloudflareHost(ctx);
 * ```
 */
export const CloudflareHost = (
  state: CloudflareObjectState,
): Layer.Layer<AgentHost, AgentStartError> =>
  // oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- `AgentHost` is a platform seam: each host module provides it for one process kind, and this layer needs the Durable Object state it closes over, so there is no state-free `make` or static layer to give it.
  Layer.effect(AgentHost, make(state));

/** One open agent on a Durable Object, and the object's alarm handler. */
export interface CloudflareAgentSession {
  /** The typed agent handle; one per host, shared by every call. */
  readonly agent: AgentHandle;
  /** Re-arm from the committed wake and resume work a lost instance left. */
  readonly alarm: Effect.Effect<void, AgentStartError | AgentHostConflict | AgentRequestError>;
  /** Close the Harness; the layer's scope also closes it. */
  readonly close: Effect.Effect<void, AgentRequestError>;
}

/**
 * The whole Cloudflare host ceremony in one scoped effect: build
 * `CloudflareHost(ctx)` once, acquire the agent, arm the object's alarm from
 * the committed wake, and keep the scope that owns the Harness for the
 * object's lifetime.
 *
 * A Durable Object opens it in `blockConcurrencyWhile`, with a scope it keeps:
 *
 * ```typescript
 * export class Session extends DurableObject<Env> {
 *   readonly #scope = Scope.makeUnsafe();
 *   readonly #session = this.ctx.blockConcurrencyWhile(() =>
 *     Effect.runPromise(
 *       CloudflareAgentSession(this.ctx, config).pipe(Scope.provide(this.#scope)),
 *     ),
 *   );
 *
 *   async alarm(): Promise<void> {
 *     await Effect.runPromise(Effect.flatMap(Effect.promise(() => this.#session), (s) => s.alarm));
 *   }
 * }
 * ```
 *
 * The app still owns the Durable Object class, its `main` module, and any
 * WebSocket or HTTP surface; this helper owns only the storage, the Harness,
 * and the single alarm.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the state and config are the resource this helper opens, as `CloudflareHost(state)`; a pipeable form would have no self to pipe.
export const CloudflareAgentSession = (
  state: CloudflareObjectState,
  config: AgentDefinition | AgentConfig,
): Effect.Effect<
  CloudflareAgentSession,
  AgentStartError | AgentHostConflict | AgentRequestError,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const normalized = toAgentConfig(config);
    const context = yield* Layer.buildWithScope(CloudflareHost(state), scope);
    const agent = yield* PiDurable(normalized).pipe(Effect.provideContext(context));
    const alarm = CloudflareAlarm(state, normalized);

    // Arm before returning: a call can start work as soon as the agent is
    // reachable, and the host's `onWake` runs after that commit.
    yield* alarm;

    return { agent, alarm, close: agent.close };
  });

/**
 * What a Durable Object's `alarm()` handler delegates to: re-arm from the
 * memoized host's current wake, then resume work a lost instance left behind.
 *
 * ```typescript
 * // Build `CloudflareHost(ctx)` once in the constructor, so its scope owns the
 * // Harness for the whole object lifetime.
 * async alarm(): Promise<void> {
 *   await Effect.runPromise(CloudflareAlarm(ctx, config));
 * }
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- `CloudflareAlarm` takes the platform state and the agent config together from a Durable Object's `alarm()`; a pipeable curried form would invent a calling convention the platform does not use.
export const CloudflareAlarm = (
  input: CloudflareObjectState,
  config: AgentDefinition | AgentConfig,
): Effect.Effect<void, AgentStartError | AgentHostConflict | AgentRequestError> =>
  Effect.gen(function* () {
    const state = nativeState(input);
    const memo = hosts.get(state);

    if (memo === undefined) {
      return yield* missingHostError();
    }

    if (memo.closed) {
      return yield* closedHostError();
    }

    const pending = memo.wakeFailure.value;

    if (Option.isSome(pending)) {
      memo.wakeFailure.value = Option.none();

      return yield* pending.value;
    }

    const started = yield* acquire(state, memo, toAgentConfig(config));

    const wake = yield* Effect.try({
      try: () => started.harness.wake(),
      catch: wakeError,
    });

    // Arm the recovery heartbeat before `resume()` can start work: the spec
    // requires a host call that can make an idle Session active to hand the
    // next wakeup to the platform first, because `onWake` runs after the commit
    // and is not awaited. An early alarm is harmless; a missing one strands the
    // work its eviction cut off.
    yield* Effect.tryPromise({
      try: () =>
        enqueueAlarm(memo, () => writeAlarm(state, { ...wake, active: true }, wallClock())),
      catch: (cause) => alarmError(cause),
    });

    yield* Effect.try({
      try: () => started.harness.resume(),
      catch: (cause) =>
        AgentRequestError.make({
          message:
            "The Cloudflare agent could not resume its Harness. The Harness is closed or failed. Fix: let the object reset and reopen it with `CloudflareHost`; do not call `resume()` after the host's scope closed.",
          cause,
        }),
    });

    // `resume()` can leave the pre-resume heartbeat armed with nothing to do:
    // `onWake` reports only a changed wake, and an idle resume changes nothing.
    // Settle the alarm to the wake after the call, deleting it when work is done.
    yield* Effect.tryPromise({
      try: () => enqueueAlarm(memo, () => writeAlarm(state, started.harness.wake(), wallClock())),
      catch: (cause) => alarmError(cause),
    });
  });
