// oxlint-disable effecttsgo/node-builtin-import -- the fake peer is a real local process and filesystem; re-implementing them over Effect's process/FileSystem would test a second adapter, not this one.
// oxlint-disable effecttsgo/prefer-effect-string -- path and shell quoting in the fake are plain string work, as in the adapter.
// oxlint-disable effecttsgo/prefer-effect-array -- the fake's request handling is plain array work, as in the adapter.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Snapshot } from "@alchemy.run/daytona";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId, EnvTarget } from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { createEnvConformance, createExpectAssertions } from "@earendil-works/pi-durable/testing";
import { describe, expect, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as S from "effect/String";
import {
  envOf,
  workspace,
  type SandboxAck,
  type SandboxChild,
  type SandboxClient,
  type SandboxCommand,
  type SandboxCommandOptions,
  type SandboxEntry,
  type SandboxFault,
  type SandboxFile,
  type SandboxHandle,
  type SandboxOutput,
} from "../src/Daytona.ts";
import { SandboxCapabilityError } from "../src/Errors.ts";

// SAFETY: `ConversationId` is a branded number; the second conversation is not root, and the fake stores no records.
const SECOND_CONVERSATION = 2 as ConversationId;

const reader = {
  snapshot: () => Promise.resolve(undefined),
  snapshotAsOf: () => Promise.resolve(undefined),
};

const target = (conversationId: ConversationId, cwd?: string): EnvTarget =>
  cwd === undefined ? { conversationId, read: reader } : { conversationId, read: reader, cwd };

/** The two Daytona failure shapes the adapter classifies, as the real client would raise them. */
class FakeNotFound extends Schema.TaggedError<FakeNotFound, { readonly brand: unique symbol }>()(
  "NotFound",
  {
    message: Schema.String,
  },
) {}

class FakeBadRequest extends Schema.TaggedError<
  FakeBadRequest,
  { readonly brand: unique symbol }
>()("BadRequest", {
  message: Schema.String,
}) {}

/** The daemon's answer to a move whose destination already exists. */
class FakeConflict extends Schema.TaggedError<FakeConflict, { readonly brand: unique symbol }>()(
  "Conflict",
  {
    message: Schema.String,
  },
) {}

const faultOf = (cause: unknown): SandboxFault => {
  const message = Predicate.isError(cause) ? cause.message : "the fake sandbox failed";

  if (Predicate.isTagged(cause, "Conflict")) return FakeConflict.make({ message });

  const code =
    Predicate.isError(cause) && Predicate.hasProperty(cause, "code") ? cause.code : undefined;

  return code === "ENOENT" ? FakeNotFound.make({ message }) : FakeBadRequest.make({ message });
};

const quote = (value: string): string =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

const entryOf = (path: string): Promise<SandboxEntry> =>
  lstat(path).then((info) => ({
    name: basename(path),
    isDir: info.isDirectory(),
    mode: info.isSymbolicLink() ? "Lrwxrwxrwx" : info.isDirectory() ? "drwxr-xr-x" : "-rw-r--r--",
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    path,
  }));

const fileOf = (path: string): SandboxFile => ({ name: basename(path), path, type: "file" });

const startChild = (
  root: string,
  command: SandboxCommand,
  options?: SandboxCommandOptions,
): SandboxChild => {
  const line = Predicate.isString(command) ? command : Arr.join(Arr.map(command, quote), " ");

  const child = spawn("/bin/sh", ["-c", line], {
    cwd: options?.cwd ?? root,
    env: options?.env === undefined ? process.env : { ...process.env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const queue = Effect.runSync(Queue.unbounded<SandboxOutput, SandboxFault | Cause.Done>());

  child.stdout?.on("data", (data: Uint8Array) =>
    Queue.offerUnsafe(queue, { fd: "stdout", data: new Uint8Array(data) }),
  );
  child.stderr?.on("data", (data: Uint8Array) =>
    Queue.offerUnsafe(queue, { fd: "stderr", data: new Uint8Array(data) }),
  );

  const exited = once(child, "close").then(([code]) => ({
    exitCode: Predicate.isNumber(code) ? code : 0,
  }));

  void exited.then(() => Queue.endUnsafe(queue));

  return {
    output: Stream.fromQueue(queue),
    kill: () => Effect.sync(() => void child.kill("SIGKILL")),
    wait: Effect.promise(() => exited),
  };
};

interface FakeSandbox {
  readonly name: string;
  readonly root: string;
  readonly state: { value: string };
  readonly recoverable: { value: boolean };
  readonly resumes: { count: number };
  readonly recoveries: { count: number };
}

interface CreatedSandbox {
  name?: string;
  snapshot?: string;
  autoStopInterval?: number;
  autoDeleteInterval?: number;
}

interface Fake {
  readonly client: SandboxClient;
  readonly sandboxes: Map<string, FakeSandbox>;
  readonly creates: ReadonlyArray<CreatedSandbox>;
  readonly deletes: ReadonlyArray<string>;
  readonly dispose: () => Promise<void>;
}

const makeHandle = (sandbox: FakeSandbox): SandboxHandle => {
  const resolve = (path: string): string =>
    path.startsWith("/") ? path : join(sandbox.root, path);

  const attempt = <A>(body: () => Promise<A>) =>
    Effect.tryPromise({ try: body, catch: (cause) => faultOf(cause) });

  return {
    sandboxId: `fake-${sandbox.name}`,
    start: (command, options) => Effect.sync(() => startChild(sandbox.root, command, options)),
    info: {
      getWorkDir: () => Effect.succeed({ dir: sandbox.root }),
      getUserHomeDir: () => Effect.succeed({ dir: sandbox.root }),
    },
    getSandbox: () =>
      Effect.succeed({
        state: sandbox.state.value,
        recoverable: sandbox.recoverable.value,
      }),
    startSandbox: () =>
      Effect.sync(() => {
        sandbox.state.value = "started";
        sandbox.resumes.count += 1;

        return { state: sandbox.state.value, recoverable: sandbox.recoverable.value };
      }),
    recoverSandbox: () =>
      Effect.sync(() => {
        sandbox.state.value = "started";
        sandbox.recoveries.count += 1;

        return { state: sandbox.state.value, recoverable: true };
      }),
    fs: {
      downloadFile: (input) => attempt(() => readFile(resolve(input.path))),
      uploadFile: (input) =>
        attempt(() => {
          const path = resolve(input.path);

          return mkdir(dirname(path), { recursive: true })
            .then(() => writeFile(path, input.body))
            .then(() => fileOf(path));
        }),
      listFiles: (input) =>
        attempt(() => {
          const path = resolve(input.path);

          return readdir(path, { withFileTypes: true }).then((entries) =>
            Promise.all(Arr.map(entries, (entry) => entryOf(join(path, entry.name)))),
          );
        }),
      getFileInfo: (input) => attempt(() => entryOf(resolve(input.path))),
      createFolder: (input): Effect.Effect<SandboxAck, SandboxFault> =>
        attempt(() => mkdir(resolve(input.path), { recursive: true }).then(() => ({}))),
      deleteFile: (input): Effect.Effect<SandboxAck, SandboxFault> =>
        attempt(() =>
          rm(resolve(input.path), { recursive: input.recursive === true, force: false }).then(
            () => ({}),
          ),
        ),
      // The daemon refuses to replace an existing destination; the adapter
      // clears it and moves again, as POSIX rename does.
      moveFile: (input): Effect.Effect<SandboxAck, SandboxFault> =>
        attempt(() => {
          const destination = resolve(input.destination);

          return exists(destination).then((taken) => {
            if (taken) throw FakeConflict.make({ message: "conflict: destination already exists" });

            return rename(resolve(input.source), destination).then(() => ({}));
          });
        }),
    },
  };
};

const makeFake = (): Promise<Fake> =>
  mkdtemp(join(tmpdir(), "pi-daytona-")).then((root) => {
    const sandboxes = new Map<string, FakeSandbox>();
    const created: Array<CreatedSandbox> = [];
    const deleted: Array<string> = [];

    const client: SandboxClient = {
      get: (name) =>
        Effect.sync(() => {
          const sandbox = sandboxes.get(name);

          return sandbox === undefined ? undefined : makeHandle(sandbox);
        }),
      delete: (name) =>
        Effect.sync(() => {
          sandboxes.delete(name);
          deleted.push(name);
        }),
      create: (input) =>
        Effect.gen(function* () {
          const name = input?.name ?? `generated-${String(created.length)}`;

          const sandbox = {
            name,
            root: join(root, name),
            state: { value: "started" },
            recoverable: { value: true },
            resumes: { count: 0 },
            recoveries: { count: 0 },
          } satisfies FakeSandbox;

          yield* Effect.promise(() => mkdir(sandbox.root, { recursive: true }));
          sandboxes.set(name, sandbox);
          const record: CreatedSandbox = {};

          if (input?.name !== undefined) record.name = input.name;

          if (input?.snapshot !== undefined) record.snapshot = input.snapshot;

          if (input?.autoStopInterval !== undefined)
            record.autoStopInterval = input.autoStopInterval;

          if (input?.autoDeleteInterval !== undefined)
            record.autoDeleteInterval = input.autoDeleteInterval;

          created.push(record);

          return makeHandle(sandbox);
        }),
    };

    return {
      client,
      sandboxes,
      creates: created,
      deletes: deleted,
      dispose: () => rm(root, { recursive: true, force: true }),
    };
  });

const scopedFake = Effect.acquireRelease(
  Effect.promise(() => makeFake()),
  (fake) => Effect.promise(() => fake.dispose()),
);

const aborting = () => {
  const controller = new AbortController();

  return {
    context: withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
    abort: () => controller.abort(),
  };
};

// oxlint-disable-next-line enfect/prefer-option-over-null -- a missing environment is exactly the failure this assertion reports.
const present = <A>(value: A | undefined): A => {
  expect(value).toBeDefined();

  if (value === undefined) throw new Error("Expected the conversation's environment");

  return value;
};

describe("Daytona envOf", () => {
  it.effect("reads back a file it wrote and runs a command in the same sandbox", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        const written = yield* Effect.promise(() =>
          environment.writeFile("notes/a.txt", "hello", BACKGROUND_CONTEXT),
        );

        expect(written.ok).toBe(true);

        const read = yield* Effect.promise(() =>
          environment.readTextFile("notes/a.txt", BACKGROUND_CONTEXT),
        );

        expect(read).toStrictEqual({ ok: true, value: "hello" });

        const collected: string[] = [];

        const executed = yield* Effect.promise(() =>
          environment.exec(
            ["sh", "-c", "cat notes/a.txt"],
            { onOutput: (text) => collected.push(text) },
            BACKGROUND_CONTEXT,
          ),
        );

        expect(executed).toStrictEqual({ ok: true, value: { exitCode: 0 } });
        expect(collected.join("")).toBe("hello");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("keeps a command's last byte, where the session log would add one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        const collect = (script: string) =>
          Effect.gen(function* () {
            const collected: string[] = [];

            const ran = yield* Effect.promise(() =>
              environment.exec(
                ["sh", "-c", script],
                { onOutput: (text) => collected.push(text) },
                BACKGROUND_CONTEXT,
              ),
            );

            expect(ran).toStrictEqual({ ok: true, value: { exitCode: 0 } });

            return collected.join("");
          });

        const bare = yield* collect("printf a");

        expect(bare).toBe("a");

        const own = yield* collect("printf 'a\\n'");

        expect(own).toBe("a\n");

        const echoed = yield* collect("echo b");

        expect(echoed).toBe("b\n");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("refuses noFollow rather than following a link it cannot see", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        yield* Effect.promise(() =>
          writeFile(join(environment.cwd, "target.txt"), "target").then(() =>
            symlink(join(environment.cwd, "target.txt"), join(environment.cwd, "link.txt")),
          ),
        );

        const refused = yield* Effect.promise(() =>
          environment.openBinaryReader("link.txt", { noFollow: true }, BACKGROUND_CONTEXT),
        );

        expect(refused.ok).toBe(false);

        if (refused.ok) throw new Error("expected noFollow to be refused");

        expect(refused.error.code).toBe("not_supported");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("reports a program the sandbox could not find as a spawn error", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const missing = yield* Effect.promise(() =>
          present(opened).exec(
            ["pi-durable-conformance-missing-program"],
            undefined,
            BACKGROUND_CONTEXT,
          ),
        );

        expect(missing.ok).toBe(false);

        if (missing.ok) throw new Error("expected a spawn failure");

        expect(missing.error.code).toBe("spawn_error");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("replaces what a rename lands on, as POSIX does", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        yield* Effect.promise(() => environment.writeFile("one.txt", "one", BACKGROUND_CONTEXT));
        yield* Effect.promise(() => environment.writeFile("two.txt", "two", BACKGROUND_CONTEXT));

        const moved = yield* Effect.promise(() =>
          environment.renameFile("one.txt", "two.txt", BACKGROUND_CONTEXT),
        );

        expect(moved.ok).toBe(true);

        const replaced = yield* Effect.promise(() =>
          environment.readTextFile("two.txt", BACKGROUND_CONTEXT),
        );

        expect(replaced).toStrictEqual({ ok: true, value: "one" });
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("opens one sandbox per conversation and reuses it across env calls", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const first = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const second = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        expect(second?.id).toBe(first?.id);
        expect(fake.creates.length).toBe(1);
        expect(fake.creates[0]?.name).toBe(`agent-${String(ROOT_CONVERSATION_ID)}`);

        const other = yield* envOf(fake.client, { name: "agent" }).pipe(
          Effect.provide(RuntimeContext.phantom),
        );

        const third = yield* Effect.promise(() =>
          Promise.resolve(other(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        expect(third?.id).toBe(first?.id);
        expect(fake.creates.length).toBe(1);

        const separate = yield* Effect.promise(() =>
          Promise.resolve(env(target(SECOND_CONVERSATION), BACKGROUND_CONTEXT)),
        );

        expect(separate?.id).not.toBe(first?.id);
        expect(fake.creates.length).toBe(2);
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("resumes a stopped sandbox before the next use", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const sandbox = fake.sandboxes.get(name);

        if (sandbox === undefined) throw new Error("expected the conversation's sandbox");

        sandbox.state.value = "stopped";

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        expect(sandbox.resumes.count).toBe(1);
        expect(sandbox.state.value).toBe("started");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("returns the conversation's sandbox from sandboxOf", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });
        const sandbox = yield* env.sandboxOf(ROOT_CONVERSATION_ID);

        expect(sandbox.sandboxId).toBe(`fake-agent-${String(ROOT_CONVERSATION_ID)}`);
        expect(fake.creates.length).toBe(1);
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("reports the conversation's sandbox without creating one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;
        const env = yield* envOf(fake.client, { name: "agent" });

        const absent = yield* env.existing(ROOT_CONVERSATION_ID);

        expect(absent).toStrictEqual(Option.none());
        expect(fake.creates).toStrictEqual([]);

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const found = yield* env.existing(ROOT_CONVERSATION_ID);

        const other = yield* env.existing(SECOND_CONVERSATION);

        expect(Option.getOrUndefined(found)?.sandboxId).toBe(`fake-${name}`);
        expect(other).toStrictEqual(Option.none());
        expect(fake.creates.length).toBe(1);

        yield* env.kill(ROOT_CONVERSATION_ID);

        const killed = yield* env.existing(ROOT_CONVERSATION_ID);

        expect(killed).toStrictEqual(Option.none());
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("reports a sandbox only while the next use would resume it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;
        const env = yield* envOf(fake.client, { name: "agent" });

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const sandbox = fake.sandboxes.get(name);

        if (sandbox === undefined) throw new Error("expected the conversation's sandbox");

        // A recoverable failure is still the conversation's sandbox: `ensureSandbox` recovers it.
        sandbox.state.value = "error";
        sandbox.recoverable.value = true;

        const recoverable = yield* env.existing(ROOT_CONVERSATION_ID);

        expect(Option.isSome(recoverable)).toBe(true);

        // Daytona's own rule replaces an unrecoverable one, so the next use starts from the image.
        sandbox.recoverable.value = false;

        const unrecoverable = yield* env.existing(ROOT_CONVERSATION_ID);

        expect(unrecoverable).toStrictEqual(Option.none());

        sandbox.state.value = "destroyed";

        const destroyed = yield* env.existing(ROOT_CONVERSATION_ID);

        expect(destroyed).toStrictEqual(Option.none());
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("kills a conversation's sandbox and opens a replacement on the next use", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;
        const env = yield* envOf(fake.client, { name: "agent" });

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );
        yield* env.kill(ROOT_CONVERSATION_ID);

        expect(fake.deletes).toStrictEqual([name]);
        expect(fake.sandboxes.has(name)).toBe(false);

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        expect(fake.creates.length).toBe(2);
        expect(fake.sandboxes.get(name)?.state.value).toBe("started");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("succeeds when the conversation has no sandbox to kill", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        yield* env.kill(SECOND_CONVERSATION);

        // Daytona's delete reports a missing sandbox as an error, so kill checks
        // first and calls nothing; opening one afterwards is still the caller's call.
        expect(fake.deletes).toStrictEqual([]);
        expect(fake.creates).toStrictEqual([]);
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("reports a provider failure from kill as SandboxEnvError and keeps the memo", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;

        const client: SandboxClient = {
          ...fake.client,
          delete: () => Effect.fail(FakeBadRequest.make({ message: "delete refused" })),
        };

        const env = yield* envOf(client, { name: "agent" });
        const first = yield* env.sandboxOf(ROOT_CONVERSATION_ID);

        const failure = yield* Effect.flip(env.kill(ROOT_CONVERSATION_ID));

        expect(failure._tag).toBe("SandboxEnvError");
        expect(failure.message).toContain("delete refused");

        const again = yield* env.sandboxOf(ROOT_CONVERSATION_ID);

        expect(again.sandboxId).toBe(first.sandboxId);
        expect(fake.creates.length).toBe(1);
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("passes the create options through verbatim and rejects a name it owns", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;

        const env = yield* envOf(fake.client, {
          name: "agent",
          create: { snapshot: "base-1", autoStopInterval: 5 },
        });

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );
        expect(fake.creates[0]).toStrictEqual({
          name: `agent-${String(ROOT_CONVERSATION_ID)}`,
          snapshot: "base-1",
          autoStopInterval: 5,
        });

        const rejected = yield* envOf(fake.client, {
          name: "agent",
          create: { name: "mine" },
        }).pipe(Effect.provide(RuntimeContext.phantom), Effect.flip);

        expect(rejected._tag).toBe("SandboxEnvError");
        expect(rejected.message).toContain("Fix:");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("resumes a stopped conversation sandbox instead of opening a second one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;
        const env = yield* envOf(fake.client, { name: "agent" });

        const first = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const sandbox = present(fake.sandboxes.get(name));

        sandbox.state.value = "stopped";

        const resumed = yield* envOf(fake.client, { name: "agent" }).pipe(
          Effect.provide(RuntimeContext.phantom),
        );

        const second = yield* Effect.promise(() =>
          Promise.resolve(resumed(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        expect(second?.id).toBe(first?.id);
        expect(fake.creates.length).toBe(1);
        expect(sandbox.resumes.count).toBe(1);
        expect(sandbox.state.value).toBe("started");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("supports watch and listFiles, and rejects inheritEnv:false", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        const watched = yield* Effect.promise(() =>
          environment.watch([{ path: "AGENTS.md" }], () => undefined, BACKGROUND_CONTEXT),
        );

        if (!watched.ok) throw watched.error;

        expect(watched.value.mode).toBe("polling");

        yield* Effect.promise(() => watched.value.stop(BACKGROUND_CONTEXT));

        const listed = yield* Effect.promise(() =>
          environment.listFiles === undefined
            ? Promise.reject(new Error("listFiles must be supported"))
            : environment.listFiles(".", undefined, BACKGROUND_CONTEXT),
        );

        expect(listed.ok).toBe(true);

        const inherited = yield* Effect.promise(() =>
          environment.exec("true", { inheritEnv: false }, BACKGROUND_CONTEXT),
        );

        expect(inherited.ok).toBe(false);
        expect(inherited.ok ? undefined : inherited.error.code).toBe("spawn_error");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("creates a temporary directory and keeps temporary files as files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        const directory = yield* Effect.promise(() =>
          environment.createTempDir("pi-test-", BACKGROUND_CONTEXT),
        );

        if (!directory.ok) throw new Error("expected a temporary directory");

        const directoryInfo = yield* Effect.promise(() =>
          environment.fileInfo(directory.value, BACKGROUND_CONTEXT),
        );

        expect(directoryInfo.ok && directoryInfo.value.kind).toBe("directory");

        const file = yield* Effect.promise(() =>
          environment.createTempFile({ prefix: "inside-", suffix: ".txt" }, BACKGROUND_CONTEXT),
        );

        if (!file.ok) throw new Error("expected a temporary file");

        const fileInfo = yield* Effect.promise(() =>
          environment.fileInfo(file.value, BACKGROUND_CONTEXT),
        );

        expect(fileInfo.ok && fileInfo.value.kind).toBe("file");

        const nested = `${directory.value}/note.txt`;

        const written = yield* Effect.promise(() =>
          environment.writeFile(nested, "hello", BACKGROUND_CONTEXT),
        );

        expect(written.ok).toBe(true);

        const read = yield* Effect.promise(() =>
          environment.readTextFile(nested, BACKGROUND_CONTEXT),
        );

        expect(read).toStrictEqual({ ok: true, value: "hello" });

        yield* Effect.promise(() => environment.cleanup(BACKGROUND_CONTEXT));

        const removed = yield* Effect.promise(() =>
          environment.exists(directory.value, BACKGROUND_CONTEXT),
        );

        expect(removed).toStrictEqual({ ok: true, value: false });

        const fileRemoved = yield* Effect.promise(() =>
          environment.exists(file.value, BACKGROUND_CONTEXT),
        );

        expect(fileRemoved).toStrictEqual({ ok: true, value: false });
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("resolves relative paths through the environment's mutable cwd", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);
        const nested = `${environment.cwd}/nested`;

        const created = yield* Effect.promise(() =>
          environment.createDir("nested", undefined, BACKGROUND_CONTEXT),
        );

        expect(created.ok).toBe(true);

        environment.cwd = nested;

        const absolute = yield* Effect.promise(() =>
          environment.absolutePath("file.txt", BACKGROUND_CONTEXT),
        );

        expect(absolute).toStrictEqual({ ok: true, value: `${nested}/file.txt` });
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("cleans up temporary artifacts even when the caller is aborted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        const file = yield* Effect.promise(() =>
          environment.createTempFile({ prefix: "pi-abort-", suffix: ".log" }, BACKGROUND_CONTEXT),
        );

        if (!file.ok) throw new Error("expected a temporary file");

        const abort = aborting();

        abort.abort();

        yield* Effect.promise(() => environment.cleanup(abort.context));

        const removed = yield* Effect.promise(() =>
          environment.exists(file.value, BACKGROUND_CONTEXT),
        );

        expect(removed).toStrictEqual({ ok: true, value: false });
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.live("honors an aborted environment context before and during operations", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        const before = aborting();

        before.abort();

        const read = yield* Effect.promise(() =>
          environment.readTextFile("notes.txt", before.context),
        );

        expect(read.ok).toBe(false);
        expect(read.ok ? undefined : read.error.code).toBe("aborted");

        const during = aborting();

        const running = yield* Effect.forkScoped(
          Effect.promise(() =>
            environment.exec(["sh", "-c", "sleep 2"], undefined, during.context),
          ),
        );

        yield* Effect.sleep("100 millis");
        during.abort();

        const aborted = yield* Fiber.join(running);

        expect(aborted.ok).toBe(false);
        expect(aborted.ok ? undefined : aborted.error.code).toBe("aborted");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.live("maps missing files, directories, timeouts, and aborts to typed codes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        const missing = yield* Effect.promise(() =>
          environment.readTextFile("absent.txt", BACKGROUND_CONTEXT),
        );

        expect(missing.ok).toBe(false);
        expect(missing.ok ? undefined : missing.error.code).toBe("not_found");

        yield* Effect.promise(() => environment.createDir("folder", undefined, BACKGROUND_CONTEXT));

        const directory = yield* Effect.promise(() =>
          environment.readTextFile("folder", BACKGROUND_CONTEXT),
        );

        expect(directory.ok).toBe(false);
        expect(directory.ok ? undefined : directory.error.code).toBe("is_directory");

        const timedOut = yield* Effect.promise(() =>
          environment.exec(["sh", "-c", "sleep 2"], { timeout: 0.1 }, BACKGROUND_CONTEXT),
        );

        expect(timedOut.ok).toBe(false);
        expect(timedOut.ok ? undefined : timedOut.error.code).toBe("timeout");

        const controller = aborting();

        const running = yield* Effect.forkScoped(
          Effect.promise(() =>
            environment.exec(["sh", "-c", "sleep 2"], undefined, controller.context),
          ),
        );

        yield* Effect.sleep("100 millis");
        controller.abort();
        const aborted = yield* Fiber.join(running);
        expect(aborted.ok).toBe(false);
        expect(aborted.ok ? undefined : aborted.error.code).toBe("aborted");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("rebuilds the environment for the conversation's new cwd", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;

        const firstOpened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID, "work/one"), BACKGROUND_CONTEXT)),
        );

        const first = present(firstOpened);
        const sandbox = present(fake.sandboxes.get(name));

        const secondOpened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID, "work/two"), BACKGROUND_CONTEXT)),
        );

        const second = present(secondOpened);

        expect(first.cwd).toBe(join(sandbox.root, "work/one"));
        expect(second.cwd).toBe(join(sandbox.root, "work/two"));
        expect(fake.creates.length).toBe(1);

        const written = yield* Effect.promise(() =>
          second.writeFile("note.txt", "hello", BACKGROUND_CONTEXT),
        );

        const readBack = yield* Effect.promise(() =>
          readFile(join(sandbox.root, "work/two/note.txt"), "utf8"),
        );

        expect(written.ok).toBe(true);
        expect(readBack).toBe("hello");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("prefers the conversation's cwd over the adapter's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent", cwd: "default" });
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID, "work/one"), BACKGROUND_CONTEXT)),
        );

        const sandbox = present(fake.sandboxes.get(name));

        expect(present(opened).cwd).toBe(join(sandbox.root, "work/one"));
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("replaces a destroyed sandbox instead of failing forever", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;
        const env = yield* envOf(fake.client, { name: "agent" });

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const sandbox = present(fake.sandboxes.get(name));

        sandbox.state.value = "destroyed";

        const reopened = yield* envOf(fake.client, { name: "agent" }).pipe(
          Effect.provide(RuntimeContext.phantom),
        );

        const opened = yield* Effect.promise(() =>
          Promise.resolve(reopened(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        expect(opened).toBeDefined();
        expect(fake.deletes).toStrictEqual([name]);
        expect(fake.creates.length).toBe(2);
        expect(fake.sandboxes.get(name)?.state.value).toBe("started");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("replaces a destroyed sandbox when delete reports it missing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;
        const env = yield* envOf(fake.client, { name: "agent" });

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const sandbox = present(fake.sandboxes.get(name));

        sandbox.state.value = "destroyed";

        const client: SandboxClient = {
          ...fake.client,
          delete: () => Effect.fail(FakeNotFound.make({ message: "already gone" })),
        };

        const reopened = yield* envOf(client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(reopened(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        expect(opened).toBeDefined();
        expect(fake.creates.length).toBe(2);
        expect(fake.sandboxes.get(name)?.state.value).toBe("started");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("recovers a failed sandbox Daytona reports as recoverable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;
        const env = yield* envOf(fake.client, { name: "agent" });

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const sandbox = present(fake.sandboxes.get(name));

        sandbox.state.value = "error";
        sandbox.recoverable.value = true;

        const reopened = yield* envOf(fake.client, { name: "agent" }).pipe(
          Effect.provide(RuntimeContext.phantom),
        );

        const opened = yield* Effect.promise(() =>
          Promise.resolve(reopened(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        expect(opened).toBeDefined();
        expect(sandbox.state.value).toBe("started");
        expect(sandbox.recoveries.count).toBe(1);
        expect(sandbox.resumes.count).toBe(0);
        expect(fake.deletes).toStrictEqual([]);
        expect(fake.creates.length).toBe(1);
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("replaces a failed sandbox Daytona reports as not recoverable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const name = `agent-${String(ROOT_CONVERSATION_ID)}`;
        const env = yield* envOf(fake.client, { name: "agent" });

        yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const sandbox = present(fake.sandboxes.get(name));

        sandbox.state.value = "error";
        sandbox.recoverable.value = false;

        const reopened = yield* envOf(fake.client, { name: "agent" }).pipe(
          Effect.provide(RuntimeContext.phantom),
        );

        yield* Effect.promise(() =>
          Promise.resolve(reopened(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        expect(sandbox.recoveries.count).toBe(0);
        expect(fake.deletes).toStrictEqual([name]);
        expect(fake.creates.length).toBe(2);
        expect(fake.sandboxes.get(name)?.state.value).toBe("started");
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("refuses a non-recursive create over an existing path", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        yield* Effect.promise(() => environment.createDir("folder", undefined, BACKGROUND_CONTEXT));

        const existing = yield* Effect.promise(() =>
          environment.createDir("folder", { recursive: false }, BACKGROUND_CONTEXT),
        );

        const missingParent = yield* Effect.promise(() =>
          environment.createDir("missing/child", { recursive: false }, BACKGROUND_CONTEXT),
        );

        const nested = yield* Effect.promise(() =>
          environment.createDir("missing/child", { recursive: true }, BACKGROUND_CONTEXT),
        );

        if (existing.ok) throw new Error("expected an existing directory to be refused");

        expect(existing.error.code).toBe("invalid");

        if (missingParent.ok) throw new Error("expected a missing parent to be refused");

        expect(missingParent.error.code).toBe("not_found");
        expect(nested.ok).toBe(true);
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("does not spill an empty output", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        const result = yield* Effect.promise(() =>
          environment.exec("true", { spill: { afterBytes: 1, afterLines: 0 } }, BACKGROUND_CONTEXT),
        );

        expect(result).toStrictEqual({ ok: true, value: { exitCode: 0 } });
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.live("preserves the output of an aborted command", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);
        const cancellation = aborting();

        const running = environment.exec(
          ["sh", "-c", "printf partial; sleep 2"],
          { spill: { afterBytes: 1, afterLines: 100 } },
          cancellation.context,
        );

        // Give the real process time to start and print before aborting; the
        // command still has ~1.5s of sleep left.
        yield* Effect.sleep("500 millis");
        cancellation.abort();

        const result = yield* Effect.promise(() => running);

        if (result.ok) throw new Error("expected the command to abort");

        expect(result.error.code).toBe("aborted");

        const spillPath = result.error.spillPath;

        if (spillPath === undefined) throw new Error("expected the output to be preserved");

        const spilled = yield* Effect.promise(() =>
          environment.readTextFile(spillPath, BACKGROUND_CONTEXT),
        );

        expect(spilled).toStrictEqual({ ok: true, value: "partial" });
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.live("preserves the output of a command that times out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;
        const env = yield* envOf(fake.client, { name: "agent" });

        const opened = yield* Effect.promise(() =>
          Promise.resolve(env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT)),
        );

        const environment = present(opened);

        const result = yield* Effect.promise(() =>
          environment.exec(
            ["sh", "-c", "printf partial; sleep 2"],
            // The budget only has to outlast process startup; the command still
            // sleeps 2s, so the timeout is real and the output is captured.
            { timeout: 0.5, spill: { afterBytes: 1, afterLines: 100 } },
            BACKGROUND_CONTEXT,
          ),
        );

        if (result.ok) throw new Error("expected the command to time out");

        expect(result.error.code).toBe("timeout");

        const spillPath = result.error.spillPath;

        if (spillPath === undefined) throw new Error("expected the output to be preserved");

        const spilled = yield* Effect.promise(() =>
          environment.readTextFile(spillPath, BACKGROUND_CONTEXT),
        );

        expect(spilled).toStrictEqual({ ok: true, value: "partial" });
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  // Exec and watch are covered by the adapter-specific tests: the fake command streams and watch events are not modelled here.
  const conformanceCases = Arr.filter(
    createEnvConformance({
      assertions: createExpectAssertions(expect),
      // The daemon resolves a link before it reports the path, so no entry can
      // name one and `noFollow` is refused as unsupported; the symlink cases
      // cannot run against this adapter.
      symlinks: false,
      listFiles: true,
      withEnv: (use) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const fake = yield* Effect.promise(() => makeFake());

            yield* Effect.ensuring(
              Effect.gen(function* () {
                const env = yield* envOf(fake.client, { name: "conformance" });

                const opened = yield* Effect.promise(() =>
                  env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT),
                );

                yield* Effect.promise(() => use(opened));
              }),
              Effect.promise(() => fake.dispose()),
            );
          }).pipe(Effect.provide(RuntimeContext.phantom)),
        ),
    }),
    (testCase) => !S.includes("exec")(testCase.name),
  );

  for (const testCase of conformanceCases) {
    it.live(testCase.name, () => Effect.promise(() => testCase.run()));
  }

  it.effect("maps the neutral idle policy to Daytona's create options", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;

        const Workspace = workspace(
          { image: "node:22-bookworm", run: ["apt-get update"] },
          { idle: { after: "15 minutes", action: "suspend" }, cwd: "work" },
          { client: fake.client, name: "agent" },
        );

        expect(Workspace.cwd).toBe("work");

        const env = yield* Workspace.env;

        yield* Effect.promise(() => env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT));

        expect(fake.creates[0]?.autoStopInterval).toBe(15);
        expect(fake.creates[0]?.autoDeleteInterval).toBeUndefined();
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it.effect("maps delete to auto-stop plus auto-delete and lets a create override win", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* scopedFake;

        const Workspace = workspace(
          Snapshot("TestWorkspace", { image: "node:22-bookworm" }),
          { idle: { after: "1 minute", action: "delete" } },
          { client: fake.client, name: "agent", create: { autoStopInterval: 5 } },
        );

        const env = yield* Workspace.env;

        yield* Effect.promise(() => env(target(ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT));

        expect(fake.creates[0]?.autoStopInterval).toBe(5);
        expect(fake.creates[0]?.autoDeleteInterval).toBe(0);
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    ),
  );

  it("rejects appended steps on a Dockerfile path", () => {
    expect(() => workspace({ dockerfile: "Dockerfile", run: ["apt-get update"] }, {})).toThrow(
      SandboxCapabilityError,
    );
  });
});
