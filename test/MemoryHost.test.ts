import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  defineExtension,
  defineTask,
  type HarnessOptions,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HostConformance, MemoryHost, PiDurable } from "../src/index.ts";

const models = createModels();

const Sleep = defineTask<{ at: number }, { phase: "before" | "after" }, string>({
  name: "test.memory-sleep",
  version: 1,
  initial: () => ({ phase: "before" }),
  phases: {
    before: (task, runtime, context) =>
      runtime.sleepUntil(task.input.at, { phase: "after" }, context),
    after: (_task, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: "woke" } }),
        context,
      ),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const sleepRegistry = () => {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "memory-test", tasks: [Sleep] }));

  return registry;
};

const START = 1_000_000;

type RecordedTimer = {
  readonly callback: () => void;
  readonly delayMs: number;
  readonly deadline: number;
  readonly background: boolean;
};

const clock = { value: START };

const timers = new Map<() => void, RecordedTimer>();

const setTimer: NonNullable<HarnessOptions["setTimer"]> = (callback, delayMs, options) => {
  timers.set(callback, {
    callback,
    delayMs,
    deadline: clock.value + delayMs,
    background: options.background,
  });

  return () => void timers.delete(callback);
};

// The fake Harness timer is armed on the Harness's own scheduling, so the wait must yield a real
// macrotask; the TestClock must not move the fake clock the Harness reads.
// oxlint-disable-next-line effecttsgo/async-function -- the wait polls real macrotask progress, which an Effect loop on the TestClock cannot drive.
const waitForTimer = async (deadline: number): Promise<RecordedTimer> => {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const timer = Option.getOrUndefined(
      Arr.findFirst(
        Arr.fromIterable(timers.values()),
        (candidate) => candidate.deadline === deadline,
      ),
    );

    if (timer !== undefined) return timer;

    // oxlint-disable-next-line effecttsgo/global-timers, effecttsgo/new-promise -- the polling step is real time, not Harness time, so the fake Harness clock stays put.
    await new Promise((resolve) => setTimeout(resolve, 2));
  }

  throw new Error(
    "The Harness armed no timer for the sleeping task. Fix: call `agent.resume` after creating the task.",
  );
};

describe("MemoryHost", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("round-trips a passive write with no options", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });

        yield* agent.submit({
          type: "write",
          entry: { kind: "app.note", data: { text: "hello" } },
        });

        const entries = yield* agent.entries();
        expect(entries[0]?.kind).toBe("app.note");
        expect(entries[0]?.data).toStrictEqual({ text: "hello" });
      }),
    );
  });

  it.layer(MemoryHost({ now: () => clock.value, setTimer }), { buildPerTest: true })((it) => {
    it.effect("wakes a sleeping task from the fake clock's recorded timer", () =>
      Effect.gen(function* () {
        clock.value = START;
        timers.clear();

        const agent = yield* PiDurable({ models, registry: sleepRegistry() });
        const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));
        const deadline = START + 30_000;

        const task = yield* Effect.promise(() =>
          conversation.commit(
            (tx) => tx.createTask(Sleep, { at: deadline }, { ownership: { kind: "conversation" } }),
            BACKGROUND_CONTEXT,
          ),
        );

        yield* agent.resume;

        const timer = yield* Effect.promise(() => waitForTimer(deadline));
        expect(timer.delayMs).toBe(30_000);
        expect(timer.background).toBe(false);

        const wake = yield* agent.wake;

        expect(wake).toStrictEqual({ active: false, at: deadline });

        clock.value = deadline;
        timer.callback();

        const settled = yield* Effect.promise(() =>
          agent.harness.waitForTask(task, BACKGROUND_CONTEXT),
        );

        expect(settled.state.outcome).toStrictEqual({ status: "completed", result: "woke" });
      }),
    );
  });

  it.layer(MemoryHost({ readOnly: true }), { buildPerTest: true })((it) => {
    it.effect("rejects a write but still serves reads", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });

        const entries = yield* agent.entries();
        expect(entries).toStrictEqual([]);

        const failure = yield* agent
          .submit({ type: "write", entry: { kind: "app.note", data: { text: "no" } } })
          .pipe(Effect.flip);

        expect(failure._tag).toBe("AgentRequestError");
        expect(failure.message).toContain("Fix:");
      }),
    );
  });
});

describe("MemoryHost conformance", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    for (const testCase of HostConformance.hostConformance()) {
      it.effect(testCase.name, () => testCase.run);
    }
  });
});
