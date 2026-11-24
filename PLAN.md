# Agent definition plan (handover)

Status: core (Phases 1–3), DX-1–DX-10, and Phase 4 are implemented and green.
DX-5's object factory and multi-class Worker preset are both delivered, and
DX-9 now has both a direct socket route and a Cloudflare-hibernating transport
adapted from alchemy. This file remains the handover artifact.

Audience: the next coding agent. Read `AGENTS.md` first — it is the repository law and this plan assumes it. Then read `README.md`, `src/AgentHost.ts`, `src/PiDurable.ts`, `src/MemoryHost.ts`, `src/Cloudflare.ts`, and the tests named below.

Goal: give `@potion.run/pi-alchemy` an `@alchemy.run/domain`-shaped front — a named, reusable agent definition that can be hosted by any `AgentHost` — without turning hosts into a provider registry. Add a Rivet host only after the core lands and only with owner sign-off.

---

## 1. Context

The package has two halves today:

- **`PiDurable(options)`** (`src/PiDurable.ts`) reads the ambient `AgentHost`, acquires the conversation's Harness, and returns an `AgentHandle`. It owns no process, storage, or transport.
- **Hosts** (`src/MemoryHost.ts`, `src/Cloudflare.ts`) provide `AgentHost` (`src/AgentHost.ts`). A host opens storage, wires `onWake`, and closes the Harness when its scope closes. `AgentHostKind` already lists `"memory" | "cloudflare" | "rivet"`, but `Rivet` is not implemented.

What is missing compared with `@alchemy.run/domain`:

- Domain has `Domain.Model("Bank", { ... })` and `Bank.layer(handlers)`; the hosted model is a named value that can be tested and deployed. This package has only inline options passed to `PiDurable` at every call site.
- Domain swaps infrastructure with one platform layer: `DomainCloudflare.layerDurableObjects()` vs `Domain.InMemory`. This package already swaps hosts with one layer (`MemoryHost()` vs `CloudflareHost(state)`), but there is no named definition to anchor that swap.
- Hosts silently ignore a second, different config because `acquire` returns the memoized `RunningAgent` before reading `config`. That contradicts the repo's "no silent drops" invariant.

The design was agreed in discussion but not written into code. This document is the full plan.

## 2. Goals

1. Add `Agent.define(name, options)` — a named, platform-free definition with one normalized `AgentConfig`.
2. Let `PiDurable` accept either a definition or the current plain options. Existing code keeps working.
3. Add `Agent.layer(definition)` and an `AgentRuntime` service for init-time acquisition, mirroring `Bank.layer(...)`.
4. Make "one definition, one host" enforceable: a host rejects a second, different definition with a typed failure.
5. Keep host selection a `Layer.provide`, never a `provider` option.
6. Keep `@alchemy.run/domain` out of the root dependency graph. Its `Ai.toToolkit` bridge remains the supported integration point.
7. Prove the design with faux-model tests and, if cheap, by migrating `examples/cloudflare-chat`.

## 3. Non-goals

- No `PiDurable({ provider: "rivet" })` registry. Platform-specific constructor inputs (`ctx`, actor, nothing) and deploy declarations differ; hiding that would break the optional-peer layout and the one-alarm-owner invariant.
- No hosting of an agent inside a `Domain.Model`/`Domain.Platform`. Domain's platform is an event-sourcing storage seam; `AgentHost` is a process seam. Combining them duplicates the durable log and creates two alarm owners on one object.
- No keyed `AgentHost<Name>` service in this plan. Multiple definitions in one process use separate host contexts. Keying the host is a later extension only if local multi-agent ergonomics require it.
- No public `AgentStory` DSL. Domain's `Story` is coupled to aggregates/commands/events and its order exploration has no agent analog. Use `MemoryHost` + pi-ai's faux provider; add a plain `test/agent-support.ts` helper only if repetition demands it.
- No version bump or publish. Both need owner sign-off.

## 4. Proposed public API

### 4.1 Definition

**`src/Agent.ts`** (new)

```ts
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type { AgentConfig, AgentDefinitionRef, AgentHost } from "./AgentHost.ts";
import type { AgentStartError } from "./Errors.ts";
import { PiDurable, toAgentConfig, type AgentHandle, type PiDurableOptions } from "./PiDurable.ts";

export interface AgentDefinition<Name extends string = string> {
  readonly kind: "AgentDefinition";
  readonly agentName: Name;
  /** Unique per `Agent.define` call; hosts compare this, never the config object. */
  readonly definitionId: symbol;
  /** The normalized config, with `definition` set so hosts can compare identity. */
  readonly config: AgentConfig;
}

export const define = <const Name extends string>(
  name: Name,
  options: PiDurableOptions,
): AgentDefinition<Name> => {
  const definitionId = Symbol(`@potion.run/pi-alchemy/Agent/${name}`);
  const definition: AgentDefinitionRef = { agentName: name, definitionId };

  return {
    kind: "AgentDefinition",
    agentName: name,
    definitionId,
    config: { ...toAgentConfig(options), definition },
  };
};

export const isAgentDefinition = <Name extends string>(
  input: PiDurableOptions | AgentDefinition<Name>,
): input is AgentDefinition<Name> => "kind" in input && input.kind === "AgentDefinition";

/** The acquired agent, available after the layer is built. One per host. */
export class AgentRuntime extends Context.Service<AgentRuntime, AgentHandle>()(
  "@potion.run/pi-alchemy/AgentRuntime",
) {}

/** Acquire the definition once for the layer's lifetime and expose its handle. */
export const layer = <Name extends string>(
  definition: AgentDefinition<Name>,
): Layer.Layer<AgentRuntime, AgentStartError, AgentHost> =>
  Layer.effect(AgentRuntime, PiDurable(definition));
```

Naming decision: `Agent.define`, not `Agent.Model`. `models` already means LLM providers in this package; `Model` would be ambiguous.

Phase 2 widens this layer's error to `AgentStartError | AgentHostConflict` once `acquire` can reject a conflicting definition.

`AgentRuntime` is one service per context. That is correct for the common case — one host, one conversation, one process. Multiple definitions in one process use `PiDurable(definition)` with one host context each (see §5.3).

### 4.2 `PiDurable` overload

```ts
export const PiDurable = (
  input: PiDurableOptions | AgentDefinition,
): Effect.Effect<AgentHandle, AgentStartError, AgentHost> =>
  Effect.gen(function* () {
    const host = yield* AgentHost;
    const config = isAgentDefinition(input) ? input.config : toAgentConfig(input);
    const { harness, conversation } = yield* host.acquire(config);
    // ...unchanged body...
  });
```

`PiDurable(def)` uses the pre-normalized config; `PiDurable({ ... })` normalizes as it does today. Both are the same handle behavior. Phase 2 widens the error type to `AgentStartError | AgentHostConflict`.

### 4.3 Host usage

Hosts do not change shape. Only the composition changes:

```ts
// memory / tests
Agent.layer(Assistant).pipe(Layer.provide(MemoryHost()));

// Cloudflare Durable Object
Agent.layer(Assistant).pipe(Layer.provide(CloudflareHost(ctx)));

// future Rivet actor
Agent.layer(Assistant).pipe(Layer.provide(RivetHost(actor)));
```

For Cloudflare's object ceremony, keep the existing session helper but let it accept a definition:

```ts
CloudflareAgentSession(ctx, Assistant); // AgentDefinition | AgentConfig
CloudflareAlarm(ctx, Assistant);
```

Deploy presets stay platform-specific: `CloudflareAgentWorker` for Cloudflare, a future Rivet preset for Rivet. The definition never imports either.

## 5. Design decisions

### 5.1 Layer swap, not a provider option

The swap point is exactly one `Layer.provide`:

```ts
const AssistantLive = Agent.layer(Assistant).pipe(Layer.provide(CloudflareHost(ctx)));
```

Why not `PiDurable({ provider: "rivet" })`:

- Host constructors differ (`MemoryHost()`, `CloudflareHost(ctx)`, `RivetHost(actor)`); a provider field forces a union or existential into the root type.
- Deploy declarations differ (`AgentWorker` vs a Rivet preset).
- It hides process/alarm ownership, the invariant this package exists to protect.
- It pulls optional peers into the barrel, violating the package's optional-peer doctrine.
- `@alchemy.run/domain` itself does not do this: platform is a layer.

### 5.2 Identity and conflict policy

A host opens one Harness. `HarnessOptions.registry`, `settings`, and `models` are Harness-wide, so two different definitions cannot share one Harness.

Add an optional reference to `AgentConfig`:

```ts
// src/AgentHost.ts
export interface AgentDefinitionRef {
  readonly agentName: string;
  readonly definitionId: symbol;
}

export interface AgentConfig {
  // ...existing fields...
  /** Present when the caller passed an `AgentDefinition`; hosts use it to reject a second, different definition. */
  readonly definition?: AgentDefinitionRef;
}
```

Rules for `acquire`:

- First successful acquire stores `config.definition`.
- Later acquire with a different `definitionId` fails with `AgentHostConflict`.
- Mixing a named definition and anonymous plain options on one host also fails. That is a caller bug; failing is better than silently dropping the second config.
- Anonymous + anonymous keeps the legacy first-wins behavior, because there is no identity to compare. Document this as legacy; do not deep-compare `Models`, registry, functions, or schemas.

Do not compare config values. `models`, `registry`, and callbacks are objects/functions without a meaningful structural equality here.

### 5.3 Multiple agents

Three distinct cases:

| Want                                         | Hosts            | Mechanism                                                                                                                  |
| -------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Many chats of one agent                      | 1                | `agent.createConversation`, `agent.submitTo`, `forkConversation`                                                           |
| Different personas, same installed tools     | 1                | per-conversation `configure` / `conversationCreated`: model, thinking, extension selection, tool filter, instructions, cwd |
| Different registries / settings / model sets | 1 per definition | one definition, one Harness, one host/process                                                                              |

Important: `registry` and `settings` are Harness-wide; per-conversation `AgentState` can only select/filter what is installed. Different tools = different definition.

Multiple definitions in one process (Node/Rivet, tests) use separate host scopes:

```ts
Effect.scoped(
  Effect.gen(function* () {
    const supportHost = yield* Layer.build(MemoryHost());
    const reviewHost = yield* Layer.build(MemoryHost());

    const support = yield* PiDurable(Support).pipe(Effect.provideContext(supportHost));
    const reviewer = yield* PiDurable(Reviewer).pipe(Effect.provideContext(reviewHost));

    yield* support.submit({ type: "input", content: "..." });
    yield* reviewer.submit({ type: "input", content: "..." });
  }),
);
```

Do not merge two `AgentHost` layers in one context; the tag is unkeyed and one would shadow the other. `Layer.build` + `Effect.provideContext` gives each definition its own host.

On Cloudflare, one Durable Object has one storage and one alarm, so one definition per object. Two definitions = two classes/objects.

## 6. Reuse and composition with `@alchemy.run/domain`

### 6.1 What cannot be reused

- `Domain.Platform` is `(model: HostedModel) => Effect<ModelHost>` — event-sourced storage for aggregates, views, streams, policies. `AgentHost` is `acquire`/`arm` — a process seam. They are not interchangeable.
- `Domain.Model` hosts a kernel of aggregates/views/policies, not a pi-durable Harness. Hosting the Harness inside an aggregate duplicates the durable log and puts two alarm owners on one object.
- `Domain.InMemory` implements `Platform`, not `AgentHost`.
- `Domain.Story` drives commands/events over a `Model`; it cannot run an agent unless the agent is modeled as a domain aggregate, which is the duplication above.

### 6.2 What can be reused

- `Domain.Ai.toToolkit(api, { expose })` → `Registry.fromToolkit` in `src/Domain.ts` is already the supported bridge. Keep it.
- `Domain.Ai.toToolkit({ headers })` carries caller authorization into the domain's middleware.
- `Registry.fromRpcGroup` for a domain reached over a network client.
- `AgentApi` already mirrors domain's Api conventions (`commandId`, streams, paged reads, one typed error). Do not import `Domain.Api`; it is tied to a `Model`.

The intended architecture is side-by-side:

```text
Frontend ── AgentApi ──> Agent host (DO / actor) ── tools ──> Domain Api ──> Domain host (its own DO)
          └───────────── Domain Api (business reads/writes) ─────────────────────────┘
```

If an integration module is ever added, `@alchemy.run/domain` must be an optional peer and ship from a subpath, never the root barrel.

## 7. Implementation phases

### Phase 0 — confirm before coding

1. Name `Agent.define` (recommended) vs `Agent.Model`.
2. Keep both `Agent.layer`/`AgentRuntime` and `PiDurable(definition)` (recommended).
3. Strict conflict rule from §5.2, including named-vs-anonymous (recommended).
4. Rivet is Phase 4 and needs owner sign-off under `AGENTS.md`.

If the owner disagrees with any recommendation, adjust this document before starting.

### Phase 1 — definition front, no host behavior change

Files:

- **`src/AgentHost.ts`**
  - Add `AgentDefinitionRef`.
  - Add `definition?: AgentDefinitionRef` to `AgentConfig`.
  - Add a shared `definitionConflict(hosted, asked)` helper returning `Option<AgentHostConflict>` or a typed effect; both hosts use it in Phase 2.
- **`src/Agent.ts`** (new)
  - `AgentDefinition`, `define`, `isAgentDefinition`, `AgentRuntime`, `layer` as in §4.1.
- **`src/PiDurable.ts`**
  - Accept `PiDurableOptions | AgentDefinition`.
  - Use `input.config` for a definition, `toAgentConfig(input)` otherwise.
  - Export `toAgentConfig` (not from the barrel). Widen its input to `PiDurableOptions & { readonly definition?: AgentDefinitionRef }` and make it preserve an existing `definition` field, so passing an `AgentConfig` back through does not drop identity.
  - Keep the rest of the body unchanged.
  - Type-only import `AgentDefinition` from `./Agent.ts` to avoid a runtime cycle. `Agent.ts` imports `PiDurable`/`toAgentConfig` as values; the reverse import must be `import type`.
- **`src/index.ts`**
  - Export the module as a namespace (`export * as Agent from "./Agent.ts"`), plus `AgentDefinition`, `AgentRuntime`, and `AgentDefinitionRef` as top-level names. Keep `PiDurable`, `PiDurableOptions`, `AgentHandle` exports.
- **`test/Agent.test.ts`** (new)
  - Plain options and a definition produce the same behavior.
  - `Agent.layer(Assistant)` provides `AgentRuntime`; two `yield* AgentRuntime` calls share one `conversationId`.
  - A definition used by two `PiDurable` calls shares one conversation.
  - Two host contexts in one scope produce independent agents (write to one, assert the other's transcript is empty; do not assert distinct ids, root ids can coincide).
  - Plain options and a definition produce the same behavior in separate host contexts; in Phase 2 they intentionally conflict on one host.
  - Plain options still work (existing tests are the regression suite).

Gate: `pnpm check && pnpm test`.

### Phase 2 — enforce one definition per host

Files:

- **`src/Errors.ts`**
  - Add `AgentHostConflict` as a `Schema.TaggedError` with `message` and `cause`.
  - Add it to the `AgentError` union.
  - Message shape: `The host already serves the agent "A". It was asked to serve "B". One host opens one Harness, and its registry and settings are Harness-wide. Fix: provide a second host layer for "B" (<code>Layer.provide(Agent.layer(B), MemoryHost())</code>) or use a separate Durable Object/actor.`
- **`src/AgentHost.ts`**
  - Widen `AgentHostService.acquire`'s error to `AgentStartError | AgentHostConflict`.
- **`src/PiDurable.ts`**
  - Widen `PiDurable`'s error to `AgentStartError | AgentHostConflict`. No body change.
- **`src/index.ts`**
  - Export `AgentHostConflict` (and keep it in the `AgentError` union).
- **`src/Agent.ts`**
  - Widen `Agent.layer`'s error to `AgentStartError | AgentHostConflict`.
- **`src/MemoryHost.ts`**
  - Add a `hostedDefinition` slot (a `Ref<Option<AgentDefinitionRef>>` or a captured mutable value guarded by the existing semaphore).
  - Check `config.definition` before returning the memoized `RunningAgent`; set the slot after a successful open.
- **`src/Cloudflare.ts`**
  - Add a `hostedDefinition` slot to `HostMemo` (e.g. `hostedDefinition: { value: Option.Option<AgentDefinitionRef> }`), checked in `acquire` before returning the memoized agent.
  - `CloudflareAgentSession` and `CloudflareAlarm` accept `AgentDefinition | AgentConfig`; normalize once. Pass the normalized `AgentConfig` (with `definition`) to both `PiDurable` and `CloudflareAlarm`.
  - Widen `CloudflareAgentSession` and `CloudflareAlarm` error types to include `AgentHostConflict`; both call `acquire`.
  - Do not change `armRunning` behavior; conflict detection belongs in `acquire`.
- **`src/AgentWorker.ts` / `src/CloudflareAgentWorker.ts`** (optional this phase)
  - Accept a definition for the deploy-time `models`/`settings` lock. Keep the preset platform-specific. Do not import `Agent` into the Worker preset if it creates a cycle.
- **`test/Agent.test.ts`**
  - `MemoryHost`: `PiDurable(First)` then `PiDurable(Second)` fails with `AgentHostConflict`; the message contains `Fix:`.
  - `MemoryHost`: named then anonymous fails; anonymous then anonymous keeps working.
  - `test/Cloudflare.test.ts`: same on the fake DO state, including `CloudflareAgentSession(ctx, First)` then `CloudflareAlarm(ctx, Second)`.
- **`quint/AgentHostSeam.qnt`** (recommended)
  - If the seam's observable behavior changed, add a `hostedDefinition` variable and an invariant that a host never accepts two definitions. Run `pnpm verify:seam`.

Gate: `pnpm test`, `pnpm test:cloudflare`, `pnpm verify:seam` if the Quint model changed.

### Phase 3 — story-style tests and docs

Files:

- **`test/Agent.story.test.ts`** (new)
  - Use `fauxProvider`, `fauxAssistantMessage`, `fauxToolCall`, `fauxText` from `@earendil-works/pi-ai` (root re-exports the faux provider; `/providers/faux` also works).
  - Define the agent with a `conversationCreated` hook that configures the faux model:
    ```ts
    conversationCreated: (tx, conversation) =>
      configure(tx, conversation.id, { model: { provider: "faux", modelId: "faux-1" } });
    ```
    `configure` is from `@earendil-works/pi-durable`.
  - Given: scripted responses. When: `agent.submit({ type: "input", ... })`. Then: `agent.wait(submission)` with `status: "done"`, `entries()` with the expected `kind`/`data`, and a `pi.tool-result` assertion when a tool is called.
  - Add a typed-failure test with `Effect.flip`.
  - Do not share a faux provider between tests; create one per test or reset `setResponses`.
- **`test/PiDurable.test.ts`**
  - Keep the existing plain-options tests. Add one definition-based test only if it is not already covered by `test/Agent.test.ts`.
- **`README.md`**
  - Update the public contract: `Agent.define`, `Agent.layer`, `AgentRuntime`, `AgentHostConflict`.
  - Quick start can show `const Assistant = Agent.define("Assistant", { models })` then `yield* PiDurable(Assistant)`, while keeping the plain-options example or replacing it.
- **`skills/pi-alchemy/SKILL.md`**
  - `Agent.model.ts` convention becomes `Agent.define("Assistant", { ... })`.
  - Add a host swap table with `Agent.layer(Assistant)`.
  - Keep the rule that the definition is platform-free.
- **`AGENTS.md`**
  - Add the invariant: "One definition, one host. A host opens one Harness; a second, different definition fails with `AgentHostConflict`, never silently shares the first."
  - Add `src/Agent.ts` to Layout.
  - Mention the conflict rule in API invariants next to "One host, one conversation."
- **`examples/cloudflare-chat`** (optional but recommended)
  - Migrate `src/chat.ts`/`src/session.ts` to a definition and `CloudflareAgentSession(ctx, Assistant)`.
  - Run its own install, typecheck, and Workerd suite. Do not change the root gate for it.

Gate: `pnpm check && pnpm test && pnpm build`.

### Phase 4 — Rivet host (owner sign-off required)

Status: delivered. `RivetHost` / `RivetAgentSession` / `RivetAlarm` live in
`src/Rivet.ts`, ship from `/Rivet`, and pass the fake-actor suite in
`test/Rivet.test.ts`. `@alchemy.run/rivet` is an exact dev pin plus an optional
peer; it stays out of the barrel.

Scope:

- Add `@alchemy.run/rivet` as an optional peer and an exact dev pin (pins are exact and move together; do not bump unrelated packages).
- **`src/Rivet.ts`**
  - `RivetHost(options): Layer.Layer<AgentHost, AgentStartError>`.
  - `acquire`: open the Harness over actor storage, memoize one `RunningAgent`, close on scope close.
  - `arm`: schedule the actor's single next wake from `harness.wake()`, with the same queueing discipline as `Cloudflare`'s alarm writes.
  - `kind: "rivet"`.
- **`RivetAgentSession(actor, definition)`** mirroring `CloudflareAgentSession`.
- **`test/Rivet.test.ts`** with a fake actor state, following the Cloudflare fake state pattern (`node:sqlite` + a fake scheduler).
- Keep it out of `src/index.ts`; the conditional `exports` map (`./*`) already exposes `src/Rivet.ts` and `lib/Rivet.js`.
- No second alarm owner: an actor that hosts the agent must not also schedule through alchemy's `makeCallback`/`scheduleEvent`.
- Deploy preset for Rivet (if any) in a separate phase; do not force `AgentWorker` to cover both platforms.

Gate: `pnpm check`, `pnpm test`, `pnpm build`, `pnpm pack`; plus the Rivet-specific test. The root suite must still pass without the Rivet peer installed where possible.

## 8. Testing strategy

### 8.1 The existing pattern

Tests drive the public API against a real Harness:

```ts
it.layer(MemoryHost(), { buildPerTest: true })((it) => {
  it.effect("...", () =>
    Effect.gen(function* () {
      const agent = yield* PiDurable(Assistant);
      // ...
    }),
  );
});
```

`it.layer`'s default shares one layer and leaks entries between tests; always use `buildPerTest: true` for stateful tests.

Existing precedent for faux-model agent tests:

- `test/Domain.test.ts` has `openFauxAgent`, which configures the root conversation with `model: { provider: "faux", modelId: "faux-1" }` and asserts tool results in entries.
- `examples/cloudflare-chat/test/tools.test.ts` scripts faux tool calls and answers.

### 8.2 Story mapping

| Domain `Story`                 | Agent test                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| `Story.make(Bank, { layer })`  | `it.layer(MemoryHost(), { buildPerTest: true })`                                       |
| `given(account, events)`       | `agent.submit({ type: "write", ... })`, or `harness.commit(tx => tx.appendEntry(...))` |
| `when(account, command)`       | `agent.submit({ type: "input" \| "write" \| "continue", ... })`                        |
| `then(account, event)`         | `agent.entries()` / `entriesPage`, assert `kind` + `data`                              |
| `replied({ ... })`             | `agent.wait(submission)` → `status: "done"`, `answer` EntryId                          |
| `rejected(new ...)`            | `Effect.flip(agent.submit(...))`, assert the typed error                               |
| `state`                        | `conversation.context` / `agent.entries` / `watchConversation`                         |
| `view` / `query`               | `entriesPage`, `watchConversation`, or the `AgentApi` client                           |
| `call` / `answer` / `returned` | `fauxToolCall` responses, then assert `pi.tool-result` entries                         |
| `clock` / `advance`            | `HarnessOptions.now` + `setTimer`, or `CloudflareAlarm` + fake DO state                |
| concurrent-order exploration   | no analog; test close → reopen → `resume`, alarm arming, and scope ownership           |

Do not build a public `AgentStory` DSL now. It would be sugar over `Effect.gen`; domain's `Story` earns its complexity from the event-sourced kernel and order exploration, neither of which applies. If repetition appears, add `test/agent-support.ts` with `openFauxAgent`, `entriesOf`, and `answerWith` — a test helper, not a package export.

### 8.3 Host and seam tests

- `test/Cloudflare.test.ts` uses a fake SQLite-backed DO state and a fake alarm; extend it for conflict detection and definition acceptance.
- `test/Cloudflare.runtime.test.ts` runs under Workerd (`pnpm test:cloudflare`).
- `quint/AgentHostSeam.qnt` models the Cloudflare host seam; run `pnpm verify:seam` if the seam changes.

## 9. File-by-file change map

| File                                 | Change                                                                                      | Phase        |
| ------------------------------------ | ------------------------------------------------------------------------------------------- | ------------ |
| `src/Agent.ts`                       | new: `AgentDefinition`, `Agent.define`, `AgentRuntime`, `Agent.layer`                       | 1            |
| `src/AgentHost.ts`                   | `AgentDefinitionRef`; `AgentConfig.definition`; shared conflict helper                      | 1–2          |
| `src/PiDurable.ts`                   | accept `PiDurableOptions \| AgentDefinition`; export `toAgentConfig`; preserve `definition` | 1            |
| `src/index.ts`                       | export `Agent`, `AgentDefinition`, `AgentRuntime`, `AgentDefinitionRef`                     | 1            |
| `src/Errors.ts`                      | `AgentHostConflict`; add to `AgentError`                                                    | 2            |
| `src/MemoryHost.ts`                  | store/compare definition identity in `acquire`                                              | 2            |
| `src/Cloudflare.ts`                  | store/compare identity; `CloudflareAgentSession`/`CloudflareAlarm` accept definitions       | 2            |
| `src/AgentWorker.ts`                 | optional: accept a definition for the model lock                                            | 2–3          |
| `src/CloudflareAgentWorker.ts`       | optional: pass a definition through                                                         | 2–3          |
| `test/Agent.test.ts`                 | new: definition, layer, multi-host, conflict                                                | 1–2          |
| `test/Agent.story.test.ts`           | new: faux given/when/then                                                                   | 3            |
| `test/Cloudflare.test.ts`            | conflict + definition session/alarm cases                                                   | 2            |
| `quint/AgentHostSeam.qnt` + test     | model the one-definition-per-host rule if the seam changed                                  | 2            |
| `README.md`                          | public contract and quick start                                                             | 3            |
| `skills/pi-alchemy/SKILL.md`         | definition convention and host swap                                                         | 3            |
| `AGENTS.md`                          | "One definition, one host" invariant; layout                                                | 3            |
| `examples/cloudflare-chat`           | optional migration to `Agent.define`                                                        | 3            |
| `src/Rivet.ts`, `test/Rivet.test.ts` | Rivet host                                                                                  | 4 (sign-off) |

No `package.json` `exports` change is needed for `src/Agent.ts`: `./*` resolves `src/*.ts` and `lib/*.js`. `scripts/build.ts` still fails if `exports` names a file the build did not produce, so run `pnpm build` after adding modules. Do not add `PLAN.md` to `files`; it is a handover artifact, not published.

## 10. Error contract

Add one tag, do not reuse `AgentStartError`:

```ts
export class AgentHostConflict extends Schema.TaggedError<
  AgentHostConflict,
  { readonly brand: unique symbol }
>()("AgentHostConflict", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}
```

Message structure (required by the repo law): `<what happened>. <why>. Fix: <a command, file, or replacement in a code span>`.

Example:

```text
The host already serves the agent "Assistant". It was asked to serve "Reviewer". One host opens one Harness, and its registry and settings are Harness-wide. Fix: provide a second host layer for "Reviewer" (`Layer.provide(Agent.layer(Reviewer), MemoryHost())`) or use a separate Durable Object/actor.
```

Add `AgentHostConflict` to the `AgentError` union and the barrel.

## 11. Risks and gotchas

- **Runtime import cycle.** `Agent.ts` imports `PiDurable` and `toAgentConfig` as values; `PiDurable.ts` must import `AgentDefinition` with `import type`. The reverse dependency is type-only and is erased at runtime.
- **Config identity is not structural.** Compare only `definitionId: symbol`. Never deep-compare `Models`, registry, schemas, or callbacks.
- **Backward compatibility.** Existing tests call `PiDurable({ models })` with no definition. They must keep passing. Anonymous + anonymous keeps legacy first-wins; named + anonymous fails in Phase 2.
- **`Layer.provide` scope.** `Effect.provide(Agent.layer(...))` closes the host when the effect ends. For multiple hosts in one process, use `Effect.scoped` + `Layer.build` + `Effect.provideContext`, not `Layer.merge`.
- **One alarm owner.** `CloudflareHost` and a future `RivetHost` own the platform wake. An object that also schedules through alchemy's `makeCallback`/`scheduleEvent` is a bug.
- **Faux model configuration.** `MemoryHost` opens `root` with no model. A generation test must configure the conversation with `model: { provider: "faux", modelId: "faux-1" }`, either via `conversationCreated`/`configure` or via `agent.harness.root` + `conversation.configure`. Otherwise the run fails `no_model`.
- **Faux state per test.** Define `fauxProvider()` inside the test or reset responses; a module-level faux carries scripted responses between tests.
- **Entries are newest-first.** `agent.entries()` returns newest first; reverse or assert accordingly. `settled.answer` is an `EntryId`, not answer text.
- **`it.layer` default shares state.** Use `{ buildPerTest: true }`.
- **Optional peers stay out of the barrel.** `Rivet` must ship from `/Rivet`, like `/Cloudflare`, `/E2B`, `/Daytona`, `/Domain`.
- **`@alchemy.run/domain` is not a dependency.** Do not add it to `dependencies` or the root barrel. If an integration module is added, it is an optional peer + subpath.
- **Exact pins.** Do not bump `effect`, `@effect/tsgo`, `tsrs`, `typescript`, or alchemy pins as part of this work. Rivet adds a new exact pin only with sign-off.
- **Lint fence.** Anti-slop rules stay at `error`. Suppress narrowly with `// oxlint-disable-next-line <plugin>/<rule> -- <reason>`, and state the invariant the rule cannot see. Unused directives fail lint.
- **Comments explain why.** Do not narrate what a name, type, or test already says.

## 12. Acceptance criteria

- `PiDurable({ ... })` and `PiDurable(Assistant)` both work; existing tests unchanged.
- Every `acquire` call site is typed with `AgentStartError | AgentHostConflict` after Phase 2.
- `Agent.layer(Assistant)` acquires once per host; two `yield* AgentRuntime` calls see the same conversation.
- Two definitions on one `MemoryHost` or one Cloudflare object fail with `AgentHostConflict`, including `CloudflareAgentSession` then `CloudflareAlarm` with a different definition.
- Two definitions in one scoped process with two host contexts work independently.
- A faux-model story test covers: a scripted answer, a tool call with `pi.tool-result`, and a typed failure.
- `README.md`, `skills/pi-alchemy/SKILL.md`, and `AGENTS.md` describe the definition/layer shape and the one-definition-per-host rule.
- `pnpm check`, `pnpm test`, `pnpm build`, and `pnpm pack` are green.
- If the Quint seam changed, `pnpm verify:seam` is green.
- Changelog/version/publish left for owner sign-off.

## 13. Handover checklist

Read in this order:

1. `AGENTS.md` — repository law, the seam, pins, boundaries.
2. `README.md` — public contract and current examples.
3. `src/AgentHost.ts` — `AgentConfig`, `AgentHostService`, `AgentHost`.
4. `src/PiDurable.ts` — `PiDurableOptions`, `AgentHandle`, `toAgentConfig`.
5. `src/MemoryHost.ts` and `src/Cloudflare.ts` — memoization, alarm, session ceremony.
6. `src/Errors.ts` — tagged error style.
7. `test/PiDurable.test.ts` — the `it.layer(MemoryHost(), { buildPerTest: true })` pattern.
8. `test/Domain.test.ts` — `openFauxAgent` and faux tool-call tests.
9. `test/Cloudflare.test.ts` — fake DO state, alarm, close/resume.
10. `quint/AgentHostSeam.qnt` — the formal seam model.

Baseline before coding:

```sh
pnpm install          # runs effect-tsgo patch via prepare
pnpm check
pnpm test
git status            # confirm a clean worktree
```

Do not start Phase 4 (Rivet) without owner approval. Do not bump versions or publish.

## 14. Open decisions for the owner

1. `Agent.define` vs `Agent.Model` (recommend `define`).
2. `Agent.layer`/`AgentRuntime` plus `PiDurable(definition)` vs `PiDurable(definition)` only (recommend both).
3. Strict conflict rule: named vs anonymous fails (recommend yes), or only named vs different named fails (more permissive, weaker "no silent drops").
4. Migrate `examples/cloudflare-chat` in this change (recommended for proof) or leave it for a follow-up.
5. Rivet host approval and the exact `@alchemy.run/rivet` pin.
6. Version bump and publish timing.

## 15. Command reference

```sh
pnpm check           # lint, format check, typecheck, typed diagnostics
pnpm test            # vitest against a real Harness
pnpm test:cloudflare # Workerd runtime suite
pnpm verify:seam     # quint typecheck/run/test for AgentHostSeam
pnpm build           # scripts/build.ts
pnpm pack            # published tarball rehearsal
pnpm fix             # safe lint and format fixes
pnpm release:notes v<version>  # changelog after the version bump, owner sign-off
```

## 16. Future DX after the core lands

Status: backlog. Do not start these before the core phases are green and the owner has signed off on the order. Each item names the API shape, the files it touches, and the tests it earns.

The theme: copy `@alchemy.run/domain`'s **client and operations conveniences**, not its event-sourced kernel. The core plan already copies the definition/layer shape and the one-definition-per-host guard. `Domain.Model`, `Domain.Platform`, `Domain.Story`, and the view/query/projection machinery stay out (see §16.12).

### 16.1 DX-1: In-process typed client

**Goal:** let a webhook, cron job, test, or the Worker's own `fetch` call the published `AgentApi` without an HTTP round trip, exactly as `Domain.Api.clientInProcess` does.

```ts
const client = yield * agentClientInProcess(agent, { authorize });
const accepted = yield * client.Submit({ conversationId, commandId, draft });

// For long-lived code that wants the client as a service:
const layer = agentClientInProcessLayer(agent, { authorize });
```

**Files:**

- `src/AgentApi.ts`: add `agentClientInProcess`, `agentClientInProcessLayer`, and an `AgentClient` service tag if the layer form needs one.
- `src/index.ts`: export the new client helpers (no optional peer involved).
- `test/AgentApi.test.ts`: replace the local `handlerClient` HTTP shim with the in-process client where the test is not about HTTP.
- `test/AgentApi.inProcess.test.ts` (new): focused coverage for the in-process protocol and `authorize`.

**Implementation notes:**

- Copy `makeProtocolInProcess` from `@alchemy.run/domain/src/Api.ts` (around the `RpcServer.Protocol` / `RpcClient.Protocol` pair) and bind `agentApiLayer(agent, options)` as the handler layer. No `Model.Internals` and no middleware services are needed; the handlers close over `agent`.
- Keep `authorize` in the in-process path. A test that only exercises HTTP auth does not cover the in-process client.
- `agentClientInProcess` returns `Effect<AgentClient, never, Scope.Scope>`; the layer variant owns that scope.
- Do not split the module unless it grows past a readable size; if it does, move the client family to `src/AgentClient.ts` and keep `AgentApi.ts` for the group/handler/atoms.

**Tests:**

- Submit a write and read it back through the in-process client.
- `authorize` refuses a tag and the handler never runs.
- `Conversation.watch` still streams in process and closes cleanly.
- The layer variant provides a client service that two consumers share.

**Gate:** `pnpm check && pnpm test`.

### 16.2 DX-2: Flat client and agent-as-tool

**Goal:** make an agent callable as a tool by another agent, using the existing `Registry.fromRpcGroup` bridge and the published `AgentApi` rather than a hand-written client.

```ts
const bridge = Registry.fromRpcGroup({
  apiName: "Agent",
  group: AgentApi,
  client: agentRpcClient(url),
  expose: ["Submit", "Submission.status", "Submission.wait", "Entries.list"],
});
```

**Files:**

- `src/AgentApi.ts`: expose the flat `(tag, payload)` client that `agentClient` currently maps to the nested client. Name it `agentRpcClient` (HTTP) and add `agentRpcClientInProcess` once DX-1 exists. Keep `agentClient` as `agentRpcClient(url).pipe(Effect.map(nested))`.
- `src/Domain.ts`: no bridge change is needed; `Registry.fromRpcGroup` already filters stream RPCs and rejects an exposed stream tag.
- `test/AgentApi.tool.test.ts` (new) or an extension of `test/Domain.test.ts`.
- `skills/pi-alchemy/SKILL.md`: document the agent-as-tool pattern.

**Tests:**

- A supervisor faux model calls `Submit` then `Submission.wait`; assert the tool results and the sub-agent's committed entry.
- Exposing `Conversation.watch` fails with `AgentToolkitError` and names the stream constraint.
- The in-process flat client works without HTTP once DX-1 lands.

**Gate:** `pnpm check && pnpm test`.

### 16.3 DX-3: `AgentApi` expose filtering

**Goal:** give each client only the calls it needs, as `Domain.Api.make(model, { expose })` does. `authorize` can reject a tag at runtime; it does not narrow the wire surface or the typed client.

```ts
const BrowserApi = AgentApi.subset({
  expose: ["Conversation.watch", "Conversation.configure", "Entries.list", "Conversations.list"],
});

const { handler } = agentApiHandler(agent, { group: BrowserApi, path: "/api/agent" });
```

**Files:**

- `src/AgentApi.ts`: add `AgentApi.subset` / `agentApi({ expose })` returning a filtered `RpcGroup`; add `group` to `AgentApiOptions` and to `agentClient`/`makeAgentAtoms` options. Keep the existing `AgentApi` const as the full group.
- `src/Errors.ts`: if an unknown expose name needs a construction error, add a dedicated tag (for example `AgentApiConfigError`) rather than reusing `AgentApiError` or silently dropping the name. Follow the `<what>. <why>. Fix: <...>` message law.
- `src/index.ts`: export the subset helper if it is part of the public surface.
- `test/AgentApi.expose.test.ts` (new).

**Tests:**

- A browser subset serves `Conversation.watch` and `Entries.list` but rejects `Submit`.
- `Submit` is absent from the typed subset client (a type-level assertion if the subset is generic; a runtime rejection if the first pass is allowlist-only).
- An unknown expose name fails at construction with a message that names the valid tags.
- Stream tags are allowed in `AgentApi` subsets (unlike MCP/CLI); do not apply the one-shot filter here.

**Gate:** `pnpm check && pnpm test`.

### 16.4 DX-4: CLI and MCP

**Goal:** expose the agent's one-shot calls as a terminal and as MCP tools, following `Domain.Cli.toCli` and `Domain.Ai.toMcp`. Streams stay on `AgentApi`; CLI/MCP publish only calls that return once.

```ts
const cli = agentCli("https://app.example/api/agent", {
  expose: ["Submit", "Submission.status", "Entries.list", "Conversations.list"],
  headers: Config.redacted("AGENT_TOKEN"),
});

const mcp = agentMcp(agent, {
  expose: ["Submit", "Submission.wait", "Entries.list"],
});
```

**Files:**

- `src/AgentCli.ts` (new): copy the schema-to-flag and kebab-case logic from `@alchemy.run/domain/src/Cli.ts`; build one subcommand per exposed once-call.
- `src/AgentMcp.ts` (new): copy the toolkit/layer split from `@alchemy.run/domain/src/Ai.ts` (`toToolkit`/`toMcp`); use the in-process client by default and a remote client when given a URL.
- `src/AgentApi.ts`: add descriptions for the RPCs (the equivalent of Domain's annotations) so CLI help and MCP tools do not read `Call the Submit call.`
- `src/index.ts`: do **not** add these; ship them from `@potion.run/pi-alchemy/AgentCli` and `/AgentMcp`, because they pull `effect/cli`/`effect/ai` and are optional surfaces.
- `test/AgentCli.test.ts`, `test/AgentMcp.test.ts` (new).
- `README.md`, `skills/pi-alchemy/SKILL.md`.

**Tests:**

- CLI `submit` and `entries list` run against an in-process or HTTP agent; assert JSON output and flag parsing.
- CLI/MCP reject a stream tag with a message that lists the one-shot calls.
- MCP tools carry the agent's descriptions and return the encoded success/failure.
- Auth headers reach `authorize` on the server side.

**Gate:** `pnpm check && pnpm test && pnpm build`. The subpaths must resolve in the built `lib/`.

### 16.5 DX-5: `CloudflareAgentObject` and multi-class Worker

**Goal:** remove the hand-written Durable Object ceremony from every app. Domain's `layerDurableObjects()` declares the object classes for a model; the agent equivalent declares one class per definition and owns the scope, alarm, and storage-failure policy.

```ts
export class AssistantObject extends CloudflareAgentObject(Assistant, {
  config: (env) =>
    Effect.gen(function* () {
      const models = yield* Models.fromSecrets({
        providers: { openai: env.OPENAI_API_KEY },
      });
      return { ...Assistant.config, models };
    }),
}) {}
```

**Files:**

- `src/CloudflareAgentObject.ts` (new): a factory returning a `DurableObject` subclass. Constructor: resolve `config(env)`, build `CloudflareAgentSession` inside `ctx.blockConcurrencyWhile`, keep the scope, delegate `alarm()` to the session's alarm, and wire `harness.closed` to `ctx.abort` by default.
- `src/CloudflareAgentWorker.ts` / `src/AgentWorker.ts`: optionally accept several agent classes and emit one `new_sqlite_classes` migration plus one binding per class. Keep the single-class shape backward compatible.
- `src/index.ts`: no export; Cloudflare-only, ship from `/CloudflareAgentObject`.
- `examples/cloudflare-chat/src/session.ts`: migrate to the base class as the reference app.
- `test/CloudflareAgentObject.test.ts` (new) and `test/Cloudflare.runtime.test.ts` (extend).

**Tests:**

- The fake DO state opens the host, arms the alarm, and delegates `alarm()` to `CloudflareAlarm`.
- A failed Harness calls `ctx.abort`; an option can retain the old custom handling.
- Two classes/definitions in one Worker produce two bindings and one migration naming both classes.
- Workerd runtime test covers constructor, `fetch`, and `alarm`.

**Gate:** `pnpm test`, `pnpm test:cloudflare`, `pnpm build`. Design the `config` resolver before coding; it must support env-derived `Models` without making the definition platform-aware.

### 16.6 DX-6: `MemoryHost` test controls

**Goal:** make task, sleep, compaction, and alarm tests deterministic, following `Domain.InMemory`'s `manual`/`drain`/clock controls.

```ts
const host = MemoryHost({
  now: () => clock,
  setTimer: (callback, delayMs) => timers.set(callback, delayMs),
});
```

**Files:**

- `src/MemoryHost.ts`: add `MemoryHostOptions` (`now`, `setTimer`, optionally `readOnly`) and pass them into `Harness.open` in `openMemoryAgent`.
- `test/MemoryHost.test.ts` (new) or extend `test/PiDurable.test.ts`.

**Tests:**

- A sleeping task wakes when the fake clock advances; no real timer fires.
- `wake()` reports the fake clock's deadline.
- `readOnly` rejects a write with the Harness's typed read-only failure.
- The existing `MemoryHost()` tests are unchanged.

**Gate:** `pnpm test`.

### 16.7 DX-7: `Agent.verify` and a deploy-time Action

**Goal:** return every definition problem before a deploy, as `Domain.verify(Model)` does, and let `AgentWorker` fail on it before applying.

```ts
const problems = yield * Agent.verify(Assistant);
```

**Files:**

- `src/Agent.ts`: add `verify(definition): Effect.Effect<ReadonlyArray<AgentError>>`.
- `src/AgentWorker.ts` / `src/CloudflareAgentWorker.ts`: run `Agent.verify` in the model-lock Action when a definition is supplied; keep `Models.validate` as the model-reference check it already is.
- `test/Agent.test.ts` or `test/AgentVerify.test.ts` (new); `test/AgentWorker.test.ts`.

**Tests:**

- A settings model reference the catalog does not ship is reported; a valid definition returns `[]`.
- `AgentWorker` fails the deploy Action before applying the Worker.
- A duplicate/unknown tool name is reported if `verify` grows that check; construction-level registry errors stay as they are.

**Gate:** `pnpm check && pnpm test && pnpm build`.

### 16.8 DX-8: Telemetry preset

Status: delivered as `agentTelemetry({ tracer, serviceName })` plus tests: the
adapter bridges an Effect/alchemy tracer to `HarnessOptions.telemetry` and joins
the caller's `traceparent`. A hosted Axiom/OTLP preset remains an app/deploy
choice; no new peer was added.

**Goal:** give the deployed agent the same observability story Domain's spans/metrics give a model: submissions, runs, tasks, failures, and correlation by the client's `commandId`.

```ts
CloudflareAgentWorker(..., {
  telemetry: { traces: true, logs: true, metrics: true },
});
```

**Files:**

- `src/Cloudflare.ts`: add host/session options for `HarnessOptions.telemetry` and `onReport`; telemetry is host-owned, not part of the agent definition.
- `src/CloudflareAgentWorker.ts` / `src/AgentTelemetry.ts` (new): wire Axiom/OTLP through alchemy's telemetry layers, or expose a small adapter the app provides.
- `test/AgentTelemetry.test.ts` (new) with a recording adapter; `test/Cloudflare.test.ts` if the session options change.

**Tests:**

- A submit produces a span/event with the submission id; a faulted task reports through `onReport`.
- The telemetry layer is optional; omitting it changes nothing.

**Gate:** `pnpm check && pnpm test && pnpm build`. Any new Axiom/OTLP peer or exact pin needs owner sign-off under `AGENTS.md`.

### 16.9 DX-9: WebSocket live reads

Status: delivered. `src/AgentWebSocket.ts` has the JSON socket route/handler/
client for Node and custom hosts. `src/CloudflareAgentLive.ts` ports alchemy's
hibernating `RpcWebSocket` transport: `ctx.acceptWebSocket`, schema-versioned
attachments, socket restore after wake, pending-request close, auto-response
ping/pong, and an Effect RPC server rebuilt per activation.
`CloudflareAgentObject({ live: { path, authorizeUpgrade } })` wires it in;
`authorizeUpgrade` refuses the handshake before a socket is accepted. Tests
cover the direct round trip, upgrade authorization, auto-response, and real
Workerd eviction plus socket restore.

**Goal:** copy `Domain.protocolWebSocket`: calls over HTTP, each live read over a WebSocket, so a Cloudflare object can hibernate between pushes and a client can resume from a cursor.

```ts
const client = yield * agentClient(url, { protocol: "websocket" });
```

**Files:**

- `src/AgentApi.ts` or `src/AgentWebSocket.ts` (new): client protocol and server upgrade handler; reuse `resumableConversation` for reconnect semantics.
- `src/CloudflareAgentObject.ts` or the app's DO surface: accept the socket upgrade and attach the live read.
- `test/AgentApi.websocket.test.ts` (new); `test/Cloudflare.runtime.test.ts` for the upgrade path.

**Tests:**

- A watch survives a dropped socket, reconnects with `from`, and emits a fresh snapshot.
- Headers do not apply to WebSocket upgrades; document the cookie/session requirement.
- Calls remain HTTP and carry their headers.

**Gate:** `pnpm test`, `pnpm test:cloudflare`, `pnpm build`. Large; do it after CLI/MCP and the Cloudflare object helper.

### 16.10 DX-10: OpenAPI/REST facade

**Goal:** let non-Effect clients call the one-shot surface without implementing RPC framing, following `Domain.toHttpApi`.

```ts
const surface = agentHttpApi(AgentApi, {
  expose: ["Submit", "Submission.status", "Entries.list", "Conversations.list"],
});
```

**Files:**

- `src/AgentHttpApi.ts` (new): map one-shot RPCs to HTTP endpoints, status codes from `AgentApiError`, and an OpenAPI document; exclude streams or publish them as SSE if needed.
- `test/AgentHttpApi.test.ts` (new).

**Tests:**

- A submit and an entries read over plain HTTP; an unknown conversation returns the mapped status.
- The OpenAPI document names only the exposed calls.
- Streams are excluded or explicitly documented.

**Gate:** `pnpm test && pnpm build`. Lowest priority; CLI/MCP cover most internal clients.

### 16.11 Client service tag and layer variants

**Goal:** round out the client family with `Domain.Api`'s `Client`, `layerClient`, `clientHttp`, `layerClientHttp` shape. Most of this falls out of DX-1; add it there rather than as a separate feature.

- `AgentClient` as a `Context.Service` for code that consumes a client without owning the connection.
- `layerAgentClientHttp(url)` and `layerAgentClientInProcess(agent)` for long-lived processes.
- Atoms stay as they are; they already own the protocol.

**Gate:** covered by DX-1's tests plus one layer-service test.

### 16.12 What not to copy

- `Domain.Model` / `Domain.Platform`: a different kernel. Hosting the Harness inside a domain aggregate duplicates the durable log and creates two alarm owners.
- `Domain.Story`: its value is event-sourced order exploration. Agent tests use `MemoryHost` + pi-ai's faux provider; do not build a public `AgentStory` DSL.
- `Domain.View` / `Query` / `Projection` / `Backfill`: the Harness is the source of truth. A second read model is application-specific.
- A provider registry (`PiDurable({ provider: "rivet" })`): the host is a Layer; the platform-specific constructor inputs and deploy declarations must stay visible.
- Full `Annotations` system: add descriptions for CLI/MCP, not a parallel metadata framework.

### 16.13 Sequencing and gates

Recommended order, by leverage and dependency:

1. DX-1 in-process client.
2. DX-2 flat client + agent-as-tool.
3. DX-3 expose filtering.
4. DX-4 CLI/MCP.
5. DX-5 Cloudflare object helper + multi-class Worker.
6. DX-6 `MemoryHost` controls.
7. DX-7 `Agent.verify`.
8. DX-8 telemetry.
9. DX-9 WebSocket live reads.
10. DX-10 OpenAPI/REST facade.

Each item updates `README.md` and `skills/pi-alchemy/SKILL.md` where it changes the public convention. Each item's gate is `pnpm check && pnpm test`, plus `pnpm test:cloudflare` for DX-5/DX-9 and `pnpm build && pnpm pack` for every new subpath. No new dependency, peer, or exact pin without owner sign-off. Version bumps and publishing remain owner decisions.
