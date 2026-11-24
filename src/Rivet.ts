import type { DurableObjectStorage } from "@alchemy.run/rivet/DurableObjectState";
import { DurableObjectState } from "@alchemy.run/rivet/DurableObjectState";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { Harness, type HarnessOptions, type Wake } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import * as Arr from "effect/Array";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Str from "effect/String";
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

// oxlint-disable-next-line effecttsgo/global-date -- a Rivet actor's schedule is wall-clock epoch milliseconds, the clock the platform fires on; Effect's `Clock` can be test-controlled and would arm a schedule the actor never reaches.
const wallClock = () => Date.now();

/** One actor activation: its storage and the Effect context its calls must run with. */
interface ActorStorage {
  readonly storage: DurableObjectStorage;
  readonly context: Context.Context<never>;
}

/**
 * Split a SQL script into single statements. RivetKit's database executes one
 * statement per call, and pi-durable's migrations pass whole DDL statements to
 * `exec`; none of them carry a semicolon inside a literal.
 */
const splitStatements = (sql: string): ReadonlyArray<string> =>
  Arr.getSomes(
    Arr.map(Str.split(";")(sql), (part) => {
      const statement = Str.trim(part);

      return Str.isNonEmpty(statement) ? Option.some(statement) : Option.none();
    }),
  );

/**
 * Run a SQL effect against the actor's storage with the given context. The
 * context is what routes a call into the actor's transaction: alchemy publishes
 * the transaction-scoped database as a context service, so a promise callback
 * that keeps its context keeps its reads and writes in the transaction.
 */
const runInActor = <A>(actor: ActorStorage, effect: Effect.Effect<A>): Promise<A> =>
  Effect.runPromiseWith(actor.context)(effect);

/** One column set as the actor's SQLite driver returns it. */
type SqlRow = { readonly [column: string]: SqliteValue };

const executor = (actor: ActorStorage): SqliteExecutor => {
  const rows = (sql: string, params: ReadonlyArray<SqliteValue>): Promise<ReadonlyArray<SqlRow>> =>
    // SAFETY: the actor's SQLite driver returns only portable SQLite values, one column per row key.
    runInActor(
      actor,
      Effect.flatMap(actor.storage.sql.exec(sql, ...params), (cursor) => cursor.toArray()),
    ) as Promise<ReadonlyArray<SqlRow>>;

  return {
    exec: (sql) =>
      runInActor(
        actor,
        Effect.forEach(
          splitStatements(sql),
          (statement) => Effect.asVoid(actor.storage.sql.exec(statement)),
          { discard: true, concurrency: 1 },
        ),
      ),
    run: (sql, ...params) =>
      runInActor(actor, Effect.asVoid(actor.storage.sql.exec(sql, ...params))),
    runCounted: (sql, ...params) =>
      runInActor(
        actor,
        Effect.gen(function* () {
          yield* actor.storage.sql.exec(sql, ...params);

          // `changes()` is per connection, so reading it here sees the write
          // above, inside the same transaction when there is one.
          const counted = yield* Effect.flatMap(
            actor.storage.sql.exec<{ changes: number }>("SELECT changes() AS changes"),
            (cursor) => cursor.toArray(),
          );

          return counted[0] === undefined ? 0 : Number(counted[0].changes);
        }),
      ),
    get: <T extends object>(sql: string, ...params: SqliteValue[]) =>
      // SAFETY: a row read back through pi-durable's own schema is the record shape its caller wrote.
      // oxlint-disable-next-line enfect/prefer-option-over-null -- `SqliteExecutor.get` is the portable contract pi-durable opens; it answers `undefined` for no row, so the adapter must too.
      rows(sql, params).then((all) => all[0]) as Promise<T | undefined>,
    all: <T extends object>(sql: string, ...params: SqliteValue[]) =>
      // SAFETY: rows read back through pi-durable's own schema are the record shapes its caller wrote.
      rows(sql, params) as Promise<T[]>,
  };
};

/** The actor's SQLite database as the portable facade pi-durable opens. */
const sqliteDatabase = (actor: ActorStorage): SqliteDatabase => {
  const direct = executor(actor);

  return {
    ...direct,
    transaction: (callback) =>
      runInActor(
        actor,
        actor.storage.transaction(
          Effect.gen(function* () {
            const context = yield* Effect.context<never>();

            // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- the facade's callback rejects with the caller's own error, which must reach Storage unchanged and roll the transaction back; `tryPromise` would wrap it and break the rollback contract.
            return yield* Effect.promise(() =>
              callback(executor({ storage: actor.storage, context })),
            );
          }),
        ),
      ),
    // The actor owns its database: closing the Harness must not close it.
    close: () => Promise.resolve(),
  };
};

/**
 * A Rivet actor's single alarm, or none when the agent has no work to wake
 * for. The heartbeat keeps an evicted actor from losing work that can run now;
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
      "The Rivet agent could not arm its alarm. The actor's `schedule` rejected the write. Fix: let the actor restart, so `RivetAlarm` arms it again from the committed wake state.",
    cause,
  });

const wakeError = (cause: unknown) =>
  AgentRequestError.make({
    message:
      "The Rivet agent could not read its wake state. The Harness is closed or failed. Fix: reopen the agent with a host whose scope is still open, and do not arm or resume after the Harness closes.",
    cause,
  });

const resumeError = (cause: unknown) =>
  AgentRequestError.make({
    message:
      "The Rivet agent could not resume its Harness. The Harness is closed or failed. Fix: let the actor restart and reopen it with `RivetAgentSession`; do not call `resume()` after the host's scope closed.",
    cause,
  });

const startError = (what: string, cause: unknown) =>
  AgentStartError.make({
    message: `The Rivet agent ${what}. The actor's SQLite storage rejected it. Fix: declare the actor with a SQLite database (\`db: db({ onMigrate: (database) => migrateStorage(database) })\`) and open it with a valid \`models\` from \`PiDurable({ models })\`.`,
    cause,
  });

const missingHostError = () =>
  AgentStartError.make({
    message:
      "The Rivet alarm found no host for this actor. `RivetHost` was never built or its scope closed, so the alarm has no Harness to resume. Fix: open `RivetAgentSession(config)` once per actor activation and keep its scope for the activation's lifetime.",
    cause: new Error("No RivetHost memo for this actor state"),
  });

const closedHostError = () =>
  AgentStartError.make({
    message:
      "The Rivet host is closed for this actor. Its scope owns the Harness, so no new Harness can open after the scope closes. Fix: open `RivetAgentSession(config)` once per actor activation and keep its scope for the activation's lifetime; do not acquire after the layer's scope closes.",
    cause: new Error("The RivetHost memo is closed for this actor state"),
  });

const closedRequestError = () =>
  AgentRequestError.make({
    message:
      "The Rivet host is closed for this actor. Its scope owns the Harness, so arming a wake after the scope closes would schedule work that cannot run. Fix: open `RivetAgentSession(config)` once per actor activation and keep its scope for the activation's lifetime.",
    cause: new Error("The RivetHost memo is closed for this actor state"),
  });

const writeAlarm = (actor: ActorStorage, wake: Wake, now: number): Promise<void> => {
  const at = alarmTime(wake, now);

  if (at === undefined) {
    return runInActor(actor, actor.storage.deleteAlarm());
  }

  return runInActor(actor, actor.storage.setAlarm(at));
};

const writeFallback = (actor: ActorStorage, now: number): Promise<void> => {
  const fallback = now + 60_000;

  return runInActor(actor, actor.storage.getAlarm()).then((current) => {
    if (current !== null && current <= fallback) return undefined;

    return runInActor(actor, actor.storage.setAlarm(fallback));
  });
};

/**
 * A host owns one memoized Harness and the scope that closes it. The weak map
 * keys on the actor's `DurableObjectState`, which alchemy builds once per
 * activation, so `RivetHost` and `RivetAlarm` share one Harness and one alarm.
 */
interface HostMemo {
  readonly lifetime: Scope.Closeable;
  readonly gate: Semaphore.Semaphore;
  readonly running: Ref.Ref<Option.Option<RunningAgent>>;
  /** The definition the open Harness serves, compared on every later acquire. */
  readonly hostedDefinition: Ref.Ref<Option.Option<AgentDefinitionRef>>;
  /** A failed `onWake` has no caller to fail; the next alarm reports it. */
  readonly wakeFailure: { value: Option.Option<AgentRequestError> };
  /** Every alarm write for this actor runs through this one queue. */
  readonly alarmWrites: { tail: Promise<void> };
  closed: boolean;
}

const hosts = new WeakMap<DurableObjectState["Service"], HostMemo>();

const memoFor = (state: DurableObjectState["Service"]): HostMemo => {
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
 * resolve before an earlier one: the actor's scheduler is last-write-wins, and
 * assigning a slow `setAlarm` late would restore an outdated wake.
 */
const enqueueAlarm = (memo: HostMemo, write: () => Promise<void>): Promise<void> => {
  const next = memo.alarmWrites.tail.then(
    () => write(),
    () => write(),
  );

  memo.alarmWrites.tail = next.catch(() => undefined);

  return next;
};

const onWake = (actor: ActorStorage, memo: HostMemo, wake: Wake) => {
  // `onWake` is synchronous by Harness contract: the actor must be able to
  // start its alarm write before any later commit runs. A rejection is kept for
  // the next `RivetAlarm`, which reports it with a typed failure.
  const at = wallClock();
  void enqueueAlarm(memo, () => writeAlarm(actor, wake, at)).catch((cause) => {
    memo.wakeFailure.value = Option.some(alarmError(cause));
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
 * Open storage and the root conversation on the actor. A fallback alarm is
 * armed first so an actor whose open or recovery throws is started again.
 */
const openRivetAgent = (actor: ActorStorage, memo: HostMemo, config: AgentConfig) =>
  Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => enqueueAlarm(memo, () => writeFallback(actor, wallClock())),
      catch: (cause) => startError("could not arm a fallback wakeup", cause),
    });

    const storage = yield* Effect.tryPromise({
      try: () => SqliteStorage.open(sqliteDatabase(actor)),
      catch: (cause) => startError("could not open its storage", cause),
    });

    const harness = yield* Effect.tryPromise({
      try: () =>
        Harness.open(
          storage,
          toHarnessOptions(config, (wake) => onWake(actor, memo, wake)),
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

const acquire = (actor: ActorStorage, memo: HostMemo, config: AgentConfig) =>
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

      const started = yield* Effect.acquireRelease(openRivetAgent(actor, memo, config), (agent) =>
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

const armRunning = (actor: ActorStorage, memo: HostMemo): Effect.Effect<void, AgentRequestError> =>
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
      try: () => enqueueAlarm(memo, () => writeAlarm(actor, wake, at)),
      catch: (cause) => alarmError(cause),
    });
  });

const make = Effect.gen(function* () {
  const state = yield* DurableObjectState;
  const context = yield* Effect.context<never>();
  const actor: ActorStorage = { storage: state.storage, context };
  const memo = memoFor(state);

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      memo.closed = true;

      if (hosts.get(state) === memo) hosts.delete(state);

      yield* Scope.close(memo.lifetime, Exit.void);
    }),
  );

  // The layer may be built before any `acquire`: an actor that never handles a
  // call still gets started when this fallback fires. `openRivetAgent` repeats
  // the check before open.
  yield* Effect.tryPromise({
    try: () => enqueueAlarm(memo, () => writeFallback(actor, wallClock())),
    catch: (cause) => startError("could not arm a fallback wakeup", cause),
  });

  return AgentHost.of({
    kind: "rivet",
    acquire: (config) => acquire(actor, memo, config),
    arm: armRunning(actor, memo),
  });
});

/**
 * `AgentHost` over one Rivet actor's SQLite storage.
 *
 * The actor's key is the conversation id, so the host opens `root`. It
 * memoizes one Harness per actor activation, arms the actor's single alarm from
 * `onWake`, and closes the Harness when the layer's scope closes.
 *
 * Build it once per activation, with the `DurableObjectState` the actor runtime
 * provides:
 *
 * ```typescript
 * Agent.layer(Assistant).pipe(Layer.provide(RivetHost));
 * ```
 */
export const RivetHost: Layer.Layer<AgentHost, AgentStartError, DurableObjectState> =
  // oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- `AgentHost` is a platform seam: each host module provides it for one process kind, and this layer needs the actor state it closes over, so there is no state-free `make` or static layer to give it.
  Layer.effect(AgentHost, make);

/** One open agent on a Rivet actor, and the actor's alarm handler. */
export interface RivetAgentSession {
  /** The typed agent handle; one per host, shared by every call. */
  readonly agent: AgentHandle;
  /** Re-arm from the committed wake and resume work a lost instance left. */
  readonly alarm: Effect.Effect<
    void,
    AgentStartError | AgentHostConflict | AgentRequestError,
    DurableObjectState
  >;
  /** Close the Harness; the layer's scope also closes it. */
  readonly close: Effect.Effect<void, AgentRequestError>;
}

/**
 * The whole Rivet actor ceremony in one scoped effect: build `RivetHost`,
 * acquire the agent, arm the actor's alarm from the committed wake, and keep
 * the scope that owns the Harness for the activation's lifetime.
 *
 * An actor instance returns it once, from the Effect the actor runtime runs per
 * activation:
 *
 * ```typescript
 * return Effect.gen(function* () {
 *   const session = yield* RivetAgentSession(Assistant);
 *   return {
 *     ask: (text: string) => session.agent.submit({ type: "input", text }),
 *     alarm: () => RivetAlarm(Assistant).pipe(Effect.orDie),
 *   };
 * });
 * ```
 *
 * The app still owns the actor declaration, its database migration, and any
 * HTTP or WebSocket surface; this helper owns only the storage, the Harness,
 * and the single alarm.
 */
export const RivetAgentSession = (
  config: AgentDefinition | AgentConfig,
): Effect.Effect<
  RivetAgentSession,
  AgentStartError | AgentHostConflict | AgentRequestError,
  DurableObjectState | Scope.Scope
> =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const normalized = toAgentConfig(config);
    const context = yield* Layer.buildWithScope(RivetHost, scope);
    const agent = yield* PiDurable(normalized).pipe(Effect.provideContext(context));
    const alarm = RivetAlarm(normalized);

    // Arm before returning: a call can start work as soon as the agent is
    // reachable, and the host's `onWake` runs after that commit.
    yield* alarm;

    return { agent, alarm, close: agent.close };
  });

/**
 * What an actor's `alarm` handler delegates to: re-arm from the memoized host's
 * current wake, then resume work a lost instance left behind.
 *
 * ```typescript
 * alarm: () => RivetAlarm(Assistant).pipe(Effect.orDie),
 * ```
 *
 * A deadlock that waits on the actor's own transaction cannot be recovered by
 * retrying, so this stays a typed failure the actor runtime reports.
 */
export const RivetAlarm = (
  config: AgentDefinition | AgentConfig,
): Effect.Effect<
  void,
  AgentStartError | AgentHostConflict | AgentRequestError,
  DurableObjectState
> =>
  Effect.gen(function* () {
    const state = yield* DurableObjectState;
    const context = yield* Effect.context<never>();
    const actor: ActorStorage = { storage: state.storage, context };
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

    const started = yield* acquire(actor, memo, toAgentConfig(config));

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
        enqueueAlarm(memo, () => writeAlarm(actor, { ...wake, active: true }, wallClock())),
      catch: (cause) => alarmError(cause),
    });

    yield* Effect.try({
      try: () => started.harness.resume(),
      catch: resumeError,
    });

    // `resume()` can leave the pre-resume heartbeat armed with nothing to do:
    // `onWake` reports only a changed wake, and an idle resume changes nothing.
    // Settle the schedule to the wake after the call, deleting it when work is
    // done.
    yield* Effect.tryPromise({
      try: () => enqueueAlarm(memo, () => writeAlarm(actor, started.harness.wake(), wallClock())),
      catch: (cause) => alarmError(cause),
    });
  });
