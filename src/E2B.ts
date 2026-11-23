// oxlint-disable effecttsgo/async-function -- `ExecutionEnv` is pi-durable's Promise contract for files and processes, so this module exists to enter and leave Effect at that boundary; every `async` here is that boundary, not un-Effect control flow.
// oxlint-disable enfect/prefer-option-over-null -- these types are structural views of E2B's and pi-durable's own interfaces, which model absence with `undefined`; `Option` here would break assignability with the peer and change no behaviour.
import type { CreateSandboxOptions, ListSandboxesOptions } from "@alchemy.run/e2b";
import { withoutAbortSignal, type Context as PiContext } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  err,
  ExecutionError,
  FileError,
  ok,
  StreamDecoder,
  toError,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type FileChange,
  type FileErrorCode,
  type FileInfo,
  type FileKind,
  type FileWatcher,
  type LineScan,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLine,
  type TextLineReader,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { RuntimeContext } from "alchemy/RuntimeContext";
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
  readonly type?: string | undefined;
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
  watch(
    path: string,
    options?: { readonly recursive?: boolean; readonly includeEntry?: boolean },
  ): Stream.Stream<SandboxWatchEvent, SandboxFailure, RuntimeContext>;
}

/** The options this adapter sends to E2B's `start`; E2B's own `StartOptions` satisfies it. */
export interface SandboxStartOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** What a finished sandbox command printed; E2B's `ExecResult` satisfies it. */
export interface SandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** envd's reason a process could not run at all, such as a missing executable. */
  readonly error?: string | undefined;
}

/** One piece of a running command's output. */
export interface SandboxOutput {
  readonly fd: "stdout" | "stderr";
  readonly data: Uint8Array;
}

/** A started command; closing what started it detaches, it keeps running. */
export interface SandboxChild {
  readonly output: Stream.Stream<SandboxOutput, SandboxFailure, RuntimeContext>;
  readonly kill: (
    signal?: "SIGTERM" | "SIGKILL",
  ) => Effect.Effect<void, SandboxFailure, RuntimeContext>;
  readonly wait: Effect.Effect<SandboxExecResult, SandboxFailure, RuntimeContext>;
}

/** The sandbox calls one conversation's environment uses; E2B's `E2BSandbox` satisfies it. */
export interface SandboxHandle {
  readonly sandboxId: string;
  readonly files: SandboxFiles;
  start(
    command: string | readonly [string, ...string[]],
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

/** What the Harness tells an environment about the conversation it serves. */
export interface SandboxEnvTarget {
  readonly conversationId: ConversationId;
  /** The conversation's agent `cwd`, which wins over `SandboxEnvOptions.cwd`. */
  readonly cwd?: string | undefined;
  /**
   * The Harness's committed-document reader. The sandbox environment reads
   * files from E2B instead, so it is accepted and unused.
   */
  readonly read?: unknown;
}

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

const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

const decodeText = (bytes: Uint8Array): string => textDecoder.decode(bytes);

const fileKindOf = (type: string): FileKind | undefined => {
  if (type === "FILE_TYPE_FILE") return "file";

  if (type === "FILE_TYPE_DIRECTORY") return "directory";

  if (type === "FILE_TYPE_SYMLINK") return "symlink";

  return undefined;
};

const failureOf = <E>(cause: Cause.Cause<E>): E | undefined =>
  cause.pipe(Cause.findErrorOption, Option.getOrUndefined);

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
  const failure = failureOf(cause);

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
  if (context.abortSignal?.aborted === true) return new ExecutionError("aborted", "aborted");

  const failure = failureOf(cause);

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

/**
 * `~` expansion for the sandbox's user account; it runs before `normalizePath`,
 * which is why a home with a trailing slash still resolves to one path.
 */
const expandHome = (home: string, path: string): string => {
  if (path === "~") return home;

  if (S.startsWith("~/")(path)) return `${home}/${S.slice(2)(path)}`;

  return path;
};

const joinPath = (parts: readonly string[]): string => {
  const joined = Arr.join("/")(parts);

  return normalizePath(joined, S.startsWith("/")(joined) ? "rooted" : "relative");
};

const resolvePath = (home: string, cwd: string, path: string): string => {
  const expanded = expandHome(home, path);

  return normalizePath(S.startsWith("/")(expanded) ? expanded : `${cwd}/${expanded}`, "rooted");
};

// oxlint-disable-next-line effecttsgo/crypto-random-uuid -- a temp name inside the sandbox only needs uniqueness, and `effect/crypto` is an unstable module this Worker-safe adapter does not pull in.
const uniqueName = (): string => globalThis.crypto.randomUUID();

const resizeBytes = (bytes: Uint8Array, size: number): Uint8Array => {
  const resized = new Uint8Array(size);

  resized.set(bytes.subarray(0, Math.min(size, bytes.length)), 0);

  return resized;
};

const fileInfoOf = (entry: SandboxEntry, path: string): Result<FileInfo, FileError> => {
  const kind = fileKindOf(entry.type);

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

type WatchMatch = "direct" | "exact" | "subtree";

interface WatchPlan {
  readonly base: string;
  readonly root: string;
  readonly recursive: boolean;
  readonly match: WatchMatch;
  readonly exclude?: WatchTarget["exclude"];
}

const watchExcluded = (relative: string, exclude: WatchTarget["exclude"]): boolean => {
  if (exclude === undefined || relative === "") return false;

  return Arr.some(
    S.split("/")(relative),
    (segment) =>
      (exclude.hidden === true && S.startsWith(".")(segment)) ||
      (exclude.names?.includes(segment) ?? false),
  );
};

/** The absolute path a watch event reports, or `undefined` when its target does not cover it. */
const watchPathOf = (plan: WatchPlan, event: SandboxWatchEvent): string | undefined => {
  if (event.name === undefined) return undefined;

  const changed = event.name === "" ? plan.root : joinPath([plan.root, event.name]);

  const relative =
    changed === plan.base
      ? ""
      : S.startsWith(`${plan.base}/`)(changed)
        ? S.slice(plan.base.length + 1)(changed)
        : undefined;

  if (relative === undefined) return undefined;

  if (plan.match === "exact" && relative !== "") return undefined;

  if (plan.match === "direct" && S.includes("/")(relative)) return undefined;

  return watchExcluded(relative, plan.exclude) ? undefined : changed;
};

const watchPlanFor = async (
  target: WatchTarget,
  base: string,
  statEntry: (path: string, context: PiContext) => Promise<Result<SandboxEntry, FileError>>,
  context: PiContext,
): Promise<Result<WatchPlan, FileError>> => {
  const stat = await statEntry(base, context);

  if (stat.ok) {
    const info = fileInfoOf(stat.value, base);

    if (!info.ok) return info;

    if (info.value.kind === "directory") {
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
    const parentStat = await statEntry(ancestor, context);

    if (parentStat.ok) {
      const info = fileInfoOf(parentStat.value, ancestor);

      if (!info.ok) return info;

      if (info.value.kind === "directory") break;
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

const closedResult = <A>(what: string, path: string): Result<A, FileError> =>
  err(new FileError("invalid", `${what} is closed`, path));

/** A text line reader over text already fetched from the sandbox; E2B has no streaming reader. */
const textLineReaderOf = (text: string, path: string): TextLineReader => {
  let remaining = text;
  let done = text === "";
  let closed = false;

  return {
    readLine: async (context) => {
      const aborted = abortedResult<TextLine | undefined>(context, path);

      if (aborted !== undefined) return aborted;

      if (closed) return closedResult("Text line reader", path);

      if (done) return ok(undefined);

      const newline = S.indexOf("\n")(remaining);

      if (Option.isNone(newline)) {
        const last: TextLine = { text: remaining, terminated: false };
        remaining = "";
        done = true;

        return ok(last);
      }

      const line: TextLine = { text: S.slice(0, newline.value)(remaining), terminated: true };

      remaining = S.slice(newline.value + 1)(remaining);
      done = remaining === "";

      return ok(line);
    },
    close: async () => {
      closed = true;
      remaining = "";
    },
  };
};

/** Positional reads over bytes already fetched from the sandbox; E2B has no partial-read call. */
const binaryReaderOf = (bytes: Uint8Array, info: FileInfo): BinaryReader => {
  let closed = false;

  return {
    info: async (context) => {
      const aborted = abortedResult<FileInfo>(context, info.path);

      if (aborted !== undefined) return aborted;

      return closed ? closedResult("Binary reader", info.path) : ok(info);
    },
    read: async (offset, length, context) => {
      const aborted = abortedResult<Uint8Array>(context, info.path);

      if (aborted !== undefined) return aborted;

      if (closed) return closedResult("Binary reader", info.path);

      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 0
      ) {
        return err(
          new FileError(
            "invalid",
            "Offset and length must be non-negative safe integers",
            info.path,
          ),
        );
      }

      return ok(bytes.slice(offset, offset + length));
    },
    scanLines: async (options, context) => {
      const aborted = abortedResult<LineScan>(context, info.path);

      if (aborted !== undefined) return aborted;

      if (closed) return closedResult("Binary reader", info.path);

      return lineScanOf(bytes, options, info.path);
    },
    close: async () => {
      closed = true;
    },
  };
};

/**
 * Pages over a directory listing already fetched from the sandbox; E2B has no
 * directory cursor, so each entry is re-stat-ed as it is paged and one removed
 * after the listing was opened is skipped.
 */
const dirReaderOf = (
  entries: readonly SandboxEntry[],
  path: string,
  refresh: (entry: SandboxEntry, context: PiContext) => Promise<Result<FileInfo, FileError>>,
): DirReader => {
  let index = 0;
  let closed = false;

  return {
    next: async (maxEntries, context) => {
      const aborted = abortedResult<{ entries: FileInfo[]; done: boolean }>(context, path);

      if (aborted !== undefined) return aborted;

      if (closed) return closedResult("Directory reader", path);

      if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
        return err(new FileError("invalid", "maxEntries must be a positive safe integer", path));
      }

      const page: FileInfo[] = [];

      while (page.length < maxEntries && index < entries.length) {
        const entry = entries[index];

        if (entry === undefined) break;

        index += 1;

        const info = await refresh(entry, context);

        if (!info.ok) {
          if (info.error.code === "not_found") continue;

          return info;
        }

        page.push(info.value);
      }

      return ok({ entries: page, done: index >= entries.length });
    },
    close: async () => {
      closed = true;
    },
  };
};

const readLines = async (
  readerFor: () => Promise<Result<TextLineReader, FileError>>,
  maxLines: number | undefined,
  context: PiContext,
): Promise<Result<string[], FileError>> => {
  if (maxLines !== undefined && maxLines <= 0) return ok([]);

  const opened = await readerFor();

  if (!opened.ok) return opened;

  const lines: string[] = [];

  try {
    const collect = async (): Promise<Result<string[], FileError>> => {
      if (maxLines !== undefined && lines.length >= maxLines) return ok(lines);

      const line = await opened.value.readLine(context);

      if (!line.ok) return line;

      if (line.value === undefined) return ok(lines);

      lines.push(line.value.text);

      return collect();
    };

    return await collect();
  } finally {
    await opened.value.close(context);
  }
};

const startOptionsOf = (cwd: string, options: ShellExecOptions | undefined): SandboxStartOptions =>
  options?.env === undefined ? { cwd } : { cwd, env: options.env };

const NEWLINE = 0x0a;

const countNewlines = (chunk: Uint8Array): number => {
  let count = 0;

  for (let index = chunk.indexOf(NEWLINE); index !== -1; index = chunk.indexOf(NEWLINE, index + 1))
    count++;

  return count;
};

interface CallbackState {
  failed: boolean;
  error?: ExecutionError;
}

interface OutputTap {
  readonly push: (chunk: SandboxOutput) => void;
  readonly finish: () => {
    readonly callback: CallbackState;
    readonly raw: Uint8Array;
    readonly bytes: number;
    readonly lines: number;
    readonly spilled: boolean;
  };
}

/** Decode a running command's output for its caller and keep the raw bytes for `spill`. */
const makeOutputTap = (context: PiContext, options?: ShellExecOptions): OutputTap => {
  const stdout = new StreamDecoder();
  const stderr = new StreamDecoder();
  const raw: Uint8Array[] = [];
  const counts = { bytes: 0, newlines: 0, lastByte: NEWLINE, spilled: false };
  const callback: CallbackState = { failed: false };
  const spill = options?.spill;

  const emit = (text: string, stream: "stdout" | "stderr") => {
    if (text === "" || options?.onOutput === undefined || callback.failed) return;

    try {
      options.onOutput(text, context, { stream });
    } catch (error) {
      const cause = toError(error);

      callback.failed = true;
      callback.error = new ExecutionError("callback_error", cause.message, cause);
    }
  };

  const linesOf = (): number =>
    counts.newlines + (counts.bytes > 0 && counts.lastByte !== NEWLINE ? 1 : 0);

  return {
    push: (chunk) => {
      if (callback.failed) return;

      raw.push(chunk.data);
      counts.bytes += chunk.data.length;
      counts.newlines += countNewlines(chunk.data);

      if (chunk.data.length > 0) counts.lastByte = chunk.data[chunk.data.length - 1] ?? NEWLINE;

      if (spill !== undefined && !counts.spilled) {
        counts.spilled = exceedsSpill(counts.bytes, linesOf(), spill);
      }

      emit((chunk.fd === "stdout" ? stdout : stderr).decode(chunk.data), chunk.fd);
    },
    finish: () => {
      emit(stdout.decode(), "stdout");
      emit(stderr.decode(), "stderr");

      return {
        callback,
        raw: concatBytes(raw),
        bytes: counts.bytes,
        lines: linesOf(),
        spilled: counts.spilled,
      };
    },
  };
};

interface SpillFiles {
  readonly create: (context: PiContext) => Promise<Result<string, FileError>>;
  readonly write: (
    path: string,
    content: string | Uint8Array,
    context: PiContext,
  ) => Promise<Result<void, FileError>>;
}

const spillOf = async (
  files: SpillFiles,
  output: Uint8Array,
  bytes: number,
  lines: number,
  spill: ShellExecOptions["spill"],
  context: PiContext,
): Promise<Result<Option.Option<string>, ExecutionError>> => {
  if (spill === undefined) return ok(Option.none());

  if (!exceedsSpill(bytes, lines, spill)) return ok(Option.none());

  const created = await files.create(context);

  if (!created.ok) {
    return err(new ExecutionError("unknown", created.error.message, created.error));
  }

  const written = await files.write(created.value, output, context);

  if (!written.ok) {
    return err(new ExecutionError("unknown", written.error.message, written.error));
  }

  return ok(Option.some(created.value));
};

type RunExit = <A, E>(
  effect: Effect.Effect<A, E, RuntimeContext>,
  options?: Effect.RunOptions,
) => Promise<Exit.Exit<A, E>>;

type RunFork = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) => Fiber.Fiber<A, E>;

/**
 * Build the conversation's `ExecutionEnv` on an open sandbox.
 *
 * `cwd` stays a mutable property, as `ExecutionEnv` allows, so a tool that
 * changes it is seen by every later path in this environment.
 */
const makeEnv = (
  sandbox: SandboxHandle,
  settings: { readonly home: string; readonly cwd: string },
  run: RunExit,
  fork: RunFork,
): ExecutionEnv => {
  const home = settings.home;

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
      : err(fileErrorOf(exit.cause, path, context.abortSignal?.aborted === true));
  };

  const statEntry = (path: string, context: PiContext) =>
    file(sandbox.files.stat(path), path, context);

  const resolve = (path: string): string => resolvePath(home, env.cwd, path);

  const readText = async (path: string, context: PiContext): Promise<Result<string, FileError>> => {
    const resolved = resolve(path);
    const bytes = await file(sandbox.files.read(resolved), resolved, context);

    return bytes.ok ? ok(decodeText(bytes.value)) : bytes;
  };

  const writeContent = (
    path: string,
    content: string | Uint8Array,
    context: PiContext,
  ): Promise<Result<void, FileError>> => {
    const resolved = resolve(path);

    return file(sandbox.files.write(resolved, content), resolved, context);
  };

  const createTempDir = async (
    prefix: string | undefined,
    context: PiContext,
  ): Promise<Result<string, FileError>> => {
    if (prefix !== undefined && S.includes("/")(prefix)) {
      return err(
        new FileError(
          "invalid",
          "A sandbox temp name cannot contain a path separator; files live under /tmp",
          TEMP_ROOT,
        ),
      );
    }

    const path = joinPath([TEMP_ROOT, `${prefix ?? "tmp-"}${uniqueName()}`]);
    const created = await file(sandbox.files.makeDir(path), path, context);

    return created.ok ? ok(path) : err(created.error);
  };

  const createOutputFile = (context: PiContext): Promise<Result<string, FileError>> =>
    createTempDir("pi-output-", context).then((dir) => {
      if (!dir.ok) return dir;

      const path = joinPath([dir.value, uniqueName()]);

      return file(sandbox.files.write(path, ""), path, context).then((written) =>
        written.ok ? ok(path) : err(written.error),
      );
    });

  const openTextLineReader = async (
    path: string,
    context: PiContext,
  ): Promise<Result<TextLineReader, FileError>> => {
    const read = await readText(path, context);

    return read.ok ? ok(textLineReaderOf(read.value, resolve(path))) : err(read.error);
  };

  type FinishedOutput = ReturnType<OutputTap["finish"]>;

  const spillOutput = (
    output: FinishedOutput,
    options: ShellExecOptions | undefined,
    context: PiContext,
  ): Promise<Result<Option.Option<string>, ExecutionError>> =>
    spillOf(
      { create: createOutputFile, write: writeContent },
      output.raw,
      output.bytes,
      output.lines,
      options?.spill,
      context,
    );

  const completed = async (
    result: SandboxExecResult,
    output: FinishedOutput,
    options: ShellExecOptions | undefined,
    context: PiContext,
  ): Promise<Result<ShellExecResult, ExecutionError>> => {
    if (output.callback.failed) {
      return err(output.callback.error ?? new ExecutionError("callback_error", "onOutput failed"));
    }

    if (result.error !== undefined && result.error !== "") {
      return err(new ExecutionError("spawn_error", result.error));
    }

    if (options?.spill === undefined || !output.spilled) {
      return ok({ exitCode: result.exitCode });
    }

    const spilled = await spillOutput(output, options, context);

    if (!spilled.ok) return spilled;

    return ok(
      Option.isNone(spilled.value)
        ? { exitCode: result.exitCode }
        : { exitCode: result.exitCode, spillPath: spilled.value.value },
    );
  };

  const preserve = async (
    failure: ExecutionError,
    output: FinishedOutput,
    options: ShellExecOptions | undefined,
    context: PiContext,
  ): Promise<Result<never, ExecutionError>> => {
    if (options?.spill === undefined || !output.spilled) return err(failure);

    const spilled = await spillOutput(output, options, withoutAbortSignal(context));

    if (spilled.ok && Option.isSome(spilled.value)) failure.spillPath = spilled.value.value;

    return err(failure);
  };

  const env: ExecutionEnv = {
    id: `e2b:${sandbox.sandboxId}`,
    cwd: settings.cwd,

    absolutePath: async (path, context) => {
      const aborted = abortedResult<string>(context, path);

      return aborted ?? ok(resolve(path));
    },

    joinPath: async (parts, context) => {
      const aborted = abortedResult<string>(context, Arr.join("/")(parts));

      return aborted ?? ok(joinPath(parts));
    },

    readTextFile: readText,

    openTextLineReader,

    readTextLines: (path, options, context) =>
      readLines(() => openTextLineReader(path, context), options?.maxLines, context),

    readBinaryFile: async (path, context) => {
      const resolved = resolve(path);

      return file(sandbox.files.read(resolved), resolved, context);
    },

    openBinaryReader: async (path, options, context) => {
      const resolved = resolve(path);
      const stat = await file(sandbox.files.stat(resolved), resolved, context);

      if (!stat.ok) return stat;

      if (options?.noFollow === true && stat.value.isSymlink) {
        return err(new FileError("invalid", "Refusing to follow a symbolic link", resolved));
      }

      const info = fileInfoOf(stat.value, resolved);

      if (!info.ok) return info;

      if (info.value.kind === "directory") {
        return err(
          new FileError("is_directory", "EISDIR: illegal operation on a directory, read", resolved),
        );
      }

      if (info.value.kind !== "file") {
        return err(new FileError("invalid", "Not a regular file", resolved));
      }

      const bytes = await file(sandbox.files.read(resolved), resolved, context);

      return bytes.ok ? ok(binaryReaderOf(bytes.value, info.value)) : bytes;
    },

    writeFile: writeContent,

    appendFile: async (path, content, context) => {
      const resolved = resolve(path);
      const existing = await file(sandbox.files.read(resolved), resolved, context);

      if (!existing.ok && existing.error.code !== "not_found") return existing;

      const prefix = existing.ok ? existing.value : new Uint8Array();

      return file(
        sandbox.files.write(resolved, concatBytes([prefix, bytesOf(content)])),
        resolved,
        context,
      );
    },

    truncateFile: async (path, size, context) => {
      const resolved = resolve(path);

      if (!Number.isSafeInteger(size) || size < 0) {
        return err(
          new FileError("invalid", "File size must be a non-negative safe integer", resolved),
        );
      }

      const existing = await file(sandbox.files.read(resolved), resolved, context);

      if (!existing.ok) return existing;

      return file(
        sandbox.files.write(resolved, resizeBytes(existing.value, size)),
        resolved,
        context,
      );
    },

    flushFile: async (path, context) => {
      const resolved = resolve(path);
      const stat = await file(sandbox.files.stat(resolved), resolved, context);

      if (!stat.ok) return stat;

      return err(
        new FileError(
          "not_supported",
          "E2B commits each write through envd and exposes no fsync, so a flush has nothing to wait for",
          resolved,
        ),
      );
    },

    renameFile: async (sourcePath, destinationPath, context) => {
      const source = resolve(sourcePath);
      const destination = resolve(destinationPath);
      const moved = await file(sandbox.files.move(source, destination), destination, context);

      return moved.ok ? ok(undefined) : err(moved.error);
    },

    fileInfo: async (path, context) => {
      const resolved = resolve(path);
      const stat = await file(sandbox.files.stat(resolved), resolved, context);

      return stat.ok ? fileInfoOf(stat.value, resolved) : stat;
    },

    listDir: async (path, context) => {
      const resolved = resolve(path);
      const listed = await file(sandbox.files.list(resolved, { depth: 1 }), resolved, context);

      if (!listed.ok) return listed;

      return ok(
        Arr.flatMap(listed.value, (entry) => {
          const info = fileInfoOf(entry, entry.path);

          return info.ok ? [info.value] : [];
        }),
      );
    },

    openDirReader: async (path, context) => {
      const resolved = resolve(path);
      const stat = await file(sandbox.files.stat(resolved), resolved, context);

      if (!stat.ok) return stat;

      const info = fileInfoOf(stat.value, resolved);

      if (!info.ok) return info;

      if (info.value.kind !== "directory") {
        return err(new FileError("not_directory", "Not a directory", resolved));
      }

      const listed = await file(sandbox.files.list(resolved, { depth: 1 }), resolved, context);

      if (!listed.ok) return listed;

      return ok(
        dirReaderOf(listed.value, resolved, async (entry, callContext) => {
          const updated = await file(sandbox.files.stat(entry.path), entry.path, callContext);

          return updated.ok ? fileInfoOf(updated.value, entry.path) : updated;
        }),
      );
    },

    watch: async (targets, onChange, context) => {
      const aborted = abortedResult<FileWatcher>(
        context,
        targets[0] === undefined ? undefined : resolve(targets[0].path),
      );

      if (aborted !== undefined) return aborted;

      const plans: WatchPlan[] = [];

      for (const target of targets) {
        const plan = await watchPlanFor(target, resolve(target.path), statEntry, context);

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

        const failure = failureOf<FileError>(startup.cause);

        if (failure !== undefined) return err(failure);

        return err(
          context.abortSignal?.aborted === true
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
    },

    canonicalPath: async (path, context) => {
      const aborted = abortedResult<string>(context, path);

      if (aborted !== undefined) return aborted;

      return err(
        new FileError(
          "not_supported",
          "E2B resolves symbolic links inside the sandbox and exposes no realpath call",
          resolve(path),
        ),
      );
    },

    exists: async (path, context) => {
      const resolved = resolve(path);
      const stat = await file(sandbox.files.stat(resolved), resolved, context);

      if (stat.ok) return ok(true);

      return stat.error.code === "not_found" ? ok(false) : err(stat.error);
    },

    createDir: async (path, options, context) => {
      const resolved = resolve(path);

      if (options?.recursive === false) {
        const existing = await file(sandbox.files.stat(resolved), resolved, context);

        if (existing.ok) {
          return err(new FileError("invalid", "EEXIST: file already exists", resolved));
        }

        if (existing.error.code !== "not_found") return existing;

        const parent = dirnameOf(resolved);
        const stat = await file(sandbox.files.stat(parent), parent, context);

        if (!stat.ok) {
          return stat.error.code === "not_found"
            ? err(
                new FileError("not_found", `Parent directory does not exist: ${parent}`, resolved),
              )
            : err(stat.error);
        }

        const parentInfo = fileInfoOf(stat.value, parent);

        if (!parentInfo.ok) return parentInfo;

        if (parentInfo.value.kind !== "directory") {
          return err(new FileError("not_directory", "ENOTDIR: not a directory", parent));
        }
      }

      return file(sandbox.files.makeDir(resolved), resolved, context);
    },

    remove: async (path, options, context) => {
      const resolved = resolve(path);
      const stat = await file(sandbox.files.stat(resolved), resolved, context);

      if (!stat.ok) {
        return options?.force === true && stat.error.code === "not_found"
          ? ok(undefined)
          : err(stat.error);
      }

      const info = fileInfoOf(stat.value, resolved);

      if (!info.ok) return info;

      if (info.value.kind === "directory" && options?.recursive !== true) {
        return err(
          new FileError("is_directory", "Cannot remove a directory without `recursive`", resolved),
        );
      }

      return file(sandbox.files.remove(resolved), resolved, context);
    },

    createTempDir,

    createTempFile: async (options, context) => {
      const suffix = options?.suffix;

      if (suffix !== undefined && S.includes("/")(suffix)) {
        return err(
          new FileError(
            "invalid",
            "A sandbox temp suffix cannot contain a path separator",
            TEMP_ROOT,
          ),
        );
      }

      const dir = await createTempDir(options?.prefix ?? "tmp-", context);

      if (!dir.ok) return dir;

      const path = joinPath([
        dir.value,
        `${options?.prefix ?? ""}${uniqueName()}${options?.suffix ?? ""}`,
      ]);

      const written = await file(sandbox.files.write(path, ""), path, context);

      return written.ok ? ok(path) : err(written.error);
    },

    /**
     * Nothing to clean up: every `exec` is one blocking envd call and the
     * sandbox outlives this environment, so it owns no process of its own.
     */
    cleanup: async () => undefined,

    exec: async (command, options, context) => {
      if (context.abortSignal?.aborted === true) {
        return err(new ExecutionError("aborted", "aborted"));
      }

      if (options?.inheritEnv === false) {
        return err(
          new ExecutionError(
            "unknown",
            "E2B runs every command in the sandbox's own environment and cannot drop it; pass the complete `env` with `inheritEnv` unset",
          ),
        );
      }

      const timeout = timeoutSecondsOf(options?.timeout);

      if (!timeout.ok) return timeout;

      const duration = timeout.value === undefined ? undefined : Duration.seconds(timeout.value);

      const runnable = commandOf(command);

      if (!runnable.ok) return runnable;

      const cwd = options?.cwd === undefined ? env.cwd : resolve(options.cwd);
      const tap = makeOutputTap(context, options);

      const exit = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const child = yield* sandbox.start(runnable.value, startOptionsOf(cwd, options));
            let exited = false;

            yield* Effect.addFinalizer(() =>
              exited ? Effect.void : child.kill("SIGKILL").pipe(Effect.ignore),
            );

            const body = Effect.gen(function* () {
              yield* child.output.pipe(
                Stream.runForEach((chunk) => Effect.sync(() => tap.push(chunk))),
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

      const output = tap.finish();

      if (Exit.isFailure(exit)) {
        return await preserve(executionErrorOf(exit.cause, context), output, options, context);
      }

      if (Option.isNone(exit.value)) {
        return await preserve(
          new ExecutionError("timeout", `timeout:${String(options?.timeout)}`),
          output,
          options,
          context,
        );
      }

      return completed(exit.value.value, output, options, context);
    },
  };

  return env;
};

const sandboxError = (what: string, fix: string, failure?: SandboxFailure): SandboxEnvError =>
  SandboxEnvError.make({
    message:
      failure === undefined
        ? `The conversation's E2B sandbox ${what}. The call was interrupted before E2B answered. Fix: ${fix}`
        : `The conversation's E2B sandbox ${what}. E2B reported: ${messageOf(failure)}. Fix: ${fix}`,
    cause: failure,
  });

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
 * ```typescript
 * Effect.gen(function* () {
 *   const sandboxes = yield* E2B.CreateSandbox(Agent);
 *   const env = yield* E2B.envOf(sandboxes, { create: { autoPause: true, timeout: 600 } });
 *   const agent = yield* PiDurable({ models, env });
 *   return yield* agent.entries();
 * }).pipe(Effect.provide(E2B.CreateSandboxHttp))
 * ```
 *
 * @requires alchemy/RuntimeContext
 */
export const envOf = Effect.fn("E2B.envOf")(function* (
  sandboxes: SandboxClient,
  options: SandboxEnvOptions = {},
): Effect.fn.Return<SandboxEnv, SandboxEnvError, RuntimeContext> {
  const services = yield* Effect.context<RuntimeContext>();
  const run: RunExit = Effect.runPromiseExitWith(services);
  const fork: RunFork = Effect.runForkWith(services);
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

    throw sandboxError(what, fix, failureOf(exit.cause));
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

  const opened = new Map<ConversationId, Promise<SandboxHandle>>();

  const sandboxFor = (
    conversationId: ConversationId,
    context: PiContext,
  ): Promise<SandboxHandle> => {
    const pending = opened.get(conversationId);

    if (pending !== undefined) return pending;

    const opening = open(conversationId, context).then(
      (sandbox) => sandbox,
      (error: Error) => {
        // A failed lookup must not poison the conversation's memo: the next use retries.
        opened.delete(conversationId);
        throw error;
      },
    );

    opened.set(conversationId, opening);

    return opening;
  };

  return async (target, context) => {
    const sandbox = await sandboxFor(target.conversationId, context);
    const cwd = resolvePath(home, home, target.cwd ?? options.cwd ?? home);

    return makeEnv(sandbox, { home, cwd }, run, fork);
  };
});
