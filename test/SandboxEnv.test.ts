// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { ExecutionError, ok, type FileInfo } from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import {
  abortedResult,
  binaryReaderOf,
  bytesOf,
  commandOf,
  concatBytes,
  directoryError,
  dirnameOf,
  dirReaderOf,
  exceedsSpill,
  isExcluded,
  joinPath,
  lineScanOf,
  memoizeLease,
  nameOf,
  normalizePath,
  outputTapOf,
  pathUnder,
  readLines,
  relativeTo,
  resolvePath,
  spillOf,
  textLineReaderOf,
  timeoutSecondsOf,
} from "../src/SandboxEnv.ts";

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A, path: Path.Path) => boolean | Effect.Effect<boolean>,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;

      const result = yield* Arbitrary.checkEffect(arbitrary, (value) => check(value, path), {
        runs: 200,
        seed: name,
      });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }).pipe(Effect.provide(Path.layer)),
  );

const pathSegment = Arbitrary.schema(Schema.Literals(["a", "b", "c", ".", "..", "", "x y", "..."]));

const segments = Arbitrary.array(pathSegment, { maxLength: 6 });

const relativePath = segments.pipe(Arbitrary.map((parts) => Arr.join(parts, "/")));

const rootedPath = relativePath.pipe(Arbitrary.map((path) => `/${path}`));

/** Unconstrained strings, so separators, dot runs, and whitespace all appear. */
const anyPath = Arbitrary.array(Arbitrary.schema(Schema.String), { maxLength: 4 }).pipe(
  Arbitrary.map((parts) =>
    Arr.join(
      Arr.map(parts, (part) => S.slice(0, 3)(part)),
      "/",
    ),
  ),
);

const isDotOrTraversal = (segment: string): boolean => segment === "." || segment === "..";

const isBlankOrDot = (segment: string): boolean => segment === "" || segment === ".";

const nonEmptySegments = (path: string): ReadonlyArray<string> =>
  Arr.filter(S.split("/")(path), (segment) => segment !== "");

/** A rooted path a reader can resolve: absolute, no empty or dot segments, no trailing slash. */
const isCleanRooted = (path: string): boolean =>
  S.startsWith("/")(path) &&
  (path === "/" ||
    (!S.endsWith("/")(path) &&
      !S.includes("//")(path) &&
      !Arr.some(nonEmptySegments(path), isDotOrTraversal)));

/** A relative path a reader can resolve: every `..` is part of the leading run that climbs out. */
const isCleanRelative = (path: string): boolean => {
  const parts = S.split("/")(path);

  if (Arr.some(parts, isBlankOrDot)) return false;

  const plain = Arr.filter(parts, (part) => part !== "..");

  return !Arr.some(Arr.takeRight(parts, plain.length), (part) => part === "..");
};

const nonTraversing = (path: string): number =>
  Arr.filter(nonEmptySegments(path), (segment) => segment !== "." && segment !== "..").length;

const bytesIn = (bytes: Uint8Array): ReadonlyArray<number> => Arr.fromIterable(bytes);

const equalBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && Arr.every(bytesIn(left), (byte, index) => byte === right[index]);

const byteSchema = Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 255 })));

const byteChunk = Arbitrary.array(Arbitrary.schema(byteSchema), { maxLength: 6 }).pipe(
  Arbitrary.map((bytes) => Uint8Array.from(bytes)),
);

const byteChunks = Arbitrary.array(byteChunk, { maxLength: 4 });

const scanBytes = Arbitrary.array(Arbitrary.schema(byteSchema), { maxLength: 8 }).pipe(
  Arbitrary.map((bytes) => Uint8Array.from(bytes)),
);

/** Bytes and a possibly-invalid range together, so one case covers both halves of the law. */
const scanCase = Arbitrary.schema(
  Schema.Struct({ bytes: Schema.Array(byteSchema), startLine: Schema.Int, span: Schema.Int }),
).pipe(
  Arbitrary.map(({ bytes, startLine, span }) => ({
    bytes: Uint8Array.from(bytes),
    range: { startLine, endLine: startLine + span },
  })),
);

/** Multi-byte scalars, NUL, and newlines, so the encoder has real work. */
const text = Arbitrary.array(
  Arbitrary.schema(Schema.Literals(["a", "é", "日", "🙂", "\n", " ", "\u0000"])),
  { maxLength: 6 },
).pipe(Arbitrary.map((parts) => Arr.join(parts, "")));

const nonNegative = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

const spillThresholds = Arbitrary.schema(
  Schema.Struct({ afterBytes: nonNegative, afterLines: nonNegative }),
);

const spillCounts = Arbitrary.schema(
  Schema.Struct({
    bytes: nonNegative,
    lines: nonNegative,
    delta: nonNegative,
    afterBytes: nonNegative,
    afterLines: nonNegative,
  }),
);

const countNewlines = (bytes: Uint8Array): number =>
  Arr.filter(bytesIn(bytes), (byte) => byte === 0x0a).length;

const cleanSegment = Arbitrary.schema(
  Schema.Literals(["a", "b", "note.txt", "x y", "é", "日", "🙂", "a-1", ".hidden", ".env"]),
);

const cleanSegments = Arbitrary.array(cleanSegment, { minLength: 0, maxLength: 5 });

const cleanRelative = cleanSegments.pipe(Arbitrary.map((parts) => Arr.join(parts, "/")));

const cleanRooted = cleanSegments.pipe(Arbitrary.map((parts) => `/${Arr.join(parts, "/")}`));

const linesOfText = (value: string): ReadonlyArray<string> =>
  value === "" ? [] : S.split("\n")(S.endsWith("\n")(value) ? S.slice(0, -1)(value) : value);

const lineLimit = Arbitrary.schema(
  Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 8 }))),
);

const readCase = Arbitrary.all({
  bytes: byteChunk,
  offset: Arbitrary.schema(Schema.Int),
  length: Arbitrary.schema(Schema.Int),
});

const dirEntry = Arbitrary.schema(
  Schema.Struct({
    name: Schema.String,
    path: Schema.String,
    kind: Schema.Literals(["file", "directory", "symlink"]),
    size: Schema.Int,
    mtimeMs: Schema.Int,
  }),
);

const pageSize = Arbitrary.schema(
  Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 5 }))),
);

const dirCase = Arbitrary.all({
  entries: Arbitrary.array(dirEntry, { maxLength: 8 }),
  pageSize,
});

const exclusionCase = Arbitrary.all({
  hidden: Arbitrary.schema(Schema.Boolean),
  names: Arbitrary.array(Arbitrary.schema(Schema.Literals(["a", "b", "node_modules"])), {
    maxLength: 3,
  }),
  segments: cleanSegments,
});

const outputChunk = Arbitrary.schema(
  Schema.Struct({
    fd: Schema.Literals(["stdout", "stderr"]),
    content: Schema.String,
  }),
).pipe(Arbitrary.map(({ fd, content }) => ({ fd, data: bytesOf(content) })));

const outputCase = Arbitrary.all({
  chunks: Arbitrary.array(outputChunk, { maxLength: 6 }),
  spill: spillThresholds,
});

const fileInfoOf = (path: string, bytes: Uint8Array): FileInfo => ({
  name: Option.match(S.lastIndexOf("/")(path), {
    onNone: () => path,
    onSome: (index) => S.slice(index + 1)(path),
  }),
  path,
  kind: "file",
  size: bytes.length,
  mtimeMs: 0,
});

describe("normalizePath", () => {
  property("is idempotent in rooted mode", anyPath, (raw) => {
    const once = normalizePath(raw, "rooted");

    return normalizePath(once, "rooted") === once;
  });

  property("is idempotent in relative mode", anyPath, (raw) => {
    const once = normalizePath(raw, "relative");

    return normalizePath(once, "relative") === once;
  });

  property("answers a path a rooted reader can resolve", anyPath, (raw) =>
    isCleanRooted(normalizePath(raw, "rooted")),
  );

  property("answers a relative path whose `..` segments are a leading run", anyPath, (raw) => {
    const normalized = normalizePath(raw, "relative");

    // An input that names an absolute path keeps its root even in relative mode.
    return S.startsWith("/")(raw)
      ? isCleanRooted(normalized)
      : normalized === "." || isCleanRelative(normalized);
  });

  property(
    "never introduces a directory that was not in the input",
    anyPath,
    (raw) => nonTraversing(normalizePath(raw, "rooted")) <= nonTraversing(raw),
  );

  property("agrees with the POSIX normalizer on rooted paths", rootedPath, (raw, path) => {
    const posix = path.normalize(raw);

    const noTrailingSlash =
      posix.length > 1 && S.endsWith("/")(posix) ? S.slice(0, -1)(posix) : posix;

    return normalizePath(raw, "rooted") === noTrailingSlash;
  });

  it("resolves the empty path to the mode's own root", () => {
    expect(normalizePath("", "rooted")).toBe("/");
    expect(normalizePath("", "relative")).toBe(".");
  });

  it("stops climbing at the root in rooted mode but not in relative mode", () => {
    expect(normalizePath("../../a", "rooted")).toBe("/a");
    expect(normalizePath("../../a", "relative")).toBe("../../a");
  });
});

describe("dirnameOf", () => {
  property("answers `/` or a slash-prefixed prefix of a rooted path", rootedPath, (raw) => {
    const normalized = normalizePath(raw, "rooted");
    const parent = dirnameOf(normalized);

    if (normalized === "/") return parent === "/";

    return parent === "/" || (S.startsWith("/")(parent) && S.startsWith(`${parent}/`)(normalized));
  });

  property(
    "never answers a longer path than it was given",
    anyPath,
    (raw) => raw === "" || dirnameOf(raw).length <= raw.length,
  );

  it("treats a bare relative path's directory as the current directory", () => {
    expect(dirnameOf("note.txt")).toBe(".");
    expect(dirnameOf("a/note.txt")).toBe("a");
    expect(dirnameOf("/note.txt")).toBe("/");
    expect(dirnameOf("/")).toBe("/");
  });
});

describe("joinPath", () => {
  it("joins the parts with one separator and normalizes them", () => {
    expect(joinPath(["/home/user", "notes/", "./a.txt"])).toBe("/home/user/notes/a.txt");
  });

  it("keeps a relative answer relative", () => {
    expect(joinPath(["notes", "a.txt"])).toBe("notes/a.txt");
    expect(joinPath(["..", "a"])).toBe("../a");
    expect(joinPath([])).toBe(".");
  });
});

describe("resolvePath", () => {
  const home = "/home/user";

  it("plants a relative path at the root in rooted mode and keeps it relative otherwise", () => {
    expect(resolvePath("notes/a.txt", { home, cwd: "work", mode: "rooted" })).toBe(
      "/work/notes/a.txt",
    );
    expect(resolvePath("notes/a.txt", { home, cwd: "work", mode: "relative" })).toBe(
      "work/notes/a.txt",
    );
  });

  it("leaves an absolute path at its own root", () => {
    expect(resolvePath("/srv/app", { home, cwd: "/work", mode: "rooted" })).toBe("/srv/app");
    expect(resolvePath("/srv/app", { home, cwd: "/work", mode: "relative" })).toBe("/srv/app");
  });

  it("expands `~` and `~/` against the sandbox home", () => {
    expect(resolvePath("~", { home, cwd: "/work", mode: "rooted" })).toBe(home);
    expect(resolvePath("~", { home, cwd: "/work", mode: "relative" })).toBe(home);
    expect(resolvePath("~/notes", { home, cwd: "/work", mode: "relative" })).toBe(
      "/home/user/notes",
    );
  });

  it("answers the cwd for an empty or dot path in relative mode", () => {
    expect(resolvePath("", { home, cwd: "/work", mode: "relative" })).toBe("/work");
    expect(resolvePath(".", { home, cwd: "/work", mode: "relative" })).toBe("/work");
  });

  it("reads a file URL as a path only when the adapter asks for it", () => {
    const options = { home, cwd: "/work", mode: "relative" } as const;

    expect(resolvePath("file:///home/user/note.txt", { ...options, fileUrls: true })).toBe(
      "/home/user/note.txt",
    );
    expect(resolvePath("file:///home/user/note.txt", options)).toBe(
      "/work/file:/home/user/note.txt",
    );
  });
});

describe("directoryError", () => {
  it("names the operation and the path it refused", () => {
    const result = directoryError("truncate", "/notes.txt");

    if (result.ok) throw new Error("expected a directory to be refused");

    expect(result.error.code).toBe("is_directory");
    expect(result.error.message).toBe("EISDIR: illegal operation on a directory, truncate");
    expect(result.error.path).toBe("/notes.txt");
  });
});

describe("relativeTo", () => {
  property(
    "round-trips a relative path through its root",
    Arbitrary.all({ root: cleanRooted, relative: cleanRelative }),
    ({ root, relative }) => {
      const expected = relative === "" ? "" : normalizePath(relative, "relative");

      return relativeTo(root, pathUnder(root, relative)) === expected;
    },
  );

  property(
    "names a path exactly when it is below the root",
    Arbitrary.all({ root: cleanRooted, path: cleanRooted }),
    ({ root, path }) => {
      const normalizedRoot = normalizePath(root, "rooted");
      const normalizedPath = normalizePath(path, "rooted");
      const relative = relativeTo(normalizedRoot, normalizedPath);

      const contained =
        normalizedPath === normalizedRoot ||
        normalizedRoot === "/" ||
        S.startsWith(`${normalizedRoot}/`)(normalizedPath);

      if (relative === undefined) return !contained;

      return contained && pathUnder(normalizedRoot, relative) === normalizedPath;
    },
  );
});

describe("nameOf", () => {
  property("names the last segment of a rooted path", anyPath, (raw) => {
    const normalized = normalizePath(raw, "rooted");

    const expected = Option.match(S.lastIndexOf("/")(normalized), {
      onNone: () => normalized,
      onSome: (index) => S.slice(index + 1)(normalized),
    });

    return nameOf(raw) === expected;
  });
});

describe("isExcluded", () => {
  property(
    "excludes exactly a path with a hidden or named segment",
    exclusionCase,
    ({ hidden, names, segments: parts }) => {
      const relative = Arr.join(parts, "/");

      const expected =
        (hidden && Arr.some(parts, (part) => S.startsWith(".")(part))) ||
        Arr.some(parts, (part) => Arr.some(names, (name) => name === part));

      return isExcluded(relative, { hidden, names }) === expected;
    },
  );

  it("excludes nothing when the target names no exclusion", () => {
    expect(isExcluded("a/.hidden/node_modules", undefined)).toBe(false);
  });
});

describe("textLineReaderOf", () => {
  property("reads exactly the lines a text contains", text, (value) =>
    Effect.gen(function* () {
      const reader = textLineReaderOf(value, "/notes.txt");

      const lines = yield* Effect.promise(
        // oxlint-disable-next-line effecttsgo/async-function -- the line reader is a Promise-based pi-durable contract; this drains it once inside `Effect.promise`.
        async () => {
          const read: Array<{ readonly text: string; readonly terminated: boolean }> = [];

          for (;;) {
            const next = await reader.readLine(BACKGROUND_CONTEXT);

            if (!next.ok) return undefined;

            if (next.value === undefined) return read;

            read.push(next.value);
          }
        },
      );

      if (lines === undefined) return false;

      const expected = linesOfText(value);

      return (
        lines.length === expected.length &&
        Arr.every(lines, (line, index) => {
          const terminated = index < lines.length - 1 || S.endsWith("\n")(value);

          return line.text === expected[index] && line.terminated === terminated;
        })
      );
    }),
  );

  property(
    "reads no more than the requested line count",
    Arbitrary.all({ text, maxLines: lineLimit }),
    ({ text: value, maxLines }) =>
      Effect.gen(function* () {
        const result = yield* Effect.promise(() =>
          readLines(
            () => Promise.resolve(ok(textLineReaderOf(value, "/notes.txt"))),
            maxLines,
            BACKGROUND_CONTEXT,
          ),
        );

        const expected = linesOfText(value).slice(0, maxLines);

        return (
          result.ok &&
          result.value.length === expected.length &&
          Arr.every(result.value, (line, index) => line === expected[index])
        );
      }),
  );
});

describe("binaryReaderOf", () => {
  property(
    "reads exactly the valid slice it was asked for",
    readCase,
    ({ bytes, offset, length }) =>
      Effect.gen(function* () {
        const reader = binaryReaderOf(bytes, fileInfoOf("/note.bin", bytes));
        const result = yield* Effect.promise(() => reader.read(offset, length, BACKGROUND_CONTEXT));

        const valid =
          Number.isSafeInteger(offset) &&
          offset >= 0 &&
          Number.isSafeInteger(length) &&
          length >= 0;

        if (!valid) return !result.ok && result.error.code === "invalid";

        return result.ok && equalBytes(result.value, bytes.slice(offset, offset + length));
      }),
  );
});

describe("dirReaderOf", () => {
  property("pages every entry once, in order", dirCase, ({ entries, pageSize: size }) =>
    Effect.gen(function* () {
      const reader = dirReaderOf(entries, "/dir", (entry) => Promise.resolve(ok(entry)));
      const collected: FileInfo[] = [];
      let done = false;
      let pages = 0;

      while (!done && pages <= entries.length) {
        const page = yield* Effect.promise(() => reader.next(size, BACKGROUND_CONTEXT));

        if (!page.ok) return false;

        if (page.value.entries.length > size) return false;

        collected.push(...page.value.entries);
        done = page.value.done;
        pages += 1;
      }

      return (
        done &&
        collected.length === entries.length &&
        Arr.every(collected, (entry, index) => entry.path === entries[index]?.path)
      );
    }),
  );
});

describe("outputTapOf", () => {
  property(
    "keeps the raw bytes and line count whatever the chunking",
    outputCase,
    ({ chunks, spill }) => {
      const tap = outputTapOf(BACKGROUND_CONTEXT, { spill });

      for (const chunk of chunks) tap.push(chunk);

      const finished = tap.finish();
      const raw = concatBytes(Arr.map(chunks, (chunk) => chunk.data));

      const expectedLines =
        countNewlines(raw) + (raw.length > 0 && raw[raw.length - 1] !== 0x0a ? 1 : 0);

      return (
        finished.bytes === raw.length &&
        finished.lines === expectedLines &&
        equalBytes(finished.raw, raw) &&
        finished.spilled === exceedsSpill(finished.bytes, finished.lines, spill) &&
        !finished.callback.failed
      );
    },
  );
});

const openKey = Arbitrary.schema(Schema.Literals(["a", "b", "c"]));

const openKeys = Arbitrary.array(openKey, { minLength: 1, maxLength: 5 });

const abortCase = Arbitrary.all({
  aborted: Arbitrary.schema(Schema.Boolean),
  path: Arbitrary.schema(Schema.String),
});

const spillCase = Arbitrary.all({
  enabled: Arbitrary.schema(Schema.Boolean),
  data: byteChunk,
  bytes: Arbitrary.schema(nonNegative),
  lines: Arbitrary.schema(nonNegative),
  afterBytes: Arbitrary.schema(nonNegative),
  afterLines: Arbitrary.schema(nonNegative),
});

describe("memoizeLease", () => {
  property("opens each distinct key once and refreshes on every use", openKeys, (keys) =>
    Effect.gen(function* () {
      let opens = 0;
      let refreshes = 0;

      const memo = memoizeLease(
        (key: string) => {
          opens += 1;

          return Promise.resolve(`${key}:${String(opens)}`);
        },
        (value: string) => {
          refreshes += 1;

          return Promise.resolve(value);
        },
        () => false,
      );

      const first = yield* Effect.forEach(
        keys,
        (key) => Effect.promise(() => memo(key, BACKGROUND_CONTEXT)),
        { concurrency: 1 },
      );

      const second = yield* Effect.forEach(
        keys,
        (key) => Effect.promise(() => memo(key, BACKGROUND_CONTEXT)),
        { concurrency: 1 },
      );

      const byKey = new Map<string, string>();

      for (const [index, key] of keys.entries()) byKey.set(key, first[index] ?? "");

      return (
        opens === new Set(keys).size &&
        refreshes === keys.length * 2 &&
        Arr.every(second, (value, index) => value === byKey.get(keys[index] ?? ""))
      );
    }),
  );

  property("forgets a failed open so the next call retries", openKey, (key) =>
    Effect.gen(function* () {
      let opens = 0;

      const memo = memoizeLease(
        (requested: string) => {
          opens += 1;

          return opens === 1
            ? Promise.reject(new Error("the first open failed"))
            : Promise.resolve(requested);
        },
        (value: string) => Promise.resolve(value),
        () => false,
      );

      const failed = yield* Effect.promise(() =>
        memo(key, BACKGROUND_CONTEXT).then(
          () => false,
          () => true,
        ),
      );

      const retried = yield* Effect.promise(() => memo(key, BACKGROUND_CONTEXT));

      return failed && retried === key && opens === 2;
    }),
  );

  property("opens again after a refresh the platform calls stale", openKey, (key) =>
    Effect.gen(function* () {
      let opens = 0;
      let refreshes = 0;

      const memo = memoizeLease(
        (requested: string) => {
          opens += 1;

          return Promise.resolve(`${requested}:${String(opens)}`);
        },
        (value: string) => {
          refreshes += 1;

          return refreshes === 1 ? Promise.reject(new Error("stale")) : Promise.resolve(value);
        },
        (cause) => Predicate.isError(cause) && cause.message === "stale",
      );

      const first = yield* Effect.promise(() => memo(key, BACKGROUND_CONTEXT));
      const second = yield* Effect.promise(() => memo(key, BACKGROUND_CONTEXT));

      return opens === 2 && refreshes === 2 && first === `${key}:2` && second === first;
    }),
  );

  property("forget drops the memo so the next call opens again", openKey, (key) =>
    Effect.gen(function* () {
      let opens = 0;

      const memo = memoizeLease(
        (requested: string) => {
          opens += 1;

          return Promise.resolve(`${requested}:${String(opens)}`);
        },
        (value: string) => Promise.resolve(value),
        () => false,
      );

      const first = yield* Effect.promise(() => memo(key, BACKGROUND_CONTEXT));

      memo.forget(key);

      const second = yield* Effect.promise(() => memo(key, BACKGROUND_CONTEXT));

      return opens === 2 && first !== second;
    }),
  );
});

describe("spillOf", () => {
  property(
    "writes the complete output exactly when the counts cross a threshold",
    spillCase,
    ({ enabled, data, bytes, lines, afterBytes, afterLines }) =>
      Effect.gen(function* () {
        const spill = { afterBytes, afterLines };
        let created = 0;
        const writes: Array<{ readonly path: string; readonly content: string | Uint8Array }> = [];

        const result = yield* Effect.promise(() =>
          spillOf({
            files: {
              create: () => {
                created += 1;

                return Promise.resolve(ok(`/spill-${String(created)}`));
              },
              write: (path, content) => {
                writes.push({ path, content });

                return Promise.resolve(ok(undefined));
              },
            },
            output: data,
            bytes,
            lines,
            spill: enabled ? spill : undefined,
            context: BACKGROUND_CONTEXT,
          }),
        );

        const expected = enabled && exceedsSpill(bytes, lines, spill);

        if (!expected) {
          return result.ok && Option.isNone(result.value) && created === 0 && writes.length === 0;
        }

        const written = writes[0];

        return (
          result.ok &&
          Option.isSome(result.value) &&
          result.value.value === "/spill-1" &&
          created === 1 &&
          writes.length === 1 &&
          written !== undefined &&
          written.path === "/spill-1" &&
          equalBytes(bytesOf(written.content), data)
        );
      }),
  );
});

describe("abortedResult", () => {
  property("answers a failure exactly for an aborted context", abortCase, ({ aborted, path }) => {
    const controller = new AbortController();

    if (aborted) controller.abort();

    const result = abortedResult(withAbortSignal(controller.signal, BACKGROUND_CONTEXT), path);

    if (!aborted) return result === undefined;

    return (
      result !== undefined &&
      !result.ok &&
      result.error.code === "aborted" &&
      result.error.path === path
    );
  });
});

describe("concatBytes", () => {
  property(
    "lengths add up",
    byteChunks,
    (chunks) =>
      concatBytes(chunks).length === Arr.reduce(chunks, 0, (total, chunk) => total + chunk.length),
  );

  property("is associative", byteChunks, (chunks) => {
    const [left, right] = Arr.splitAt(chunks, Math.floor(chunks.length / 2));

    return equalBytes(
      concatBytes([concatBytes(left), concatBytes(right)]),
      concatBytes([...left, ...right]),
    );
  });

  property("keeps empty chunks as an identity", byteChunks, (chunks) =>
    equalBytes(concatBytes([new Uint8Array(0), ...chunks, new Uint8Array(0)]), concatBytes(chunks)),
  );

  property("keeps every byte in order", byteChunks, (chunks) =>
    equalBytes(concatBytes(chunks), Uint8Array.from(Arr.flatMap(chunks, bytesIn))),
  );

  it("answers an empty array for no chunks", () => {
    expect(concatBytes([]).length).toBe(0);
  });
});

describe("bytesOf", () => {
  property("passes bytes through unchanged", byteChunk, (bytes) => bytesOf(bytes) === bytes);

  property(
    "round-trips text through UTF-8",
    text,
    (value) => new TextDecoder().decode(bytesOf(value)) === value,
  );
});

describe("exceedsSpill", () => {
  property(
    "never spills at or below both thresholds",
    spillThresholds,
    (spill) => !exceedsSpill(spill.afterBytes, spill.afterLines, spill),
  );

  property("stays spilled as more bytes arrive", spillCounts, (counts) => {
    const spill = { afterBytes: counts.afterBytes, afterLines: counts.afterLines };

    return (
      !exceedsSpill(counts.bytes, counts.lines, spill) ||
      exceedsSpill(counts.bytes + counts.delta + 1, counts.lines, spill)
    );
  });

  property("stays spilled as more lines arrive", spillCounts, (counts) => {
    const spill = { afterBytes: counts.afterBytes, afterLines: counts.afterLines };

    return (
      !exceedsSpill(counts.bytes, counts.lines, spill) ||
      exceedsSpill(counts.bytes, counts.lines + counts.delta + 1, spill)
    );
  });
});

describe("commandOf", () => {
  property("returns a shell line unchanged", Arbitrary.schema(Schema.String), (command) => {
    const result = commandOf(command);

    return result.ok && result.value === command;
  });

  property(
    "returns an argument vector unchanged",
    Arbitrary.array(Arbitrary.schema(Schema.String), { minLength: 1, maxLength: 4 }),
    (command) => {
      const result = commandOf(command);

      return (
        result.ok &&
        !Predicate.isString(result.value) &&
        result.value.length === command.length &&
        Arr.every(result.value, (argument, index) => argument === command[index])
      );
    },
  );

  it("refuses a vector with no program", () => {
    const result = commandOf([]);

    expect(result.ok).toBe(false);

    if (result.ok) throw new Error("expected an empty vector to be refused");

    expect(result.error).toBeInstanceOf(ExecutionError);
    expect(result.error.code).toBe("spawn_error");
  });
});

describe("timeoutSecondsOf", () => {
  property(
    "accepts exactly the positive finite spans",
    Arbitrary.schema(Schema.Finite),
    (seconds) => {
      const result = timeoutSecondsOf(seconds);
      const acceptable = seconds > 0;

      return acceptable
        ? result.ok && result.value === seconds
        : !result.ok && result.error.code === "timeout";
    },
  );

  it("passes an absent timeout through", () => {
    const result = timeoutSecondsOf(undefined);

    expect(result.ok && result.value).toBe(undefined);
  });

  it("refuses the non-finite sentinels", () => {
    for (const seconds of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const result = timeoutSecondsOf(seconds);

      expect(result.ok).toBe(false);

      if (result.ok) throw new Error("expected a non-finite timeout to be refused");

      expect(result.error.code).toBe("timeout");
    }
  });
});

describe("lineScanOf", () => {
  property("counts the whole file's newlines for any range", byteChunk, (bytes) => {
    const result = lineScanOf(bytes, { startLine: 0 }, "/notes.txt");

    return result.ok && result.value.newlines === countNewlines(bytes);
  });

  property("bounds every edge of the range it reports", scanBytes, (bytes) => {
    const result = lineScanOf(bytes, { startLine: 1, endLine: 3 }, "/notes.txt");

    if (!result.ok) return false;

    const { start, firstLineEnd, lastLineStart, end } = result.value;

    // A single selected line puts `lastLineStart` after `firstLineEnd`, so each
    // edge is checked against the selection rather than against the other.
    return (
      start >= 0 &&
      firstLineEnd >= start &&
      firstLineEnd <= end &&
      lastLineStart >= start &&
      lastLineStart <= end &&
      end <= bytes.length
    );
  });

  property(
    "accepts exactly the ranges the scanner can locate",
    scanCase,
    ({ bytes, range }) =>
      lineScanOf(bytes, range, "/notes.txt").ok ===
      (range.startLine >= 0 && range.endLine > range.startLine),
  );

  property("names the path a refused range belongs to", scanBytes, (bytes) => {
    const result = lineScanOf(bytes, { startLine: -1 }, "/notes.txt");

    return !result.ok && result.error.code === "invalid" && result.error.path === "/notes.txt";
  });
});
