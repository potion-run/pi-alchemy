// oxlint-disable effecttsgo/async-function -- these are Promise-returning `ExecutionEnv` helpers; pi-durable's contract is Promise-based, so each `async` is the contract boundary, not un-Effect control flow.
// oxlint-disable effecttsgo/missing-pipeable-signature -- every export here is a synchronous value helper shared by the two Promise-based sandbox adapters; a data-last overload would add a second call shape with no pipeable consumer.
// oxlint-disable enfect/prefer-option-over-null -- these signatures mirror pi-durable's `ExecutionEnv`/`ShellExecOptions` contract, which models an unset timeout and the "not aborted" sentinel as `undefined`; `Option` would move that unwrapping into every adapter call site without changing behaviour.
import type { Context as PiContext } from "@earendil-works/chord/context";
import {
  err,
  ExecutionError,
  FileError,
  LineScanner,
  ok,
  StreamDecoder,
  toError,
  type BinaryReader,
  type DirReader,
  type FileInfo,
  type LineScan,
  type Result,
  type ShellExecOptions,
  type ShellSpillOptions,
  type TextLine,
  type TextLineReader,
} from "@earendil-works/pi-durable/env";
import type * as Sandbox from "alchemy/Sandbox";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import type * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Stream from "effect/Stream";
import * as S from "effect/String";
import { SandboxEnvError } from "./Errors.ts";

/**
 * The pieces E2B and Daytona genuinely share, so a fix to path arithmetic,
 * argument validation, or spill measurement lands once. Provider semantics —
 * error classification, file kinds, and the platform calls themselves — stay
 * in each adapter because the platforms report them differently.
 */

/**
 * How `normalizePath` treats a relative input: `rooted` plants it at `/`
 * (the E2B adapter resolves every path before calling the sandbox), `relative`
 * keeps POSIX relativity and leading `..` (the Daytona adapter resolves against
 * the sandbox's own cwd).
 */
export type PathMode = "relative" | "rooted";

/**
 * POSIX path normalization; the sandbox is a Linux machine, so the host's path
 * flavor never applies and `node:path` would tie a Worker build to a builtin it
 * cannot import.
 */
export const normalizePath = (path: string, mode: PathMode): string => {
  const rooted = mode === "rooted" || S.startsWith("/")(path);
  const kept: string[] = [];

  for (const segment of S.split("/")(path)) {
    if (segment === "" || segment === ".") continue;

    if (segment === "..") {
      if (kept.length > 0 && kept[kept.length - 1] !== "..") {
        kept.pop();
      } else if (!rooted) {
        kept.push("..");
      }

      continue;
    }

    kept.push(segment);
  }

  const joined = Arr.join("/")(kept);

  return rooted ? `/${joined}` : joined === "" ? "." : joined;
};

export const dirnameOf = (path: string): string =>
  Option.match(S.lastIndexOf("/")(path), {
    onNone: () => ".",
    onSome: (index) => (index === 0 ? "/" : S.slice(0, index)(path)),
  });

/** The last segment after normalizing `path` as a rooted sandbox path. */
export const nameOf = (path: string): string => {
  const normalized = normalizePath(path, "rooted");

  return Option.match(S.lastIndexOf("/")(normalized), {
    onNone: () => normalized,
    onSome: (index) => S.slice(index + 1)(normalized),
  });
};

/** The path `relative` names under `root`, normalized. */
export const pathUnder = (root: string, relative: string): string =>
  relative === "" ? root : normalizePath(`${root}/${relative}`, "rooted");

/** `path` relative to `root`, or `undefined` when it is not below it. */
export const relativeTo = (root: string, path: string): string | undefined => {
  const normalizedRoot = normalizePath(root, "rooted");
  const normalized = normalizePath(path, "rooted");

  if (normalized === normalizedRoot) return "";

  if (normalizedRoot === "/") return normalized === "/" ? "" : S.slice(1)(normalized);

  return S.startsWith(`${normalizedRoot}/`)(normalized)
    ? S.slice(normalizedRoot.length + 1)(normalized)
    : undefined;
};

/** Whether one relative path falls under a watch target's hidden/name exclusions. */
export const isExcluded = (
  relative: string,
  exclude: { readonly hidden?: boolean; readonly names?: ReadonlyArray<string> } | undefined,
): boolean => {
  if (exclude === undefined || relative === "") return false;

  return Arr.some(
    S.split("/")(relative),
    (segment) =>
      (exclude.hidden === true && S.startsWith(".")(segment)) ||
      (exclude.names?.includes(segment) ?? false),
  );
};

/** The typed failure a cause carries, if it is a typed failure rather than a defect or interruption. */
export const failureOf = <E>(cause: Cause.Cause<E>): Option.Option<E> =>
  Cause.findErrorOption(cause);

/** Join path parts and normalize them, keeping the result rooted when the joined path is. */
export const joinPath = (parts: ReadonlyArray<string>): string => {
  const joined = Arr.join(parts, "/");

  return normalizePath(joined, S.startsWith("/")(joined) ? "rooted" : "relative");
};

/** Where `resolvePath` anchors the input it is given. */
export interface ResolvePathOptions {
  /** What `~` expands to. */
  readonly home: string;
  /** What a relative input is anchored to. */
  readonly cwd: string;
  /** `rooted` plants a relative input at `/`; `relative` keeps it cwd-relative. */
  readonly mode: PathMode;
  /** Read a `file://` URL as the path it names; Daytona does, E2B treats it as a relative path. */
  readonly fileUrls?: boolean;
}

/**
 * `~` expansion for the sandbox's user account; it runs before normalization,
 * which is why a home with a trailing slash still resolves to one path.
 */
const expandHome = (home: string, path: string): string => {
  if (path === "~") return home;

  if (S.startsWith("~/")(path)) return `${home}/${S.slice(2)(path)}`;

  return path;
};

/** Resolve one path against a sandbox's home and cwd, in the mode that adapter addresses paths with. */
export const resolvePath = (path: string, options: ResolvePathOptions): string => {
  const { home, cwd, mode } = options;

  if (mode === "relative" && (path === "" || path === ".")) return cwd;

  if (options.fileUrls === true && S.startsWith("file://")(path)) {
    try {
      return normalizePath(decodeURIComponent(new URL(path).pathname), mode);
    } catch {
      // A malformed file URL is an ordinary path, as the reference environment treats it.
    }
  }

  // A bare `~` is the home directory as the sandbox reported it, so a relative
  // mode answers it verbatim instead of normalizing the platform's own path.
  if (mode === "relative" && path === "~") return home;

  const expanded = expandHome(home, path);
  const joined = S.startsWith("/")(expanded) ? expanded : `${cwd}/${expanded}`;

  return normalizePath(joined, mode);
};

/** One piece of a running command's output, in the shape alchemy's sandbox handles expose. */
export type SandboxOutput = Sandbox.ProcessOutput;

/** A started command; closing what started it detaches, it keeps running. */
export interface SandboxChild<E, R, Wait = { readonly exitCode: number }> {
  readonly output: Stream.Stream<SandboxOutput, E, R>;
  /** The signal is the platform's, as alchemy's `Process` names it; a sandbox that takes none ignores it. */
  readonly kill: (signal?: "SIGTERM" | "SIGKILL") => Effect.Effect<void, E, R>;
  readonly wait: Effect.Effect<Wait, E, R>;
}

export const bytesOf = (content: string | Uint8Array): Uint8Array =>
  Predicate.isString(content) ? new TextEncoder().encode(content) : content;

export const concatBytes = (chunks: readonly Uint8Array[]): Uint8Array => {
  const total = Arr.reduce(chunks, 0, (size, chunk) => size + chunk.length);
  const joined = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }

  return joined;
};

/** Whether the caller's signal has already fired. */
export const isAborted = (context: PiContext): boolean => context.abortSignal?.aborted === true;

export const abortedFailure = (context: PiContext, path?: string): FileError | undefined =>
  isAborted(context) ? new FileError("aborted", "aborted", path) : undefined;

/** The abort result every adapter method returns before touching the sandbox. */
export const abortedResult = <A>(
  context: PiContext,
  path?: string,
): Result<A, FileError> | undefined => {
  const failure = abortedFailure(context, path);

  return failure === undefined ? undefined : err<A, FileError>(failure);
};

/** The `is_directory` failure a file operation returns when handed a directory. */
export const directoryError = (operation: string, path: string): Result<never, FileError> =>
  err(
    new FileError("is_directory", `EISDIR: illegal operation on a directory, ${operation}`, path),
  );

/**
 * A command as a shell line or a non-empty argument vector; an empty vector is
 * refused before the platform ever sees it.
 */
export const commandOf = (
  command: string | readonly string[],
): Result<Sandbox.Command, ExecutionError> => {
  if (Predicate.isString(command)) return ok(command);

  const [program, ...args] = command;

  if (program === undefined) {
    return err(new ExecutionError("spawn_error", "Empty argv: no program to run"));
  }

  return ok([program, ...args]);
};

/** Seconds both providers accept as an exec timeout, before each converts it to its own unit. */
export const timeoutSecondsOf = (
  seconds: number | undefined,
): Result<number | undefined, ExecutionError> => {
  if (seconds === undefined) return ok(undefined);

  if (!Number.isFinite(seconds) || seconds <= 0) {
    return err(
      new ExecutionError("timeout", "Invalid timeout: must be a finite number of seconds"),
    );
  }

  return ok(seconds);
};

/**
 * The one exit status a program cannot choose: POSIX's "command not found".
 *
 * Both platforms report a program they could not start as an ordinary exit —
 * envd through 127, Daytona's `sh -c exec` through 127 — so the status is the
 * only evidence of a spawn failure either one gives. A command that exits 127
 * on purpose is indistinguishable from one that was never found.
 */
export const SPAWN_EXIT_STATUS = 127;

export const isSpawnFailure = (exitCode: number): boolean => exitCode === SPAWN_EXIT_STATUS;

/** Whether output has crossed either spill threshold; both adapters measure the same two counts. */
export const exceedsSpill = (bytes: number, lines: number, spill: ShellSpillOptions): boolean =>
  bytes > spill.afterBytes || lines > spill.afterLines;

/** One pass over buffered bytes shaped as a `BinaryReader.scanLines` result. */
export const lineScanOf = (
  bytes: Uint8Array,
  range: { readonly startLine: number; readonly endLine?: number },
  path: string,
): Result<LineScan, FileError> => {
  try {
    const scanner = new LineScanner(range.startLine, range.endLine ?? Number.POSITIVE_INFINITY);

    scanner.push(bytes);

    return ok(scanner.finish());
  } catch (error) {
    return err(new FileError("invalid", "Invalid line range", path, toError(error)));
  }
};

const textDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

export const decodeText = (bytes: Uint8Array): string => textDecoder.decode(bytes);

export const NEWLINE = 0x0a;

export const countNewlines = (chunk: Uint8Array): number => {
  let count = 0;

  for (let index = chunk.indexOf(NEWLINE); index !== -1; index = chunk.indexOf(NEWLINE, index + 1))
    count++;

  return count;
};

/** A text line reader over text already fetched from the sandbox; neither provider streams it. */
export const textLineReaderOf = (text: string, path: string): TextLineReader => {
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

/** Positional reads over bytes already fetched from the sandbox; neither provider offers partial reads. */
export const binaryReaderOf = (bytes: Uint8Array, info: FileInfo): BinaryReader => {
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

/** Pages over a directory listing already fetched from the sandbox. */
export const dirReaderOf = (
  entries: ReadonlyArray<FileInfo>,
  path: string,
  refresh: (entry: FileInfo, context: PiContext) => Promise<Result<FileInfo, FileError>>,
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

export const closedResult = <A>(what: string, path: string): Result<A, FileError> =>
  err(new FileError("invalid", `${what} is closed`, path));

export const readLines = async (
  readerFor: () => Promise<Result<TextLineReader, FileError>>,
  maxLines: number | undefined,
  context: PiContext,
): Promise<Result<string[], FileError>> => {
  if (maxLines !== undefined && maxLines <= 0) return ok([]);

  const opened = await readerFor();

  if (!opened.ok) return opened;

  const lines: string[] = [];

  try {
    while (maxLines === undefined || lines.length < maxLines) {
      const line = await opened.value.readLine(context);

      if (!line.ok) return line;

      if (line.value === undefined) break;

      lines.push(line.value.text);
    }

    return ok(lines);
  } finally {
    await opened.value.close(context);
  }
};

interface CallbackState {
  failed: boolean;
  error?: ExecutionError;
}

export interface OutputTap {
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
export const outputTapOf = (context: PiContext, options?: ShellExecOptions): OutputTap => {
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

  const lines = (): number =>
    counts.newlines + (counts.bytes > 0 && counts.lastByte !== NEWLINE ? 1 : 0);

  return {
    push: (chunk) => {
      if (callback.failed) return;

      raw.push(chunk.data);
      counts.bytes += chunk.data.length;
      counts.newlines += countNewlines(chunk.data);

      if (chunk.data.length > 0) counts.lastByte = chunk.data[chunk.data.length - 1] ?? NEWLINE;

      if (spill !== undefined && !counts.spilled) {
        counts.spilled = exceedsSpill(counts.bytes, lines(), spill);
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
        lines: lines(),
        spilled: counts.spilled,
      };
    },
  };
};

export interface SpillFiles {
  readonly create: (context: PiContext) => Promise<Result<string, FileError>>;
  readonly write: (
    path: string,
    content: string | Uint8Array,
    context: PiContext,
  ) => Promise<Result<void, FileError>>;
}

export interface SpillInput {
  readonly files: SpillFiles;
  readonly output: Uint8Array;
  readonly bytes: number;
  readonly lines: number;
  readonly spill: ShellSpillOptions | undefined;
  readonly context: PiContext;
}

/** Write a command's complete output to a fresh sandbox file once spill thresholds are crossed. */
export const spillOf = async ({
  files,
  output,
  bytes,
  lines,
  spill,
  context,
}: SpillInput): Promise<Result<Option.Option<string>, ExecutionError>> => {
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

/** Run an Effect against a captured service context, handing back its whole Exit. */
export type SandboxRunExit<R = never> = <A, E>(
  effect: Effect.Effect<A, E, R>,
  options?: Effect.RunOptions,
) => Promise<Exit.Exit<A, E>>;

/**
 * A sandbox lifecycle failure, worded by the platform: `subject` names the
 * sandbox and `detail` carries the platform's own message.
 */
export const sandboxEnvError = (
  subject: string,
  detail: string,
  fix: string,
  cause?: unknown,
): SandboxEnvError =>
  SandboxEnvError.make({
    message: `${subject}. ${detail} Fix: ${fix}`,
    cause,
  });

/**
 * One memo of opened values, with a way to drop an entry so the next call opens
 * again. A failed open is forgotten, so a later use retries instead of
 * inheriting the failure.
 */
export interface MemoizedOpen<Key, Value> {
  (key: Key, context: PiContext): Promise<Value>;
  /** Drop the memo for `key`; the next call opens again. */
  forget(key: Key): void;
}

/**
 * Memoize one opened value per conversation. A failed open is forgotten, so a
 * later use retries instead of inheriting the failure.
 */
const openMemo = <Key, Value>(open: (key: Key, context: PiContext) => Promise<Value>) => {
  const opened = new Map<Key, Promise<Value>>();

  const memoized = (key: Key, context: PiContext) => {
    const pending = opened.get(key);

    if (pending !== undefined) return pending;

    const opening = open(key, context).then(
      (value) => value,
      (cause: unknown) => {
        opened.delete(key);
        throw cause;
      },
    );

    opened.set(key, opening);

    return opening;
  };

  const forget = (key: Key) => {
    opened.delete(key);
  };

  return { opened, memoized, forget };
};

/**
 * Memoize one opened value per conversation. A failed open is forgotten, so a
 * later use retries instead of inheriting the failure.
 */
export const memoizeOpen = <Key, Value>(
  open: (key: Key, context: PiContext) => Promise<Value>,
): MemoizedOpen<Key, Value> => {
  const { memoized, forget } = openMemo(open);

  return Object.assign(memoized, { forget });
};

/**
 * Memoize one opened value per conversation, and ask the platform to refresh it
 * on every use. A lease can leave the state it was opened in — E2B pauses a
 * sandbox when idle and Daytona stops or archives one — so a resolved handle is
 * not a promise that the next use can reach it.
 *
 * `refresh` runs on every call. If it throws a cause `stale` recognizes, the
 * memo is dropped and `open` runs again; a fresh open is shared by concurrent
 * callers, exactly as `memoizeOpen` shares one.
 */
export interface MemoizedLease<Key, Value> extends MemoizedOpen<Key, Value> {}

export const memoizeLease = <Key, Value>(
  open: (key: Key, context: PiContext) => Promise<Value>,
  refresh: (value: Value, key: Key, context: PiContext) => Promise<Value>,
  stale: (cause: unknown) => boolean,
): MemoizedLease<Key, Value> => {
  const { opened, memoized, forget } = openMemo(open);

  return Object.assign(
    (key: Key, context: PiContext) => {
      const current = memoized(key, context);

      return current.then(async (value) => {
        try {
          return await refresh(value, key, context);
        } catch (cause) {
          if (!stale(cause)) throw cause;

          // Another caller may already have replaced this entry; only drop the
          // promise this caller revalidated.
          if (opened.get(key) === current) opened.delete(key);

          return memoized(key, context);
        }
      });
    },
    { forget },
  );
};
