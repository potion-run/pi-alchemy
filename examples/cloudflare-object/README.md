# cloudflare-object

The smallest alchemy-first Cloudflare deployment on this package: one
`CloudflareAgent` declared inside a `Cloudflare.Worker`, with the published
`AgentApi`, hibernating live reads, and no hand-written Durable Object class.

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

- `CloudflareAgent(Agent.define(...), { api, live })` is the whole host: it
  declares the Durable Object class inside the Worker's init, and alchemy
  derives the class export, the namespace binding, and the SQLite migration
  from that one declaration. The app writes no `className`, `binding`, `main`
  binding map, migration list, `compatibility` block, or `env` type.
- `Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } })` reads the
  secret in the same init. Alchemy binds it as a Worker secret while it plans
  and re-reads it from the object's environment at runtime, so the app writes
  no secret plumbing.
- The model lock runs while the stack plans: a settings reference the
  configured catalog cannot resolve fails the deploy, not the first turn.
- `conversations.getByName(id).fetch(request)` is the routing surface — a
  namespace value from the init, not an `env` binding.

## Cross-worker binding

The inline declaration above is the one-file form: it returns the namespace the
Worker routes through. When a second Worker must bind the same agent by
identity, use alchemy's tagged Durable Object form instead of re-declaring an
`env` namespace:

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
- [`src/worker.ts`](./src/worker.ts) — the Worker class, the models from
  `Config`, and the `CloudflareAgent` declaration.
- [`src/agent.ts`](./src/agent.ts) — the one definition, platform-free.
- [`test/agent.test.ts`](./test/agent.test.ts) — the Api route over the
  in-memory host.

## Next

[`../cloudflare-chat`](../cloudflare-chat) adds the React client, live reads,
forks, scheduling, telemetry, and a presence socket. It hosts a Durable Object
class it owns, like alchemy's async Workers do.
