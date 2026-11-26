# Upstream links

Parts of this package are adapted from alchemy, never silently copied. Every
adapted module is linked in [`scripts/upstream/links.json`](../scripts/upstream/links.json)
to the upstream file it tracks and that file's SHA-256 at the pinned ref;
`pnpm check:upstream` fails when the pin or a fingerprint moves, so the
adaptation is reviewed instead of drifting. [`NOTICE`](../NOTICE) carries the
attribution itself.

`@alchemy.run/domain` is deliberately not a dependency. The package borrows the
shape of a few domain modules (the Api client, the middleware list, the
CLI/HTTP/MCP/toolkit generators) and reimplements them against pi-durable's
Harness. The vendored mirror described in
[`.agent_sources/README.md`](../.agent_sources/README.md) is reference material,
not a runtime package.

Some links are parallel implementations rather than imports, on purpose: the
in-process RPC protocol in `src/AgentApi.ts` keeps serialization, so an
in-process client uses the same encoded wire as the HTTP transport, and the
HTTP/MCP/toolkit facades are built on `AgentApi`'s RPC group rather than
domain's `Servable` model. Because they are linked, an upstream change to the
module they follow still prompts a review.

## What a link records

- `module` — our file, for example `src/AgentLive.ts`.
- `adaptation` — one sentence naming what was adapted.
- `review` — what to re-check when the upstream file changes.
- `sources` — one entry per upstream file: the package, the path inside that
  package, and the raw-bytes SHA-256 of the file at the pinned ref. A module
  may track more than one file.

A new module that adapts upstream code needs a new link; nothing else notices
that the adaptation exists. Every linked module also carries a
`// upstream: <package> <path>` line at the top, so the link is discoverable
from the source; `pnpm check:upstream` fails when a link points at a missing
module or the module lost its marker.

## Refresh

```sh
pnpm vendor:agent-sources --refresh
pnpm check:upstream
# review every ref and fingerprint the run reports
pnpm check:upstream --record
pnpm check
```

`--record` is the only writer: it rewrites the refs and fingerprints in
`links.json` from the resolved sources. A source it cannot resolve keeps its
recorded hash, so the writer never invents a fingerprint for a file it did not
read. `pnpm upstream:record` is the same command.

## What resolution covers

A source resolves from `node_modules/<package>/<path>` when that package is
installed, and otherwise from the vendored mirror under
`.agent_sources/github.com/alchemy-run/alchemy`. The mirror is gitignored and
CI does not vendor it, so CI checks the installed packages (`alchemy` and
`@alchemy.run/cloudflare`) and skips the `@alchemy.run/domain` files, which
only exist in the mirror. A skipped source is reported and does not fail the
gate. Run `pnpm vendor:agent-sources` locally to check every link.

See [`scripts/upstream/links.json`](../scripts/upstream/links.json) for the
manifest and [`NOTICE`](../NOTICE) for the license and attribution.
