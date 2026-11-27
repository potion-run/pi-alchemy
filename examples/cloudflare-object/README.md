# cloudflare-object

The smallest alchemy-first Cloudflare deployment on this package: one
`CloudflareAgentPlatform` yielded inside a `Cloudflare.Worker`, with the
published `AgentApi`, hibernating live reads, and no hand-written Durable
Object class. Swap the platform import for `RivetAgentPlatform` and the Worker
handler does not change.

```sh
pnpm install
pnpm test
```

`pnpm test` drives the same definition through the in-memory object host, so it
needs no credentials and no model call. The deploy path — this exact inline
declaration running in real workerd — is proven at the package root by
`pnpm test:deploy`, which boots it through `@alchemy.run/test` in dev mode and
drives the Api and a live socket, with no credentials. Eviction and SQLite
recovery are covered by `pnpm test:cloudflare`, which hosts
`CloudflareAgentObject` in real Workerd.

## Run it locally

`pnpm dev` needs Cloudflare credentials for alchemy and an OpenAI key for the
Worker secret:

```sh
OPENAI_API_KEY=... pnpm dev
```

Open the URL alchemy prints. The agent's surface is `/api/agent`, the live-read
socket is `/api/agent/live`, and `src/worker.ts` forwards every request to the
`demo` conversation. A real app names the conversation from the URL or a
session, and keeps one object per conversation.

## What this proves

- `CloudflareAgentPlatform(Agent.define(...), { api, live })` is the platform:
  it declares the Durable Object class inside the Worker's init, and alchemy
  declares the class with SQLite storage in the Worker's `exports` map and
  derives the namespace binding from that one call. The app writes no
  `className`, `binding`, storage setting, `compatibility` block, or `env` type.
- `AgentApi.serve(conversations, { conversationOf, path })` is the Worker surface:
  the Api and its middleware run in the Worker, over a neutral namespace from
  the platform, not an `env` binding. The same handler runs with
  `MemoryAgentPlatform` in the test.
- `Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } })` reads the
  secret in the same init. Alchemy binds it as a Worker secret while it plans
  and re-reads it from the object's environment at runtime, so the app writes
  no secret plumbing.
- The model lock runs while the stack plans: a settings reference the
  configured catalog cannot resolve fails the deploy, not the first turn.
- The platform is the only agent-routing import; the definition, Api, client,
  and Worker handler are platform-free. The Worker class itself necessarily
  comes from `@alchemy.run/cloudflare`.

## Cross-worker binding

The platform form above is the one-file deployment: it declares the Durable
Object class and returns the namespace the Worker routes through. When a second
Worker must bind the same agent by identity, use alchemy's tagged Durable Object
form instead of re-declaring an `env` namespace:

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
```

The host Worker declares `ChatAgent` in its `Deps`, so a consumer can
`yield* ChatAgent.from(ChatWorker)` and call `getByName` with no `env` type,
no `Cloudflare.InferEnv`, and no second `Cloudflare.DurableObject`
declaration. `agentDurableObject` is exported from
`@potion.run/pi-alchemy/CloudflareAgent`; the same pattern is the
alchemy-standard cross-worker Durable Object binding.

## Where to look

- [`alchemy.run.ts`](./alchemy.run.ts) — the stack: one Worker, nothing else.
- [`src/agent.ts`](./src/agent.ts) — the one definition, platform-free.
- [`src/worker.ts`](./src/worker.ts) — the Worker class, the models from
  `Config`, and the forwarded conversation route.
- [`src/platform.ts`](./src/platform.ts) — the only Cloudflare-specific module:
  it declares the Durable Object class and returns the neutral namespace.
- [`test/agent.test.ts`](./test/agent.test.ts) — the same route over
  `MemoryAgentPlatform`.

## Next

[`../cloudflare-chat`](../cloudflare-chat) adds the React client, live reads,
forks, scheduling, telemetry, and a presence socket. It hosts a Durable Object
class it owns, like alchemy's async Workers do.
