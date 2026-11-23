# `@potion.run/pi-alchemy`

pi-durable + alchemy: durable agents that survive the deploy that runs them.

Two halves, the same seam alchemy uses for its own integrations:

- **`PiDurable(options)`** — options in, typed handle out. Opens the conversation's
  Harness and returns `submit`, `wait`, `entries`, `wake`, `resume`, `close`.
  Owns no process, no storage, no transport.
- **`AgentHost`** — the platform seam. `MemoryHost()` opens a Harness over
  `MemoryStorage`; the Cloudflare and Rivet hosts open it on the object that owns
  the conversation and arm that object's alarm.

## Status

`0.0.1` is the foundation: the seam, the memory host, and the test that proves
two callers share one conversation. Cloudflare Durable Objects, Rivet actors,
`@alchemy.run/domain` tools, and the sandbox environment land as their own
layers; the public shape above does not change when they do.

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
swap it for a durable host when one lands, and everything above stays the same.

## Why the barrel has no alchemy

The root entry carries no optional peer. Hosts ship from subpaths
(`@potion.run/pi-alchemy/Cloudflare`), so an Effect test that only needs
`MemoryHost` never installs alchemy, and alchemy never installs into a
runtime-only consumer. Same doctrine as alchemy's own optional-peer drivers.

## License

MIT. See [`NOTICE`](./NOTICE) for the vendored lint rules and the copied
release scripts.
