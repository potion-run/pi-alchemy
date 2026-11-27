# Package reference

Every name this package publishes, grouped by what it does. The tables name
the values an app calls; [The published types](#the-published-types) indexes
the types those calls carry. The words are
defined in [`../GLOSSARY.md`](../GLOSSARY.md); the deployment walk is in
[`cloudflare.md`](./cloudflare.md), and the published surface in
[`agent-api.md`](./agent-api.md).

An entry written `/Name` ships from `@potion.run/pi-alchemy/Name`, not from the
root barrel. Everything else is on the root.

## Definitions and the handle

| Export                        | What it does                                                                                                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `Agent.define(name, options)` | Names a platform-free definition. `config` is what a host serves, and `definitionId` is how a host proves it serves the same agent.    |
| `Agent.layer(definition)`     | Acquires once for the layer's lifetime and exposes the handle as `AgentRuntime`.                                                       |
| `Agent.verify(definition)`    | Runs the deploy-time model lock and returns every problem as `AgentError[]`. Opens no host.                                            |
| `Agent.script(responses)`     | A faux model catalog that answers one scripted response per turn, with `pending()`, `calls()`, and `assertExhausted` for the test.     |
| `PiDurable(input)`            | Reads the ambient `AgentHost`, acquires the Harness, and returns an `AgentHandle`. Accepts a definition, or the options that name one. |

`AgentHandle` carries the conversation's `conversationId`, the unwrapped
`harness`, and `submit`, `submitTo`, `arm`, `wait`, `ask`, `askTo`, `entries`,
`entriesPage`, `conversations`, `conversation`, `createConversation`,
`forkConversation`, `watchConversation`, `watchActivity`, `wake`, `resume`, and
`close`. Each wrapped call fails with `AgentRequestError`; each is one Harness
call, so the wrapper adds a typed failure and nothing else. `arm` hands the
current wake to the platform before a call that can start work.

## Hosts

| Export                                                | Platform                                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `AgentHost`                                           | The service `PiDurable` reads. A host opens storage and owns the one Harness.                           |
| `MemoryHost(options)`                                 | In process. `options` adds `now`, `setTimer`, and `readOnly`.                                           |
| `CloudflareHost(state)` `/Cloudflare`                 | The Durable Object that owns the conversation, over its SQLite.                                         |
| `CloudflareAlarm(state, definition)` `/Cloudflare`    | That host's single alarm, armed from `onWake`.                                                          |
| `CloudflareAgentSession(state, config)` `/Cloudflare` | `CloudflareHost` plus `PiDurable` plus the alarm, as one scoped effect.                                 |
| `RivetHost` `/Rivet`                                  | A Rivet actor, over its `DurableObjectState`.                                                           |
| `RivetAgentSession(definition)` `/Rivet`              | The session and its alarm for an actor.                                                                 |
| `RivetAlarm(definition)` `/Rivet`                     | The actor's single alarm, armed from `onWake`.                                                          |
| `AgentHostPlatform`                                   | What a custom host supplies to the shared kernel: storage, alarm, reset, and the test-only `failpoint`. |
| `HostFailpointLocations`                              | The named seam steps where a test can defect.                                                           |
| `HostConformance.hostConformance()`                   | The host contract as runner-independent cases.                                                          |

`MemoryHost`, `CloudflareHost`, and `RivetHost` all pass the same conformance
suite. A custom host supplies `AgentHostPlatform` and `AgentLiveSockets` to
`agentHostLayer` instead of re-implementing the kernel.

## The shared object core

| Export                                     | What it does                                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `AgentSession` / `agentSession`            | One session per platform instance, its single alarm, and the conversation's `environment` as `Option<ExecutionEnv>`.                        |
| `agentObject`                              | The Durable Object handlers: the published Api, the live route, and the failed-Harness policy.                                              |
| `hibernatingAgentLive`                     | The live transport. Keeps a schema-versioned attachment and rebuilds its sockets from `all()`.                                              |
| `AgentLiveSockets`                         | What a host supplies to that transport: `accept`, `all`, `waitUntil`, and an optional heartbeat/abort. The attachment lives on each socket. |
| `MemoryAgentObject` / `memoryAgentSockets` | The same ceremony over `MemoryHost` and fake sockets, so `fetch`, `api`, `live`, and the failed-Harness policy are normal tests.            |

## Platforms

| Export                                                                      | What it does                                                                                                                                                                     |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AgentConversationNamespace` / `AgentConversationStub`                      | The neutral namespace a Worker routes through: `getByName(name, options)` returns one conversation's `fetch`, `fetcher`, `client`, `root`, and `remote`.                         |
| `AgentConversationGetOptions` / `AgentConversationLocationHint`             | A platform's placement hint for a new conversation object, mirroring a Durable Object's `locationHint`.                                                                          |
| `AgentConversations` / `AgentConversations.layer(namespace)`                | The same namespace as a service, for an app that provides the platform as a Layer.                                                                                               |
| `agentRootConversation(client)`                                             | Resolve a stub's root conversation through `Conversations.list`; every platform stub uses it.                                                                                    |
| `agentRoutes(options)` / `AgentRoutes`                                      | One public session URL shape: `page`, `path`, `api`, `live`, `app`, `collectionPath`, `apiPath`, `livePath`, `sessionOf`, `objectPathOf`, `pageSessionOf`, and `conversationOf`. |
| `MemoryAgentPlatform(definition, options)`                                  | Host one conversation over `MemoryHost`; the same Worker handler runs in a test.                                                                                                 |
| `CloudflareAgentPlatform(definition, options)` `/CloudflareAgent`           | Declare the Durable Object class in the Worker init and yield the conversation namespace.                                                                                        |
| `cloudflareAgentConversations(namespace)` `/CloudflareAgent`                | Adapt a declared `CloudflareAgent` binding to the neutral namespace.                                                                                                             |
| `cloudflareAgentObjectConversations(namespace, options)` `/CloudflareAgent` | Adapt an app-owned `Cloudflare.DurableObject<Session>` binding's flat remote methods.                                                                                            |
| `RivetAgentPlatform(actor, actorLive, options)` `/RivetAgentWorker`         | Build the actor's live Layer in the init scope and yield the tag's gateway namespace; `actorLive` is that Layer.                                                                 |

`CloudflareAgentPlatform` and `RivetAgentPlatform` are the two halves of the
platform swap. Both return an `Effect` of the same neutral namespace, so the
Worker yields one and serves with `AgentApi.serve` (or forwards raw with
`AgentApi.forward`); only the platform module changes. `AgentApi.serve` uses
the stub's flat `remote` RPC surface, so the object needs no Api route; the
raw forward form still needs the object's `api`. The stack still chooses the providers and, on Rivet, the pool.
`MemoryAgentPlatform` returns the same namespace over `MemoryHost` for tests.

## Deploying on Cloudflare

| Export                                                                | What it does                                                                                                         |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `CloudflareAgent(definition, options)` `/CloudflareAgent`             | Declares the Durable Object class and its namespace binding in a `Cloudflare.Worker` init; yields the typed binding. |
| `agentDurableObject(definition, options)` `/CloudflareAgent`          | The `.make` body for a `Cloudflare.DurableObject` tag another Worker binds.                                          |
| `CloudflareAgentBinding` `/CloudflareAgent`                           | `getByName(name, { locationHint })`, `get`, `idFromName`, `idFromString`, `newUniqueId`, `jurisdiction`.             |
| `CloudflareAgentStub` `/CloudflareAgent`                              | `fetcher` for any `AgentApiClass`, `client` for the default Api, and `root` for the root conversation.               |
| `CloudflareAgentObject(definition, options)` `/CloudflareAgentObject` | The class factory for an app that owns its Durable Object class.                                                     |
| `cloudflareAgentFetcher` / `cloudflareAgentStub` `/CloudflareAgent`   | The same typed stub over a `Fetcher` or a namespace.                                                                 |

The app writes no `main`, `className`, `binding`, storage setting,
`compatibility` block, or `env` type in the declaration form. See
[`cloudflare.md`](./cloudflare.md) for the three forms and when to use each.

## Models and secrets

| Export                | What it does                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------ |
| `Models.fromConfig`   | Builds pi-ai models from the `Config` keys alchemy binds as secrets.                                   |
| `Models.fromSecrets`  | The same from secrets you already hold.                                                                |
| `Models.validate`     | The deploy-time model lock: rejects a settings reference the catalog cannot resolve, before deploying. |
| `Models` `/ModelLock` | The same object, exported from the subpath for code that only needs the lock.                          |

An unknown or OAuth-only provider is a typed `AgentModelError`, never a silent
drop.

## Tools

| Export                                                                | What it does                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `Registry.fromToolkit(toolkit)` `/Domain`                             | A `@alchemy.run/domain` Api, or any `effect/ai` toolkit, as the agent's tools. |
| `Registry.fromRpcGroup({ apiName, group, client, expose })` `/Domain` | Tools for an Api reached over a network client.                                |

Both bridges expose only the calls the caller listed. An unknown tool name is a
typed `AgentToolkitError` at construction.

## Sandboxes

| Export                                        | What it does                                                                                                                                                                       |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace(base, policy, options)` `/E2B`     | The provider module: lowers a portable `SandboxImage` (or takes an E2B base), maps the policy, creates `cwd`, provides `CreateSandboxHttp`, and returns `{ env, providers, cwd }`. |
| `workspace(base, policy, options)` `/Daytona` | The same on Daytona; the definition, Worker, and stack do not change when it replaces the E2B module.                                                                              |
| `workspace(options)` `/MemorySandbox`         | The in-process provider: one `NodeExecutionEnv` per conversation, no credentials, no isolation.                                                                                    |
| `envOf(sandboxes, options)` `/E2B`            | The lower-level form for an app that owns the client. The result also carries `existing(conversationId)`, `sandboxOf(conversationId)`, and `kill(conversationId)`.                 |
| `envOf(sandboxes, options)` `/Daytona`        | The same on Daytona, with the same `existing`, `sandboxOf`, and `kill`.                                                                                                            |

A `workspace(...)` value is the recommended seam: `env` is the definition's
`env`, `providers` is the stack layer the composition root merges, and `cwd` is
the definition's `agent.cwd`. The provider lowers a `SandboxImage` (one of
`image`/`dockerfile`, optional `run` steps) and creates `cwd` for the sandbox
user, so the provider module names no home path. Both forms return a pi-durable
`ExecutionEnv` and keep one sandbox per conversation; the returned value is
callable with `existing(conversationId)` (the sandbox when the provider still
has one, without creating one), `sandboxOf(conversationId)` (the sandbox id plus
a kill effect), and `kill(conversationId)`, so an app route can read, find, or
purge a workspace without reaching around the adapter. See
[`sandboxes.md`](./sandboxes.md) for the policy, the lifecycle, and the provider
swap.

## The published language

| Export                                                                  | What it does                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AgentApi`                                                              | The conversation's Api: `Submit`, `Submission.status`, `Submission.wait`, `Agent.get`, `Conversation.configure`, the watches, and paged entries.                                                                                                       |
| `AgentApi.make(name, options)`                                          | A named Api, optionally publishing another group on the same surface.                                                                                                                                                                                  |
| `AgentApi.subset({ expose })`                                           | A narrower surface. An unknown tag fails at construction with `AgentApiConfigError`.                                                                                                                                                                   |
| `AgentApi.fetch(agent, options)`                                        | The same Api as an `HttpEffect`, for a host that answers requests in process. Takes an `AgentHandle` or an `AgentRemote`.                                                                                                                              |
| `AgentApi.serve(namespace, options)`                                    | Serve the Api and its middleware in the Worker over the stub's flat remote RPC surface; live upgrades forward. With `routes`, it also owns the session URL shape: 404 outside the prefix, the Api route, the live socket, and app-owned object routes. |
| `AgentApi.forward(namespace, options)`                                  | The raw proxy form: forward the whole request to the object that serves the Api.                                                                                                                                                                       |
| `AgentForwardOptions`                                                   | `conversationOf` and optional `pathOf`: the one public-route translation the Worker owns.                                                                                                                                                              |
| `AgentServeOptions`                                                     | `AgentApi.serve`'s options: the Api's path/group/middleware, `conversationOf` or `routes`, and an optional live `authorizeUpgrade`/`forward`.                                                                                                          |
| `AgentRemote` / `agentRemoteOf(handle)` / `agentRemoteOfClient(client)` | The server-side operation set: the Harness-backed implementation and the platform-client implementation.                                                                                                                                               |
| `isTransientAgentFailure` / `AgentApiUnavailableReason`                 | The live-read retry predicate, and the reason a Worker-side object/gateway outage carries. `AgentApiUnavailable` retries and classifies as `Unknown`; `AgentApiDefect` settles.                                                                        |
| `AgentApiSubject`                                                       | An `AgentHandle` or an `AgentRemote`; every Api server accepts either.                                                                                                                                                                                 |
| `agentApiHandler(agent, options)`                                       | The `{ handler, dispose }` pair a Worker's async `fetch` needs. Takes an `AgentHandle` or an `AgentRemote`.                                                                                                                                            |
| `AgentApi.clientHttp`                                                   | A typed client over a URL.                                                                                                                                                                                                                             |
| `AgentApi.clientFetcher`                                                | A typed client over a `Fetcher`, with no URL and no CORS.                                                                                                                                                                                              |
| `AgentApi.clientInProcess`                                              | A typed client that writes straight into an in-process server.                                                                                                                                                                                         |
| `agentProtocolHttp` / `agentProtocolFetcher` / `agentProtocolInProcess` | The protocol an atoms client is built on.                                                                                                                                                                                                              |
| `agentHybridClient(http, live)`                                         | One client: one-shot calls over HTTP, live reads over the socket. A custom Api passes its extra stream tags.                                                                                                                                           |
| `makeAgentChat(api, protocol)`                                          | The high-level atoms client: folded live views and typed write atoms.                                                                                                                                                                                  |
| `makeAgentAtoms(api, protocol)`                                         | The lower-level tag surface, so React can read it without this package depending on React.                                                                                                                                                             |
| `resumableConversation`                                                 | Reconnects a dropped watch from the newest entry it has seen.                                                                                                                                                                                          |
| `makeTranscriptStore(loadPage)`                                         | The whole transcript the client has seen, with earlier pages, the gaps a reconnect left, and `dispose(conversationId)` for a page that leaves.                                                                                                         |
| `Middleware`                                                            | The `RpcMiddleware` adapter `AgentApi` applies, shaped like a domain's.                                                                                                                                                                                |

`/AgentWebSocket` carries the live transport: `agentWebSocketClient`,
`agentSocketUrl`, `agentWebSocketHandler`, `agentWebSocketRoute`, and
`serveAgentWebSocket`.

`agentApiHandler` takes an optional `tracing` layer, and `agentTelemetry`
turns the same tracer into the Harness adapter, so a click, its `Submit`, and
the durable run join one trace. `AgentApi.subset` and every client factory take
the same `AgentApiOptions`, including per-call `headers`.

## Other surfaces

| Export                                  | What it does                                                       |
| --------------------------------------- | ------------------------------------------------------------------ |
| `agentCli(client, options)` `/AgentCli` | A generated CLI over the Api's one-shot calls.                     |
| `agentMcp(client, options)` `/AgentMcp` | The same calls as MCP tools.                                       |
| `agentFoldkit(api)` `/AgentFoldkit`     | Domain's Foldkit adapter: Commands and Subscriptions over the Api. |
| `agentTelemetry(options)`               | A `HarnessOptions.telemetry` adapter over an Effect tracer.        |

A surface exposes nothing by default. A stream tag passed to `agentCli` or
`agentMcp` fails construction instead of being dropped, and `agentFoldkit`
refuses `AgentApi.subset`, because a Foldkit app drives every live read.

## Errors

Every failure is a `Schema.TaggedError` whose `message` says what happened, why,
and the fix. The barrel exports `AgentApiConfigError`, `AgentHostConflict`,
`AgentLiveError`, `AgentModelError`, `AgentPlatformError`, `AgentRequestError`,
`AgentStartError`, `AgentToolkitError`, `AgentDeclarationError`, and
`SandboxEnvError` and `SandboxCapabilityError` (a provider cannot lower the
requested image), plus the `AgentError` union and the client-facing
`AgentFailure` and `AgentReadFailure`.

## The published types

These are exported so an app can annotate a boundary (a payload, a client, a
handler) without importing an internal module. They are grouped by the area that
owns them, not by the module they happen to live in.

| Group                           | Names                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Definitions and handles         | `AgentDefinition`, `AgentDefinitionRef`, `AgentConfig`, `PiDurableInput`, `PiDurableOptions`, `UserInput`, `RunningAgent`                                                                                                                                                                                                                                      |
| Hosts                           | `AgentHostService`, `AgentHostKind`, `AgentHostAlarm`, `AgentHostErrors`, `MemoryHostOptions`, `HostFailpointHandler`                                                                                                                                                                                                                                          |
| Api failures and caller options | `AgentApiError`, `AgentApiDescriptions`, `AgentApiTag`, `AgentClientFailure`, `MiddlewareErrors`, `AgentCallOptions`, `AgentSubmitOptions`, `ResumableConversationOptions`, `AgentApiMakeOptions`, `AgentApiSubsetOptions`, `AgentApiServed`, `AgentOneShotTag`, `AgentOneShotTags`, `ClientKey`, `AgentClient`, `AgentRemoteRpc`, `FetcherLike`, `WebHandler` |
| Api payloads                    | `SubmitPayload`, `SubmissionPayload`, `EntriesPayload`, `CreateConversationPayload`, `ForkConversationPayload`, `ConfigureConversationPayload`, `GetAgentPayload`, `ConversationWatchPayload`, `EntriesQueryFields`, `ConfigureConversationFields`                                                                                                             |
| Api server helpers              | `agentApiFetch`, `agentApiServe`, `agentApiForward`, `agentApiLayer`, `makeAgentApi`, `agentRemoteOfRpc`, `remoteHandlersOf`, `isAgentOneShotTag`                                                                                                                                                                                                              |
| Atoms, chat, and Foldkit        | `AgentAtomsOptions`, `AgentChatOptions`, `AgentChatConversation`, `AgentChatSubmitInput`, `AgentChatCreateConversationInput`, `AgentChatForkConversationInput`, `AgentChatConfigureConversationInput`                                                                                                                                                          |
| Object and live transport       | `AgentObjectOptions`, `AgentObjectCore`, `AgentObjectError`, `AgentObjectFetch`, `AgentObjectRuntime`, `HibernatingAgentLive`, `HibernatingAgentLiveOptions`, `MemoryAgentObjectOptions`, `MemoryAgentSocketHandlers`, `MemoryAgentSocketPair`, `MemoryAgentSockets`                                                                                           |
| Wire schemas                    | `Accepted`, `AgentInfo`, `AgentInfoSchema`, `SubmissionSnapshot`, `ConversationFrame`, `ConversationListFrame`, `ConversationViewSchema`                                                                                                                                                                                                                       |
| Routing                         | `AgentRouteOptions`                                                                                                                                                                                                                                                                                                                                            |
| Telemetry, transcript, models   | `AgentTelemetryOptions`, `PageLoader`, `TranscriptGap`, `ModelSecret`, `ModelLockOptions`, `ModelsFromSecrets`                                                                                                                                                                                                                                                 |
| Sandboxes                       | `SandboxPolicy`, `SandboxIdlePolicy`, `SandboxImage`, `SandboxWorkspace`, `SandboxEnv`, `SandboxEnvTarget`, `ConversationSandbox`                                                                                                                                                                                                                              |

## Tests

`AgentStory.make(definition)` then `AgentStory.given`, `when`, `replied`,
`repliedWith`, `toolCalled`, `toolReplied`, or `rejected`, with `steps.then` for
a custom assertion. A story opens a fresh `MemoryHost` per run, so it needs no
`it.layer`.

`Transcript.textOf`, `Transcript.toolResultOf`, and `Transcript.toolTextOf` read
a committed entry without coupling a test to the model. `MemoryAgentObject`,
`HostConformance`, and the failpoints are listed under their own headings above.
[`testing.md`](./testing.md) is the guide.

## Subpaths and peers

The root carries no optional peer. Install the peer for a subpath you use.

| Subpath                                  | Peer                               |
| ---------------------------------------- | ---------------------------------- |
| `/CloudflareAgent`                       | `@alchemy.run/cloudflare`          |
| `/CloudflareAgentLive`                   | `alchemy`                          |
| `/CloudflareAgentObject`                 | `alchemy`                          |
| `/Rivet`                                 | `@alchemy.run/rivet`               |
| `/RivetAgentObject`, `/RivetAgentWorker` | `@alchemy.run/rivet` and `alchemy` |
| `/E2B`                                   | `@alchemy.run/e2b` and `alchemy`   |
| `/Daytona`                               | `@alchemy.run/daytona`             |
| `/AgentFoldkit`                          | `foldkit`                          |

`/Cloudflare` types the object's state structurally, so it needs no peer.

The shared seam stays in the barrel: `AgentObject` and `AgentLive` carry no
peer, so an Effect test that only needs `MemoryHost` never installs alchemy.

## The agent convention

An agent is another client of the published language, not a second backend.

- Its tools come from the domain, through `Registry.fromToolkit` in process or
  `Registry.fromRpcGroup` over a network client. The domain's middleware,
  `decide`, and `validate` still run.
- Identity travels in per-call headers and is verified by middleware. An agent
  turn has no `HttpServerRequest`, so pass the caller's headers to the toolkit
  explicitly. Durable attribution is the app's own commit, keyed by the
  `commandId` the caller sent.
- One definition, one host. A host opens one Harness, and its registry and
  settings are Harness-wide, so a second, different definition fails with
  `AgentHostConflict`. Give it another host, object, or actor.
- One host, one root conversation, one alarm owner. Conversations created
  through `createConversation` or `forkConversation` live in that same Harness;
  a Durable Object that hosts a domain model through `makeCallback` must not
  also host the agent.
- Keep composition platform-free: the definition holds models, registry,
  extensions, and prompt sections; one file owns the host and the alarm; the web
  imports `AgentApi`, never the Harness.
