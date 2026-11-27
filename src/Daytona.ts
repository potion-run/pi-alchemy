import {
  CreateSandbox,
  CreateSandboxHttp,
  providers as daytonaProviders,
  Snapshot,
  type Command,
  type CreateSandboxClient,
  type CreateSandboxInput,
  type Providers as DaytonaProviders,
  type SnapshotProps,
} from "@alchemy.run/daytona";
// oxlint-disable effecttsgo/async-function -- pi-durable's `ExecutionEnv` is promise-based: every method must return a Promise, and this adapter enters the Effect runtime once per call through `runPromiseExitWith`.
// oxlint-disable effecttsgo/prefer-effect-string -- path arithmetic and shell quoting are plain string work; Effect's data-last `String` helpers (with `Option`-returning `indexOf`/`lastIndexOf`) add indirection, not safety, here.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  err,
  ExecutionError,
  ok,
  FileError,
  type FileErrorCode,
  type FileInfo,
  type FileKind,
  type Result,
} from "@earendil-works/pi-durable/env";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { SandboxCapabilityError, SandboxEnvError } from "./Errors.ts";
import {
  isSandboxImage,
  sandboxCwdSteps,
  sandboxImageOf,
  type ConversationSandbox,
  type SandboxEnvTarget,
  type SandboxImage,
  type SandboxPolicy,
  type SandboxWorkspace,
} from "./Sandbox.ts";
import {
  abortedResult,
  concatBytes,
  decodeText,
  directoryError,
  dirnameOf,
  failureOf,
  isAborted,
  isSpawnFailure,
  joinPath,
  memoizeLease,
  normalizePath,
  resolvePath,
  sandboxEnvError,
  type SandboxChild as SandboxEnvChild,
  type SandboxOutput as SandboxEnvOutput,
} from "./SandboxEnv.ts";
import { sandboxEnvironmentOf, type SandboxEnvironmentProvider } from "./SandboxEnvironment.ts";
import { pollWatcherOf } from "./SandboxWatch.ts";

/**
 * The alchemy runtime a sandbox client needs, read from the peer's own
 * signature so this module need not name `RuntimeContext` or load alchemy code.
 */
export type SandboxRuntime = Effect.Services<ReturnType<CreateSandboxClient["create"]>>;

/** Every Daytona call this adapter makes can fail with a tagged, message-carrying error. */
export interface SandboxFault {
  readonly message: string;
}

/** A command for the sandbox: a shell line, or a non-empty argument vector run without a shell. */
export type SandboxCommand = Command;

/** The start options this adapter applies; the rest of Daytona's exec options it does not use. */
export interface SandboxCommandOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** One piece of a running command's output. */
export type SandboxOutput = SandboxEnvOutput;

/** A started command; closing what started it detaches, it keeps running. */
export interface SandboxChild extends SandboxEnvChild<
  SandboxFault,
  SandboxRuntime,
  { readonly exitCode: number }
> {}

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
  /** Starts a stopped or archived sandbox, or resumes a paused one. */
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
  /** Used when the target names no `cwd`; a relative value resolves against the sandbox's working directory. Default: the sandbox's own working directory. */
  readonly cwd?: string;
}

export type { ConversationSandbox, SandboxEnv } from "./Sandbox.ts";

export { SandboxEnvError };

const SANDBOX_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const POLL_STEP = "1 second";

/** A conversation waits for its own sandbox; upstream's platform helper allows 10 minutes. */
const POLL_BUDGET = "5 minutes";

const HELPER_TIMEOUT_SECONDS = 60;

type Run = <A, E>(effect: Effect.Effect<A, E, SandboxRuntime>, context?: Context) => Promise<A>;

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

const fileFailedWith = <A>(
  cause: unknown,
  context: Context,
  path?: string,
): Result<A, FileError> => {
  const aborted = abortedResult<A>(context, path);

  return aborted ?? err<A, FileError>(toFileError(cause, path));
};

const executionFailed = (cause: unknown): Result<never, ExecutionError> =>
  err<never, ExecutionError>(toExecutionError(cause));

const environmentFailure = (what: string, cause: unknown): SandboxEnvError =>
  sandboxEnvError(
    `The agent ${what}`,
    `${faultMessage(cause)}.`,
    "check that the Daytona binding is available and that conversation's sandbox has not been deleted; `envOf(sandboxes, options)` opens one sandbox per conversation.",
    cause,
  );

const killFailure = (name: string, cause: unknown): SandboxEnvError =>
  sandboxEnvError(
    `The conversation's Daytona sandbox \`${name}\` could not be deleted`,
    `${faultMessage(cause)}.`,
    "retry `env.kill(conversationId)`, or delete the sandbox in the Daytona dashboard",
    cause,
  );

const checkFailure = (name: string, cause: unknown): SandboxEnvError =>
  sandboxEnvError(
    `The conversation's Daytona sandbox \`${name}\` could not be checked`,
    `${faultMessage(cause)}.`,
    "retry the request, and check that the Daytona binding is available and that the sandbox was not deleted",
    cause,
  );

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

const basename = (path: string): string => {
  const normalized = normalizePath(path, "relative");
  const index = normalized.lastIndexOf("/");

  return index === -1 ? normalized : normalized.slice(index + 1);
};

/** POSIX single-quote one argument for a shell line. */
const quote = (value: string): string =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** The program a command names, for a failure message that points at it. */
const programOf = (command: SandboxCommand): string =>
  Predicate.isString(command) ? command : `\`${Arr.join(command, " ")}\``;

/**
 * Daytona's session log frames output by line: a stream that ends without a
 * newline is delivered with one, so `printf a` and `printf 'a\n'` arrive
 * identically. Each stream therefore ends with a per-command marker, and the
 * adapter strips the marker with the framing newline — the bytes before it are
 * exactly what the command wrote.
 */
interface OutputMarks {
  readonly stdout: string;
  readonly stderr: string;
}

const marksOf = (): OutputMarks => {
  // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- the mark is minted at the promise boundary, before Effect's runtime is entered; it only has to be unlikely to appear in a command's own output.
  const nonce = globalThis.crypto.randomUUID().replaceAll("-", "");

  return { stdout: `__pi_out_${nonce}__`, stderr: `__pi_err_${nonce}__` };
};

/** The command, wrapped so each stream ends with its mark and the exit code survives. */
const markedCommand = (command: SandboxCommand, marks: OutputMarks): string => {
  const line = Predicate.isString(command) ? command : Arr.join(Arr.map(command, quote), " ");

  return `sh -c ${quote(
    `${line}; __pi_status=$?; printf %s ${quote(marks.stdout)}; printf %s ${quote(marks.stderr)} >&2; exit $__pi_status`,
  )}`;
};

/**
 * One stream's marker stripper: it holds back what could still be the mark (plus
 * the framing newline) and forwards everything older as it arrives.
 */
const markedStream = (mark: string, emit: (chunk: SandboxEnvOutput) => void) => {
  const held = mark.length + 1;
  let pending: Uint8Array = new Uint8Array(0);

  return {
    push: (chunk: SandboxEnvOutput) => {
      if (chunk.data.length === 0) return;

      pending = concatBytes([pending, chunk.data]);

      if (pending.length <= held) return;

      const cut = pending.length - held;

      emit({ fd: chunk.fd, data: pending.slice(0, cut) });

      pending = pending.slice(cut);
    },
    finish: (fd: SandboxEnvOutput["fd"]) => {
      const tail = decodeText(pending);

      const at = tail.endsWith(mark)
        ? tail.length - mark.length
        : tail.endsWith(`${mark}\n`)
          ? tail.length - mark.length - 1
          : tail.length;

      const rest = pending.slice(0, at);

      pending = new Uint8Array(0);

      if (rest.length > 0) emit({ fd, data: rest });
    },
  };
};

/** Both streams of one command, sharing the caller's `onChunk`. */
const markedOutput = (marks: OutputMarks, onChunk: (chunk: SandboxEnvOutput) => void) => {
  const stdout = markedStream(marks.stdout, onChunk);
  const stderr = markedStream(marks.stderr, onChunk);

  return {
    push: (chunk: SandboxEnvOutput) => {
      const stream = chunk.fd === "stdout" ? stdout : stderr;

      stream.push(chunk);
    },
    finish: () => {
      stdout.finish("stdout");
      stderr.finish("stderr");
    },
  };
};

// Daytona's file API resolves a link before it answers, so an entry is never
// reported as one; `unsupportedNoFollow` carries the consequence for readers.
const fileKind = (info: SandboxEntry): FileKind => (info.isDir ? "directory" : "file");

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

interface ShellOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * A shell helper's stdout, or the `FileError` its failure stands for. A helper
 * reports a failed job with a non-zero exit and a real failure as an aborted or
 * interrupted run, so both are read here instead of at every call site.
 */
const fileOfShell = (
  result: Result<ShellOutcome, ExecutionError>,
  what: string,
  path?: string,
): Result<string, FileError> => {
  if (!result.ok) {
    return err(
      result.error.code === "aborted"
        ? new FileError("aborted", "aborted", path)
        : new FileError("unknown", result.error.message, path),
    );
  }

  return result.value.exitCode === 0
    ? ok(result.value.stdout.trim())
    : err(new FileError("unknown", result.value.stderr.trim() || `${what} failed`, path));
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

/** A delete of a sandbox the provider already forgot is a successful replacement. */
const missingSandboxFault = (cause: SandboxFault): boolean =>
  Predicate.isTagged(cause, "NotFound") || Predicate.isTagged(cause, "SandboxNotFound");

const inputOf = (name: string, create?: CreateSandboxInput): CreateSandboxInput =>
  create === undefined ? { name } : { ...create, name };

const replaceSandbox = (sandboxes: SandboxClient, name: string, create?: CreateSandboxInput) =>
  Effect.gen(function* () {
    yield* sandboxes.delete(name).pipe(Effect.catchIf(missingSandboxFault, () => Effect.void));

    const created = yield* sandboxes.create(inputOf(name, create));

    yield* waitUntilStarted(created);

    return created;
  });

const ensureSandbox = Effect.fn("Daytona.ensureSandbox")(function* (
  sandboxes: SandboxClient,
  name: string,
  create?: CreateSandboxInput,
) {
  const existing = yield* sandboxes.get(name);

  if (existing === undefined) {
    const created = yield* sandboxes.create(inputOf(name, create));

    yield* waitUntilStarted(created);

    return created;
  }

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
 * The effect that captures the alchemy runtime the sandbox calls need; the
 * returned `env` opens or resumes the conversation's one sandbox on first
 * use. Within one `envOf` result the lookup is memoized, so concurrent uses
 * share one open. A different conversation gets its own sandbox. Closing the
 * environment does not delete the sandbox: it is the conversation's, and the
 * conversation may wake again.
 */
export const envOf = Effect.fn("Daytona.envOf")(function* (
  sandboxes: SandboxClient,
  options: SandboxEnvOptions = {},
) {
  const prefix = options.name ?? "pi";

  if (!SANDBOX_NAME.test(prefix)) return yield* invalidPrefixError(prefix);

  if (options.create?.name !== undefined) return yield* ownedNameError(options.create.name);

  const services = yield* Effect.context<SandboxRuntime>();
  const runExit = Effect.runPromiseExitWith(services);

  const run: Run = async (effect, callContext) => {
    const exit = await runExit(
      effect,
      callContext === undefined ? undefined : { signal: callContext.abortSignal },
    );

    if (Exit.isSuccess(exit)) return exit.value;

    const failure = exit.cause.pipe(failureOf);

    if (Option.isSome(failure)) throw failure.value;

    throw new Error(
      callContext !== undefined && isAborted(callContext)
        ? "The sandbox call was aborted"
        : "The Daytona sandbox call was interrupted before it answered",
    );
  };

  // `openSandbox` ensures the named sandbox is started and reads its current
  // directories. Running it on every use lets `ensureSandbox` resume a stopped
  // or archived sandbox, and replace one that was destroyed, instead of handing
  // the tool a handle to a sandbox that no longer runs.
  const openFor = memoizeLease<string, OpenedSandbox>(
    (conversationId, callContext) =>
      run(openSandbox(sandboxes, options, prefix, conversationId), callContext),
    (_current, conversationId, callContext) =>
      run(openSandbox(sandboxes, options, prefix, conversationId), callContext),
    () => false,
  );

  const kill = (conversationId: ConversationId): Effect.Effect<void, SandboxEnvError> => {
    const name = sandboxName(prefix, String(conversationId));

    return Effect.tryPromise({
      try: async () => {
        // Daytona's delete reports a missing sandbox as an error; `get` is the
        // cheap existence check that makes `kill` idempotent like E2B's.
        const existing = await run(sandboxes.get(name), BACKGROUND_CONTEXT);

        if (existing !== undefined) {
          await run(
            sandboxes
              .delete(name)
              .pipe(Effect.mapError((cause: SandboxFault) => killFailure(name, cause))),
            BACKGROUND_CONTEXT,
          );
        }

        openFor.forget(String(conversationId));
      },
      catch: (cause) => (Schema.is(SandboxEnvError)(cause) ? cause : killFailure(name, cause)),
    });
  };

  const sandboxOf = (
    conversationId: ConversationId,
  ): Effect.Effect<ConversationSandbox, SandboxEnvError> =>
    Effect.tryPromise({
      try: () =>
        openFor(String(conversationId), BACKGROUND_CONTEXT).then(({ sandbox }) => ({
          sandboxId: sandbox.sandboxId,
          kill: kill(conversationId),
        })),
      catch: (cause) =>
        Schema.is(SandboxEnvError)(cause)
          ? cause
          : environmentFailure("could not open the conversation's sandbox", cause),
    });

  const existing = (
    conversationId: ConversationId,
  ): Effect.Effect<Option.Option<ConversationSandbox>, SandboxEnvError> => {
    const name = sandboxName(prefix, String(conversationId));

    return Effect.tryPromise({
      try: async () => {
        const handle = await run(sandboxes.get(name), BACKGROUND_CONTEXT);

        if (handle === undefined) return Option.none<ConversationSandbox>();

        const observed = await run(handle.getSandbox(), BACKGROUND_CONTEXT);

        // `ensureSandbox` replaces a gone or unrecoverable sandbox, so reporting
        // it here would promise files the next use boots from the image.
        const replaced =
          (observed.state !== undefined && isGone(observed.state)) ||
          (isFailed(observed.state) && observed.recoverable !== true);

        return replaced
          ? Option.none<ConversationSandbox>()
          : Option.some({ sandboxId: handle.sandboxId, kill: kill(conversationId) });
      },
      catch: (cause) => (Schema.is(SandboxEnvError)(cause) ? cause : checkFailure(name, cause)),
    });
  };

  const env = (target: SandboxEnvTarget, callContext: Context) =>
    openFor(String(target.conversationId), callContext).then(({ sandbox, workdir, home }) =>
      sandboxEnvironmentOf(providerOf(sandbox, home, workdir, run), {
        cwd: resolvePath(target.cwd ?? options.cwd ?? ".", {
          home,
          cwd: workdir,
          mode: "relative",
          fileUrls: true,
        }),
      }),
    );

  return Object.assign(env, { existing, sandboxOf, kill });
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

/** The Daytona provider for the shared `ExecutionEnv`: `fs` primitives plus shell helpers. */
const providerOf = (
  sandbox: SandboxHandle,
  home: string,
  workdir: string,
  run: Run,
): SandboxEnvironmentProvider => {
  const file = async <A>(
    path: string,
    context: Context,
    effect: Effect.Effect<A, SandboxFault, SandboxRuntime>,
  ): Promise<Result<A, FileError>> => {
    const aborted = abortedResult<A>(context, path);

    if (aborted !== undefined) return aborted;

    try {
      return ok(await run(effect, context));
    } catch (cause) {
      return fileFailedWith<A>(cause, context, path);
    }
  };

  const statFile = async (path: string, context: Context): Promise<Result<FileInfo, FileError>> => {
    const info = await file(path, context, sandbox.fs.getFileInfo({ path }));

    return info.ok ? ok(toFileInfo(info.value, path)) : info;
  };

  const list = async (
    path: string,
    context: Context,
  ): Promise<Result<ReadonlyArray<FileInfo>, FileError>> => {
    const listed = await file(path, context, sandbox.fs.listFiles({ path, depth: 1 }));

    if (!listed.ok) {
      const info = await statFile(path, context);

      return info.ok && info.value.kind !== "directory"
        ? err(new FileError("not_directory", "ENOTDIR: not a directory", path))
        : listed;
    }

    return ok(
      Arr.map(listed.value, (entry) =>
        toFileInfo(entry, entry.path === undefined ? joinPath([path, entry.name]) : entry.path),
      ),
    );
  };

  const readBytes = async (
    path: string,
    context: Context,
  ): Promise<Result<Uint8Array, FileError>> => {
    const read = await file(path, context, sandbox.fs.downloadFile({ path }));

    if (read.ok) return read;

    // A directory reads as an empty or failed download depending on the
    // daemon; stat once on the failure path so the caller gets the exact code.
    const info = await statFile(path, context);

    return info.ok && info.value.kind === "directory" ? directoryError("read", path) : read;
  };

  const upload = (path: string, content: Uint8Array, context: Context) =>
    file(path, context, sandbox.fs.uploadFile({ path, body: content }));

  const makeDir = async (path: string, context: Context): Promise<Result<void, FileError>> => {
    const made = await file(path, context, sandbox.fs.createFolder({ path, mode: "755" }));

    return made.ok ? ok(undefined) : made;
  };

  const writeBytes = async (
    path: string,
    content: Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> => {
    const uploaded = await upload(path, content, context);

    if (uploaded.ok) return ok(undefined);

    if (uploaded.error.code !== "not_found") return uploaded;

    const parent = dirnameOf(path);
    const made = await makeDir(parent, context);

    if (!made.ok) {
      const info = await statFile(parent, context);

      if (!(info.ok && info.value.kind === "directory")) return made;
    }

    const retried = await upload(path, content, context);

    return retried.ok ? ok(undefined) : retried;
  };

  const shell = async (
    script: string,
    context: Context,
  ): Promise<Result<ShellOutcome, ExecutionError>> => {
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];

    const started = await runCommand(
      script,
      {
        cwd: workdir,
        timeout: HELPER_TIMEOUT_SECONDS,
        onChunk: (chunk) =>
          chunk.fd === "stdout" ? stdout.push(chunk.data) : stderr.push(chunk.data),
      },
      context,
    );

    if (!started.ok) return started;

    return ok({
      exitCode: started.value.exitCode,
      stdout: decodeText(concatBytes(stdout)),
      stderr: decodeText(concatBytes(stderr)),
    });
  };

  const realpath = async (path: string, context: Context): Promise<Result<string, FileError>> => {
    const result = await shell(`realpath -- ${quote(path)}`, context);
    const resolved = fileOfShell(result, "realpath", path);

    if (result.ok && !resolved.ok) {
      // A non-zero exit may only mean the path is gone, so stat once before
      // answering for the command's stderr.
      const info = await statFile(path, context);

      if (!info.ok) return info;
    }

    return resolved;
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
    const created = fileOfShell(result, "mktemp");

    if (!created.ok) return created;

    if (suffix === "") return created;

    // mktemp requires the X run at the end of its template; the suffix is
    // applied by renaming the fresh file, which can race only with ourselves.
    const named = `${created.value}${suffix}`;

    const moved = await file(
      named,
      context,
      sandbox.fs.moveFile({ source: created.value, destination: named }),
    );

    return moved.ok ? ok(named) : moved;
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

    return fileOfShell(result, "mktemp -d");
  };

  const moveCommand = async (
    source: string,
    destination: string,
    context: Context,
  ): Promise<
    | { readonly kind: "conflict" }
    | { readonly kind: "result"; readonly result: Result<void, FileError> }
  > => {
    try {
      await run(sandbox.fs.moveFile({ source, destination }), context);

      return { kind: "result", result: ok(undefined) };
    } catch (cause) {
      return Predicate.isTagged(cause, "Conflict")
        ? { kind: "conflict" }
        : { kind: "result", result: fileFailedWith<void>(cause, context, destination) };
    }
  };

  /**
   * POSIX rename replaces its destination; Daytona's move refuses one that
   * already exists. A conflict is the only failure that proves the source is
   * still there to move, so it is the only one that clears the destination.
   */
  const moveOver = async (
    source: string,
    destination: string,
    context: Context,
  ): Promise<Result<void, FileError>> => {
    const first = await moveCommand(source, destination, context);

    if (first.kind !== "conflict") return first.result;

    const cleared = await file(
      destination,
      context,
      sandbox.fs.deleteFile({ path: destination, recursive: true }),
    );

    if (!cleared.ok) return cleared;

    const retried = await moveCommand(source, destination, context);

    return retried.kind === "conflict"
      ? err(new FileError("invalid", "conflict: destination already exists", destination))
      : retried.result;
  };

  const runCommand = async (
    command: SandboxCommand,
    settings: {
      readonly cwd: string;
      // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors the optional fields of pi-durable's `ShellExecOptions`, which the adapter passes through unchanged.
      readonly env?: Readonly<Record<string, string>> | undefined;
      // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors the optional fields of pi-durable's `ShellExecOptions`, which the adapter passes through unchanged.
      readonly timeout?: number | undefined;
      readonly onChunk: (chunk: SandboxEnvOutput) => void;
    },
    context: Context,
  ): Promise<Result<{ readonly exitCode: number }, ExecutionError>> => {
    if (isAborted(context)) return err(new ExecutionError("aborted", "aborted"));

    const marks = marksOf();
    const output = markedOutput(marks, settings.onChunk);

    try {
      const child = await run(
        Effect.scoped(
          sandbox.start(
            markedCommand(command, marks),
            settings.env === undefined
              ? { cwd: settings.cwd }
              : { cwd: settings.cwd, env: settings.env },
          ),
        ),
        context,
      );

      const settled = await driveChild(run, child, {
        callContext: context,
        timeout: settings.timeout,
        onChunk: output.push,
      });

      output.finish();

      if (!settled.ok) return settled;

      // Daytona runs the command under `sh -c exec`, which reports a program it
      // could not find as exit 127 — the exit a command cannot choose.
      return isSpawnFailure(settled.value.exitCode)
        ? err(
            new ExecutionError(
              "spawn_error",
              `The sandbox could not start ${programOf(command)}: exit status 127`,
            ),
          )
        : settled;
    } catch (cause) {
      output.finish();

      if (isAborted(context)) {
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

  return {
    id: sandbox.sandboxId,
    platform: "Daytona",
    unsupportedInheritEnv:
      "A Daytona sandbox always starts a command from its image's environment, so `inheritEnv: false` cannot be honored. Fix: pass `inheritEnv: true` (the default) and set the variables you need with `env`.",
    unsupportedNoFollow:
      'A Daytona sandbox cannot refuse a symbolic link. Its file API resolves a link before it reports the path, so a link and its target are the same entry, and asking the sandbox itself costs a session per stat. Fix: open the path without `noFollow`, or run `exec(["test", "-L", path])` first and skip the link yourself.',
    resolve: (path, cwd) => resolvePath(path, { home, cwd, mode: "relative", fileUrls: true }),
    readBytes,
    writeBytes,
    statFile,
    list,
    remove: async (path, recursive, context) => {
      const removed = await file(path, context, sandbox.fs.deleteFile({ path, recursive }));

      return removed.ok ? ok(undefined) : removed;
    },
    makeDir,
    move: moveOver,
    tempDir: tempDirPath,
    tempFile: tempPath,
    watch: (targets, onChange, context) =>
      pollWatcherOf(
        { stat: statFile, list, read: readBytes, canonicalPath: realpath },
        targets,
        onChange,
        context,
      ),
    runCommand,
  };
};

/** What the Daytona provider accepts beside the neutral policy. */
export interface SandboxWorkspaceOptions {
  /**
   * Passed to `sandboxes.create()` as the escape hatch; it wins over the
   * fields the policy derives (`autoStopInterval`, `autoDeleteInterval`).
   */
  readonly create?: CreateSandboxInput;
  /**
   * Use an existing client instead of the `Daytona.CreateSandbox` binding. A
   * host that already owns the client passes it; a test passes a fake. The
   * binding and its HTTP layer are not read in this mode.
   */
  readonly client?: SandboxClient;
  /** Prefix of `<name>-<conversationId>`; default `pi`. */
  readonly name?: string;
}

/**
 * The Daytona provider module: one value that answers "where do this
 * conversation's files and shell live?" from a base and a neutral policy.
 *
 * The base is a portable `SandboxImage` or a Daytona `Snapshot`. A portable
 * image is lowered to a snapshot: an `image` with no build steps is pulled
 * directly, and anything with `run`/`cwd` steps becomes an inline Dockerfile;
 * a Dockerfile *path* cannot take appended steps (Daytona builds it as-is), so
 * that combination is rejected. A provider `Snapshot` owns its own filesystem,
 * so it must create the policy `cwd` itself.
 *
 * Run `env` in the Worker init: it resolves `Daytona.CreateSandbox` there,
 * captures the alchemy runtime `envOf` needs, and provides
 * `Daytona.CreateSandboxHttp` itself, so the Worker names neither. The stack
 * merges `providers` beside the platform's. Swapping to E2B is replacing the
 * module that calls this factory; the definition, the Worker, and the stack do
 * not change.
 *
 * A construction failure is a defect: a bad image spec or the adapter-owned
 * `create.name` is a programmer error. A sandbox that cannot answer a call
 * fails through the environment's own `FileError`/`ExecutionError`.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the base and policy are the whole provider input, like `CreateSandbox(base)`; a data-last overload would invent a self.
export function workspace(
  base: Snapshot | Effect.Effect<Snapshot, never, DaytonaProviders> | SandboxImage,
  policy: SandboxPolicy,
  options: SandboxWorkspaceOptions & { readonly client: SandboxClient },
): SandboxWorkspace<ReturnType<typeof daytonaProviders>, SandboxRuntime>;
export function workspace(
  base: Snapshot | Effect.Effect<Snapshot, never, DaytonaProviders> | SandboxImage,
  policy?: SandboxPolicy,
  options?: SandboxWorkspaceOptions,
): SandboxWorkspace<ReturnType<typeof daytonaProviders>, SandboxRuntime | DaytonaProviders>;
export function workspace(
  base: Snapshot | Effect.Effect<Snapshot, never, DaytonaProviders> | SandboxImage,
  policy: SandboxPolicy = {},
  options: SandboxWorkspaceOptions = {},
): SandboxWorkspace<ReturnType<typeof daytonaProviders>, SandboxRuntime | DaytonaProviders> {
  const prepared = isSandboxImage(base) ? snapshotOf(base, policy) : base;
  const create = createOptionsOf(policy, options.create);
  const envOptions: Mutable<SandboxEnvOptions> = { create };

  if (options.name !== undefined) envOptions.name = options.name;

  if (policy.cwd !== undefined) envOptions.cwd = policy.cwd;

  // The client is resolved in the init, so a binding failure and a missing
  // runtime are the Worker's problem, not the env's.
  const env = Effect.gen(function* () {
    const client =
      options.client ?? (yield* CreateSandbox(prepared).pipe(Effect.provide(CreateSandboxHttp)));

    return yield* envOf(client, envOptions);
  }).pipe(Effect.orDie);

  return { env, providers: daytonaProviders(), cwd: policy.cwd };
}

/** The platform's default home and user, which a portable image runs as. */
const DAYTONA_HOME = "/home/daytona";

const DAYTONA_USER = "daytona";

/** Lower a portable image to a Daytona snapshot, creating the policy cwd. */
const snapshotOf = (image: SandboxImage, policy: SandboxPolicy) => {
  const spec = sandboxImageOf(image, "Daytona");
  const steps = [...spec.run, ...sandboxCwdSteps(policy, DAYTONA_HOME, DAYTONA_USER)];
  const props: Mutable<SnapshotProps> = {};

  if (spec.image !== undefined) {
    if (steps.length === 0) {
      props.image = spec.image;
    } else {
      props.dockerfile = { content: dockerfileOf(`FROM ${spec.image}`, steps) };
      props.sandboxClass = "container";
    }
  } else if (spec.dockerfile !== undefined) {
    if (spec.dockerfile.includes("\n")) {
      props.dockerfile = {
        content: steps.length === 0 ? spec.dockerfile : dockerfileOf(spec.dockerfile, steps),
      };
    } else if (steps.length === 0) {
      props.dockerfile = spec.dockerfile;
    } else {
      throw SandboxCapabilityError.make({
        provider: "Daytona",
        message: `The Daytona workspace image adds \`run\` or \`cwd\` steps to the Dockerfile path "${spec.dockerfile}", which Daytona builds as-is. Fix: pass the Dockerfile's inline content, or move those steps into the file.`,
      });
    }

    props.sandboxClass = "container";
  }

  return Snapshot(spec.name, props);
};

/** One Dockerfile's base line followed by one `RUN` line per build step. */
const dockerfileOf = (base: string, steps: ReadonlyArray<string>): string =>
  Arr.join([base, ...Arr.map(steps, (step) => `RUN ${step}`)], "\n");

/** The policy's idle rule as Daytona's create options; an explicit override wins. */
const createOptionsOf = (
  policy: SandboxPolicy,
  explicit?: CreateSandboxInput,
): CreateSandboxInput => {
  const mapped: Mutable<CreateSandboxInput> = {};

  if (policy.idle !== undefined) {
    mapped.autoStopInterval = Duration.toMinutes(policy.idle.after);

    if (policy.idle.action === "delete") mapped.autoDeleteInterval = 0;
  }

  return { ...mapped, ...explicit };
};

/** The options objects this module builds field by field. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
