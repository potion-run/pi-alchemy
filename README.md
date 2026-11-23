# `@potion.run/pi-alchemy`

pi-durable + alchemy: durable agents that survive the deploy that runs them.

Two halves, the same seam alchemy uses for its own integrations:

- **`PiDurable(options)`** — options in, typed handle out. Opens the conversation's
  Harness and returns `submit`, `submitTo`, `wait`, `entries`, `wake`,
  `resume`, `close`. Owns no process, no storage, no transport.
- **`AgentHost`** — the platform seam. `MemoryHost()` opens a Harness over
  `MemoryStorage`; `CloudflareHost(state)` opens it on the Durable Object that
  owns the conversation, over that object's SQLite storage, and
  `CloudflareAlarm(state, config)` arms its single alarm from `onWake`. The
  Rivet host opens it on an actor the same way when it lands.

## Status

`0.0.1` carries the seam plus six DX layers, each landing its own test:

- `MemoryHost()` and `CloudflareHost(state)` / `CloudflareAlarm(state, config)` —
  the process hosts;
- `Models.fromSecrets({ providers })` and `Models.validate({ models, settings })` from
  `/Models` (re-exported by `/ModelLock`; the root barrel exposes the same
  `Models`) — pi-ai models from the secrets alchemy provisioned (an unknown or
  OAuth-only provider is a typed failure, never a silent drop), plus the
  deploy-time model lock that rejects a settings reference pi-ai does not ship
  before deploying;
- `AgentWorker(name, options)` from `/AgentWorker` — the alchemy `Workers` preset
  that owns the Durable Object namespace binding, compatibility settings, and
  secrets. The binding is declared with `storage: "sqlite"`, so alchemy derives
  the SQLite class migration; the preset can also gate the deploy on
  `Models.validate`;
- `envOf(sandboxes)` from `/E2B` and `/Daytona` — the conversation's files and
  shell on one sandbox per conversation, paused and resumed with it;
- `Registry.fromToolkit(toolkit)` from `/Domain` — a `@alchemy.run/domain` Api
  (or any `effect/ai` toolkit) as the agent's tools, exposing only what the
  caller listed;
- `agentHttp(agent)` — submit, wait, and read over `effect/http`, failures
  mapped to `400`/`503` with the tag and its fix sentence.

Rivet actors are the remaining host follow-up. The Cloudflare host also has a
real-Workerd runtime test (`pnpm test:cloudflare`) and a Quint model of its
seam (`pnpm verify:seam`).

## Install

```sh
pnpm add @potion.run/pi-alchemy effect @earendil-works/pi-durable @earendil-works/chord
```

## Quick start

```typescript
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";

const models = createModels();
models.setProvider(openaiProvider()); // reads OPENAI_API_KEY

const program = Effect.gen(function* () {
  const agent = yield* PiDurable({ models });
  const submission = yield* agent.submit({
    type: "input",
    content: "What is the capital of France?",
  });
  const settled = yield* agent.wait(submission);

  if (settled.status !== "done" || settled.type !== "input") {
    return "no answer";
  }

  const answer = yield* agent.harness.commit(
    (tx) => tx.entry(AssistantEntry, settled.answer),
    BACKGROUND_CONTEXT,
  );

  return answer === undefined ? "nothing committed" : "answer committed";
}).pipe(Effect.provide(MemoryHost()));
```

The submission's answer is a value, not yet an entry; commit it in the same
place your app records state. `MemoryHost` keeps nothing across a restart —
swap it for `CloudflareHost` on a Durable Object, and the agent code above
stays the same.

## Example

[`examples/cloudflare-chat`](./examples/cloudflare-chat) is the
[`pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)
chat app ported to this package and alchemy: `AgentWorker` declares the
SQLite-backed Durable Object, `CloudflareHost` / `PiDurable` /
`CloudflareAlarm` host the agent, `effect/http-api` serves the session API,
and an `AtomHttpApi` mutation creates a session from the React client.

```sh
pnpm install
pnpm --dir examples/cloudflare-chat dev
```

## Why the barrel has no alchemy

The root entry carries no optional peer. Modules that reach a platform ship
from subpaths (`@potion.run/pi-alchemy/Cloudflare`, `/AgentWorker`, `/E2B`,
`/Daytona`, `/Domain`), so an Effect test that only needs `MemoryHost` never
installs alchemy, and alchemy never installs into a runtime-only consumer. Same
doctrine as alchemy's own optional-peer drivers.

## License

MIT. See [`NOTICE`](./NOTICE) for the vendored lint rules and the copied
release scripts.
