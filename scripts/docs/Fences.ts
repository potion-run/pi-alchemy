/**
 * The docs-fence contract.
 *
 * A `typescript` fence in `README.md` or `docs/*.md` either renders a checked
 * module from `docs/snippets/` byte-for-byte — optionally one `// #region` of
 * it, dedented to the marker — or carries `no-check <reason>`. Nothing else is
 * allowed, so a fence cannot drift from the module it teaches, and a new fence
 * cannot be added without deciding which of the two it is.
 *
 * `pnpm docs:sync` rewrites the fences from their modules; `pnpm check:docs`
 * fails on a mismatch, an unaccounted fence, or a JSDoc example that no
 * compiler sees.
 */
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as String from "effect/String";

/** The fence languages the contract covers. `sh`, `json`, and `text` are prose. */
const CheckedLanguages: ReadonlyArray<string> = ["ts", "tsx", "typescript"];

const UncheckedPrefix = "no-check";

const SnippetsPrefix = "docs/snippets/";

const OpeningFence = /^( {0,3})(`{3,}|~{3,})(.*)$/;

const ClosingFence = /^( {0,3})(`{3,}|~{3,})\s*$/;

const JsdocFence = /^\s*\*\s*`{3,}(\S*)/;

/** Markers are for the checker, not for the rendered docs. */
const RegionMarker = /^\s*\/\/ #(?:end)?region\b/;

/** Reads a `docs/snippets/<name>.ts` module, or `none` when it is absent. */
export type SnippetSource = (path: string) => Option.Option<string>;

export type Problem = { readonly line: number; readonly message: string };

export type Rewrite = {
  readonly line: number;
  readonly start: number;
  readonly end: number;
  readonly lines: ReadonlyArray<string>;
};

export type DocumentReport = {
  readonly problems: ReadonlyArray<Problem>;
  readonly rewrites: ReadonlyArray<Rewrite>;
  readonly checked: number;
  readonly unchecked: number;
};

export type Fence = {
  readonly info: string;
  readonly line: number;
  readonly indent: string;
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly body: ReadonlyArray<string>;
};

type OpenFence = {
  readonly marker: string;
  readonly info: string;
  readonly indent: string;
  readonly line: number;
  readonly bodyStart: number;
};

type ClosedFence = {
  readonly info: string;
  readonly line: number;
  readonly indent: string;
  readonly bodyStart: number;
  readonly bodyEnd: number;
};

type Scan = {
  readonly open: Option.Option<OpenFence>;
  readonly fences: ReadonlyArray<ClosedFence>;
};

type FenceResult =
  | { readonly kind: "ignored" }
  | { readonly kind: "checked" }
  | { readonly kind: "unchecked" }
  | { readonly kind: "problem"; readonly line: number; readonly message: string }
  | { readonly kind: "rewrite"; readonly rewrite: Rewrite };

const languageOf = (info: string): string => String.split(info, /\s/)[0];

const metaOf = (info: string): string =>
  Option.match(String.match(/^\S+\s*([\s\S]*)$/)(info), {
    onNone: () => "",
    onSome: (match) => String.trim(match[1] ?? ""),
  });

const deindent = (indent: string) => (line: string) =>
  indent.length > 0 && String.startsWith(indent)(line)
    ? String.slice(indent.length, undefined)(line)
    : line;

const closes = (opening: string, closing: string): boolean =>
  closing.length >= opening.length && closing[0] === opening[0];

/** Trailing whitespace is not a docs property, so it is not compared. */
const normalize = (lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  const trimmed = Arr.map(lines, String.trimEnd);
  const end = Arr.reduce(trimmed, 0, (last, line, index) => (line.length === 0 ? last : index + 1));

  return trimmed.slice(0, end);
};

const sameLines = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length && Arr.every(left, (line, index) => line === right[index]);

const closeFence = (state: Scan, open: OpenFence, index: number): Scan => ({
  open: Option.none(),
  fences: Arr.append(state.fences, {
    info: open.info,
    line: open.line,
    indent: open.indent,
    bodyStart: open.bodyStart,
    bodyEnd: index,
  }),
});

const openFence = (state: Scan, open: RegExpMatchArray, index: number): Scan => ({
  open: Option.some({
    marker: open[2] ?? "",
    info: String.trim(open[3] ?? ""),
    indent: open[1] ?? "",
    line: index + 1,
    bodyStart: index + 1,
  }),
  fences: state.fences,
});

const scanLine = (state: Scan, line: string, index: number): Scan =>
  Option.match(state.open, {
    onNone: () =>
      Option.match(String.match(OpeningFence)(line), {
        onNone: () => state,
        onSome: (open) => openFence(state, open, index),
      }),
    onSome: (open) =>
      Option.match(String.match(ClosingFence)(line), {
        onNone: () => state,
        onSome: (close) =>
          closes(open.marker, close[2] ?? "") ? closeFence(state, open, index) : state,
      }),
  });

/**
 * Splits markdown into its fenced blocks. Bodies are already de-indented by the
 * opening fence's indentation, so a fence inside a list still compares equal to
 * a top-level module line.
 */
export const parseFences = (markdown: string): ReadonlyArray<Fence> => {
  const lines: ReadonlyArray<string> = String.split(markdown, "\n");
  const initial: Scan = { open: Option.none(), fences: [] };
  const scan = Arr.reduce(lines, initial, scanLine);

  return Arr.map(scan.fences, (fence) => ({
    ...fence,
    body: normalize(Arr.map(lines.slice(fence.bodyStart, fence.bodyEnd), deindent(fence.indent))),
  }));
};

/** The lines between `// #region <name>` and `// #endregion <name>`. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the checker and its tests call this directly; there is no chain to pipe it into.
export const regionOf = (source: string, name: string): Option.Option<ReadonlyArray<string>> => {
  const lines = String.split(source, "\n");
  const opening = `// #region ${name}`;
  const closing = `// #endregion ${name}`;
  const start = Arr.findFirstIndex(lines, (line) => String.trim(line) === opening);

  return Option.flatMap(start, (startIndex) =>
    Option.map(
      Arr.findFirstIndex(
        lines,
        (line, index) => index > startIndex && String.trim(line) === closing,
      ),
      (end) => {
        const indent = Option.match(String.match(/^\s*/)(lines[startIndex] ?? ""), {
          onNone: () => "",
          onSome: (match) => match[0],
        });

        return normalize(
          Arr.filter(
            Arr.map(lines.slice(startIndex + 1, end), deindent(indent)),
            (line) => !RegionMarker.test(line),
          ),
        );
      },
    ),
  );
};

const checkFence = (fence: Fence, readSnippet: SnippetSource): FenceResult => {
  const language = languageOf(fence.info);

  if (!CheckedLanguages.includes(language)) {
    return { kind: "ignored" };
  }

  const meta = metaOf(fence.info);

  if (meta.length === 0) {
    return {
      kind: "problem",
      line: fence.line,
      message:
        "the fence names no target. Fix: add `docs/snippets/<name>.ts` (optionally `#region`) after the language, or `no-check <reason>`.",
    };
  }

  if (String.startsWith(UncheckedPrefix)(meta)) {
    const reason = String.trim(String.slice(UncheckedPrefix.length, undefined)(meta));

    return reason.length > 0
      ? { kind: "unchecked" }
      : {
          kind: "problem",
          line: fence.line,
          message:
            "`no-check` has no reason. Fix: write `no-check <why this fence cannot compile>`.",
        };
  }

  const parts = String.split(meta, "#");
  const path = parts[0];
  const region = parts.length > 1 ? parts[1] : undefined;

  if (!String.startsWith(SnippetsPrefix)(path) || !String.endsWith(".ts")(path)) {
    return {
      kind: "problem",
      line: fence.line,
      message: `\`${meta}\` is not a docs module. Fix: point the fence at \`docs/snippets/<name>.ts\`, or mark it \`no-check <reason>\`.`,
    };
  }

  return Option.match(readSnippet(path), {
    onNone: () => ({
      kind: "problem",
      line: fence.line,
      message: `\`${path}\` does not exist. Fix: add the module, or correct the fence's target.`,
    }),
    onSome: (source) => {
      const expected =
        region === undefined
          ? Option.some(normalize(String.split(source, "\n")))
          : regionOf(source, region);

      return Option.match(expected, {
        onNone: () => ({
          kind: "problem",
          line: fence.line,
          message: `\`${path}\` has no \`// #region ${region}\`. Fix: add the region markers, or correct the fence's target.`,
        }),
        onSome: (lines) =>
          sameLines(fence.body, lines)
            ? { kind: "checked" }
            : {
                kind: "rewrite",
                rewrite: { line: fence.line, start: fence.bodyStart, end: fence.bodyEnd, lines },
              },
      });
    },
  });
};

const problemOf = (result: FenceResult): ReadonlyArray<Problem> =>
  result.kind === "problem" ? [{ line: result.line, message: result.message }] : [];

const rewriteOf = (result: FenceResult): ReadonlyArray<Rewrite> =>
  result.kind === "rewrite" ? [result.rewrite] : [];

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the checker and its tests call this directly; there is no chain to pipe it into.
export const checkDocument = (markdown: string, readSnippet: SnippetSource): DocumentReport => {
  const results = Arr.map(parseFences(markdown), (fence) => checkFence(fence, readSnippet));

  return {
    problems: Arr.flatMap(results, problemOf),
    rewrites: Arr.flatMap(results, rewriteOf),
    checked: Arr.filter(results, (result) => result.kind === "checked").length,
    unchecked: Arr.filter(results, (result) => result.kind === "unchecked").length,
  };
};

/** Applies mismatches from the bottom up, so earlier line indices stay valid. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- sync mode applies one document's rewrites; it is never piped.
export const applyRewrites = (markdown: string, rewrites: ReadonlyArray<Rewrite>): string => {
  const lines: ReadonlyArray<string> = String.split(markdown, "\n");

  const synced = Arr.reduce(Arr.reverse(rewrites), lines, (current, rewrite) => [
    ...current.slice(0, rewrite.start),
    ...rewrite.lines,
    ...current.slice(rewrite.end),
  ]);

  return Arr.join(synced, "\n");
};

/**
 * JSDoc examples are compiled by nothing, so this package keeps none: the
 * module a reader can run is the documentation, and a comment points at it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the checker calls this once per source file; it is never piped.
export const findJsdocFences = (path: string, source: string): ReadonlyArray<Problem> =>
  Arr.flatMap(String.split(source, "\n"), (line, index) =>
    Option.match(String.match(JsdocFence)(line), {
      onNone: () => [],
      onSome: (match) =>
        CheckedLanguages.includes(match[1] ?? "")
          ? [
              {
                line: index + 1,
                message: `\`${path}\` carries a ${match[1]} JSDoc example, which no compiler sees. Fix: move it to \`docs/snippets\` and reference the module from the comment.`,
              },
            ]
          : [],
    }),
  );
