/**
 * Package build for `@potion.run/pi-alchemy`.
 *
 * `exports` resolves to the compiled `lib/` output for Node and TypeScript,
 * while the `bun` and `worker` conditions keep loading source — the same
 * source-first contract alchemy's own packages publish. `npm publish` does
 * not apply `publishConfig.exports`, so the map must live in `exports`.
 *
 * Steps:
 *
 * 1. Clear `lib/`, so a module deleted from `src/` cannot survive in the
 *    published output and ship through the `./*` export.
 * 2. `tsrs -p tsconfig.build.json` emits `lib/*.js` and `lib/*.d.ts`, with
 *    `rewriteRelativeImportExtensions` turning `./Foo.ts` into `./Foo.js`.
 * 3. Copy `NOTICE` next to the output.
 * 4. Verify `exports` names only files the build produced — every literal
 *    target, and every `src/*.ts` module behind the `./*` wildcard — so a
 *    missing entry point fails here instead of in a consumer's install.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as String from "effect/String";

const Conditions = Schema.Record(Schema.String, Schema.String);

const ExportTarget = Schema.Union([Schema.String, Conditions]);

const ExportMap = Schema.Record(Schema.String, ExportTarget);

const BuildManifest = Schema.Struct({
  exports: ExportMap,
});

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const fail: (message: string) => never = (message) => {
  process.stderr.write(`${message}\n`);

  return process.exit(1);
};

const runCommand = (command: string, args: ReadonlyArray<string>): void => {
  process.stdout.write(`> ${command} ${Arr.join(args, " ")}\n`);
  execFileSync(command, [...args], { cwd: repositoryRoot, stdio: "inherit" });
};

const readManifest = () =>
  Schema.decodeSync(Schema.fromJsonString(BuildManifest))(
    readFileSync(join(repositoryRoot, "package.json"), "utf8"),
  );

const manifest = readManifest();

const publishedExports = manifest.exports;

const targets = Arr.flatMap(Record.values(publishedExports), (target) =>
  Schema.is(Schema.String)(target) ? [target] : Record.values(target),
);

const literalEntries = Arr.filter(
  targets,
  (target) => String.startsWith("./lib/")(target) && !String.includes("*")(target),
);

// Every `src/*.ts` module is addressable through the `./*` export, whose
// conditions point at `lib/*.js` and `lib/*.d.ts`. Expanding the wildcard from
// the source modules catches a public subpath the compiler did not emit; the
// wildcard target itself names no concrete file to check.
const sourceModules = Arr.map(
  Arr.filter(
    Arr.sort(readdirSync(join(repositoryRoot, "src")), Order.String),
    (file) =>
      String.endsWith(".ts")(file) && !String.endsWith(".d.ts")(file) && file !== "index.ts",
  ),
  (file) => basename(file, ".ts"),
);

const wildcardEntries = Arr.flatMap(sourceModules, (module) => [
  `./lib/${module}.js`,
  `./lib/${module}.d.ts`,
]);

const builtEntries = Arr.dedupe([...literalEntries, ...wildcardEntries]);

const compiler = join(
  repositoryRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "tsrs.cmd" : "tsrs",
);

// `pnpm pack` ships `lib/` as-is, and `tsrs` never prunes: without this, a
// module deleted from `src/` keeps resolving through the `./*` export.
rmSync(join(repositoryRoot, "lib"), { recursive: true, force: true });

runCommand(compiler, ["-p", "tsconfig.build.json"]);

mkdirSync(join(repositoryRoot, "lib"), { recursive: true });

copyFileSync(join(repositoryRoot, "NOTICE"), join(repositoryRoot, "lib", "NOTICE"));

const missing = Arr.filter(builtEntries, (entry) => !existsSync(join(repositoryRoot, entry)));

if (missing.length > 0) {
  fail(
    `exports points at files the build did not produce: ${Arr.join(missing, ", ")}. Fix: check tsconfig.build.json's rootDir/outDir, or the export map.`,
  );
}

const entryPoint = join(repositoryRoot, "lib", "index.d.ts");

if (!existsSync(entryPoint)) {
  fail(
    `the build produced no lib/index.d.ts. Fix: check tsconfig.build.json includes src/index.ts and rewrites relative import extensions.`,
  );
}

process.stdout.write(
  `verified ${builtEntries.length} built export targets (including ${wildcardEntries.length} wildcard subpath files) and lib/index.d.ts\n`,
);
