# Deploying an agent on Cloudflare

One definition, two hosts. Pick the one that matches what you own.

| You own                      | Host                                                            | Use when                                                                                                 |
| ---------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| only the platform choice     | `CloudflareAgentPlatform` yielded in a `Cloudflare.Worker` init | the same Worker must also run on Rivet: swap the platform module, not the Worker                         |
| only the agent's definition  | `CloudflareAgent` inside a `Cloudflare.Worker` init             | the default: alchemy declares the class with SQLite storage and derives the binding                      |
| a class another Worker binds | `Cloudflare.DurableObject` tag built with `agentDurableObject`  | a second Worker needs `ChatAgent.from(Host)`, or the class identity must be importable by another script |
| the Durable Object class     | `CloudflareAgentObject` + a `Cloudflare.DurableObject` binding  | the class extends the platform base, runs under `wrangler`, or is driven directly by a Workerd test      |

## The platform form

When the same Worker must run on more than one infrastructure, yield the
platform instead of the declaration. A platform declares the host class (or
binds the actor), and returns the neutral conversation namespace:

```typescript docs/snippets/agent-platform.ts#worker
export class ChatWorker extends Cloudflare.Worker<ChatWorker>()(
  "ChatWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    // The only platform-specific line is where `ChatPlatform` comes from.
    const conversations = yield* ChatPlatform(Chat);

    return {
      fetch: AgentApi.serve(conversations, {
        conversationOf: () => "demo",
        path: "/api/agent",
      }),
    };
  }),
) {}
```

The platform module is the one line that changes per deployment. On
Cloudflare it declares the Durable Object class:

```typescript docs/snippets/agent-platform.ts#cloudflare
export const ChatPlatform: ChatPlatformOf = (definition) =>
  CloudflareAgentPlatform(definition, options);
```

On Rivet it exports the actor class and its live Layer, exactly as alchemy's
"declared and implemented separately" form does. The Layer is the `handler` the
pool loads on its nodes; the platform builds it and yields the tag's gateway
namespace. The actor implementation is the same definition and object options.
The actor resolves its models from the pool's environment in its `config`; the
Worker's definition is not forwarded into the actor, so secrets stay on the
pool.

```typescript docs/snippets/agent-platform.ts#rivet-actor
export class ChatActor extends Rivet.DurableObject<ChatActor>()("Chat") {}

export const ChatActorLive = ChatActor.make(
  { main: import.meta.url, handler: "ChatActorLive" },
  // The actor resolves its own models from the pool's environment; the
  // Worker's definition is not forwarded into the actor.
  RivetAgentObject(Chat, options).pipe(Effect.provide(DefaultPool)),
);
```

```typescript docs/snippets/agent-platform.ts#rivet
// The actor module owns its config; the Worker's definition is not forwarded.
// The parameter keeps the Worker's platform call identical on both hosts.
export const RivetChatPlatform: ChatPlatformOf = (_definition) =>
  RivetAgentPlatform(ChatActor, ChatActorLive, {
    path: "/api/agent",
    livePath: options.live.path,
  });
```

`AgentApi.serve` runs the Api and its middleware in the Worker, resolves the
conversation (`conversationOf`), and reaches it through the platform's remote
client. A Worker that serves named sessions passes `routes` from `agentRoutes`
instead: `AgentApi.serve` then owns the session parse, the Api route, the live
socket, the app-owned routes, and the 404 outside the session prefix, so the
Worker has no route table of its own. Live upgrades still forward to the
object's live route. `AgentApi.forward` is the raw proxy form for an app that
lets the object serve the Api; both share the same conversation lookup.

The object needs no Api route: `AgentApi.serve` reaches its flat remote methods
through the platform stub, and only the live route is forwarded. An app that
uses `AgentApi.forward` instead is proxying the whole request, so that form
still mounts the object's `api`. The remote surface is guarded by the Worker's
middleware; the object only exposes the internal RPC methods. A live upgrade
can be refused in the Worker with `AgentApi.serve(..., { authorizeUpgrade })`,
before the forward; the object's `live.authorizeUpgrade` still runs after it.
An app-owned object route (a workspace read, a presence route) is forwarded
with `AgentApi.serve(..., { forward })`, which returns the object-local path;
with `routes` the default is the parsed remainder, so only an explicit override
needs `forward`. The rewrite keeps the public request's query string unless the
returned path carries its own, so an app route that reads `?path=` still
receives it.

In tests, `MemoryAgentPlatform(definition, options)` returns the same namespace
over `MemoryHost`, so the same Worker handler runs without credentials:

```typescript docs/snippets/agent-platform.ts#memory
export const MemoryChatPlatform = (definition: AgentDefinition) =>
  MemoryAgentPlatform(definition, options);
```

The stack still differs, exactly as it does for `@alchemy.run/domain`: on
Cloudflare it registers `Cloudflare.providers()`; on Rivet it registers the
pool's providers beside `Rivet.providers()`. The Worker, the definition, the
Api, and the client do not.

## The alchemy declaration

The Worker's init is the deployment. `CloudflareAgent` declares the Durable
Object class inline and returns the conversation namespace:

```typescript docs/snippets/cloudflare-deploy.ts#worker
export class ChatWorker extends Cloudflare.Worker<ChatWorker>()(
  "ChatWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({
      providers: {
        // The key alchemy binds as a secret while it plans.
        openai: "OPENAI_API_KEY",
        // A secret already in hand, or a shared Config, is also accepted.
        anthropic: "ANTHROPIC_API_KEY",
      },
    });

    const conversations = yield* CloudflareAgent(
      { name: "Chat", models },
      { api: { path: "/api/agent" }, live: { path: "/api/agent/live" } },
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        // The object id is the conversation id.
        return yield* conversations
          .getByName(new URL(request.url, "http://worker").searchParams.get("session") ?? "demo")
          .fetch(request);
      }),
    };
  }),
) {}
```

`alchemy.run.ts` is the composition root:

```typescript docs/snippets/alchemy-run.ts
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import { ChatWorker } from "./cloudflare-deploy.ts";

export default Alchemy.Stack(
  "Chat",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const worker = yield* ChatWorker;

    return { url: worker.url.as<string>() };
  }),
);
```

Because the class is declared, the app writes no `main` binding map,
`className`, `binding`, storage setting, `compatibility` block, or `env` type.
The object id is the conversation id: the app names the conversation, and the
host opens `root`.

`CloudflareAgent` accepts a platform-free `Agent.define(...)` definition or the
options that name one (`{ name, models, registry, ... }`), so a test and the
deployment can share the same definition when that matters.

## Bind the class from another Worker

When a second Worker needs the same conversation namespace, the inline form is
not enough: an inline class has no identity another script can import. Declare
a tagged class and build it with `agentDurableObject`, then publish it in the
host Worker's `Deps`:

```typescript docs/snippets/cloudflare-agent-tag.ts#deployment
export class ChatAgent extends Cloudflare.DurableObject<ChatAgent, Cloudflare.DurableObjectShape>()(
  "ChatAgent",
) {}

export const ChatAgentLive = ChatAgent.make(
  Effect.gen(function* () {
    // Construction phase: `Config` binds the key while the stack plans, so the
    // object never reads `env.OPENAI_API_KEY`.
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }).pipe(
      Effect.orDie,
    );

    const definition = Agent.define("Chat", { models });

    return yield* agentDurableObject(definition, {
      api: { path: "/api/agent" },
      live: { path: "/api/agent/live" },
    });
  }),
);

/**
 * The host Worker publishes `ChatAgent` in its `Deps` type, which is what makes
 * `ChatAgent.from(ChatWorker)` type-check in another script.
 */
export class ChatWorker extends Cloudflare.Worker<ChatWorker, {}, ChatAgent>()("ChatWorker") {}

export default ChatWorker.make(
  { main: import.meta.url },
  Effect.gen(function* () {
    const chat = yield* ChatAgent.from(ChatWorker);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        return yield* chat.getByName("demo").fetch(request);
      }),
    };
  }).pipe(Effect.provide(ChatAgentLive)),
);
```

The consumer Worker imports only the tag and the host:

```typescript docs/snippets/cloudflare-agent-tag.ts#consumer
export const consumer = (host: typeof ChatWorker) =>
  Effect.gen(function* () {
    const chat = yield* ChatAgent.from(host);

    return chat.getByName("demo");
  });
```

`getByName` takes alchemy's placement options (`{ locationHint }`), and the
namespace supports `jurisdiction("eu")` for residency. The stub is a typed
client too: `stub.fetcher` works with any `AgentApiClass`, `stub.client` is the
default `AgentApi` client, and `stub.root` resolves the object's root
conversation. The declaration must serve `AgentApi` (`api: {}` or a path),
otherwise the stub answers 404.

```typescript docs/snippets/cloudflare-agent-tag.ts#client
export const typedConversation = (conversations: CloudflareAgentNamespace, name: string) =>
  Effect.gen(function* () {
    const stub = conversations.getByName(name);
    const client = yield* stub.client;
    const root = yield* stub.root;

    return { client, root };
  });
```

This is alchemy's documented cross-worker Durable Object binding. The host's
`Deps` entry is what makes `.from` type-check, the implementation Layer stays
out of the consumer's bundle, no `env` namespace or `Cloudflare.InferEnv` is
written, and alchemy deploys the host before the consumer. The inline
`CloudflareAgent` remains the one-file form when nothing else needs the class
identity.

## When you own the class

The Durable Object ceremony is one class factory; the app writes only the HTTP
surface and, optionally, a `Config` effect. `CloudflareAgentObject` builds a
`ConfigProvider` over the object's `env`, so `Models.fromConfig` reads the
secret without the app touching `env.OPENAI_API_KEY`:

```typescript docs/snippets/cloudflare-object.ts#object
export class AssistantObject extends CloudflareAgentObject<AgentEnv>(Assistant, {
  config: Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }).pipe(
    Effect.map((models) => ({ ...Assistant.config, models })),
  ),
  api: { path: "/api/agent" },
  // The app's own routes are alchemy's object handler: an `HttpEffect` that
  // returns an `HttpServerResponse`, with `HttpServerRequest` in context.
  fetch: () =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      return HttpServerResponse.text(`The app served ${request.url}`);
    }),
  // Optional: hibernating live reads, authorized before the socket is accepted.
  live: {
    path: "/api/agent/live",
    authorizeUpgrade: verifyOriginOrCookie,
  },
}) {}
```

The Worker still declares that key in its `env` (for example
`OPENAI_API_KEY: Config.Redacted(...)`); the object's resolver reads the binding
the Worker already deployed. Resolving `Models.fromConfig` in the Worker's
Construction phase is what creates the binding automatically. A function
`config: (env) => ...` is still accepted when the app needs a binding that is
not a `Config` key. `CloudflareAgentObject` imports `alchemy/Runtime` for the
provider reifier, so install the `alchemy` optional peer next to
`@alchemy.run/cloudflare`.

The constructor opens the host and arms the object's single alarm; `alarm()`
delegates to the session, and a failed Harness calls `ctx.abort` unless
`onHarnessClosed` replaces it; the hook runs for both `closed` and `failed`,
and a throw falls back to the default.

The same factory exposes the flat remote surface as promise methods:
`agentSubmit`, `agentCreateConversation`, `agentGet`, `agentEntries`, and the
rest of `AgentRemoteRpc`. A one-shot returns its value or an encoded failure;
a watch returns alchemy's stream envelope. Workers RPC only serves methods on a
class that extends `cloudflare:workers`'s `DurableObject`, which this
platform-neutral factory deliberately does not; an app that owns the class and
needs a Worker's `AgentApi.serve` forwards these methods from a thin
`DurableObject` subclass. Bind that class with
`Cloudflare.DurableObject<Session>`, then pass the binding to
`cloudflareAgentObjectConversations(SESSIONS, { path, livePath })`: alchemy's
proxy decodes the envelope methods, and the returned namespace is what
`AgentApi.serve` consumes. An app that only needs the object's own Api keeps
`api: {}` and needs no remote methods.

`fetch` is the app's own HTTP surface in alchemy's object-handler shape: an
`HttpEffect` that returns an `HttpServerResponse`, with `HttpServerRequest` and
the request scope in context, so a route can `yield*` the session's Harness
calls directly (the `#object` fence above shows one). The core answers a failed
handler the way alchemy's bridge does — an `HttpServerError`/`HttpBodyError`
becomes its response, a defect an empty 500 — and a streamed body keeps the
request scope until the body ends. The handler also receives the platform's web
`request` and the open `session` as arguments.

The class is then bound like any alchemy async Worker:

```typescript docs/snippets/cloudflare-owned-class.ts#owned-class
export const Chat = Cloudflare.Website.Vite("Chat", {
  main: "./src/worker.ts",
  env: {
    SESSIONS: Cloudflare.DurableObject<Session>("Session", { className: "Session" }),
    OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY"),
  },
});

export type AgentEnv = Cloudflare.InferEnv<typeof Chat>;
```

`CloudflareAgentSession(ctx, config)` is the same ceremony without the factory,
for a class the app writes itself:

```typescript no-check extends the cloudflare:workers DurableObject base, which this Node project cannot typecheck
export class Session extends DurableObject<Env> {
  readonly #session = this.ctx.blockConcurrencyWhile(() =>
    Effect.runPromise(
      CloudflareAgentSession(this.ctx, Assistant).pipe(Scope.provide(Scope.makeUnsafe())),
    ),
  );

  async alarm() {
    await Effect.runPromise((await this.#session).alarm);
  }
}
```

### An app-owned socket

`socketHandlers` covers a channel whose handlers are module-scope. A hub that
restores its sockets from the object's `ctx` after a wake is built per
instance, so it extends the class the factory returns:

```typescript docs/snippets/cloudflare-object.ts#owned-sockets
/**
 * An app-owned socket surface is built per instance, because a woken object
 * restores the sockets it already accepted from `ctx`. Extend the class the
 * factory returns: the agent's live transport ignores the sockets it did not
 * accept, so the two protocols share one dispatch.
 */
export class AssistantWithPresence extends AssistantObject {
  readonly #presence: Presence;

  constructor(ctx: CloudflareAgentObjectContext, env: AgentEnv) {
    super(ctx, env);
    this.#presence = presenceOf(ctx);
  }

  // oxlint-disable-next-line effecttsgo/async-function -- the platform's socket handler is promise-based; this override must return what the base class returns.
  override async webSocketMessage(
    socket: RawWebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    await super.webSocketMessage(socket, message);

    if (this.#presence.owns(socket)) this.#presence.message(socket, message);
  }
}
```

The agent's live transport ignores sockets it did not accept, so the two
protocols share the object's `webSocketMessage`/`Close`/`Error` and the app
dispatches only its own. The Api's middleware still guards every call after the
handshake, and `authorizeUpgrade` refuses the live handshake before a socket is
accepted.

Keep one path rewrite in the Worker. `AgentObjectApiOptions.path` and
`HibernatingAgentLiveOptions.path` match exactly (no path parameters), so the
Worker that names the conversation rewrites its public path —
`/api/sessions/<id>/api/agent` to `/api/agent` — and the object never parses a
session id.

## Secrets and the model lock

`Models.fromConfig` accepts the same shapes alchemy's own packages accept for a
secret:

- an `env` key name (`"OPENAI_API_KEY"`): alchemy binds it while the stack
  plans and re-reads it from the object's environment at runtime when the read
  happens in a Worker's Construction phase; a resolver that runs inside an
  app-owned object only reads the binding the Worker already declares;
- a literal `Redacted.make("…")`;
- a shared `Config.Redacted("…")`, so one key serves several hosts;
- any `Effect` resolving to a secret, e.g. another resource's output.

The deploy-time model lock runs while the stack plans and is folded out of the
deployed isolate, so a settings reference the configured catalog cannot resolve
fails the deploy rather than the first turn.

## Reach the agent

- **A browser** uses `AgentApi.clientHttp(url)` for writes and one-shot calls;
  live reads use `agentWebSocketClient(url)` and `resumableConversation`.
  `makeAgentChat(api, httpProtocol, { liveClient: agentWebSocketClient(liveUrl) })`
  keeps the write/query atoms on HTTP while `conversations`, `activity`, and
  `conversation(id).view` ride the hibernating socket
  (`agentWebSocketClient` ships from `@potion.run/pi-alchemy/AgentWebSocket`);
  pass `retryTransientErrors: true` so a dropped live read redials instead of
  staying failed. A view only holds its window; `makeTranscriptStore(loadPage)`
  keeps the whole transcript the client has seen, pages earlier history, and
  reports the ranges a reconnect left missing — give it a loader over
  `client.conversation(id).entries`:

```typescript docs/snippets/agent-frames.ts#transcript
/**
 * A live view only holds its window. The store keeps the whole transcript the
 * client has seen, pages earlier history on demand, and reports the ranges a
 * reconnect left missing.
 */
export const transcript = makeTranscriptStore(fetchHistory);

export const items = transcript.merge(1, liveView).items;
```

- **Another Worker** either binds the tag (`yield* ChatAgent.from(ChatWorker)`)
  when both are in one stack, or binds the agent's Worker as a service
  (`env: { CHAT: worker }`, typed by `Cloudflare.InferEnv` as a `Fetcher`) and
  builds a typed client with no URL and no CORS:
  `AgentApi.clientFetcher(env.CHAT, { path: "/api/agent" })`. Both reach the
  same published Api; the tag is for the Durable Object namespace, the service
  binding is for the Worker's HTTP surface.
- **An in-process host** (a Lambda, a Node server, a Durable Object's own
  `fetch`) mounts the published Api as an `HttpEffect`:
  `yield* AgentApi.fetch(agent, { path: "/api/agent" })`.
- **A CLI, an MCP client, or another agent** uses the same `AgentApi` over one
  of those transports; nothing hand-writes the wire protocol.

## Test it

- `AgentStory` opens a fresh in-memory host and asserts the transcript; it is
  the smallest rung and needs no credentials.
- `MemoryAgentObject` runs the same object ceremony over `MemoryHost`, so
  `api`, `live`, and the failed-Harness policy are normal tests.
- `pnpm test:deploy` boots the fixture stack in local workerd through
  `@alchemy.run/test` — no credentials — and drives the published Api and a live
  socket; `pnpm test:deploy:live` runs the same assertions against a real
  account.

## Layout

`alchemy.run.ts` is the composition root; `src/agent.ts` holds the definition,
`src/worker.ts` the Worker and its declaration, and `test/` the suite. That is
alchemy's own file layout: one file per resource or layer, composed in
`alchemy.run.ts`.
