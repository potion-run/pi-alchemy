# Deploying an agent on Cloudflare

One definition, two hosts. Pick the one that matches what you own.

| You own                      | Host                                                           | Use when                                                                                                 |
| ---------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| only the agent's definition  | `CloudflareAgent` inside a `Cloudflare.Worker` init            | the default: alchemy derives the class, the binding, and the migration                                   |
| a class another Worker binds | `Cloudflare.DurableObject` tag built with `agentDurableObject` | a second Worker needs `ChatAgent.from(Host)`, or the class identity must be importable by another script |
| the Durable Object class     | `CloudflareAgentObject` + a `Cloudflare.DurableObject` binding | the class extends the platform base, runs under `wrangler`, or is driven directly by a Workerd test      |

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
`className`, `binding`, `new_sqlite_classes` migration, `compatibility` block,
or `env` type. The object id is the conversation id: the app names the
conversation, and the host opens `root`.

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
out of the consumer's bundle, and no `env` namespace or `Cloudflare.InferEnv`
is written. The inline `CloudflareAgent` remains the one-file form when nothing
else needs the class identity.

## When you own the class

An app that must extend the platform's `DurableObject` base, run under
`wrangler`, or hand the class to a Workerd test keeps it and binds it like any
alchemy async Worker:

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

`CloudflareAgentSession(ctx, config)` opens the host, the Harness, and the
object's single alarm; `CloudflareAgentObject` wraps that ceremony in a class.
`CloudflareAgentObject`'s `config` can be `Models.fromConfig(...)` directly: the
factory builds a `ConfigProvider` over the object's `env`, so the app does not
read `env.OPENAI_API_KEY`. The Worker still declares the key in its `env` (as
the example above does); the object's resolver reads that binding. A function
`config: (env) => ...` remains for bindings that are not `Config` keys.
`CloudflareAgentObject` imports `alchemy/Runtime` for the provider reifier, so
install the `alchemy` optional peer next to `@alchemy.run/cloudflare`.

`fetch` is the app's own HTTP surface in alchemy's object-handler shape: an
`HttpEffect` that returns an `HttpServerResponse`, with `HttpServerRequest` and
the request scope in context, so a route can `yield*` the session's Harness
calls directly (the fence above shows one). The core answers a failed handler
the way alchemy's bridge does — an `HttpServerError`/`HttpBodyError` becomes its
response, a defect an empty 500 — and a streamed body keeps the request scope
until the body ends. The handler also receives the platform's web `request` and
the open `session` as arguments.

Resolving `Models.fromConfig` in a Worker's Construction phase is what makes
alchemy bind the key while the stack plans. Resolving it inside an object
constructor only reads the binding the Worker already declared, so the two
forms are not interchangeable: the constructor form still needs the `env` entry.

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
