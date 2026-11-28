# Repository law

`@potion.run/pi-alchemy` is one published package: **pi-durable**'s durable agent
Harness behind alchemy-shaped Effect layers, so an agent deploys through the
same `alchemy dev` / `alchemy deploy` loop as the rest of the stack.

Read `README.md` for the pitch, the quick start, and the index. The public
contract is `docs/reference.md` (every export), `docs/agent-api.md` (the
published language), and `docs/cloudflare.md` (the deployment forms). Read
`.agent_sources/README.md` before non-trivial Effect, pi-durable, or alchemy
work (`pnpm vendor:agent-sources` populates the mirrors).

## The seam

Two halves, joined by a shared host kernel; every change lands in one of them:

- **`PiDurable(options)`** (`src/PiDurable.ts`) — reads the ambient `AgentHost`,
  acquires the conversation's Harness, returns a typed handle. Owns no process,
  no storage, no transport.
- **Hosts** (`src/MemoryHost.ts`, `src/Cloudflare.ts`, then `Rivet.ts`) — provide
  `AgentHost` (`src/AgentHost.ts`). A host opens storage, wires `onWake`, and
  closes the Harness when its scope closes. This is the only place a process is
  owned.

Hosts are peers: a capability in one and not another is a bug unless the
platform cannot express it. `AgentHost` is a platform seam, not a service with
one canonical `make`, so each host module (`MemoryHost`, `Cloudflare`) carries
its own `require-service-make-layer` disable, naming the process state its
layer closes over. Anywhere else, give the service a `make` and a static
layer.

The host kernel is shared, like alchemy's `Domain`:
`agentHostLayer(key, platform)` owns memoization, wake ordering, and the
fallback alarm; `AgentSession` opens one session and its single alarm;
`agentObject` owns the live handlers and the failed-Harness policy; and
`hibernatingAgentLive` is the transport. Each platform supplies an
`AgentHostPlatform` (storage, alarm, reset) and `AgentLiveSockets` (`accept`,
`all`, and an optional platform heartbeat); the Cloudflare and Rivet modules only
adapt their constructor shape. Do not re-implement any of that per host.

## The gate

Run `pnpm check` before claiming a change is ready. It is:

```bash
pnpm lint            # oxlint: anti-slop + effecttsgo rules + smells
pnpm format:check    # oxfmt
pnpm typecheck       # tsrs (The Effect-patched TypeScript 7)
pnpm lint:types      # effect-tsgo diagnostics, warnings are errors
pnpm check:snippets  # tsrs over docs/snippets, so doc examples cannot drift
pnpm check:docs      # every README/docs fence renders its checked module
pnpm check:upstream  # adapted files still match their pinned upstream
pnpm test            # vitest against a real Harness
```

`pnpm check` is the only gate that sees the docs. A TypeScript fence in
`README.md` or `docs/*.md` names a `docs/snippets/` module (whole file, or one
`// #region`), or carries `no-check <reason>`; `pnpm docs:sync` rewrites the
fences from their modules after an intentional edit. `src/` comments carry no
code at all, only the module that shows it. `skills/pi-alchemy/SKILL.md` is the
coding agent's convention rather than a consumer example, so its fragments stay
prose and are not part of the fence corpus.

`pnpm fix` applies the safe lint and format fixes; `pnpm build` then `pnpm pack`
proves the published tarball. A change is done when `pnpm check` and `pnpm build`
are green. `.github/workflows/ci.yml` runs the same gate on every push to `main`
and every pull request, plus the Workerd suite, the local deploy-path suite, the
seam model, the coverage floor, and every example. Its `sandbox` job is the
exception: it provisions real E2B and Daytona sandboxes through
`pnpm test:e2e`, so it runs only on a manual dispatch or a push to `main`, and
only reaches a provider whose key secret is set. The local deploy-path suite boots the inline
`CloudflareAgent` declaration in local workerd through `@alchemy.run/test` with
no credentials; `pnpm test:cloudflare` drives the app-owned classes
(`CloudflareAgentObject`, `MemoryAgentObject`, the live socket) in Workerd, and
the examples keep `@cloudflare/vitest-plugin` where their suites inspect Durable
Objects directly (`runInDurableObject`, eviction, alarm storage).

## Pins

Every version is exact, including the declared `dependencies` and
`devDependencies`; `peerDependencies` carry a compatible range and are the one
deliberate exception. The checker trio moves together: `@effect/tsgo` ↔
`tsrs` ↔ `typescript`. `@effect/tsgo` refuses a `tsrs` build it does not ship
replacements for, so bump all three in one commit and re-run `pnpm install`.

`prepare` runs `effect-tsgo patch --oxlint --tsrs --no-typescript --skip-missing &&
skills-npm`. That patch is what teaches Oxlint the `effecttsgo` plugin and gives
`tsrs` the Effect language service. If lint fails with `Unknown plugin: 'effecttsgo'`, the patch
has not run: `pnpm install`.

## Layout

- `src/<PascalCase>.ts` — one concern per module, named for the thing it
  exports (`PiDurable.ts`, `Agent.ts`, `AgentHost.ts`, `AgentApi.ts`).
  `Protocol.ts` holds the wire schemas `AgentApi` publishes, and
  `Middleware.ts` is the `@alchemy.run/domain` middleware adapter it applies.
  The sandbox execution kernel is `SandboxEnv.ts` (paths, readers, spill) plus
  `SandboxEnvironment.ts` (the one `ExecutionEnv` builder over a provider),
  `SandboxListing.ts` (the listing walk), and `SandboxWatch.ts` (polling).
  `Sandbox.ts` is the neutral provider vocabulary (`SandboxPolicy`,
  `SandboxImage`, `SandboxWorkspace`, `SandboxEnv`, `ConversationSandbox`); the
  provider modules' `workspace(base, policy)` factories in `E2B.ts` and
  `Daytona.ts` return `{ env, providers, cwd }`, and `MemorySandbox.ts` is the
  in-process peer. Platform surfaces stay out of the barrel and ship from
  subpaths:
  `Cloudflare.ts`, `CloudflareAgent.ts` (the inline declaration, the
  `agentDurableObject` tag helper, `CloudflareAgentBinding`, and the typed
  `CloudflareAgentStub` with `cloudflareAgentFetcher`/`cloudflareAgentStub`),
  `CloudflareAgentObject.ts`, `CloudflareAgentLive.ts`, `Rivet.ts`,
  `RivetAgentObject.ts`, `RivetAgentWorker.ts`, `AgentWebSocket.ts`,
  `AgentCli.ts`, `AgentMcp.ts`, `AgentHttpApi.ts`, `AgentFoldkit.ts`, and the
  sandbox adapters `Daytona.ts`, `E2B.ts`, `SandboxEnv.ts`,
  `SandboxListing.ts`, `SandboxWatch.ts`. `CloudflareAgent.ts` also exports
  `CloudflareAgentPlatform` and `cloudflareAgentConversations`; the Rivet peer
  is `RivetAgentPlatform` in `RivetAgentWorker.ts`. The shared object core is
  neutral and stays in the barrel: `AgentHost.ts`, `AgentSession.ts`,
  `AgentObject.ts`, `AgentLive.ts`, `MemoryAgentObject.ts`,
  `AgentConversations.ts` (the neutral platform namespace service), and
  `AgentRoutes.ts` (the public session URL shape). So do
  `AgentChat.ts` (the atoms client), `AgentFailure.ts` (the typed failure model
  every client shares), and
  `AgentTelemetry.ts`. `Protocol.ts` holds the wire schemas `AgentApi`
  publishes, `Middleware.ts` is the `@alchemy.run/domain` middleware adapter it
  applies, `Models.ts` holds the catalog plus the deploy-time lock
  (`ModelLock.ts` re-exports it for the root), and `TranscriptStore.ts`
  (`makeTranscriptStore`) is the browser-side transcript pager the examples use.
  `AgentStory.ts` and `Transcript.ts` are the test vocabulary every example
  uses, so they ride in the barrel too.
- `src/index.ts` — the barrel; every public name appears there. Modules that
  carry an optional peer (the Cloudflare and Rivet hosts, Domain tools, the E2B
  and Daytona sandbox envs, foldkit) stay out of the barrel and ship from
  subpaths, so runtime-only consumers never need that peer.
- `examples/hello-agent/` — the minimal credential-free example: one
  `Agent.define`, `MemoryHost`, `PiDurable`, and the in-process `AgentApi`
  client. It has its own install, typecheck, and Vitest suite; the root gate
  only formats it.
- `examples/domain-tools/` — a domain `effect/ai` toolkit as the agent's tools
  through `Registry.fromToolkit`, with a typed tool result in the transcript.
  Also credential-free and independently checked.
- `examples/agent-mcp/` — one agent as MCP tools over stdio and as a generated
  CLI, both over the same one-shot `AgentApi` calls.
- `examples/agent-of-agents/` — a supervisor whose tools are another agent's
  published `AgentApi`, over `Registry.fromRpcGroup` and
  `AgentApi.clientInProcess`.
- `examples/cloudflare-object/` — the minimal alchemy-first Cloudflare
  deployment: one `CloudflareAgentPlatform` yielded in a `Cloudflare.Worker`,
  the published Api, and no hand-written class, `env`, or migration. It has its
  own install, typecheck, and test suite.
- `examples/coding-agent/` — a coding agent whose conversation owns an E2B
  sandbox: `CloudflareAgentPlatform`, `E2B.workspace`, the coding tools, a
  typed workspace read, and a Foldkit client for the transcript, file tree, and
  terminal. Its gate runs the real tools over `/MemorySandbox`, and
  `pnpm dev:local` runs the page, the Worker handler, and a local model with no
  credentials; the deployed path needs an OpenAI key and an E2B access token.
- `examples/rivet-object/` — the same shared object behind
  `RivetAgentObject`, driven by a fake actor activation over `node:sqlite`, so
  the peer is proved without a pool. It has its own install, typecheck, and
  test suite.
- `examples/` — the ladder: `hello-agent`, `domain-tools`, `agent-mcp`,
  `agent-of-agents`, `cloudflare-object`, `cloudflare-foldkit-chat`,
  `coding-agent`, `cloudflare-chat`, and `rivet-object`. Each has its own
  install, typecheck, and test suite; the root gate only formats them. See
  `examples/README.md` for what each proves.
- `docs/` — the consumer guides: `reference.md` (every export, the agent
  convention, and the subpath peers), `agent-api.md` (the published language and
  its clients), `cloudflare.md` (the three deployment forms), `sandboxes.md` (the
  conversation's `ExecutionEnv`), `testing.md` (the testing ladder), and
  `upstream.md` (the adaptation policy). `docs/snippets/*.ts`
  are real modules typechecked by `pnpm check:snippets` and rendered into the
  README/docs fences by `pnpm check:docs`; `GLOSSARY.md` is the one vocabulary.
- `test/<Name>.test.ts` — beside `src/`, driving the public API. The host
  contract lives in `src/HostConformance.ts`; crash/restart cases in
  `test/AgentHostSeam.test.ts` drive the kernel's failpoints. Each host suite
  also reopens its adapter over the same storage, and
  `test/fixtures/ApiConformance.ts` runs one set of cases through every
  `AgentApi` transport (`test/fixtures/WebSocketPair.ts` is its socket).
  `test/deploy/` is the scratch stack `pnpm test:deploy` boots in local workerd
  through `@alchemy.run/test`; `pnpm test:deploy:live` deploys it to a real
  stage.
- `quint/` — the `AgentHostSeam` formal model of the Cloudflare host, its
  `quint test` suite, and the honest record in `quint/README.md`. Outside the
  TypeScript build and `pnpm check`; `pnpm verify:seam` runs it.
- `scripts/build.ts` — the only build entry; `scripts/vendor-agent-sources.sh`
  refreshes the source mirrors.
- `scripts/release/` — the changelog generator copied from alchemy. Run it via
  `pnpm release:notes <tag>`; it owns no state and only edits `CHANGELOG.md`.
- `scripts/upstream/` — `links.json` links every module adapted from alchemy to
  the upstream file it tracks and that file's fingerprint, and `check.ts` fails
  the gate when a pin or fingerprint moves; `docs/upstream.md` is the policy and
  refresh loop.
- `skills/pi-alchemy/SKILL.md` — the agent-facing convention, shipped in the
  tarball so a coding agent wires the seam, the host, the Api, and the tool
  bridges the way this package intends.
- `package.json` — conditional `exports`: `types`/`default` resolve to `lib/`,
  `bun`/`worker` to `src`.

## API invariants

- **One host, one conversation tree.** A host is scoped to the conversation the
  platform names, and the platform id is that conversation's id, so the host
  opens `root`; children created through `createConversation` or
  `forkConversation` live in the same Harness. A second tenant is a second host.
- **One definition, one host.** A host opens one Harness, and its registry and
  settings are Harness-wide. A second, different `AgentDefinition` fails with
  `AgentHostConflict`, never silently shares the first Harness. Anonymous
  `PiDurable({ ... })` callers keep the legacy first-wins behavior.
- **The layer owns the Harness.** `PiDurable` may be called per request;
  `acquire` returns the Harness the host already opened. Construction per
  request breaks the contract.
- **Two callers, one Harness.** `acquire` is memoized for the host's lifetime;
  a host that opens a fresh Harness per call loses the conversation. The
  `shares one conversation` test pins it.
- **Hibernating sockets are rebuilt, not remembered.** The transport asks
  `AgentLiveSockets` to accept (Cloudflare's `ctx.acceptWebSocket`, Rivet's
  gateway upgrade), keeps only a small schema-versioned attachment, and rebuilds
  the RPC server and its socket registry from `all()` on wake. In-memory socket
  maps do not survive hibernation, and a host without sockets rejects `live`
  with `AgentLiveError` instead of silently serving none.
- **One alarm owner.** A host that runs on a Durable Object or a Rivet actor
  arms the platform's single alarm from `onWake`. An object that also schedules
  through alchemy's `makeCallback` or `scheduleEvent` belongs to one of them,
  never both.
- **Model configuration is the caller's.** Hosts never choose models, read API
  keys, or hold vendor clients; `PiDurable({ models })` does.
- **No silent drops.** A host rejects a setting it cannot apply instead of
  ignoring it.
- **Errors are the interface.** Each failure is a `Schema.TaggedError` with a
  `message` shaped `<what happened>. <why>. Fix: <a command, file, or
  replacement in a code span>`. Add a tag rather than reusing a near-miss one.
- **The harness is the escape hatch.** `AgentHandle.harness` exposes unwrapped
  calls (forks, tasks, signals); wrapping one earns its place only when the
  wrapper adds a typed failure or a durable guarantee. The live wrappers
  (`watchConversation`, `watchActivity`, `entriesPage`) do: each maps a
  Harness failure to `AgentRequestError`.
- **One published language.** A browser, MCP server, CLI, or in-process tool
  reaches a conversation through `AgentApi`, never through a hand-written wire
  protocol and never through `harness`. A write carries a client-allocated
  `commandId`, which becomes the submission's durable `requestId`. A host
  mounts it as an `HttpEffect` (`AgentApi.fetch`); a Worker serves it over a
  platform namespace (`AgentApi.serve`) and a fetched client
  (`AgentApi.clientFetcher`) reaches another rather than a raw `fetch`. A browser
  splits transports with `agentHybridClient`: calls over HTTP, live reads over
  the socket.
- **The agent is a domain client.** Its tools come from the domain's published
  Api (`@alchemy.run/domain`'s `Ai.toToolkit` + `Registry.fromToolkit` in
  process, or `Registry.fromRpcGroup` over a network client), expose only the
  calls the caller listed, and carry the caller's authorization context with the
  submission. The agent never writes a domain store directly.
- **The host helper owns the ceremony.** `CloudflareAgentSession(state, config)`
  builds `CloudflareHost`, acquires the agent, and arms the alarm in one scoped
  effect. An app must not build the host once per request or arm a second
  alarm. `CloudflareAgentObject(definition, options)` is that ceremony plus the
  Durable Object constructor and handlers; an app that owns its class extends
  the returned class rather than re-assembling `agentObject`, its runtime, and
  its scope. `socketHandlers` covers an app socket whose handlers are
  module-scope; a hub that restores its sockets from the instance's `ctx` (after
  a hibernation wake) is built per instance and overrides `webSocket*`, calling
  `super` so the agent's live transport still sees every event.
  An app's own routes (`AgentObjectOptions.fetch`) are an `HttpEffect` returning
  an `HttpServerResponse`, as alchemy's object handler is: the core provides
  `HttpServerRequest` and the request scope, answers a failure through Effect's
  `causeResponse` boundary, and transfers a streamed body's scope to the body.
  The platform edge converts the response to a web `Response` once.
- **One route translation, in the Worker.** `AgentRoutes` owns the public URL
  shape: `AgentApi.serve(conversations, { routes })` parses the session, rewrites
  the public path to the object's route, forwards the live socket, forwards an
  app-owned object route, and answers 404 outside the prefix.
  `AgentObjectApiOptions.path` and `HibernatingAgentLiveOptions.path` match
  exactly and take no parameters, so the object never parses a session id.
- **A deployed agent is mounted through a platform, not a hand-written route.**
  `CloudflareAgentPlatform(definition, options)` and
  `RivetAgentPlatform(actor, actorLive, options)` both yield the neutral
  `AgentConversationNamespace` in the Worker init; the Worker serves it with
  `AgentApi.serve(conversations, { conversationOf })`, or `{ routes }` when it
  serves named sessions (or `AgentApi.forward` for the raw proxy form). The
  platform module owns the class/actor declaration and, on Rivet, the pool; the
  Worker never names the class, binding, storage setting, or pool. On Rivet the
  actor resolves its models from the pool's environment in its `config`; the
  Worker's definition is not forwarded into the actor. The lower-level
  declaration forms (`CloudflareAgent`, `CloudflareAgentObject`, the tagged
  class, `RivetAgentObject`) remain for an app that owns its own HTTP or socket
  surface. `MemoryAgentPlatform` returns the same namespace over `MemoryHost`,
  so the same Worker handler runs in a test.
- **One sandbox provider module.** `E2B.workspace` and `Daytona.workspace` take
  a portable `SandboxImage` (or a provider base) and a neutral `SandboxPolicy`
  and return `{ env, providers, cwd }`. The Worker yields `env`, the stack
  merges `providers`, and the definition takes `cwd`; swapping providers
  replaces that one module. `MemorySandbox.workspace` is the in-process peer
  for tests. A base or policy a provider cannot lower is rejected with
  `SandboxCapabilityError`, never silently dropped.
- **The Api server runs where its middleware runs.** `AgentApi.serve(namespace,
  options)` builds the published Api in the Worker over the stub's flat `remote`
  RPC surface, so the Worker's `RpcMiddleware` runs before the object; live
  upgrades still forward. `AgentApi.forward` is the raw proxy form when the
  object serves the Api. `AgentApi.fetch`/`handler`/`layer` accept an
  `AgentHandle` or an `AgentRemote`.
- **`AgentApi.serve` and `AgentApi.forward` share the one translation.** The
  rewrite keeps the public request's query unless the target path carries its
  own, so an app-owned route that reads `?path=` receives it. `AgentApi.forward`
  is the raw proxy form: it names the conversation, rewrites the public path,
  and forwards the live upgrade unchanged; an app with a session prefix passes
  `pathOf`. The object still never parses a session id.
- **A deployed agent can also be declared directly in the Worker.**
  `CloudflareAgent(definition, options)` declares the agent's Durable Object
  class from a `Cloudflare.Worker` init and yields its typed binding, so alchemy
  declares the class with SQLite storage in the Worker's `exports` map and
  derives the namespace binding. No `className`, `binding`, storage setting,
  compatibility block, or `env` type restates what the declaration already says,
  and secrets come from `Config` in the same init (`Models.fromConfig`). An app
  that owns its class (`CloudflareAgentObject`) may pass a `Config` effect
  instead of a function over `env`; the factory supplies the provider.
- **A cross-script agent is a tagged Durable Object.** When another Worker must
  bind the agent, the class is a `Cloudflare.DurableObject` tag built with
  `agentDurableObject`; the host publishes it in `Deps`
  (`Cloudflare.Worker<Host, {}, ChatAgent>`) and a consumer uses
  `ChatAgent.from(Host)`. This is alchemy's cross-worker Durable Object
  binding: no `env` namespace, no `InferEnv`, and the host's implementation
  Layer is tree-shaken out of the consumer. The namespace mirrors alchemy's
  Durable Object namespace (`getByName(name, { locationHint })`, `get`,
  `idFromName`, `idFromString`, `newUniqueId`, `jurisdiction`), and the returned
  stub carries `fetcher` (any `AgentApiClass`), `client` (the default `AgentApi`
  client), and `root` (the object's root conversation).

## The lint fence

`tools/oxlint/anti-slop/` is vendored (see its `UPSTREAM.md`) and our copy is
ours to change. Anti-slop rules stay at `error`; a rule that fires on new code
is a finding, not noise.

Suppress narrowly: `// oxlint-disable-next-line <plugin>/<rule> -- <reason>`,
with the reason stating the invariant the rule cannot see. Unused directives
fail lint.

Comments explain _why_, never _what_. Anything a name, type, or test can say
belongs there instead.

## Tests

Tests drive the public API against a real Harness — no mocks of pi-durable, no
assertions on our own internals.

- `it.layer(MemoryHost(), { buildPerTest: true })` gives each test a fresh
  Harness; the default shares one layer and leaks entries between tests.
- Assert on what the Harness returns (a committed entry's `kind` and `data`, a
  shared `conversationId`) and on the seam's behaviour (typed failures, a
  closed Harness). A test that only proves a function was called is not a test.
- A fix earns a test only when it closes a real behavioural gap.
- `pnpm test:e2e` drives the sandbox adapters against real E2B and Daytona
  sandboxes. It is opt-in (`E2B_API_KEY`, `DAYTONA_API_KEY`), skipped without a
  key, and excluded from `pnpm test`; neither provider has an emulator.

## Publishing

`pnpm check && pnpm build && pnpm pack` is the release rehearsal. The tarball
must contain `lib/`, `src/`, `NOTICE`, `NOTICE` again under `lib/`, `LICENSE`,
and `README.md`. `scripts/build.ts` fails when `exports` names a file the build
did not produce.

Bump `version` in `package.json`, then generate the entry before tagging:

```bash
pnpm release:notes v<version>
```

Commit the changelog with the version bump. `.github/workflows/publish.yml`
publishes on a `v<version>` tag that matches the manifest, using npm trusted
publishing (OIDC, no token in the repo). Publishing and version numbers need
owner sign-off.

The first release cannot publish that way: npm attaches a trusted publisher to
an existing package, so a tag on a name the registry has never seen fails with
`E404` at the `npm publish` step. Bootstrap once by hand — `npm login` as the
account that owns the scope, then `npm publish --access public` — and add the
GitHub Actions trusted publisher for `publish.yml` in the package settings.
Every tag after that publishes from CI with provenance.

## Boundaries

- Direct: source, tests, docs, this file, `.agent_sources/README.md`, the vendor
  script, `scripts/release/`, and `tools/oxlint/anti-slop/` while keeping its
  `UPSTREAM.md` current.
- Ask first: adding or changing a dependency or pin, changing the publish map or
  `files`, disabling a lint rule repo-wide, and adding a host that owns a new
  kind of process (any platform beyond the landed Memory, Cloudflare, and Rivet
  hosts).
- Never: commit `.agent_sources/github.com/`, secrets, or generated `lib/`.
