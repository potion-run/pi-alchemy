# Deploying an agent on Cloudflare

One definition, two hosts. Pick the one that matches what you own.

| You own                     | Host                                                           | Use when                                                                                            |
| --------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| only the agent's definition | `CloudflareAgent` inside a `Cloudflare.Worker` init            | the default: alchemy derives the class, the binding, and the migration                              |
| the Durable Object class    | `CloudflareAgentObject` + a `Cloudflare.DurableObject` binding | the class extends the platform base, runs under `wrangler`, or is driven directly by a Workerd test |

## The alchemy declaration

The Worker's init is the deployment. `CloudflareAgent` declares the Durable
Object class inline and returns the conversation namespace:

```typescript
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Agent, Models } from "@potion.run/pi-alchemy";
import { CloudflareAgent } from "@potion.run/pi-alchemy/CloudflareAgent";

export default class ChatWorker extends Cloudflare.Worker<ChatWorker>()(
  "ChatWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
    const conversations = yield* CloudflareAgent(
      { name: "Chat", models },
      { api: { path: "/api/agent" }, live: { path: "/api/agent/live" } },
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        return yield* conversations.getByName(conversationOf(request)).fetch(request);
      }),
    };
  }),
) {}
```

`alchemy.run.ts` is the composition root:

```typescript
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import ChatWorker from "./src/worker.ts";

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

## When you own the class

An app that must extend the platform's `DurableObject` base, run under
`wrangler`, or hand the class to a Workerd test keeps it and binds it like any
alchemy async Worker:

```typescript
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

## Secrets and the model lock

`Models.fromConfig` accepts the same shapes alchemy's own packages accept for a
secret:

- an `env` key name (`"OPENAI_API_KEY"`): alchemy binds it while the stack
  plans and re-reads it from the object's environment at runtime;
- a literal `Redacted.make("…")`;
- a shared `Config.Redacted("…")`, so one key serves several hosts;
- any `Effect` resolving to a secret, e.g. another resource's output.

The deploy-time model lock runs while the stack plans and is folded out of the
deployed isolate, so a settings reference the configured catalog cannot resolve
fails the deploy rather than the first turn.

## Reach the agent

- **A browser** uses `AgentApi.clientHttp(url)`; live reads use
  `agentWebSocketClient(url)` and `resumableConversation`.
- **Another Worker** binds the agent's Worker (`env: { CHAT: worker }`), which
  `Cloudflare.InferEnv` types as a `Fetcher`, and builds a typed client with no
  URL and no CORS: `AgentApi.clientFetcher(env.CHAT, { path: "/api/agent" })`.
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
