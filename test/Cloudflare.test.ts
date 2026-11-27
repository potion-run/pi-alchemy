// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { DurableObjectSqliteStorage } from "@earendil-works/chord/sqlite/cloudflare";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTask } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Str from "effect/String";
import * as Agent from "../src/Agent.ts";
import { AgentHost } from "../src/AgentHost.ts";
import {
  CloudflareAgentSession,
  CloudflareAlarm,
  CloudflareHost,
  type AgentObjectState,
} from "../src/Cloudflare.ts";
import type { AgentHostConflict, AgentStartError } from "../src/Errors.ts";
import * as HostConformance from "../src/HostConformance.ts";
import { PiDurable } from "../src/PiDurable.ts";

const models = createModels();

const Assistant = Agent.define("Assistant", { models });

const Reviewer = Agent.define("Reviewer", { models });

type SqlValue = Exclude<Parameters<DurableObjectSqliteStorage["sql"]["exec"]>[1], undefined>;

/** What node:sqlite accepts as a bound value for this fake. */
type BindableValue = Exclude<SqlValue, ArrayBuffer> | Uint8Array;

/** What the fake stores, and therefore what its rows return. */
type ResultValue = Exclude<SqlValue, ArrayBuffer>;

type AlarmCall = { readonly kind: "set"; readonly at: number } | { readonly kind: "delete" };

type AlarmWaiter = {
  readonly matches: (call: AlarmCall) => boolean;
  readonly resolve: (call: AlarmCall) => void;
};

type DeferredAlarm = {
  readonly at: number;
  readonly resolve: () => void;
};

/**
 * A stand-in for a SQLite-backed Durable Object's storage. The SQL adapter is
 * the same one pi-durable's own tests use over `node:sqlite`; only the alarm
 * methods are added, because they are the platform half this host touches.
 */
const durableObjectStorage = (database: DatabaseSync): DurableObjectSqliteStorage => {
  const toNode = (value: SqlValue): BindableValue =>
    // oxlint-disable-next-line anti-slop/no-instanceof -- Durable Object SQL binds a BLOB as an `ArrayBuffer`; the fake mirrors the platform's own value contract.
    value instanceof ArrayBuffer ? new Uint8Array(value) : value;

  const cursor = (rows: Record<string, ResultValue>[]) => {
    let index = 0;

    return {
      next():
        | { readonly done?: false; readonly value: Record<string, SqlValue> }
        | { readonly done: true } {
        const value = rows[index++];

        return value === undefined ? { done: true } : { done: false, value };
      },
      toArray(): Record<string, SqlValue>[] {
        const remaining = rows.slice(index);
        index = rows.length;

        return remaining;
      },
    };
  };

  return {
    sql: {
      exec(query, ...bindings) {
        if (
          bindings.length === 0 &&
          Str.includes(";")(query) &&
          !Str.endsWith(";")(Str.trim(query))
        ) {
          database.exec(query);

          return cursor([]);
        }

        const statement = database.prepare(query);

        if (statement.columns().length === 0) {
          statement.run(...Arr.map(bindings, toNode));

          return cursor([]);
        }

        // SAFETY: these tests store only JSON text, safe integers, and null, so node:sqlite's rows already match Durable Object SQL's scalar values.
        const rows = statement.all(...Arr.map(bindings, toNode)) as Record<string, ResultValue>[];

        return cursor(rows);
      },
    },
    transaction(closure) {
      database.exec("BEGIN");

      return closure().then(
        (result) => {
          database.exec("COMMIT");

          return result;
        },
        (error) => {
          database.exec("ROLLBACK");
          throw error;
        },
      );
    },
  };
};

const makeState = () => {
  const database = new DatabaseSync(":memory:");
  const alarm = { value: Option.none<number>() };
  const calls: AlarmCall[] = [];
  const waiters: AlarmWaiter[] = [];
  const pending: DeferredAlarm[] = [];
  const pendingWaiters: Array<() => void> = [];
  const aborted: string[] = [];
  const abortWaiters: Array<() => void> = [];
  let deferredWrites = 0;
  let rejectAlarmWrites = false;

  const notifyPending = () => {
    for (const waiter of pendingWaiters.splice(0)) waiter();
  };

  const notifyAborted = () => {
    for (const waiter of abortWaiters.splice(0)) waiter();
  };

  const record = (call: AlarmCall) => {
    calls.push(call);
    const unmatched: AlarmWaiter[] = [];

    for (const waiter of waiters) {
      if (waiter.matches(call)) waiter.resolve(call);
      else unmatched.push(waiter);
    }

    waiters.length = 0;
    waiters.push(...unmatched);
  };

  const waitForCall = (matches: (call: AlarmCall) => boolean): Effect.Effect<AlarmCall> => {
    const seen = Option.getOrUndefined(Arr.findFirst(calls, matches));

    if (seen !== undefined) return Effect.succeed(seen);

    return Effect.callback((resume) => {
      waiters.push({ matches, resolve: (call) => resume(Effect.succeed(call)) });
    });
  };

  const waitForPending = (count: number): Effect.Effect<void> =>
    Effect.callback((resume) => {
      const check = () => {
        if (pending.length >= count) resume(Effect.void);
        else pendingWaiters.push(check);
      };

      check();
    });

  const waitForAbort = (): Effect.Effect<void> =>
    Effect.callback((resume) => {
      const check = () => {
        if (aborted.length > 0) resume(Effect.void);
        else abortWaiters.push(check);
      };

      check();
    });

  const storage: AgentObjectState["storage"] = {
    ...durableObjectStorage(database),
    setAlarm: (time) => {
      record({ kind: "set", at: time });

      if (rejectAlarmWrites) return Promise.reject(new Error("setAlarm rejected"));

      if (deferredWrites > 0) {
        deferredWrites -= 1;

        const deferred = Deferred.makeUnsafe<void>();
        pending.push({
          at: time,
          resolve: () => {
            alarm.value = Option.some(time);
            Deferred.doneUnsafe(deferred, Effect.void);
          },
        });
        notifyPending();

        return Effect.runPromise(deferred.pipe(Deferred.await));
      }

      alarm.value = Option.some(time);

      return Promise.resolve();
    },
    getAlarm: () => Promise.resolve(Option.getOrNull(alarm.value)),
    deleteAlarm: () => {
      alarm.value = Option.none();
      record({ kind: "delete" });

      return Promise.resolve();
    },
  };

  const state: AgentObjectState = {
    storage,
    abort: (reason = "") => {
      aborted.push(reason);
      notifyAborted();
    },
  };

  return {
    state,
    calls,
    waitForCall,
    pending,
    waitForPending,
    resolvePending: (index: number) => {
      pending[index]?.resolve();
    },
    deferNextAlarmWrite: () => {
      deferredWrites += 1;
    },
    rejectAlarmWrites: () => {
      rejectAlarmWrites = true;
    },
    aborted,
    waitForAbort,
  };
};

/** Sleeps until `at`; the alarm test only needs the committed `wake.at`, not a firing sleep. */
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

/** Completes as soon as it is scheduled, so `CloudflareAlarm` has real work to resume. */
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

describe("CloudflareHost conformance", () => {
  for (const testCase of HostConformance.hostConformance()) {
    it.effect(testCase.name, () => {
      const fake = makeState();

      return testCase.run.pipe(Effect.provide(CloudflareHost(fake.state)));
    });
  }
});

describe("CloudflareAgentSession", () => {
  it.effect("opens the host, the agent, and the alarm in one scope", () =>
    Effect.gen(function* () {
      const fake = makeState();

      const session = yield* CloudflareAgentSession(fake.state, {
        models,
        registry: createRegistry(),
      });

      yield* session.agent.submit({
        type: "write",
        entry: { kind: "app.note", data: { text: "session" } },
      });

      const entries = yield* session.agent.entries();
      expect(entries[0]?.kind).toBe("app.note");

      yield* session.alarm;
      expect(fake.calls.length).toBeGreaterThan(0);
    }),
  );

  it.effect("rejects an alarm carrying a different definition than the session", () =>
    Effect.gen(function* () {
      const fake = makeState();

      yield* CloudflareAgentSession(fake.state, Assistant);

      const failure = yield* CloudflareAlarm(fake.state, Reviewer).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentHostConflict");
      expect(failure.message).toContain("Fix:");
    }),
  );
});

describe("CloudflareHost", () => {
  it.effect("rejects a second, different definition on one object", () => {
    const fake = makeState();

    return Effect.gen(function* () {
      yield* PiDurable(Assistant);

      const failure = yield* PiDurable(Reviewer).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentHostConflict");
      expect(failure.message).toContain('the agent "Reviewer"');
      expect(failure.message).toContain("Fix:");
    }).pipe(Effect.provide(CloudflareHost(fake.state)));
  });

  it.effect("shares one conversation and one durable transcript across acquires", () => {
    const fake = makeState();

    return Effect.gen(function* () {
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
    }).pipe(Effect.provide(CloudflareHost(fake.state)));
  });

  it.effect("arms the object's single alarm at the earliest sleep", () => {
    const fake = makeState();
    // oxlint-disable-next-line effecttsgo/global-date -- the alarm is a platform wall-clock deadline, so the test uses the same clock the host and the Harness use, not the TestClock `it.effect` provides.
    const at = Date.now() + 3_600_000;

    return Effect.gen(function* () {
      const agent = yield* PiDurable({ models, registry: makeRegistry() });
      const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

      yield* Effect.promise(() =>
        conversation.commit(
          (tx) => tx.createTask(Sleep, { at }, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        ),
      );
      yield* agent.resume;

      const call = yield* fake.waitForCall(
        (candidate) => candidate.kind === "set" && candidate.at === at,
      );

      expect(call).toStrictEqual({ kind: "set", at });
    }).pipe(Effect.provide(CloudflareHost(fake.state)));
  });

  it.effect("deletes the alarm when the agent has no work", () => {
    const fake = makeState();

    return Effect.gen(function* () {
      yield* PiDurable({ models });

      const call = yield* fake.waitForCall((candidate) => candidate.kind === "delete");

      expect(call).toStrictEqual({ kind: "delete" });
    }).pipe(Effect.provide(CloudflareHost(fake.state)));
  });

  it.effect("resumes pending work through the memoized host from CloudflareAlarm", () => {
    const fake = makeState();
    const config = { models, registry: makeRegistry() };

    return Effect.gen(function* () {
      const agent = yield* PiDurable(config);
      const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

      const task = yield* Effect.promise(() =>
        conversation.commit(
          (tx) => tx.createTask(Once, null, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        ),
      );

      yield* CloudflareAlarm(fake.state, config);

      const settled = yield* Effect.promise(() =>
        agent.harness.waitForTask(task, BACKGROUND_CONTEXT),
      );

      expect(settled.state.outcome.status).toBe("completed");
    }).pipe(Effect.provide(CloudflareHost(fake.state)));
  });

  it.effect("closes the Harness when the host scope closes", () =>
    Effect.gen(function* () {
      const fake = makeState();
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(CloudflareHost(fake.state), scope);
      const agent = yield* PiDurable({ models }).pipe(Effect.provideContext(context));

      yield* Scope.close(scope, Exit.void);

      const failure = yield* agent.entries().pipe(Effect.flip);
      expect(failure._tag).toBe("AgentRequestError");
    }),
  );

  it.effect("keeps the Harness open until the last host scope over one object closes", () =>
    Effect.gen(function* () {
      const fake = makeState();
      const first = yield* Scope.make();
      const second = yield* Scope.make();

      const firstContext = yield* Layer.buildWithScope(CloudflareHost(fake.state), first);
      const secondContext = yield* Layer.buildWithScope(CloudflareHost(fake.state), second);

      const firstAgent = yield* PiDurable({ models }).pipe(Effect.provideContext(firstContext));

      yield* Scope.close(first, Exit.void);

      const secondAgent = yield* PiDurable({ models }).pipe(Effect.provideContext(secondContext));

      yield* secondAgent.submit({
        type: "write",
        entry: { kind: "app.note", data: { text: "shared" } },
      });

      const entries = yield* secondAgent.entries();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.data).toStrictEqual({ text: "shared" });

      // The first scope released only its claim; the second still owns the Harness.
      expect(firstAgent.conversationId).toBe(secondAgent.conversationId);

      yield* Scope.close(second, Exit.void);

      const failure = yield* secondAgent.entries().pipe(Effect.flip);
      expect(failure._tag).toBe("AgentRequestError");
    }),
  );

  it.effect(
    "fails an acquire that outlives the host scope instead of returning a closed Harness",
    () =>
      Effect.gen(function* () {
        const fake = makeState();
        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(CloudflareHost(fake.state), scope);

        fake.deferNextAlarmWrite();

        const fiber = yield* Effect.forkChild(
          PiDurable({ models }).pipe(Effect.provideContext(context)),
        );

        yield* fake.waitForPending(1);
        yield* Scope.close(scope, Exit.void);
        fake.resolvePending(0);

        const exit = yield* Fiber.await(fiber);

        expect(Exit.isFailure(exit)).toBe(true);

        if (!Exit.isFailure(exit)) throw new Error("expected the acquire to fail");

        const failure = Cause.findErrorOption<AgentStartError | AgentHostConflict>(exit.cause);

        if (Option.isNone(failure)) throw new Error("expected a typed failure");

        expect(failure.value._tag).toBe("AgentStartError");
        expect(failure.value.message).toContain("closed");
      }),
  );

  it.effect("refuses to arm after the host scope closes", () =>
    Effect.gen(function* () {
      const fake = makeState();
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(CloudflareHost(fake.state), scope);
      const host = yield* AgentHost.pipe(Effect.provideContext(context));

      yield* Scope.close(scope, Exit.void);

      const failure = yield* host.arm.pipe(Effect.flip);

      expect(failure._tag).toBe("AgentRequestError");
      expect(failure.message).toContain("closed");
    }),
  );

  it.effect("arms the fallback while building the host, before any acquire", () => {
    const fake = makeState();
    // oxlint-disable-next-line effecttsgo/global-date -- the fallback is a platform wall-clock deadline, so the test reads the same clock the host writes into the alarm.
    const started = Date.now();

    return Effect.gen(function* () {
      yield* Effect.void.pipe(Effect.provide(CloudflareHost(fake.state)));

      const call = yield* fake.waitForCall(
        (candidate) =>
          candidate.kind === "set" &&
          candidate.at >= started + 60_000 &&
          candidate.at <= started + 60_001,
      );

      expect(call.kind).toBe("set");
    });
  });

  it.effect("does not open a Harness when armed before an acquire", () => {
    const fake = makeState();

    return Effect.gen(function* () {
      const host = yield* AgentHost;
      const callsBefore = fake.calls.length;

      yield* host.arm;

      expect(fake.calls.length).toBe(callsBefore);

      const agent = yield* PiDurable({ models });
      expect(agent.conversationId).toBeTypeOf("number");
    }).pipe(Effect.provide(CloudflareHost(fake.state)));
  });

  it.effect("clears the recovery heartbeat when an alarm finds no work", () => {
    const fake = makeState();
    const config = { models, registry: makeRegistry() };

    return Effect.gen(function* () {
      yield* PiDurable(config);
      yield* CloudflareAlarm(fake.state, config);

      const alarm = yield* Effect.promise(() => fake.state.storage.getAlarm());
      expect(alarm).toBeNull();
    }).pipe(Effect.provide(CloudflareHost(fake.state)));
  });

  it.effect("aborts and records a typed failure when an onWake alarm write rejects", () => {
    const fake = makeState();
    const config = { models, registry: makeRegistry() };
    // oxlint-disable-next-line effecttsgo/global-date -- the sleep deadline is a platform wall-clock value; this test only needs the onWake write it triggers.
    const at = Date.now() + 3_600_000;

    return Effect.gen(function* () {
      const agent = yield* PiDurable(config);
      const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

      fake.rejectAlarmWrites();

      yield* Effect.promise(() =>
        conversation.commit(
          (tx) => tx.createTask(Sleep, { at }, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        ),
      );

      yield* fake.waitForAbort();

      expect(fake.aborted).toStrictEqual(["Alarm write failed"]);

      const failure = yield* CloudflareAlarm(fake.state, config).pipe(Effect.flip);
      expect(failure._tag).toBe("AgentRequestError");
      expect(failure.message).toContain("could not arm its alarm");
    }).pipe(Effect.provide(CloudflareHost(fake.state)));
  });

  it.effect(
    "reopens the conversation and re-arms committed work over the same object state",
    () => {
      const fake = makeState();
      const config = { models, registry: makeRegistry() };
      // oxlint-disable-next-line effecttsgo/global-date -- the sleep deadline is a platform wall-clock value; the test only needs a future wake in the reopened host.
      const at = Date.now() + 3_600_000;

      return Effect.gen(function* () {
        const first = yield* Scope.make();
        const firstContext = yield* Layer.buildWithScope(CloudflareHost(fake.state), first);
        const agent = yield* PiDurable(config).pipe(Effect.provideContext(firstContext));

        yield* agent.submit({
          type: "write",
          entry: { kind: "app.note", data: { text: "survives" } },
        });

        const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

        yield* Effect.promise(() =>
          conversation.commit(
            (tx) => tx.createTask(Sleep, { at }, { ownership: { kind: "conversation" } }),
            BACKGROUND_CONTEXT,
          ),
        );

        yield* Scope.close(first, Exit.void);

        const second = yield* Scope.make();
        const secondContext = yield* Layer.buildWithScope(CloudflareHost(fake.state), second);
        yield* Effect.addFinalizer(() => Scope.close(second, Exit.void));

        const reopened = yield* PiDurable(config).pipe(Effect.provideContext(secondContext));
        const entries = yield* reopened.entries();

        expect(entries).toHaveLength(1);
        expect(entries[0]?.kind).toBe("app.note");
        expect(entries[0]?.data).toStrictEqual({ text: "survives" });

        yield* CloudflareAlarm(fake.state, config);

        const alarm = yield* Effect.promise(() => fake.state.storage.getAlarm());

        // The recovery heartbeat may replace the sleep's deadline with an
        // earlier one; the reopened host is never later than the committed sleep.
        expect(alarm).toBeGreaterThan(0);
        expect(alarm).toBeLessThanOrEqual(at);
      });
    },
  );

  it.effect("rejects an alarm when no host layer was built", () => {
    const fake = makeState();

    return Effect.gen(function* () {
      const failure = yield* CloudflareAlarm(fake.state, {
        models,
        registry: makeRegistry(),
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentStartError");
      expect(failure.message).toContain("CloudflareHost(ctx)");
      expect(failure.message).toContain("constructor");
    });
  });

  it.effect("keeps a closed host terminal when an alarm arrives", () => {
    const fake = makeState();
    const config = { models, registry: makeRegistry() };

    return Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(CloudflareHost(fake.state), scope);
      yield* PiDurable(config).pipe(Effect.provideContext(context));

      yield* Scope.close(scope, Exit.void);

      const failure = yield* CloudflareAlarm(fake.state, config).pipe(Effect.flip);
      expect(failure._tag).toBe("AgentStartError");
      expect(failure.message).toContain("scope closed");
    });
  });

  it.effect("accepts an Effect-native state and keys its memo by the raw state", () => {
    const fake = makeState();
    const config = { models, registry: makeRegistry() };

    return Effect.gen(function* () {
      const agent = yield* PiDurable(config);

      yield* agent.submit({
        type: "write",
        entry: { kind: "app.note", data: { text: "native" } },
      });

      const entries = yield* agent.entries();
      expect(entries[0]?.kind).toBe("app.note");

      yield* CloudflareAlarm(fake.state, config);
    }).pipe(Effect.provide(CloudflareHost({ raw: fake.state })));
  });

  it.effect("serializes alarm writes so a late set cannot restore an older wake", () => {
    const fake = makeState();
    const config = { models, registry: makeRegistry() };
    // oxlint-disable-next-line effecttsgo/global-date -- the sleep deadlines are platform wall-clock values; the test needs two distinct alarm times, not the TestClock.
    const firstAt = Date.now() + 10_000;
    // oxlint-disable-next-line effecttsgo/global-date -- the second sleep moves the earliest wake earlier, so its absolute alarm must differ from the first.
    const secondAt = Date.now() + 5_000;

    return Effect.gen(function* () {
      const agent = yield* PiDurable(config);
      const host = yield* AgentHost;
      const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

      yield* Effect.promise(() =>
        conversation.commit(
          (tx) => tx.createTask(Sleep, { at: firstAt }, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        ),
      );
      yield* Effect.sync(() => agent.harness.resume());
      yield* fake.waitForCall((candidate) => candidate.kind === "set" && candidate.at === firstAt);

      fake.deferNextAlarmWrite();
      const first = yield* Effect.forkChild(host.arm);

      yield* fake.waitForPending(1);
      expect(fake.pending[0]?.at).toBe(firstAt);

      yield* Effect.promise(() =>
        conversation.commit(
          (tx) => tx.createTask(Sleep, { at: secondAt }, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        ),
      );
      yield* Effect.sync(() => agent.harness.resume());

      const callsBeforeSecondArm = fake.calls.length;
      const second = yield* Effect.forkChild(host.arm);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      expect(fake.calls.length).toBe(callsBeforeSecondArm);

      fake.resolvePending(0);

      yield* Fiber.join(first);
      yield* Fiber.join(second);

      const stored = yield* Effect.promise(() => fake.state.storage.getAlarm());
      expect(stored).toBe(secondAt);
    }).pipe(Effect.provide(CloudflareHost(fake.state)));
  });
});

/** `setAlarm` deadlines, in the order the host wrote them. */
const setTimes = (calls: ReadonlyArray<AlarmCall>): ReadonlyArray<number> =>
  Arr.flatMap(calls, (call) => (call.kind === "set" ? [call.at] : []));

/** A sleep no sooner than the recovery heartbeat, so the fallback can never be the earliest deadline. */
const sleepOffsets = Arbitrary.schema(
  Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 60_000, maximum: 604_800_000 }))),
);

describe("CloudflareHost alarm deadlines", () => {
  it.effect("arms every committed sleep and never books a deadline in the past", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        sleepOffsets,
        (offset) => {
          const fake = makeState();
          // oxlint-disable-next-line effecttsgo/global-date -- the alarm is a platform wall-clock deadline, so the property reads the clock the host and the Harness read.
          const now = Date.now();
          const at = now + offset;

          return Effect.scoped(
            Effect.gen(function* () {
              const agent = yield* PiDurable({ models, registry: makeRegistry() });

              const conversation = yield* Effect.promise(() =>
                agent.harness.root(BACKGROUND_CONTEXT),
              );

              yield* Effect.promise(() =>
                conversation.commit(
                  (tx) => tx.createTask(Sleep, { at }, { ownership: { kind: "conversation" } }),
                  BACKGROUND_CONTEXT,
                ),
              );
              yield* agent.resume;

              const written = setTimes(fake.calls);

              return (
                Arr.some(written, (deadline) => deadline <= at) &&
                Arr.every(written, (deadline) => deadline > now)
              );
            }).pipe(Effect.provide(CloudflareHost(fake.state))),
          );
        },
        { runs: 8, seed: "alarm writes the committed sleep" },
      );

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );
});
