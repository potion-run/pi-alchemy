import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineTask,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Agent from "../src/Agent.ts";
import {
  agentAlarm,
  agentHostLayer,
  hostErrors,
  type AgentConfig,
  type AgentHostAlarm,
  type AgentHostPlatform,
  type HostFailpointLocation,
} from "../src/AgentHost.ts";
import {
  AgentHostConflict,
  AgentRequestError,
  AgentStartError,
  type AgentError,
} from "../src/Errors.ts";
import {
  PiDurable,
  toAgentConfig,
  type AgentHandle,
  type PiDurableInput,
} from "../src/PiDurable.ts";
import { sqliteDatabase } from "./fixtures/SqliteDatabase.ts";

const Sleep = defineTask<{ at: number }, { phase: "wait" }, null>({
  name: "seam.sleep",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "wait" }, context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const registry = () => {
  const installed = createRegistry();
  installed.install(defineExtension({ name: "seam", tasks: [Sleep] }));

  return installed;
};

const models = createModels();

const note = (text: string) => ({
  type: "write" as const,
  entry: { kind: "seam.note", data: { text } },
});

const startError = (what: string, cause: unknown) =>
  AgentStartError.make({
    message: `The seam test agent ${what}. The test platform rejected it. Fix: keep the platform's SQLite database open for the whole scenario.`,
    cause,
  });

/** A memory storage that counts the Harness close the host's scope performs. */
class CountingStorage extends MemoryStorage {
  closes = 0;

  override close(context: Parameters<MemoryStorage["close"]>[0]): Promise<void> {
    this.closes += 1;

    return super.close(context);
  }
}

const countingPlatform = (storage: CountingStorage): AgentHostPlatform => ({
  kind: "memory",
  openStorage: () => Promise.resolve(storage),
  alarm: {
    set: () => Promise.resolve(),
    get: () => Promise.resolve(null),
    delete: () => Promise.resolve(),
  },
  errors: hostErrors({
    platform: "Memory",
    open: "open the host once and keep its scope",
    storage: "memory storage",
    storageFix: "keep the test storage writable",
    alarmWriter: "test alarm",
    alarmFix: "stub the alarm",
    missingCause: "no host memo",
    closedCause: "closed host memo",
  }),
});

interface Seam {
  readonly database: DatabaseSync;
  readonly register: { at: Option.Option<number> };
  readonly aborted: string[];
  readonly abortedSignal: Deferred.Deferred<void>;
  readonly hits: HostFailpointLocation[];
  readonly failAt: { value: Option.Option<HostFailpointLocation> };
  readonly rejectWrites: { value: boolean };
  readonly wakeFailed: Deferred.Deferred<void>;
}

interface Activation {
  readonly agent: Effect.Effect<
    AgentHandle,
    AgentStartError | AgentHostConflict | AgentRequestError
  >;
  readonly alarm: Effect.Effect<void, AgentStartError | AgentHostConflict | AgentRequestError>;
  readonly close: Effect.Effect<void>;
}

const makeSeam = (): Seam => ({
  database: new DatabaseSync(":memory:"),
  register: { at: Option.none() },
  aborted: [],
  abortedSignal: Deferred.makeUnsafe<void>(),
  hits: [],
  failAt: { value: Option.none() },
  rejectWrites: { value: false },
  wakeFailed: Deferred.makeUnsafe<void>(),
});

const makePlatform = (seam: Seam, abort = true): AgentHostPlatform => {
  const alarm: AgentHostAlarm = {
    set: (at) => {
      if (seam.rejectWrites.value) return Promise.reject(new Error("setAlarm rejected"));

      seam.register.at = Option.some(at);

      return Promise.resolve();
    },
    get: () => Promise.resolve(Option.getOrNull(seam.register.at)),
    delete: () => {
      seam.register.at = Option.none();

      return Promise.resolve();
    },
  };

  if (abort) {
    alarm.abort = (reason = "") => {
      seam.aborted.push(reason);
      Deferred.doneUnsafe(seam.abortedSignal, Effect.void);
    };
  }

  return {
    kind: "memory",
    openStorage: () => SqliteStorage.open(sqliteDatabase(seam.database)),
    alarm,
    errors: {
      start: startError,
      alarm: (cause) => {
        Deferred.doneUnsafe(seam.wakeFailed, Effect.void);

        return AgentRequestError.make({
          message:
            "The seam test agent could not arm its alarm. The test register rejected the write. Fix: allow the register to accept the next write and fire the alarm again.",
          cause,
        });
      },
      wake: (cause) =>
        AgentRequestError.make({
          message:
            "The seam test agent could not read its wake. The Harness is closed. Fix: reopen the activation over the same database.",
          cause,
        }),
      resume: (cause) =>
        AgentRequestError.make({
          message:
            "The seam test agent could not resume. The Harness is closed. Fix: reopen the activation over the same database.",
          cause,
        }),
      missing: () =>
        AgentStartError.make({
          message:
            "The seam test alarm found no host. The activation's scope closed before its alarm. Fix: fire the alarm while the activation is open.",
          cause: new Error("No seam host memo"),
        }),
      closedHost: () =>
        AgentStartError.make({
          message:
            "The seam test host is closed. Its scope owns the Harness. Fix: build a new activation over the same database.",
          cause: new Error("Seam host memo closed"),
        }),
      closedRequest: () =>
        AgentRequestError.make({
          message:
            "The seam test host is closed. Its scope owns the Harness. Fix: build a new activation over the same database.",
          cause: new Error("Seam host memo closed"),
        }),
    },
    failpoint: (location) => {
      seam.hits.push(location);

      return Option.contains(seam.failAt.value, location)
        ? Effect.die(new Error(`Host failpoint: ${location}`))
        : Effect.void;
    },
  };
};

const activation = (
  seam: Seam,
  input: PiDurableInput,
  abort = true,
): Effect.Effect<Activation, AgentError> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const key = {};
    const platform = makePlatform(seam, abort);
    const context = yield* Layer.buildWithScope(agentHostLayer(key, platform), scope);
    const config: AgentConfig = toAgentConfig(input);

    return {
      agent: PiDurable(input).pipe(Effect.provideContext(context)),
      alarm: agentAlarm(key, platform, config),
      close: Scope.close(scope, Exit.void),
    };
  });

const crash = (effect: Effect.Effect<unknown, AgentError>) => effect.pipe(Effect.exit);

const config = { models, registry: registry() };

describe("agentHostLayer crash recovery", () => {
  it.effect("closes the Harness when root creation fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storage = new CountingStorage();
        const context = yield* Layer.build(agentHostLayer({}, countingPlatform(storage)));

        const failed = yield* PiDurable({
          models,
          registry: registry(),
          conversationCreated: () => {
            throw new Error("conversation hook failed");
          },
        }).pipe(Effect.provideContext(context), Effect.exit);

        expect(Exit.isFailure(failed)).toBe(true);
        expect(storage.closes).toBe(1);
      }),
    ),
  );

  it.effect("recovers a crash before the Harness opens on the next alarm", () =>
    Effect.gen(function* () {
      const seam = makeSeam();
      const first = yield* activation(seam, config);

      seam.failAt.value = Option.some("acquire:before-open");

      const crashed = yield* crash(first.agent);
      expect(Exit.isFailure(crashed)).toBe(true);

      yield* first.close;

      seam.failAt.value = Option.none();

      const second = yield* activation(seam, config);

      yield* second.alarm;

      const agent = yield* second.agent;
      const entries = yield* agent.entries();

      expect(entries).toStrictEqual([]);
      expect(seam.hits).toContain("acquire:after-fallback");
      expect(seam.hits).toContain("acquire:before-open");

      yield* second.close;
      seam.database.close();
    }),
  );

  it.effect("recovers a crash after the Harness opened", () =>
    Effect.gen(function* () {
      const seam = makeSeam();
      const first = yield* activation(seam, config);

      seam.failAt.value = Option.some("acquire:after-open");

      const crashed = yield* crash(first.agent);
      expect(Exit.isFailure(crashed)).toBe(true);

      yield* first.close;

      seam.failAt.value = Option.none();

      const second = yield* activation(seam, config);
      yield* second.alarm;

      const agent = yield* second.agent;

      const entries = yield* agent.entries();
      expect(entries).toStrictEqual([]);

      yield* second.close;
      seam.database.close();
    }),
  );

  it.effect("keeps committed work and does not duplicate it when alarms re-run after a crash", () =>
    Effect.gen(function* () {
      const seam = makeSeam();
      const first = yield* activation(seam, config);
      const agent = yield* first.agent;

      yield* agent.submit(note("survives"));

      const firstEntries = yield* agent.entries();
      expect(firstEntries).toHaveLength(1);

      yield* first.close;

      const second = yield* activation(seam, config);

      yield* second.alarm;
      yield* second.alarm;

      const reopened = yield* second.agent;
      const entries = yield* reopened.entries();

      expect(entries).toHaveLength(1);
      expect(entries[0]?.kind).toBe("seam.note");
      expect(entries[0]?.data).toStrictEqual({ text: "survives" });

      yield* second.close;
      seam.database.close();
    }),
  );

  it.effect("never admits the submission whose process died after the pre-work arm", () =>
    Effect.gen(function* () {
      const seam = makeSeam();
      const first = yield* activation(seam, config);
      const agent = yield* first.agent;

      seam.failAt.value = Option.some("arm:after-write");

      const crashed = yield* crash(agent.submit(note("never admitted")));
      expect(Exit.isFailure(crashed)).toBe(true);

      seam.failAt.value = Option.none();
      yield* first.close;

      const second = yield* activation(seam, config);
      yield* second.alarm;

      const reopened = yield* second.agent;

      const empty = yield* reopened.entries();
      expect(empty).toStrictEqual([]);

      yield* reopened.submit(note("admitted once"));

      const entries = yield* reopened.entries();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.data).toStrictEqual({ text: "admitted once" });

      yield* second.close;
      seam.database.close();
    }),
  );

  it.effect("re-arms the committed sleep when an alarm rebuilds the host", () => {
    const seam = makeSeam();
    // oxlint-disable-next-line effecttsgo/global-date -- the sleep deadline is a platform wall-clock value; the test needs a wake in the future, not the TestClock.
    const at = Date.now() + 3_600_000;

    return Effect.gen(function* () {
      const first = yield* activation(seam, config);
      const agent = yield* first.agent;

      const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

      yield* Effect.promise(() =>
        conversation.commit(
          (tx) => tx.createTask(Sleep, { at }, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        ),
      );

      yield* agent.resume;

      yield* first.close;

      const second = yield* activation(seam, config);
      yield* second.alarm;

      expect(Option.isSome(seam.register.at)).toBe(true);
      expect(Option.getOrThrow(seam.register.at)).toBeLessThanOrEqual(at);

      yield* second.close;
      seam.database.close();
    });
  });

  it.effect("reports a rejected onWake write and recovers on a later alarm", () => {
    const seam = makeSeam();
    // oxlint-disable-next-line effecttsgo/global-date -- the sleep deadline is a platform wall-clock value; the test only needs a wake change.
    const at = Date.now() + 3_600_000;

    return Effect.gen(function* () {
      const first = yield* activation(seam, config);
      const agent = yield* first.agent;
      const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

      seam.rejectWrites.value = true;

      yield* Effect.promise(() =>
        conversation.commit(
          (tx) => tx.createTask(Sleep, { at }, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        ),
      );

      yield* Deferred.await(seam.abortedSignal);

      expect(seam.aborted).toStrictEqual(["Alarm write failed"]);

      seam.rejectWrites.value = false;

      const reported = yield* crash(first.alarm);
      expect(Exit.isFailure(reported)).toBe(true);

      yield* first.alarm;

      yield* first.close;
      seam.database.close();
    });
  });

  it.effect("recovers a crashed turn without asking the model twice", () =>
    Effect.gen(function* () {
      const seam = makeSeam();
      const scripted = Agent.script([fauxAssistantMessage([fauxText("recovered")])]);

      const Scripted = Agent.define("SeamScripted", {
        models: scripted,
        agent: { model: { provider: "faux", modelId: "faux-1" } },
      });

      const first = yield* activation(seam, Scripted);

      yield* first.agent.pipe(Effect.flatMap((agent) => agent.ask("hello")));

      yield* first.close;

      const second = yield* activation(seam, Scripted);
      yield* second.alarm;
      yield* second.alarm;

      const agent = yield* second.agent;
      const entries = yield* agent.entries();
      const answers = Arr.filter(entries, (entry) => entry.kind === "pi.assistant");

      expect(answers).toHaveLength(1);
      expect(scripted.calls()).toBe(1);

      yield* scripted.assertExhausted;

      yield* second.close;
      seam.database.close();
    }),
  );

  it.effect("re-arms a fallback after a failed wake when the platform cannot abort", () =>
    Effect.gen(function* () {
      const seam = makeSeam();
      const first = yield* activation(seam, config, false);
      const agent = yield* first.agent;
      const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

      seam.register.at = Option.none();
      seam.rejectWrites.value = true;

      // oxlint-disable-next-line effecttsgo/global-date-in-effect -- the task deadline is a platform wall-clock value; the test only needs a future sleep.
      const at = Date.now() + 60_000;

      yield* Effect.promise(() =>
        conversation.commit(
          (tx) => tx.createTask(Sleep, { at }, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        ),
      );

      yield* Deferred.await(seam.wakeFailed);

      seam.rejectWrites.value = false;

      const failure = yield* first.alarm.pipe(Effect.flip);
      expect(failure._tag).toBe("AgentRequestError");
      expect(Option.isSome(seam.register.at)).toBe(true);

      yield* first.alarm;
      yield* first.close;
      seam.database.close();
    }),
  );
});
