# domain-tools

An agent whose tools are a domain Api. The domain is a small `effect/ai`
toolkit: one call with a typed success and a typed failure. `Registry.fromToolkit`
turns it into pi-durable tools, so the model calls the domain through the same
schema and handler the rest of the app uses.

```sh
pnpm install
pnpm start
```

The output is:

```text
tool: {"plan":"pro","balance":42}
answer: ada@example.com is on the pro plan with a balance of 42.
```

The model is scripted, so this runs without an API key.

## What this proves

- `Registry.fromToolkit` exposes the toolkit's tools to the agent; only the
  tools in the toolkit become tools, and their schemas are the toolkit's.
- The toolkit's handler layer is provided where the agent runs. A handler's
  typed failure comes back to the model as a tool result instead of a throw.
- The tool result is a durable `pi.tool-result` entry in the same transcript
  as the answer.
- The domain is not the agent's storage. The agent calls the domain's Api; it
  never writes the domain's store.

## Where to look

- [`src/domain.ts`](./src/domain.ts) — the toolkit and its handlers. Replace it
  with `@alchemy.run/domain`'s `Ai.toToolkit(Api, { expose })` when the domain
  is a real `Domain` Api.
- [`src/agent.ts`](./src/agent.ts) — the bridge and the definition.
- [`src/main.ts`](./src/main.ts) — the host, `agent.ask`, and the tool result
  read with `Transcript.toolResultOf`/`toolTextOf`.
- [`test/agent.test.ts`](./test/agent.test.ts) — two `AgentStory` runs:
  `toolCalled`/`toolReplied` assert the domain call, `replied` the answer.

## The network form

`Registry.fromToolkit` is for a domain in the agent's process. When the agent
reaches the domain over a client, use `Registry.fromRpcGroup({ apiName, group,
client, expose })` instead; a stream call cannot become a tool, so it is rejected
at construction instead of being silently dropped.

## Next

[`../hello-agent`](../hello-agent) is the minimal host and client;
[`../cloudflare-chat`](../cloudflare-chat) is the full app.
