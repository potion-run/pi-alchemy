// oxlint-disable effecttsgo/async-function -- these tests await the listing's Promise API at the test boundary.
// oxlint-disable effecttsgo/prefer-effect-array -- fake-source traversal is plain array work; Effect Array helpers add indirection here.
// oxlint-disable effecttsgo/prefer-effect-string -- fake path handling is plain string work; Effect String helpers add indirection here.
// oxlint-disable enfect/prefer-option-over-null -- the fake models a filesystem's absent parent and a missing error code as undefined, exactly as the platform contract does.
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context as PiContext,
} from "@earendil-works/chord/context";
import {
  err,
  FileError,
  getOrThrow,
  ok,
  type FileInfo,
  type FileKind,
  type FileListing,
  type ListFilesOptions,
  type Result,
} from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "@effect/vitest";
import { listFilesOf, type SandboxListingSource } from "../src/SandboxListing.ts";

const ROOT = "/sandbox";

const encoder = new TextEncoder();

const letters: Record<FileKind, string> = { file: "f", directory: "d", symlink: "l" };

interface FakeNode {
  readonly kind: FileKind;
  readonly text?: string;
  /** The root-relative directory a symbolic link points at. */
  readonly to?: string;
}

/** A tree whose listing order is deliberately the reverse of insertion order. */
class FakeSource implements SandboxListingSource {
  readonly nodes = new Map<string, FakeNode>();
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
    this.nodes.set(root, { kind: "directory" });
  }

  setDir(relative: string): void {
    this.create(relative, { kind: "directory" });
  }

  setFile(relative: string, text = ""): void {
    this.create(relative, { kind: "file", text });
  }

  setSymlink(relative: string, to: string): void {
    this.create(relative, { kind: "symlink", to });
  }

  stat(path: string, _context: PiContext): Promise<Result<FileInfo, FileError>> {
    const node = this.nodes.get(path);

    return Promise.resolve(
      node === undefined
        ? err(new FileError("not_found", `missing ${path}`, path))
        : ok(this.infoOf(path, node)),
    );
  }

  exists(path: string, _context: PiContext): Promise<Result<boolean, FileError>> {
    return Promise.resolve(ok(this.nodes.has(path)));
  }

  readText(path: string, _context: PiContext): Promise<Result<string, FileError>> {
    const node = this.nodes.get(path);

    if (node === undefined) {
      return Promise.resolve(err(new FileError("not_found", `missing ${path}`, path)));
    }

    if (node.kind !== "file") {
      return Promise.resolve(err(new FileError("is_directory", `${path} is not a file`, path)));
    }

    return Promise.resolve(ok(node.text ?? ""));
  }

  list(path: string, _context: PiContext): Promise<Result<ReadonlyArray<FileInfo>, FileError>> {
    const directory = this.follow(path);
    const node = this.nodes.get(directory);

    if (node === undefined) {
      return Promise.resolve(err(new FileError("not_found", `missing ${path}`, path)));
    }

    if (node.kind === "file") {
      return Promise.resolve(err(new FileError("not_directory", `${path} is a file`, path)));
    }

    const entries: FileInfo[] = [];

    for (const [candidate, child] of [...this.nodes].toReversed()) {
      if (this.parentOf(candidate) !== directory) continue;

      const name = this.nameOf(candidate);

      entries.push({ ...this.infoOf(candidate, child), name, path: `${path}/${name}` });
    }

    return Promise.resolve(ok(entries));
  }

  private create(relative: string, node: FakeNode): void {
    const segments = relative.split("/");
    let directory = this.root;

    for (const segment of segments.slice(0, -1)) {
      directory = `${directory}/${segment}`;

      if (!this.nodes.has(directory)) this.nodes.set(directory, { kind: "directory" });
    }

    this.nodes.set(`${this.root}/${relative}`, node);
  }

  private infoOf(path: string, node: FakeNode): FileInfo {
    return {
      name: this.nameOf(path),
      path,
      kind: node.kind,
      size: encoder.encode(node.text ?? "").length,
      mtimeMs: 0,
    };
  }

  private follow(path: string): string {
    const node = this.nodes.get(path);

    if (node === undefined || node.kind !== "symlink" || node.to === undefined) return path;

    return `${this.root}/${node.to}`;
  }

  private nameOf(path: string): string {
    const index = path.lastIndexOf("/");

    return index === -1 ? path : path.slice(index + 1);
  }

  private parentOf(path: string): string | undefined {
    const index = path.lastIndexOf("/");

    return index <= 0 ? undefined : path.slice(0, index);
  }
}

const entriesOf = (listing: FileListing): string[] =>
  listing.entries.map((entry) => `${letters[entry.kind]} ${entry.path}`);

const listingOf = async (
  source: SandboxListingSource,
  options?: ListFilesOptions,
  root = ROOT,
): Promise<FileListing> => getOrThrow(await listFilesOf(source, root, options, BACKGROUND_CONTEXT));

const failureOf = async (
  run: Promise<Result<FileListing, FileError>>,
): Promise<string | undefined> => {
  const result = await run;

  return result.ok ? undefined : result.error.code;
};

describe("listFilesOf", () => {
  it("lists depth first, a directory before its entries, with siblings in byte order", async () => {
    const source = new FakeSource(ROOT);
    source.setFile("b.txt");
    source.setFile("a/z.txt");
    source.setFile("a/b/c.txt");
    source.setFile(".hidden/x");
    source.setFile("A.txt");
    source.setDir("empty");

    expect(entriesOf(await listingOf(source))).toEqual([
      "d .hidden",
      "f .hidden/x",
      "f A.txt",
      "d a",
      "d a/b",
      "f a/b/c.txt",
      "f a/z.txt",
      "f b.txt",
      "d empty",
    ]);
  });

  it("orders siblings by UTF-8 bytes rather than UTF-16 code units", async () => {
    const source = new FakeSource(ROOT);
    source.setFile("\u{10000}");
    source.setFile("\uFFFD");

    // UTF-8 puts U+FFFD (ef bf bd) first; a JS string comparison puts the surrogate pair first.
    expect(entriesOf(await listingOf(source))).toEqual(["f \uFFFD", "f \u{10000}"]);
  });

  it("descends before a later sibling, so a whole-path sort is not the order", async () => {
    const source = new FakeSource(ROOT);
    source.setFile("a.txt");
    source.setFile("a/b");

    // Sorting paths would put `a.txt` first, because "." precedes "/" in byte order.
    expect(entriesOf(await listingOf(source))).toEqual(["d a", "f a/b", "f a.txt"]);
  });

  it("never lists .git, and drops other dot entries only when hidden is false", async () => {
    const source = new FakeSource(ROOT);
    source.setFile(".git/HEAD");
    source.setFile(".env");

    expect(entriesOf(await listingOf(source))).toEqual(["f .env"]);
    expect(entriesOf(await listingOf(source, { hidden: false }))).toEqual([]);
  });

  it("prunes the names in exclude, at any depth", async () => {
    const source = new FakeSource(ROOT);
    source.setFile("node_modules/m/i.js");
    source.setFile("keep.txt");

    expect(entriesOf(await listingOf(source, { exclude: ["node_modules"] }))).toEqual([
      "f keep.txt",
    ]);
    expect(entriesOf(await listingOf(source))).toEqual([
      "f keep.txt",
      "d node_modules",
      "d node_modules/m",
      "f node_modules/m/i.js",
    ]);
  });

  it("stops at maxEntries and reports what it left out", async () => {
    const source = new FakeSource(ROOT);
    source.setFile("a");
    source.setFile("b");
    source.setFile("c");

    const two = await listingOf(source, { maxEntries: 2 });

    expect(entriesOf(two)).toEqual(["f a", "f b"]);
    expect(two.truncated).toBe(true);

    const three = await listingOf(source, { maxEntries: 3 });

    expect(entriesOf(three)).toEqual(["f a", "f b", "f c"]);
    expect(three.truncated).toBe(false);

    const none = await listingOf(source, { maxEntries: 0 });

    expect(entriesOf(none)).toEqual([]);
    expect(none.truncated).toBe(true);
  });

  it("counts each entry as its path's UTF-8 bytes plus two", async () => {
    const source = new FakeSource(ROOT);
    source.setFile("a");
    source.setFile("b");
    source.setFile("c");

    const listing = await listingOf(source, { maxBytes: 6 });

    expect(entriesOf(listing)).toEqual(["f a", "f b"]);
    expect(listing.truncated).toBe(true);
  });

  it("lists nothing and reports no truncation once the time budget is spent", async () => {
    const source = new FakeSource(ROOT);
    source.setFile("a");

    expect(await listingOf(source, { timeoutMs: 0 })).toEqual({ entries: [], truncated: true });

    const empty = new FakeSource(ROOT);

    expect(await listingOf(empty, { timeoutMs: 0 })).toEqual({ entries: [], truncated: false });
  });

  it("rejects a bound that is not a non-negative safe integer", async () => {
    const source = new FakeSource(ROOT);

    expect(await failureOf(listFilesOf(source, ROOT, { maxEntries: -1 }, BACKGROUND_CONTEXT))).toBe(
      "invalid",
    );
    expect(await failureOf(listFilesOf(source, ROOT, { maxBytes: 1.5 }, BACKGROUND_CONTEXT))).toBe(
      "invalid",
    );
    expect(await failureOf(listFilesOf(source, ROOT, { timeoutMs: 1.5 }, BACKGROUND_CONTEXT))).toBe(
      "invalid",
    );
  });

  it("reports a missing root and a file root with the codes the contract names", async () => {
    const source = new FakeSource(ROOT);

    source.setFile("file.txt");

    expect(
      await failureOf(listFilesOf(source, `${ROOT}/missing`, undefined, BACKGROUND_CONTEXT)),
    ).toBe("not_found");
    expect(
      await failureOf(listFilesOf(source, `${ROOT}/file.txt`, undefined, BACKGROUND_CONTEXT)),
    ).toBe("not_directory");
  });

  it("returns aborted before it reads anything", async () => {
    const source = new FakeSource(ROOT);
    const controller = new AbortController();

    source.setFile("a");
    controller.abort();

    expect(
      await failureOf(
        listFilesOf(
          source,
          ROOT,
          undefined,
          withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
        ),
      ),
    ).toBe("aborted");
  });

  it("applies no .gitignore outside a work tree", async () => {
    const source = new FakeSource(ROOT);
    source.setFile(".gitignore", "out/\n");
    source.setFile("out/x.js");

    expect(entriesOf(await listingOf(source))).toEqual(["f .gitignore", "d out", "f out/x.js"]);
  });

  it("applies the work tree's rules, a subtree's negation, and .git/info/exclude", async () => {
    const source = new FakeSource(ROOT);
    source.setFile("keep.txt");
    source.setFile("out/x.js");
    source.setFile("sub/keep.txt");
    source.setFile("sub/drop.log");
    source.setFile("node_modules/m/i.js");
    source.setFile(".gitignore", "out/\n*.log\n");
    source.setFile("sub/.gitignore", "!keep.txt\n");
    source.setFile(".git/HEAD", "ref: refs/heads/main\n");
    source.setFile(".git/info/exclude", "keep.txt\n");

    // `keep.txt` is excluded at the root, `out/` and `*.log` prune, and the
    // subtree's `!keep.txt` re-includes what `.git/info/exclude` dropped.
    expect(entriesOf(await listingOf(source, { exclude: ["node_modules"] }))).toEqual([
      "f .gitignore",
      "d sub",
      "f sub/.gitignore",
      "f sub/keep.txt",
    ]);
  });

  it("applies an ancestor .gitignore to a root inside the work tree", async () => {
    const source = new FakeSource(ROOT);
    source.setFile(".gitignore", "sub/build/out\n");
    source.setFile(".git/HEAD", "ref: refs/heads/main\n");
    source.setFile("sub/build/out/x.js");
    source.setFile("sub/keep.txt");

    // `sub/build/out` is anchored at the work tree's top, one directory above the
    // listing, so the rule only reaches it if the root's path is prefixed back on.
    expect(entriesOf(await listingOf(source, undefined, `${ROOT}/sub`))).toEqual([
      "d build",
      "f keep.txt",
    ]);
  });

  it("lets a deeper rule override an ancestor's only when it names the path", async () => {
    const source = new FakeSource(ROOT);
    source.setFile(".gitignore", "keep.txt\n");
    source.setFile(".git/HEAD", "ref: refs/heads/main\n");
    source.setFile("sub/keep.txt");
    source.setFile("sub/other.txt");
    source.setFile("sub/.gitignore", "*.log\n");

    expect(entriesOf(await listingOf(source, undefined, `${ROOT}/sub`))).toEqual([
      "f .gitignore",
      "f other.txt",
    ]);

    source.setFile("sub/.gitignore", "!keep.txt\n");

    expect(entriesOf(await listingOf(source, undefined, `${ROOT}/sub`))).toEqual([
      "f .gitignore",
      "f keep.txt",
      "f other.txt",
    ]);
  });

  it("lists symbolic links without following them", async () => {
    const source = new FakeSource(ROOT);
    source.setFile("dir/inner.txt");
    source.setSymlink("link", "dir");
    source.setSymlink("dangling", "missing");
    source.setSymlink("dir/loop", "..");

    expect(entriesOf(await listingOf(source))).toEqual([
      "l dangling",
      "d dir",
      "f dir/inner.txt",
      "l dir/loop",
      "l link",
    ]);
  });

  it("lists a root that is itself a symbolic link", async () => {
    const source = new FakeSource(ROOT);
    source.setFile("real/inner.txt");
    source.setSymlink("alias", "real");

    expect(entriesOf(await listingOf(source, undefined, `${ROOT}/alias`))).toEqual(["f inner.txt"]);
  });
});
