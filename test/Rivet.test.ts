import { DatabaseSync } from "node:sqlite";
import type { ActorContextLike, ActorDatabase } from "@alchemy.run/rivet/DurableObjectState";
import {
  DurableObjectState,
  makeDurableObjectState,
  migrateStorage,
} from "@alchemy.run/rivet/DurableObjectState";
import type { WebSocket as RivetWebSocket } from "@alchemy.run/rivet/WebSocket";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteValue } from "@earendil-works/chord/sqlite";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  defineExtension,
  defineTask,
  type TaskGraph,
  type TaskGraphWatch,
  type TaskId,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as Agent from "../src/Agent.ts";
import { AgentHost } from "../src/AgentHost.ts";
import * as HostConformance from "../src/HostConformance.ts";
import { PiDurable } from "../src/PiDurable.ts";
import { RivetAgentSession, RivetAlarm, RivetHost } from "../src/Rivet.ts";
import { RivetAgentObject } from "../src/RivetAgentObject.ts";

const models = createModels();

const Assistant = Agent.define("Assistant", { models });

const Reviewer = Agent.define("Reviewer", { models });

/** The state, activation, and socket registry alchemy's actor runtime builds per activation. */
type ActorState = ReturnType<typeof makeDurableObjectState>;

type Activation = Parameters<typeof makeDurableObjectState>[1];

type Sockets = Parameters<typeof makeDurableObjectState>[2];

let activations = 0;

/** One activation record: only construction opens a section here; the test drives no calls back into it. */
const activation = (): Activation => {
  const id = `rivet-test-${activations++}`;
  const construction = `${id}:construct`;

  return { id, construction, open: new Set([construction]), next: 0 };
};

/** The test accepts no WebSockets, so the registry is empty. */
const sockets: Sockets = {
  add: () => {
    throw new Error("The Rivet test accepts no WebSockets");
  },
  remove: () => undefined,
  all: () => [],
};

const bindable = (args: ReadonlyArray<unknown>): SqliteValue[] =>
  // SAFETY: alchemy's storage binds only portable SQLite scalars, which node:sqlite accepts unchanged.
  args as SqliteValue[];

type Scheduled = { readonly at: number };

type ScheduleWaiter = { readonly at: number; readonly resolve: () => void };

/** Sleeps until `at`; the alarm test only needs the committed wake, not a firing sleep. */
const Sleep = defineTask<{ at: number }, { phase: "wait" }, null>({
  name: "test.sleep",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "wait" }, context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** Completes as soon as it is scheduled, so `RivetAlarm` has real work to resume. */
const Once = defineTask<null, { phase: "run" }, number>({
  name: "test.once",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: (_task, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: 1 } }),
        context,
      ),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const makeRegistry = () => {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "test", tasks: [Sleep, Once] }));

  return registry;
};

interface FakeActor {
  readonly state: ActorState;
  /** A fresh activation over the same actor database, as an eviction and restart produces. */
  readonly reactivate: () => ActorState;
  readonly scheduled: ReadonlyArray<Scheduled>;
  readonly waitForSchedule: (at: number) => Effect.Effect<void>;
}

/**
 * A stand-in for a Rivet actor activation: `node:sqlite` behind the actor's
 * `ActorDatabase`, a scheduler that records what it was asked to fire, and
 * alchemy's own `makeDurableObjectState`, so the host drives the same
 * `DurableObjectState` the actor runtime provides.
 */
const makeActor = (): Effect.Effect<FakeActor> =>
  Effect.gen(function* () {
    const database = new DatabaseSync(":memory:");
    const scheduled: Scheduled[] = [];
    const waiters: ScheduleWaiter[] = [];
    let nextSchedule = 0;

    const db: ActorDatabase = {
      execute: <Row extends Record<string, unknown>>(query: string, ...args: unknown[]) =>
        Promise.resolve(
          // SAFETY: the fake stores only JSON text, safe integers, and null, so node:sqlite's rows match the actor's records.
          database.prepare(query).all(...bindable(args)) as Row[],
        ),
      transaction: (callback) => {
        database.exec("BEGIN");

        return callback(db).then(
          (result) => {
            database.exec("COMMIT");

            return result;
          },
          (error: Error) => {
            database.exec("ROLLBACK");
            throw error;
          },
        );
      },
    };

    const context: ActorContextLike = {
      key: ["conversation"],
      db,
      schedule: {
        at: (at) => {
          scheduled.push({ at });

          const pending = waiters.splice(0);

          for (const waiter of pending) {
            if (waiter.at === at) waiter.resolve();
            else waiters.push(waiter);
          }

          return Promise.resolve(`schedule-${nextSchedule++}`);
        },
        cancel: () => Promise.resolve(true),
      },
      waitUntil: () => undefined,
      keepAwake: (promise) => promise,
    };

    yield* Effect.promise(() => migrateStorage(db));

    return {
      state: makeDurableObjectState(context, activation(), sockets),
      reactivate: () => makeDurableObjectState(context, activation(), sockets),
      scheduled,
      waitForSchedule: (at) =>
        Arr.some(scheduled, (entry) => entry.at === at)
          ? Effect.void
          : Effect.callback((resume) => {
              waiters.push({ at, resolve: () => resume(Effect.void) });
            }),
    };
  });

/** Settle once the task graph no longer lists the task: terminal tasks leave the graph. */
const waitForTaskToLeave = (watch: TaskGraphWatch, task: TaskId): Effect.Effect<void> => {
  const done = (graph: TaskGraph) => graph.tasks[String(task)] === undefined;

  return Effect.callback((resume) => {
    const check = (graph: TaskGraph) => {
      if (!done(graph)) return;

      void watch.stop();
      resume(Effect.void);
    };

    watch.start((call) => {
      if (call.kind === "value") check(call.value);

      return Promise.resolve();
    });

    check(watch.value);
  });
};

const host = <A, E>(
  effect: Effect.Effect<A, E, AgentHost | DurableObjectState>,
  actor: FakeActor,
) => effect.pipe(Effect.provide(RivetHost), Effect.provideService(DurableObjectState, actor.state));

describe("RivetHost conformance", () => {
  for (const testCase of HostConformance.hostConformance()) {
    it.effect(testCase.name, () =>
      Effect.gen(function* () {
        const actor = yield* makeActor();

        yield* host(testCase.run, actor);
      }),
    );
  }
});

describe("RivetAgentSession", () => {
  it.effect("opens the host, the agent, and the alarm in one scope", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* RivetAgentSession(Assistant);

          yield* session.agent.submit({
            type: "write",
            entry: { kind: "app.note", data: { text: "session" } },
          });

          const entries = yield* session.agent.entries();
          expect(entries[0]?.kind).toBe("app.note");
        }).pipe(Effect.provideService(DurableObjectState, actor.state)),
      );
    }),
  );

  it.effect("closes the Harness when the session scope closes", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();

      const agent = yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* RivetAgentSession(Assistant);

          yield* session.agent.submit({
            type: "write",
            entry: { kind: "app.note", data: { text: "closing" } },
          });

          return session.agent;
        }).pipe(Effect.provideService(DurableObjectState, actor.state)),
      );

      const failure = yield* agent.entries().pipe(Effect.flip);
      expect(failure._tag).toBe("AgentRequestError");
    }),
  );
});

describe("RivetHost", () => {
  it.effect("shares one conversation and one durable transcript across acquires", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();

      yield* host(
        Effect.gen(function* () {
          const first = yield* PiDurable({ models });
          const second = yield* PiDurable({ models });

          expect(second.conversationId).toBe(first.conversationId);

          yield* first.submit({
            type: "write",
            entry: { kind: "app.note", data: { text: "hello" } },
          });

          const entries = yield* second.entries();
          expect(entries[0]?.kind).toBe("app.note");
          expect(entries[0]?.data).toStrictEqual({ text: "hello" });
        }),
        actor,
      );
    }),
  );

  it.effect("rejects a second, different definition on one actor", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();

      yield* host(
        Effect.gen(function* () {
          yield* PiDurable(Assistant);

          const failure = yield* PiDurable(Reviewer).pipe(Effect.flip);

          expect(failure._tag).toBe("AgentHostConflict");
          expect(failure.message).toContain('the agent "Reviewer"');
          expect(failure.message).toContain("Fix:");
        }),
        actor,
      );
    }),
  );

  it.effect("arms the actor's fallback while building the host, before any acquire", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();

      yield* Effect.void.pipe(
        Effect.provide(RivetHost),
        Effect.provideService(DurableObjectState, actor.state),
      );

      expect(actor.scheduled.length).toBeGreaterThan(0);
    }),
  );

  it.effect("does not schedule work when armed before an acquire", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();

      yield* host(
        Effect.gen(function* () {
          const agentHost = yield* AgentHost;
          const scheduledBefore = actor.scheduled.length;

          yield* agentHost.arm;

          expect(actor.scheduled.length).toBe(scheduledBefore);

          const agent = yield* PiDurable({ models });
          expect(agent.conversationId).toBeGreaterThan(0);
        }),
        actor,
      );
    }),
  );

  it.effect("clears the actor's alarm when the agent has no work", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();

      yield* host(Effect.asVoid(PiDurable({ models })), actor);

      const alarm = yield* actor.state.storage.getAlarm();
      expect(alarm).toBeNull();
    }),
  );

  it.effect("arms the actor's single alarm at the committed sleep", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();
      // oxlint-disable-next-line effecttsgo/global-date-in-effect -- the host arms wall-clock deadlines, so the test must read the same clock the host reads, not the TestClock `it.effect` provides.
      const started = Date.now();
      const at = started + 3_600_000;

      yield* host(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models, registry: makeRegistry() });
          const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

          yield* Effect.promise(() =>
            conversation.commit(
              (tx) => tx.createTask(Sleep, { at }, { ownership: { kind: "conversation" } }),
              BACKGROUND_CONTEXT,
            ),
          );
          yield* agent.resume;

          yield* actor.waitForSchedule(at);

          const alarm = yield* actor.state.storage.getAlarm();

          // The recovery heartbeat may replace the sleep's deadline with an
          // earlier one; the alarm is never later than the committed sleep.
          expect(alarm).toBeGreaterThan(started);
          expect(alarm).toBeLessThanOrEqual(at);
        }),
        actor,
      );
    }),
  );

  it.effect("resumes a pending task through the memoized host from RivetAlarm", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();
      const config = { models, registry: makeRegistry() };

      yield* host(
        Effect.gen(function* () {
          const agent = yield* PiDurable(config);
          const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

          const task = yield* Effect.promise(() =>
            conversation.commit(
              (tx) => tx.createTask(Once, null, { ownership: { kind: "conversation" } }),
              BACKGROUND_CONTEXT,
            ),
          );

          // A watch is a read: it cannot enable scheduling, so the task can only
          // leave the graph because `RivetAlarm` resumed it.
          const watch = yield* Effect.promise(() =>
            agent.harness.watchTaskGraph(BACKGROUND_CONTEXT),
          );

          yield* RivetAlarm(config);
          yield* waitForTaskToLeave(watch, task);

          // The task left the graph already; this read only reports its outcome.
          const settled = yield* Effect.promise(() =>
            agent.harness.waitForTask(task, BACKGROUND_CONTEXT),
          );

          expect(settled.state.outcome.status).toBe("completed");
        }),
        actor,
      );
    }),
  );

  it.effect(
    "reopens the conversation and re-arms committed work over the same actor database",
    () => {
      const config = { models, registry: makeRegistry() };
      // oxlint-disable-next-line effecttsgo/global-date -- the sleep deadline is a platform wall-clock value; the test only needs a future wake in the reopened host.
      const at = Date.now() + 3_600_000;

      return Effect.gen(function* () {
        const actor = yield* makeActor();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const session = yield* RivetAgentSession(config);

            yield* session.agent.submit({
              type: "write",
              entry: { kind: "app.note", data: { text: "survives" } },
            });

            const conversation = yield* Effect.promise(() =>
              session.agent.harness.root(BACKGROUND_CONTEXT),
            );

            yield* Effect.promise(() =>
              conversation.commit(
                (tx) => tx.createTask(Sleep, { at }, { ownership: { kind: "conversation" } }),
                BACKGROUND_CONTEXT,
              ),
            );
          }).pipe(Effect.provideService(DurableObjectState, actor.state)),
        );

        const restored = actor.reactivate();
        const scheduledBefore = actor.scheduled.length;

        yield* Effect.gen(function* () {
          const agent = yield* PiDurable(config);
          const entries = yield* agent.entries();

          expect(entries).toHaveLength(1);
          expect(entries[0]?.kind).toBe("app.note");
          expect(entries[0]?.data).toStrictEqual({ text: "survives" });

          yield* RivetAlarm(config);

          expect(actor.scheduled.length).toBeGreaterThan(scheduledBefore);

          const alarm = yield* restored.storage.getAlarm();

          // The recovery heartbeat may replace the sleep's deadline with an
          // earlier one; the reopened host is never later than the committed sleep.
          expect(alarm).toBeGreaterThan(0);
          expect(alarm).toBeLessThanOrEqual(at);
        }).pipe(Effect.provide(RivetHost), Effect.provideService(DurableObjectState, restored));
      });
    },
  );

  it.effect("keeps a closed host terminal when an alarm arrives", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();
      const config = { models, registry: makeRegistry() };

      yield* Effect.gen(function* () {
        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(RivetHost, scope);
        yield* PiDurable(config).pipe(Effect.provideContext(context));

        yield* Scope.close(scope, Exit.void);

        const failure = yield* RivetAlarm(config).pipe(Effect.flip);
        expect(failure._tag).toBe("AgentStartError");
        expect(failure.message).toContain("scope closed");
      }).pipe(Effect.provideService(DurableObjectState, actor.state));
    }),
  );

  it.effect("rejects an alarm when no host was built", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();

      const failure = yield* RivetAlarm({ models, registry: createRegistry() }).pipe(
        Effect.flip,
        Effect.provideService(DurableObjectState, actor.state),
      );

      expect(failure._tag).toBe("AgentStartError");
      expect(failure.message).toContain("RivetHost");
    }),
  );
});

describe("RivetAgentObject", () => {
  /** An app-owned socket: alchemy's actor socket shape, which the transport never accepted. */
  const appSocket = (closed: Array<number>): RivetWebSocket => ({
    tags: ["app"],
    send: () => Effect.void,
    close: (code = 0) =>
      Effect.sync(() => {
        closed.push(code);
      }),
    serializeAttachment: () => undefined,
    deserializeAttachment: () => null,
  });

  it.effect("opens one session and serves the actor's methods and fetch", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();

      const build = yield* RivetAgentObject(Assistant, {
        methods: (session) => ({
          note: (text: string) =>
            session.agent.submit({
              type: "write",
              entry: { kind: "app.note", data: { text } },
            }),
          entries: () => session.agent.entries(),
        }),
        fetch: (request) =>
          Effect.succeed(HttpServerResponse.jsonUnsafe({ path: new URL(request.url).pathname })),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const record = yield* Effect.provideService(build, DurableObjectState, actor.state);

          yield* record.note("runtime");

          const entries = yield* record.entries();

          expect(entries[0]?.kind).toBe("app.note");
          expect(entries[0]?.data).toStrictEqual({ text: "runtime" });

          if (record.fetch === undefined) throw new Error("the object served no fetch");

          const response = yield* Effect.scoped(
            record.fetch.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(new Request("https://agent.test/ping")),
              ),
              Effect.provideService(DurableObjectState, actor.state),
            ),
          );

          expect(response.status).toBe(200);

          if (record.alarm === undefined) throw new Error("the object served no alarm");

          // The actor runtime provides the state to every handler; the test does the
          // same for the alarm call.
          yield* record.alarm().pipe(Effect.provideService(DurableObjectState, actor.state));
        }),
      ).pipe(Effect.provide(RuntimeContext.phantom));
    }),
  );

  it.effect("leaves an app socket alone when the transport does not own it", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();
      const closed: Array<number> = [];
      const socket = appSocket(closed);

      const build = yield* RivetAgentObject(Assistant, { live: {} });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const record = yield* Effect.provideService(build, DurableObjectState, actor.state);

          if (
            record.webSocketMessage === undefined ||
            record.webSocketClose === undefined ||
            record.webSocketError === undefined
          ) {
            throw new Error("the actor served no WebSocket lifecycle handlers");
          }

          // The transport only closes sockets it accepted; an app's presence
          // socket shares the actor's socket API and must survive its events.
          yield* record
            .webSocketMessage(socket, "[]")
            .pipe(Effect.provideService(DurableObjectState, actor.state));
          yield* record
            .webSocketError(socket, new Error("dropped"))
            .pipe(Effect.provideService(DurableObjectState, actor.state));
          yield* record
            .webSocketClose(socket, 1000, "left", true)
            .pipe(Effect.provideService(DurableObjectState, actor.state));

          expect(closed).toStrictEqual([]);
        }),
      ).pipe(Effect.provide(RuntimeContext.phantom));
    }),
  );

  it.effect("forwards an app's socket lifecycle to its handlers", () =>
    Effect.gen(function* () {
      const actor = yield* makeActor();
      const seen: Array<string> = [];

      const build = yield* RivetAgentObject(Assistant, {
        live: {},
        socketHandlers: {
          message: (_socket, message) => {
            if (Predicate.isString(message)) seen.push(`message:${message}`);
          },
          close: (_socket, code, reason) =>
            Effect.sync(() => {
              seen.push(`close:${code}:${reason}`);
            }),
          error: () => {
            seen.push("error");
          },
        },
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const record = yield* Effect.provideService(build, DurableObjectState, actor.state);

          if (
            record.webSocketMessage === undefined ||
            record.webSocketClose === undefined ||
            record.webSocketError === undefined
          ) {
            throw new Error("the actor served no WebSocket lifecycle handlers");
          }

          const socket = appSocket([]);

          yield* record
            .webSocketMessage(socket, "presence")
            .pipe(Effect.provideService(DurableObjectState, actor.state));
          yield* record
            .webSocketError(socket, new Error("dropped"))
            .pipe(Effect.provideService(DurableObjectState, actor.state));
          yield* record
            .webSocketClose(socket, 1000, "left", true)
            .pipe(Effect.provideService(DurableObjectState, actor.state));

          expect(seen).toStrictEqual(["message:presence", "error", "close:1000:left"]);
        }),
      ).pipe(Effect.provide(RuntimeContext.phantom));
    }),
  );
});
