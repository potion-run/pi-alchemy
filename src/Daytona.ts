import type { Command, CreateSandboxClient, CreateSandboxInput } from "@alchemy.run/daytona";
// oxlint-disable effecttsgo/async-function -- pi-durable's `ExecutionEnv` is promise-based: every method must return a Promise, and this adapter enters the Effect runtime once per call through `runPromiseExitWith`.
// oxlint-disable effecttsgo/prefer-effect-string -- path arithmetic and shell quoting are plain string work; Effect's data-last `String` helpers (with `Option`-returning `indexOf`/`lastIndexOf`) add indirection, not safety, here.
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import type { EnvTarget } from "@earendil-works/pi-durable";
import {
  err,
  ExecutionError,
  FileError,
  ok,
  StreamDecoder,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type FileChange,
  type FileErrorCode,
  type FileInfo,
  type FileKind,
  type FileSystem,
  type FileWatcher,
  type LineScan,
  type Result,
  type Shell,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLine,
  type TextLineReader,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { SandboxEnvError } from "./Errors.ts";
import {
  abortedFailure,
  abortedResult,
  bytesOf,
  commandOf,
  concatBytes,
  dirnameOf,
  exceedsSpill,
  lineScanOf,
  normalizePath,
  timeoutSecondsOf,
} from "./SandboxEnv.ts";

/**
 * The alchemy runtime a sandbox client needs, read from the peer's own
 * signature so this module names no alchemy type and loads no alchemy code.
 */
export type SandboxRuntime = Effect.Services<ReturnType<CreateSandboxClient["create"]>>;

/** Every Daytona call this adapter makes can fail with a tagged, message-carrying error. */
export interface SandboxFault {
  readonly message: string;
}

/** A command for the sandbox: a shell line, or a non-empty argument vector run without a shell. */
export type SandboxCommand = Command;

/** The create options this adapter applies; the rest of Daytona's exec options it does not use. */
export interface SandboxCommandOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** One piece of a running command's output. */
export interface SandboxOutput {
  readonly fd: "stdout" | "stderr";
  readonly data: Uint8Array;
}

/** A started command; closing what started it detaches, it keeps running. */
export interface SandboxChild {
  readonly output: Stream.Stream<SandboxOutput, SandboxFault, SandboxRuntime>;
  readonly kill: () => Effect.Effect<void, SandboxFault, SandboxRuntime>;
  readonly wait: Effect.Effect<{ readonly exitCode: number }, SandboxFault, SandboxRuntime>;
}

/** The part of a Daytona sandbox record this adapter reads. */
export interface SandboxRecord {
  // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors Daytona's own `state?: SandboxState | undefined`; a narrower optional would make the peer's records unassignable.
  readonly state?: string | undefined;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors Daytona's own `recoverable?: boolean | undefined`; a narrower optional would make the peer's records unassignable.
  readonly recoverable?: boolean | undefined;
}

/** One entry as Daytona's file API reports it. */
export interface SandboxEntry {
  readonly name: string;
  readonly isDir: boolean;
  readonly mode: string;
  readonly size: number;
  readonly modifiedAt: string;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors Daytona's own `path?: string | undefined`; a narrower optional would make the peer's records unassignable.
  readonly path?: string | undefined;
}

/** A stored file; this adapter never reads the record back. */
export interface SandboxFile {
  readonly name: string;
  readonly path: string;
  readonly type: string;
}

/** What a Daytona mutation acknowledges with; this adapter never reads it. */
export interface SandboxAck {
  readonly acknowledged?: true;
}

/** The file operations a conversation's environment uses, typed structurally over Daytona's file API. */
export interface SandboxFiles {
  readonly downloadFile: (input: {
    readonly path: string;
  }) => Effect.Effect<Uint8Array, SandboxFault, SandboxRuntime>;
  readonly uploadFile: (input: {
    readonly path: string;
    readonly body: string | Uint8Array;
  }) => Effect.Effect<SandboxFile, SandboxFault, SandboxRuntime>;
  readonly listFiles: (input: {
    readonly path: string;
    readonly depth?: number;
  }) => Effect.Effect<ReadonlyArray<SandboxEntry>, SandboxFault, SandboxRuntime>;
  readonly getFileInfo: (input: {
    readonly path: string;
  }) => Effect.Effect<SandboxEntry, SandboxFault, SandboxRuntime>;
  readonly createFolder: (input: {
    readonly path: string;
    readonly mode: string;
  }) => Effect.Effect<SandboxAck, SandboxFault, SandboxRuntime>;
  readonly deleteFile: (input: {
    readonly path: string;
    readonly recursive?: boolean;
  }) => Effect.Effect<SandboxAck, SandboxFault, SandboxRuntime>;
  readonly moveFile: (input: {
    readonly source: string;
    readonly destination: string;
  }) => Effect.Effect<SandboxAck, SandboxFault, SandboxRuntime>;
}

/** What a conversation's environment uses of one sandbox; a real `DaytonaSandbox` satisfies it. */
export interface SandboxHandle {
  readonly sandboxId: string;
  readonly start: (
    command: SandboxCommand,
    options?: SandboxCommandOptions,
  ) => Effect.Effect<SandboxChild, SandboxFault, SandboxRuntime | Scope.Scope>;
  readonly fs: SandboxFiles;
  readonly info: {
    readonly getWorkDir: () => Effect.Effect<
      { readonly dir: string },
      SandboxFault,
      SandboxRuntime
    >;
    readonly getUserHomeDir: () => Effect.Effect<
      { readonly dir: string },
      SandboxFault,
      SandboxRuntime
    >;
  };
  /** Reads the sandbox's record; `state` and `recoverable` drive resume. */
  readonly getSandbox: () => Effect.Effect<SandboxRecord, SandboxFault, SandboxRuntime>;
  /** Resumes a stopped or archived sandbox. */
  readonly startSandbox: () => Effect.Effect<SandboxRecord, SandboxFault, SandboxRuntime>;
  /** Recovers a sandbox Daytona reports as failed and recoverable. */
  readonly recoverSandbox: () => Effect.Effect<SandboxRecord, SandboxFault, SandboxRuntime>;
}

/** The `CreateSandbox` operations an environment uses. */
export interface SandboxClient {
  readonly create: (
    input?: CreateSandboxInput,
  ) => Effect.Effect<SandboxHandle, SandboxFault, SandboxRuntime>;
  readonly get: (
    idOrName: string,
    // oxlint-disable-next-line enfect/prefer-option-over-null -- Daytona's client signals "no sandbox with this name" as `undefined`, and the adapter propagates the peer's shape.
  ) => Effect.Effect<SandboxHandle | undefined, SandboxFault, SandboxRuntime>;
  /** Deletes a sandbox, so a failed or destroyed one can be replaced by name. */
  readonly delete: (idOrName: string) => Effect.Effect<void, SandboxFault, SandboxRuntime>;
}

/** What `envOf` accepts. */
export interface SandboxEnvOptions {
  /**
   * Prefix of the conversation's sandbox name; the conversation id is
   * appended. Daytona sandbox names are unique per organization, so give each
   * stack and stage its own prefix. Default: `"pi"`.
   */
  readonly name?: string;
  /**
   * Passed to `sandboxes.create(...)` verbatim: snapshot, mounts, resources,
   * network rules, autostop. `name` belongs to the adapter — one name per
   * conversation — and is rejected here.
   */
  readonly create?: CreateSandboxInput;
  /** The conversation's working directory. Default: the sandbox's own working directory. */
  readonly cwd?: string;
}

/** The conversation's environment, as `PiDurable({ env })` accepts it. */
export type SandboxEnv = (target: EnvTarget, context: Context) => Promise<ExecutionEnv>;

export { SandboxEnvError };

const SANDBOX_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const POLL_STEP = "1 second";

const POLL_BUDGET = "5 minutes";

const HELPER_TIMEOUT_SECONDS = 60;

const NEWLINE = 0x0a;

type Run = <A, E>(effect: Effect.Effect<A, E, SandboxRuntime>, context?: Context) => Promise<A>;

const sandboxFailureOf = <E>(cause: Cause.Cause<E>): Option.Option<E> =>
  Cause.findErrorOption(cause);

const contextAborted = (context: Context): boolean => context.abortSignal?.aborted === true;

const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

const decodeText = (bytes: Uint8Array): string => textDecoder.decode(bytes);

const faultMessage = (cause: unknown): string =>
  Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)
    ? cause.message
    : "the sandbox reported no message";

const fileErrorCode = (cause: unknown): FileErrorCode => {
  if (Predicate.isTagged(cause, "NotFound") || Predicate.isTagged(cause, "SandboxNotFound")) {
    return "not_found";
  }

  if (Predicate.isTagged(cause, "Forbidden") || Predicate.isTagged(cause, "Unauthorized")) {
    return "permission_denied";
  }

  if (
    Predicate.isTagged(cause, "BadRequest") ||
    Predicate.isTagged(cause, "Conflict") ||
    Predicate.isTagged(cause, "InvalidInput") ||
    Predicate.isTagged(cause, "UnprocessableEntity")
  ) {
    return "invalid";
  }

  return "unknown";
};

const toFileError = (cause: unknown, path?: string): FileError =>
  new FileError(fileErrorCode(cause), faultMessage(cause), path);

const toExecutionError = (cause: unknown): ExecutionError =>
  new ExecutionError("unknown", faultMessage(cause));

const fileFailed = <A>(cause: unknown, path?: string): Result<A, FileError> =>
  err<A, FileError>(toFileError(cause, path));

const fileFailedWith = <A>(
  cause: unknown,
  context: Context,
  path?: string,
): Result<A, FileError> => {
  const aborted = abortedFailure(context, path);

  return err<A, FileError>(aborted ?? toFileError(cause, path));
};

const fileOk = <A>(value: A): Result<A, FileError> => ok<A, FileError>(value);

const executionFailed = (cause: unknown): Result<never, ExecutionError> =>
  err<never, ExecutionError>(toExecutionError(cause));

const environmentFailure = (what: string, cause: unknown): SandboxEnvError =>
  SandboxEnvError.make({
    message: `The agent ${what}. ${faultMessage(cause)}. Fix: check that the Daytona binding is available and that conversation's sandbox has not been deleted; \`envOf(sandboxes, options)\` opens one sandbox per conversation.`,
    cause,
  });

const invalidPrefixError = (prefix: string): SandboxEnvError =>
  SandboxEnvError.make({
    message: `The sandbox name prefix "${prefix}" is not a valid Daytona name. Daytona accepts letters, digits, dots, underscores and hyphens, starting with a letter or digit. Fix: pass \`envOf(sandboxes, { name: "${prefix.replaceAll(/[^A-Za-z0-9._-]/g, "-")}" })\` with a stack and stage suffix.`,
    cause: prefix,
  });

const ownedNameError = (name: string): SandboxEnvError =>
  SandboxEnvError.make({
    message: `The create options name the sandbox "${name}", but the environment owns that name. Fix: remove \`name\` from \`create\` and pass \`envOf(sandboxes, { name: "${name}" })\`, which appends the conversation id to the prefix.`,
    cause: name,
  });

/**
 * `~` and relative paths resolve against the sandbox's own cwd; unlike E2B this
 * adapter keeps a relative input relative, so `ExecutionEnv.absolutePath`
 * reports what the sandbox itself would use.
 */
const resolvePath = (cwd: string, home: string, path: string): string => {
  if (path === "" || path === ".") return cwd;

  if (path === "~") return home;

  if (path.startsWith("~/")) return normalizePath(`${home}/${path.slice(2)}`, "relative");

  if (path.startsWith("/")) return normalizePath(path, "relative");

  if (path.startsWith("file://")) {
    try {
      return normalizePath(decodeURIComponent(new URL(path).pathname), "relative");
    } catch {
      // A malformed file URL is an ordinary path, as the reference environment treats it.
    }
  }

  return normalizePath(`${cwd}/${path}`, "relative");
};

const joinPath = (parts: ReadonlyArray<string>): string =>
  normalizePath(Arr.join(parts, "/"), "relative");

const basename = (path: string): string => {
  const normalized = normalizePath(path, "relative");
  const index = normalized.lastIndexOf("/");

  return index === -1 ? normalized : normalized.slice(index + 1);
};

/** POSIX single-quote one argument for a shell line. */
const quote = (value: string): string =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

const fileKind = (info: SandboxEntry): FileKind => {
  if (info.isDir) return "directory";

  // Daytona reports Go's `os.FileMode.String()`, whose type character is `L`
  // for a symbolic link. `l` covers a POSIX-style mode from another daemon.
  return info.mode.startsWith("L") || info.mode.startsWith("l") ? "symlink" : "file";
};

const toFileInfo = (info: SandboxEntry, path: string): FileInfo => {
  const mtime = Date.parse(info.modifiedAt);

  return {
    name: info.name === "" ? basename(path) : info.name,
    path,
    kind: fileKind(info),
    size: info.size,
    mtimeMs: Number.isNaN(mtime) ? 0 : mtime,
  };
};

const countNewlines = (chunk: Uint8Array): number => {
  let count = 0;

  for (let index = chunk.indexOf(NEWLINE); index !== -1; index = chunk.indexOf(NEWLINE, index + 1))
    count++;

  return count;
};

const linesOf = (text: string): ReadonlyArray<TextLine> => {
  const lines: TextLine[] = [];
  let start = 0;

  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    lines.push({ text: text.slice(start, index), terminated: true });
    start = index + 1;
  }

  if (start < text.length) lines.push({ text: text.slice(start), terminated: false });

  return lines;
};

const ignoreFailure = <A>(
  effect: Effect.Effect<A, SandboxFault, SandboxRuntime>,
): Effect.Effect<void, never, SandboxRuntime> =>
  effect.pipe(
    Effect.match({
      onFailure: () => undefined,
      onSuccess: () => undefined,
    }),
  );

/** Run a started command to completion, killing its session on abort or timeout. */
const driveChild = async (
  run: Run,
  child: SandboxChild,
  settings: {
    // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors `ShellExecOptions`, whose optional fields may be explicitly absent.
    readonly callContext?: Context | undefined;
    // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors `ShellExecOptions`, whose optional fields may be explicitly absent.
    readonly timeout?: number | undefined;
    // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors `ShellExecOptions`, whose optional fields may be explicitly absent.
    readonly onChunk?: ((chunk: SandboxOutput) => void) | undefined;
  },
): Promise<Result<{ readonly exitCode: number }, ExecutionError>> => {
  const signal = settings.callContext?.abortSignal;
  const outcome = { aborted: signal?.aborted === true, timedOut: false, stopped: false };

  const stop = () => {
    if (outcome.stopped) return;
    outcome.stopped = true;
    void run(ignoreFailure(child.kill()));
  };

  if (outcome.aborted) {
    stop();

    return err(new ExecutionError("aborted", "aborted"));
  }

  const onAbort = () => {
    outcome.aborted = true;
    stop();
  };

  const timeoutMs = settings.timeout === undefined ? undefined : settings.timeout * 1000;

  const timer =
    timeoutMs === undefined
      ? undefined
      : // oxlint-disable-next-line effecttsgo/global-timers -- the timeout interrupts a promise-based drain, not an Effect fiber; `Effect.sleep` cannot reach into `driveChild`.
        setTimeout(() => {
          outcome.timedOut = true;
          stop();
        }, timeoutMs);

  signal?.addEventListener("abort", onAbort, { once: true });

  let drained: Result<void, ExecutionError>;

  try {
    drained = await run(
      child.output.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => settings.onChunk?.(chunk))),
        Effect.match({
          onFailure: (cause) => executionFailed(cause),
          onSuccess: () => ok<void, ExecutionError>(undefined),
        }),
      ),
      settings.callContext,
    );
  } catch (cause) {
    drained = err(toExecutionError(cause));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }

  if (outcome.aborted) return err(new ExecutionError("aborted", "aborted"));

  if (outcome.timedOut)
    return err(new ExecutionError("timeout", `timeout:${String(settings.timeout)}`));

  if (!drained.ok) return drained;

  // Only a command that ran to its own end is asked for an exit code: after a
  // kill, the peer may keep polling a session that no longer has one.
  const exit = await run(
    child.wait.pipe(
      Effect.match({
        onFailure: () => undefined,
        onSuccess: (value) => value,
      }),
    ),
    settings.callContext,
  ).catch(() => undefined);

  if (exit === undefined) {
    return err(new ExecutionError("unknown", "The sandbox did not report the command's exit code"));
  }

  return ok({ exitCode: exit.exitCode });
};

interface CommandSettings {
  // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors the optional fields of pi-durable's `ShellExecOptions`, which the adapter passes through unchanged.
  readonly cwd?: string | undefined;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors the optional fields of pi-durable's `ShellExecOptions`, which the adapter passes through unchanged.
  readonly env?: Readonly<Record<string, string>> | undefined;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors the optional fields of pi-durable's `ShellExecOptions`, which the adapter passes through unchanged.
  readonly timeout?: number | undefined;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors the optional fields of pi-durable's `ShellExecOptions`, which the adapter passes through unchanged.
  readonly callContext?: Context | undefined;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors the optional fields of pi-durable's `ShellExecOptions`, which the adapter passes through unchanged.
  readonly onChunk?: ((chunk: SandboxOutput) => void) | undefined;
}

interface ShellOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface CallbackState {
  failed: boolean;
  error?: ExecutionError;
}

interface OutputTap {
  readonly push: (chunk: SandboxOutput) => void;
  readonly finish: () => {
    readonly callback: CallbackState;
    readonly raw: ReadonlyArray<Uint8Array>;
    readonly spilled: boolean;
  };
}

/**
 * Decode a command's output for its caller, keep the raw bytes for `spill`, and
 * remember whether the caller's thresholds were crossed.
 */
const makeOutputTap = (context: Context, options?: ShellExecOptions): OutputTap => {
  const stdout = new StreamDecoder();
  const stderr = new StreamDecoder();
  const raw: Uint8Array[] = [];
  const counts = { bytes: 0, newlines: 0, spill: false };
  const callback: CallbackState = { failed: false };

  const emit = (text: string, stream: "stdout" | "stderr") => {
    if (text === "" || options?.onOutput === undefined || callback.failed) return;

    try {
      options.onOutput(text, context, { stream });
    } catch (cause) {
      callback.failed = true;
      callback.error = new ExecutionError("callback_error", faultMessage(cause));
    }
  };

  const spill = options?.spill;

  return {
    push: (chunk) => {
      if (callback.failed) return;

      raw.push(chunk.data);
      counts.bytes += chunk.data.length;
      counts.newlines += countNewlines(chunk.data);

      if (spill !== undefined && !counts.spill) {
        const lastByte = chunk.data[chunk.data.length - 1] ?? NEWLINE;
        const lines = counts.newlines + (counts.bytes > 0 && lastByte !== NEWLINE ? 1 : 0);
        counts.spill = exceedsSpill(counts.bytes, lines, spill);
      }

      emit((chunk.fd === "stdout" ? stdout : stderr).decode(chunk.data), chunk.fd);
    },
    finish: () => {
      emit(stdout.decode(), "stdout");
      emit(stderr.decode(), "stderr");

      return { callback, raw, spilled: counts.spill };
    },
  };
};

const sandboxName = (prefix: string, conversationId: string): string =>
  `${prefix}-${conversationId}`;

const isStarted = (record: SandboxRecord): boolean => record.state === "started";

/** States a sandbox stops moving from; resuming waits for one of these first. */
const SETTLED_STATES: ReadonlySet<string> = new Set([
  "archived",
  "build_failed",
  "destroyed",
  "error",
  "paused",
  "started",
  "stopped",
]);

const waitFor = (sandbox: SandboxHandle, settled: boolean) =>
  sandbox.getSandbox().pipe(
    Effect.repeat({
      schedule: Schedule.spaced(POLL_STEP).pipe(Schedule.upTo({ duration: POLL_BUDGET })),
      until: (record) =>
        record.state !== undefined &&
        (settled ? SETTLED_STATES.has(record.state) : isStarted(record)),
    }),
    Effect.filterOrFail(
      (record: SandboxRecord) =>
        record.state !== undefined &&
        (settled ? SETTLED_STATES.has(record.state) : isStarted(record)),
      (record) =>
        ({
          message: `the sandbox did not reach ${settled ? "a settled state" : "`started`"} within ${POLL_BUDGET} (last state: ${record.state ?? "unknown"})`,
        }) satisfies SandboxFault,
    ),
  );

const waitUntilStarted = Effect.fn("Daytona.waitUntilStarted")(function* (sandbox: SandboxHandle) {
  yield* waitFor(sandbox, false);

  return sandbox;
});

// oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors Daytona's optional `state`, which is absent while the daemon has not reported one.
const isGone = (state: string | undefined): boolean =>
  state === "destroyed" || state === "destroying";

// oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors Daytona's optional `state`, which is absent while the daemon has not reported one.
const isFailed = (state: string | undefined): boolean =>
  state === "build_failed" || state === "error";

const inputOf = (name: string, create?: CreateSandboxInput): CreateSandboxInput =>
  create === undefined ? { name } : { ...create, name };

const replaceSandbox = (sandboxes: SandboxClient, name: string, create?: CreateSandboxInput) =>
  Effect.gen(function* () {
    yield* sandboxes.delete(name);

    return yield* sandboxes.create(inputOf(name, create));
  });

const ensureSandbox = Effect.fn("Daytona.ensureSandbox")(function* (
  sandboxes: SandboxClient,
  name: string,
  create?: CreateSandboxInput,
) {
  const existing = yield* sandboxes.get(name);

  if (existing === undefined) return yield* sandboxes.create(inputOf(name, create));

  const observed = yield* existing.getSandbox();

  // A sandbox mid-transition (starting, stopping, archiving) rejects a start;
  // let it settle, then resume it from there.
  const settled =
    observed.state !== undefined && SETTLED_STATES.has(observed.state)
      ? observed
      : yield* waitFor(existing, true);

  if (isGone(settled.state)) return yield* replaceSandbox(sandboxes, name, create);

  if (isFailed(settled.state)) {
    if (settled.recoverable === true) {
      yield* existing.recoverSandbox();
      yield* waitUntilStarted(existing);

      return existing;
    }

    return yield* replaceSandbox(sandboxes, name, create);
  }

  if (!isStarted(settled)) yield* existing.startSandbox();
  yield* waitUntilStarted(existing);

  return existing;
});

/**
 * The conversation's environment, over one Daytona sandbox per conversation.
 *
 * Also the effect that opens the sandbox, resumes a stopped or archived one,
 * and captures the alchemy runtime the sandbox calls need. A different
 * conversation gets its own sandbox. Closing the environment does not delete
 * the sandbox: it is the conversation's, and the conversation may wake again.
 *
 * ```typescript
 * Effect.gen(function* () {
 *   const env = yield* Daytona.envOf(Daytona.CreateSandbox(Base), { name: "my-agent-dev" });
 *   const agent = yield* PiDurable({ models, env });
 *   return agent;
 * })
 * ```
 */
export const envOf = Effect.fn("Daytona.envOf")(function* (
  sandboxes: SandboxClient,
  options: SandboxEnvOptions = {},
) {
  const prefix = options.name ?? "pi";

  if (!SANDBOX_NAME.test(prefix)) return yield* invalidPrefixError(prefix);

  if (options.create?.name !== undefined) return yield* ownedNameError(options.create.name);

  const services = yield* Effect.context<SandboxRuntime>();

  const run: Run = async (effect, callContext) => {
    const exit = await Effect.runPromiseExitWith(services)(
      effect,
      callContext === undefined ? undefined : { signal: callContext.abortSignal },
    );

    if (Exit.isSuccess(exit)) return exit.value;

    const failure = sandboxFailureOf(exit.cause);

    if (Option.isSome(failure)) throw failure.value;

    throw new Error(
      callContext?.abortSignal?.aborted === true
        ? "The sandbox call was aborted"
        : "The Daytona sandbox call was interrupted before it answered",
    );
  };

  const opened = new Map<string, Promise<OpenedSandbox>>();

  const openFor = (conversationId: string, callContext: Context): Promise<OpenedSandbox> => {
    const existing = opened.get(conversationId);

    if (existing !== undefined) return existing;

    const opening = run(openSandbox(sandboxes, options, prefix, conversationId), callContext).then(
      (value) => value,
      (cause: unknown) => {
        opened.delete(conversationId);
        throw cause;
      },
    );

    opened.set(conversationId, opening);

    return opening;
  };

  const env: SandboxEnv = (target, callContext) =>
    openFor(String(target.conversationId), callContext).then(({ sandbox, workdir, home }) =>
      makeEnvironment({
        sandbox,
        cwd: resolvePath(workdir, home, options.cwd ?? target.cwd ?? "."),
        home,
        run,
      }),
    );

  return env;
});

interface OpenedSandbox {
  readonly sandbox: SandboxHandle;
  readonly workdir: string;
  readonly home: string;
}

const openSandbox = Effect.fn("Daytona.openSandbox")(function* (
  sandboxes: SandboxClient,
  options: SandboxEnvOptions,
  prefix: string,
  conversationId: string,
) {
  const name = sandboxName(prefix, conversationId);

  const sandbox = yield* ensureSandbox(sandboxes, name, options.create).pipe(
    Effect.mapError((cause: SandboxFault) =>
      environmentFailure(
        `could not open sandbox \`${name}\` for conversation \`${conversationId}\``,
        cause,
      ),
    ),
  );

  const workdir = yield* sandbox.info.getWorkDir().pipe(
    Effect.mapBoth({
      onFailure: (cause: SandboxFault) =>
        environmentFailure("could not read the sandbox working directory", cause),
      onSuccess: (response) => response.dir,
    }),
  );

  const home = yield* sandbox.info.getUserHomeDir().pipe(
    Effect.mapBoth({
      onFailure: (cause: SandboxFault) =>
        environmentFailure("could not read the sandbox home directory", cause),
      onSuccess: (response) => response.dir,
    }),
  );

  return { sandbox, workdir, home } satisfies OpenedSandbox;
});

interface EnvironmentTools {
  readonly sandbox: SandboxHandle;
  readonly cwd: string;
  readonly home: string;
  readonly run: Run;
}

const makeEnvironment = ({ sandbox, cwd, home, run }: EnvironmentTools): ExecutionEnv => {
  const tempPaths = new Set<string>();
  const resolve = (path: string): string => resolvePath(cwd, home, path);

  const runCommand = async (
    command: SandboxCommand,
    settings: CommandSettings,
  ): Promise<Result<{ readonly exitCode: number }, ExecutionError>> => {
    if (settings.callContext?.abortSignal?.aborted === true) {
      return err(new ExecutionError("aborted", "aborted"));
    }

    try {
      const child = await run(
        Effect.scoped(
          sandbox.start(
            command,
            settings.env === undefined
              ? { cwd: settings.cwd === undefined ? cwd : resolve(settings.cwd) }
              : {
                  cwd: settings.cwd === undefined ? cwd : resolve(settings.cwd),
                  env: settings.env,
                },
          ),
        ),
        settings.callContext,
      );

      return await driveChild(run, child, {
        callContext: settings.callContext,
        timeout: settings.timeout,
        onChunk: settings.onChunk,
      });
    } catch (cause) {
      if (settings.callContext !== undefined && contextAborted(settings.callContext)) {
        return err(new ExecutionError("aborted", "aborted"));
      }

      return err(
        new ExecutionError(
          "spawn_error",
          `The sandbox could not start the command: ${faultMessage(cause)}`,
        ),
      );
    }
  };

  const shell = async (
    script: string,
    context: Context,
  ): Promise<Result<ShellOutcome, ExecutionError>> => {
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];

    const result = await runCommand(script, {
      timeout: HELPER_TIMEOUT_SECONDS,
      callContext: context,
      onChunk: (chunk) =>
        chunk.fd === "stdout" ? stdout.push(chunk.data) : stderr.push(chunk.data),
    });

    if (!result.ok) return result;

    return ok({
      exitCode: result.value.exitCode,
      stdout: decodeText(concatBytes(stdout)),
      stderr: decodeText(concatBytes(stderr)),
    });
  };

  const statFile = async (path: string, context: Context): Promise<Result<FileInfo, FileError>> => {
    const absolute = resolve(path);

    return await run(
      sandbox.fs.getFileInfo({ path: absolute }).pipe(
        Effect.match({
          onFailure: (cause) => fileFailed<FileInfo>(cause, absolute),
          onSuccess: (entry) => fileOk(toFileInfo(entry, absolute)),
        }),
      ),
      context,
    ).catch((cause: unknown) => fileFailedWith<FileInfo>(cause, context, absolute));
  };

  const readBytes = async (
    path: string,
    context: Context,
  ): Promise<Result<Uint8Array, FileError>> => {
    const absolute = resolve(path);

    const read = await run(
      sandbox.fs.downloadFile({ path: absolute }).pipe(
        Effect.match({
          onFailure: (cause) => fileFailed<Uint8Array>(cause, absolute),
          onSuccess: (bytes) => fileOk(bytes),
        }),
      ),
      context,
    ).catch((cause: unknown) => fileFailedWith<Uint8Array>(cause, context, absolute));

    if (read.ok) return read;
    // A directory reads as an empty or failed download depending on the
    // daemon; stat once on the failure path so the caller gets the exact code.
    const info = await statFile(absolute, context);

    return info.ok && info.value.kind === "directory"
      ? err(
          new FileError("is_directory", "EISDIR: illegal operation on a directory, read", absolute),
        )
      : read;
  };

  const readText = async (path: string, context: Context): Promise<Result<string, FileError>> => {
    const bytes = await readBytes(path, context);

    return bytes.ok ? ok(decodeText(bytes.value)) : bytes;
  };

  const list = async (
    path: string,
    context: Context,
  ): Promise<Result<ReadonlyArray<FileInfo>, FileError>> => {
    const absolute = resolve(path);

    const listed = await run(
      sandbox.fs.listFiles({ path: absolute, depth: 1 }).pipe(
        Effect.match({
          onFailure: (cause) => fileFailed<ReadonlyArray<SandboxEntry>>(cause, absolute),
          onSuccess: (entries) => fileOk<ReadonlyArray<SandboxEntry>>(entries),
        }),
      ),
      context,
    ).catch((cause: unknown) =>
      fileFailedWith<ReadonlyArray<SandboxEntry>>(cause, context, absolute),
    );

    if (!listed.ok) {
      const info = await statFile(absolute, context);

      return info.ok && info.value.kind !== "directory"
        ? err(new FileError("not_directory", "ENOTDIR: not a directory", absolute))
        : listed;
    }

    return ok(
      Arr.map(listed.value, (entry) =>
        toFileInfo(
          entry,
          entry.path === undefined ? joinPath([absolute, entry.name]) : resolve(entry.path),
        ),
      ),
    );
  };

  const writeBytes = async (
    path: string,
    content: Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> => {
    const absolute = resolve(path);
    const parent = dirnameOf(absolute);

    const made = await run(
      sandbox.fs.createFolder({ path: parent, mode: "755" }).pipe(
        Effect.match({
          onFailure: (cause) => fileFailed<void>(cause, parent),
          onSuccess: () => fileOk<void>(undefined),
        }),
      ),
      context,
    ).catch((cause: unknown) => fileFailedWith<void>(cause, context, parent));

    if (!made.ok) {
      const info = await statFile(parent, context);

      if (!(info.ok && info.value.kind === "directory")) return made;
    }

    return await run(
      sandbox.fs.uploadFile({ path: absolute, body: content }).pipe(
        Effect.match({
          onFailure: (cause) => fileFailed<void>(cause, absolute),
          onSuccess: () => fileOk<void>(undefined),
        }),
      ),
      context,
    ).catch((cause: unknown) => fileFailedWith<void>(cause, context, absolute));
  };

  const createDirAt = async (
    path: string,
    context: Context,
    recursive?: boolean,
  ): Promise<Result<void, FileError>> => {
    const absolute = resolve(path);

    if (recursive === false) {
      const existing = await statFile(absolute, context);

      if (existing.ok)
        return err(new FileError("invalid", "EEXIST: file already exists", absolute));
      const parent = dirnameOf(absolute);
      const parentInfo = await statFile(parent, context);

      if (!parentInfo.ok) return parentInfo;

      if (parentInfo.value.kind !== "directory") {
        return err(new FileError("not_directory", "ENOTDIR: not a directory", parent));
      }
    }

    return await run(
      sandbox.fs.createFolder({ path: absolute, mode: "755" }).pipe(
        Effect.match({
          onFailure: (cause) => fileFailed<void>(cause, absolute),
          onSuccess: () => fileOk<void>(undefined),
        }),
      ),
      context,
    ).catch((cause: unknown) => fileFailedWith<void>(cause, context, absolute));
  };

  const removeAt = async (
    path: string,
    context: Context,
    options?: { readonly recursive?: boolean; readonly force?: boolean },
  ): Promise<Result<void, FileError>> => {
    const absolute = resolve(path);
    const recursive = options?.recursive === true;

    if (!recursive && options?.force !== true) {
      const info = await statFile(absolute, context);

      if (info.ok && info.value.kind === "directory") {
        return err(
          new FileError("is_directory", "EISDIR: illegal operation on a directory, rm", absolute),
        );
      }
    }

    const removed = await run(
      sandbox.fs.deleteFile({ path: absolute, recursive }).pipe(
        Effect.match({
          onFailure: (cause) => fileFailed<void>(cause, absolute),
          onSuccess: () => fileOk<void>(undefined),
        }),
      ),
      context,
    ).catch((cause: unknown) => fileFailedWith<void>(cause, context, absolute));

    if (options?.force === true && !removed.ok && removed.error.code === "not_found")
      return ok(undefined);

    return removed;
  };

  const realpath = async (path: string, context: Context): Promise<Result<string, FileError>> => {
    const absolute = resolve(path);
    const result = await shell(`realpath -- ${quote(absolute)}`, context);

    if (!result.ok) {
      return err(
        result.error.code === "aborted"
          ? new FileError("aborted", "aborted", absolute)
          : new FileError("unknown", result.error.message, absolute),
      );
    }

    if (result.value.exitCode !== 0) {
      const info = await statFile(absolute, context);

      if (!info.ok) return info;

      return err(
        new FileError("unknown", result.value.stderr.trim() || "realpath failed", absolute),
      );
    }

    return ok(result.value.stdout.trim());
  };

  const tempPath = async (
    prefix: string,
    suffix: string,
    context: Context,
  ): Promise<Result<string, FileError>> => {
    if (prefix.includes("/") || suffix.includes("/")) {
      return err(
        new FileError(
          "invalid",
          "A sandbox temp name cannot contain a path separator; files live under /tmp",
        ),
      );
    }

    const result = await shell(`mktemp /tmp/${quote(prefix)}XXXXXX`, context);

    if (!result.ok) {
      return err(
        result.error.code === "aborted"
          ? new FileError("aborted", "aborted")
          : new FileError("unknown", result.error.message),
      );
    }

    if (result.value.exitCode !== 0) {
      return err(new FileError("unknown", result.value.stderr.trim() || "mktemp failed"));
    }

    const created = result.value.stdout.trim();

    if (suffix === "") {
      tempPaths.add(created);

      return ok(created);
    }

    // mktemp requires the X run at the end of its template; the suffix is
    // applied by renaming the fresh file, which can race only with ourselves.
    const named = `${created}${suffix}`;

    const moved = await run(
      sandbox.fs.moveFile({ source: created, destination: named }).pipe(
        Effect.match({
          onFailure: (cause) => fileFailed<void>(cause, created),
          onSuccess: () => fileOk<void>(undefined),
        }),
      ),
      context,
    ).catch((cause: unknown) => fileFailedWith<void>(cause, context, created));

    if (!moved.ok) return moved;
    tempPaths.add(named);

    return ok(named);
  };

  const tempDirPath = async (
    prefix: string,
    context: Context,
  ): Promise<Result<string, FileError>> => {
    if (prefix.includes("/")) {
      return err(
        new FileError(
          "invalid",
          "A sandbox temp name cannot contain a path separator; directories live under /tmp",
        ),
      );
    }

    const result = await shell(`mktemp -d /tmp/${quote(prefix)}XXXXXX`, context);

    if (!result.ok) {
      return err(
        result.error.code === "aborted"
          ? new FileError("aborted", "aborted")
          : new FileError("unknown", result.error.message),
      );
    }

    if (result.value.exitCode !== 0) {
      return err(new FileError("unknown", result.value.stderr.trim() || "mktemp -d failed"));
    }

    const created = result.value.stdout.trim();

    tempPaths.add(created);

    return ok(created);
  };

  const writeFileBytes = async (
    path: string,
    content: Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> => {
    const aborted = abortedResult<void>(context, path);

    return aborted ?? (await writeBytes(path, content, context));
  };

  const fileSystem: FileSystem = {
    id: sandbox.sandboxId,
    cwd,

    absolutePath: (path, context) => {
      const aborted = abortedResult<string>(context, path);

      return Promise.resolve(aborted ?? ok(resolve(path)));
    },

    joinPath: (parts, context) => {
      const aborted = abortedResult<string>(context);

      return Promise.resolve(aborted ?? ok(joinPath(parts)));
    },

    readTextFile: async (path, context) => {
      const aborted = abortedResult<string>(context, path);

      return aborted ?? (await readText(path, context));
    },

    openTextLineReader: async (path, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<TextLineReader>(context, absolute);

      if (aborted !== undefined) return aborted;
      const text = await readText(path, context);

      if (!text.ok) return text;
      const lines = linesOf(text.value);
      const state = { closed: false, cursor: 0 };

      return ok({
        readLine: (callContext) => {
          if (state.closed) {
            return Promise.resolve(
              err(new FileError("invalid", "The line reader is closed", absolute)),
            );
          }

          const aborted = abortedFailure(callContext, absolute);

          return Promise.resolve(aborted === undefined ? ok(lines[state.cursor++]) : err(aborted));
        },
        close: async () => {
          state.closed = true;
          state.cursor = lines.length;
        },
      });
    },

    readTextLines: async (path, options, context) => {
      if (options?.maxLines !== undefined && options.maxLines <= 0) return ok([]);
      const aborted = abortedResult<string[]>(context, path);

      if (aborted !== undefined) return aborted;
      const text = await readText(path, context);

      if (!text.ok) return text;
      const lines = Arr.map(linesOf(text.value), (line) => line.text);

      return ok(lines.slice(0, options?.maxLines ?? lines.length));
    },

    readBinaryFile: async (path, context) => {
      const aborted = abortedResult<Uint8Array>(context, path);

      return aborted ?? (await readBytes(path, context));
    },

    openBinaryReader: async (path, options, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<BinaryReader>(context, absolute);

      if (aborted !== undefined) return aborted;
      const info = await statFile(absolute, context);

      if (!info.ok) return info;

      if (info.value.kind === "directory") {
        return err(
          new FileError("is_directory", "EISDIR: illegal operation on a directory, read", absolute),
        );
      }

      if (options?.noFollow === true && info.value.kind === "symlink") {
        return err(new FileError("invalid", "Refusing to follow a symbolic link", absolute));
      }

      const bytes = await readBytes(absolute, context);

      if (!bytes.ok) return bytes;
      const state = { closed: false };

      return ok({
        info: (callContext) => {
          if (state.closed) {
            return Promise.resolve(
              err(new FileError("invalid", "The binary reader is closed", absolute)),
            );
          }

          const cancelled = abortedResult<FileInfo>(callContext, absolute);

          return Promise.resolve(cancelled ?? ok(info.value));
        },
        read: (offset, length, callContext) => {
          if (state.closed) {
            return Promise.resolve(
              err(new FileError("invalid", "The binary reader is closed", absolute)),
            );
          }

          const cancelled = abortedResult<Uint8Array>(callContext, absolute);

          if (cancelled !== undefined) return Promise.resolve(cancelled);

          if (
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            !Number.isSafeInteger(length) ||
            length < 0
          ) {
            return Promise.resolve(
              err(new FileError("invalid", "Invalid offset or length for a binary read", absolute)),
            );
          }

          return Promise.resolve(ok(bytes.value.subarray(offset, offset + length)));
        },
        scanLines: (range, callContext): Promise<Result<LineScan, FileError>> => {
          if (state.closed) {
            return Promise.resolve(
              err(new FileError("invalid", "The binary reader is closed", absolute)),
            );
          }

          const cancelled = abortedResult<LineScan>(callContext, absolute);

          if (cancelled !== undefined) return Promise.resolve(cancelled);

          if (
            !Number.isSafeInteger(range.startLine) ||
            range.startLine < 0 ||
            (range.endLine !== undefined &&
              (!Number.isSafeInteger(range.endLine) || range.endLine <= range.startLine))
          ) {
            return Promise.resolve(err(new FileError("invalid", "Invalid line range", absolute)));
          }

          return Promise.resolve(lineScanOf(bytes.value, range, absolute));
        },
        close: async () => {
          state.closed = true;
        },
      });
    },

    writeFile: async (path, content, context) =>
      await writeFileBytes(path, bytesOf(content), context),

    appendFile: async (path, content, context) => {
      const aborted = abortedResult<void>(context, path);

      if (aborted !== undefined) return aborted;
      const existing = await readBytes(path, context);

      if (existing.ok)
        return await writeBytes(path, concatBytes([existing.value, bytesOf(content)]), context);

      return existing.error.code === "not_found"
        ? await writeBytes(path, bytesOf(content), context)
        : existing;
    },

    truncateFile: async (path, size, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<void>(context, absolute);

      if (aborted !== undefined) return aborted;

      if (!Number.isSafeInteger(size) || size < 0) {
        return err(
          new FileError("invalid", "File size must be a non-negative safe integer", absolute),
        );
      }

      const info = await statFile(absolute, context);

      if (!info.ok) return info;

      if (info.value.kind === "directory") {
        return err(
          new FileError(
            "is_directory",
            "EISDIR: illegal operation on a directory, truncate",
            absolute,
          ),
        );
      }

      const result = await shell(`truncate -s ${String(size)} -- ${quote(absolute)}`, context);

      if (!result.ok) {
        return err(
          result.error.code === "aborted"
            ? new FileError("aborted", "aborted", absolute)
            : new FileError("unknown", result.error.message, absolute),
        );
      }

      return result.value.exitCode === 0
        ? ok(undefined)
        : err(new FileError("unknown", result.value.stderr.trim() || "truncate failed", absolute));
    },

    flushFile: async (path, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<void>(context, absolute);

      if (aborted !== undefined) return aborted;
      const info = await statFile(absolute, context);

      if (!info.ok) return info;

      if (info.value.kind === "directory") {
        return err(
          new FileError(
            "is_directory",
            "EISDIR: illegal operation on a directory, flush",
            absolute,
          ),
        );
      }

      // The daemon owns the handle, so flush the sandbox's filesystem: the
      // closest honest equivalent of syncing the file the caller wrote.
      const result = await shell("sync", context);

      if (!result.ok) {
        return err(
          result.error.code === "aborted"
            ? new FileError("aborted", "aborted", absolute)
            : new FileError("unknown", result.error.message, absolute),
        );
      }

      return result.value.exitCode === 0
        ? ok(undefined)
        : err(new FileError("unknown", result.value.stderr.trim() || "sync failed", absolute));
    },

    renameFile: async (sourcePath, destinationPath, context) => {
      const source = resolve(sourcePath);
      const destination = resolve(destinationPath);
      const aborted = abortedResult<void>(context, source);

      if (aborted !== undefined) return aborted;

      return await run(
        sandbox.fs.moveFile({ source, destination }).pipe(
          Effect.match({
            onFailure: (cause) => fileFailed<void>(cause, source),
            onSuccess: () => fileOk<void>(undefined),
          }),
        ),
        context,
      ).catch((cause: unknown) => fileFailedWith<void>(cause, context, source));
    },

    fileInfo: async (path, context) => {
      const aborted = abortedResult<FileInfo>(context, path);

      return aborted ?? (await statFile(path, context));
    },

    listDir: async (path, context) => {
      const aborted = abortedResult<FileInfo[]>(context, path);

      if (aborted !== undefined) return aborted;
      const listed = await list(path, context);

      if (!listed.ok) return listed;
      const entries: FileInfo[] = [];

      for (const entry of listed.value) {
        const info = await statFile(entry.path, context);

        // Removed between enumeration and stat: no longer part of the listing.
        if (!info.ok) {
          if (info.error.code === "not_found") continue;

          return info;
        }

        entries.push(info.value);
      }

      return ok(entries);
    },

    openDirReader: async (path, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<DirReader>(context, absolute);

      if (aborted !== undefined) return aborted;
      const listed = await list(path, context);

      if (!listed.ok) return listed;
      const state = { closed: false, cursor: 0 };

      return ok({
        next: async (maxEntries, callContext) => {
          if (state.closed) {
            return err(new FileError("invalid", "The directory reader is closed", absolute));
          }

          const cancelled = abortedResult<{ entries: FileInfo[]; done: boolean }>(
            callContext,
            absolute,
          );

          if (cancelled !== undefined) return cancelled;

          if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
            return err(
              new FileError("invalid", "Invalid page size for a directory read", absolute),
            );
          }

          const page: FileInfo[] = [];

          while (page.length < maxEntries && state.cursor < listed.value.length) {
            const entry = listed.value[state.cursor++];

            if (entry === undefined) break;
            const info = await statFile(entry.path, context);

            // Removed between enumeration and this page: skip it.
            if (info.ok) page.push(info.value);
          }

          return ok({ entries: page, done: state.cursor >= listed.value.length });
        },
        close: async () => {
          state.closed = true;
          state.cursor = listed.value.length;
        },
      });
    },

    canonicalPath: async (path, context) => {
      const aborted = abortedResult<string>(context, path);

      return aborted ?? (await realpath(path, context));
    },

    exists: async (path, context) => {
      const aborted = abortedResult<boolean>(context, path);

      if (aborted !== undefined) return aborted;
      const info = await statFile(path, context);

      return info.ok ? ok(true) : info.error.code === "not_found" ? ok(false) : err(info.error);
    },

    createDir: async (path, options, context) => {
      const aborted = abortedResult<void>(context, path);

      return aborted ?? (await createDirAt(path, context, options?.recursive));
    },

    remove: async (path, options, context) => {
      const aborted = abortedResult<void>(context, path);

      return aborted ?? (await removeAt(path, context, options));
    },

    createTempDir: async (prefix, context) => {
      const aborted = abortedResult<string>(context);

      return aborted ?? (await tempDirPath(prefix ?? "tmp-", context));
    },

    createTempFile: async (options, context) => {
      const aborted = abortedResult<string>(context);

      return aborted ?? (await tempPath(options?.prefix ?? "tmp-", options?.suffix ?? "", context));
    },

    watch: (
      _targets: ReadonlyArray<WatchTarget>,
      _onChange: (change: FileChange) => void,
      context,
    ) => {
      const aborted = abortedResult<FileWatcher>(context);

      if (aborted !== undefined) return Promise.resolve(aborted);

      return Promise.resolve(
        err(
          new FileError(
            "not_supported",
            "A Daytona sandbox cannot report file changes: the toolbox has no file watch, and polling every conversation's sandbox would leave timers the host cannot stop. Fix: reload resources from a host filesystem that supports watching, and read sandbox files on demand.",
          ),
        ),
      );
    },

    cleanup: async (context) => {
      for (const path of tempPaths) {
        await removeAt(path, context, { recursive: true, force: true });
      }

      tempPaths.clear();
    },
  };

  const shellService: Shell = {
    exec: async (
      command: string | ReadonlyArray<string>,
      // oxlint-disable-next-line enfect/prefer-option-over-null -- the `Shell` contract passes `undefined` explicitly; an optional parameter cannot precede the required `context`.
      options: ShellExecOptions | undefined,
      context: Context,
    ): Promise<Result<ShellExecResult, ExecutionError>> => {
      if (options?.inheritEnv === false) {
        return err(
          new ExecutionError(
            "spawn_error",
            "A Daytona sandbox always starts a command from its image's environment, so `inheritEnv: false` cannot be honored. Fix: pass `inheritEnv: true` (the default) and set the variables you need with `env`.",
          ),
        );
      }

      const timeout = timeoutSecondsOf(options?.timeout);

      if (!timeout.ok) return timeout;

      const tap = makeOutputTap(context, options);
      const program = commandOf(command);

      if (!program.ok) return program;

      const result = await runCommand(program.value, {
        cwd: options?.cwd,
        env: options?.env,
        timeout: timeout.value,
        callContext: context,
        onChunk: tap.push,
      });

      const output = tap.finish();

      if (output.callback.failed) {
        return err(
          output.callback.error ?? new ExecutionError("callback_error", "onOutput failed"),
        );
      }

      const preserve = async (
        failure: ExecutionError,
      ): Promise<Result<ShellExecResult, ExecutionError>> => {
        const cleanupContext = withoutAbortSignal(context);
        const path = await tempPath("pi-output-", ".log", cleanupContext);

        if (!path.ok) return err(failure);
        const written = await writeBytes(path.value, concatBytes(output.raw), cleanupContext);

        if (!written.ok) return err(failure);
        failure.spillPath = path.value;

        return err(failure);
      };

      if (!result.ok) {
        return output.spilled &&
          (result.error.code === "timeout" || result.error.code === "aborted")
          ? await preserve(result.error)
          : result;
      }

      if (!output.spilled || options?.spill === undefined) return result;

      const path = await tempPath("pi-output-", ".log", context);

      if (!path.ok) {
        return err(
          new ExecutionError(
            "unknown",
            `Failed to preserve complete shell output: ${path.error.message}`,
          ),
        );
      }

      const written = await writeBytes(path.value, concatBytes(output.raw), context);

      if (!written.ok) {
        return err(
          new ExecutionError(
            "unknown",
            `Failed to preserve complete shell output: ${written.error.message}`,
          ),
        );
      }

      return ok({ exitCode: result.value.exitCode, spillPath: path.value });
    },

    cleanup: async () => {
      // The sandbox belongs to the conversation, not to one environment use:
      // killing every process would kill the agent's own workspace.
    },
  };

  return { ...fileSystem, ...shellService };
};
