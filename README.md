<div align="center">

# `@potion.run/pi-alchemy`

**Durable agents for the alchemy stack.**

pi-durable's Harness behind alchemy-shaped Effect layers, so an agent deploys
through the same `alchemy dev` and `alchemy deploy` loop as the rest of your
stack.

[![npm](https://img.shields.io/npm/v/@potion.run/pi-alchemy?style=flat-square)](https://www.npmjs.com/package/@potion.run/pi-alchemy)
[![license](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)

[Quick start](#quick-start) · [Examples](./examples) · [Docs](./docs) · [Glossary](./GLOSSARY.md)

</div>

---

## Quick start

A durable conversation is an ordinary Effect layer. `Agent.define` names the
agent, a host opens the Harness, and `PiDurable` hands back a typed handle:

```typescript docs/snippets/quick-start.ts
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { Agent, MemoryHost, PiDurable, Transcript } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";

const models = createModels();

models.setProvider(openaiProvider()); // reads OPENAI_API_KEY

const Assistant = Agent.define("Assistant", {
  models,
  // Every conversation this host opens starts on this model.
  agent: { model: { provider: "openai", modelId: "gpt-6-luna" } },
});

export const program = Effect.gen(function* () {
  const agent = yield* PiDurable(Assistant);
  const answer = yield* agent.ask("What is the capital of France?");

  return Transcript.textOf(answer) ?? "no answer";
}).pipe(Effect.provide(MemoryHost()));
```

Swap `MemoryHost()` for the Cloudflare object or the Rivet actor and the program
does not change. The conversation outlives the process that answered it.

`Agent.define` is optional: `PiDurable({ models })` still works. A definition
earns its place when the agent is hosted by more than one entry point, when a
host must prove it is serving the same agent, or when the conversation's
defaults belong with the agent.

## What you get

- **One seam, every host.** `PiDurable` reads the ambient `AgentHost` and owns
  no process, no storage, and no transport. A host opens storage, opens the one
  Harness, and closes it with its scope.
- **The Harness, not a wrapper.** Each call on the handle is one pi-durable call
  with a typed failure in front of it. `handle.harness` is the escape hatch for
  everything the handle does not wrap.
- **One published language.** `AgentApi` is a domain-shaped `Api` — the
  `@alchemy.run/domain` surface reimplemented over `effect/rpc`: one typed client
  over HTTP, a Durable Object `Fetcher`, or in process, with live reads on a
  hibernating WebSocket. Writes carry a `commandId`, so a retry with the same
  draft is the same submission and not a second one.
- **Tools from your domain.** `Registry.fromToolkit` and `Registry.fromRpcGroup`
  expose the calls you list, and the domain's middleware still runs.
- **Tests without credentials.** `Agent.script` replaces the model,
  `AgentStory` asserts on the committed transcript, and `MemoryAgentObject` runs
  the live surface in process.
- **Errors you can match.** Every failure is a `Schema.TaggedError` whose
  `message` says what happened, why, and the fix.

## One Worker, two platforms

The platform is a value yielded in the Worker init, not a declaration baked
into it. `CloudflareAgentPlatform` and `RivetAgentPlatform` both return the
neutral conversation namespace, and `AgentApi.serve` runs the Api and its
middleware in the Worker over that namespace:

```typescript docs/snippets/agent-platform.ts#worker
export class ChatWorker extends Cloudflare.Worker<ChatWorker>()(
  "ChatWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    // The only platform-specific line is where `ChatPlatform` comes from.
    const conversations = yield* ChatPlatform(Chat);

    return {
      fetch: AgentApi.serve(conversations, {
        conversationOf: () => "demo",
        path: "/api/agent",
      }),
    };
  }),
) {}
```

Only the platform module changes: it declares the Durable Object class on
Cloudflare, or exports the actor class and its live Layer on Rivet. The
definition, the Api, the client, and the Worker handler are the same. On Rivet
the actor resolves its models from the pool's environment in its `config`; the
Worker's definition is not forwarded into the actor. See
[`docs/cloudflare.md`](./docs/cloudflare.md#the-platform-form) for both
platform modules and the test platform.

## Install

```sh
pnpm add @potion.run/pi-alchemy effect @earendil-works/pi-durable @earendil-works/chord
```

The root entry carries no optional peer. Install the peer for a subpath you use:

```sh
pnpm add @alchemy.run/cloudflare                 # /CloudflareAgent
pnpm add alchemy                                 # /CloudflareAgentLive, /CloudflareAgentObject
pnpm add @alchemy.run/rivet                      # /Rivet
pnpm add @alchemy.run/rivet alchemy              # /RivetAgentObject, /RivetAgentWorker
pnpm add @alchemy.run/e2b alchemy                # /E2B
pnpm add @alchemy.run/daytona                    # /Daytona
pnpm add foldkit                                 # /AgentFoldkit
```

[`docs/reference.md`](./docs/reference.md) lists the peer for every subpath.

## Publish the conversation

The Harness is the source of truth; `AgentApi` is how a frontend reaches it. It
is a domain-shaped `Api` — the `@alchemy.run/domain` surface reimplemented over
`effect/rpc`: one typed client over any protocol, one server, and
middleware in front of both. A write carries a client-allocated `commandId`,
which becomes the submission's durable `requestId`, so a retry returns the first
result.

Declare the Api once with `AgentApi.make`, serve it with `agentApiHandler`, and
call it from anywhere:

```typescript docs/snippets/agent-client.ts#client
const client = yield* ChatApi.clientHttp("https://app.example/api/agent");

const call = { headers: { authorization: `Bearer ${token}` } };

const draft: SubmissionDraft = {
  type: "write",
  entry: { kind: "app.note", data: { text: "hello" } },
};

// Bind the conversation once; every call below leaves the id out.
const chat = client.conversation(conversationId);

// `commandId` becomes the submission's durable `requestId`: the same id is the
// same submission, not a second note.
const accepted = yield* chat.submit(draft, { commandId: crypto.randomUUID(), ...call });

// The first frame is the whole view; every later frame is Chord operations.
const frames = chat.watch({}, call);
const first = yield* frames.pipe(Stream.take(1), Stream.runHead);

const view =
  Option.isSome(first) && first.value.kind === "snapshot" ? first.value.view : undefined;

// Resolves from the durable record, so a reopen does not lose the answer.
const settled = yield* chat.wait(accepted.submissionId, call);

// One turn: submit and wait.
const answered = yield* chat.ask("hello", call);

// Create and fork are retry-safe with a `commandId`; without one, each call
// creates a new conversation.
const created = yield* client.CreateConversation({ commandId: crypto.randomUUID() }, call);

const forked = yield* client.ForkConversation(
  { conversationId, entryId, commandId: crypto.randomUUID() },
  call,
);

const info = yield* chat.get(call);
// `null` clears a field; an absent field leaves it as it is.
const configured = yield* chat.configure({ thinkingLevel: "high" }, call);
```

Middleware is an `RpcMiddleware.Service`, so its refusal is typed on both the
client and the server and runs before every handler. `AgentApi.subset` publishes
only the calls a surface needs. The [agent API guide](./docs/agent-api.md)
covers the server, the atoms client, frame folding, Foldkit, and the generated
CLI and MCP surfaces.

## Deploy it

`CloudflareAgentPlatform(definition, options)` declares the Durable Object class
inside a `Cloudflare.Worker` init and returns the conversation namespace, so
alchemy declares the class with SQLite storage in the Worker's `exports` map and
derives the namespace binding; `RivetAgentPlatform` is the same call on Rivet.
`CloudflareAgent(definition, options)` is the same declaration for a Worker that
will not swap platforms. The app writes no class export, binding, storage
setting, or `env` type. That is the whole deploy loop:

```sh
pnpm exec alchemy dev
pnpm exec alchemy deploy
```

[Deploying on Cloudflare](./docs/cloudflare.md) covers the tagged class another
Worker binds and the app-owned class.
[`examples/cloudflare-object`](./examples/cloudflare-object) is the runnable
version of the platform form.

## Test it

Tests drive the public API against a real Harness. `Agent.script` replaces the
model, `MemoryHost` opens the conversation in process, and `AgentStory` asserts
on the committed transcript, so the suite runs without a key.

[`examples/hello-agent`](./examples/hello-agent) is the smallest one. The
[testing guide](./docs/testing.md) covers scripted models, host conformance,
crash recovery, and the opt-in live sandbox suite.

## Agent skills

The tarball ships `skills/pi-alchemy/SKILL.md`, the wiring convention for a
coding agent. A consumer that uses
[`skills-npm`](https://github.com/antfu/skills-npm) gets it linked into their
agent's skills directory:

```sh
pnpm add -D skills-npm
pnpm exec skills-npm setup
```

`setup` appends `skills-npm` to the project's `prepare` script and runs the
first sync, so every later install re-links the skill. The CLI needs Node.js
22.20 or newer. Nothing is copied by hand, and this package has no
`postinstall`.

## Examples

The examples are a ladder. Each one adds a single axis:

- [`hello-agent`](./examples/hello-agent) — a definition, `MemoryHost`, one `ask`.
- [`domain-tools`](./examples/domain-tools) — a domain toolkit as the agent's tools.
- [`agent-mcp`](./examples/agent-mcp) — the same agent as MCP tools and a CLI.
- [`agent-of-agents`](./examples/agent-of-agents) — one agent's Api as another's tools.
- [`cloudflare-object`](./examples/cloudflare-object) — one declaration, deployed.
- [`cloudflare-chat`](./examples/cloudflare-chat) — a React chat app with alarms, telemetry,
  and subagents.
- [`cloudflare-foldkit-chat`](./examples/cloudflare-foldkit-chat) — the same app in Foldkit.
- [`coding-agent`](./examples/coding-agent) — a durable coding agent whose conversation owns an E2B sandbox.
- [`rivet-object`](./examples/rivet-object) — the shared object core behind `RivetAgentObject`.

The first four need no credentials. [`examples/README.md`](./examples/README.md) says
what each one proves and what it needs.

## Learn more

| To                                 | Read                                                                          |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| Look up a name or an export        | [`GLOSSARY.md`](./GLOSSARY.md) and [`docs/reference.md`](./docs/reference.md) |
| Publish and read a conversation    | [`docs/agent-api.md`](./docs/agent-api.md)                                    |
| Deploy an agent on Cloudflare      | [`docs/cloudflare.md`](./docs/cloudflare.md)                                  |
| Run tools in a sandbox             | [`docs/sandboxes.md`](./docs/sandboxes.md)                                    |
| Test an agent                      | [`docs/testing.md`](./docs/testing.md)                                        |
| See which upstream files it adapts | [`docs/upstream.md`](./docs/upstream.md)                                      |

## Status

`0.0.1`. The surface in [`docs/reference.md`](./docs/reference.md) is what this
version publishes. The package is pre-1.0, so a breaking change is possible; the
[changelog](./CHANGELOG.md) records each release.

## License

MIT. See [`NOTICE`](./NOTICE) for the vendored lint rules and the copied release
scripts.
