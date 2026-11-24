import type { DurableObjectStorage } from "@alchemy.run/rivet/DurableObjectState";
import { DurableObjectState } from "@alchemy.run/rivet/DurableObjectState";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import * as Arr from "effect/Array";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Str from "effect/String";
import type { AgentDefinition } from "./Agent.ts";
import {
  agentAlarm,
  agentHostLayer,
  type AgentConfig,
  type AgentHost,
  type AgentHostPlatform,
} from "./AgentHost.ts";
import { agentSession, type AgentSession, type AgentSessionOptions } from "./AgentSession.ts";
import { AgentRequestError, AgentStartError } from "./Errors.ts";
import type { AgentHostConflict } from "./Errors.ts";
import { toAgentConfig } from "./PiDurable.ts";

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

/**
 * The Rivet half of a hosted agent: the actor's SQLite database, its single
 * scheduled alarm, and the typed failures an actor reports. The shared host
 * kernel (`agentHostLayer`) owns everything else.
 *
 * The actor has no reset, so a failed alarm write is reported on the next
 * `RivetAlarm` instead of aborting the activation.
 */
const rivetPlatform = (state: DurableObjectState["Service"]): Effect.Effect<AgentHostPlatform> =>
  Effect.map(Effect.context<never>(), (context) => {
    const actor: ActorStorage = { storage: state.storage, context };

    return {
      kind: "rivet",
      openStorage: () => SqliteStorage.open(sqliteDatabase(actor)),
      alarm: {
        set: (at) => runInActor(actor, state.storage.setAlarm(at)),
        get: () => runInActor(actor, state.storage.getAlarm()),
        delete: () => runInActor(actor, state.storage.deleteAlarm()),
      },
      errors: {
        start: startError,
        alarm: alarmError,
        wake: wakeError,
        resume: resumeError,
        missing: missingHostError,
        closedHost: closedHostError,
        closedRequest: closedRequestError,
      },
    };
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
export const RivetHost: Layer.Layer<AgentHost, AgentStartError, DurableObjectState> = Layer.unwrap(
  Effect.gen(function* () {
    const state = yield* DurableObjectState;
    const platform = yield* rivetPlatform(state);

    return agentHostLayer(state, platform);
  }),
);

/** One open agent on a Rivet actor, and the actor's alarm handler. */
export type RivetAgentSession = AgentSession;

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
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the config and options are the resource an activation opens, as `RivetAgentSession(config, options)`; a pipeable form would invent a self for an Effect the runtime runs.
export const RivetAgentSession = (
  config: AgentDefinition | AgentConfig,
  options: AgentSessionOptions = {},
): Effect.Effect<
  RivetAgentSession,
  AgentStartError | AgentHostConflict | AgentRequestError,
  DurableObjectState | Scope.Scope
> =>
  Effect.gen(function* () {
    const state = yield* DurableObjectState;
    const platform = yield* rivetPlatform(state);

    return yield* agentSession(state, platform, config, options);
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
    const platform = yield* rivetPlatform(state);

    return yield* agentAlarm(state, platform, toAgentConfig(config));
  });
