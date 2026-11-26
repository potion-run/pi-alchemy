// oxlint-disable effecttsgo/async-function -- `ExecutionEnv` is pi-durable's Promise contract for files and processes, so this module exists to enter and leave Effect at that boundary; every `async` here is that boundary, not un-Effect control flow.
// oxlint-disable enfect/prefer-option-over-null -- these types are structural views of E2B's and pi-durable's own interfaces, which model absence with `undefined`; `Option` here would break assignability with the peer and change no behaviour.
import type { CreateSandboxOptions, ListSandboxesOptions } from "@alchemy.run/e2b";
import type { Context as PiContext } from "@earendil-works/chord/context";
import type { ConversationId, EnvTarget } from "@earendil-works/pi-durable";
import {
  err,
  ExecutionError,
  FileError,
  ok,
  toError,
  type ExecutionEnv,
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
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as S from "effect/String";
import { SandboxEnvError } from "./Errors.ts";
import {
  abortedResult,
  dirnameOf,
  failureOf,
  isAborted,
  isExcluded,
  joinPath,
  pathUnder,
  relativeTo,
  resolvePath,
  sandboxEnvError,
  memoizeOpen,
  type SandboxChild as SandboxEnvChild,
  type SandboxOutput as SandboxEnvOutput,
  type SandboxRunExit,
} from "./SandboxEnv.ts";
import { sandboxEnvironmentOf, type SandboxEnvironmentProvider } from "./SandboxEnvironment.ts";
import { pollWatcherOf } from "./SandboxWatch.ts";

/**
 * A failure the sandbox platform reported, read structurally.
 *
 * E2B's errors are `Schema.TaggedError` classes from a package this module
 * must not load at run time, so the adapter maps them by tag and message into
 * the portable `FileError` / `ExecutionError` the Harness speaks.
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
}

/**
 * The E2B metadata key that tags a sandbox with the conversation it serves.
 *
 * It is what makes a conversation's sandbox findable from any process: a
 * restarted Worker lists by this tag and connects to the sandbox it paused
 * instead of booting a second one and losing the conversation's files.
 */
export const CONVERSATION_METADATA_KEY = "pi.conversation";

/**
 * What the Harness tells an environment about the conversation it serves.
 * `read` is optional here because this adapter is also called directly by
 * tests; the Harness always passes it, and E2B reads files from the sandbox
 * instead.
 */
export type SandboxEnvTarget = Omit<EnvTarget, "read"> & {
  readonly read?: EnvTarget["read"];
};

/** What `envOf` accepts: the sandbox's create options and where relative paths resolve. */
export interface SandboxEnvOptions {
  /**
   * Passed to `sandboxes.create()` verbatim. The adapter adds
   * `metadata[CONVERSATION_METADATA_KEY]`; set `autoPause` (with `memory`) so
   * E2B pauses the sandbox instead of killing it when `timeout` expires, or
   * an idle conversation loses its files and boots a fresh sandbox.
   */
  readonly create?: CreateSandboxOptions;
  /** A relative path resolves against this; default the sandbox user's home. */
  readonly cwd?: string;
  /** What `~` expands to, and the default `cwd`. Default `/home/user`, E2B's `user` account. */
  readonly home?: string;
}

/** The conversation's environment; `PiDurable({ env })` takes it unchanged. */
export type SandboxEnv = (target: SandboxEnvTarget, context: PiContext) => Promise<ExecutionEnv>;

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

type WatchMatch = "direct" | "exact" | "subtree";

interface WatchPlan {
  readonly base: string;
  readonly root: string;
  readonly recursive: boolean;
  readonly match: WatchMatch;
  readonly exclude?: WatchTarget["exclude"];
}

/** The absolute path a watch event reports, or `undefined` when its target does not cover it. */
const watchPathOf = (plan: WatchPlan, event: SandboxWatchEvent): string | undefined => {
  if (event.name === undefined) return undefined;

  const changed = event.name === "" ? plan.root : pathUnder(plan.root, event.name);
  const relative = relativeTo(plan.base, changed);

  if (relative === undefined) return undefined;

  if (plan.match === "exact" && relative !== "") return undefined;

  if (plan.match === "direct" && S.includes("/")(relative)) return undefined;

  return isExcluded(relative, plan.exclude) ? undefined : changed;
};

const watchPlanFor = async (
  target: WatchTarget,
  base: string,
  statFile: (path: string, context: PiContext) => Promise<Result<FileInfo, FileError>>,
  context: PiContext,
): Promise<Result<WatchPlan, FileError>> => {
  const stat = await statFile(base, context);

  if (stat.ok) {
    if (stat.value.kind === "directory") {
      return ok({
        base,
        root: base,
        recursive: target.recursive === true,
        match: target.recursive === true ? "subtree" : "direct",
        exclude: target.exclude,
      });
    }

    return ok({
      base,
      root: dirnameOf(base),
      recursive: false,
      match: "exact",
      exclude: target.exclude,
    });
  }

  if (stat.error.code !== "not_found") return stat;

  // A missing target may be created with its ancestors in one write, so watch
  // the nearest existing ancestor and filter events back to the target.
  let ancestor = dirnameOf(base);

  for (;;) {
    const parentStat = await statFile(ancestor, context);

    if (parentStat.ok) {
      if (parentStat.value.kind === "directory") break;
    } else if (parentStat.error.code !== "not_found") {
      return parentStat;
    }

    const parent = dirnameOf(ancestor);

    if (parent === ancestor) break;

    ancestor = parent;
  }

  return ok({
    base,
    root: ancestor,
    recursive: true,
    match: target.recursive === true ? "subtree" : "exact",
    exclude: target.exclude,
  });
};

/** The open E2B handles a sandbox environment's provider uses. */
type SandboxFork = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) => Fiber.Fiber<A, E>;

/**
 * The E2B provider for the shared `ExecutionEnv`: file primitives over
 * `sandbox.files`, the native watch stream with its polling fallback, and one
 * process start.
 */
const providerOf = (
  sandbox: SandboxHandle,
  home: string,
  run: SandboxRunExit<RuntimeContext>,
  fork: SandboxFork,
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

  const watch = async (
    targets: ReadonlyArray<WatchTarget>,
    onChange: (change: FileChange) => void,
    context: PiContext,
  ): Promise<Result<FileWatcher, FileError>> => {
    const stats = await Promise.all(Arr.map(targets, (target) => statFile(target.path, context)));

    for (const stat of stats) {
      if (!stat.ok && stat.error.code !== "not_found") return stat;
    }

    if (Arr.some(stats, (stat) => stat.ok && stat.value.kind === "symlink")) {
      return pollWatcherOf({ stat: statFile, list, read: readBytes }, targets, onChange, context);
    }

    const plans: WatchPlan[] = [];

    for (const target of targets) {
      const plan = await watchPlanFor(target, target.path, statFile, context);

      if (!plan.ok) return plan;

      plans.push(plan.value);
    }

    const base = plans[0]?.base ?? "/";
    const started = Arr.map(plans, () => Deferred.makeUnsafe<void, FileError>());
    let active = true;
    let ready = false;
    let stopped: FileError | undefined;
    let fibers: ReadonlyArray<Fiber.Fiber<void, never>> = [];

    const halt = async () => {
      active = false;

      await run(Fiber.interruptAll(fibers));
    };

    const reach = (index: number, outcome: Effect.Effect<void, FileError>) => {
      const deferred = started[index];

      if (deferred !== undefined) Deferred.doneUnsafe(deferred, outcome);
    };

    const stop = (error: FileError) => {
      if (!active) return;

      active = false;
      stopped = error;

      if (ready) {
        try {
          onChange({ kind: "failed", error });
        } catch {
          // A callback that threw on a path cannot be handed the failure that stopped it.
        }
      }

      void halt();
    };

    const notify = (change: FileChange, plan: WatchPlan) => {
      if (!active) return;

      try {
        onChange(change);
      } catch (error) {
        stop(new FileError("unknown", toError(error).message, plan.base));
      }
    };

    fibers = Arr.map(plans, (plan, index) =>
      fork(
        sandbox.files.watch(plan.root, { recursive: plan.recursive }).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              reach(index, Effect.void);

              if (!active || !Predicate.isTagged(event, "Filesystem")) return;

              const changed = watchPathOf(plan, event);

              if (changed === undefined) return;

              notify({ kind: "paths", paths: [changed] }, plan);
            }),
          ),
          Effect.match({
            onFailure: (failure) => {
              const error = new FileError(fileCodeOf(failure), messageOf(failure), plan.base);

              reach(index, Effect.fail(error));
              stop(error);
            },
            onSuccess: () => {
              const error = new FileError(
                "unknown",
                "The E2B watch stream ended; the sandbox no longer reports file changes",
                plan.base,
              );

              reach(index, Effect.fail(error));
              stop(error);
            },
          }),
        ),
      ),
    );

    if (!active) void halt();

    const startup = await run(
      Effect.forEach(started, (deferred) => Deferred.await(deferred), {
        concurrency: Math.max(plans.length, 1),
      }),
      { signal: context.abortSignal },
    );

    if (Exit.isFailure(startup)) {
      void halt();

      const failure = Option.getOrUndefined(startup.cause.pipe(failureOf<FileError>));

      if (failure !== undefined) return err(failure);

      return err(
        isAborted(context)
          ? new FileError("aborted", "aborted", base)
          : new FileError("unknown", "The watch stream failed before it started", base),
      );
    }

    if (!active) {
      return err(
        stopped ?? new FileError("unknown", "The watch stream failed before it started", base),
      );
    }

    ready = true;

    return ok({ mode: "native", stop: halt });
  };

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

    if (result.error !== undefined && result.error !== "") {
      return err(new ExecutionError("spawn_error", result.error));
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
 * `create`. Inside this process the lookup is memoized, so concurrent uses of
 * one conversation share one sandbox and one create.
 *
 * The sandbox outlives the environment: `cleanup` kills nothing, because the
 * conversation resumes the same sandbox on its next wake.
 *
 * @requires alchemy/RuntimeContext
 */
export const envOf = Effect.fn("E2B.envOf")(function* (
  sandboxes: SandboxClient,
  options: SandboxEnvOptions = {},
): Effect.fn.Return<SandboxEnv, SandboxEnvError, RuntimeContext> {
  const services = yield* Effect.context<RuntimeContext>();
  const run: SandboxRunExit<RuntimeContext> = Effect.runPromiseExitWith(services);
  const fork: SandboxFork = Effect.runForkWith(services);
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

  const open = async (
    conversationId: ConversationId,
    context: PiContext,
  ): Promise<SandboxHandle> => {
    const tag = { [CONVERSATION_METADATA_KEY]: String(conversationId) };

    const found = await attempt(
      sandboxes.list({ metadata: tag, state: ["running", "paused"] }),
      "could not list its sandboxes",
      "check that the `E2B.CreateSandboxHttp` layer is provided and that the E2B binding's key is valid",
      context,
    );

    const existing = found[0];

    if (existing !== undefined) {
      return attempt(
        sandboxes.connect(existing.sandboxID),
        `could not resume sandbox ${existing.sandboxID}`,
        "kill the stale sandbox with `sandboxes.kill(id)` and let the next `env` call create a new one",
        context,
      );
    }

    return attempt(
      sandboxes.create({ ...create, metadata: { ...create.metadata, ...tag } }),
      "could not create one",
      "check that the bound template or snapshot exists, and set `autoPause` in `SandboxEnvOptions.create` so an idle sandbox pauses instead of dying",
      context,
    );
  };

  const sandboxFor = memoizeOpen(open);

  return async (target, context) => {
    const sandbox = await sandboxFor(target.conversationId, context);

    const cwd = resolvePath(target.cwd ?? options.cwd ?? home, {
      home,
      cwd: home,
      mode: "rooted",
    });

    return sandboxEnvironmentOf(providerOf(sandbox, home, run, fork), { cwd });
  };
});
