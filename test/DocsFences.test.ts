import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as String from "effect/String";
import * as Fences from "../scripts/docs/Fences.ts";

const sourceOf =
  (files: ReadonlyArray<readonly [string, string]>): Fences.SnippetSource =>
  (path) =>
    Option.map(
      Arr.findFirst(files, ([name]) => name === path),
      ([, content]) => content,
    );

const documentOf = (...fences: ReadonlyArray<ReadonlyArray<string>>): string =>
  Arr.join(["# Docs", "", ...Arr.flatMap(fences, (lines) => [...lines, ""])], "\n");

const fenceOf = (info: string, body: ReadonlyArray<string>): ReadonlyArray<string> => [
  `\`\`\`${info}`,
  ...body,
  "```",
];

const module = `import { Effect } from "effect";

export const answer = Effect.succeed(42);
`;

const snippet = String.split(module, "\n");

describe("checkDocument", () => {
  it("accepts a fence that renders its module", () => {
    const report = Fences.checkDocument(
      documentOf(fenceOf("typescript docs/snippets/answer.ts", snippet)),
      sourceOf([["docs/snippets/answer.ts", module]]),
    );

    expect(report.problems).toEqual([]);
    expect(report.rewrites).toEqual([]);
    expect(report.checked).toBe(1);
  });

  it("reports a fence that drifted from its module", () => {
    const report = Fences.checkDocument(
      documentOf(fenceOf("typescript docs/snippets/answer.ts", ["export const answer = 41;"])),
      sourceOf([["docs/snippets/answer.ts", module]]),
    );

    expect(report.problems).toEqual([]);
    expect(report.rewrites).toEqual([
      {
        line: 3,
        start: 3,
        end: 4,
        lines: [
          'import { Effect } from "effect";',
          "",
          "export const answer = Effect.succeed(42);",
        ],
      },
    ]);
  });

  it("renders one region, dedented to its marker", () => {
    const source = Arr.join(
      [
        "export const answer = Effect.gen(function* () {",
        "  // #region ask",
        "  const value = yield* Effect.succeed(42);",
        "",
        "  return value;",
        "  // #endregion ask",
        "});",
      ],
      "\n",
    );

    const report = Fences.checkDocument(
      documentOf(
        fenceOf("typescript docs/snippets/answer.ts#ask", [
          "const value = yield* Effect.succeed(42);",
          "",
          "return value;",
        ]),
      ),
      sourceOf([["docs/snippets/answer.ts", source]]),
    );

    expect(report.problems).toEqual([]);
    expect(report.checked).toBe(1);
  });

  it("drops nested region markers from a rendered region", () => {
    const source = Arr.join(
      [
        "// #region outer",
        "const one = 1;",
        "// #region inner",
        "const two = 2;",
        "// #endregion inner",
        "// #endregion outer",
      ],
      "\n",
    );

    const report = Fences.checkDocument(
      documentOf(fenceOf("ts docs/snippets/nested.ts#outer", ["const one = 1;", "const two = 2;"])),
      sourceOf([["docs/snippets/nested.ts", source]]),
    );

    expect(report.problems).toEqual([]);
    expect(report.checked).toBe(1);
  });

  it("rejects a fence with no target", () => {
    const report = Fences.checkDocument(
      documentOf(fenceOf("typescript", ["const answer = 42;"])),
      sourceOf([]),
    );

    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]?.message).toContain("names no target");
  });

  it("rejects no-check without a reason", () => {
    const report = Fences.checkDocument(
      documentOf(fenceOf("typescript no-check", ["const answer = 42;"])),
      sourceOf([]),
    );

    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]?.message).toContain("`no-check` has no reason");
  });

  it("accepts no-check with a reason", () => {
    const report = Fences.checkDocument(
      documentOf(
        fenceOf("tsx no-check needs React, which this package does not install", ["<p />"]),
      ),
      sourceOf([]),
    );

    expect(report.problems).toEqual([]);
    expect(report.unchecked).toBe(1);
  });

  it("rejects a target outside docs/snippets", () => {
    const report = Fences.checkDocument(
      documentOf(fenceOf("typescript src/Agent.ts", ["export const answer = 42;"])),
      sourceOf([]),
    );

    expect(report.problems[0]?.message).toContain("is not a docs module");
  });

  it("rejects a missing module and a missing region", () => {
    const missingModule = Fences.checkDocument(
      documentOf(fenceOf("ts docs/snippets/absent.ts", ["const answer = 42;"])),
      sourceOf([]),
    );

    const missingRegion = Fences.checkDocument(
      documentOf(fenceOf("ts docs/snippets/answer.ts#absent", ["const answer = 42;"])),
      sourceOf([["docs/snippets/answer.ts", module]]),
    );

    expect(missingModule.problems[0]?.message).toContain("does not exist");
    expect(missingRegion.problems[0]?.message).toContain("has no `// #region absent`");
  });

  it("leaves shell and JSON fences alone", () => {
    const report = Fences.checkDocument(
      documentOf(fenceOf("sh", ["pnpm test"]), fenceOf("json", ["{}"])),
      sourceOf([]),
    );

    expect(report.problems).toEqual([]);
    expect(report.rewrites).toEqual([]);
  });
});

describe("applyRewrites", () => {
  it("rewrites only the stale fences, top to bottom", () => {
    const files = sourceOf([
      ["docs/snippets/one.ts", "export const one = 1;"],
      ["docs/snippets/two.ts", "export const two = 2;"],
    ]);

    const markdown = documentOf(
      fenceOf("ts docs/snippets/one.ts", ["export const one = 0;"]),
      fenceOf("ts docs/snippets/two.ts", ["export const two = 0;"]),
    );

    const report = Fences.checkDocument(markdown, files);
    const rewrote = Fences.applyRewrites(markdown, report.rewrites);
    const synced = Fences.checkDocument(rewrote, files);

    expect(synced.problems).toEqual([]);
    expect(synced.rewrites).toEqual([]);
    expect(synced.checked).toBe(2);
    expect(rewrote).toContain("export const two = 2;");
  });
});

describe("findJsdocFences", () => {
  it("flags a JSDoc example in a gated language", () => {
    const source = Arr.join(
      [
        "/**",
        " * ```typescript",
        " * const answer = 42;",
        " * ```",
        " */",
        "export const answer = 42;",
      ],
      "\n",
    );

    expect(Fences.findJsdocFences("src/Answer.ts", source)).toHaveLength(1);
  });

  it("ignores prose fences in a comment", () => {
    const source = Arr.join(
      ["/**", " * ```sh", " * pnpm test", " * ```", " */", "export const answer = 42;"],
      "\n",
    );

    expect(Fences.findJsdocFences("src/Answer.ts", source)).toEqual([]);
  });
});
