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

The vocabulary every module uses is in [`GLOSSARY.md`](./GLOSSARY.md); the
consumer testing guide, including host conformance and crash/restart
failpoints, is in [`docs/testing.md`](./docs/testing.md).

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
- `Models.fromConfig({ providers })`, `Models.fromSecrets({ providers })`, and
  `Models.validate({ models, settings })` from `/Models` (re-exported by
  `/ModelLock`; the root barrel exposes the same `Models`) — pi-ai models from
  the `Config` keys alchemy binds as secrets (or from secrets you already hold;
  an unknown or OAuth-only provider is a typed failure, never a silent drop),
  plus the deploy-time model lock that rejects a settings reference pi-ai does
  not ship before deploying;
- `envOf(sandboxes)` from `/E2B` and `/Daytona` — the conversation's files and
  shell on one sandbox per conversation, paused and resumed with it;
- `Registry.fromToolkit(toolkit)` from `/Domain` — a `@alchemy.run/domain` Api
  (or any `effect/ai` toolkit) as the agent's tools, exposing only what the
  caller listed;
- `Agent.define(name, options)` — a named, platform-free definition. `agent`
  sets the conversation's default model and thinking level (the host passes it
  to `harness.root`), so a definition no longer needs a `conversationCreated`
  hook to configure itself. `Agent.script(responses)` builds a scripted model
  catalog for tests and demos, so no example hand-writes a faux provider;
- `PiDurable(definition)`: `submit`, `submitTo`, `wait`, `ask`/`askTo` (submit
  user input, wait, and return the answer entry), `entries`, `entriesPage`,
  `conversations`, `conversation`, `createConversation`, `forkConversation`,
  `watchConversation`, `watchActivity`, `wake`, `resume`, `close`, and
  `harness` as the unwrapped escape hatch;
- `AgentStory` — alchemy's Story vocabulary for an agent: `AgentStory.make(
  Assistant)` then `AgentStory.given/when/replied/toolCalled/toolReplied/
  rejected`, with `steps.then` for a custom assertion. Each run opens a fresh
  in-process host, so a story needs no `it.layer`. `Transcript.textOf`,
  `toolResultOf`, and `toolTextOf` are the transcript helpers every example
  used to copy;
- `AgentApi` — the conversation's published language, as an alchemy `Api`
  class: `Submit`, `Submission.status`/`Submission.wait`, `Agent.get`/
  `Conversation.configure`, `Conversation.watch`/`Conversations.watch`, the
  live task graph, and paged entries. `AgentApi.client` takes any protocol
  (`agentProtocolHttp(url)`, `agentProtocolInProcess(agent)`, `agentProtocolFetcher(binding)`), and
  `clientHttp`/`clientFetcher`/`clientInProcess`/`layerClient*` provide one: a
  browser uses the URL, a Worker bound to the agent's Worker uses the `Fetcher`
  with no URL or CORS, and an in-process host uses the agent directly. Host-wide calls
  sit on the client (`client.Conversations.list`, `client.CreateConversation`),
  a conversation's calls hang off `client.conversation(id)` (there is no
  payload repeating its id), and the root signature `client("Submit", payload)`
  is the flat form atoms and a tool bridge consume. `CreateConversation`/`ForkConversation` take a `commandId`, so
  a retry returns the first result instead of a second conversation;
  `resumableConversation(bound, {}, options)` reconnects a dropped watch from
  the newest entry it has seen; `makeAgentChat(api, protocol)` is the high-level
  `effect/reactivity` client with live conversation/activity atoms and typed
  write atoms; `makeAgentAtoms(api, protocol)` is the lower-level tag surface,
  so React uses `@effect/atom-react` without this package depending on React;
- `AgentApi.make(name, { serve, middleware })` — publish another Api's group
  (for example a domain's `BankApi.group`) on the same surface, so one URL and
  one typed client reach both; `agentApiHandler(agent, { group, serve })`
  forwards each merged tag to the client that serves it.
  `AgentApi.subset({ expose })` publishes only the named calls, and an unknown
  tag fails at construction with `AgentApiConfigError`. `AgentApi.fetch(agent)`
  mounts the same Api as an `HttpEffect` for an in-process host, while
  `agentApiHandler` returns the `{ handler, dispose }` pair a Worker's async
  `fetch` needs;
- `Middleware` — authentication as an `RpcMiddleware.Service`, copied from
  `@alchemy.run/domain`: `AgentApi.make("ChatApi", { middleware: [Session] })`
  refuses a call (typed, on both the client and the server) before its handler
  runs, and `agentApiHandler(agent, { group, provide: SessionLive })` builds
  the server with it. A defect still reaches the client as `AgentApiError`
  with `reason: "AgentApiDefect"`;
- `agentTelemetry({ tracer, serviceName })` — a `HarnessOptions.telemetry`
  adapter over an Effect tracer, so alchemy's `Cloudflare.Telemetry()` or
  `Axiom.Telemetry()` sees `pi.durable.*` spans in the same waterfall as the
  request that submitted them. `propagation` uses W3C `traceparent`;
- `HostConformance.hostConformance()` — the host contract as runner-independent
  cases: one memoized Harness, one definition per host, the conflict on a second
  definition, anonymous first-wins, and another conversation. `MemoryHost`,
  `CloudflareHost`, and `RivetHost` run the same suite; a custom host can too;
- `AgentHostPlatform.failpoint` + `HostFailpointLocations` — a test-only crash
  control at the seam, so a process death before open, after the pre-work arm,
  or during a turn is a normal test that rebuilds the host and fires the
  alarm. `test/AgentHostSeam.test.ts` is the reference;
- `Agent.script` is inspectable: `pending()`, `calls()`, and `assertExhausted`
  prove the script was consumed instead of silently leaving a turn for later;
- `MemoryAgentObject` / `memoryAgentSockets` — the object ceremony over
  `MemoryHost`, with fake sockets, so `fetch`/`api`/`live`/failed-Harness
  behaviour is a normal test instead of a Workerd-only one;
- `CloudflareAgent(definition, options)` from `/CloudflareAgent` — the alchemy
  path for a deployed agent. It runs inside a `Cloudflare.Worker` init: the
  definition's models come from `Models.fromConfig` in that same init (alchemy
  binds each `Config` key as a Worker secret while it plans), the Durable Object
  class is declared inline, and the returned `CloudflareAgentBinding` routes
  requests to a conversation (`conversations.getByName(id).fetch(request)`).
  The app writes no `main`, `className`, `binding`, migration, compatibility
  setting, or `env` type. When a class must be bound by another Worker, declare
  a `Cloudflare.DurableObject` tag and build it with `agentDurableObject`; the
  host publishes the tag in its `Deps` and consumers use `.from(Host)`, the
  same cross-script Durable Object binding alchemy documents. The inline
  declaration remains the one-file form when nothing else needs the class
  identity. `CloudflareAgentObject` remains for an app that owns its own class
  (a `wrangler` deployment, a class extending the platform base); its `config`
  now also accepts a `Config` effect and resolves it through a provider built
  over the object's `env`;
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

`pnpm check` runs lint, formatting, both type checks, the doc snippets and the
fences that render them, and the credential-free test suite. A TypeScript fence
in this README or in `docs/*.md` names a module under `docs/snippets/` (or one
`// #region` of it) or says why it cannot; `pnpm docs:sync` rewrites it from
that module. The sandbox adapters run the pi-durable
`ExecutionEnv` conformance suite against fakes, and the host suites run the
shared `HostConformance` contract plus a restart over their own storage; none of
it touches E2B or Daytona.

`pnpm test:cloudflare` runs the Durable Object host and its live reads under
Workerd, including an eviction that must keep the transcript. `pnpm verify:seam`
model-checks the host seam with Quint, and `pnpm test:coverage` enforces a floor
on the Node suite. All three run in CI alongside every example.

`pnpm test:deploy` boots `test/deploy/fixtures/Stack.ts` in local workerd through
`@alchemy.run/test`, writes and reads an entry through the published Api, and
opens a live socket — with no credentials. `pnpm test:deploy:live` runs the same
suite against a real stage and is gated on `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID`, and `OPENAI_API_KEY`; passive calls never reach a model,
so the key only satisfies the Worker secret.

`pnpm test:e2e` is the live suite. It deploys a real sandbox, runs the same
conformance contract (exec, watch, listFiles, symlinks) plus the
one-sandbox-per-conversation guarantee through `envOf`, and deletes what it
created. There is no emulator: each provider needs its key, and the file is
skipped when it is absent.

```sh
E2B_API_KEY=... pnpm test:e2e
DAYTONA_API_KEY=... pnpm test:e2e
```

Optional knobs: `E2B_TEMPLATE` (template alias, default `base`),
`E2B_TEMPLATE_ID` (template id, skips the alias lookup a key may not be allowed
to make), and `DAYTONA_E2E_NAME` (sandbox name prefix, default `pi-e2e`). Both
sandboxes are deleted in `afterAll`; the E2B one also gets a 10-minute
auto-pausing timeout as a leak backstop.

## Install

```sh
pnpm add @potion.run/pi-alchemy effect @earendil-works/pi-durable @earendil-works/chord
```

`/CloudflareAgent` (like `/Cloudflare` and `/CloudflareAgentLive`) imports
`@alchemy.run/cloudflare` at runtime; `/CloudflareAgentObject` imports
`alchemy/Runtime` for the `ConfigProvider` reifier; and `/Rivet` imports
`@alchemy.run/rivet`. Install those optional peers only when you use the
subpath:

```sh
pnpm add @alchemy.run/cloudflare alchemy
pnpm add @alchemy.run/rivet
pnpm add foldkit        # /AgentFoldkit, for a Foldkit frontend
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

`Agent.define` is optional: `PiDurable({ models })` still works, and a
conversation without a default is configured with `Conversation.configure` or
the `conversationCreated` hook. A definition earns its place when the agent is
hosted by more than one entry point, when a host must prove it is serving the
same agent, or when the conversation's defaults belong with the agent.
`Agent.layer(Assistant)` acquires that definition once for the layer's lifetime
and exposes it as `AgentRuntime`.

`MemoryHost` keeps nothing across a restart — swap it for the Cloudflare object
or the Rivet actor, and the agent code above stays the same. A runnable,
credential-free version is [`examples/hello-agent`](./examples/hello-agent).

## Publish the conversation

The Harness is the source of truth; `AgentApi` is how a frontend reaches it.
It is an alchemy `Api`: one typed client over any protocol, one server, and
middleware in front of both. Commands take a `commandId` for idempotent
retries, live reads are streams, entries are a paged read, and every failure
is one typed error.

Authentication is an `RpcMiddleware.Service`, the same way a domain declares
it. It runs before every handler, including every stream before it opens,
and its typed refusal is what the client sees:

```typescript docs/snippets/agent-api.ts#publish
class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()(
  "Unauthorized",
  {
    message: Schema.String,
  },
) {}

class Session extends RpcMiddleware.Service<Session>()("Chat/Session", {
  error: Unauthorized,
}) {}

// Reads the caller's header; refuses a call without one.
const SessionLive = Layer.succeed(Session, (effect, { headers }) =>
  headers.authorization === undefined
    ? Effect.fail(
        Unauthorized.make({
          message: "The caller sent no token. Fix: send `authorization` on every call.",
        }),
      )
    : effect,
);

export const ChatApi = AgentApi.make("ChatApi", { middleware: [Session] });

export const serve = (agent: AgentHandle) => {
  const { handler } = agentApiHandler(agent, {
    path: "/api/agent",
    group: ChatApi.group,
    provide: SessionLive,
  });

  return { fetch: handler };
};
```

A defect thrown by a handler or by middleware is returned as `AgentApiError`
with `reason: "AgentApiDefect"`, so a client only ever matches the declared
error type.

The same surface in Effect code, with per-call headers:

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

The same client in process, and an agent as another agent's tool:

```typescript docs/snippets/agent-tools.ts#calls
// No socket: the client writes straight into the Api's in-process server.
const inProcess = yield* AgentApi.clientInProcess(agent);
const page = yield* inProcess.conversation(1).entries();

// One agent's published Api as another agent's tools.
const subAgent = yield* PiDurable(Assistant);

const bridge = Registry.fromRpcGroup({
  apiName: "Agent",
  group: AgentApi.group,
  client: AgentApi.clientInProcess(subAgent),
  expose: ["Submit", "Submission.status", "Entries.list"],
});
```

A browser surface can publish less than the full group:

```typescript docs/snippets/agent-api.ts#subset
export const BrowserApi = AgentApi.subset({
  expose: ["Conversation.watch", "Conversation.configure", "Entries.list", "Conversations.list"],
});
```

`client.Conversations.watch(call)` opens with a
`{ kind: "snapshot", conversations }` frame, then emits one
`{ kind: "changed", conversation }` per commit.
`resumableConversation(chat, {}, { call })` re-subscribes a dropped watch from
the newest entry id it saw in a snapshot; a new snapshot after a reconnect is
authoritative.

Middleware is the actor contract. It sees the RPC's tag, headers, and payload,
and it can refuse but not rewrite. AgentApi does not persist an actor into
conversation config, because pi-durable's `SubmissionDraft` has no actor field;
an inferred actor would be a durable record the Harness never agreed to.
Durable attribution is the app's own layer: commit your own entry or document,
keyed by the `commandId` you sent.

For a live app, `makeAgentChat` is the high-level atoms client: one runtime for
writes and queries, folded live views, and typed write atoms. Use it once per
agent (or per session) and read the atoms in React with `@effect/atom-react`:

```typescript docs/snippets/agent-chat.ts#chat
export const chat = makeAgentChat(
  AgentApi,
  agentProtocolHttp("/api/agent").pipe(Layer.provide(FetchHttpClient.layer)),
);

export const conversation = chat.conversation(1);

export const submit = chat.Submit;
```

`chat.conversation(id).view` is an `AsyncResult` of a fully folded
`ConversationView`; `chat.conversations` and `chat.activity` are live; and
`chat.Submit`/`chat.CreateConversation`/`chat.ForkConversation` are
`AtomResultFn`s. Render `result.waiting` and the typed `AgentFailure` instead of
tracking a separate loading flag. Pass the protocol the same way as the typed
client: `agentProtocolHttp(url)` for HTTP, `agentProtocolFetcher(binding)` for a
Worker binding, or `agentProtocolInProcess(agent)` in process.

A Durable Object serves writes and one-shot calls over HTTP, but its live reads
need a hibernating WebSocket. Give the live atoms their own client so the two
transports do not share one protocol:

```typescript docs/snippets/agent-chat.ts#live
// Writes and one-shot calls stay on HTTP; live reads ride a hibernating socket.
export const liveChat = makeAgentChat(
  AgentApi,
  agentProtocolHttp("/api/agent").pipe(Layer.provide(FetchHttpClient.layer)),
  { liveClient: agentWebSocketClient("wss://app.example/api/agent/live") },
);
```

`liveClient` only moves `conversations`, `activity`, and
`conversation(id).view`; `chat.runtime`, `Submit`, and the query atoms stay on
the protocol given to `makeAgentChat`. Import `agentWebSocketClient` from
`@potion.run/pi-alchemy/AgentWebSocket`; the live client is built lazily, so no
socket opens until a live atom is subscribed. Pass `retryTransientErrors: true`
to `agentWebSocketClient` so a dropped live read redials instead of leaving the
client permanently failed; `resumableConversation` then resumes from the newest
entry id it saw.

The lower-level tag atoms remain available when an app needs a one-shot query
or a custom pull:

```typescript docs/snippets/agent-atoms.ts#atoms
export const Agent = makeAgentAtoms(
  ChatApi,
  agentProtocolHttp("/api/agent").pipe(Layer.provide(FetchHttpClient.layer)),
);

export const submit = Agent.mutation("Submit");

export const frames = Agent.query("Conversation.watch", { conversationId: 1 });
```

```tsx no-check needs react and @effect/atom-react, which this package does not install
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
    // on-demand view, or use the typed client in an Effect fiber instead (below).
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

For a continuously live view, `makeAgentChat(...).conversation(id).view` is the
shortest path: it owns reconnect and folding. If an app needs the raw frames
(for example to render its own accumulator), use the typed client in an Effect
fiber:

```typescript docs/snippets/agent-frames.ts#stream
const client = yield* AgentApi.clientHttp("https://app.example/api/agent");
const chat = client.conversation(1);

const views = chat.watch().pipe(
  Stream.mapAccum<Option.Option<ConversationView>, ConversationFrame, ConversationView>(
    () => Option.none<ConversationView>(),
    (view, frame) => {
      const next = applyFrame(view, frame);

      return [next, Option.toArray(next)];
    },
  ),
);
```

The pull atom is the right tool for a view read on demand; `makeAgentChat` is
the right tool for a view that is always live, and the raw client stream is the
escape hatch when the app needs the frames themselves. The stream is typechecked
against `@earendil-works/chord` and this package; the React component needs
`react` and `@effect/atom-react`, which this package does not install.

A view only holds its window. `makeTranscriptStore` keeps every entry the client
has seen, loads earlier history on demand, and reports the ranges a reconnect
left missing, so a renderer never has to reason about windows:

```typescript docs/snippets/agent-frames.ts#transcript
/**
 * A live view only holds its window. The store keeps the whole transcript the
 * client has seen, pages earlier history on demand, and reports the ranges a
 * reconnect left missing.
 */
export const transcript = makeTranscriptStore(fetchHistory);

export const items = transcript.merge(1, liveView).items;
```

### Foldkit

`@potion.run/pi-alchemy/AgentFoldkit` is the agent's `@alchemy.run/domain/Foldkit`:
`agentFoldkit(api)` turns the published calls into Foldkit Commands and
Subscriptions. Failures keep domain's shape: `Rejected` carries the host's typed
`AgentApiError`, `Denied` carries the Api's middleware refusal, and `Unknown` is a
lost reply or a defect (retry it with the same `commandId`). `foldkit` is an
optional peer, so the barrel never loads it.

```typescript no-check Foldkit update and subscription literals; examples/cloudflare-foldkit-chat is the runnable module
import { AgentApi } from "@potion.run/pi-alchemy";
import { agentFoldkit, next } from "@potion.run/pi-alchemy/AgentFoldkit";
import { Command } from "foldkit";
import { defineMessageUnion } from "foldkit/message";

const Chat = agentFoldkit(ChatApi);

const Message = defineMessageUnion({
  ReceivedAgent: { result: Chat.Message },
  ReceivedConversation: { view: ConversationViewSchema },
  FailedConversation: { reason: Schema.String },
});

// update: allocate the write id from the page's `commandIds` in Flags.
const { commandId, commandIds } = next(model.commandIds);
commands: [
  Command.mapMessage(
    Chat.Submit({
      conversationId: model.conversationId,
      draft: { type: "input", content },
      commandId,
    }),
    (result) => Message.ReceivedAgent({ result }),
  ),
];

// subscriptions: the watch emits a full view, not frames.
Chat.Conversation.watch({
  conversationId: (model) => model.conversationId,
  isEnabled: (model) => model.online,
  onView: (view) => Message.ReceivedConversation({ view }),
  onFailed: (reason) => Message.FailedConversation({ reason }),
  onFailure: (error) => Message.FailedConversation({ reason: error._tag }),
  onDefect: () => Message.FailedConversation({ reason: "watch defect" }),
});
```

Provide `ChatApi.layerClient` (over `agentProtocolHttp` or
`agentProtocolInProcess`) in `Runtime.makeApplication({ resources })`.
`next(model.commandIds)` allocates the `commandId` that `Chat.Submit` carries; it becomes the submission's `requestId`;
`Chat.Agent.get`, `Chat.Entries.list`, `Chat.Submission.status/wait`,
`Chat.Conversations.list`, and `Chat.Conversation.configure` take a `requestId`
so a stale reply can be dropped. `Chat.Activity.watch` and
`Chat.Conversations.watch` follow the graph and the list.

The conversation subscription folds the snapshot and every Chord `ops` frame
into a `ConversationView`, so `update` assigns a view rather than replaying
frames. A `failed` frame is `onFailed` (the watch recovered); a stream failure
is `onFailure` and ends the read, as domain's `watch` does. Restart by changing
a dependency (for example a `restart` counter); the adapter does not retry.
`AgentHeaders` mirrors `CommandHeaders` when calls need per-call headers.
`agentFoldkit` refuses `AgentApi.subset`: a Foldkit app drives every live read
and every one-shot call, and a missing one is never silently dropped.

For a Durable Object, `CloudflareAgentSession` owns the host ceremony and the
object's single alarm (`config` is the definition, usually
`const Assistant = Agent.define("Assistant", { models })`):

```typescript no-check extends the cloudflare:workers DurableObject base, which this Node project cannot typecheck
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
surface and, optionally, a `Config` effect. `CloudflareAgentObject` builds a
`ConfigProvider` over the object's `env`, so `Models.fromConfig` reads the
secret without the app touching `env.OPENAI_API_KEY`. The Worker still declares
that key in its `env` (for example `OPENAI_API_KEY: Config.Redacted(...)`);
the object's resolver reads the binding the Worker already deployed. Resolving
`Models.fromConfig` in the Worker's Construction phase is what creates the
binding automatically.

```typescript docs/snippets/cloudflare-object.ts#object
export class AssistantObject extends CloudflareAgentObject<AgentEnv>(Assistant, {
  config: Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }).pipe(
    Effect.map((models) => ({ ...Assistant.config, models })),
  ),
  api: { path: "/api/agent" },
  // The app's own routes are alchemy's object handler: an `HttpEffect` that
  // returns an `HttpServerResponse`, with `HttpServerRequest` in context.
  fetch: () =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      return HttpServerResponse.text(`The app served ${request.url}`);
    }),
  // Optional: hibernating live reads, authorized before the socket is accepted.
  live: {
    path: "/api/agent/live",
    authorizeUpgrade: verifyOriginOrCookie,
  },
}) {}
```

The constructor opens the host and arms the object's single alarm; `alarm()`
delegates to the session, and a failed Harness calls `ctx.abort` unless
`onHarnessClosed` replaces it. A function `config: (env) => ...` is still
accepted when the app needs a binding that is not a `Config` key.

`fetch` is the app's own HTTP surface in alchemy's object-handler shape: an
`HttpEffect` returning an `HttpServerResponse`, with `HttpServerRequest` and the
request scope in context, so a route yields the session's Harness calls
directly. Its failures are answered like the Worker bridge answers them, and a
streamed body keeps the request scope until it ends.

For a class another Worker binds by identity, the agent is an ordinary alchemy
Durable Object tag. `agentDurableObject` returns the lifecycle handlers `.make`
expects; the host publishes the tag in its `Deps`, and a consumer calls
`.from(Host)`:

```typescript docs/snippets/cloudflare-agent-tag.ts#deployment
export class ChatAgent extends Cloudflare.DurableObject<ChatAgent, Cloudflare.DurableObjectShape>()(
  "ChatAgent",
) {}

export const ChatAgentLive = ChatAgent.make(
  Effect.gen(function* () {
    // Construction phase: `Config` binds the key while the stack plans, so the
    // object never reads `env.OPENAI_API_KEY`.
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }).pipe(
      Effect.orDie,
    );

    const definition = Agent.define("Chat", { models });

    return yield* agentDurableObject(definition, {
      api: { path: "/api/agent" },
      live: { path: "/api/agent/live" },
    });
  }),
);

/**
 * The host Worker publishes `ChatAgent` in its `Deps` type, which is what makes
 * `ChatAgent.from(ChatWorker)` type-check in another script.
 */
export class ChatWorker extends Cloudflare.Worker<ChatWorker, {}, ChatAgent>()("ChatWorker") {}

export default ChatWorker.make(
  { main: import.meta.url },
  Effect.gen(function* () {
    const chat = yield* ChatAgent.from(ChatWorker);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        return yield* chat.getByName("demo").fetch(request);
      }),
    };
  }).pipe(Effect.provide(ChatAgentLive)),
);
```

A second Worker binds the same namespace with
`yield* ChatAgent.from(ChatWorker)`. No `env` key, `InferEnv`, or
second `Cloudflare.DurableObject` declaration is involved; alchemy emits the
cross-script binding and deploys the host first.

`getByName` takes alchemy's placement options (`{ locationHint }`), and the
namespace supports `jurisdiction("eu")` for residency. The stub it returns is a
typed client: `stub.fetcher` works with any `AgentApiClass`, `stub.client` is
the default `AgentApi` client, and `stub.root` resolves the object's root
conversation. The declaration must serve `AgentApi` (`api: {}` or a path),
otherwise the stub answers 404. The declaration must serve `AgentApi` (`api: {}` or a path),
otherwise the stub answers 404:

```typescript docs/snippets/cloudflare-agent-tag.ts#client
export const typedConversation = (conversations: CloudflareAgentNamespace, name: string) =>
  Effect.gen(function* () {
    const stub = conversations.getByName(name);
    const client = yield* stub.client;
    const root = yield* stub.root;

    return { client, root };
  });
```

Publish the same one-shot surface to a terminal or an MCP client. Nothing is
exposed by default, and a stream tag fails construction instead of being
silently dropped:

```typescript docs/snippets/agent-cli-mcp.ts#surfaces
const cli = agentCli(AgentApi.clientHttp("https://app.example/api/agent"), {
  expose: ["Submit", "Submission.wait", "Entries.list", "Conversations.list"],
  headers: { authorization: `Bearer ${token}` },
});

const mcp = agentMcp(AgentApi.clientInProcess(agent), {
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
- Identity travels in per-call headers and is verified by middleware. An agent
  turn has no `HttpServerRequest`, and AgentApi does not persist an actor into
  conversation config because pi-durable's `SubmissionDraft` has no actor
  field. Durable attribution is the app's own commit, keyed by the `commandId`
  the caller sent; pass the caller's headers to the toolkit explicitly.
- Deploy with `CloudflareAgent(definition, options)` from `/CloudflareAgent`
  inside a `Cloudflare.Worker` init, and route to the returned binding. The
  declaration owns the class export, the namespace binding, the migration, and
  the deploy-time model lock. When another Worker must bind the class, declare
  a `Cloudflare.DurableObject` tag and build it with `agentDurableObject`; the
  host publishes it in `Deps` and the consumer calls `.from(Host)`. An app that
  owns its Durable Object class instead uses `CloudflareAgentObject`, whose
  `config` can be a `Config` effect (the factory supplies the provider from
  `env`).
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
`Agent.define`, `MemoryHost`, and `agent.ask`. It runs without an API key
because `Agent.script` scripts the model, and its test is one `AgentStory`
line plus a `Transcript.textOf` assertion.

[`examples/domain-tools`](./examples/domain-tools) gives the agent a domain
`effect/ai` toolkit as its tools through `Registry.fromToolkit`, and keeps the
typed tool result in the durable transcript. It is also credential-free.

[`examples/agent-mcp`](./examples/agent-mcp) publishes one agent as MCP tools
over stdio and as a generated CLI, both over the same one-shot `AgentApi` calls.

[`examples/agent-of-agents`](./examples/agent-of-agents) is a supervisor whose
tools are another agent's published `AgentApi`, through
`Registry.fromRpcGroup` and `AgentApi.clientInProcess`.

[`examples/cloudflare-object`](./examples/cloudflare-object) is the minimal
alchemy-first Cloudflare deployment: one `CloudflareAgent` declared inside a
`Cloudflare.Worker`, the published `AgentApi`, and live reads, with no
hand-written Durable Object class and no `env` plumbing. Its suite drives the
same definition over the in-memory object host.

[`examples/cloudflare-foldkit-chat`](./examples/cloudflare-foldkit-chat) is
[`pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)
as a Foldkit client: the same sessions, multi-conversation chat, forks,
schedule and history-search tools, presence, and Activity panel.
`agentFoldkit(ChatApi)` gives the Commands and live Subscriptions, the client
rides the session's hibernating WebSocket, and a `Cloudflare.Website.Vite` site
hosts the app and its app-owned `Session` class. It has no React. Its Workerd
suite answers a real prompt through an `emulate.dev` OpenAI stand-in, so it
needs no key; `dev` and `deploy` need `OPENAI_API_KEY`. `test:e2e` starts
`alchemy dev` and drives the actual page in Chrome through
`@vitest/browser-playwright`.

[`examples/coding-agent`](./examples/coding-agent) is a coding agent whose
conversation owns an E2B sandbox. `envOf(E2B)` gives one sandbox per
conversation, pi-durable's `read`/`write`/`edit`/`bash` tools run inside it,
and a Foldkit client shows the transcript, the workspace file tree, and the
latest terminal output. The Durable Object is declared with `CloudflareAgent`;
the workspace is a typed read beside the published `AgentApi`. Its `pnpm check`
uses a local `NodeExecutionEnv`, so it needs no credentials; `dev` and `deploy`
need `OPENAI_API_KEY` and an `E2B_ACCESS_TOKEN` (the Worker's own E2B key is
minted at deploy).

[`examples/`](./examples/README.md) is a ladder from the smallest definition to
a deployed Durable Object: `hello-agent`, `domain-tools`, `agent-mcp`,
`agent-of-agents`, `cloudflare-object`, `cloudflare-foldkit-chat`,
`coding-agent`, and `cloudflare-chat`.

[`examples/cloudflare-chat`](./examples/cloudflare-chat) is the
[`pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)
chat app ported to this package and alchemy: a `Cloudflare.Website.Vite` site
declares the app's `Session` Durable Object class and binds it in `env`,
`Cloudflare.InferEnv` types that env, `CloudflareAgentSession` opens the host and
the alarm, the shared `agentObject` core serves the published surface from
`Session.fetch`, and `cloudflareAgentSockets` serves live reads over a
hibernating WebSocket.
`effect/http-api` still owns `POST /api/sessions`, and an `AtomHttpApi` mutation
creates a session from the React client. The browser writes through
`makeAgentChat`'s `Submit`/`CreateConversation`/`ForkConversation` atoms and
reads history pages over HTTP, and subscribes to `conversations`, `activity`,
and `conversation(id).view` through `agentWebSocketClient` as the client's
`liveClient` (which owns reconnect and resumes the watch).
`ConversationTranscript` keeps the paged history, and a separate ephemeral
presence WebSocket carries typing.

Telemetry is wired in the example, not in the package: the browser's OTLP
tracer exports to `/api/telemetry/v1/traces`, the Worker relays each batch to
the deployment's collector, and the Session passes a server tracer to the Api
and live handlers, so a browser span and the `Submit` handler it causes share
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
pnpm --dir examples/coding-agent dev
pnpm --dir examples/cloudflare-chat dev
pnpm --dir examples/rivet-object test
```

## Why the barrel has no alchemy

The root entry carries no optional peer. Modules that reach a platform ship
from subpaths (`@potion.run/pi-alchemy/Cloudflare`, `/CloudflareAgentObject`,
`/CloudflareAgent`, `/Rivet`, `/RivetAgentObject`, `/RivetAgentWorker`,
`/E2B`, `/Daytona`, `/Domain`, `/AgentFoldkit`), so an Effect test that only
needs `MemoryHost` never installs alchemy or foldkit, and neither installs into
a runtime-only consumer. `AgentObject` and `AgentLive` carry no peer, so the shared seam stays
in the barrel. Same doctrine as alchemy's own optional-peer drivers.

## License

MIT. See [`NOTICE`](./NOTICE) for the vendored lint rules and the copied
release scripts.
