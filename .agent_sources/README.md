# Agent source mirrors

Shallow git trees for source-first agent work. **Not runtime dependencies, not
typechecked, not linted.** Populate:

```bash
./scripts/vendor-agent-sources.sh
./scripts/vendor-agent-sources.sh --refresh   # replace existing mirrors
```

Layout: `.agent_sources/github.com/<owner>/<repo>/` with a `.agent-source.json`
metadata file per mirror. The trees are gitignored; the script and this file are
the source of truth. Adapted-file links live in `scripts/upstream/links.json`
and are checked by `pnpm check:upstream`.

## Inventory

Refs are derived from this repository's pins by
`scripts/vendor-agent-sources.sh`, so a bump in `package.json` is a bump here.

| Path | Upstream | Ref | Why |
| --- | --- | --- | --- |
| `github.com/Effect-TS/effect` | https://github.com/Effect-TS/effect.git | `effect@4.1.4` | Effect v4: `Context.Service`, `Layer`, `Schema.TaggedError`, `effect/http` |
| `github.com/alchemy-run/alchemy` | https://github.com/alchemy-run/alchemy.git | `v2.0.0-beta.87` | The integration shape this package follows: `packages/better-auth/src` (options-in / layers-on-the-impl), `packages/domain/src` (`Host`, `DurableObjects`, `Ai.toToolkit`), `packages/cloudflare/src/Workers` (`DurableObject`, alarms, `makeCallback`), `packages/rivet/src` (the actor host) |
| `github.com/earendil-works/pi` | https://github.com/earendil-works/pi.git | `v1.6.0` | The runtime this package hosts: `packages/durable/docs/spec.md` (the normative Harness rules), `packages/durable/src` (storage adapters, `onWake`, tasks), `packages/chord/src/sqlite` (the portable `SqliteDatabase` facade) |

Inspect before non-trivial Effect, pi-durable, or alchemy work. Prefer these
mirrors over `node_modules` for API shape, examples, and the reasoning behind a
design.
