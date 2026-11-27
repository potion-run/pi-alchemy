// oxlint-disable effecttsgo/async-function -- `ExecutionEnv` is pi-durable's Promise contract for files and processes, so this module exists to enter and leave Effect at that boundary; every `async` here is that boundary, not un-Effect control flow.
// oxlint-disable enfect/prefer-option-over-null -- these types are structural views of E2B's and pi-durable's own interfaces, which model absence with `undefined`; `Option` here would break assignability with the peer and change no behaviour.
import {
  CreateSandbox,
  CreateSandboxHttp,
  providers as e2bProviders,
  Template,
  type CreateSandboxOptions,
  type ListSandboxesOptions,
  type Providers as E2BProviders,
  type SandboxBase,
  type TemplateProps,
} from "@alchemy.run/e2b";
import { BACKGROUND_CONTEXT, type Context as PiContext } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  err,
  ExecutionError,
  FileError,
  ok,
  type FileChange,
  type FileErrorCode,
  type FileInfo,
  type FileKind,
  type FileWatcher,
  type Result,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Sandbox from "alchemy/Sandbox";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { SandboxEnvError } from "./Errors.ts";
import {
  isSandboxImage,
  sandboxCwdSteps,
  sandboxImageOf,
  type ConversationSandbox,
  type SandboxEnv,
  type SandboxEnvTarget,
  type SandboxImage,
  type SandboxPolicy,
  type SandboxWorkspace,
} from "./Sandbox.ts";
import {
  abortedResult,
  failureOf,
  isAborted,
  isSpawnFailure,
  joinPath,
  resolvePath,
  sandboxEnvError,
  memoizeLease,
  type SandboxChild as SandboxEnvChild,
  type SandboxOutput as SandboxEnvOutput,
  type SandboxRunExit,
} from "./SandboxEnv.ts";
import { sandboxEnvironmentOf, type SandboxEnvironmentProvider } from "./SandboxEnvironment.ts";
import { pollWatcherOf } from "./SandboxWatch.ts";

/**
 * A failure the sandbox platform reported, read structurally.
 *
 * E2B's errors are tagged error classes from packages this module must not
 * load at run time, so the adapter maps them by tag and message into the
 * portable `FileError` / `ExecutionError` the Harness speaks.
 */
export interface SandboxFailure {
  // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-type -- E2B's tags are read structurally so this module never imports the peer's error classes; a Schema here would pull their schemas in.
  readonly _tag?: string | undefined;
  readonly message?: string | undefined;
  readonly cause?: unknown;
}

/** A file or directory inside a sandbox, as this adapter reads it; E2B's `EntryInfo` satisfies it. */
export interface SandboxEntry {
  readonly path: string;
  readonly name: string;
  /** E2B's `FILE_TYPE_*` name for the entry; a symlink reports the type of its target. */
  readonly type: string;
  /** Decimal byte count, as E2B sends it. */
  readonly size: string;
  /** ISO timestamp, when E2B reports one. */
  readonly modifiedTime?: string | undefined;
  readonly isSymlink: boolean;
}

/** An event from E2B's watched directory, read structurally so the peer's event classes stay unloaded. */
export interface SandboxWatchEvent {
  // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-type -- E2B's watch events are read structurally so this module never imports the peer's event classes; a Schema here would pull their schemas in.
  readonly _tag: string;
  readonly name?: string | undefined;
}

/** The sandbox file calls this adapter uses; E2B's `files` handle satisfies it. */
export interface SandboxFiles {
  read(path: string): Effect.Effect<Uint8Array, SandboxFailure, RuntimeContext>;
  write(
    path: string,
    data: string | Uint8Array,
  ): Effect.Effect<void, SandboxFailure, RuntimeContext>;
  list(
    path: string,
    options?: { readonly depth?: number },
  ): Effect.Effect<ReadonlyArray<SandboxEntry>, SandboxFailure, RuntimeContext>;
  stat(path: string): Effect.Effect<SandboxEntry, SandboxFailure, RuntimeContext>;
  remove(path: string): Effect.Effect<void, SandboxFailure, RuntimeContext>;
  makeDir(path: string): Effect.Effect<void, SandboxFailure, RuntimeContext>;
  move(
    source: string,
    destination: string,
  ): Effect.Effect<SandboxEntry, SandboxFailure, RuntimeContext>;
  /**
   * One call when the peer exposes it; the shared builder otherwise asks
   * `stat` and maps `not_found`.
   */
  exists?(path: string): Effect.Effect<boolean, SandboxFailure, RuntimeContext>;
  watch(
    path: string,
    options?: { readonly recursive?: boolean; readonly includeEntry?: boolean },
  ): Stream.Stream<SandboxWatchEvent, SandboxFailure, RuntimeContext>;
}

/** The start options this adapter applies; the rest of E2B's are not used. */
export type SandboxStartOptions = Pick<Sandbox.ExecOptions, "cwd" | "env">;

/** A command for the sandbox: a shell line, or a non-empty argument vector run without a shell. */
export type SandboxCommand = Sandbox.Command;

/** What a finished sandbox command printed; E2B's `ExecResult` satisfies it. */
export interface SandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** envd's reason a process could not run at all, such as a missing executable. */
  readonly error?: string | undefined;
}

/** One piece of a running command's output. */
export type SandboxOutput = SandboxEnvOutput;

/** A started command; closing what started it detaches, it keeps running. */
export interface SandboxChild extends SandboxEnvChild<
  SandboxFailure,
  RuntimeContext,
  SandboxExecResult
> {}

/** The sandbox calls one conversation's environment uses; E2B's `E2BSandbox` satisfies it. */
export interface SandboxHandle {
  readonly sandboxId: string;
  readonly files: SandboxFiles;
  start(
    command: SandboxCommand,
    options?: SandboxStartOptions,
  ): Effect.Effect<SandboxChild, SandboxFailure, RuntimeContext | Scope.Scope>;
}

/** The `E2B.CreateSandbox` client calls this adapter uses; its `SandboxesClient` satisfies it. */
export interface SandboxClient {
  create(
    options?: CreateSandboxOptions,
  ): Effect.Effect<SandboxHandle, SandboxFailure, RuntimeContext>;
  connect(
    sandboxId: string,
    options?: { readonly timeout?: number; readonly memory?: boolean },
  ): Effect.Effect<SandboxHandle, SandboxFailure, RuntimeContext>;
  list(
    options?: ListSandboxesOptions,
  ): Effect.Effect<ReadonlyArray<{ readonly sandboxID: string }>, SandboxFailure, RuntimeContext>;
  /** Kills a sandbox. Killing one that is already gone succeeds. */
  kill(sandboxId: string): Effect.Effect<void, SandboxFailure, RuntimeContext>;
}

/**
 * The E2B metadata key that tags a sandbox with the conversation it serves.
 *
 * It is what makes a conversation's sandbox findable from any process: a
 * restarted Worker lists by this tag and connects to the sandbox it paused
 * instead of booting a second one and losing the conversation's files.
 */
export const CONVERSATION_METADATA_KEY = "pi.conversation";

export type { SandboxEnvTarget } from "./Sandbox.ts";

/** What `envOf` accepts: the sandbox's create options and where relative paths resolve. */
export interface SandboxEnvOptions {
  /**
   * Passed to `sandboxes.create()` with the conversation tag merged into
   * `metadata`. Set `autoPause` so E2B pauses the sandbox instead of killing
   * it when `timeout` expires, and set `autoPauseMemory` to `false` for a
   * disk-only pause; without `autoPause`, an idle conversation loses its
   * files and boots a fresh sandbox.
   */
  readonly create?: CreateSandboxOptions;
  /** Used when the target names no `cwd`; a relative value resolves against `home`. Default: `home`. */
  readonly cwd?: string;
  /** What `~` expands to, and the fallback for `cwd`. Default `/home/user`, E2B's `user` account. */
  readonly home?: string;
}

export type { ConversationSandbox, SandboxEnv } from "./Sandbox.ts";

export { SandboxEnvError };

const DEFAULT_HOME = "/home/user";

const TEMP_ROOT = "/tmp";

const fileKindOf = (type: string): FileKind | undefined => {
  if (type === "FILE_TYPE_FILE") return "file";

  if (type === "FILE_TYPE_DIRECTORY") return "directory";

  if (type === "FILE_TYPE_SYMLINK") return "symlink";

  return undefined;
};

const messageOf = (failure: SandboxFailure): string =>
  failure.message === undefined || failure.message === ""
    ? `E2B reported ${failure._tag ?? "a failed call"}`
    : failure.message;

const fileCodeOf = (failure: SandboxFailure): FileErrorCode => {
  if (Predicate.isTagged(failure, "NotFound")) return "not_found";

  if (Predicate.isTagged(failure, "Forbidden") || Predicate.isTagged(failure, "Unauthorized")) {
    return "permission_denied";
  }

  return "unknown";
};

/** Whether a failed refresh means the sandbox was killed or removed, not a transient API failure. */
const missingSandbox = (cause: unknown): boolean => {
  if (!Schema.is(SandboxEnvError)(cause)) return false;

  const failure = cause.cause;

  return Predicate.isTagged(failure, "NotFound") || Predicate.isTagged(failure, "SandboxNotFound");
};

const fileErrorOf = (
  cause: Cause.Cause<SandboxFailure>,
  path: string,
  aborted: boolean,
): FileError => {
  const failure = Option.getOrUndefined(cause.pipe(failureOf));

  if (failure === undefined) {
    return aborted
      ? new FileError("aborted", "aborted", path)
      : new FileError("unknown", "The E2B sandbox call was interrupted before it answered", path);
  }

  const message = messageOf(failure);

  return new FileError(fileCodeOf(failure), message, path, new Error(message));
};

const executionErrorOf = (
  cause: Cause.Cause<SandboxFailure>,
  context: PiContext,
): ExecutionError => {
  if (isAborted(context)) return new ExecutionError("aborted", "aborted");

  const failure = Option.getOrUndefined(cause.pipe(failureOf));

  if (failure === undefined) {
    return new ExecutionError("unknown", "The E2B sandbox call was interrupted before it answered");
  }

  if (Predicate.isTagged(failure, "E2B.ExecTimedOut")) {
    return new ExecutionError("timeout", messageOf(failure));
  }

  if (Predicate.isTagged(failure, "SandboxNotRunning")) {
    return new ExecutionError(
      "unknown",
      `${messageOf(failure)}. The conversation's sandbox is paused or gone; a later \`env\` call resumes or replaces it`,
    );
  }

  return new ExecutionError("unknown", messageOf(failure), new Error(messageOf(failure)));
};

// oxlint-disable-next-line effecttsgo/crypto-random-uuid -- a temp name inside the sandbox only needs uniqueness, and `effect/crypto` is an unstable module this Worker-safe adapter does not pull in.
const uniqueName = (): string => globalThis.crypto.randomUUID();

const fileInfoOf = (entry: SandboxEntry, path: string): Result<FileInfo, FileError> => {
  const kind = entry.isSymlink ? "symlink" : fileKindOf(entry.type);

  if (kind === undefined) return err(new FileError("invalid", "Unsupported file type", path));

  const size = Number(entry.size);
  const mtime = entry.modifiedTime === undefined ? Number.NaN : Date.parse(entry.modifiedTime);

  return ok({
    name: entry.name,
    path,
    kind,
    size: Number.isFinite(size) ? size : 0,
    mtimeMs: Number.isFinite(mtime) ? mtime : 0,
  });
};

const startOptionsOf = (
  cwd: string,
  env: Readonly<Record<string, string>> | undefined,
): SandboxStartOptions => (env === undefined ? { cwd } : { cwd, env });

/**
 * The E2B provider for the shared `ExecutionEnv`: file primitives over
 * `sandbox.files`, the shared polling watcher, and one process start.
 */
const providerOf = (
  sandbox: SandboxHandle,
  home: string,
  run: SandboxRunExit<RuntimeContext>,
): SandboxEnvironmentProvider => {
  const file = async <A>(
    effect: Effect.Effect<A, SandboxFailure, RuntimeContext>,
    path: string,
    context: PiContext,
  ): Promise<Result<A, FileError>> => {
    const aborted = abortedResult<A>(context, path);

    if (aborted !== undefined) return aborted;

    const exit = await run(effect, { signal: context.abortSignal });

    return Exit.isSuccess(exit)
      ? ok(exit.value)
      : err(fileErrorOf(exit.cause, path, isAborted(context)));
  };

  const statFile = async (
    path: string,
    context: PiContext,
  ): Promise<Result<FileInfo, FileError>> => {
    const stat = await file(sandbox.files.stat(path), path, context);

    return stat.ok ? fileInfoOf(stat.value, path) : stat;
  };

  const list = async (
    path: string,
    context: PiContext,
  ): Promise<Result<ReadonlyArray<FileInfo>, FileError>> => {
    const listed = await file(sandbox.files.list(path, { depth: 1 }), path, context);

    if (!listed.ok) return listed;

    // An entry kind pi-durable cannot represent is skipped rather than failing
    // the whole listing; E2B's `FILE_TYPE_*` can name kinds beyond file/dir/link.
    return ok(
      Arr.flatMap(listed.value, (entry) => {
        const info = fileInfoOf(entry, entry.path);

        return info.ok ? [info.value] : [];
      }),
    );
  };

  const readBytes = (path: string, context: PiContext) =>
    file(sandbox.files.read(path), path, context);

  const writeBytes = (path: string, content: Uint8Array, context: PiContext) =>
    file(sandbox.files.write(path, content), path, context);

  const filesExists = sandbox.files.exists;

  const exists =
    filesExists === undefined
      ? undefined
      : (path: string, context: PiContext) => file(filesExists(path), path, context);

  const tempDir = async (
    prefix: string,
    context: PiContext,
  ): Promise<Result<string, FileError>> => {
    const path = joinPath([TEMP_ROOT, `${prefix}${uniqueName()}`]);
    const made = await file(sandbox.files.makeDir(path), path, context);

    return made.ok ? ok(path) : err(made.error);
  };

  const tempFile = async (
    prefix: string,
    suffix: string,
    context: PiContext,
  ): Promise<Result<string, FileError>> => {
    const path = joinPath([TEMP_ROOT, `${prefix}${uniqueName()}${suffix}`]);
    const written = await file(sandbox.files.write(path, ""), path, context);

    return written.ok ? ok(path) : err(written.error);
  };

  // envd's native watch is bound to the inode it opened, so it goes silent when
  // a target's parent is renamed away and the path is recreated. The shared
  // poller re-reads the path itself and survives that, which is what the
  // conformance contract requires; E2B peers with Daytona on one implementation.
  const watch = async (
    targets: ReadonlyArray<WatchTarget>,
    onChange: (change: FileChange) => void,
    context: PiContext,
  ): Promise<Result<FileWatcher, FileError>> =>
    await pollWatcherOf({ stat: statFile, list, read: readBytes }, targets, onChange, context);

  const runCommand = async (
    command: SandboxCommand,
    settings: {
      readonly cwd: string;
      readonly env?: Readonly<Record<string, string>> | undefined;
      readonly timeout?: number | undefined;
      readonly onChunk: (chunk: SandboxEnvOutput) => void;
    },
    context: PiContext,
  ): Promise<Result<{ readonly exitCode: number }, ExecutionError>> => {
    const duration =
      settings.timeout === undefined ? undefined : Duration.seconds(settings.timeout);

    const exit = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const child = yield* sandbox.start(command, startOptionsOf(settings.cwd, settings.env));
          let exited = false;

          yield* Effect.addFinalizer(() =>
            exited ? Effect.void : child.kill("SIGKILL").pipe(Effect.ignore),
          );

          const body = Effect.gen(function* () {
            yield* child.output.pipe(
              Stream.runForEach((chunk) => Effect.sync(() => settings.onChunk(chunk))),
            );

            const settled = yield* child.wait;
            exited = true;

            return settled;
          });

          return yield* duration === undefined
            ? Effect.asSome(body)
            : body.pipe(Effect.timeoutOption(duration));
        }),
      ),
      { signal: context.abortSignal },
    );

    if (Exit.isFailure(exit)) return err(executionErrorOf(exit.cause, context));

    if (Option.isNone(exit.value)) {
      return err(new ExecutionError("timeout", `timeout:${String(settings.timeout)}`));
    }

    const result = exit.value.value;

    // envd fills `error` with Go's `ExitError` text for every non-zero exit, so
    // the text cannot stand in for a failure to start — the status can.
    if (isSpawnFailure(result.exitCode)) {
      return err(
        new ExecutionError(
          "spawn_error",
          result.error === undefined || result.error === "" ? "exit status 127" : result.error,
        ),
      );
    }

    return ok({ exitCode: result.exitCode });
  };

  const provider: SandboxEnvironmentProvider = {
    id: `e2b:${sandbox.sandboxId}`,
    platform: "E2B",
    unsupportedInheritEnv:
      "E2B runs every command in the sandbox's own environment and cannot drop it; pass the complete `env` with `inheritEnv` unset",
    resolve: (path, cwd) => resolvePath(path, { home, cwd, mode: "rooted" }),
    readBytes,
    writeBytes,
    statFile,
    list,
    remove: (path, _recursive, context) => file(sandbox.files.remove(path), path, context),
    makeDir: (path, context) => file(sandbox.files.makeDir(path), path, context),
    move: async (source, destination, context) => {
      const moved = await file(sandbox.files.move(source, destination), destination, context);

      return moved.ok ? ok(undefined) : moved;
    },
    tempDir,
    tempFile,
    watch,
    runCommand,
  };

  return exists === undefined ? provider : { ...provider, exists };
};

const sandboxError = (what: string, fix: string, failure?: SandboxFailure): SandboxEnvError =>
  sandboxEnvError(
    `The conversation's E2B sandbox ${what}`,
    failure === undefined
      ? "The call was interrupted before E2B answered."
      : `E2B reported: ${messageOf(failure)}.`,
    fix,
    failure,
  );

/**
 * The conversation's environment, built on one E2B sandbox per conversation.
 *
 * The sandbox is found by `metadata[CONVERSATION_METADATA_KEY]` and resumed
 * with `connect`, so a restarted process joins the conversation's files
 * instead of booting a second sandbox; only a conversation without one gets
 * `create`. Within one `envOf` result the lookup is memoized, so concurrent
 * uses of one conversation share one sandbox and one create.
 *
 * The sandbox outlives the environment: `ExecutionEnv.cleanup` removes the
 * environment's temporary files and nothing else, because the conversation
 * resumes the same sandbox on its next wake.
 *
 * @requires alchemy/RuntimeContext
 */
export const envOf = Effect.fn("E2B.envOf")(function* (
  sandboxes: SandboxClient,
  options: SandboxEnvOptions = {},
): Effect.fn.Return<SandboxEnv, SandboxEnvError, RuntimeContext> {
  const services = yield* Effect.context<RuntimeContext>();
  const run: SandboxRunExit<RuntimeContext> = Effect.runPromiseExitWith(services);
  const home = options.home ?? DEFAULT_HOME;
  const create = options.create ?? {};

  if (create.metadata?.[CONVERSATION_METADATA_KEY] !== undefined) {
    return yield* SandboxEnvError.make({
      message: `\`envOf\` was given \`create.metadata.${CONVERSATION_METADATA_KEY}\`. The adapter owns that key: it is how a conversation finds its sandbox again. Fix: drop the key from \`SandboxEnvOptions.create.metadata\`; the adapter stamps the conversation id itself.`,
      cause: undefined,
    });
  }

  const attempt = async <A>(
    effect: Effect.Effect<A, SandboxFailure, RuntimeContext>,
    what: string,
    fix: string,
    context: PiContext,
  ): Promise<A> => {
    const exit = await run(effect, { signal: context.abortSignal });

    if (Exit.isSuccess(exit)) return exit.value;

    throw sandboxError(what, fix, Option.getOrUndefined(exit.cause.pipe(failureOf)));
  };

  const tagOf = (conversationId: ConversationId) => ({
    [CONVERSATION_METADATA_KEY]: String(conversationId),
  });

  const list = (conversationId: ConversationId, context: PiContext) =>
    attempt(
      sandboxes.list({ metadata: tagOf(conversationId), state: ["running", "paused"] }),
      "could not list its sandboxes",
      "check that the `E2B.CreateSandboxHttp` layer is provided and that the E2B binding's key is valid",
      context,
    );

  const open = async (
    conversationId: ConversationId,
    context: PiContext,
  ): Promise<SandboxHandle> => {
    const found = await list(conversationId, context);
    const current = found[0];

    if (current !== undefined) {
      return attempt(
        sandboxes.connect(current.sandboxID),
        `could not resume sandbox ${current.sandboxID}`,
        "kill the stale sandbox with `env.kill(conversationId)` and let the next `env` call create a new one",
        context,
      );
    }

    return attempt(
      sandboxes.create({ ...create, metadata: { ...create.metadata, ...tagOf(conversationId) } }),
      "could not create one",
      "check that the bound template or snapshot exists, and set `autoPause` in `SandboxEnvOptions.create` so an idle sandbox pauses instead of dying",
      context,
    );
  };

  const reconnect = (sandbox: SandboxHandle, _conversationId: ConversationId, context: PiContext) =>
    attempt(
      sandboxes.connect(sandbox.sandboxId),
      `could not resume sandbox ${sandbox.sandboxId}`,
      "kill the stale sandbox with `env.kill(conversationId)` and let the next `env` call create a new one",
      context,
    );

  // `open` finds or creates the sandbox; every later use resumes it through
  // `connect`, E2B's own "get me a running sandbox" call. Auto-pause can stop
  // the handle between uses, and a killed sandbox is reopened.
  const sandboxFor = memoizeLease(open, reconnect, missingSandbox);

  const kill = (conversationId: ConversationId): Effect.Effect<void, SandboxEnvError> =>
    Effect.tryPromise({
      try: async () => {
        const found = await list(conversationId, BACKGROUND_CONTEXT);

        for (const sandbox of found) {
          await attempt(
            sandboxes.kill(sandbox.sandboxID),
            `could not kill sandbox ${sandbox.sandboxID}`,
            "retry `env.kill(conversationId)`, or delete the sandbox in the E2B dashboard",
            BACKGROUND_CONTEXT,
          );
        }

        sandboxFor.forget(conversationId);
      },
      catch: (cause) =>
        Schema.is(SandboxEnvError)(cause)
          ? cause
          : sandboxError(
              "could not be killed",
              "retry `env.kill(conversationId)` and check the E2B binding's key",
            ),
    });

  const sandboxOf = (
    conversationId: ConversationId,
  ): Effect.Effect<ConversationSandbox, SandboxEnvError> =>
    Effect.tryPromise({
      try: () =>
        sandboxFor(conversationId, BACKGROUND_CONTEXT).then((sandbox) => ({
          sandboxId: sandbox.sandboxId,
          kill: kill(conversationId),
        })),
      catch: (cause) =>
        Schema.is(SandboxEnvError)(cause)
          ? cause
          : sandboxError(
              "could not be opened",
              "check that the E2B binding's key is valid and that the bound template exists",
            ),
    });

  const existing = (
    conversationId: ConversationId,
  ): Effect.Effect<Option.Option<ConversationSandbox>, SandboxEnvError> =>
    Effect.tryPromise({
      try: async () => {
        const found = await list(conversationId, BACKGROUND_CONTEXT);
        const sandbox = found[0];

        return sandbox === undefined
          ? Option.none<ConversationSandbox>()
          : Option.some({ sandboxId: sandbox.sandboxID, kill: kill(conversationId) });
      },
      catch: (cause) =>
        Schema.is(SandboxEnvError)(cause)
          ? cause
          : sandboxError(
              "could not be checked",
              "check that the `E2B.CreateSandboxHttp` layer is provided and that the E2B binding's key is valid",
            ),
    });

  const env = async (target: SandboxEnvTarget, context: PiContext) => {
    const sandbox = await sandboxFor(target.conversationId, context);

    const cwd = resolvePath(target.cwd ?? options.cwd ?? home, {
      home,
      cwd: home,
      mode: "rooted",
    });

    return sandboxEnvironmentOf(providerOf(sandbox, home, run), { cwd });
  };

  return Object.assign(env, { existing, sandboxOf, kill });
});

/** What the E2B provider accepts beside the neutral policy. */
export interface SandboxWorkspaceOptions {
  /**
   * Passed to `sandboxes.create()` as the escape hatch; it wins over the
   * fields the policy derives (`timeout`, `autoPause`, `autoPauseMemory`).
   */
  readonly create?: CreateSandboxOptions;
  /**
   * Use an existing client instead of the `E2B.CreateSandbox` binding. A host
   * that already owns the client passes it; a test passes a fake. The binding
   * and its HTTP layer are not read in this mode.
   */
  readonly client?: SandboxClient;
  /** What `~` expands to, and the fallback for a relative `cwd`. Default `/home/user`. */
  readonly home?: string;
}

/**
 * The E2B provider module: one value that answers "where do this
 * conversation's files and shell live?" from a base and a neutral policy.
 *
 * The base is a portable `SandboxImage` or an E2B `Template`/`Snapshot`. A
 * portable image is lowered to an E2B template, and the policy's `cwd` is
 * created for the sandbox user as a build step; a provider base owns its own
 * filesystem, so it must create that directory itself.
 *
 * Run `env` in the Worker init: it resolves `E2B.CreateSandbox` there, captures
 * the alchemy runtime `envOf` needs, and provides `E2B.CreateSandboxHttp`
 * itself, so the Worker names neither. The stack merges `providers` beside the
 * platform's. Swapping to Daytona is replacing the module that calls this
 * factory; the definition, the Worker, and the stack do not change.
 *
 * A construction failure is a defect: a bad image spec or the adapter-owned
 * `metadata.${CONVERSATION_METADATA_KEY}` is a programmer error. A sandbox that
 * cannot answer a call fails through the environment's own
 * `FileError`/`ExecutionError`.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the base and policy are the whole provider input, like `CreateSandbox(base)`; a data-last overload would invent a self.
export function workspace(
  base: SandboxBase | Effect.Effect<SandboxBase, never, E2BProviders> | SandboxImage,
  policy: SandboxPolicy,
  options: SandboxWorkspaceOptions & { readonly client: SandboxClient },
): SandboxWorkspace<ReturnType<typeof e2bProviders>, RuntimeContext>;
export function workspace(
  base: SandboxBase | Effect.Effect<SandboxBase, never, E2BProviders> | SandboxImage,
  policy?: SandboxPolicy,
  options?: SandboxWorkspaceOptions,
): SandboxWorkspace<ReturnType<typeof e2bProviders>, RuntimeContext | E2BProviders>;
export function workspace(
  base: SandboxBase | Effect.Effect<SandboxBase, never, E2BProviders> | SandboxImage,
  policy: SandboxPolicy = {},
  options: SandboxWorkspaceOptions = {},
): SandboxWorkspace<ReturnType<typeof e2bProviders>, RuntimeContext | E2BProviders> {
  const home = options.home ?? DEFAULT_HOME;
  const prepared = isSandboxImage(base) ? templateOf(base, policy, home) : base;
  const create = createOptionsOf(policy, options.create);
  const envOptions: Mutable<SandboxEnvOptions> = { create, home };

  if (policy.cwd !== undefined) envOptions.cwd = policy.cwd;

  // The client is resolved in the init, so a binding failure and a missing
  // runtime are the Worker's problem, not the env's.
  const env = Effect.gen(function* () {
    const client =
      options.client ?? (yield* CreateSandbox(prepared).pipe(Effect.provide(CreateSandboxHttp)));

    return yield* envOf(client, envOptions);
  }).pipe(Effect.orDie);

  return { env, providers: e2bProviders(), cwd: policy.cwd };
}

/** Lower a portable image to an E2B template, creating the policy cwd for the user. */
const templateOf = (image: SandboxImage, policy: SandboxPolicy, home: string) => {
  const spec = sandboxImageOf(image, "E2B");
  const run = [...spec.run, ...sandboxCwdSteps(policy, home, "user")];
  const props: Mutable<TemplateProps> = {};

  if (spec.image !== undefined) props.image = spec.image;

  if (spec.dockerfile !== undefined) props.dockerfile = spec.dockerfile;

  if (run.length > 0) props.run = run;

  return Template(spec.name, props);
};

/** The policy's idle rule as E2B's create options; an explicit override wins. */
const createOptionsOf = (
  policy: SandboxPolicy,
  explicit?: CreateSandboxOptions,
): CreateSandboxOptions => {
  const mapped: Mutable<CreateSandboxOptions> = {};

  if (policy.idle !== undefined) {
    mapped.timeout = Duration.toSeconds(policy.idle.after);
    mapped.autoPause = policy.idle.action === "suspend";

    if (policy.idle.action === "suspend") mapped.autoPauseMemory = false;
  }

  return { ...mapped, ...explicit };
};

/** The options objects this module builds field by field. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
