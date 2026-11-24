# cloudflare-object

The smallest Cloudflare deployment on this package: one `CloudflareAgentObject`
Durable Object and the published `AgentApi`, with no React, no custom protocol,
and no hand-written constructor ceremony.

```sh
pnpm install
pnpm test
```

`pnpm test` runs in real Workerd. It routes `AgentApi.clientHttp` through the Worker into
the Durable Object, writes one entry, evicts the object, and reads the entry
back from SQLite.

## Run it locally

`pnpm dev` needs Cloudflare credentials for alchemy and an OpenAI key for the
Worker secret:

```sh
OPENAI_API_KEY=... pnpm dev
```

Open the URL alchemy prints. The site is a placeholder; the agent's surface is
`/api/agent`, and `src/worker.ts` forwards every API request to the `demo`
conversation. A real app names the conversation from the URL or a session, and
keeps one object per conversation.

## What this proves

- `CloudflareAgentObject<Env>(Assistant, { config, fetch, live })` owns the
  constructor barrier, the session scope, the alarm delegation, and the default
  reset when the Harness fails. The app writes only `config`, `fetch`, and the
  optional live-read route.
- `live: { path: "/api/agent/live" }` accepts sockets with
  `ctx.acceptWebSocket`, so a connected live read survives Durable Object
  hibernation; the Harness and the RPC server rebuild on wake.
- `config(env)` builds models from the secret the preset bound
  (`Models.fromSecrets`) and keeps the definition's identity, so the object
  serves exactly one `Agent.define`.
- `CloudflareAgentWorker<AssistantObject>()` declares the SQLite-backed
  namespace, the `ASSISTANT` binding, the compatibility settings, the
  `OPENAI_API_KEY` secret, and the one `Cloudflare.Website.Vite` call.
  `CloudflareAgentEnv<typeof ObjectAgent>` types the Worker's `env`, so
  `env.ASSISTANT` is a `DurableObjectNamespace<AssistantObject>` without a cast.
- The transcript survives eviction because the Harness opened over the
  object's SQLite storage; a new instance resumes the same conversation.

## Where to look

- [`alchemy.run.ts`](./alchemy.run.ts) — the Worker, object namespace, secret,
  and site.
- [`src/agent.ts`](./src/agent.ts) — the one definition.
- [`src/object.ts`](./src/object.ts) — `CloudflareAgentObject` with the
  env-derived models and the published API.
- [`src/worker.ts`](./src/worker.ts) — the route to the conversation.
- [`src/env.ts`](./src/env.ts) — the env type derived from the stack.
- [`test/object.test.ts`](./test/object.test.ts) — Workerd, eviction, and
  SQLite recovery.

## Next

[`../cloudflare-chat`](../cloudflare-chat) adds the React client, live reads,
forks, scheduling, telemetry, and a presence socket. This example is the
smallest version of the same host.
