# `@potion.run/pi-alchemy`

pi-durable + alchemy: durable agents that survive the deploy that runs them.

Two halves, the same seam alchemy uses for its own integrations:

- **`Agent.define(name, options)`** — a named, platform-free definition. Its
  normalized `config` is what a host serves, and its `definitionId` is how a
  host proves it is serving the same agent.
- **`PiDurable(definition | options)`** — options in, typed handle out. Opens the
  conversation's Harness and returns `submit`, `submitTo`, `wait`, `entries`,
  `entriesPage`, `conversations`, `conversation`, `createConversation`,
  `forkConversation`, `watchConversation`, `watchActivity`, `wake`, `resume`,
  `close`. Owns no process, no storage, no transport.
- **`Agent.layer(definition)`** — acquires once for the layer's lifetime and
  exposes the handle as `AgentRuntime`, for code that wants the agent at init
  time instead of per request.
- **`AgentHost`** — the platform seam. `MemoryHost()` opens a Harness over
  `MemoryStorage`; `CloudflareHost(state)` opens it on the Durable Object that
  owns the conversation, over that object's SQLite storage, and
  `CloudflareAlarm(state, definition)` arms its single alarm from `onWake`.
  `RivetHost` / `RivetAgentSession(definition)` / `RivetAlarm(definition)` open
  it on a Rivet actor the same way. Hosts stay a `Layer.provide`, never a
  `provider` option: the constructor inputs and deploy declarations differ per
  platform.
- **`AgentSession` / `agentObject` / `hibernatingAgentLive`** — the shared
  ceremony behind both object hosts. `AgentSession` opens one session per
  platform instance and owns its single alarm; `agentObject` adds the live
  socket handlers and the failed-Harness policy; `hibernatingAgentLive` is the
  transport. A host supplies an `AgentHostPlatform` (storage, alarm, reset) and
  `AgentLiveSockets` (accept, list, attachments), so Cloudflare and Rivet only
  adapt their constructor shape.

## Status

`0.0.1` carries the seam plus its DX layers, each landing its own test:

- `Agent.define` / `Agent.layer` / `AgentRuntime` — a named definition and its
  init-time layer. One host serves one definition: a second, different
  definition fails with `AgentHostConflict` instead of silently sharing the
  first Harness. Anonymous `PiDurable({ models })` callers keep the legacy
  first-wins behavior, so existing code is unchanged. `Agent.verify(Assistant)`
  runs the deploy-time model lock over a definition and returns every problem
  as a typed `AgentError[]`; it opens no host;
- `MemoryHost()` and `CloudflareHost(state)` / `CloudflareAlarm(state, config)` —
  the process hosts. `MemoryHost({ now, setTimer, readOnly })` adds deterministic
  clock/timer controls and a read-only viewer without changing the default;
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
  mapped to `400`/`503` with the tag and its fix sentence;
- `AgentApi` / `agentApiHandler(agent)` / `agentClient(url)` /
  `makeAgentAtoms(url)` — the conversation's published language: `Submit`,
  `Submission.status`/`Submission.wait`, `Agent.get`/`Conversation.configure`,
  `Conversation.watch`/`Conversations.watch`, the live task graph, and paged
  entries, over NDJSON HTTP with per-call headers on every call and stream.
  `CreateConversation`/`ForkConversation` take a `commandId`, so a retry
  returns the first result instead of a second conversation; a defect in a
  handler or `authorize` reaches the client as `AgentApiError`
  (`reason: "AgentApiDefect"`), never as a raw defect;
  `resumableConversation(client, ...)` reconnects a dropped watch from the
  newest entry it has seen. Atoms are provided by `effect/reactivity`, so React
  uses `@effect/atom-react` without this package depending on React;
- `agentClientInProcess(agent)` / `agentClientInProcessLayer(agent)` — the same
  typed client without an HTTP round trip, for a webhook, cron job, test, or the
  Worker's own `fetch`. `AgentClientService` is the long-lived service form.
  `agentRpcClient(url)` and `agentRpcClientInProcess(agent)` are the flat
  `(tag, payload)` clients a `Registry.fromRpcGroup` bridge consumes, so one
  agent can call another through the published `AgentApi`;
- `agentTelemetry({ tracer, serviceName })` — a `HarnessOptions.telemetry`
  adapter over an Effect tracer, so alchemy's `Cloudflare.Telemetry()` or
  `Axiom.Telemetry()` sees `pi.durable.*` spans in the same waterfall as the
  request that submitted them. `propagation` uses W3C `traceparent`;
- `AgentApi.subset({ expose })` — publish only the named calls. An unknown tag
  fails at construction with `AgentApiConfigError` naming the valid tags;
  `agentApiHandler(agent, { group })` serves the subset, and a call outside it
  is rejected instead of reaching a handler;
- `CloudflareAgentWorker<Session>()("Chat", options)` from
  `/CloudflareAgentWorker` — the Cloudflare deployment preset. It is curried so
  the Durable Object class and the `binding`/`secrets` literal keys are both
  inferred, owns the one `Cloudflare.Website.Vite` call, and types the app's
  `env` through `CloudflareAgentEnv<typeof Chat>` (`Cloudflare.InferEnv`), so
  the app writes no `env as never`. A `classes` list declares several agent
  classes in one Worker, with one namespace binding per class and one
  `new_sqlite_classes` migration naming all of them. The subpath carries the
  optional `@alchemy.run/cloudflare` peer;
- `CloudflareAgentSession(state, definition)` from `/Cloudflare` — opens the host,
  acquires the agent, and arms the object's single alarm in one scoped effect;
- `CloudflareAgentObject(Assistant, options)` from `/CloudflareAgentObject` — the
  Durable Object class itself: config from `env`, the shared `agentObject`
  inside `blockConcurrencyWhile`, the scope and alarm kept for the object's
  lifetime, and a failed Harness resetting the object by default. The app
  supplies only `fetch`. `live: { path, authorizeUpgrade? }` adds hibernating
  WebSocket live reads: `authorizeUpgrade(request)` refuses the handshake before
  a socket exists, the object accepts with `ctx.acceptWebSocket`, restores
  sockets from attachments after a wake, and reopens the Harness only when it
  has work;
- `agentWebSocketHandler(agent)` / `agentWebSocketClient(url)` /
  `serveAgentWebSocket(agent, socket)` from `/AgentWebSocket` — the stream
  surface over a WebSocket: `Conversation.watch`, `Activity.watch`, and
  `Conversations.watch` push instead of holding an HTTP response open. Calls
  stay on `agentApiHandler`; `resumableConversation` works over the socket
  client. The socket uses JSON serialization, matching alchemy's hibernating
  RPC transport. A host that owns its sockets calls `serveAgentWebSocket` from
  `fetch` after accepting the pair; `CloudflareAgentObject` is the hibernating
  Cloudflare path;
- `agentCli(url, { expose })` from `/AgentCli` and `agentMcp(agent | url,
  { expose })` from `/AgentMcp` — one-shot calls as a terminal and as MCP tools.
  Stream tags are rejected at construction; CLI and MCP never publish a call
  that cannot return once;
- `RivetHost` / `RivetAgentSession(definition)` / `RivetAlarm(definition)` from
  `/Rivet` — the actor host: the Harness opens over the actor's SQLite storage,
  one memoized Harness per activation, one serialized alarm writer, and the
  same resume order as `CloudflareAlarm`. It ships from the subpath because
  `@alchemy.run/rivet` is an optional peer;
- `RivetAgentObject(Assistant, options)` from `/RivetAgentObject` — the actor
  record for `Rivet.DurableObject(id, props, RivetAgentObject(Assistant))`, with
  the app's `methods`, `fetch`, and `live` path. It runs the same shared
  `agentObject` as `CloudflareAgentObject`; the Rivet adapter accepts live reads
  through the control plane's gateway and has no instance reset, so an app that
  recovers a failed Harness supplies `onHarnessClosed`;
- `agentHttpApi(group, { agent, expose })` from `/AgentHttpApi` — the same
  one-shot calls as a REST/OpenAPI facade over plain HTTP JSON, with typed
  status mapping and `authorize` preserved. Streams are rejected at
  construction;
- `Registry.fromRpcGroup({ apiName, group, client, expose })` from `/Domain` —
  tools for an Api reached over a network client, for an agent that runs in its
  own Worker (where `DomainAi.toToolkit`'s in-process client does not apply);
- `skills/pi-alchemy/SKILL.md` — the agent-facing convention, shipped in the
  tarball and linked for a consumer by `skills-npm` (see below).

`agentApiHandler` accepts an optional `tracing` layer that installs the ambient
tracer for the RPC server and its handlers. `agentTelemetry({ tracer })` turns
that tracer into the `HarnessOptions.telemetry` adapter the Harness needs, so
durable admissions, phases, tools, and reports join the caller's trace;
`PiDurable({ telemetry })`/`AgentConfig.telemetry` passes it through. The
example builds one OTLP tracer and shares it between `agentApiHandler` and
`agentTelemetry`, so a click, its `Submit`, and the durable run are one trace.

The Cloudflare host has a real-Workerd runtime test (`pnpm test:cloudflare`),
including `CloudflareAgentObject`, and a Quint model of its seam
(`pnpm verify:seam`). Rivet is covered by `test/Rivet.test.ts` over
`node:sqlite` and alchemy's real `DurableObjectState`.

## Test controls

`MemoryHost({ now, setTimer, readOnly })` makes sleep, scheduling, and viewer
tests deterministic: pass a fake clock and timer, or open the Harness read-only
and assert that a write fails while reads still work. With no options the host
behaves exactly as before.

## Testing

`pnpm test` is the credential-free gate: the sandbox adapters run the
pi-durable `ExecutionEnv` conformance suite against fakes, so it never touches
E2B or Daytona.

`pnpm test:e2e` is the live suite. It deploys a real sandbox, runs the same
conformance contract (exec, watch, listFiles, symlinks) plus the
one-sandbox-per-conversation guarantee through `envOf`, and deletes what it
created. There is no emulator: each provider needs its key, and the file is
skipped when it is absent.

```sh
E2B_API_KEY=... pnpm test:e2e
DAYTONA_API_KEY=... pnpm test:e2e
```

Optional knobs: `E2B_TEMPLATE` (template alias, default `base`) and
`DAYTONA_E2E_NAME` (sandbox name prefix, default `pi-e2e`). Both sandboxes are
deleted in `afterAll`; the E2B one also gets a 10-minute auto-pausing timeout as
a leak backstop.

## Install

```sh
pnpm add @potion.run/pi-alchemy effect @earendil-works/pi-durable @earendil-works/chord
```

`/CloudflareAgentWorker` imports `@alchemy.run/cloudflare` at runtime, and
`/Rivet` imports `@alchemy.run/rivet`, so install those optional peers only
when you use the subpath:

```sh
pnpm add @alchemy.run/cloudflare
pnpm add @alchemy.run/rivet
```

## Agent skills

The tarball ships `skills/pi-alchemy/SKILL.md`. A consumer that uses
[`skills-npm`](https://github.com/antfu/skills-npm) gets it linked into their
agent's skills directory; nothing is copied by hand:

```sh
pnpm add -D skills-npm
pnpm exec skills-npm setup
```

`setup` appends `skills-npm` to the project's `prepare` and runs the first sync,
so every later install re-links the skill. The CLI drives the `skills` CLI and
needs Node.js 22.20 or newer; it is merging into that CLI, where the same sync
is `npx skills experimental_sync`. This package has no `postinstall`: a published
package's `prepare` does not run when someone installs it from the registry, so
the consumer owns the one-time `setup`.

## Quick start

```typescript
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { Agent, MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";

const models = createModels();
models.setProvider(openaiProvider()); // reads OPENAI_API_KEY

const Assistant = Agent.define("Assistant", { models });

const program = Effect.gen(function* () {
  const agent = yield* PiDurable(Assistant);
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

`Agent.define` is optional: `PiDurable({ models })` still works. A definition
earns its place when the agent is hosted by more than one entry point or when a
host must prove it is serving the same agent. `Agent.layer(Assistant)` acquires
that definition once for the layer's lifetime and exposes it as `AgentRuntime`.

The submission's answer is a value, not yet an entry; commit it in the same
place your app records state. `MemoryHost` keeps nothing across a restart —
swap it for `CloudflareHost` on a Durable Object, and the agent code above
stays the same. A runnable, credential-free version is
[`examples/hello-agent`](./examples/hello-agent).

## Publish the conversation

The Harness is the source of truth; `AgentApi` is how a frontend reaches it.
It mirrors `@alchemy.run/domain`'s Api conventions rather than inventing a
transport: commands take a `commandId` for idempotent retries, live reads are
streams, entries are a paged read, and every failure is one typed error.
Identity travels in per-call headers and is verified by `authorize` before any
handler runs.

```typescript
import { agentApiHandler } from "@potion.run/pi-alchemy";

const { handler } = agentApiHandler(agent, {
  path: "/api/agent",
  // Runs before every handler and every stream; the handler never sees a call
  // that fails it.
  authorize: ({ tag, headers }) => verifyCaller(tag, headers),
  // Optional: the ambient tracer for the RPC server and its handlers.
  tracing: agentTracing(env),
});
return { fetch: handler };
```

A defect thrown by a handler or by `authorize` is returned as `AgentApiError`
with `reason: "AgentApiDefect"`, so a client only ever matches the declared
error type.

The same surface in Effect code, with per-call headers:

```typescript
const client = yield * agentClient("https://app.example/api/agent");
const call = { headers: { authorization: `Bearer ${token}` } };
const draft = { type: "write", entry: { kind: "app.note", data: { text: "hello" } } };

// `commandId` becomes the submission's durable `requestId`: the same id is the
// same submission, not a second note.
const commandId = crypto.randomUUID();
const accepted = yield * client.Submit({ conversationId, commandId, draft }, call);

// The first frame is the whole view; every later frame is Chord operations.
const frames = client.Conversation.watch({ conversationId }, call);
const first = yield * frames.pipe(Stream.take(1), Stream.runHead);
const view = Option.isSome(first) && first.value.kind === "snapshot" ? first.value.view : undefined;

// Resolves from the durable record, so a reopen does not lose the answer.
const submission = { conversationId, submissionId: accepted.submissionId };
const settled = yield * client.Submission.wait(submission, call);

// Create and fork are retry-safe with a `commandId`; without one, each call
// creates a new conversation.
const created = yield * client.CreateConversation({ commandId: crypto.randomUUID() }, call);
const fork = { conversationId, entryId, commandId: crypto.randomUUID() };
const forked = yield * client.ForkConversation(fork, call);

const info = yield * client.Agent.get({ conversationId }, call);
// `null` clears a field; an absent field leaves it as it is.
const change = { conversationId, thinkingLevel: "high" };
const configured = yield * client.Conversation.configure(change, call);
```

The same client in process, and an agent as another agent's tool:

```typescript
// No socket: the client writes straight into agentApiHandler's protocol.
const inProcess = yield * agentClientInProcess(agent);
const page = yield * inProcess.Entries.list({ conversationId });

// One agent's published Api as another agent's tools.
import { Registry } from "@potion.run/pi-alchemy/Domain";
const bridge = Registry.fromRpcGroup({
  apiName: "Agent",
  group: AgentApi,
  client: agentRpcClientInProcess(subAgent),
  expose: ["Submit", "Submission.status", "Entries.list"],
});
// Provide bridge.layer where the supervisor runs.
```

A browser surface can publish less than the full group:

```typescript
const BrowserApi = AgentApi.subset({
  expose: ["Conversation.watch", "Conversation.configure", "Entries.list", "Conversations.list"],
});
const { handler } = agentApiHandler(agent, { path: "/api/agent", group: BrowserApi });
```

`client.Conversations.watch(call)` opens with a
`{ kind: "snapshot", conversations }` frame, then emits one
`{ kind: "changed", conversation }` per commit.
`resumableConversation(client, { conversationId }, { call })` re-subscribes a
dropped watch from the newest entry id it saw in a snapshot; a new snapshot
after a reconnect is authoritative.

Headers are the actor contract. `authorize` sees the RPC tag and the request's
headers, and it validates only: it cannot rewrite the payload. AgentApi does not
persist an actor into conversation config, because pi-durable's
`SubmissionDraft` has no actor field; an inferred actor would be a durable
record the Harness never agreed to. Durable attribution is the app's own layer:
commit your own entry or document, keyed by the `commandId` you sent.

React reads the same group through `effect/reactivity` atoms:

```tsx
// src/agent.ts — once per origin, at module scope
import { makeAgentAtoms } from "@potion.run/pi-alchemy";

export const Agent = makeAgentAtoms("/api/agent");
```

```tsx
import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView } from "@earendil-works/pi-durable";
import { useAtom } from "@effect/atom-react";
import type { ConversationFrame } from "@potion.run/pi-alchemy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useState } from "react";
import { Agent } from "./agent.ts";

// Only the first frame is a whole `view`; every later frame is a Chord delta.
// Frames are cheap to receive and cheap to fold, so a view is derived, not stored.
const applyFrame = (
  view: ConversationView | undefined,
  frame: ConversationFrame,
): ConversationView | undefined => {
  if (frame.kind === "snapshot") return frame.view;
  if (frame.kind !== "ops" || view === undefined) return view;

  return applyImmutable(view, frame.ops);
};

const foldFrames = (frames: ReadonlyArray<ConversationFrame>): ConversationView | undefined =>
  frames.reduce<ConversationView | undefined>(applyFrame, undefined);

const submit = Agent.mutation("Submit");

export function Chat({ conversationId }: { readonly conversationId: number }) {
  // A mutation atom: writing `{ payload }` admits a submission. `accepted` is an
  // AsyncResult<{ submissionId, conversationId }, AgentApiError | RpcClientError>.
  const [accepted, admit] = useAtom(submit);

  // A stream query is a *pull* atom: its value is
  // AsyncResult<{ done: boolean; items: NonEmptyArray<ConversationFrame> }>.
  const [chunk, pull] = useAtom(Agent.query("Conversation.watch", { conversationId }));
  const [view, setView] = useState<ConversationView>();

  useEffect(() => {
    if (!AsyncResult.isSuccess(chunk) || chunk.waiting) return;

    setView(foldFrames(chunk.value.items));

    // The pull's next frame arrives only when the server publishes one, so this
    // loop — and nothing else — keeps the view live. Drop it for an
    // on-demand view, or use `agentClient` in an Effect fiber instead (below).
    if (!chunk.value.done) pull();
  }, [chunk, pull]);

  const send = (text: string) => {
    admit({
      payload: {
        conversationId,
        // Becomes the submission's durable `requestId`: re-sending the same id
        // is the same submission, not a second note.
        commandId: crypto.randomUUID(),
        draft: { type: "write", entry: { kind: "app.note", data: { text } } },
      },
    });
  };

  const error = AsyncResult.matchWithError(accepted, {
    onInitial: () => undefined,
    onSuccess: () => undefined,
    onError: (failure) => failure.message, // AgentApiError | RpcClientError both carry `message`
    onDefect: () => "Submit failed before the agent answered.",
  });

  return (
    <section>
      <ul>
        {view?.entries.map((entry) => (
          <li key={entry.id}>{entry.kind}</li>
        ))}
      </ul>
      <button onClick={() => send("from atoms")}>Send</button>
      {error === undefined ? null : <p role="alert">{error}</p>}
    </section>
  );
}
```

A stream query is a **pull** atom, not a live read (`effect/reactivity/AtomRpc`
backs it with `Atom.pull`):

- The first read pulls chunk 1. Every later frame needs a write (`pull()` in
  React); nothing arrives on its own. A pull with no pending frame leaves the
  atom as `Success` with the previous `items` and `waiting: true`, so `waiting`
  means "a pull is in flight", not "first load". Pull once per settled chunk.
- `items` accumulates every frame since the stream opened: `items[0]` stays the
  original snapshot, and folding from scratch on every pull is O(n²). Fold
  forward from the snapshot, or re-read the atom to start a new stream.
- A frame is not a view. Only frame 0 is `{ kind: "snapshot", view }`; later
  frames are `{ kind: "ops", ops }` (fold them with Chord's `applyImmutable`),
  and `{ kind: "failed", message }` does not end the stream.
- `Submit` does not refresh the watch: neither side sets `reactivityKeys`. Pull
  the next chunk after a submit, or use the client stream below.
- The first read holds one NDJSON response open for the atom node's lifetime.
  `Agent.query` accepts `timeToLive`, `reactivityKeys`, `headers`, and
  `serializationKey` if the app needs idle eviction or hydration.

For a continuously live view, prefer the typed client in an Effect fiber: it
delivers every frame without a write per frame and without accumulating frame
history. Fold it with the same function:

```typescript
import { agentClient } from "@potion.run/pi-alchemy";
import * as Stream from "effect/Stream";

const client = yield * agentClient("/api/agent");

const views = client.Conversation.watch({ conversationId }).pipe(
  Stream.mapAccum(
    (): ConversationView | undefined => undefined,
    (view, frame) => {
      const next = applyFrame(view, frame);

      return [next, [next]];
    },
  ),
);
```

The pull atom is the right tool for a view read on demand; the client stream is
the right tool for a view that is always live. Both snippets were typechecked
against `@effect/atom-react`, `@earendil-works/chord`, and this package.

For a Durable Object, `CloudflareAgentSession` owns the host ceremony and the
object's single alarm (`config` is the definition, usually
`const Assistant = Agent.define("Assistant", { models })`):

```typescript
export class Session extends DurableObject<Env> {
  readonly #session = this.ctx.blockConcurrencyWhile(() =>
    Effect.runPromise(
      CloudflareAgentSession(this.ctx, Assistant).pipe(Scope.provide(Scope.makeUnsafe())),
    ),
  );

  async alarm() {
    await Effect.runPromise((await this.#session).alarm);
  }
}
```

## Objects, CLI, MCP

The Durable Object ceremony is one class factory; the app writes only the HTTP
surface and the env-derived config:

```typescript
import { CloudflareAgentObject } from "@potion.run/pi-alchemy/CloudflareAgentObject";

export class AssistantObject extends CloudflareAgentObject<AgentEnv>(Assistant, {
  config: (env) =>
    Effect.map(Models.fromSecrets({ providers: { openai: env.OPENAI_API_KEY } }), (models) => ({
      ...Assistant.config,
      models,
    })),
  fetch: async (request, { session }) => (await handlerFor(session.agent)).handler(request),
  // Optional: hibernating live reads, authorized before the socket is accepted.
  live: {
    path: "/api/agent/live",
    authorizeUpgrade: (request) => verifyOriginOrCookie(request),
  },
}) {}
```

The constructor opens the host and arms the object's single alarm; `alarm()`
delegates to the session, and a failed Harness calls `ctx.abort` unless
`onHarnessClosed` replaces it.

Publish the same one-shot surface to a terminal or an MCP client. Nothing is
exposed by default, and a stream tag fails construction instead of being
silently dropped:

```typescript
import { agentCli } from "@potion.run/pi-alchemy/AgentCli";
import { agentMcp } from "@potion.run/pi-alchemy/AgentMcp";

const cli = agentCli("https://app.example/api/agent", {
  expose: ["Submit", "Submission.wait", "Entries.list", "Conversations.list"],
  headers: { authorization: `Bearer ${token}` },
});

const mcp = agentMcp(agent, {
  expose: ["Submit", "Submission.status", "Entries.list"],
});
```

## Agent convention

An agent is another client of the published language, not a second backend:

- Its tools come from the domain: `DomainAi.toToolkit(api, { expose })` then
  `Registry.fromToolkit(...)` when the domain is in the same process;
  `Registry.fromRpcGroup(...)` when the agent reaches it over a network client.
  Expose only the calls the agent needs; the domain's middleware, `decide`, and
  `validate` still run.
- Identity travels in per-call headers and is verified by `authorize`. An agent
  turn has no `HttpServerRequest`, and AgentApi does not persist an actor into
  conversation config because pi-durable's `SubmissionDraft` has no actor
  field. Durable attribution is the app's own commit, keyed by the `commandId`
  the caller sent; pass the caller's headers to the toolkit explicitly.
- Deploy with `CloudflareAgentWorker<Session>()("Chat", options)` from
  `/CloudflareAgentWorker`, and type `env` as `CloudflareAgentEnv<typeof Chat>`
  (`Cloudflare.InferEnv`). The preset owns the namespace binding, the secret,
  and the one site call; the app writes no `env as never`.
- Keep composition platform-free: `Agent.define("Assistant", { ... })` holds
  models, registry, extensions, and prompt sections; `Session.ts` owns the host
  and the alarm; the web imports `AgentApi`, never the Harness.
- One definition, one host. A host opens one Harness, and its registry and
  settings are Harness-wide, so a second, different definition fails with
  `AgentHostConflict`. Give it another host, object, or actor instead.
- One host, one conversation, one alarm owner. A Durable Object that hosts a
  domain model (`makeCallback`) must not also host the agent.

## Examples

[`examples/hello-agent`](./examples/hello-agent) is the smallest rung: one
`Agent.define`, `MemoryHost`, `PiDurable`, and one submit/wait/read. It runs
without an API key because the model is scripted, and its test covers the same
API plus `agentClientInProcess`.

[`examples/domain-tools`](./examples/domain-tools) gives the agent a domain
`effect/ai` toolkit as its tools through `Registry.fromToolkit`, and keeps the
typed tool result in the durable transcript. It is also credential-free.

[`examples/agent-mcp`](./examples/agent-mcp) publishes one agent as MCP tools
over stdio and as a generated CLI, both over the same one-shot `AgentApi` calls.

[`examples/agent-of-agents`](./examples/agent-of-agents) is a supervisor whose
tools are another agent's published `AgentApi`, through
`Registry.fromRpcGroup` and `agentRpcClientInProcess`.

[`examples/cloudflare-object`](./examples/cloudflare-object) is the minimal
Cloudflare deployment: `CloudflareAgentObject` for the Durable Object ceremony
and `CloudflareAgentWorker` for the namespace, secret, and site. It has a real
Workerd test, including eviction and SQLite recovery.

[`examples/`](./examples/README.md) is a ladder from the smallest definition to
a deployed Durable Object: `hello-agent`, `domain-tools`, `agent-mcp`,
`agent-of-agents`, `cloudflare-object`, and `cloudflare-chat`.

[`examples/cloudflare-chat`](./examples/cloudflare-chat) is the
[`pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)
chat app ported to this package and alchemy: `CloudflareAgentWorker<Session>()`
declares the SQLite-backed Durable Object and the site, `CloudflareAgentEnv`
types its `env`, `CloudflareAgentSession` opens the host and the alarm, and
`agentApiHandler` serves the published surface from `Session.fetch`.
`effect/http-api` still owns `POST /api/sessions`, and an `AtomHttpApi` mutation
creates a session from the React client. The browser reads through
`agentClient` (`Conversations.watch`, `resumableConversation`,
`Activity.watch`, `Entries.list`), writes through `makeAgentAtoms` (`Submit`,
`CreateConversation`, `ForkConversation`), and keeps one ephemeral presence
WebSocket for typing: the conversation itself is `AgentApi` over NDJSON.

Telemetry is wired in the example, not in the package: the browser's OTLP
tracer exports to `/api/telemetry/v1/traces`, the Worker relays each batch to
the deployment's collector, and the Session passes a server tracer to
`agentApiHandler`, so a browser span and the `Submit` handler it causes share
the RPC trace context. The agent's own durable run and tool spans use the same
tracer through `agentTelemetry({ tracer, serviceName })`, so the durable work
joins that trace too.

```sh
pnpm install
pnpm --dir examples/hello-agent start
pnpm --dir examples/domain-tools start
pnpm --dir examples/agent-mcp server
pnpm --dir examples/agent-of-agents start
pnpm --dir examples/cloudflare-object dev
pnpm --dir examples/cloudflare-chat dev
pnpm --dir examples/rivet-object test
```

## Why the barrel has no alchemy

The root entry carries no optional peer. Modules that reach a platform ship
from subpaths (`@potion.run/pi-alchemy/Cloudflare`, `/CloudflareAgentObject`,
`/CloudflareAgentWorker`, `/Rivet`, `/RivetAgentObject`, `/AgentWorker`,
`/E2B`, `/Daytona`, `/Domain`), so an Effect test that only needs `MemoryHost`
never installs alchemy, and alchemy never installs into a runtime-only
consumer. `AgentObject` and `AgentLive` carry no peer, so the shared seam stays
in the barrel. Same doctrine as alchemy's own optional-peer drivers.

## License

MIT. See [`NOTICE`](./NOTICE) for the vendored lint rules and the copied
release scripts.
