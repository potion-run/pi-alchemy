/**
 * `pnpm check:docs`, or `pnpm docs:sync` for write mode.
 *
 * README.md and docs/*.md are the checked corpus: every TypeScript fence there
 * renders a module in `docs/snippets/`, so the docs cannot show code that does
 * not compile. `skills/pi-alchemy/SKILL.md` is a coding agent's prose
 * convention rather than a consumer example, so its fragments stay fragments.
 *
 * Check mode fails on a mismatch, an unaccounted fence, and a JSDoc example,
 * which no compiler sees. Write mode rewrites the mismatches from their modules
 * and still reports everything it cannot fix.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as String from "effect/String";
import * as Fences from "./Fences.ts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const snippetsRoot = join(repositoryRoot, "docs", "snippets");

const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);

  return process.exit(1);
};

const requested = process.argv.slice(2);

const unknown = Arr.filter(requested, (argument) => argument !== "--write");

if (unknown.length > 0) {
  fail(
    `unknown argument ${Arr.join(unknown, " ")}. Fix: run \`pnpm check:docs\` or \`pnpm docs:sync\`.`,
  );
}

const write = requested.includes("--write");

const readSnippet = (path: string): Option.Option<string> => {
  const absolute = resolve(repositoryRoot, path);

  return String.startsWith(`${snippetsRoot}/`)(absolute) && existsSync(absolute)
    ? Option.some(readFileSync(absolute, "utf8"))
    : Option.none();
};

const filesIn = (directory: string, extension: string): ReadonlyArray<string> =>
  Arr.map(
    Arr.filter(
      readdirSync(join(repositoryRoot, directory), { recursive: true, encoding: "utf8" }),
      String.endsWith(extension),
    ),
    (entry) => `${directory}/${entry}`,
  );

const markdownDocuments = (): ReadonlyArray<string> =>
  Arr.sort(Arr.prepend(filesIn("docs", ".md"), "README.md"), Order.String);

const typescriptSources = (): ReadonlyArray<string> =>
  Arr.sort(filesIn("src", ".ts"), Order.String);

type Outcome = {
  readonly failures: ReadonlyArray<string>;
  readonly summary: string;
};

const checkMarkdown = (document: string): Outcome => {
  const absolute = join(repositoryRoot, document);
  const markdown = readFileSync(absolute, "utf8");
  const report = Fences.checkDocument(markdown, readSnippet);

  if (write && report.rewrites.length > 0) {
    writeFileSync(absolute, Fences.applyRewrites(markdown, report.rewrites));
  }

  const stale = Arr.map(
    report.rewrites,
    (rewrite) =>
      `${document}:${rewrite.line}: the fence does not match its module. Fix: run \`pnpm docs:sync\`.`,
  );

  const problems = Arr.map(
    report.problems,
    (problem) => `${document}:${problem.line}: ${problem.message}`,
  );

  const synced = write ? report.rewrites.length : 0;

  return {
    failures: Arr.appendAll(problems, write ? [] : stale),
    summary: `${document}: ${report.checked} checked, ${report.unchecked} no-check${
      synced > 0 ? `, ${synced} synced` : ""
    }`,
  };
};

const checkJsdoc = (source: string): Outcome => {
  const problems = Fences.findJsdocFences(
    source,
    readFileSync(join(repositoryRoot, source), "utf8"),
  );

  return {
    failures: Arr.map(problems, (problem) => `${source}:${problem.line}: ${problem.message}`),
    summary: `${source}: ${
      problems.length === 0 ? "no JSDoc examples" : `${problems.length} JSDoc examples`
    }`,
  };
};

const documents = Arr.map(markdownDocuments(), checkMarkdown);

const sources = Arr.map(typescriptSources(), checkJsdoc);

const outcomes = Arr.appendAll(documents, sources);

Arr.forEach(documents, (outcome) => {
  process.stdout.write(`${outcome.summary}\n`);
});

const flagged = Arr.filter(sources, (outcome) => outcome.failures.length > 0);

process.stdout.write(
  `src: ${
    flagged.length === 0 ? "no JSDoc examples" : `${flagged.length} files with JSDoc examples`
  }\n`,
);

const failures = Arr.flatMap(outcomes, (outcome) => outcome.failures);

if (failures.length > 0) {
  process.stderr.write(`\n${Arr.join(failures, "\n")}\n`);

  process.exit(1);
}

process.stdout.write(
  write ? "\ndocs fences match their modules\n" : "\ndocs fences and their modules agree\n",
);
