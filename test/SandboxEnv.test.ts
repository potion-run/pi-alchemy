// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { ExecutionError } from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import {
  bytesOf,
  commandOf,
  concatBytes,
  directoryError,
  dirnameOf,
  exceedsSpill,
  joinPath,
  lineScanOf,
  normalizePath,
  resolvePath,
  timeoutSecondsOf,
} from "../src/SandboxEnv.ts";

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A, path: Path.Path) => boolean,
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
