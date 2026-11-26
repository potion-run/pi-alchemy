/**
 * `pnpm check:upstream`, or `pnpm check:upstream --record` for write mode.
 *
 * Every module adapted from alchemy or `@alchemy.run/domain` is linked in
 * `scripts/upstream/links.json` to the upstream file it tracks, and the link
 * records that file's raw-bytes SHA-256 at the pinned ref. Check mode fails
 * when a pin moves or a fingerprint changes, so an upstream edit forces the
 * adaptation to be reviewed instead of drifting silently.
 *
 * Write mode rewrites the refs and fingerprints from the resolved sources. A
 * source it cannot resolve keeps its recorded hash; `--record` never invents
 * one.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import * as String from "effect/String";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const manifestPath = join(repositoryRoot, "scripts", "upstream", "links.json");

const mirrorRoot = join(repositoryRoot, ".agent_sources", "github.com", "alchemy-run", "alchemy");

const mirrorMetadataPath = join(mirrorRoot, ".agent-source.json");

const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);

  return process.exit(1);
};

const Source = Schema.Struct({
  package: Schema.String,
  path: Schema.String,
  sha256: Schema.String,
});

type Source = typeof Source.Type;

const Link = Schema.Struct({
  module: Schema.String,
  adaptation: Schema.String,
  review: Schema.String,
  sources: Schema.Array(Source),
});

type Link = typeof Link.Type;

const Manifest = Schema.Struct({
  refs: Schema.Record(Schema.String, Schema.String),
  links: Schema.Array(Link),
});

type Manifest = typeof Manifest.Type;

const PackageManifest = Schema.Struct({
  devDependencies: Schema.Record(Schema.String, Schema.String),
});

const MirrorMetadata = Schema.Struct({ ref: Schema.String });

const requested = process.argv.slice(2);

const unknown = Arr.filter(requested, (argument) => argument !== "--record");

if (unknown.length > 0) {
  fail(
    `unknown argument ${Arr.join(unknown, " ")}. Fix: run \`pnpm check:upstream\` or \`pnpm check:upstream --record\`.`,
  );
}

const record = Arr.contains(requested, "--record");

const manifest = Schema.decodeSync(Schema.fromJsonString(Manifest))(
  readFileSync(manifestPath, "utf8"),
);

const packageManifest = Schema.decodeSync(Schema.fromJsonString(PackageManifest))(
  readFileSync(join(repositoryRoot, "package.json"), "utf8"),
);

const alchemyPin = Option.getOrElse(
  Option.fromNullishOr(packageManifest.devDependencies["alchemy"]),
  () =>
    fail(
      "package.json has no `devDependencies.alchemy` to pin the upstream links against. Fix: restore `alchemy` in `devDependencies` and re-run `pnpm check:upstream`.",
    ),
);

const mirror = existsSync(mirrorMetadataPath)
  ? Option.some(
      Schema.decodeSync(Schema.fromJsonString(MirrorMetadata))(
        readFileSync(mirrorMetadataPath, "utf8"),
      ),
    )
  : Option.none();

const domainRef = Option.map(mirror, (metadata) => metadata.ref);

// The mirror is the whole alchemy repository, so a package's own files sit one
// level down from where the package publishes them.
const mirrorDirectoryOf = (packageName: string): Option.Option<string> => {
  switch (packageName) {
    case "alchemy":
      return Option.some("alchemy");
    case "@alchemy.run/cloudflare":
      return Option.some("cloudflare");
    case "@alchemy.run/domain":
      return Option.some("domain");
    default:
      return Option.none();
  }
};

type Resolution =
  | { readonly kind: "resolved"; readonly file: string; readonly via: string }
  | { readonly kind: "skipped"; readonly reason: string };

const mirrorCandidates = (source: Source): ReadonlyArray<string> =>
  Option.match(mirrorDirectoryOf(source.package), {
    onNone: () => [join(mirrorRoot, source.path)],
    onSome: (directory) => [
      join(mirrorRoot, source.path),
      join(mirrorRoot, "packages", directory, source.path),
    ],
  });

const resolveSource = (source: Source): Resolution => {
  const installed = join(repositoryRoot, "node_modules", source.package, source.path);

  if (existsSync(installed)) {
    return { kind: "resolved", file: installed, via: "node_modules" };
  }

  return Option.match(
    Arr.findFirst(mirrorCandidates(source), (candidate) => existsSync(candidate)),
    {
      onNone: () => ({
        kind: "skipped",
        reason: `${source.package} ${source.path} is in neither node_modules nor the source mirror. Fix: install ${source.package}, or run \`pnpm vendor:agent-sources\` and re-run \`pnpm check:upstream\`.`,
      }),
      onSome: (file) => ({ kind: "resolved", file, via: "source mirror" }),
    },
  );
};

const sha256Of = (file: string): string =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

type SourceReport =
  | {
      readonly kind: "resolved";
      readonly link: Link;
      readonly source: Source;
      readonly via: string;
      readonly actual: string;
    }
  | {
      readonly kind: "skipped";
      readonly link: Link;
      readonly source: Source;
      readonly reason: string;
    };

type LinkReport = { readonly link: Link; readonly sources: ReadonlyArray<SourceReport> };

const linkReports: ReadonlyArray<LinkReport> = Arr.map(manifest.links, (link): LinkReport => ({
  link,
  sources: Arr.map(link.sources, (source): SourceReport => {
    const resolution = resolveSource(source);

    return resolution.kind === "resolved"
      ? { kind: "resolved", link, source, via: resolution.via, actual: sha256Of(resolution.file) }
      : { kind: "skipped", link, source, reason: resolution.reason };
  }),
}));

const reports = Arr.flatMap(linkReports, (report) => report.sources);

/** The marker every adapted module carries at the top, so the link is discoverable from the source. */
const upstreamMarker = "// upstream:";

const moduleFailures: ReadonlyArray<string> = Arr.getSomes(
  Arr.map(manifest.links, (link) => {
    const file = join(repositoryRoot, link.module);

    if (!existsSync(file)) {
      return Option.some(
        `${link.module} is linked in scripts/upstream/links.json but does not exist. Fix: correct the link's \`module\`, or delete the link.`,
      );
    }

    return String.includes(upstreamMarker)(readFileSync(file, "utf8"))
      ? Option.none()
      : Option.some(
          `${link.module} is linked in scripts/upstream/links.json but carries no \`${upstreamMarker}\` line. Fix: add a \`${upstreamMarker} <package> <path> — see docs/upstream.md\` line at the top of the module.`,
        );
  }),
);

const isSkipped = (report: SourceReport): boolean => report.kind === "skipped";

const matchesRecorded = (report: SourceReport): boolean =>
  report.kind === "resolved" && report.actual === report.source.sha256;

const statusOf = (report: SourceReport): "ok" | "drift" | "skipped" => {
  if (isSkipped(report)) return "skipped";

  return matchesRecorded(report) ? "ok" : "drift";
};

const detailOf = (report: SourceReport): string => {
  if (report.kind === "skipped") return `: ${report.reason}`;

  return matchesRecorded(report)
    ? ` (${report.via})`
    : ` (${report.via}; recorded ${report.source.sha256}, found ${report.actual})`;
};

const driftMessage = (report: SourceReport): string =>
  `${report.link.module} tracks ${report.source.package} ${report.source.path}, and the fingerprint in scripts/upstream/links.json changed. The upstream changed; re-review \`${report.link.module}\` against \`${report.source.path}\`, then \`pnpm check:upstream --record\`.`;

const refDrift = (
  name: string,
  recorded: Option.Option<string>,
  expected: string,
  authority: string,
): Option.Option<string> => {
  const current = Option.getOrElse(recorded, () => "nothing");

  return Option.isSome(recorded) && recorded.value === expected
    ? Option.none()
    : Option.some(
        `refs.${name} records ${current} but ${authority} is ${expected}. The pin moved; re-review the linked modules, then \`pnpm check:upstream --record\`.`,
      );
};

const refFailures = Arr.getSomes([
  refDrift(
    "alchemy",
    Option.fromNullishOr(manifest.refs["alchemy"]),
    alchemyPin,
    "package.json's devDependencies.alchemy",
  ),
  Option.flatMap(domainRef, (ref) =>
    refDrift(
      "@alchemy.run/domain",
      Option.fromNullishOr(manifest.refs["@alchemy.run/domain"]),
      ref,
      "the vendored mirror's ref",
    ),
  ),
]);

const printReport = (report: SourceReport, prefix: string): void => {
  process.stdout.write(
    `${prefix} ${report.link.module} <- ${report.source.package} ${report.source.path}${detailOf(report)}\n`,
  );
};

const printSkippedNotice = (): void => {
  const skipped = Arr.filter(reports, isSkipped);

  if (skipped.length > 0) {
    process.stdout.write(
      `\n${skipped.length} of ${reports.length} sources skipped, so their links are unverified. Fix: run \`pnpm vendor:agent-sources\` (or install the package) and re-run \`pnpm check:upstream\`.\n`,
    );
  }
};

const write = (): void => {
  if (moduleFailures.length > 0) {
    process.stderr.write(`${Arr.join(moduleFailures, "\n")}\n`);

    process.exit(1);
  }

  const refs: Manifest["refs"] = Option.match(domainRef, {
    onNone: () => ({ ...manifest.refs, alchemy: alchemyPin }),
    onSome: (ref) => ({
      ...manifest.refs,
      alchemy: alchemyPin,
      "@alchemy.run/domain": ref,
    }),
  });

  const next: Manifest = {
    refs,
    links: Arr.map(linkReports, ({ link, sources }) => ({
      ...link,
      sources: Arr.map(sources, (report) =>
        report.kind === "resolved"
          ? { ...report.source, sha256: report.actual }
          : { ...report.source },
      ),
    })),
  };

  // oxlint-disable-next-line effecttsgo/global-json -- `--record` must keep the checked-in 2-space manifest format, which the schema's JSON codec does not expose; the value was decoded by `Manifest` before it is serialized.
  writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`);

  Arr.forEach(linkReports, ({ sources }) =>
    Arr.forEach(sources, (report) =>
      printReport(report, report.kind === "resolved" ? "record" : "keep  "),
    ),
  );

  const resolved = Arr.filter(reports, (report) => report.kind === "resolved");

  const refSummary = Arr.join(
    Arr.map(Rec.toEntries(refs), ([name, ref]) => `${name} ${ref}`),
    ", ",
  );

  process.stdout.write(
    `\nrecorded ${resolved.length} of ${reports.length} source fingerprints in scripts/upstream/links.json (refs: ${refSummary})\n`,
  );
  printSkippedNotice();
};

const check = (): void => {
  Arr.forEach(linkReports, ({ sources }) =>
    Arr.forEach(sources, (report) => printReport(report, statusOf(report))),
  );

  const recordedAlchemy = Option.getOrElse(
    Option.fromNullishOr(manifest.refs["alchemy"]),
    () => "missing",
  );

  process.stdout.write(`\nref: alchemy ${recordedAlchemy} (package.json: ${alchemyPin})\n`);

  Option.match(domainRef, {
    onNone: () => {
      process.stdout.write(
        "ref: @alchemy.run/domain unchecked (the source mirror is not vendored)\n",
      );
    },
    onSome: (ref) => {
      const recordedDomain = Option.getOrElse(
        Option.fromNullishOr(manifest.refs["@alchemy.run/domain"]),
        () => "missing",
      );

      process.stdout.write(`ref: @alchemy.run/domain ${recordedDomain} (mirror: ${ref})\n`);
    },
  });

  const failures = [
    ...moduleFailures,
    ...refFailures,
    ...Arr.flatMap(reports, (report) =>
      statusOf(report) === "drift" ? [driftMessage(report)] : [],
    ),
  ];

  if (failures.length > 0) {
    process.stderr.write(`\n${Arr.join(failures, "\n")}\n`);

    process.exit(1);
  }

  printSkippedNotice();
  process.stdout.write("\nupstream links match their pins\n");
};

if (record) {
  write();
} else {
  check();
}
