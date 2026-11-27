---
name: pi-alchemy
description: Host a pi-durable agent behind alchemy-shaped Effect layers, publish it as a typed Api, and drive it from an alchemy frontend. Use when wiring PiDurable, AgentHost, CloudflareAgent, CloudflareAgentObject, RivetAgentObject, AgentApi, AgentStory, Transcript, or Registry.fromToolkit/fromRpcGroup, or when a browser, MCP server, CLI, or another Worker needs to reach an agent.
---

# Building an agent with pi-alchemy

`@potion.run/pi-alchemy` is pi-durable's Harness behind alchemy's layer seam. There are two halves, and every change lands in one of them:

- **The definition**: `Agent.define("Assistant", { models, registry, agent, ... })` names what the agent is, with no platform import. `agent` is the conversation's default model and thinking level, so the definition does not need a `conversationCreated` hook. `Agent.layer(Assistant)` acquires it once for a layer's lifetime and exposes it as `AgentRuntime`.
- **The seam**: `PiDurable(definition | options)` reads the ambient `AgentHost`, acquires the conversation's Harness, and returns an `AgentHandle`. It owns no process, storage, or transport.
- **The host**: `MemoryHost()` for tests, `CloudflareAgent(definition, options)` for a deployed agent (declared inside a `Cloudflare.Worker` init, the alchemy path), `CloudflareHost(state)` / `CloudflareAlarm(state, definition)` for a Durable Object, and `RivetHost` / `RivetAgentSession(definition)` / `RivetAlarm(definition)` for a Rivet actor. A host opens storage, wires `onWake`, and closes the Harness when its scope closes. The object ceremony is shared: `AgentSession` opens one session and its single alarm, `agentObject` owns the handlers and failed-Harness policy, and `hibernatingAgentLive` is the socket transport. A platform supplies `AgentHostPlatform` and `AgentLiveSockets`; do not re-implement the ceremony per host.

The DX is alchemy's: one definition, one typed Api, and the host swapped underneath. `AgentStory` + `MemoryHost` is the test rung; `AgentApi` is the same surface in a browser, a CLI, an MCP server, and another agent.

Do not open a second `Harness` beside the host's. One host, one conversation, one alarm owner. One host also serves one definition: a second, different definition fails with `AgentHostConflict`, because the registry and settings are Harness-wide.

## Choose the host

| Where the agent runs        | Host                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A test or local script      | `MemoryHost()`, or `AgentStory.make(Assistant)` (which owns its host)                                                                                                                                                                                                                                                                                                                                  |
| A Cloudflare Durable Object | `CloudflareAgent(Assistant, { api, live? })` inside a `Cloudflare.Worker` init (preferred), or a `Cloudflare.DurableObject` tag built with `agentDurableObject` when another Worker must bind it, or `CloudflareAgentObject(Assistant, { config, api, live? })` when the app owns the class, or `CloudflareAgentSession(ctx, Assistant)`, or `CloudflareHost(ctx)` + `CloudflareAlarm(ctx, Assistant)` |
| A Rivet actor               | `RivetAgentObject(Assistant, { methods, api, live? })` (preferred), or `RivetAgentSession(Assistant)`, or `RivetHost` + `RivetAlarm(Assistant)`                                                                                                                                                                                                                                                        |
| A browser                   | Never. The browser gets a typed client; the agent runs on a host.                                                                                                                                                                                                                                                                                                                                      |

`CloudflareAgentObject` owns the constructor, the session scope, the alarm delegation, and the default reset on a failed Harness; the app supplies `config` (an `AgentConfig`, a function over `env`, or a `Config` effect such as `Models.fromConfig`; the factory provides a `ConfigProvider` over `env`), optionally `api` (serve `AgentApi` at a path), `provide` (a layer graph built inside the object's scope: a toolkit bridge, a sandbox env), and `fetch` for its own routes (alchemy's object-handler shape: an `HttpEffect` returning an `HttpServerResponse`, with `HttpServerRequest` and the request scope in context, so a route yields the session directly). `live: { path, authorizeUpgrade }` adds hibernating WebSocket live reads: `authorizeUpgrade(request)` refuses the handshake before any socket is accepted (a browser cannot set custom headers, so check the origin cookie or a signed query token), then the object accepts with `ctx.acceptWebSocket`, routes `webSocketMessage`/`Close`/`Error` into the Effect RPC server, and restores sockets from attachments after a wake. the Api's middleware still guards every RPC after the handshake. If you use `CloudflareAgentSession` directly, keep its scope for the object's lifetime.

On Rivet, `RivetAgentObject(Assistant, options)` returns the actor record for `Rivet.DurableObject(id, props, RivetAgentObject(Assistant))`; it runs the same `agentObject` as `CloudflareAgentObject` and only changes the constructor shape. It has no instance reset, so an app that recovers a failed Harness supplies `onHarnessClosed`. `RivetHost` is a layer value because the actor state is ambient; `RivetAgentSession(Assistant)` opens the whole ceremony in a scope, and `RivetAlarm(Assistant)` mirrors the Cloudflare alarm. Keep `@alchemy.run/rivet` out of the root import: ship from `/Rivet` or `/RivetAgentObject`.

```ts
const Assistant = Agent.define("Assistant", { models, agent: { model } });

export class Session extends DurableObject<Env> {
  readonly #session = this.ctx.blockConcurrencyWhile(() =>
    Effect.runPromise(
      CloudflareAgentSession(this.ctx, Assistant).pipe(Scope.provide(Scope.makeUnsafe())),
    ),
  );
  readonly #api = this.#session.then((session) =>
    agentApiHandler(session.agent, {
      path: "/api/agent",
      group: ChatApi.group,
      // Authentication is middleware: every call and stream is refused before
      // its handler runs, and the client sees the typed refusal.
      provide: SessionLive,
    }),
  );

  async fetch(request: Request) {
    // Presence (typing, cursors) is the app's own ephemeral WebSocket; every
    // agent read and write is HTTP on this handler.
    return (await this.#api).handler(request);
  }

  async alarm() {
    await Effect.runPromise((await this.#session).alarm);
  }
}
```

## Publish the conversation

`AgentApi` is the agent's published language, the same shape as `@alchemy.run/domain`'s `Api`: commands with `commandId` for idempotent retries, live reads as streams, entries as a paged read, and one typed `AgentApiError` — a defect in a handler or in middleware included.

It is an Api class, not a bare group. `AgentApi.make(name, { serve, middleware })` builds one; the default `AgentApi` publishes the agent's calls only.

```ts
// Authentication as an RpcMiddleware.Service, the way a domain declares it.
class ChatSession extends RpcMiddleware.Service<ChatSession>()("Chat/Session", {
  error: Unauthorized,
}) {}

export const ChatApi = AgentApi.make("ChatApi", { middleware: [ChatSession] });

const { handler } = agentApiHandler(agent, {
  path: "/api/agent",
  group: ChatApi.group,
  provide: SessionLive, // the middleware service the group declares
});
return { fetch: handler };
```

Publish a domain's calls on the same surface so one URL and one client reach both:

```ts
const ChatApi = AgentApi.make("ChatApi", { serve: BankApi.group });
const { handler } = ChatApi.handler(agent, {
  serve: [{ group: BankApi.group, client: bankClient }], // each tag forwarded to its own Api
});
```

Rules:

- The browser, MCP, CLI, and in-process tools share `AgentApi`. Do not hand-write a second agent WebSocket protocol; a presence or cursor socket is the app's own ephemeral channel.
- Send the caller's identity in per-call headers and verify it in middleware. It can refuse and provide services; it cannot rewrite the payload. AgentApi does not persist an actor into conversation config (pi-durable's `SubmissionDraft` has no actor field), so durable attribution is your own entry or document keyed by the `commandId`.
- A write carries a client-allocated `commandId`; it becomes the submission's `requestId`, so a retry is safe. `CreateConversation` and `ForkConversation` take one too, so a retry returns the first conversation instead of creating a second.
- `Submission.status` reads a submission's durable record; `Submission.wait` resolves on `done`/`unanswered` and still resolves after a reopen.
- `Agent.get` reads the conversation's model, thinking level, and tools; `Conversation.configure` changes the stored model or thinking level (`null` clears a field, an absent field leaves it).
- `Conversations.watch` emits the list as its first `{ kind: "snapshot" }` frame, then one `{ kind: "changed", conversation }` per commit.
- A live conversation read sends a snapshot first, then Chord operations. Keep `applyImmutable` on the client instead of sending the whole view again.
- Never expose `AgentHandle.harness` over the wire. It is the in-process escape hatch.
- Publish only what a caller needs with `AgentApi.subset({ expose })` and serve it with `agentApiHandler(agent, { group: subset.group })`. An unknown tag fails at construction; it is never silently dropped.
- One client, any protocol: `AgentApi.client` with `agentProtocolHttp(url)`, `agentProtocolFetcher(binding)`, or `agentProtocolInProcess(agent)`. `clientHttp`/`clientFetcher`/`clientInProcess`/`layerClient*` provide one for you, and `Client`/`layerClient` are the service form. There is no second constructor per transport.
- Serve it as an `HttpEffect` with `AgentApi.fetch(agent, { path })` for an in-process host (a Lambda, a Node server, a Durable Object's own `fetch`); `agentApiHandler` returns the `{ handler, dispose }` pair an async Worker's `fetch` needs.
- A Worker reaches the agent's Worker through a service binding: `env.CHAT` is typed as a `Fetcher` by `Cloudflare.InferEnv`, and `AgentApi.clientFetcher(env.CHAT, { path })` gives the typed client with no URL and no CORS.

## Connect the frontend

Vanilla Effect:

```ts
const client = yield * ChatApi.clientHttp("https://app.example/api/agent");
const call = { headers: { authorization: `Bearer ${token}` } };

// Bind the conversation once; every call below leaves the id out.
const chat = client.conversation(conversationId);
const accepted = yield * chat.submit({ commandId, draft }, call);

// The first frame is the whole view (`{ kind: "snapshot", view }`); later frames are ops.
const watch = chat.watch({}, call);
const frame = yield * watch.pipe(Stream.take(1), Stream.runHead);

// A dropped watch resumes from the newest entry the last snapshot contained.
const frames = resumableConversation(chat, {}, { call });

// Admission is the acknowledgement; `wait` reads the durable record.
const settled = yield * chat.wait(accepted.submissionId, call);

// One turn, in process: the same calls with no socket.
const inProcess = yield * ChatApi.clientInProcess(agent);
const page = yield * inProcess.conversation(conversationId).entries();
```

Every call takes the same `{ headers }` second argument, streams included, and the client needs a `Scope` (`Effect.scoped`). The client is callable by tag too (`client("Submit", payload)`), which is what `Registry.fromRpcGroup` consumes.

React with `effect/reactivity` atoms (use `@effect/atom-react` in the component).
`makeAgentChat` is the high-level client: live conversation/activity atoms and
typed write atoms over one runtime. `makeAgentAtoms` remains the lower-level tag
surface when an app needs a custom pull or one-shot query:

```tsx
const chat = makeAgentChat(ChatApi, agentProtocolHttp("/api/agent"));
const view = useAtomValue(chat.conversation(conversationId).view);
const [submitted, submit] = useAtom(chat.Submit);

// A write carries its own command id and reports AsyncResult.waiting/AgentFailure.
submit({ conversationId, commandId: crypto.randomUUID(), draft });

// The lower-level tag form is still available:
const Agent = makeAgentAtoms(ChatApi, agentProtocolHttp("/api/agent"));
const frames = Agent.mutation("Submit");
```

- `chat.Submit` and the other write atoms return the typed `AgentFailure`
  (`Rejected`/`Denied`/`Unknown`), so the UI renders the atom's own waiting and
  error state instead of a hand-written loading flag.
- `items` on the lower-level stream query accumulates: `items[0]` is the
  snapshot and later frames are ops. Fold them; there is no `view` in a later
  item.
- Nothing arrives until you `pull()`, and `waiting` means a pull is in flight. Pull once per settled chunk.
- `Submit` does not invalidate the watch. Pull after a submit, or use the client stream.

For a view that is always live, prefer the typed client + `resumableConversation` in an Effect fiber (`Stream.mapAccum` the frames) over a pull atom. Provide the client or atoms once, at module scope or in the app's root layer. Do not create one per render.

## Foldkit frontend

`@potion.run/pi-alchemy/AgentFoldkit` is the agent's `@alchemy.run/domain/Foldkit`. `agentFoldkit(ChatApi)` gives one Command per one-shot call and one Subscription per live read; `Chat.Message` nests in the app's union as `{ result: Chat.Message }`, and `next(model.commandIds)` allocates the write id from a per-page `session` in Flags. Provide `ChatApi.layerClient` in `Runtime.makeApplication({ resources })`.

- A handler failure is `Failed*.failure: { _tag: "Rejected", rejection: AgentApiError }`; a middleware refusal is `Denied` with its typed error; transport or a defect is `Unknown`, which is safe to retry with the same `commandId`.
- `Chat.Conversation.watch` folds the snapshot and every Chord `ops` frame into a full `ConversationView`. `onView` gets the view; `onFailed` is a recovered watch failure; `onFailure` ends the read. There is no automatic retry: restart by changing a dependency, as domain's `watch` does.
- `Chat.Activity.watch` and `Chat.Conversations.watch` follow the task graph and the conversation list. All three take `isEnabled`.
- `AgentHeaders` is `CommandHeaders`: provide it alongside the client when calls carry per-call identity.
- `agentFoldkit` refuses `AgentApi.subset`; a Foldkit app needs every live read and one-shot call, and a missing one is a typed construction failure, not a silent drop.
- `foldkit` is an optional peer. Do not import `/AgentFoldkit` from a browser module that never installs it.

## Live reads over a WebSocket

Calls stay on `agentApiHandler`. For a live view that should not hold an HTTP response open, use the JSON socket transport:

```ts
// Cloudflare: Durable Object hibernation, accepted with ctx.acceptWebSocket.
const AssistantObject = CloudflareAgentObject(Assistant, {
  config: (env) => ...,
  live: { path: "/api/agent/live" },
});

// Rivet: the same live route, accepted through the control plane's gateway.
const AssistantActor = RivetAgentObject(Assistant, {
  live: { path: "/api/agent/live" },
});

// Node or a custom HTTP server: the direct socket route.
const live = agentWebSocketHandler(agent, { path: "/api/agent/live" });
```

The client is `agentWebSocketClient("wss://app.example/api/agent/live")`, and `resumableConversation` reconnects it from the newest entry id it saw in a snapshot. A plain request is answered 426; a fetch-only host that cannot hand over the socket answers 501. `CloudflareAgentObject` is the hibernating path: its sockets survive eviction and the Harness reopens on wake. `RivetAgentObject` serves the same route through the gateway; the actor stays awake while a socket is open, so there is no hibernation to survive, and reconnect is the restart path.

## CLI and MCP

Publish only calls that return once:

```ts
const cli = agentCli(ChatApi.clientHttp(url), {
  expose: ["Submit", "Submission.wait", "Entries.list"],
  headers,
});
const mcp = agentMcp(ChatApi.clientInProcess(agent), {
  expose: ["Submit", "Submission.status", "Entries.list"],
});
```

Both reject a stream tag at construction with a message naming the one-shot calls. CLI prints JSON; MCP returns an encoded error result rather than throwing. Do not add a second agent protocol for a terminal or an MCP host.

For a non-Effect client, `agentHttpApi(ChatApi, { agent, expose, provide })` from `/AgentHttpApi` maps the same one-shot calls to POST JSON endpoints and returns `{ handler, document, dispose }`, where `document` is the OpenAPI spec. It runs through the same in-process handlers, so middleware sees the HTTP headers and its `_tag` maps to the status. Streams stay on `AgentApi`.

## Give the agent tools

Pick the bridge that matches where the domain lives:

| Domain location                  | Bridge                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Same process (tests, one Worker) | `DomainAi.toToolkit(api, { expose })` → `Registry.fromToolkit({ toolkit, layer })`                                                   |
| Another Worker or a remote Api   | `RpcClient.make(api.group, { flatten: true })` → `Registry.fromRpcGroup({ apiName: api.apiName, group: api.group, client, expose })` |

Expose only the calls the agent needs; nothing is exposed by default. The agent is another client of the domain's published language: middleware, `decide`, and `validate` still run, and a rejection comes back as the tool's typed failure.

An agent can be another agent's tool through the same surface: `Registry.fromRpcGroup({ apiName: "Agent", group: AgentApi.group, client: AgentApi.clientInProcess(subAgent), expose })`. The agent client is callable by tag, which is the flat form the bridge consumes. A stream tag is rejected, because a tool cannot hold a stream open.

Pass the caller's authorization context with the submission, not from the process:

```ts
import * as DomainAi from "@alchemy.run/domain/Ai";

const { toolkit, layer } = DomainAi.toToolkit(CustomerApi, {
  expose: ["TransferMoney", "AccountSummary.get"],
  headers: Effect.map(CurrentSession, (session) => ({ authorization: `Bearer ${session.token}` })),
});
```

An agent turn has no `HttpServerRequest`; AgentApi does not persist an actor, so pass the caller's headers to the toolkit explicitly and record attribution in your own commit, keyed by the `commandId`.

## Conventions

- `Agent.define("Assistant", { ... })` is platform-free: models, registry, extensions, prompt sections. It imports pi-durable and effect, not Cloudflare.
- One definition, one host. Give a second definition its own host context, Durable Object, or actor; do not merge two `AgentHost` layers in one context.
- `AgentApi.api.ts` publishes the surface. The web imports this, never the Harness.
- The platform module owns the host: `CloudflareAgentPlatform` on Cloudflare, `RivetAgentPlatform` on Rivet, `MemoryAgentPlatform` in tests. It returns the conversation namespace; the Worker serves with `AgentApi.serve` and never names the class, binding, storage setting, or pool.
- `Session.ts` owns an app-owned object surface: `CloudflareAgentSession`, the WebSocket/HTTP surface, and the alarm. Prefer the platform form unless the app needs its own Durable Object class.
- The sandbox is one provider module: `E2B.workspace` or `Daytona.workspace` takes a base and a `SandboxPolicy` and returns `{ env, providers, cwd }`. The Worker yields `env`, the stack merges `providers`, and the definition takes `cwd`; swapping providers replaces that module, never the Worker or the definition.
- `web/Agent.ts` owns the client: `makeAgentChat` for live views and writes
  (or `makeAgentAtoms`/`ChatApi.clientHttp` for the lower-level tag form), a
  transcript store for paging, and typed `AgentFailure` rendering.
- One alarm owner. A Durable Object that hosts a domain model (`makeCallback`) must not also host the agent's `CloudflareHost`.
- Tests drive a real Harness with `MemoryHost()`; do not mock pi-durable.

## Choose the platform

Keep the Worker platform-free. `CloudflareAgentPlatform` and `RivetAgentPlatform` both yield the same conversation namespace in the Worker init, so only the platform module changes:

```ts
// src/worker.ts — the same handler on both platforms
export default class ChatWorker extends Cloudflare.Worker<ChatWorker>()(
  "ChatWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
    const Chat = Agent.define("Chat", chatOptions(models));
    const conversations = yield* ChatPlatform(Chat);

    return {
      fetch: AgentApi.serve(conversations, {
        conversationOf: conversationOf,
        path: "/api/agent",
      }),
    };
  }),
) {}
```

```ts
// platform.ts — the one line that changes
export const ChatPlatform = (Chat: AgentDefinition) =>
  CloudflareAgentPlatform(Chat, { api: {}, live: {} });

// or, on Rivet:
export class ChatActor extends Rivet.DurableObject<ChatActor>()("Chat") {}
export const ChatActorLive = ChatActor.make(
  { main: import.meta.url, handler: "ChatActorLive" },
  RivetAgentObject(Chat, chatOptions).pipe(Effect.provide(DefaultPool)),
);
export const ChatPlatform = (_definition: AgentDefinition) =>
  RivetAgentPlatform(ChatActor, ChatActorLive, {
    path: "/api/agent",
    livePath: "/api/agent/live",
  });
```

The Rivet actor module owns its config (`RivetAgentObject(Chat, { config: ... })`);
the Worker's definition is not forwarded into the actor.

`AgentApi.serve` runs the Api and its middleware in the Worker, forwards the live upgrade, and forwards app-owned object routes with a rebuilt native request; it never uses `HttpServerRequest.modify({ url })`, which the platform bridge drops. In tests, `MemoryAgentPlatform(Chat, options)` returns the same namespace over `MemoryHost`. `AgentApi.forward` is the raw proxy form when the object serves the Api.

A Worker that names sessions keeps the public URL shape in one value:

```ts
const routes = agentRoutes({
  prefix: "/api/sessions",
  pagePrefix: "/sessions",
  apiPath: "/api/agent",
  livePath: "/api/agent/live",
});

const conversationOf = (request: HttpServerRequest.HttpServerRequest) =>
  routes.conversationOf(request);
```

`routes.api(id)` and `routes.live(id)` are the client URLs, `routes.app(id, "/api/files")` is an app-owned object route, and `routes.sessionOf(request)` returns the id (or `None`) before `AgentApi.serve` sees it. The object's `AgentSession.environment` is the definition's `env` for that conversation; read it in an app-owned route instead of rebuilding a sandbox.

## Deploy on Cloudflare

The platform form is the default. The lower-level declaration form remains for an app that wants the namespace directly:

```ts
// src/worker.ts — the whole deployment
export default class ChatWorker extends Cloudflare.Worker<ChatWorker>()(
  "ChatWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
    const Chat = Agent.define("Chat", chatOptions(models));
    const conversations = yield* CloudflareAgent(Chat, { api: {}, live: {} });

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        return yield* conversations.getByName(conversationOf(request)).fetch(request);
      }),
    };
  }),
) {}
```

```ts
// alchemy.run.ts
export default Alchemy.Stack(
  "Chat",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const worker = yield* ChatWorker;
    return { url: worker.url.as<string>() };
  }),
);
```

No `className`, `binding`, migration, compatibility setting, or `env` type appears: the declaration names the Durable Object class after the definition, alchemy declares it with SQLite storage in the Worker's `exports` map, and `Models.fromConfig` binds each `Config` key as a Worker secret while the stack plans. The object id is the conversation id, so the app names the conversation and the host opens `root`. The model lock runs at plan time; there is no opt-out to forget. A Worker may yield several `CloudflareAgent` declarations (one conversation namespace each); each class is declared in the same `exports` map.

When another Worker must bind the agent by identity, declare a tag and build it with `agentDurableObject`. This is alchemy's cross-script Durable Object pattern: the host publishes the tag in `Deps`, a consumer calls `.from(Host)`, and no `env` namespace or `InferEnv` is written:

```ts
export class ChatAgent extends Cloudflare.DurableObject<ChatAgent, Cloudflare.DurableObjectShape>()(
  "ChatAgent",
) {}

export const ChatAgentLive = ChatAgent.make(
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }).pipe(
      Effect.orDie,
    );
    return yield* agentDurableObject(Agent.define("Chat", chatOptions(models)), {
      api: {},
      live: {},
    });
  }),
);

export class ChatWorker extends Cloudflare.Worker<ChatWorker, {}, ChatAgent>()("ChatWorker") {}

export default ChatWorker.make(
  { main: import.meta.url },
  Effect.gen(function* () {
    const chat = yield* ChatAgent.from(ChatWorker);
    return { fetch: Effect.die("route each request to chat.getByName(id).fetch(request)") };
  }).pipe(Effect.provide(ChatAgentLive)),
);
```

A consumer Worker binds the same namespace with `yield* ChatAgent.from(ChatWorker)`. Use the inline `CloudflareAgent` when nothing else needs the class identity; use the tag when it does.

`getByName(name, { locationHint })` mirrors alchemy's Durable Object namespace; `jurisdiction("eu")`, `get`, and `idFromName` are there too. The returned stub is a typed client: `stub.fetcher` works with any `AgentApiClass` (`ChatApi.clientFetcher(stub.fetcher, { path: stub.path })`), `stub.client` is the default `AgentApi` client, and `stub.root` resolves the object's root conversation.

An app that owns its Durable Object class (a `wrangler` deployment, a class extending the platform `DurableObject` base, a Workerd suite that runs the class directly) uses `CloudflareAgentObject`. It binds the class like any alchemy async Worker, but its `config` can be `Models.fromConfig(...)` directly; the factory builds the `ConfigProvider` over `env`, so the app does not read `env.OPENAI_API_KEY`. The Worker's `env` still declares the key, because the object constructor runs after the deploy has bound it.

## Telemetry

The RPC surface and the durable Harness trace separately by default. `agentApiHandler({ tracing })` installs the ambient tracer for the request; `agentTelemetry({ tracer, serviceName })` adapts that same Effect tracer to the Harness, so `pi.durable.submit`/`phase`/tool spans join the request's waterfall. Provide the tracer from alchemy's telemetry layer (`Cloudflare.Telemetry()`, `Axiom.Telemetry()`); do not build a second exporter in the agent.

## Test the agent

A story is the test, the way `Story.make(Model)` is for a domain: it opens a fresh in-process host, so there is no `it.layer`, no faux-provider stanza, and no transcript helper to copy.

```ts
import { AgentStory } from "@potion.run/pi-alchemy";

const Assistant = Agent.define("Assistant", {
  models: Agent.script([fauxAssistantMessage([fauxText("Hi Ada.")])]),
  agent: { model: { provider: "faux", modelId: "faux-1" } },
});

it.effect("replies", () =>
  AgentStory.make(Assistant)(
    AgentStory.given({ type: "write", entry: { kind: "app.note", data: { text: "history" } } }),
    AgentStory.when("hello"),
    AgentStory.replied("Hi Ada."),
    AgentStory.steps.then((transcript) => {
      expect(transcript.textOf(transcript.answer)).toBe("Hi Ada.");
    }),
  ),
);
```

`AgentStory.toolCalled`/`toolReplied` assert on tool results, `rejected(reason)` on a failed turn, and `steps.then` (never a top-level `then`: an ESM namespace with one is thenable) runs a custom assertion. Outside a story, `agent.ask(content)` returns the answer entry and `Transcript.textOf`/`toolResultOf`/`toolTextOf` read it.

`Agent.script([...])` is inspectable: `pending()`, `calls()`, and `assertExhausted` prove the script was consumed, instead of leaving a response for a turn the test did not expect. A custom host runs `HostConformance.hostConformance()` with the test runner it already uses. For crash/restart proof, a test-only `HostFailpointHandler` on an `AgentHostPlatform` defects at a `HostFailpointLocations` step, then the next activation over the same storage and alarm must recover; `test/AgentHostSeam.test.ts` is the reference.

Use `MemoryHost({ now, setTimer, readOnly })` for deterministic sleeps and viewer tests, and `MemoryAgentObject` + `memoryAgentSockets` to exercise `fetch`/`api`/`live` without Workerd. The default `MemoryHost()` behavior is unchanged; never reach into Harness internals to drive a clock.

## Verify

Before a deploy, run the model lock over the definition; it needs no host:

```ts
const problems = yield * Agent.verify(Assistant);
if (problems.length > 0) throw new Error(problems.map((p) => p.message).join("\n"));
```

```sh
pnpm check     # lint, format, typecheck, typed diagnostics, doc snippets and fences
pnpm test      # a real Harness through MemoryHost
pnpm build
```
