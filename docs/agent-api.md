# The agent API

The Harness is the source of truth; `AgentApi` is how a frontend reaches it. It
is a domain-shaped `Api` — the `@alchemy.run/domain` surface reimplemented over
`effect/rpc`: one typed client over any protocol, one server, and
middleware in front of both. Commands take a `commandId` for idempotent
retries, live reads are streams, entries are a paged read, and every failure is
one typed error.

## Serve it

`AgentApi.fetch(agent)` serves one open `AgentHandle` in this process. When the
conversation is hosted elsewhere, yield the platform namespace and use
`AgentApi.serve`: the Api and its middleware run in the Worker, and the
platform module is the only host-specific code. A multi-session Worker also
passes `routes` from `agentRoutes`, so the session prefix, the live socket, and
app-owned object routes are served by the one call. `AgentApi.forward` is the
raw proxy form when the object itself serves the Api. See
[Cloudflare: the platform form](./cloudflare.md#the-platform-form).

Authentication is an `RpcMiddleware.Service`, the same way a domain declares
it. It runs before every handler, including every stream before it opens, and
its typed refusal is what the client sees:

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
with `reason: "AgentApiDefect"`. A Worker that cannot reach the object or
gateway returns `AgentApiError` with `reason: "AgentApiUnavailable"` instead;
that one is a lost reply, not a decision, so a live read retries it and the
client classifies it `Unknown`. Either way, a client only ever matches the
declared error type.

## Split calls from live reads

A browser usually wants calls (`Submit`, `Entries.list`) over HTTP, where the
Worker's middleware runs, and live reads over the session's hibernating socket.
`agentHybridClient(http, live)` builds one typed client from `AgentApi.clientHttp`
and `agentWebSocketClient`; a custom Api whose group adds streams passes their
tags as the third argument.

## Call it from Effect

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

`commandId` is an idempotency key, not one global namespace: a submission's id
is scoped to its conversation (it becomes that submission's `requestId`), while
a create/fork id is a session-wide receipt. Use a fresh id for every command;
reusing one across a submit and a create is not a conflict today, and is not a
retry of either. A submission retry must resend the same draft: the Api records
a draft fingerprint with the submission, so a changed draft under an existing
id fails with `CommandConflict` instead of silently returning the first one.

## In process, and as a tool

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

## Publish less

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
an inferred actor would be a durable record the Harness never agreed to. Durable
attribution is the app's own layer: commit your own entry or document, keyed by
the `commandId` you sent.

## Atoms in a browser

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

`liveClient` only moves `conversations`, `activity`, and `conversation(id).view`;
`chat.runtime`, `Submit`, and the query atoms stay on the protocol given to
`makeAgentChat`. Import `agentWebSocketClient` from
`@potion.run/pi-alchemy/AgentWebSocket`; the live client is built lazily, so no
socket opens until a live atom is subscribed. It accepts a relative path
(`/api/agent/live`) and resolves it against the page's origin, or an absolute
`http(s)`/`ws(s)` URL; `agentSocketUrl(path)` applies the same rule to an app's
own socket route. Pass `retryTransientErrors: true`
to `agentWebSocketClient` so a dropped live read redials instead of leaving the
client permanently failed; `resumableConversation` then resumes from the newest
entry id it saw.

## Raw tag atoms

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

## The whole transcript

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

## Foldkit

`@potion.run/pi-alchemy/AgentFoldkit` is the agent's `@alchemy.run/domain/Foldkit`:
`agentFoldkit(api)` turns the published calls into Foldkit Commands and
Subscriptions. Failures keep domain's shape: `Rejected` carries the host's typed
`AgentApiError`, `Denied` carries the Api's middleware refusal, and `Unknown` is
a lost reply, a gateway outage, or a defect (retry it with the same `commandId`).
An `AgentApiUnavailable` error classifies as `Unknown`; a defect does too.
`foldkit` is an optional peer, so the barrel never loads it.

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
`next(model.commandIds)` allocates the `commandId` that `Chat.Submit` carries; it
becomes the submission's `requestId`; `Chat.Agent.get`, `Chat.Entries.list`,
`Chat.Submission.status/wait`, `Chat.Conversations.list`, and
`Chat.Conversation.configure` take a `requestId` so a stale reply can be dropped.
`Chat.Activity.watch` and `Chat.Conversations.watch` follow the graph and the
list.

The conversation subscription folds the snapshot and every Chord `ops` frame
into a `ConversationView`, so `update` assigns a view rather than replaying
frames. A `failed` frame is `onFailed` (the watch recovered); a stream failure
is `onFailure` and ends the read, as domain's `watch` does. Restart by changing
a dependency (for example a `restart` counter); the adapter does not retry.
`AgentHeaders` mirrors `CommandHeaders` when calls need per-call headers.
`agentFoldkit` refuses `AgentApi.subset`: a Foldkit app drives every live read
and every one-shot call, and a missing one is never silently dropped.

## CLI and MCP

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
