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
- `PiDurable(Assistant)` returns the typed handle. `ask` admits the input, waits
  for the durable submission, and returns the answer entry; `Transcript.textOf`
  reads its text.
- `Agent.script([...])` scripts the model, and the definition's `agent` sets the
  conversation's default model, so there is no faux-provider stanza and no
  `conversationCreated` hook.
- `AgentStory.make(Assistant)` is the whole test: a fresh Harness, one `when`,
  one `replied`.

## Where to look

- [`src/agent.ts`](./src/agent.ts) — the definition and its scripted model.
- [`src/main.ts`](./src/main.ts) — the host, the handle, and the one
  submit/wait/read flow.
- [`test/agent.test.ts`](./test/agent.test.ts) — one `AgentStory` run.

## Use a real model

The scripted provider is what makes `pnpm start` work without a key. Replace it
with a provider that has credentials, and point the conversation at one of that
provider's models:

```typescript
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { Agent } from "@potion.run/pi-alchemy";

const models = createModels();
models.setProvider(openaiProvider()); // reads OPENAI_API_KEY

const Assistant = Agent.define("Assistant", {
  models,
  agent: { model: { provider: "openai", modelId: "gpt-6-luna" } },
});
```

Run `Agent.verify(Assistant)` before deploying; it reports a model reference the
configured catalog does not ship instead of failing on the first run.

## Next

[`../cloudflare-chat`](../cloudflare-chat) is the full app: a Durable Object
host, the published `AgentApi`, a React client, alarms, scheduling, telemetry,
and subagents.
