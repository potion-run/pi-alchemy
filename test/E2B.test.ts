import type { CreateSandboxOptions } from "@alchemy.run/e2b";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ExecutionEnv, FileChange } from "@earendil-works/pi-durable/env";
import { createEnvConformance, createExpectAssertions } from "@earendil-works/pi-durable/testing";
import { describe, expect, it } from "@effect/vitest";
import { type BaseRuntimeContext, RuntimeContext } from "alchemy/RuntimeContext";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as S from "effect/String";
import {
  CONVERSATION_METADATA_KEY,
  envOf,
  type SandboxEnvError,
  type SandboxClient,
  type SandboxEntry,
  type SandboxEnvOptions,
  type SandboxChild,
  type SandboxExecResult,
  type SandboxFailure,
  type SandboxFiles,
  type SandboxHandle,
  type SandboxOutput,
  type SandboxWatchEvent,
} from "../src/E2B.ts";

type FakeNode =
  | { readonly kind: "file"; readonly bytes: Uint8Array }
  | { readonly kind: "directory" };

interface FakeSandbox {
  readonly id: string;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- the fake stores the peer's `SandboxMetadata` verbatim, whose absent values are `undefined`; `Option` would stop it matching the create options the client receives.
  readonly metadata: Readonly<Record<string, string | undefined>>;
  readonly files: Map<string, FakeNode>;
}

interface FakeStart {
  readonly command: string | readonly string[];
  readonly cwd: string;
  readonly emit: (chunk: SandboxOutput) => void;
  readonly end: (result: SandboxExecResult) => void;
  readonly fail: (failure: SandboxFailure) => void;
}

interface FakeE2B {
  readonly client: SandboxClient;
  readonly sandboxes: Map<string, FakeSandbox>;
  readonly creates: Array<CreateSandboxOptions>;
  readonly connects: string[];
  readonly commands: Array<{ readonly command: string | readonly string[]; readonly cwd: string }>;
  readonly starts: FakeStart[];
  readonly manual: { value: boolean };
  readonly manualWatch: { value: boolean };
  readonly defect: { value: boolean };
  readonly watches: Array<{
    readonly path: string;
    readonly recursive: boolean;
    readonly emit: (event: SandboxWatchEvent) => void;
    readonly fail: (failure: SandboxFailure) => void;
    readonly end: () => void;
  }>;
}

class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>()(
  "NotFound",
  {
    message: Schema.String,
  },
) {}

class SandboxRefused extends Schema.TaggedError<
  SandboxRefused,
  { readonly brand: unique symbol }
>()("SandboxRefused", { message: Schema.String }) {}

const sandboxFailure = (path: string): SandboxFailure =>
  NotFound.make({ message: `no such entry: ${path}` });

const nameOf = (path: string): string =>
  Option.match(S.lastIndexOf("/")(path), {
    onNone: () => path,
    onSome: (index) => S.slice(index + 1)(path),
  });

const entryOf = (path: string, node: FakeNode): SandboxEntry => ({
  path,
  name: nameOf(path),
  type: node.kind === "directory" ? "FILE_TYPE_DIRECTORY" : "FILE_TYPE_FILE",
  size: node.kind === "directory" ? "0" : String(node.bytes.length),
  isSymlink: false,
});

const parentOf = (path: string): string =>
  Option.match(S.lastIndexOf("/")(path), {
    onNone: () => "/",
    onSome: (index) => (index <= 0 ? "/" : S.slice(0, index)(path)),
  });

const withParents = (files: Map<string, FakeNode>, path: string): Map<string, FakeNode> => {
  const parent = parentOf(path);

  if (parent === "/" || files.has(parent)) return files;

  files.set(parent, { kind: "directory" });

  return withParents(files, parent);
};

const childrenOf = (sandbox: FakeSandbox, path: string): ReadonlyArray<SandboxEntry> => {
  const prefix = path === "/" ? "/" : `${path}/`;

  return Arr.flatMap([...sandbox.files.entries()], ([candidate, node]) => {
    if (candidate === path || !S.startsWith(prefix)(candidate)) return [];

    const relative = S.slice(prefix.length)(candidate);

    return S.includes("/")(relative) ? [] : [entryOf(candidate, node)];
  });
};

const filesOf = (
  sandbox: FakeSandbox,
  watches: FakeE2B["watches"],
  manualWatch: FakeE2B["manualWatch"],
  defect: FakeE2B["defect"],
): SandboxFiles => ({
  read: (path) => {
    if (defect.value) return Effect.die(`the fake could not read ${path}`);

    const node = sandbox.files.get(path);

    if (node === undefined) return Effect.fail(sandboxFailure(path));

    if (node.kind === "directory") {
      return Effect.fail(SandboxRefused.make({ message: `${path} is a directory` }));
    }

    return Effect.succeed(node.bytes);
  },
  write: (path, data) => {
    const bytes = Predicate.isString(data) ? new TextEncoder().encode(data) : data;

    withParents(sandbox.files, path).set(path, { kind: "file", bytes });

    return Effect.void;
  },
  list: (path) => {
    if (!sandbox.files.has(path)) return Effect.fail(sandboxFailure(path));

    return Effect.succeed(childrenOf(sandbox, path));
  },
  stat: (path) => {
    const node = sandbox.files.get(path);

    return node === undefined
      ? Effect.fail(sandboxFailure(path))
      : Effect.succeed(entryOf(path, node));
  },
  remove: (path) => {
    if (!sandbox.files.has(path)) return Effect.fail(sandboxFailure(path));

    for (const candidate of sandbox.files.keys()) {
      if (candidate === path || S.startsWith(`${path}/`)(candidate))
        sandbox.files.delete(candidate);
    }

    return Effect.void;
  },
  makeDir: (path) => {
    withParents(sandbox.files, path).set(path, { kind: "directory" });

    return Effect.void;
  },
  move: (source, destination) => {
    const node = sandbox.files.get(source);

    if (node === undefined) return Effect.fail(sandboxFailure(source));

    // Snapshot the keys: the renames below insert entries, and a live cursor would visit them again.
    for (const candidate of Arr.fromIterable(sandbox.files.keys())) {
      if (candidate !== source && !S.startsWith(`${source}/`)(candidate)) continue;

      const moved = sandbox.files.get(candidate);

      if (moved === undefined) continue;

      sandbox.files.delete(candidate);
      sandbox.files.set(`${destination}${S.slice(source.length)(candidate)}`, moved);
    }

    return Effect.succeed(entryOf(destination, node));
  },
  watch: (path, options) => {
    const queue = Effect.runSync(Queue.unbounded<SandboxWatchEvent, SandboxFailure>());

    watches.push({
      path,
      recursive: options?.recursive === true,
      emit: (event) => {
        Queue.offerUnsafe(queue, event);
      },
      fail: (failure) => {
        Queue.failCauseUnsafe(queue, Cause.fail(failure));
      },
      end: () => {
        Queue.endUnsafe(queue);
      },
    });

    if (!manualWatch.value) {
      // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the fake emits E2B's structural watch event literal; importing the peer's event classes would pull the platform package into the fake.
      Queue.offerUnsafe(queue, { _tag: "Start" });
    }

    return Stream.fromQueue(queue);
  },
});

const handleOf = (
  sandbox: FakeSandbox,
  commands: FakeE2B["commands"],
  starts: FakeE2B["starts"],
  manual: FakeE2B["manual"],
  manualWatch: FakeE2B["manualWatch"],
  defect: FakeE2B["defect"],
  watches: FakeE2B["watches"],
): SandboxHandle => ({
  sandboxId: sandbox.id,
  files: filesOf(sandbox, watches, manualWatch, defect),
  start: (command, options) =>
    Effect.sync((): SandboxChild => {
      const cwd = options?.cwd ?? "";
      const queue = Effect.runSync(Queue.unbounded<SandboxOutput, SandboxFailure>());
      const exited = Deferred.makeUnsafe<SandboxExecResult, SandboxFailure>();
      const encoder = new TextEncoder();
      const line = Predicate.isString(command) ? command : Arr.join(" ")(command);
      const text = `ran: ${line}\n`;

      commands.push({ command, cwd });

      const settle = (result: SandboxExecResult) => {
        Queue.endUnsafe(queue);
        Deferred.doneUnsafe(exited, Effect.succeed(result));
      };

      const start: FakeStart = {
        command,
        cwd,
        emit: (chunk) => {
          Queue.offerUnsafe(queue, chunk);
        },
        end: settle,
        fail: (failure) => {
          Queue.failCauseUnsafe(queue, Cause.fail(failure));
          Deferred.doneUnsafe(exited, Effect.fail(failure));
        },
      };

      starts.push(start);

      if (!manual.value) {
        Queue.offerUnsafe(queue, { fd: "stdout", data: encoder.encode(text) });
        settle({ exitCode: 0, stdout: text, stderr: "" });
      }

      return {
        output: Stream.fromQueue(queue),
        kill: () =>
          Effect.sync(() => {
            settle({ exitCode: 137, stdout: "", stderr: "" });
          }),
        wait: Deferred.await(exited),
      };
    }),
});

const makeFakeE2B = (): FakeE2B => {
  const sandboxes = new Map<string, FakeSandbox>();
  const creates: FakeE2B["creates"] = [];
  const connects: string[] = [];
  const commands: FakeE2B["commands"] = [];
  const starts: FakeE2B["starts"] = [];
  const manual = { value: false };
  const manualWatch = { value: false };
  const defect = { value: false };
  const watches: FakeE2B["watches"] = [];
  let next = 0;

  const client: SandboxClient = {
    create: (options) => {
      next += 1;

      const sandbox: FakeSandbox = {
        id: `sandbox-${next}`,
        metadata: options?.metadata ?? {},
        files: new Map([["/", { kind: "directory" }]]),
      };

      sandboxes.set(sandbox.id, sandbox);
      creates.push(options ?? {});

      return Effect.succeed(
        handleOf(sandbox, commands, starts, manual, manualWatch, defect, watches),
      );
    },
    connect: (sandboxId) => {
      connects.push(sandboxId);

      const sandbox = sandboxes.get(sandboxId);

      return sandbox === undefined
        ? Effect.fail(sandboxFailure(sandboxId))
        : Effect.succeed(handleOf(sandbox, commands, starts, manual, manualWatch, defect, watches));
    },
    list: (options) =>
      Effect.succeed(
        Arr.flatMap([...sandboxes.values()], (sandbox) => {
          const wanted = options?.metadata;

          const matches =
            wanted === undefined ||
            Arr.every(Record.toEntries(wanted), ([key, value]) => sandbox.metadata[key] === value);

          return matches ? [{ sandboxID: sandbox.id }] : [];
        }),
      ),
  };

  return {
    client,
    sandboxes,
    creates,
    connects,
    commands,
    starts,
    manual,
    manualWatch,
    defect,
    watches,
  };
};

const testRuntimeContext: BaseRuntimeContext = {
  Type: "test",
  id: "test",
  env: {},
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
};

const TestRuntime = Layer.succeed(RuntimeContext, testRuntimeContext);

// SAFETY: ConversationId is a number branded at compile time only; the test needs two distinct identities.
const alice = 1 as ConversationId;

// SAFETY: ConversationId is a number branded at compile time only; the test needs two distinct identities.
const bob = 2 as ConversationId;

const builtFor = (
  client: SandboxClient,
  conversationId: ConversationId,
  options?: SandboxEnvOptions,
): Effect.Effect<ExecutionEnv, SandboxEnvError, RuntimeContext> =>
  envOf(client, options).pipe(
    Effect.flatMap((env) => Effect.promise(() => env({ conversationId }, BACKGROUND_CONTEXT))),
  );

const aborting = () => {
  const controller = new AbortController();

  return {
    context: withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
    abort: () => controller.abort(),
  };
};

describe("E2B envOf", () => {
  it.effect("runs the conversation's shell inside its sandbox", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);
      const output: string[] = [];

      const result = yield* Effect.promise(() =>
        env.exec("echo hi", { onOutput: (text) => output.push(text) }, BACKGROUND_CONTEXT),
      );

      expect(result).toStrictEqual({ ok: true, value: { exitCode: 0 } });
      expect(output).toStrictEqual(["ran: echo hi\n"]);
      expect(fake.commands).toStrictEqual([{ command: "echo hi", cwd: "/home/user" }]);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("reads back what it writes, and reports a missing file as not_found", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);

      const written = yield* Effect.promise(() =>
        env.writeFile("/home/user/note.txt", "hello", BACKGROUND_CONTEXT),
      );

      const read = yield* Effect.promise(() => env.readTextFile("note.txt", BACKGROUND_CONTEXT));
      const info = yield* Effect.promise(() => env.fileInfo("note.txt", BACKGROUND_CONTEXT));

      const missing = yield* Effect.promise(() =>
        env.readTextFile("/home/user/absent.txt", BACKGROUND_CONTEXT),
      );

      expect(written.ok).toBe(true);
      expect(read).toStrictEqual({ ok: true, value: "hello" });
      expect(info.ok && info.value.kind).toBe("file");
      expect(info.ok && info.value.size).toBe(5);
      expect(missing.ok).toBe(false);

      if (missing.ok) throw new Error("expected the missing file to fail");

      expect(missing.error.code).toBe("not_found");
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("appends to and truncates a file through one sandbox", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);

      yield* Effect.promise(() => env.writeFile("/home/user/log.txt", "ab", BACKGROUND_CONTEXT));
      yield* Effect.promise(() => env.appendFile("/home/user/log.txt", "cd", BACKGROUND_CONTEXT));
      yield* Effect.promise(() => env.truncateFile("/home/user/log.txt", 3, BACKGROUND_CONTEXT));

      const read = yield* Effect.promise(() =>
        env.readTextFile("/home/user/log.txt", BACKGROUND_CONTEXT),
      );

      expect(read).toStrictEqual({ ok: true, value: "abc" });
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("boots one sandbox per conversation and reuses it within the process", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* envOf(fake.client);
      const first = yield* Effect.promise(() => env({ conversationId: alice }, BACKGROUND_CONTEXT));
      const second = yield* Effect.promise(() => env({ conversationId: bob }, BACKGROUND_CONTEXT));
      const again = yield* Effect.promise(() => env({ conversationId: alice }, BACKGROUND_CONTEXT));

      expect(first.id).not.toBe(second.id);
      expect(again.id).toBe(first.id);
      expect(fake.creates).toHaveLength(2);
      expect(fake.connects).toStrictEqual([]);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("finds a conversation's sandbox by its tag after a restart", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const first = yield* builtFor(fake.client, alice);
      const restarted = yield* builtFor(fake.client, alice);
      const other = yield* builtFor(fake.client, bob);

      expect(restarted.id).toBe(first.id);
      expect(other.id).not.toBe(first.id);
      expect(fake.creates).toHaveLength(2);
      expect(fake.connects).toStrictEqual(["sandbox-1"]);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("passes create options through and stamps the conversation tag", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();

      yield* builtFor(fake.client, alice, {
        create: { timeout: 1800, autoPause: true, metadata: { app: "review" } },
      });

      expect(fake.creates).toStrictEqual([
        {
          timeout: 1800,
          autoPause: true,
          metadata: { app: "review", [CONVERSATION_METADATA_KEY]: "1" },
        },
      ]);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("rejects a metadata key the adapter owns", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();

      const failure = yield* Effect.flip(
        envOf(fake.client, {
          create: { metadata: { [CONVERSATION_METADATA_KEY]: "someone-else" } },
        }),
      );

      expect(failure._tag).toBe("SandboxEnvError");
      expect(failure.message).toContain(CONVERSATION_METADATA_KEY);
      expect(failure.message).toContain("Fix:");
      expect(fake.creates).toStrictEqual([]);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("spills output past the thresholds to a sandbox file", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);

      const result = yield* Effect.promise(() =>
        env.exec("echo hi", { spill: { afterBytes: 1, afterLines: 100 } }, BACKGROUND_CONTEXT),
      );

      if (!result.ok) throw new Error("expected the command to run");

      const spillPath = result.value.spillPath;

      if (spillPath === undefined) throw new Error("expected a spill file");

      const spilled = yield* Effect.promise(() => env.readTextFile(spillPath, BACKGROUND_CONTEXT));

      expect(spilled).toStrictEqual({ ok: true, value: "ran: echo hi\n" });
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("watches files with E2B's native watch and stops delivering after stop", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);
      const changes: FileChange[] = [];

      yield* Effect.promise(() => env.createDir("notes", undefined, BACKGROUND_CONTEXT));

      const watched = yield* Effect.promise(() =>
        env.watch(
          [
            {
              path: "notes",
              recursive: true,
              exclude: { hidden: true, names: ["node_modules"] },
            },
          ],
          (change) => changes.push(change),
          BACKGROUND_CONTEXT,
        ),
      );

      if (!watched.ok) throw new Error("expected the watch to start");

      expect(watched.value.mode).toBe("native");

      const watch = fake.watches[0];

      if (watch === undefined) throw new Error("expected a files.watch call");

      expect(watch.path).toBe("/home/user/notes");
      expect(watch.recursive).toBe(true);

      // oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the fake emits E2B's structural watch event literals; importing the peer's event classes would pull the platform package into the fake.
      watch.emit({ _tag: "Start" });
      watch.emit({ _tag: "Filesystem", name: "a.txt", type: "EVENT_TYPE_CREATE" });
      watch.emit({ _tag: "Filesystem", name: ".draft", type: "EVENT_TYPE_WRITE" });
      watch.emit({ _tag: "Filesystem", name: "node_modules/dep.js", type: "EVENT_TYPE_CREATE" });
      watch.emit({ _tag: "KeepAlive" });
      // oxlint-enable anti-slop-effect/no-manual-tagged-construction

      yield* Effect.sleep("10 millis");

      expect(changes).toStrictEqual([{ kind: "paths", paths: ["/home/user/notes/a.txt"] }]);

      yield* Effect.promise(() => watched.value.stop(BACKGROUND_CONTEXT));
      yield* Effect.promise(() => watched.value.stop(BACKGROUND_CONTEXT));

      // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the fake emits E2B's structural watch event literal after the watcher stops.
      watch.emit({ _tag: "Filesystem", name: "b.txt", type: "EVENT_TYPE_CREATE" });

      yield* Effect.sleep("10 millis");

      expect(changes).toStrictEqual([{ kind: "paths", paths: ["/home/user/notes/a.txt"] }]);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("stops the whole watch group on the first stream failure", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);
      const changes: FileChange[] = [];

      yield* Effect.promise(() => env.createDir("notes", undefined, BACKGROUND_CONTEXT));
      yield* Effect.promise(() => env.createDir("other", undefined, BACKGROUND_CONTEXT));

      const watched = yield* Effect.promise(() =>
        env.watch(
          [
            { path: "notes", recursive: true },
            { path: "other", recursive: true },
          ],
          (change) => changes.push(change),
          BACKGROUND_CONTEXT,
        ),
      );

      if (!watched.ok) throw new Error("expected the watch to start");

      const [first, second] = fake.watches;

      if (first === undefined || second === undefined) {
        throw new Error("expected two files.watch calls");
      }

      first.fail(sandboxFailure("/home/user/notes"));

      yield* Effect.sleep("20 millis");

      expect(changes).toHaveLength(1);

      const failed = changes[0];

      if (failed === undefined || failed.kind !== "failed") {
        throw new Error("expected one failed change");
      }

      expect(failed.error.code).toBe("not_found");

      // oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the fake emits E2B's structural watch event literals after the group has failed.
      second.emit({ _tag: "Filesystem", name: "late.txt", type: "EVENT_TYPE_CREATE" });
      // oxlint-enable anti-slop-effect/no-manual-tagged-construction
      second.fail(sandboxFailure("/home/user/other"));

      yield* Effect.sleep("20 millis");

      expect(changes).toHaveLength(1);

      yield* Effect.promise(() => watched.value.stop(BACKGROUND_CONTEXT));
      yield* Effect.promise(() => watched.value.stop(BACKGROUND_CONTEXT));

      // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the fake emits E2B's structural watch event literal after stop.
      second.emit({ _tag: "Filesystem", name: "after-stop.txt", type: "EVENT_TYPE_CREATE" });

      yield* Effect.sleep("10 millis");

      expect(changes).toHaveLength(1);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("does not report a watcher before its stream has started", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      fake.manualWatch.value = true;
      const env = yield* builtFor(fake.client, alice);

      yield* Effect.promise(() => env.createDir("notes", undefined, BACKGROUND_CONTEXT));

      let settled = false;

      const watching = env
        .watch([{ path: "notes", recursive: true }], () => undefined, BACKGROUND_CONTEXT)
        .then((result) => {
          settled = true;

          return result;
        });

      yield* Effect.sleep("20 millis");

      expect(settled).toBe(false);

      const watch = fake.watches[0];

      if (watch === undefined) throw new Error("expected a files.watch call");

      // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the fake emits E2B's structural watch event literal; importing the peer's event classes would pull the platform package into the fake.
      watch.emit({ _tag: "Start" });

      const watched = yield* Effect.promise(() => watching);

      expect(watched.ok).toBe(true);

      if (!watched.ok) return;

      yield* Effect.promise(() => watched.value.stop(BACKGROUND_CONTEXT));
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("returns the failure instead of a watcher when the stream fails before it starts", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      fake.manualWatch.value = true;
      const env = yield* builtFor(fake.client, alice);

      yield* Effect.promise(() => env.createDir("notes", undefined, BACKGROUND_CONTEXT));

      const watching = env.watch(
        [{ path: "notes", recursive: true }],
        () => undefined,
        BACKGROUND_CONTEXT,
      );

      yield* Effect.sleep("20 millis");

      const watch = fake.watches[0];

      if (watch === undefined) throw new Error("expected a files.watch call");

      watch.fail(sandboxFailure("/home/user/notes"));

      const watched = yield* Effect.promise(() => watching);

      if (watched.ok) throw new Error("expected the watch to fail to start");

      expect(watched.error.code).toBe("not_found");
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("returns the startup failure when the stream fails right after its first event", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      fake.manualWatch.value = true;
      const env = yield* builtFor(fake.client, alice);

      yield* Effect.promise(() => env.createDir("notes", undefined, BACKGROUND_CONTEXT));

      const watching = env.watch(
        [{ path: "notes", recursive: true }],
        () => undefined,
        BACKGROUND_CONTEXT,
      );

      yield* Effect.sleep("20 millis");

      const watch = fake.watches[0];

      if (watch === undefined) throw new Error("expected a files.watch call");

      // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the fake emits E2B's structural watch event literal; importing the peer's event classes would pull the platform package into the fake.
      watch.emit({ _tag: "Start" });
      watch.fail(sandboxFailure("/home/user/notes"));

      const watched = yield* Effect.promise(() => watching);

      if (watched.ok) throw new Error("expected the watch to fail to start");

      expect(watched.error.code).toBe("not_found");
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("reports a failed change when the watch stream ends", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);
      const changes: FileChange[] = [];

      yield* Effect.promise(() => env.createDir("notes", undefined, BACKGROUND_CONTEXT));

      const watched = yield* Effect.promise(() =>
        env.watch(
          [{ path: "notes", recursive: true }],
          (change) => changes.push(change),
          BACKGROUND_CONTEXT,
        ),
      );

      if (!watched.ok) throw new Error("expected the watch to start");

      const watch = fake.watches[0];

      if (watch === undefined) throw new Error("expected a files.watch call");

      watch.end();

      yield* Effect.sleep("20 millis");

      expect(changes).toHaveLength(1);

      const failed = changes[0];

      if (failed === undefined || failed.kind !== "failed") {
        throw new Error("expected a failed change");
      }

      expect(failed.error.code).toBe("unknown");
      expect(failed.error.message).toContain("ended");
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("reports a throwing onChange as a failed change and stops", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);
      const changes: FileChange[] = [];
      let threw = false;

      yield* Effect.promise(() => env.createDir("notes", undefined, BACKGROUND_CONTEXT));

      const watched = yield* Effect.promise(() =>
        env.watch(
          [{ path: "notes", recursive: true }],
          (change) => {
            if (change.kind === "paths" && !threw) {
              threw = true;

              throw new Error("boom");
            }

            changes.push(change);
          },
          BACKGROUND_CONTEXT,
        ),
      );

      if (!watched.ok) throw new Error("expected the watch to start");

      const watch = fake.watches[0];

      if (watch === undefined) throw new Error("expected a files.watch call");

      // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the fake emits E2B's structural watch event literal; importing the peer's event classes would pull the platform package into the fake.
      watch.emit({ _tag: "Filesystem", name: "a.txt", type: "EVENT_TYPE_CREATE" });

      yield* Effect.sleep("20 millis");

      expect(threw).toBe(true);
      expect(changes).toHaveLength(1);

      const failed = changes[0];

      if (failed === undefined || failed.kind !== "failed") {
        throw new Error("expected a failed change");
      }

      expect(failed.error.message).toBe("boom");

      yield* Effect.promise(() => watched.value.stop(BACKGROUND_CONTEXT));
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("reports a canonical path as unsupported", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);

      const canonical = yield* Effect.promise(() =>
        env.canonicalPath("note.txt", BACKGROUND_CONTEXT),
      );

      expect(canonical.ok).toBe(false);

      if (canonical.ok) throw new Error("expected canonicalPath to be unsupported");

      expect(canonical.error.code).toBe("not_supported");
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("resolves relative paths against the conversation's cwd", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* envOf(fake.client, { cwd: "/workspace", home: "/home/user" });

      const built = yield* Effect.promise(() =>
        env({ conversationId: alice, cwd: "/workspace/app" }, BACKGROUND_CONTEXT),
      );

      expect(built.cwd).toBe("/workspace/app");

      yield* Effect.promise(() => built.writeFile("note.txt", "hi", BACKGROUND_CONTEXT));

      const sandbox = [...fake.sandboxes.values()][0];

      expect(sandbox?.files.has("/workspace/app/note.txt")).toBe(true);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("resolves a relative options.cwd against the sandbox home", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* envOf(fake.client, { cwd: "workspace", home: "/home/user" });

      const built = yield* Effect.promise(() => env({ conversationId: alice }, BACKGROUND_CONTEXT));

      expect(built.cwd).toBe("/home/user/workspace");

      yield* Effect.promise(() => built.writeFile("note.txt", "hi", BACKGROUND_CONTEXT));

      const sandbox = [...fake.sandboxes.values()][0];

      expect(sandbox?.files.has("/home/user/workspace/note.txt")).toBe(true);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("delivers output as it arrives, before the command exits", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      fake.manual.value = true;
      const env = yield* builtFor(fake.client, alice);
      const output: string[] = [];
      let settled = false;

      const running = env
        .exec("slow", { onOutput: (text) => output.push(text) }, BACKGROUND_CONTEXT)
        .then((result) => {
          settled = true;

          return result;
        });

      yield* Effect.sleep("20 millis");

      const start = fake.starts[0];

      if (start === undefined) throw new Error("expected the command to start");

      start.emit({ fd: "stdout", data: new TextEncoder().encode("first\n") });

      yield* Effect.sleep("20 millis");

      expect(output).toStrictEqual(["first\n"]);
      expect(settled).toBe(false);

      start.end({ exitCode: 0, stdout: "first\n", stderr: "" });

      const result = yield* Effect.promise(() => running);

      expect(result).toStrictEqual({ ok: true, value: { exitCode: 0 } });
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("preserves the output of a command that times out", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      fake.manual.value = true;
      const env = yield* builtFor(fake.client, alice);

      const running = env.exec(
        "slow",
        { timeout: 0.05, spill: { afterBytes: 1, afterLines: 100 } },
        BACKGROUND_CONTEXT,
      );

      yield* Effect.sleep("10 millis");

      const start = fake.starts[0];

      if (start === undefined) throw new Error("expected the command to start");

      start.emit({ fd: "stdout", data: new TextEncoder().encode("partial\n") });

      const result = yield* Effect.promise(() => running);

      if (result.ok) throw new Error("expected the command to time out");

      expect(result.error.code).toBe("timeout");

      const spillPath = result.error.spillPath;

      if (spillPath === undefined) throw new Error("expected the output to be preserved");

      const spilled = yield* Effect.promise(() => env.readTextFile(spillPath, BACKGROUND_CONTEXT));

      expect(spilled).toStrictEqual({ ok: true, value: "partial\n" });
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("preserves the output of an aborted command", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      fake.manual.value = true;
      const env = yield* builtFor(fake.client, alice);
      const cancellation = aborting();

      const running = env.exec(
        "slow",
        { spill: { afterBytes: 1, afterLines: 100 } },
        cancellation.context,
      );

      yield* Effect.sleep("10 millis");

      const start = fake.starts[0];

      if (start === undefined) throw new Error("expected the command to start");

      start.emit({ fd: "stdout", data: new TextEncoder().encode("partial\n") });

      yield* Effect.sleep("10 millis");

      cancellation.abort();

      const result = yield* Effect.promise(() => running);

      if (result.ok) throw new Error("expected the command to abort");

      expect(result.error.code).toBe("aborted");

      const spillPath = result.error.spillPath;

      if (spillPath === undefined) throw new Error("expected the output to be preserved");

      const spilled = yield* Effect.promise(() => env.readTextFile(spillPath, BACKGROUND_CONTEXT));

      expect(spilled).toStrictEqual({ ok: true, value: "partial\n" });
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("reports a throwing onOutput as a callback error", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);

      const result = yield* Effect.promise(() =>
        env.exec(
          "echo hi",
          {
            onOutput: () => {
              throw new Error("boom");
            },
          },
          BACKGROUND_CONTEXT,
        ),
      );

      if (result.ok) throw new Error("expected the callback to fail");

      expect(result.error.code).toBe("callback_error");
      expect(result.error.message).toBe("boom");
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.live("does not spill an empty output", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      fake.manual.value = true;
      const env = yield* builtFor(fake.client, alice);

      const running = env.exec(
        "noop",
        { spill: { afterBytes: 1, afterLines: 0 } },
        BACKGROUND_CONTEXT,
      );

      yield* Effect.sleep("10 millis");

      const start = fake.starts[0];

      if (start === undefined) throw new Error("expected the command to start");

      start.end({ exitCode: 0, stdout: "", stderr: "" });

      const result = yield* Effect.promise(() => running);

      expect(result).toStrictEqual({ ok: true, value: { exitCode: 0 } });
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("joins relative paths without dropping leading parent segments", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);

      const parent = yield* Effect.promise(() => env.joinPath(["..", "a"], BACKGROUND_CONTEXT));
      const empty = yield* Effect.promise(() => env.joinPath([], BACKGROUND_CONTEXT));

      expect(parent).toStrictEqual({ ok: true, value: "../a" });
      expect(empty).toStrictEqual({ ok: true, value: "." });
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("refuses a non-recursive create over an existing path", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);

      yield* Effect.promise(() => env.createDir("notes", undefined, BACKGROUND_CONTEXT));

      const existing = yield* Effect.promise(() =>
        env.createDir("notes", { recursive: false }, BACKGROUND_CONTEXT),
      );

      const missingParent = yield* Effect.promise(() =>
        env.createDir("missing/child", { recursive: false }, BACKGROUND_CONTEXT),
      );

      const nested = yield* Effect.promise(() =>
        env.createDir("missing/child", { recursive: true }, BACKGROUND_CONTEXT),
      );

      if (existing.ok) throw new Error("expected an existing directory to be refused");

      expect(existing.error.code).toBe("invalid");

      if (missingParent.ok) throw new Error("expected a missing parent to be refused");

      expect(missingParent.error.code).toBe("not_found");
      expect(nested.ok).toBe(true);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("refuses a temp name with a path separator", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);

      const directory = yield* Effect.promise(() => env.createTempDir("a/b", BACKGROUND_CONTEXT));

      const prefix = yield* Effect.promise(() =>
        env.createTempFile({ prefix: "a/b" }, BACKGROUND_CONTEXT),
      );

      const suffix = yield* Effect.promise(() =>
        env.createTempFile({ suffix: "/x" }, BACKGROUND_CONTEXT),
      );

      for (const result of [directory, prefix, suffix]) {
        if (result.ok) throw new Error("expected the temp name to be refused");

        expect(result.error.code).toBe("invalid");
      }
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("cleans up temporary artifacts without deleting the sandbox", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);

      const directory = yield* Effect.promise(() =>
        env.createTempDir("pi-clean-", BACKGROUND_CONTEXT),
      );

      const file = yield* Effect.promise(() =>
        env.createTempFile({ prefix: "pi-clean-", suffix: ".txt" }, BACKGROUND_CONTEXT),
      );

      if (!directory.ok || !file.ok) throw new Error("expected temporary artifacts");

      yield* Effect.promise(() => env.cleanup(BACKGROUND_CONTEXT));

      const directoryInfo = yield* Effect.promise(() =>
        env.fileInfo(directory.value, BACKGROUND_CONTEXT),
      );

      const fileInfo = yield* Effect.promise(() => env.fileInfo(file.value, BACKGROUND_CONTEXT));

      expect(directoryInfo.ok ? undefined : directoryInfo.error.code).toBe("not_found");
      expect(fileInfo.ok ? undefined : fileInfo.error.code).toBe("not_found");
      expect(fake.sandboxes.has("sandbox-1")).toBe(true);
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("keeps a byte-order mark when reading text", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      const env = yield* builtFor(fake.client, alice);

      yield* Effect.promise(() =>
        env.writeFile("bom.txt", Uint8Array.from([0xef, 0xbb, 0xbf, 0x61]), BACKGROUND_CONTEXT),
      );

      const text = yield* Effect.promise(() => env.readTextFile("bom.txt", BACKGROUND_CONTEXT));

      expect(text).toStrictEqual({ ok: true, value: "\uFEFFa" });
    }).pipe(Effect.provide(TestRuntime)),
  );

  it.effect("reports an untyped interruption that was not aborted as unknown", () =>
    Effect.gen(function* () {
      const fake = makeFakeE2B();
      fake.defect.value = true;
      const env = yield* builtFor(fake.client, alice);

      const read = yield* Effect.promise(() => env.readTextFile("note.txt", BACKGROUND_CONTEXT));

      if (read.ok) throw new Error("expected the read to fail");

      expect(read.error.code).toBe("unknown");
    }).pipe(Effect.provide(TestRuntime)),
  );

  // Exec and watch are covered by the adapter-specific tests: the fake has no real command output or watch event source.
  const conformanceCases = Arr.filter(
    createEnvConformance({
      assertions: createExpectAssertions(expect),
      symlinks: false,
      listFiles: true,
      withEnv: (use) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const fake = makeFakeE2B();

            const env = yield* builtFor(fake.client, alice, {
              cwd: "/work",
              home: "/home/user",
            });

            yield* Effect.promise(() => use(env));
          }).pipe(Effect.provide(TestRuntime)),
        ),
    }),
    (testCase) => !S.startsWith("watch")(testCase.name) && !S.includes("exec")(testCase.name),
  );

  for (const testCase of conformanceCases) {
    it.live(testCase.name, () => Effect.promise(() => testCase.run()));
  }
});
