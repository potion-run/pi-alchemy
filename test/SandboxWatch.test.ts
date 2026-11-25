// oxlint-disable effecttsgo/async-function -- these tests await the watcher's Promise API at the test boundary.
// oxlint-disable effecttsgo/global-date-in-effect -- polling waits on real host timers, which Effect's TestClock cannot advance.
// oxlint-disable effecttsgo/prefer-effect-array -- fake-source traversal is plain array work; Effect Array helpers add indirection here.
// oxlint-disable effecttsgo/prefer-effect-string -- fake path handling is plain string work; Effect String helpers add indirection here.
// oxlint-disable enfect/prefer-option-over-null -- the fake models an optional injected failure as a field; Option would add noise to every test setup.
import { BACKGROUND_CONTEXT, type Context as PiContext } from "@earendil-works/chord/context";
import {
  err,
  FileError,
  ok,
  type FileChange,
  type FileInfo,
  type FileKind,
  type FileWatcher,
  type Result,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { pollWatcherOf, type SandboxWatchSource } from "../src/SandboxWatch.ts";

interface FakeNode {
  readonly kind: FileKind;
  readonly size: number;
  readonly mtimeMs: number;
  readonly bytes?: Uint8Array;
}

const encoder = new TextEncoder();

const nameOf = (path: string): string => {
  const index = path.lastIndexOf("/");

  return index === -1 ? path : path.slice(index + 1);
};

class FakeSource implements SandboxWatchSource {
  readonly nodes = new Map<string, FakeNode>();
  readonly links = new Map<string, string>();
  readonly contents = new Map<string, Uint8Array>();
  readonly canonicalEnabled: boolean;
  listCalls = 0;
  statError: FileError | undefined;
  listError: FileError | undefined;
  private clock = 1;

  constructor(options: { readonly canonical?: boolean } = {}) {
    this.canonicalEnabled = options.canonical ?? true;
  }

  setDir(path: string): void {
    this.ensureParents(path);
    this.nodes.set(path, { kind: "directory", size: 0, mtimeMs: this.clock++ });
  }

  setFile(path: string, content: string, mtimeMs?: number): void {
    this.ensureParents(path);

    const bytes = encoder.encode(content);

    this.nodes.set(path, {
      kind: "file",
      size: bytes.length,
      mtimeMs: mtimeMs ?? this.clock++,
      bytes,
    });
    this.contents.set(path, bytes);
  }

  setSymlink(path: string, target: string): void {
    this.ensureParents(path);
    this.nodes.set(path, { kind: "symlink", size: 0, mtimeMs: this.clock++ });
    this.links.set(path, target);
  }

  remove(path: string): void {
    for (const candidate of this.nodes.keys()) {
      if (candidate === path || candidate.startsWith(`${path}/`)) {
        this.nodes.delete(candidate);
        this.links.delete(candidate);
        this.contents.delete(candidate);
      }
    }
  }

  stat(path: string, _context: PiContext): Promise<Result<FileInfo, FileError>> {
    if (this.statError !== undefined) return Promise.resolve(err(this.statError));

    const node = this.nodes.get(path);

    return Promise.resolve(
      node === undefined
        ? err(new FileError("not_found", `missing ${path}`, path))
        : ok(this.infoOf(path, node)),
    );
  }

  list(path: string, _context: PiContext): Promise<Result<ReadonlyArray<FileInfo>, FileError>> {
    this.listCalls += 1;

    if (this.listError !== undefined) return Promise.resolve(err(this.listError));

    const root = this.nodes.get(path);

    if (root === undefined) {
      return Promise.resolve(err(new FileError("not_found", `missing ${path}`, path)));
    }

    if (root.kind !== "directory") {
      return Promise.resolve(err(new FileError("not_directory", `not a directory ${path}`, path)));
    }

    const prefix = path === "/" ? "/" : `${path}/`;
    const entries: FileInfo[] = [];

    for (const [candidate, node] of this.nodes) {
      if (candidate === path || !candidate.startsWith(prefix)) continue;

      const relative = candidate.slice(prefix.length);

      if (relative.includes("/")) continue;

      entries.push(this.infoOf(candidate, node));
    }

    entries.sort((left, right) => left.path.localeCompare(right.path));

    return Promise.resolve(ok(entries));
  }

  read(path: string, _context: PiContext): Promise<Result<Uint8Array, FileError>> {
    let current = path;

    for (;;) {
      const node = this.nodes.get(current);

      if (node === undefined) {
        return Promise.resolve(err(new FileError("not_found", `missing ${current}`, path)));
      }

      if (node.kind === "directory") {
        return Promise.resolve(err(new FileError("is_directory", `directory ${current}`, path)));
      }

      if (node.kind === "symlink") {
        const target = this.links.get(current);

        if (target === undefined) {
          return Promise.resolve(err(new FileError("not_found", `broken link ${current}`, path)));
        }

        current = target;

        continue;
      }

      return Promise.resolve(ok(this.contents.get(current) ?? new Uint8Array(node.size)));
    }
  }

  canonicalPath(path: string, _context: PiContext): Promise<Result<string, FileError>> {
    if (!this.canonicalEnabled) {
      return Promise.resolve(
        err(new FileError("not_supported", "canonical path unavailable", path)),
      );
    }

    const target = this.links.get(path);

    return Promise.resolve(
      target === undefined
        ? err(new FileError("not_supported", `not a symlink ${path}`, path))
        : ok(target),
    );
  }

  private ensureParents(path: string): void {
    const parent = path.slice(0, path.lastIndexOf("/")) || "/";

    if (parent === "/" || this.nodes.has(parent)) return;

    this.setDir(parent);
  }

  private infoOf(path: string, node: FakeNode): FileInfo {
    return {
      name: nameOf(path),
      path,
      kind: node.kind,
      size: node.size,
      mtimeMs: node.mtimeMs,
    };
  }
}

const changesIn = (changes: ReadonlyArray<FileChange>): string[] =>
  changes.flatMap((change) => (change.kind === "paths" ? change.paths : []));

const waitFor = (predicate: () => boolean, timeoutMs = 2500): Effect.Effect<void> =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;

    while (!predicate() && Date.now() < deadline) {
      yield* Effect.sleep("25 millis");
    }

    expect(predicate()).toBe(true);
  });

const watcherOf = async (
  source: SandboxWatchSource,
  targets: ReadonlyArray<WatchTarget>,
  changes: FileChange[],
): Promise<FileWatcher> => {
  const opened = await pollWatcherOf(
    source,
    targets,
    (change) => changes.push(change),
    BACKGROUND_CONTEXT,
  );

  if (!opened.ok) throw opened.error;

  return opened.value;
};

describe("pollWatcherOf", () => {
  it.live("snapshots a file before returning, reports writes/removal, and stops idempotently", () =>
    Effect.gen(function* () {
      const source = new FakeSource();
      const changes: FileChange[] = [];

      source.setFile("/work/note.md", "one", 1);

      const watcher = yield* Effect.promise(() =>
        watcherOf(source, [{ path: "/work/note.md" }], changes),
      );

      expect(watcher.mode).toBe("polling");
      expect(changes).toStrictEqual([]);

      source.setFile("/work/note.md", "two", 2);
      yield* waitFor(() => changesIn(changes).includes("/work/note.md"));

      source.remove("/work/note.md");
      yield* waitFor(() => changesIn(changes).includes("/work/note.md"));

      yield* Effect.promise(() => watcher.stop(BACKGROUND_CONTEXT));
      yield* Effect.promise(() => watcher.stop(BACKGROUND_CONTEXT));

      const settled = changes.length;

      source.setFile("/work/note.md", "three", 3);
      yield* Effect.sleep("700 millis");

      expect(changes).toHaveLength(settled);
    }),
  );

  it.live("reports a missing target when it is created", () =>
    Effect.gen(function* () {
      const source = new FakeSource();
      const changes: FileChange[] = [];

      const watcher = yield* Effect.promise(() =>
        watcherOf(source, [{ path: "/work/new.md" }], changes),
      );

      source.setFile("/work/new.md", "hello", 2);
      yield* waitFor(() => changesIn(changes).includes("/work/new.md"));

      yield* Effect.promise(() => watcher.stop(BACKGROUND_CONTEXT));
    }),
  );

  it.live("recurses through directory targets and reports nested changes", () =>
    Effect.gen(function* () {
      const source = new FakeSource();
      const changes: FileChange[] = [];

      source.setDir("/work/skills");
      source.setFile("/work/skills/one.md", "one", 1);

      const watcher = yield* Effect.promise(() =>
        watcherOf(source, [{ path: "/work/skills", recursive: true }], changes),
      );

      expect(source.listCalls).toBeGreaterThan(0);

      source.setFile("/work/skills/a/b/two.md", "two", 2);
      yield* waitFor(() => changesIn(changes).includes("/work/skills/a/b/two.md"));

      yield* Effect.promise(() => watcher.stop(BACKGROUND_CONTEXT));
    }),
  );

  it.live("does not report descendants for a non-recursive directory target", () =>
    Effect.gen(function* () {
      const source = new FakeSource();
      const changes: FileChange[] = [];

      source.setDir("/work/cache");
      source.setFile("/work/cache/a/one.md", "one", 1);

      const watcher = yield* Effect.promise(() =>
        watcherOf(source, [{ path: "/work/cache" }], changes),
      );

      source.setFile("/work/cache/a/two.md", "two", 2);
      yield* Effect.sleep("700 millis");

      expect(changesIn(changes)).not.toContain("/work/cache/a/two.md");

      source.setFile("/work/cache/top.md", "top", 3);
      yield* waitFor(() => changesIn(changes).includes("/work/cache/top.md"));

      yield* Effect.promise(() => watcher.stop(BACKGROUND_CONTEXT));
    }),
  );

  it.live("skips hidden and named exclusions", () =>
    Effect.gen(function* () {
      const source = new FakeSource();
      const changes: FileChange[] = [];

      source.setDir("/work/skills");

      const watcher = yield* Effect.promise(() =>
        watcherOf(
          source,
          [
            {
              path: "/work/skills",
              recursive: true,
              exclude: { hidden: true, names: ["node_modules"] },
            },
          ],
          changes,
        ),
      );

      source.setFile("/work/skills/.secret/file.md", "hidden", 2);
      source.setFile("/work/skills/node_modules/dep/index.js", "ignored", 3);
      source.setFile("/work/skills/visible.md", "visible", 4);

      yield* waitFor(() => changesIn(changes).includes("/work/skills/visible.md"));

      const paths = changesIn(changes);

      expect(paths.some((path) => path.includes("/.secret"))).toBe(false);
      expect(paths.some((path) => path.includes("/node_modules"))).toBe(false);

      yield* Effect.promise(() => watcher.stop(BACKGROUND_CONTEXT));
    }),
  );

  it.live("reports a canonical symlink target change at the link path", () =>
    Effect.gen(function* () {
      const source = new FakeSource();
      const changes: FileChange[] = [];

      source.setFile("/work/data/real.md", "one", 1);
      source.setSymlink("/work/config/AGENTS.md", "/work/data/real.md");

      const watcher = yield* Effect.promise(() =>
        watcherOf(source, [{ path: "/work/config/AGENTS.md" }], changes),
      );

      source.setFile("/work/data/real.md", "two", 2);
      yield* waitFor(() => changesIn(changes).includes("/work/config/AGENTS.md"));

      expect(changesIn(changes)).not.toContain("/work/data/real.md");

      yield* Effect.promise(() => watcher.stop(BACKGROUND_CONTEXT));
    }),
  );

  it.live("reads a symlink target when canonicalPath is unavailable", () =>
    Effect.gen(function* () {
      const source = new FakeSource({ canonical: false });
      const changes: FileChange[] = [];

      source.setFile("/work/data/real.md", "one", 1);
      source.setSymlink("/work/config/AGENTS.md", "/work/data/real.md");

      const watcher = yield* Effect.promise(() =>
        watcherOf(source, [{ path: "/work/config/AGENTS.md" }], changes),
      );

      source.setFile("/work/data/real.md", "two", 2);
      yield* waitFor(() => changesIn(changes).includes("/work/config/AGENTS.md"));

      expect(changesIn(changes)).not.toContain("/work/data/real.md");

      yield* Effect.promise(() => watcher.stop(BACKGROUND_CONTEXT));
    }),
  );

  it.live("reports a polling error once and stops", () =>
    Effect.gen(function* () {
      const source = new FakeSource();
      const changes: FileChange[] = [];

      source.setDir("/work/skills");

      const watcher = yield* Effect.promise(() =>
        watcherOf(source, [{ path: "/work/skills", recursive: true }], changes),
      );

      source.listError = new FileError("permission_denied", "denied", "/work/skills");

      yield* waitFor(() => changes.some((change) => change.kind === "failed"));

      expect(changes).toHaveLength(1);

      const failed = changes[0];

      if (failed === undefined || failed.kind !== "failed") {
        throw new Error("expected a failed change");
      }

      expect(failed.error.code).toBe("permission_denied");

      source.listError = undefined;
      source.setFile("/work/skills/later.md", "later", 2);
      yield* Effect.sleep("700 millis");

      expect(changes).toHaveLength(1);

      yield* Effect.promise(() => watcher.stop(BACKGROUND_CONTEXT));
    }),
  );
});
