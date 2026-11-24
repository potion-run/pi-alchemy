# rivet-object

The smallest Rivet deployment on this package: one `RivetAgentObject` actor over
one `Agent.define`, with the published `AgentApi` and the gateway's live-read
socket.

```sh
pnpm install
pnpm test
```

`pnpm test` drives the actor record with alchemy's real
`makeDurableObjectState` over `node:sqlite`, so it needs neither a Rivet
control plane nor a pool. It submits one entry, reads it back, serves the app's
`fetch`, and runs the actor's alarm.

## What this proves

- `RivetAgentObject(Assistant, { live, methods, fetch })` owns the session, the
  actor's single alarm, and the live socket surface. The app supplies only its
  actor methods, its HTTP route, and the live path.
- The same shared `agentObject` that `CloudflareAgentObject` uses runs here;
  only the constructor shape changes. Hibernation is the `AgentLiveSockets`
  capability, not a Cloudflare branch.
- The config resolved in the actor's context keeps the definition's identity,
  so the actor serves exactly one `Agent.define`.
- The conversation is durable because the Harness opens over the actor's SQLite
  storage; a new activation reopens the same conversation.

## Deploying it

A real deployment wraps the record in `Rivet.DurableObject` (see
[`src/deploy.ts`](./src/deploy.ts)) and provides a pool (the control plane plus
the nodes that run the actor) to the stack:

```ts
import * as RivetDocker from "@alchemy.run/rivet/Docker";
import * as Layer from "effect/Layer";

const ControlPlane = RivetDocker.SwarmControlPlane("Rivet");
const Default = RivetDocker.SwarmPool("Default").pipe(Layer.provide(ControlPlane));
```

The pool is what needs Docker and a Rivet control plane; the agent itself is
the same record this example tests.

## Where to look

- [`src/agent.ts`](./src/agent.ts) — the one definition.
- [`src/object.ts`](./src/object.ts) — `RivetAgentObject` with the actor
  methods and the live route.
- [`src/deploy.ts`](./src/deploy.ts) — the `Rivet.DurableObject` declaration
  the actor class is deployed from.
- [`test/object.test.ts`](./test/object.test.ts) — the fake actor activation
  and the end-to-end calls.
