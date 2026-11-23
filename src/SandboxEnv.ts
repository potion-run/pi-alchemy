// oxlint-disable effecttsgo/missing-pipeable-signature -- every export here is a synchronous value helper shared by the two Promise-based sandbox adapters; a data-last overload would add a second call shape with no pipeable consumer.
// oxlint-disable enfect/prefer-option-over-null -- these signatures mirror pi-durable's `ExecutionEnv`/`ShellExecOptions` contract, which models an unset timeout and the "not aborted" sentinel as `undefined`; `Option` would move that unwrapping into every adapter call site without changing behaviour.
import type { Context as PiContext } from "@earendil-works/chord/context";
import {
  err,
  ExecutionError,
  FileError,
  LineScanner,
  ok,
  toError,
  type LineScan,
  type Result,
  type ShellSpillOptions,
} from "@earendil-works/pi-durable/env";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as S from "effect/String";

/**
 * The pieces E2B and Daytona genuinely share, so a fix to path arithmetic,
 * argument validation, or spill measurement lands once. Provider semantics —
 * error classification, file kinds, readers, and how a spill is written — stay
 * in each adapter because the platforms report them differently.
 */

/**
 * How `normalizePath` treats a relative input: `rooted` plants it at `/`
 * (E2B addresses every sandbox path absolutely), `relative` keeps POSIX
 * relativity and leading `..` (Daytona resolves against its own cwd).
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

export const abortedFailure = (context: PiContext, path?: string): FileError | undefined =>
  context.abortSignal?.aborted === true ? new FileError("aborted", "aborted", path) : undefined;

/** The abort result every adapter method returns before touching the sandbox. */
export const abortedResult = <A>(
  context: PiContext,
  path?: string,
): Result<A, FileError> | undefined => {
  const failure = abortedFailure(context, path);

  return failure === undefined ? undefined : err<A, FileError>(failure);
};

/**
 * A command as a shell line or a non-empty argument vector. Both providers run
 * a vector without a shell, so an empty vector is refused before the platform
 * ever sees it.
 */
export const commandOf = (
  command: string | readonly string[],
): Result<string | readonly [string, ...string[]], ExecutionError> => {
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
