// oxlint-disable effecttsgo/async-function -- `listFilesOf` is pi-durable's `ExecutionEnv.listFiles`, whose contract is a Promise; each async boundary is deliberate.
// oxlint-disable effecttsgo/global-date -- pi-durable's `timeoutMs` is a host-clock budget the listing spends, not an Effect Clock a sandbox adapter could provide.
// oxlint-disable effecttsgo/missing-pipeable-signature -- listFilesOf is a Promise API consumed directly by adapters; a data-last overload would add a second shape with no pipeable consumer.
// oxlint-disable effecttsgo/prefer-effect-array -- listing traversal is plain array work; Effect Array helpers add indirection here.
// oxlint-disable effecttsgo/prefer-effect-string -- path arithmetic and gitignore lines are plain string work; Effect String helpers add indirection here.
// oxlint-disable enfect/prefer-option-over-null -- pi-durable's `Result` contract and an absent `.gitignore` use undefined for absence; Option would move unwrapping into every internal step.
import type { Context as PiContext } from "@earendil-works/chord/context";
import {
  err,
  FileError,
  ok,
  type FileInfo,
  type FileListEntry,
  type FileListing,
  type ListFilesOptions,
  type Result,
} from "@earendil-works/pi-durable/env";
import { parseIgnoreRules, type IgnoreRules } from "alchemy/Util/Ignore";
import { abortedResult, dirnameOf, normalizePath } from "./SandboxEnv.ts";

/**
 * `ExecutionEnv.listFiles` over the one-level directory listing a sandbox
 * platform offers.
 *
 * pi-durable's contract is stricter than a walk: depth-first pre-order with
 * siblings in UTF-8 byte order, `.git` never listed, entry and byte bounds that
 * end the listing early, and git's own ignore rules inside a work tree.
 * alchemy's `walkIgnoring` supplies neither that ordering nor those bounds, so
 * only its ignore-file parsing is reused: `parseIgnoreRules` reads one file,
 * and precedence between files is resolved here, because git lets a deeper
 * `!` rule re-include what a shallower file excluded, while `combineIgnoreRules`
 * composes as a union and would lose it.
 */

/** The file calls a listing needs; both sandbox adapters can supply these. */
export interface SandboxListingSource {
  list(path: string, context: PiContext): Promise<Result<ReadonlyArray<FileInfo>, FileError>>;
  readText(path: string, context: PiContext): Promise<Result<string, FileError>>;
  stat(path: string, context: PiContext): Promise<Result<FileInfo, FileError>>;
  exists(path: string, context: PiContext): Promise<Result<boolean, FileError>>;
}

/** pi-durable counts each entry as its path's UTF-8 bytes plus two. */
const ENTRY_OVERHEAD_BYTES = 2;

const DEFAULT_MAX_ENTRIES = 50_000;

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

const DEFAULT_TIMEOUT_MS = 10_000;

const WORK_TREE_MARKER = ".git";

const IGNORE_FILE = ".gitignore";

const encoder = new TextEncoder();

interface ListingState {
  readonly entries: FileListEntry[];
  bytes: number;
  truncated: boolean;
}

interface Bounds {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly startedAt: number;
}

/** What one ignore file says about a path: an exclude, a `!` re-include, or nothing at all. */
type Verdict = "excluded" | "included" | "none";

interface IgnoreScope {
  /** `relative` is the walk root's path; the scope converts it to its own directory. */
  readonly verdictOf: (relative: string, isDirectory: boolean) => Verdict;
}

/** How a walk step ends: descend into a listed directory, keep the sibling loop, or stop. */
type Step = "descend" | "skip" | "stop";

interface WalkInput {
  readonly source: SandboxListingSource;
  readonly context: PiContext;
  readonly bounds: Bounds;
  readonly state: ListingState;
  readonly scopes: IgnoreScope[];
  /** Whether the walk root is inside a work tree, where `.gitignore` files apply at all. */
  readonly workTree: boolean;
  readonly hidden: boolean;
  readonly exclude: ReadonlyArray<string>;
}

const childOf = (parent: string, name: string): string => {
  if (parent === "") return name;

  if (parent === "/") return `/${name}`;

  if (parent.endsWith("/")) return `${parent}${name}`;

  return `${parent}/${name}`;
};

const under = (root: string, relative: string): string =>
  relative === "" ? root : normalizePath(`${root}/${relative}`, "rooted");

const nameOf = (path: string): string => {
  const index = path.lastIndexOf("/");

  return index === -1 ? path : path.slice(index + 1);
};

const bounded = (
  value: number | undefined,
  fallback: number,
  name: string,
  path: string,
): Result<number, FileError> => {
  if (value === undefined) return ok(fallback);

  if (!Number.isSafeInteger(value) || value < 0) {
    return err(new FileError("invalid", `${name} must be a non-negative safe integer`, path));
  }

  return ok(value);
};

const boundsOf = (
  options: ListFilesOptions | undefined,
  path: string,
): Result<Bounds, FileError> => {
  const maxEntries = bounded(options?.maxEntries, DEFAULT_MAX_ENTRIES, "maxEntries", path);

  if (!maxEntries.ok) return maxEntries;

  const maxBytes = bounded(options?.maxBytes, DEFAULT_MAX_BYTES, "maxBytes", path);

  if (!maxBytes.ok) return maxBytes;

  const timeoutMs = bounded(options?.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs", path);

  if (!timeoutMs.ok) return timeoutMs;

  return ok({
    maxEntries: maxEntries.value,
    maxBytes: maxBytes.value,
    timeoutMs: timeoutMs.value,
    startedAt: Date.now(),
  });
};

const compareBytes = (left: Uint8Array, right: Uint8Array): number => {
  const shared = Math.min(left.length, right.length);

  for (let index = 0; index < shared; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);

    if (difference !== 0) return difference;
  }

  return left.length - right.length;
};

/**
 * Siblings in UTF-8 byte order, which is neither UTF-16 order nor a whole-path
 * sort: a file named `a.txt` yields to the subtree of a sibling directory `a`.
 */
const inByteOrder = (entries: ReadonlyArray<FileInfo>): ReadonlyArray<FileInfo> => {
  const keyed = entries.map((entry) => ({ entry, name: encoder.encode(entry.name) }));

  keyed.sort((left, right) => compareBytes(left.name, right.name));

  return keyed.map((sorted) => sorted.entry);
};

/**
 * Read an ignore file, treating a missing one as no rules. Any other failure is
 * reported: a listing that silently dropped rules it could not read would break
 * the promise it makes about what it leaves out.
 */
const ignoreFileOf = async (
  source: SandboxListingSource,
  path: string,
  context: PiContext,
): Promise<Result<string | undefined, FileError>> => {
  const read = await source.readText(path, context);

  if (read.ok) return ok(read.value);

  if (read.error.code === "not_found") return ok(undefined);

  return read;
};

const linesOf = (content: string): ReadonlyArray<string> =>
  content.replace(/^\ufeff/, "").split(/\r?\n/);

/** The same rules with every polarity flipped, so a `false` verdict names a `!` re-include. */
const invertedLines = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.flatMap((line) => {
    const text = line.trim();

    if (text === "" || text.startsWith("#") || text.startsWith("\\#")) return [];

    return [text.startsWith("!") ? text.slice(1) : `!${text}`];
  });

/** A directory's rules prune it; a file's decide the file itself. */
const decides = (rules: IgnoreRules, path: string, isDirectory: boolean): boolean =>
  isDirectory ? rules.prunes(path) : rules.ignores(path, false);

/**
 * One ignore file's verdicts. Two parses of the same lines, one with each
 * polarity, tell an explicit `!` re-include apart from a file that says nothing
 * about a path — the difference between a deeper rule overriding a shallower
 * one and a deeper file that merely exists.
 */
const scopeOf = (content: string, at: (relative: string) => string): IgnoreScope => {
  const lines = linesOf(content);
  const keeps = parseIgnoreRules(lines, "gitignore");
  const drops = parseIgnoreRules(invertedLines(lines), "gitignore");

  return {
    verdictOf: (relative, isDirectory) => {
      const path = at(relative);

      if (decides(keeps, path, isDirectory)) return "excluded";

      if (decides(drops, path, isDirectory)) return "included";

      return "none";
    },
  };
};

/** An ignore file above the walk root sees the root's path prefixed to the relative one. */
const aboveScope = (prefix: string) => (relative: string) =>
  prefix === "" ? relative : `${prefix}/${relative}`;

/** An ignore file inside the walk sees the relative path with its own directory stripped. */
const belowScope = (directory: string) => (relative: string) => {
  if (directory === "") return relative;

  if (!relative.startsWith(`${directory}/`)) return relative;

  return relative.slice(directory.length + 1);
};

interface WorkTree {
  /** The directory holding `.git`: the top of the work tree. */
  readonly repo: string;
  /** The walk root's path below `repo`, one segment per directory. */
  readonly segments: ReadonlyArray<string>;
}

const workTreeOf = async (
  source: SandboxListingSource,
  root: string,
  context: PiContext,
): Promise<Result<WorkTree | undefined, FileError>> => {
  const names: string[] = [];
  let directory = root;

  for (;;) {
    const aborted = abortedResult<WorkTree | undefined>(context, directory);

    if (aborted !== undefined) return aborted;

    const found = await source.exists(childOf(directory, WORK_TREE_MARKER), context);

    if (!found.ok) return found;

    if (found.value) return ok({ repo: directory, segments: names.toReversed() });

    const parent = dirnameOf(directory);

    if (parent === directory) return ok(undefined);

    names.push(nameOf(directory));
    directory = parent;
  }
};

/**
 * The ignore files a listing obeys, lowest precedence first: `.git/info/exclude`,
 * then each `.gitignore` from the work tree's top down to the walk root's parent.
 * A directory's own `.gitignore` joins the stack when the walk enters it.
 * `undefined` means git ignores nothing here, because no work tree sits above the
 * root: outside one, `.gitignore` files have no effect at any depth.
 */
const scopesOf = async (
  source: SandboxListingSource,
  root: string,
  options: ListFilesOptions | undefined,
  context: PiContext,
): Promise<Result<ReadonlyArray<IgnoreScope> | undefined, FileError>> => {
  if (options?.gitignore === false) return ok(undefined);

  const tree = await workTreeOf(source, root, context);

  if (!tree.ok) return tree;

  if (tree.value === undefined) return ok(undefined);

  const { repo, segments } = tree.value;
  const scopes: IgnoreScope[] = [];

  const exclude = await ignoreFileOf(
    source,
    childOf(childOf(repo, WORK_TREE_MARKER), "info/exclude"),
    context,
  );

  if (!exclude.ok) return exclude;

  if (exclude.value !== undefined) {
    scopes.push(scopeOf(exclude.value, aboveScope(segments.join("/"))));
  }

  for (let index = 0; index < segments.length; index++) {
    const directory = under(repo, segments.slice(0, index).join("/"));

    const content = await ignoreFileOf(source, childOf(directory, IGNORE_FILE), context);

    if (!content.ok) return content;

    if (content.value !== undefined) {
      scopes.push(scopeOf(content.value, aboveScope(segments.slice(index).join("/"))));
    }
  }

  return ok(scopes);
};

const walkerOf = (input: WalkInput) => {
  const { source, context, bounds, state, scopes, workTree, hidden, exclude } = input;

  /** The deepest file with an opinion decides; a file that says nothing defers. */
  const ignoredOf = (path: string, isDirectory: boolean): boolean => {
    for (let index = scopes.length - 1; index >= 0; index--) {
      const verdict = scopes[index]?.verdictOf(path, isDirectory) ?? "none";

      if (verdict === "excluded") return true;

      if (verdict === "included") return false;
    }

    return false;
  };

  const admitOf = (child: FileInfo, path: string): Step => {
    if (child.name === WORK_TREE_MARKER) return "skip";

    if (!hidden && child.name.startsWith(".")) return "skip";

    if (exclude.includes(child.name)) return "skip";

    const isDirectory = child.kind === "directory";

    if (ignoredOf(path, isDirectory)) return "skip";

    const cost = ENTRY_OVERHEAD_BYTES + encoder.encode(path).length;

    if (state.entries.length >= bounds.maxEntries) return "stop";

    if (state.bytes + cost > bounds.maxBytes) return "stop";

    if (Date.now() - bounds.startedAt >= bounds.timeoutMs) return "stop";

    state.entries.push({ path, kind: child.kind });
    state.bytes += cost;

    return isDirectory ? "descend" : "skip";
  };

  /** A directory's own `.gitignore` joins the stack for as long as the walk is inside it. */
  const enter = async (
    directory: string,
    relative: string,
  ): Promise<Result<boolean, FileError>> => {
    const content = await ignoreFileOf(source, childOf(directory, IGNORE_FILE), context);

    if (!content.ok) return content;

    if (content.value === undefined) return ok(false);

    scopes.push(scopeOf(content.value, belowScope(relative)));

    return ok(true);
  };

  const visit = async (
    directory: string,
    relative: string,
  ): Promise<Result<boolean, FileError>> => {
    const scoped = workTree ? await enter(directory, relative) : ok<boolean, FileError>(false);

    if (!scoped.ok) return scoped;

    try {
      const aborted = abortedResult<boolean>(context, directory);

      if (aborted !== undefined) return aborted;

      const listed = await source.list(directory, context);

      if (!listed.ok) return listed;

      for (const child of inByteOrder(listed.value)) {
        const step = admitOf(child, childOf(relative, child.name));

        if (step === "stop") {
          state.truncated = true;

          return ok(false);
        }

        if (step !== "descend") continue;

        const deeper = await visit(childOf(directory, child.name), childOf(relative, child.name));

        if (!deeper.ok) return deeper;

        if (!deeper.value) return ok(false);
      }

      return ok(true);
    } finally {
      if (scoped.value) scopes.pop();
    }
  };

  return visit;
};

/**
 * List every entry below `root` that pi-durable's `listFiles` reports: files,
 * directories and symbolic links at any depth, in the order and within the
 * bounds its contract fixes. `root` is an absolute, already-resolved path; a
 * symbolic link is listed as a link and never followed, and the root itself may
 * be a link.
 */
export const listFilesOf = async (
  source: SandboxListingSource,
  root: string,
  options: ListFilesOptions | undefined,
  context: PiContext,
): Promise<Result<FileListing, FileError>> => {
  const aborted = abortedResult<FileListing>(context, root);

  if (aborted !== undefined) return aborted;

  const bounds = boundsOf(options, root);

  if (!bounds.ok) return bounds;

  const info = await source.stat(root, context);

  if (!info.ok) return info;

  if (info.value.kind === "file") {
    return err(new FileError("not_directory", `${root} is a file, not a directory`, root));
  }

  const scopes = await scopesOf(source, root, options, context);

  if (!scopes.ok) return scopes;

  const state: ListingState = { entries: [], bytes: 0, truncated: false };
  const inherited = scopes.value ?? [];

  const visit = walkerOf({
    source,
    context,
    bounds: bounds.value,
    state,
    scopes: [...inherited],
    workTree: scopes.value !== undefined,
    hidden: options?.hidden ?? true,
    exclude: options?.exclude ?? [],
  });

  const walked = await visit(root, "");

  if (!walked.ok) return walked;

  return ok({ entries: state.entries, truncated: state.truncated });
};
