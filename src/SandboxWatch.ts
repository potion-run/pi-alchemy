// oxlint-disable effecttsgo/async-function -- the watcher is a Promise-based pi-durable contract; each async boundary is deliberate.
// oxlint-disable effecttsgo/global-timers -- a polling FileWatcher needs a host timer, and this module owns stopping it.
// oxlint-disable effecttsgo/missing-pipeable-signature -- pollWatcherOf is a Promise API consumed directly by adapters; a data-last overload would add a second shape with no pipeable consumer.
// oxlint-disable effecttsgo/prefer-effect-array -- snapshot and exclusion checks are plain array work; Effect Array helpers add indirection here.
// oxlint-disable effecttsgo/prefer-effect-string -- path arithmetic is plain string work; Effect String helpers add indirection here.
// oxlint-disable enfect/prefer-option-over-null -- the FileSystem/Watch contract and a host timer use undefined for absence; Option would move unwrapping into every internal step.
import type { Context as PiContext } from "@earendil-works/chord/context";
import {
  FileError,
  ok,
  toError,
  type FileChange,
  type FileInfo,
  type FileKind,
  type FileWatcher,
  type Result,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { abortedResult, normalizePath } from "./SandboxEnv.ts";

/** The file calls a polling watcher needs; both sandbox adapters can supply these. */
export interface SandboxWatchSource {
  stat(path: string, context: PiContext): Promise<Result<FileInfo, FileError>>;
  list(path: string, context: PiContext): Promise<Result<ReadonlyArray<FileInfo>, FileError>>;
  read?(path: string, context: PiContext): Promise<Result<Uint8Array, FileError>>;
  canonicalPath?(path: string, context: PiContext): Promise<Result<string, FileError>>;
}

interface SnapshotEntry {
  readonly kind: FileKind;
  readonly size: number;
  readonly mtimeMs: number;
  readonly fingerprint?: number;
}

type Snapshot = ReadonlyMap<string, SnapshotEntry>;

interface TargetState {
  readonly target: WatchTarget;
  snapshot: Snapshot;
}

const POLL_INTERVAL_MS = 500;

const entryOf = (info: FileInfo): SnapshotEntry => ({
  kind: info.kind,
  size: info.size,
  mtimeMs: info.mtimeMs,
});

const fingerprintOf = (bytes: Uint8Array): number => {
  let hash = 2166136261;

  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }

  return hash >>> 0;
};

const sameEntry = (left: SnapshotEntry, right: SnapshotEntry): boolean =>
  left.kind === right.kind &&
  left.size === right.size &&
  left.mtimeMs === right.mtimeMs &&
  left.fingerprint === right.fingerprint;

const nameOf = (path: string): string => {
  const normalized = normalizePath(path, "rooted");
  const index = normalized.lastIndexOf("/");

  return index === -1 ? normalized : normalized.slice(index + 1);
};

const under = (root: string, relative: string): string =>
  relative === "" ? root : normalizePath(`${root}/${relative}`, "rooted");

const relativeOf = (root: string, path: string): string | undefined => {
  const normalized = normalizePath(path, "rooted");

  if (normalized === root) return "";

  if (root === "/") return normalized === "/" ? "" : normalized.slice(1);

  return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : undefined;
};

const excluded = (relative: string, exclude: WatchTarget["exclude"]): boolean => {
  if (exclude === undefined || relative === "") return false;

  return relative
    .split("/")
    .some(
      (segment) =>
        (exclude.hidden === true && segment.startsWith(".")) ||
        (exclude.names?.includes(segment) ?? false),
    );
};

const directorySnapshot = async (
  source: SandboxWatchSource,
  scanRoot: string,
  reportRoot: string,
  recursive: boolean,
  exclude: WatchTarget["exclude"],
  snapshot: Map<string, SnapshotEntry>,
  context: PiContext,
): Promise<Result<void, FileError>> => {
  const listed = await source.list(scanRoot, context);

  if (!listed.ok) {
    return listed.error.code === "not_found" ? ok(undefined) : listed;
  }

  for (const info of listed.value) {
    const relative = relativeOf(scanRoot, info.path);
    const reportRelative = relative ?? (info.name === "" ? nameOf(info.path) : info.name);

    if (excluded(reportRelative, exclude)) continue;

    const reportPath = under(reportRoot, reportRelative);

    if (reportPath === reportRoot) continue;

    snapshot.set(reportPath, entryOf(info));

    if (recursive && info.kind === "directory") {
      const nested = await directorySnapshot(
        source,
        normalizePath(info.path, "rooted"),
        reportPath,
        true,
        exclude,
        snapshot,
        context,
      );

      if (!nested.ok) return nested;
    }
  }

  return ok(undefined);
};

const targetSnapshot = async (
  source: SandboxWatchSource,
  target: WatchTarget,
  context: PiContext,
): Promise<Result<Snapshot, FileError>> => {
  const reportRoot = normalizePath(target.path, "rooted");
  const stat = await source.stat(reportRoot, context);

  if (!stat.ok) {
    return stat.error.code === "not_found" ? ok(new Map()) : stat;
  }

  let scanRoot = reportRoot;
  let rootInfo = stat.value;

  const canonicalPath =
    source.canonicalPath === undefined ? undefined : source.canonicalPath.bind(source);

  let resolvedTarget = false;

  if (rootInfo.kind === "symlink" && canonicalPath !== undefined) {
    const canonical = await canonicalPath(reportRoot, context);

    if (!canonical.ok && canonical.error.code !== "not_supported") {
      return canonical.error.code === "not_found" ? ok(new Map()) : canonical;
    }

    if (canonical.ok) {
      scanRoot = normalizePath(canonical.value, "rooted");

      const resolved = await source.stat(scanRoot, context);

      if (!resolved.ok) {
        return resolved.error.code === "not_found" ? ok(new Map()) : resolved;
      }

      rootInfo = resolved.value;
      resolvedTarget = true;
    }
  }

  if (rootInfo.kind === "symlink" && !resolvedTarget && source.read !== undefined) {
    const bytes = await source.read(reportRoot, context);

    if (!bytes.ok) {
      if (bytes.error.code === "not_found") return ok(new Map());

      if (bytes.error.code !== "is_directory" && bytes.error.code !== "not_supported") {
        return bytes;
      }

      if (bytes.error.code === "is_directory") {
        rootInfo = { ...rootInfo, kind: "directory" };
      }
    } else {
      const snapshot = new Map<string, SnapshotEntry>();

      snapshot.set(reportRoot, {
        kind: "file",
        size: bytes.value.length,
        mtimeMs: rootInfo.mtimeMs,
        fingerprint: fingerprintOf(bytes.value),
      });

      return ok(snapshot);
    }
  }

  const snapshot = new Map<string, SnapshotEntry>();

  snapshot.set(reportRoot, entryOf(rootInfo));

  if (rootInfo.kind !== "directory") return ok(snapshot);

  const listed = await directorySnapshot(
    source,
    scanRoot,
    reportRoot,
    target.recursive === true,
    target.exclude,
    snapshot,
    context,
  );

  return listed.ok ? ok(snapshot) : listed;
};

const scanAll = async (
  source: SandboxWatchSource,
  targets: ReadonlyArray<WatchTarget>,
  context: PiContext,
): Promise<Result<ReadonlyArray<Snapshot>, FileError>> => {
  const snapshots: Snapshot[] = [];

  for (const target of targets) {
    const snapshot = await targetSnapshot(source, target, context);

    if (!snapshot.ok) return snapshot;

    snapshots.push(snapshot.value);
  }

  return ok(snapshots);
};

const changedPaths = (
  states: ReadonlyArray<TargetState>,
  next: ReadonlyArray<Snapshot>,
): string[] => {
  const changed = new Set<string>();

  for (let index = 0; index < states.length; index++) {
    const state = states[index];
    const snapshot = next[index];

    if (state === undefined || snapshot === undefined) continue;

    for (const [path, before] of state.snapshot) {
      const after = snapshot.get(path);

      if (after === undefined || !sameEntry(before, after)) changed.add(path);
    }

    for (const path of snapshot.keys()) {
      if (!state.snapshot.has(path)) changed.add(path);
    }

    state.snapshot = snapshot;
  }

  return [...changed];
};

/**
 * Watch absolute targets by polling a platform-neutral snapshot. The first
 * snapshot is complete before the watcher exists, so a caller that loads after
 * `watch` resolves cannot miss a change made during the load.
 */
export const pollWatcherOf = async (
  source: SandboxWatchSource,
  targets: ReadonlyArray<WatchTarget>,
  onChange: (change: FileChange) => void,
  context: PiContext,
): Promise<Result<FileWatcher, FileError>> => {
  const aborted = abortedResult<FileWatcher>(context, targets[0]?.path);

  if (aborted !== undefined) return aborted;

  const initial = await scanAll(source, targets, context);

  if (!initial.ok) return initial;

  const states: TargetState[] = targets.map((target, index) => ({
    target,
    snapshot: initial.value[index] ?? new Map(),
  }));

  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer === undefined) return;

    clearTimeout(timer);
    timer = undefined;
  };

  const fail = (error: FileError) => {
    if (stopped) return;

    stopped = true;
    clearTimer();

    try {
      onChange({ kind: "failed", error });
    } catch {
      // A throwing failure callback cannot report its own failure anywhere else.
    }
  };

  const notify = (paths: ReadonlyArray<string>) => {
    if (stopped || paths.length === 0) return;

    try {
      onChange({ kind: "paths", paths: [...paths] });
    } catch (error) {
      fail(new FileError("unknown", toError(error).message, paths[0]));
    }
  };

  const schedule = () => {
    if (stopped) return;

    timer = setTimeout(() => {
      timer = undefined;
      void poll();
    }, POLL_INTERVAL_MS);
  };

  const poll = async () => {
    if (stopped || running) return;

    running = true;

    try {
      const next = await scanAll(source, targets, context);

      if (stopped) return;

      if (!next.ok) {
        fail(next.error);

        return;
      }

      notify(changedPaths(states, next.value));
    } catch (error) {
      fail(new FileError("unknown", toError(error).message));
    } finally {
      running = false;

      if (!stopped) schedule();
    }
  };

  const stop = async () => {
    if (stopped) return;

    stopped = true;
    clearTimer();
  };

  schedule();

  return ok({ mode: "polling", stop });
};
