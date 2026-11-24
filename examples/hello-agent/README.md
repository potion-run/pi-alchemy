# hello-agent

The smallest `pi-alchemy` agent: one definition, one in-memory host, one durable
answer. It needs no API key and no deploy.

```sh
pnpm install
pnpm start
```

The output is:

```text
Hello from a durable agent.
```

## What this proves

- `Agent.define("Assistant", ...)` names the agent. The definition carries
  models, the registry, and the conversation defaults, but no platform import.
- `MemoryHost()` opens the conversation's Harness in this process and closes it
  when the scope ends.
- `PiDurable(Assistant)` returns the typed handle. `submit` admits the input,
  `wait` resolves from the durable submission record, and `entries` reads the
  transcript the run committed.
- `agentClientInProcess(agent)` reaches the same conversation through
  `AgentApi` without an HTTP round trip. The test covers it.
- The test uses `it.layer(MemoryHost(), { buildPerTest: true })`, so each test
  gets a fresh Harness instead of sharing entries.

## Where to look

- [`src/agent.ts`](./src/agent.ts) — the definition and its scripted model.
- [`src/main.ts`](./src/main.ts) — the host, the handle, and the one
  submit/wait/read flow.
- [`src/transcript.ts`](./src/transcript.ts) — reads the answer text from a
  committed `pi.assistant` entry.
- [`test/agent.test.ts`](./test/agent.test.ts) — the same public API with
  `MemoryHost`, plus the in-process client.

## Use a real model

The scripted provider is what makes `pnpm start` work without a key. Replace it
with a provider that has credentials, and point the conversation at one of that
provider's models:

```typescript
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { configure } from "@earendil-works/pi-durable";
import { Agent } from "@potion.run/pi-alchemy";

const models = createModels();
models.setProvider(openaiProvider()); // reads OPENAI_API_KEY

const Assistant = Agent.define("Assistant", {
  models,
  conversationCreated: (tx, conversation) =>
    configure(tx, conversation.id, {
      model: { provider: "openai", modelId: "gpt-6-luna" },
    }),
});
```

Run `Agent.verify(Assistant)` before deploying; it reports a model reference the
configured catalog does not ship instead of failing on the first run.

## Next

[`../cloudflare-chat`](../cloudflare-chat) is the full app: a Durable Object
host, the published `AgentApi`, a React client, alarms, scheduling, telemetry,
and subagents.
