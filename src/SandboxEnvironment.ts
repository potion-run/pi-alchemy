// oxlint-disable effecttsgo/async-function -- the builder implements pi-durable's Promise-based `ExecutionEnv`; every `async` is that contract boundary.
// oxlint-disable effecttsgo/missing-pipeable-signature -- the provider and builder are values consumed directly by the two adapters; a data-last overload would add a second shape with no pipeable consumer.
// oxlint-disable enfect/prefer-option-over-null -- these signatures mirror pi-durable's `ExecutionEnv`/`ShellExecOptions`, which model absence with `undefined`; `Option` would only move the unwrapping into every call site.
import { withoutAbortSignal, type Context as PiContext } from "@earendil-works/chord/context";
import {
  err,
  ok,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  ExecutionError,
  type FileChange,
  FileError,
  type FileInfo,
  type FileWatcher,
  type Result,
  type TextLineReader,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";
import type * as Sandbox from "alchemy/Sandbox";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as S from "effect/String";
import {
  abortedResult,
  binaryReaderOf,
  bytesOf,
  commandOf,
  concatBytes,
  decodeText,
  directoryError,
  dirnameOf,
  dirReaderOf,
  joinPath,
  outputTapOf,
  readLines,
  spillOf,
  textLineReaderOf,
  timeoutSecondsOf,
} from "./SandboxEnv.ts";
import { listFilesOf } from "./SandboxListing.ts";

/**
 * What one sandbox platform supplies to build a conversation's
 * `ExecutionEnv`: absolute-path file primitives, a process runner, and the
 * operations only that platform has. The shared builder owns the rest of an
 * `ExecutionEnv` member — resolving paths through `resolve`, readers, temp
 * tracking, spill, and the shell contract — so a fix lands once.
 *
 * Every path a file or process call receives is already absolute; only
 * `resolve` sees the caller's relative path and the environment's mutable
 * `cwd`.
 */
export interface SandboxEnvironmentProvider {
  /** The filesystem namespace: equal ids see the same files at the same paths. */
  readonly id: string;
  /** The platform name used in not-supported messages: "E2B", "Daytona". */
  readonly platform: string;
  /** Why `inheritEnv: false` cannot be honored, as the `ExecutionError`'s message. */
  readonly unsupportedInheritEnv: string;
  /**
   * Why `noFollow` cannot be honored, when the platform resolves a symbolic link
   * before it answers, so a link is indistinguishable from its target.
   */
  readonly unsupportedNoFollow?: string;
  /** Resolve a caller's path against the environment's current `cwd`. */
  readonly resolve: (path: string, cwd: string) => string;

  readBytes(path: string, context: PiContext): Promise<Result<Uint8Array, FileError>>;
  writeBytes(
    path: string,
    content: Uint8Array,
    context: PiContext,
  ): Promise<Result<void, FileError>>;
  statFile(path: string, context: PiContext): Promise<Result<FileInfo, FileError>>;
  list(path: string, context: PiContext): Promise<Result<ReadonlyArray<FileInfo>, FileError>>;
  /** Remove a file, or a directory tree with `recursive`. */
  remove(path: string, recursive: boolean, context: PiContext): Promise<Result<void, FileError>>;
  /** Create a directory and its parents. */
  makeDir(path: string, context: PiContext): Promise<Result<void, FileError>>;
  move(source: string, destination: string, context: PiContext): Promise<Result<void, FileError>>;
  /** One call when the platform has it; the builder falls back to `statFile`. */
  exists?(path: string, context: PiContext): Promise<Result<boolean, FileError>>;
  /** The platform's own truncate; without it the builder reads, resizes, and writes. */
  truncate?(path: string, size: number, context: PiContext): Promise<Result<void, FileError>>;
  /** The platform's fsync equivalent; without it `flushFile` is `not_supported`. */
  flush?(path: string, context: PiContext): Promise<Result<void, FileError>>;
  /** The platform's realpath; without it `canonicalPath` is `not_supported`. */
  canonicalPath?(path: string, context: PiContext): Promise<Result<string, FileError>>;
  tempDir(prefix: string, context: PiContext): Promise<Result<string, FileError>>;
  tempFile(prefix: string, suffix: string, context: PiContext): Promise<Result<string, FileError>>;
  watch(
    targets: ReadonlyArray<WatchTarget>,
    onChange: (change: FileChange) => void,
    context: PiContext,
  ): Promise<Result<FileWatcher, FileError>>;
  /** Start a command, stream its output, and wait for it; the builder owns spill. */
  runCommand(
    command: Sandbox.Command,
    options: {
      readonly cwd: string;
      readonly env?: Readonly<Record<string, string>> | undefined;
      readonly timeout?: number | undefined;
      readonly onChunk: (chunk: Sandbox.ProcessOutput) => void;
    },
    context: PiContext,
  ): Promise<Result<{ readonly exitCode: number }, ExecutionError>>;
}

/** What the builder needs to open one conversation's environment. */
export interface SandboxEnvironmentSettings {
  readonly cwd: string;
}

const resizeBytes = (bytes: Uint8Array, size: number): Uint8Array => {
  const resized = new Uint8Array(size);

  resized.set(bytes.subarray(0, Math.min(size, bytes.length)), 0);

  return resized;
};

/**
 * One `ExecutionEnv` over a platform provider. The 27 members live here once;
 * each adapter supplies only what the platform actually does.
 */
export const sandboxEnvironmentOf = (
  provider: SandboxEnvironmentProvider,
  settings: SandboxEnvironmentSettings,
): ExecutionEnv => {
  const cwdState = { value: settings.cwd };
  const tempPaths = new Set<string>();

  const resolve = (path: string): string => provider.resolve(path, cwdState.value);

  /** Resolve, honor an already-aborted call, then run one provider call on the absolute path. */
  const file = async <A>(
    path: string,
    context: PiContext,
    call: (absolute: string) => Promise<Result<A, FileError>>,
  ): Promise<Result<A, FileError>> => {
    const absolute = resolve(path);
    const aborted = abortedResult<A>(context, absolute);

    return aborted ?? call(absolute);
  };

  const readBytes = (path: string, context: PiContext) =>
    file(path, context, (absolute) => provider.readBytes(absolute, context));

  const statFile = (path: string, context: PiContext) =>
    file(path, context, (absolute) => provider.statFile(absolute, context));

  const list = (path: string, context: PiContext) =>
    file(path, context, (absolute) => provider.list(absolute, context));

  const readText = async (path: string, context: PiContext): Promise<Result<string, FileError>> => {
    const bytes = await readBytes(path, context);

    return bytes.ok ? ok(decodeText(bytes.value)) : bytes;
  };

  const exists = async (path: string, context: PiContext): Promise<Result<boolean, FileError>> => {
    const absolute = resolve(path);
    const aborted = abortedResult<boolean>(context, absolute);

    if (aborted !== undefined) return aborted;

    if (provider.exists !== undefined) return provider.exists(absolute, context);

    const info = await provider.statFile(absolute, context);

    return info.ok ? ok(true) : info.error.code === "not_found" ? ok(false) : err(info.error);
  };

  const track = (path: string): string => {
    tempPaths.add(path);

    return path;
  };

  const createTempDir = async (
    prefix: string | undefined,
    context: PiContext,
  ): Promise<Result<string, FileError>> => {
    const aborted = abortedResult<string>(context);

    if (aborted !== undefined) return aborted;

    if (prefix !== undefined && S.includes("/")(prefix)) {
      return err(
        new FileError("invalid", "A sandbox temp name cannot contain a path separator", "/tmp"),
      );
    }

    const created = await provider.tempDir(prefix ?? "tmp-", context);

    return created.ok ? ok(track(created.value)) : created;
  };

  const createTempFile = async (
    options:
      | { readonly prefix?: string | undefined; readonly suffix?: string | undefined }
      | undefined,
    context: PiContext,
  ): Promise<Result<string, FileError>> => {
    const aborted = abortedResult<string>(context);

    if (aborted !== undefined) return aborted;

    const prefix = options?.prefix ?? "tmp-";
    const suffix = options?.suffix ?? "";

    if (S.includes("/")(prefix) || S.includes("/")(suffix)) {
      return err(
        new FileError("invalid", "A sandbox temp name cannot contain a path separator", "/tmp"),
      );
    }

    const created = await provider.tempFile(prefix, suffix, context);

    return created.ok ? ok(track(created.value)) : created;
  };

  const spillFiles = {
    create: (spillContext: PiContext) =>
      createTempFile({ prefix: "pi-output-", suffix: ".log" }, spillContext),
    write: (path: string, content: string | Uint8Array, spillContext: PiContext) =>
      provider.writeBytes(path, bytesOf(content), spillContext),
  };

  const env: ExecutionEnv = {
    id: provider.id,
    cwd: cwdState.value,

    absolutePath: async (path, context) => {
      const aborted = abortedResult<string>(context, path);

      return aborted ?? ok(resolve(path));
    },

    joinPath: async (parts, context) => {
      const joined = joinPath(parts);
      const aborted = abortedResult<string>(context, joined);

      return aborted ?? ok(joined);
    },

    readTextFile: readText,

    openTextLineReader: async (path, context) => {
      const aborted = abortedResult<TextLineReader>(context, path);

      if (aborted !== undefined) return aborted;

      const text = await readText(path, context);

      return text.ok ? ok(textLineReaderOf(text.value, resolve(path))) : text;
    },

    readTextLines: (path, options, context) =>
      readLines(() => env.openTextLineReader(path, context), options?.maxLines, context),

    readBinaryFile: readBytes,

    openBinaryReader: async (path, options, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<BinaryReader>(context, absolute);

      if (aborted !== undefined) return aborted;

      if (options?.noFollow === true && provider.unsupportedNoFollow !== undefined) {
        return err(new FileError("not_supported", provider.unsupportedNoFollow, absolute));
      }

      const info = await provider.statFile(absolute, context);

      if (!info.ok) return info;

      if (info.value.kind === "directory") return directoryError("read", absolute);

      if (options?.noFollow === true && info.value.kind === "symlink") {
        return err(new FileError("invalid", "Refusing to follow a symbolic link", absolute));
      }

      const bytes = await provider.readBytes(absolute, context);

      return bytes.ok ? ok(binaryReaderOf(bytes.value, info.value)) : bytes;
    },

    writeFile: async (path, content, context) =>
      await file(path, context, (absolute) =>
        provider.writeBytes(absolute, bytesOf(content), context),
      ),

    appendFile: async (path, content, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<void>(context, absolute);

      if (aborted !== undefined) return aborted;

      const existing = await provider.readBytes(absolute, context);

      if (existing.ok) {
        return await provider.writeBytes(
          absolute,
          concatBytes([existing.value, bytesOf(content)]),
          context,
        );
      }

      return existing.error.code === "not_found"
        ? await provider.writeBytes(absolute, bytesOf(content), context)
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

      const info = await provider.statFile(absolute, context);

      if (!info.ok) return info;

      if (info.value.kind === "directory") return directoryError("truncate", absolute);

      if (provider.truncate !== undefined) return provider.truncate(absolute, size, context);

      const existing = await provider.readBytes(absolute, context);

      return existing.ok
        ? await provider.writeBytes(absolute, resizeBytes(existing.value, size), context)
        : existing;
    },

    flushFile: async (path, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<void>(context, absolute);

      if (aborted !== undefined) return aborted;

      const info = await provider.statFile(absolute, context);

      if (!info.ok) return info;

      if (info.value.kind === "directory") return directoryError("flush", absolute);

      if (provider.flush !== undefined) return provider.flush(absolute, context);

      return err(
        new FileError(
          "not_supported",
          `The ${provider.platform} sandbox exposes no fsync for a single file, so a flush has nothing to wait for`,
          absolute,
        ),
      );
    },

    renameFile: async (sourcePath, destinationPath, context) => {
      const source = resolve(sourcePath);
      const destination = resolve(destinationPath);
      const aborted = abortedResult<void>(context, source);

      if (aborted !== undefined) return aborted;

      const moved = await provider.move(source, destination, context);

      return moved.ok ? ok(undefined) : moved;
    },

    fileInfo: statFile,

    listDir: async (path, context) => {
      const listed = await list(path, context);

      return listed.ok ? ok([...listed.value]) : listed;
    },

    listFiles: (path, options, context) =>
      listFilesOf(
        {
          list: (absolute, callContext) => provider.list(absolute, callContext),
          readText: (absolute, callContext) => readText(absolute, callContext),
          stat: (absolute, callContext) => provider.statFile(absolute, callContext),
          exists,
        },
        resolve(path),
        options,
        context,
      ),

    openDirReader: async (path, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<DirReader>(context, absolute);

      if (aborted !== undefined) return aborted;

      const info = await provider.statFile(absolute, context);

      if (!info.ok) return info;

      if (info.value.kind !== "directory") {
        return err(new FileError("not_directory", "Not a directory", absolute));
      }

      const listed = await provider.list(absolute, context);

      return listed.ok
        ? ok(
            dirReaderOf(listed.value, absolute, (entry, callContext) =>
              provider.statFile(entry.path, callContext),
            ),
          )
        : listed;
    },

    watch: (targets, onChange, context) => {
      const aborted = abortedResult<FileWatcher>(
        context,
        targets[0] === undefined ? undefined : resolve(targets[0].path),
      );

      if (aborted !== undefined) return Promise.resolve(aborted);

      return provider.watch(
        Arr.map(targets, (target) => ({ ...target, path: resolve(target.path) })),
        onChange,
        context,
      );
    },

    canonicalPath: async (path, context) => {
      const aborted = abortedResult<string>(context, path);

      if (aborted !== undefined) return aborted;

      if (provider.canonicalPath !== undefined) {
        return provider.canonicalPath(resolve(path), context);
      }

      return err(
        new FileError(
          "not_supported",
          `The ${provider.platform} sandbox resolves symbolic links inside itself and exposes no realpath call`,
          resolve(path),
        ),
      );
    },

    exists,

    createDir: async (path, options, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<void>(context, absolute);

      if (aborted !== undefined) return aborted;

      if (options?.recursive === false) {
        const existing = await provider.statFile(absolute, context);

        if (existing.ok) {
          return err(new FileError("invalid", "EEXIST: file already exists", absolute));
        }

        if (existing.error.code !== "not_found") return existing;

        const parent = dirnameOf(absolute);
        const parentInfo = await provider.statFile(parent, context);

        if (!parentInfo.ok) {
          return parentInfo.error.code === "not_found"
            ? err(
                new FileError("not_found", `Parent directory does not exist: ${parent}`, absolute),
              )
            : parentInfo;
        }

        if (parentInfo.value.kind !== "directory") {
          return err(new FileError("not_directory", "ENOTDIR: not a directory", parent));
        }
      }

      return provider.makeDir(absolute, context);
    },

    remove: async (path, options, context) => {
      const absolute = resolve(path);
      const aborted = abortedResult<void>(context, absolute);

      if (aborted !== undefined) return aborted;

      const info = await provider.statFile(absolute, context);

      if (!info.ok) {
        return options?.force === true && info.error.code === "not_found" ? ok(undefined) : info;
      }

      if (info.value.kind === "directory" && options?.recursive !== true) {
        return err(
          new FileError("is_directory", "Cannot remove a directory without `recursive`", absolute),
        );
      }

      return provider.remove(absolute, options?.recursive === true, context);
    },

    createTempDir,

    createTempFile,

    cleanup: async (context) => {
      const cleanupContext = withoutAbortSignal(context);

      const paths = Arr.sortWith(
        Arr.fromIterable(tempPaths),
        (path: string) => -path.length,
        Order.Number,
      );

      for (const path of paths) {
        const removed = await provider.remove(path, true, cleanupContext);

        // A path the provider no longer has is clean; one whose removal failed
        // stays tracked so a later cleanup can retry it instead of forgetting
        // the file the sandbox still holds.
        if (removed.ok || removed.error.code === "not_found") tempPaths.delete(path);
      }
    },

    exec: async (command, options, context) => {
      if (context.abortSignal?.aborted === true) {
        return err(new ExecutionError("aborted", "aborted"));
      }

      if (options?.inheritEnv === false) {
        return err(new ExecutionError("spawn_error", provider.unsupportedInheritEnv));
      }

      const timeout = timeoutSecondsOf(options?.timeout);

      if (!timeout.ok) return timeout;

      const runnable = commandOf(command);

      if (!runnable.ok) return runnable;

      const tap = outputTapOf(context, options);
      const cwd = options?.cwd === undefined ? cwdState.value : resolve(options.cwd);

      const result = await provider.runCommand(
        runnable.value,
        {
          cwd,
          env: options?.env,
          timeout: timeout.value,
          onChunk: tap.push,
        },
        context,
      );

      const output = tap.finish();

      if (output.callback.failed) {
        return err(
          output.callback.error ?? new ExecutionError("callback_error", "onOutput failed"),
        );
      }

      if (!result.ok) {
        if (!output.spilled || options?.spill === undefined) return result;

        const spilled = await spillOf({
          files: spillFiles,
          output: output.raw,
          bytes: output.bytes,
          lines: output.lines,
          spill: options.spill,
          context: withoutAbortSignal(context),
        });

        if (spilled.ok && Option.isSome(spilled.value)) {
          result.error.spillPath = spilled.value.value;
        }

        return result;
      }

      if (!output.spilled || options?.spill === undefined) return result;

      const spilled = await spillOf({
        files: spillFiles,
        output: output.raw,
        bytes: output.bytes,
        lines: output.lines,
        spill: options.spill,
        context,
      });

      if (!spilled.ok) return spilled;

      return Option.isNone(spilled.value)
        ? result
        : ok({ exitCode: result.value.exitCode, spillPath: spilled.value.value });
    },
  };

  return Object.defineProperty(env, "cwd", {
    configurable: true,
    enumerable: true,
    get: () => cwdState.value,
    set: (value: string) => {
      cwdState.value = value;
    },
  });
};
